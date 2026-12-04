#!/usr/bin/env node
// Portable entry: the shared Kit stays the only IDE implementation.
import {createHash} from 'node:crypto';
import {createReadStream,createWriteStream,existsSync} from 'node:fs';
import {mkdir,readFile,writeFile,rm,readdir,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
async function digest(file){const hash=createHash('sha256');for await(const bytes of createReadStream(file))hash.update(bytes);return hash.digest('hex');}
export async function run(command,args,options={}){
  return new Promise((resolve,reject)=>{const child=spawn(command,args,{stdio:'inherit',...options});
    child.on('error',reject);child.on('close',code=>code===0?resolve():reject(new Error(`${path.basename(command)} exited ${code}`)));});
}
export async function restorePayload(directory=root){
  const file=path.join(directory,'.portable/payload.json');if(!existsSync(file))return;
  const manifest=JSON.parse(await readFile(file,'utf8'));
  const receipt=path.join(directory,'.portable/restored.json');
  const identity=createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  if(existsSync(receipt)&&JSON.parse(await readFile(receipt,'utf8')).identity===identity)return;
  const joined=path.join(directory,'.portable/payload.tar.gz.tmp');
  try{
    for(const [index,part]of manifest.parts.entries()){
      if(!/^part-\d{4}$/.test(part.name))throw new Error('Invalid payload part');
      const input=path.join(directory,'.portable/payload',part.name);
      if(await digest(input)!==part.sha256)throw new Error(`Payload checksum mismatch: ${part.name}`);
      await pipeline(createReadStream(input),createWriteStream(joined,{flags:index?'a':'w'}));
    }
    if(await digest(joined)!==manifest.sha256)throw new Error('Payload archive checksum mismatch');
    const tar=createRequire(await npmCli())('tar');
    await tar.x({file:joined,cwd:directory,strict:true});
    await writeFile(receipt,JSON.stringify({identity})+'\n');
  }finally{await rm(joined,{force:true});}
}
export async function bindProfile(directory=root){
  const profile=path.join(directory,'.portable/profile');
  const template=path.join(profile,'path-templates.json');if(!existsSync(template))return null;
  const templateText=await readFile(template,'utf8');
  const data=JSON.parse(templateText);
  const bindingFile=path.join(profile,'.bound-path.json');
  const bindingIdentity=createHash('sha256').update(profile+'\n'+templateText).digest('hex');
  if(existsSync(bindingFile)&&JSON.parse(await readFile(bindingFile,'utf8')).identity===bindingIdentity)return profile;
  const replacements={CODEX_ROOT:profile,SKILL_ROOT:path.join(directory,'.portable/skills'),
    AGENT_ROOT:path.join(directory,'.portable/agent-skills'),IDE_ROOT:directory};
  const bind=text=>text.replace(/__PORTABLE_(CODEX_ROOT|SKILL_ROOT|AGENT_ROOT|IDE_ROOT)__/g,(_,key)=>replacements[key]);
  for(const [relative,text]of Object.entries(data)){
    const file=path.resolve(profile,relative);
    if(!file.startsWith(profile+path.sep))throw new Error('Invalid portable profile path');
    await mkdir(path.dirname(file),{recursive:true});
    // JSON templates escape Windows backslashes through structured rebinding.
    const content=relative.endsWith('.json')?JSON.stringify(JSON.parse(text),(key,value)=>typeof value==='string'?bind(value):value,2)+'\n':bind(text);
    await writeFile(file,content);
  }
  await writeFile(bindingFile,JSON.stringify({identity:bindingIdentity})+'\n');
  return profile;
}
export async function codexBinary(tools){
  const cpu={arm64:'aarch64',x64:'x86_64'}[process.arch];
  const suffix={darwin:'apple-darwin',linux:'unknown-linux-musl',win32:'pc-windows-msvc'}[process.platform];
  if(!cpu||!suffix)throw new Error(`Unsupported platform: ${process.platform}-${process.arch}`);
  const file=path.join(tools,`node_modules/@openai/codex-${process.platform}-${process.arch}/vendor/${cpu}-${suffix}/bin`,process.platform==='win32'?'codex.exe':'codex');
  return existsSync(file)?file:null;
}
export async function npmCli(){
  const directory=path.dirname(process.execPath);
  const candidates=[path.join(directory,'node_modules/npm/bin/npm-cli.js'),
    path.resolve(directory,'../lib/node_modules/npm/bin/npm-cli.js')];
  for(const entry of (process.env.PATH||'').split(path.delimiter)){
    candidates.push(process.platform==='win32'?path.join(entry,'node_modules/npm/bin/npm-cli.js'):path.join(entry,'npm'));
  }
  for(const file of candidates)if(existsSync(file))return realpath(file);
  throw new Error('npm is missing; launch with Start-IDE.command or Start-IDE.cmd');
}
export async function archiveFiles(file,cwd,entries){
  const tar=createRequire(await npmCli())('tar');
  await tar.c({file,cwd,gzip:true},entries);
}
export async function main(args=process.argv.slice(2)){
  if(Number(process.versions.node.split('.')[0])<22)throw new Error('Node.js 22 or newer is required');
  await restorePayload();
  if(args.includes('--restore-only'))return;
  const npm=await npmCli();
  const state=path.join(root,'.portable/dependencies.json');
  const lock=await digest(path.join(root,'package-lock.json'));
  const identity=`${process.platform}-${process.arch}-${process.versions.modules}-${lock}`;
  const previous=existsSync(state)?JSON.parse(await readFile(state,'utf8')):{};
  if(previous.identity!==identity||!existsSync(path.join(root,'node_modules/@modelcontextprotocol/sdk/package.json'))){
    await run(process.execPath,[npm,'ci','--no-audit','--no-fund'],{cwd:root});
    await mkdir(path.dirname(state),{recursive:true});await writeFile(state,JSON.stringify({identity})+'\n');
  }
  const tools=path.join(root,'.portable/tools');
  let cli=await codexBinary(tools);
  if(cli)try{await run(cli,['--version']);}catch{
    await rm(path.join(tools,'node_modules'),{recursive:true,force:true});cli=null;
  }
  if(!cli){await run(process.execPath,[npm,'install','--prefix',tools,'--no-audit','--no-fund','@openai/codex@0.174.0'],{cwd:root});cli=await codexBinary(tools);if(cli)await run(cli,['--version']);}
  if(!cli)throw new Error('Codex native executable was not installed for this platform');
  const profile=await bindProfile();
  const env={...process.env,TASK_TREE_PROJECT_ROOT:root,TASK_TREE_STUB_DIR:path.join(root,'llm-task-tree'),
    TASK_TREE_CODEX:cli,PATH:[path.dirname(process.execPath),path.dirname(cli),process.env.PATH].join(path.delimiter)};
  if(profile)env.CODEX_HOME=profile;
  if(args.includes('--setup-only')){console.log('Portable IDE ready');return;}
  // A free port avoids colliding with an existing project on the new machine.
  if(!env.PORT){const net=await import('node:net');env.PORT=await new Promise((resolve,reject)=>{
    const probe=net.createServer();probe.on('error',reject);probe.listen(0,'127.0.0.1',()=>{const port=probe.address().port;probe.close(()=>resolve(String(port)));});});}
  console.log(`IDE: http://127.0.0.1:${env.PORT}`);
  const child=spawn(process.execPath,[path.join(root,'llm-task-tree-kit/server.js')],{cwd:root,env,stdio:'inherit'});
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
  child.on('error',error=>{console.error(error.message);process.exitCode=1;});
  child.on('close',code=>{process.exitCode=code??1;});
  if(!args.includes('--no-browser')){
    const command=process.platform==='darwin'?'open':process.platform==='win32'?'cmd.exe':'xdg-open';
    const url=`http://127.0.0.1:${env.PORT}`;
    setTimeout(()=>{const opener=spawn(command,process.platform==='win32'?['/c','start','',url]:[url],{stdio:'ignore'});opener.on('error',()=>{});opener.unref();},1500).unref();
  }
}
if(process.argv[1]&&(await realpath(process.argv[1]).catch(()=>null))===(await realpath(fileURLToPath(import.meta.url))))main().catch(error=>{console.error(error.message);process.exitCode=1;});
