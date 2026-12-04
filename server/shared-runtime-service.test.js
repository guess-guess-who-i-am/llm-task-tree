import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,rename} from 'node:fs/promises';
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
 res.end(JSON.stringify(req.url==='/api/codex/runs'?{runs:existsSync(root+'/busy')?[{status:'running'}]:[]}:{root,pid:process.pid,build}));});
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
 await symlink(kit,current);const s=await service(t,current,path.join(base,'project'));await s.wait(x=>x.build==='one');
 await symlink(second,current+'.pending');await rename(current+'.pending',current);
 await s.check();await s.check();await s.wait(x=>x.build==='two');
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
