import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,rename,realpath} from 'node:fs/promises';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {startProjectService} from './shared-runtime-service.js';

async function fixture(t){
 const base=await mkdtemp(path.join(os.tmpdir(),'shared-ide-service-'));
 t.after(()=>rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
 const kit=path.join(base,'kit');await mkdir(path.join(kit,'server'),{recursive:true});await mkdir(path.join(kit,'scripts'));
 await writeFile(path.join(kit,'server.js'),`import {createServer} from 'node:http';import {existsSync} from 'node:fs';
 const root=process.env.TASK_TREE_PROJECT_ROOT;const build='one';
 const server=createServer((req,res)=>{
 if(req.url==='/api/runtime/reload'){
  if(existsSync(root+'/busy')||existsSync(root+'/late-busy')){res.statusCode=409;return res.end();}
  res.statusCode=202;res.end();return setImmediate(()=>server.close(()=>process.exit(0)));
 }
 res.end(JSON.stringify(req.url==='/api/codex/runs?view=status'?{runs:existsSync(root+'/busy')?[{status:'running'}]:[]}:{root,pid:process.pid,build,entry:process.argv[1],envFile:process.env.TASK_TREE_GLOBAL_ENV_FILE}));});
 server.listen(Number(process.env.PORT),'127.0.0.1');process.on('SIGTERM',()=>server.close(()=>process.exit(0)));`);
 return {base,kit};
}
async function service(t,kit,root){
 await mkdir(root);const listener=createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 const port=listener.address().port;await new Promise(r=>listener.close(r));
 const running=await startProjectService({kitDir:kit,projectRoot:root,stubDir:root,port,host:'127.0.0.1',pollMs:60000});
 t.after(async()=>{running.stop();await running.done;});
 const info=async()=>fetch(`http://127.0.0.1:${port}/api/project`).then(r=>r.json());
 const wait=async predicate=>{const until=Date.now()+5000;while(Date.now()<until){const value=await info().catch(()=>null);if(value&&predicate(value))return value;await new Promise(r=>setTimeout(r,20));}assert.fail('service did not reach expected generation');};
 return {...running,info,wait};
}
test('two projects share one source, refresh independently when idle and preserve project data',async t=>{
 const {base,kit}=await fixture(t),aRoot=path.join(base,'a'),bRoot=path.join(base,'b');
 const a=await service(t,kit,aRoot),b=await service(t,kit,bRoot);
 const firstA=await a.wait(x=>x.build==='one'),firstB=await b.wait(x=>x.build==='one');
 await writeFile(path.join(aRoot,'task-tree.md'),'preserved');await writeFile(path.join(bRoot,'busy'),'');
 await writeFile(path.join(kit,'server.js'),(await readFile(path.join(kit,'server.js'),'utf8')).replace("build='one'","build='two'"));
 await Promise.all([a.check(),b.check()]);
 assert.equal((await a.info()).pid,firstA.pid,'do not reload a possibly partial source publication');
 await Promise.all([a.check(),b.check()]);
 assert.notEqual((await a.wait(x=>x.build==='two')).pid,firstA.pid);
 assert.equal((await b.info()).pid,firstB.pid,'running work is never interrupted');
 await rm(path.join(bRoot,'busy'));await b.check();await b.wait(x=>x.build==='two');
 assert.equal(await readFile(path.join(aRoot,'task-tree.md'),'utf8'),'preserved');
});
test('a shared release pointer updates an already open project without another project launch',async t=>{
 const {base,kit}=await fixture(t),second=path.join(base,'second'),current=path.join(base,'current');
 await mkdir(path.join(second,'server'),{recursive:true});await mkdir(path.join(second,'scripts'));
 await writeFile(path.join(second,'server.js'),(await readFile(path.join(kit,'server.js'),'utf8')).replace("build='one'","build='two'"));
 await symlink(kit,current);const s=await service(t,current,path.join(base,'project'));const first=await s.wait(x=>x.build==='one');
 assert.equal(first.entry,await realpath(path.join(kit,'server.js')));
 await symlink(second,current+'.pending');await rename(current+'.pending',current);
 await s.check();await s.check();const secondInfo=await s.wait(x=>x.build==='two');
 assert.equal(secondInfo.entry,await realpath(path.join(second,'server.js')));
});
test('a supervisor without an explicit env path passes the shared configuration owner to every child',async t=>{
 const {base,kit}=await fixture(t);
 await writeFile(path.join(base,'.env'),'# fixture owner; no credentials\n');
 const s=await service(t,kit,path.join(base,'project'));
 assert.equal((await s.wait(()=>true)).envFile,path.join(base,'.env'));
});

test('unchanged code keeps its warm process; explicit stop never restarts it',async t=>{
 const {base,kit}=await fixture(t),s=await service(t,kit,path.join(base,'project'));
 const first=await s.wait(()=>true);await s.check();await s.check();assert.equal((await s.info()).pid,first.pid);
 s.stop();assert.equal(await s.done,0);await s.check();await assert.rejects(s.info());
});
test('a task admitted after the idle probe postpones the reload',async t=>{
 const {base,kit}=await fixture(t),root=path.join(base,'project'),s=await service(t,kit,root);
 const first=await s.wait(()=>true);await writeFile(path.join(root,'late-busy'),'');
 await writeFile(path.join(kit,'server.js'),(await readFile(path.join(kit,'server.js'),'utf8')).replace("build='one'","build='two'"));
 await s.check();await s.check();assert.equal((await s.info()).pid,first.pid);
 await rm(path.join(root,'late-busy'));await s.check();await s.wait(x=>x.build==='two');
});

test('standalone work delays refresh but saved evidence does not block it after the work pauses',async t=>{
 const {base,kit}=await fixture(t),root=path.join(base,'project'),s=await service(t,kit,root);
 const first=await s.wait(x=>x.build==='one'),dir=path.join(root,'.task-tree-runs');await mkdir(dir);
 const evidencePath=path.join(dir,'batch-engine.batch-module-evidence-7bfbdc33.json');
 const evidence=JSON.stringify({taskId:'batch-engine',modulePath:'src/batch.js',checks:['passed']});
 await writeFile(evidencePath,evidence);
 const runPath=path.join(dir,'012ee81c-9803-481d-8fc4-a28cd644f42b.json');
 await writeFile(runPath,JSON.stringify({id:'012ee81c-9803-481d-8fc4-a28cd644f42b',status:'running',jobs:[]}));
 await writeFile(path.join(root,'task-tree.md'),'project data survives');
 await writeFile(path.join(kit,'server.js'),(await readFile(path.join(kit,'server.js'),'utf8')).replace("build='one'","build='two'"));
 await s.check();await s.check();assert.equal((await s.info()).pid,first.pid,'standalone work is not interrupted');
 await writeFile(runPath,JSON.stringify({id:'012ee81c-9803-481d-8fc4-a28cd644f42b',status:'paused',jobs:[]}));
 await s.check();assert.notEqual((await s.wait(x=>x.build==='two')).pid,first.pid);
 assert.equal(await readFile(evidencePath,'utf8'),evidence);
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),'project data survives');
});

