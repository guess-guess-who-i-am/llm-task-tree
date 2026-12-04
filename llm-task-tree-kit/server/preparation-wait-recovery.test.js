import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,access} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {captureReviewInputs} from './review-input-materials.js';
import {pythonEnvironmentRoots} from './python-environments.js';
import {createAgentRuntime} from './agent-runtime.js';

const tree='# LLM Task Graph\n## ROOT - 完成交付\n- Problem: 完成真实成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'preparation-wait-'));
 t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}));
 await writeFile(path.join(root,'task-tree.md'),tree);return root;
}

test('Stop reaches the snapshot operation and joins its cleanup before settling',{timeout:10000},async t=>{
 const root=await fixture(t),entered=deferred(),release=deferred();let received,cleaned=false,calls=0;
 const workspace={async prepare(id,options){received=options?.signal;entered.resolve();
  try{await new Promise((resolve,reject)=>{release.promise.then(resolve);if(received?.aborted)reject(received.reason);else received?.addEventListener('abort',()=>reject(received.reason),{once:true});});}
  finally{await new Promise(resolve=>setTimeout(resolve,20));cleaned=true;}
  return {integrationPath:root,snapshotCommit:'base'};
 }};
 const api=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>{calls++;assert.fail('no workers after Stop');}});
 t.after(async()=>{release.resolve();await api.drain();});
 const run=await api.start([{taskId:'worker',nodeId:'ROOT',instruction:'保存业务成果'}]);await entered.promise;
 await api.stop(run.id);
 const done=await Promise.race([api.wait(run.id),new Promise(resolve=>setTimeout(()=>resolve(null),200))]);
 assert.ok(done,'Stop must cancel the real snapshot, not remain stopping until unrelated work completes');
 assert.equal(received?.aborted,true);assert.equal(done.status,'stopped');assert.equal(cleaned,true);assert.equal(calls,0);
});

for(const midflight of [false,true])test(`persistent worker checkout honors ${midflight?'in-flight':'pre-existing'} cancellation`,{timeout:15000},async t=>{
 const root=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root}),controller=new AbortController();
 const baseline=await manager.prepare('seed',{materialize:false});
 const reason=new DOMException('取消本分支准备','AbortError');
 if(midflight)manager.setTimingObserver(row=>{if(row.phase==='worktree-clone-stage')controller.abort(reason);});
 else controller.abort(reason);
 await assert.rejects(manager.createWorker('cancelled','worker',baseline.snapshotCommit,{contextKey:'cancelled-context',persistentContext:true,signal:controller.signal}),error=>error===reason||error.code==='ABORT_ERR');
 const workers=await gitCommand(root,['worktree','list','--porcelain']);
 assert.doesNotMatch(workers,/cancelled-context/,'no registered checkout survives cancellation before registration');
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
});

test('cancelled input capture and environment inventory stop before opening their source',{timeout:10000},async t=>{
 const root=await fixture(t),controller=new AbortController();controller.abort(new DOMException('停止准备输入','AbortError'));
 await writeFile(path.join(root,'input.txt'),'真实输入');
 await assert.rejects(captureReviewInputs({sourceRoot:root,snapshotRoot:path.join(root,'snapshots'),paths:['input.txt'],signal:controller.signal}),{name:'AbortError'});
 await assert.rejects(access(path.join(root,'snapshots')),{code:'ENOENT'});
});

test('environment discovery honors cancellation instead of continuing metadata scans',async t=>{
 const root=await fixture(t),controller=new AbortController();controller.abort(new DOMException('停止扫描','AbortError'));
 await assert.rejects(pythonEnvironmentRoots(root,['src/main.py'],{signal:controller.signal}),{name:'AbortError'});
});

test('an input that arrives after startup is handed off instead of accepting a stale external blocker',{timeout:30000},async t=>{
 const root=await fixture(t);let api,calls=0;
 t.after(async()=>{await api?.drain();});
 await writeFile(path.join(root,'.gitignore'),'intake/\n');
 api=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  calls++;assert.match(options.prompt,/输入待调查/);
  await mkdir(path.join(root,'intake'),{recursive:true});await writeFile(path.join(root,'intake/source.txt'),'来自真实生产者的内容');
  const result=await options.toolHandler('task_tree_delivery_blocked',{kind:'external-dependency',reason:'当前分支缺少 intake/source.txt',
   evidence:['启动时读取 intake/source.txt 返回不存在'],recovery:{condition:'原始内容可读取',action:'请补充来源内容'}});
  assert.equal(result.recovered,true,'the host rechecks known source paths before ending this worker');
  assert.equal(await readFile(path.join(options.cwd,'intake/source.txt'),'utf8'),'来自真实生产者的内容');
  await writeFile(path.join(options.cwd,'result.txt'),'已消费原件完成业务');
  return {status:'completed',output:'已完成，不需要用户手动交接'};
 }});
 const run=await api.start([{taskId:'consumer',nodeId:'ROOT',instruction:'读取真实输入形成业务成果',inputPaths:['intake/source.txt']}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
 const done=await api.wait(run.id);await api.drain();assert.equal(done.status,'accepted',done.error);assert.equal(calls,1);
 assert.ok(!done.jobs[0].deliveryBlocker);assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'已消费原件完成业务');
});

test('normal first-turn instructions explain active input acquisition before a failure occurs',async t=>{
 const root=await fixture(t),runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 assert.ok(/缺少输入.*主动/.test(runtime.systemPrompt),'normal execution must receive input acquisition guidance');
 assert.match(runtime.systemPrompt,/已有成果|来源项目/);assert.match(runtime.systemPrompt,/真实.*外部|外部.*真实/);
 assert.match(runtime.systemPrompt,/不能伪造/);
});
