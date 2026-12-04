import {spawn} from 'node:child_process';
import {readFile,writeFile,rename,realpath} from 'node:fs/promises';
import path from 'node:path';
import {once} from 'node:events';
import {runtimeRevision,projectServiceIdle} from './runtime-revision.js';
import {localNetworkEnvironment} from './network-environment.js';
import {createBoundedLogSink} from './service-log.js';
import {resolveGlobalEnvFile} from './api-connections.js';
import {refreshProjectSharedContext} from './shared-project-context.js';

// Project files remain isolated; every child loads the same shared installation.
// The supervisor survives an idle update, but an explicit shutdown stays stopped.
export async function startProjectService({kitDir,projectRoot,stubDir,port,host='127.0.0.1',envFile,
 environment=process.env,pollMs=15000}){
 envFile ||= resolveGlobalEnvFile(kitDir,environment);
 const log=await createBoundedLogSink(path.join(projectRoot,'.task-tree-server.log'));
 let child,retiring,stopping=false,finished=false,pendingRevision='',checking,idleSince=0;
 let loaded,resolveDone;
 const done=new Promise(resolve=>{resolveDone=resolve;});
 const stateFile=environment.TASK_TREE_SERVICE_STATE_FILE;
 const finish=async code=>{
  if(finished)return;finished=true;clearInterval(timer);await log.close();resolveDone(code);
 };
 async function launch(){
  // Keep the immutable release in argv so storage maintenance can see which
  // files this process can still import after the shared pointer changes.
  const release=await realpath(kitDir);
  loaded=await runtimeRevision(release);
  await refreshProjectSharedContext({kitDir:release,projectRoot,stubDir:stubDir||path.join(projectRoot,'llm-task-tree')});
  const env=await localNetworkEnvironment({...environment,HOST:host,PORT:String(port),
   TASK_TREE_PROJECT_ROOT:projectRoot,TASK_TREE_STUB_DIR:stubDir,
   ...(envFile&&{TASK_TREE_GLOBAL_ENV_FILE:envFile})});
  if(stopping)return;
  child=spawn(process.execPath,[path.join(release,'server.js')],{cwd:projectRoot,env,stdio:['ignore','pipe','pipe','ipc']});
  child.stdout.on('data',value=>{void log.write(value);});child.stderr.on('data',value=>{void log.write(value);});
  let failed=false;
  child.once('error',error=>{failed=true;void log.write(error.message+'\n');});
  const launched=child;
  let savedShutdown=false,exitTimer;
  child.on('message',message=>{
   if(message?.type!=='task-tree/shutdown-ready'||savedShutdown)return;
   savedShutdown=true;
   // This deadline starts only after the child confirms that execution owners
   // drained and persistence finished. It never limits running Agent work.
   exitTimer=setTimeout(()=>{
    if(launched.exitCode===null&&launched.signalCode===null){
     void log.write('保存已完成，但进程退出未释放；正在回收已退出的执行进程。\n');
     launched.kill('SIGKILL');
    }
   },3000);
   exitTimer.unref();
  });
  child.once('close',code=>{
   clearTimeout(exitTimer);
   if(launched!==retiring)void finish(savedShutdown?0:failed?1:code??1);
  });
  if(child.pid)await writeFile(path.join(projectRoot,'.task-tree-server.pid'),`${child.pid}\n`);
  return release;
 }
 async function checkOnce(){
  if(stopping||finished||!child?.pid)return;
  await refreshProjectSharedContext({kitDir,projectRoot,stubDir:stubDir||path.join(projectRoot,'llm-task-tree')});
  // The bootstrap owns the first port=0 allocation; subsequent generations keep
  // that exact port so every existing bookmark and SSH forward remains valid.
  if(!Number(port)){
   for(const file of [environment.TASK_TREE_REMOTE_READY_FILE,stateFile].filter(Boolean)){
    const record=await readFile(file,'utf8').then(JSON.parse).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(record?.port){port=record.port;break;}
   }
   if(!Number(port))return;
  }
  const desired=await runtimeRevision(kitDir);
  const url=`http://${host}:${port}`;
  if(desired===loaded){
   pendingRevision='';
   // A project nobody is using does not need to hold a heap. Retire the
   // process after a quiet window; the next open restarts it, so no state is
   // lost and idle projects stop competing for this machine's memory.
   const idleExitMs=Number(environment.TASK_TREE_IDLE_EXIT_MS ?? 20*60000);
   if(Number.isFinite(idleExitMs)&&idleExitMs>0){
    // An open page is use even with no run in flight. The server reports its
    // last real client request, so a visible tab is never reclaimed.
    const quietMs=await fetch(url+'/api/project',{headers:{'x-task-tree-probe':'1'},signal:AbortSignal.timeout(1500)})
      .then(async r=>{const body=await r.json();return Number.isFinite(body?.lastActivityAt)?Date.now()-body.lastActivityAt:0;},
        ()=>Infinity);
    if(quietMs>=idleExitMs&&await projectServiceIdle(url,projectRoot))idleSince ||= Date.now();else idleSince=0;
    if(idleSince&&Date.now()-idleSince>=idleExitMs){
     await log.write('项目已空闲，释放进程内存；下次打开时自动启动。\n');
     stopping=true;clearInterval(timer);
     if(child?.exitCode===null&&child?.signalCode===null){try{child.kill('SIGTERM');}catch{}}
     await finish(0);
    }
   }
   return;
  }
  // Two stable observations prevent restarting halfway through a publication.
  if(pendingRevision!==desired){pendingRevision=desired;return;}
  const idle=await projectServiceIdle(url,projectRoot);
  if(stopping)return;
  const identity=await fetch(url+'/api/project',{signal:AbortSignal.timeout(1500)}).then(r=>r.json());
  if(identity.pid!==child.pid||stopping||await realpath(identity.root)!==await realpath(projectRoot))return;
  // Code publication cannot revoke the authorization of a running task.
  // The serving process rechecks ownership after this advisory idle snapshot.
  if(!idle)return;
  retiring=child;
  try{
   const response=await fetch(url+'/api/runtime/reload',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({checkpoint:false}),signal:AbortSignal.timeout(25000)});
   if(!response.ok)return;
   if(child.exitCode===null&&child.signalCode===null)await once(child,'close');
   if(stopping)return;
   await log.write('共享 IDE 已更新；项目空闲，正在加载新版。\n');
   const release=await launch();
   if(stateFile&&!stopping){
    const state=JSON.parse(await readFile(stateFile,'utf8'));
    const next={...state,pid:process.pid,revision:path.basename(release),runtimeRevision:loaded};
    const temp=stateFile+'.'+process.pid+'.tmp';await writeFile(temp,JSON.stringify(next));await rename(temp,stateFile);
   }
  }finally{retiring=null;if(stopping)await finish(0);else if(child.exitCode!==null||child.signalCode!==null)await finish(child.exitCode??1);}
 }
 function check(){
  if(checking)return checking;
  checking=checkOnce().catch(error=>log.write(`共享 IDE 更新暂未生效：${error.message}\n`)).finally(()=>{checking=null;});
  return checking;
 }
 function stop(signal='SIGTERM'){
  if(stopping)return;stopping=true;clearInterval(timer);
  if(child?.exitCode===null&&child?.signalCode===null)child.kill(signal);else void finish(0);
 }
 const timer=setInterval(()=>{void check();},pollMs);timer.unref();
 try{await launch();}catch(error){await log.write(error.message+'\n');await finish(1);throw error;}
 return {done,check,stop};
}