test('checkpoint-capable busy generation keeps running until actual idle before upgrading',async t=>{
 const {base,kit}=await fixture(t),root=path.join(base,'project');
 const source=(await readFile(path.join(kit,'server.js'),'utf8')).replace('{root,pid:process.pid,build}', '{root,pid:process.pid,build,runtimeCapabilities:{checkpointReload:true}}');
 await writeFile(path.join(kit,'server.js'),source.replace("if(existsSync(root+'/busy')||existsSync(root+'/late-busy')){res.statusCode=409;return res.end();}",`
 const chunks=[];req.on('data',chunk=>chunks.push(chunk));req.on('end',async()=>{const body=Buffer.concat(chunks).toString('utf8');
  const {writeFile,rm}=await import('node:fs/promises');
  if(existsSync(root+'/busy')){
   if(!JSON.parse(body||'{}').checkpoint){res.statusCode=409;return res.end();}
   await writeFile(root+'/checkpoint.json',JSON.stringify({workerPath:root+'/candidate',status:'stopped'}));
   await rm(root+'/busy');
  }
  res.statusCode=202;res.end();setImmediate(()=>server.close(()=>process.exit(0)));
 });return;
 `));
 const s=await service(t,kit,root),first=await s.wait(x=>x.build==='one');
 await mkdir(path.join(root,'candidate'));await writeFile(path.join(root,'candidate/result.txt'),'verified saved output');await writeFile(path.join(root,'busy'),'');
 await writeFile(path.join(kit,'server.js'),(await readFile(path.join(kit,'server.js'),'utf8')).replace("build='one'","build='two'"));
 await s.check();await s.check();
 assert.equal((await s.info()).pid,first.pid,'publication must not interrupt a running task');
 await assert.rejects(readFile(path.join(root,'checkpoint.json')),{code:'ENOENT'});
 await rm(path.join(root,'busy'));await s.check();
 const next=await s.wait(x=>x.build==='two');assert.notEqual(next.pid,first.pid);
 assert.equal(await readFile(path.join(root,'candidate/result.txt'),'utf8'),'verified saved output');
 await assert.rejects(readFile(path.join(root,'checkpoint.json')),{code:'ENOENT'});
});

test('a persisted shutdown acknowledgement releases a child stuck in native exit',{timeout:15000},async t=>{
 const {base,kit}=await fixture(t),root=path.join(base,'project');
 let source=await readFile(path.join(kit,'server.js'),'utf8');
 source=source.replace("process.on('SIGTERM',()=>server.close(()=>process.exit(0)));",`process.on('SIGTERM',async()=>{
 const {writeFile}=await import('node:fs/promises');await writeFile(root+'/saved.txt','saved before exit');
 process.send?.({type:'task-tree/shutdown-ready'});
 });`);
 await writeFile(path.join(kit,'server.js'),source);
 const s=await service(t,kit,root);await s.wait(()=>true);s.stop();
 const result=await Promise.race([s.done,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('saved child held port forever')),9000);timer.unref();})]);
 assert.equal(result,0);assert.equal(await readFile(path.join(root,'saved.txt'),'utf8'),'saved before exit');
 await assert.rejects(s.info());
});

test('shutdown without saved acknowledgement never force-kills a worker still saving',{timeout:15000},async t=>{
 const {base,kit}=await fixture(t),root=path.join(base,'project');
 const source=(await readFile(path.join(kit,'server.js'),'utf8')).replace("process.on('SIGTERM',()=>server.close(()=>process.exit(0)));",`process.on('SIGTERM',()=>{});`);
 await writeFile(path.join(kit,'server.js'),source);
 const s=await service(t,kit,root),first=await s.wait(()=>true);
 // The fixture intentionally ignores stop. Always clean it up after the check.
 try{
  s.stop();await new Promise(resolve=>setTimeout(resolve,3300));
  assert.equal((await s.info()).pid,first.pid,'no persistence acknowledgement means no forced exit');
 }finally{try{process.kill(first.pid,'SIGKILL');}catch{}await s.done;}
});
