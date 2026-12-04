import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,access} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createManagedServices} from './managed-services.js';

async function fixture(t,platform='darwin'){
 const root=await mkdtemp(path.join(os.tmpdir(),'managed-service-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const calls=[],running=new Map();
 const run=async(command,args)=>{
  calls.push({command,args});
  if(command==='launchctl'){
   if(args[0]==='print')return running.has(args[1])?{code:0,stdout:'state = running\npid = 1234\nlast exit code = 0\n',stderr:''}:{code:113,stdout:'',stderr:'Could not find service'};
   if(args[0]==='bootstrap'){
    const text=await readFile(args[2],'utf8'),label=text.match(/<key>Label<\/key><string>([^<]+)/)[1];running.set(args[1]+'/'+label,true);
   }else if(args[0]==='bootout')running.delete(args[1]);
   return {code:0,stdout:'',stderr:''};
  }
  const unit=args.find(arg=>arg.endsWith('.service'));
  if(args.includes('show'))return {code:0,stdout:running.has(unit)?'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=1234\nExecMainStatus=0':'LoadState=not-found\nActiveState=inactive\nMainPID=0',stderr:''};
  if(args.includes('enable'))running.set(unit,true);
  if(args.includes('disable'))running.delete(unit);
  return {code:0,stdout:'',stderr:''};
 };
 const options={projectRoot:root,homeDir:root,platform,uid:501,commandPath:'/bin:/usr/bin',run};
 return {root,options,calls,running,manager:createManagedServices(options)};
}

for(const platform of ['darwin','linux'])test(`${platform}: persistent definitions are idempotent, independently readable, restartable and removable`,async t=>{
 const f=await fixture(t,platform),request={action:'start',name:'listener',executable:process.execPath,args:['-e','console.log("100% $HOME \\ ");\nsetInterval(()=>{},1000)']};
 const first=await f.manager.call(request);assert.equal(first.running,true);assert.equal(first.persistent,true);assert.equal(first.pid,1234);
 const config=await readFile(first.configFile,'utf8');assert.ok(config.includes('/dev/null')||config.includes('StandardError=null'));
 assert.ok(!config.includes('API_KEY'));
 const count=f.calls.length;
 await Promise.all([f.manager.call(request),f.manager.call(request)]);
 assert.equal(f.calls.slice(count).filter(c=>c.args.includes('bootstrap')).length,0);
 const restarted=createManagedServices(f.options);assert.equal((await restarted.call({action:'status',name:'listener'})).running,true);
 assert.equal((await restarted.call({action:'list'})).services.length,1);
 await assert.rejects(restarted.call({...request,args:['changed']}),/restart/);
 await restarted.call({...request,action:'restart',args:['-e','setInterval(()=>{},1000)']});
 assert.equal((await restarted.call({action:'stop',name:'listener'})).running,false);
 await restarted.call({action:'start',name:'listener'});assert.equal((await restarted.call({action:'status',name:'listener'})).running,true);
 assert.equal((await restarted.call({action:'remove',name:'listener'})).removed,true);
 assert.equal((await restarted.call({action:'list'})).services.length,0);
 await assert.rejects(access(first.configFile),{code:'ENOENT'});
});

test('supervisor failures and unsupported platforms cannot masquerade as a running service',async t=>{
 const f=await fixture(t);const fail=createManagedServices({...f.options,run:async()=>({code:5,stdout:'',stderr:'permission denied'})});
 await assert.rejects(fail.call({action:'start',name:'failure',executable:process.execPath,args:[]}),/permission denied/);
 const noBus=createManagedServices({...f.options,platform:'linux',run:async()=>({code:1,stdout:'',stderr:'Failed to connect to bus'})});
 await assert.rejects(noBus.call({action:'start',name:'failure',executable:process.execPath,args:[]}),/Failed to connect to bus/);
 await assert.rejects(createManagedServices({...f.options,platform:'win32'}).call({action:'list'}),/尚无/);
 for(const name of ['../outside','invalid name',''])await assert.rejects(f.manager.call({action:'status',name}),/name/);
 await assert.rejects(f.manager.call({action:'start',name:'missing',executable:'/not-installed',args:[]}),{code:'ENOENT'});
});

test('two projects cannot stop each other through the same service name',async t=>{
 const f=await fixture(t);const other=createManagedServices({...f.options,projectRoot:path.join(f.root,'other')});
 await f.manager.call({action:'start',name:'listener',executable:process.execPath,args:[]});
 assert.equal((await other.call({action:'status',name:'listener'})).registered,false);
 await other.call({action:'remove',name:'listener'});
 assert.equal((await f.manager.call({action:'status',name:'listener'})).running,true);
});

test('systemd preserves literal dollars in cwd and PATH while escaping ExecStart expansion',async t=>{
 const f=await fixture(t,'linux'),cwd=path.join(f.root,'$project%');await mkdir(cwd);
 const manager=createManagedServices({...f.options,commandPath:'/tmp/$tools%:/usr/bin'});
 const result=await manager.call({action:'start',name:'literals',executable:process.execPath,cwd,args:['$HOME','100%']});
 const config=await readFile(result.configFile,'utf8');
 assert.ok(config.includes(`WorkingDirectory="${cwd.replaceAll('%','%%')}"`));
 assert.ok(config.includes('Environment="PATH=/tmp/$tools%%:/usr/bin"'));
 assert.ok(config.includes('"$$HOME" "100%%"'));
});
