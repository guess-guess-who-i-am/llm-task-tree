import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {access,readFile,writeFile,rename,mkdir,readdir,rm,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const exec=promisify(execFile), queues=new Map();
const xml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const unitString=s=>'"'+String(s).replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\n','\\n').replaceAll('\r','\\r').replaceAll('\t','\\t').replaceAll('%','%%')+'"';
// Only ExecStart expands environment variables; paths and Environment= keep $ literal.
const execString=s=>unitString(String(s).replaceAll('$',()=>'$$'));
const clean=s=>typeof s==='string'&&!s.includes('\0');
async function execute(command,args){
 try {return {code:0,...await exec(command,args,{timeout:15000,maxBuffer:1024*1024})};}
 catch(e){if(!Number.isInteger(e.code))throw e;return {code:e.code,stdout:e.stdout||'',stderr:e.stderr||''};}
}
export function createManagedServices({projectRoot,homeDir=os.homedir(),platform=process.platform,commandPath=process.env.PATH,
 run=execute,uid=process.getuid?.()}={}){
 const owner=path.resolve(projectRoot),scope=createHash('sha256').update(owner).digest('hex').slice(0,16);
 const directory=path.join(homeDir,'.local/state/task-tree/services',scope);
 const supported=platform==='darwin'||platform==='linux';
 const identity=name=>{
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name||''))throw Error('服务 name 须为 1～64 位字母、数字、连字符或下划线');
  return `local.task-tree.service-${scope}-${name}`;
 };
 const configFile=label=>platform==='darwin'?path.join(homeDir,'Library/LaunchAgents',label+'.plist'):path.join(homeDir,'.config/systemd/user',label+'.service');
 const metadata=label=>path.join(directory,label+'.json');
 async function checked(command,args){const result=await run(command,args);if(result.code!==0)throw Error(`服务管理失败 (${command}, exit=${result.code}): ${result.stderr||result.stdout}`);return result;}
 async function load(label){try{return JSON.parse(await readFile(metadata(label),'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 async function inspect(definition){
  const {label}=definition;
  if(platform==='darwin'){
   const result=await run('launchctl',['print',`gui/${uid}/${label}`]);
   if(result.code!==0){if([3,113].includes(result.code))return {name:definition.name,label,registered:false,running:false,pid:null,exitCode:null};throw Error(`无法读取服务状态: ${result.stderr||result.stdout}`);}
   const pid=Number(result.stdout.match(/\bpid = (\d+)/)?.[1])||null;
   const state=result.stdout.match(/\bstate = ([^\n]+)/)?.[1]?.trim();
   const exit=result.stdout.match(/\blast exit code = (-?\d+)/)?.[1];
   return {name:definition.name,label,registered:true,running:state==='running'&&!!pid,pid,state:state||'unknown',exitCode:exit===undefined?null:Number(exit)};
  }
  const result=await run('systemctl',['--user','show',label+'.service','--property=LoadState,ActiveState,SubState,MainPID,ExecMainStatus']);
  const fields=Object.fromEntries(result.stdout.trim().split('\n').map(line=>{const at=line.indexOf('=');return [line.slice(0,at),line.slice(at+1)];}));
  if(result.code!==0&&fields.LoadState!=='not-found')throw Error(`无法读取用户服务状态: ${result.stderr||result.stdout}`);
  return {name:definition.name,label,registered:!!fields.LoadState&&fields.LoadState!=='not-found',running:fields.ActiveState==='active'&&Number(fields.MainPID)>0,
   pid:Number(fields.MainPID)||null,state:fields.SubState||'not-found',exitCode:fields.ExecMainStatus===undefined?null:Number(fields.ExecMainStatus)};
 }
 async function stop(definition){
  const state=await inspect(definition);if(!state.registered)return;
  if(platform==='darwin'){
   await checked('launchctl',['bootout',`gui/${uid}/${definition.label}`]);
   const deadline=Date.now()+5000;
   while((await inspect(definition)).registered){
    if(Date.now()>=deadline)throw Error('系统尚未注销服务；原定义保留，请核对状态后重试');
    await new Promise(resolve=>setTimeout(resolve,50));
   }
  }
  else await checked('systemctl',['--user','disable','--now',definition.label+'.service']);
 }
 async function save(definition){
  const {label,executable,args,cwd}=definition;const file=configFile(label);
  let content;
  if(platform==='darwin')content=`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string><key>ProgramArguments</key><array>${[executable,...args].map(v=>`<string>${xml(v)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(cwd)}</string><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(commandPath||'/usr/bin:/bin')}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string></dict></plist>\n`;
  else content=`[Unit]\nDescription=Task Tree ${definition.name}\n[Service]\nType=simple\nWorkingDirectory=${unitString(cwd)}\nExecStart=${[executable,...args].map(execString).join(' ')}\nEnvironment=${unitString('PATH='+(commandPath||'/usr/bin:/bin'))}\nRestart=on-failure\nRestartSec=5\nStandardOutput=null\nStandardError=null\n[Install]\nWantedBy=default.target\n`;
  for(const [target,text] of [[file,content],[metadata(label),JSON.stringify(definition,null,2)]]){
   await mkdir(path.dirname(target),{recursive:true});const temp=`${target}.${randomUUID()}.tmp`;
   try{await writeFile(temp,text,{mode:0o600,flag:'wx'});await rename(temp,target);}finally{await rm(temp,{force:true});}
  }
 }
 async function manage(options){
  const {action,name}=options;
  if(!supported)throw Error(`当前 ${platform} 尚无持续服务后端；普通命令仍可执行，不能声称已托管`);
  if(action==='list'){
   const files=await readdir(directory).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
   return {services:await Promise.all(files.filter(f=>f.endsWith('.json')).map(async file=>inspect(JSON.parse(await readFile(path.join(directory,file),'utf8')))))};
  }
  const label=identity(name),previous=await load(label);
  if(!['start','restart','status','stop','remove'].includes(action))throw Error('未知的服务 action');
  if(action==='status')return previous?inspect(previous):{name,label,registered:false,running:false,pid:null,exitCode:null};
  if(action==='stop'||action==='remove'){
   if(previous)await stop(previous);
   if(action==='remove'){
    await rm(configFile(label),{force:true});await rm(metadata(label),{force:true});
    if(platform==='linux')await checked('systemctl',['--user','daemon-reload']);
   }
   const status=previous&&action==='stop'?await inspect(previous):{name,label,registered:false,running:false,pid:null,exitCode:null};
   if(status.running)throw Error('服务仍在停止，不能声称已经停止');
   return {...status,removed:action==='remove'};
  }
  let definition=previous;
  if(options.executable!==undefined||options.args!==undefined||options.cwd!==undefined||!previous){
   const executable=options.executable??previous?.executable,args=options.args??previous?.args??[],cwd=options.cwd??previous?.cwd??owner;
   if(!clean(executable)||!path.isAbsolute(executable)||!Array.isArray(args)||!args.every(clean)||!clean(cwd)||!path.isAbsolute(cwd))throw Error('持续服务须为真实绝对 executable/cwd 和字符串 args 数组');
   await access(executable,constants.X_OK);if(!(await stat(cwd)).isDirectory())throw Error('服务 cwd 不是目录');
   definition={name,label,projectRoot:owner,executable,args,cwd};
   if(previous&&action==='start'&&JSON.stringify(definition)!==JSON.stringify(previous))throw Error('服务定义已改变；请用 restart 明确替换');
  }
  const current=previous?await inspect(previous):null;
  if(action==='start'&&current?.registered){
   if(platform==='darwin'){if(!current.running)await checked('launchctl',['kickstart',`gui/${uid}/${label}`]);}
   else await checked('systemctl',['--user','enable','--now',label+'.service']);
   return inspect(definition);
  }
  if(previous&&action==='restart')await stop(previous);
  await save(definition);
  if(platform==='darwin')await checked('launchctl',['bootstrap',`gui/${uid}`,configFile(label)]);
  else {await checked('systemctl',['--user','daemon-reload']);await checked('systemctl',['--user','enable','--now',label+'.service']);}
  return {...await inspect(definition),configFile:configFile(label),persistent:true,
   verification:'系统状态只证明进程生命周期；业务仍须核对应用自己的端口、健康状态和新增输入输出。'};
 }
 return {
  supported,
  call(options){
   const key=path.join(directory,options.name||'');const previous=queues.get(key)||Promise.resolve();
   const job=previous.catch(()=>{}).then(()=>manage(options));const tracked=job.catch(()=>{}).finally(()=>{if(queues.get(key)===tracked)queues.delete(key);});
   queues.set(key,tracked);return job;
  }
 };
}
