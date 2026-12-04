import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createAgentRuntime} from './agent-runtime.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';
import {executionErrorDetails} from './execution-error.js';
import {completionReviewInterruption} from './node-completion-review.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';

for(const shared of [false,true])test(`deleted Hook cwd retains source and ENOENT through ${shared?'shared RPC':'local runtime'}`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'hook-cwd-'));
  const cwd=path.join(root,'candidate'),home=path.join(root,'home');
  await mkdir(cwd);await mkdir(home);
  const hookSource=path.join(home,'hooks.json');
  await writeFile(hookSource,JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'printf "{}"'}]}]}}));
  const settings={cwd,homeDir:home,codexHome:home};
  const runtime=shared?await createSharedAgentRuntime({...settings,socketPath:path.join(root,'worker.sock')})
    :await createAgentRuntime({...settings,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();if(shared)try{process.kill(runtime.worker.pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
  await rm(cwd,{recursive:true});
  await assert.rejects(runtime.hooks('Stop'),error=>{
    assert.equal(error.code,'WORKSPACE_DIRECTORY_MISSING');
    assert.equal(error.workspacePath,cwd);assert.equal(error.hookSource,hookSource);
    assert.equal(error.hookEvent,'Stop');assert.equal(error.cause.code,'ENOENT');
    const transported=executionErrorDetails(error);
    assert.equal(transported.workspacePath,cwd);assert.equal(transported.cause.code,'ENOENT');
    const wrapped=Object.assign(new Error('Stop failed',{cause:error}),transported,{cause:error,code:'HOOK_EXECUTION_FAILED',causeCode:error.code,stage:'postflight'});
    const review=completionReviewInterruption(wrapped).review;
    assert.equal(review.failureCategory,'workspace-unavailable');
    assert.equal(review.causeCode,'WORKSPACE_DIRECTORY_MISSING');
    assert.equal(review.workspacePath,cwd);assert.equal(review.hookSource,hookSource);
    return true;
  });
  assert.equal(await readFile('/bin/sh').then(b=>b.length>0),true);
});

test('Node reports the same shell ENOENT for a removed cwd even when shell exists',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'spawn-cwd-repro-'));await rm(root,{recursive:true});
  const error=await new Promise(resolve=>spawn('printf ok',{cwd:root,shell:true}).once('error',resolve));
  assert.equal(error.code,'ENOENT');assert.equal(error.path,'/bin/sh');
});

test('review candidate remains protected until an invalidated reviewer actually finishes',{timeout:10000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'hook-review-lifecycle-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 测试\n- Problem: 测试\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
  await writeFile(path.join(root,'input.txt'),'original');
  const workspace=createGitWorkspaceManager({projectRoot:root}),other=createGitWorkspaceManager({projectRoot:root});
  const state={...await workspace.prepare('lifecycle'),runId:'lifecycle'};
  let finish,entered,cancelled;const aborted=new Promise(r=>cancelled=r),started=new Promise(r=>entered=r),pending=new Promise(r=>finish=r);let count=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
    if(++count>1)throw Object.assign(new Error('end test after refreshed candidate'),{code:'TEST_END'});
    options.signal.addEventListener('abort',cancelled,{once:true});
    options.onNotification({method:'tool/started',params:{toolName:'read_file',arguments:{path:'input.txt'}}});
    await new Promise(r=>setTimeout(r,30));
    entered(options.cwd);await pending;return {status:'completed',output:'{"verdict":"pass","reason":"checked","evidence":["checked"]}'};
  }});
  let rejected;const running=executor.reviewIntegrated(state,{nodeId:'ROOT',objective:'测试验收生命周期',reviewScopeFiles:['input.txt']}).catch(e=>{rejected=e;});
  const candidate=await started;
  try{
    await writeFile(path.join(root,'input.txt'),'changed while reviewing');
    // Give the input watcher time to cancel the review. Its model/Stop phase
    // deliberately stays alive until `finish`, as a real cancellation can.
    let deadline;
    try{await Promise.race([aborted,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('input watcher did not invalidate observed input')),3000);})]);}
    finally{clearTimeout(deadline);}
    await new Promise(r=>setTimeout(r,20));
    const result=await other.compactWorkspace(candidate);
    assert.equal(result.removed,false,'an invalidated but unfinished reviewer still owns its cwd');
    assert.equal(result.reason,'locked-workspace');
  }finally{finish();await running;}
  assert.ok(rejected);
});
