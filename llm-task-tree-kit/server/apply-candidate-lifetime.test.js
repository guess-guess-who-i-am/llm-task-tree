import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {continuationWorkspaceReceipts,resolveContinuationWorkspace} from './retained-node-workspaces.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'apply-candidate-lifetime-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 完成文件并可用\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const manager=createGitWorkspaceManager({projectRoot:root}),other=createGitWorkspaceManager({projectRoot:root});
  const state=await manager.prepare('source');
  const worker=await manager.createWorker('source','node',state.snapshotCommit);
  await writeFile(path.join(worker,'result.txt'),'real delivered result');
  const commit=await manager.commit(worker,'worker output',state.snapshotCommit);
  await manager.integrate(state.integrationPath,commit,state.snapshotCommit);
  return {root,manager,other,state,worker};
}

for(const validate of [false,true])test(`apply candidate cannot be reclaimed between integration and ${validate?'review/publication':'publication'}`,async t=>{
  const {root,manager,other,state}=await fixture(t);
  const integrate=manager.integrate.bind(manager),prepare=manager.prepare.bind(manager);
  let applyPath,observed=0;
  manager.prepare=async(...args)=>{
    const created=await prepare(...args);
    if(String(args[0]).startsWith('apply-'))assert.equal((await other.compactWorkspace(created.integrationPath)).reason,'locked-workspace','creation already owns the lease');
    return created;
  };
  const commitRepairs=manager.commitCandidateRepairs.bind(manager);
  manager.commitCandidateRepairs=async cwd=>{
    if(path.basename(path.dirname(cwd)).startsWith('apply-'))assert.equal((await other.compactWorkspace(cwd)).reason,'locked-workspace','review returning does not end publication protection');
    return commitRepairs(cwd);
  };
  manager.integrate=async(cwd,...args)=>{
    const result=await integrate(cwd,...args);
    if(path.basename(path.dirname(cwd)).startsWith('apply-')){
      applyPath=cwd;observed++;
      assert.deepEqual(await other.compactWorkspace(cwd),{removed:false,reason:'locked-workspace'});
    }
    return result;
  };
  const result=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
    ...(validate?{validateCandidate:async(cwd,_base,candidate)=>{
      assert.equal(candidate.workspaceProtected,true);
      assert.equal((await other.compactWorkspace(cwd)).reason,'locked-workspace');
      assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),'real delivered result');
    }}:{})});
  assert.equal(observed,1);assert.ok(result.appliedFiles.includes('result.txt'));
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'real delivered result');
  await assert.rejects(lstat(applyPath),{code:'ENOENT'},'accepted candidate is released and cleaned');
});

test('failed apply review retains its candidate but releases protection after review settles',async t=>{
  const {manager,other,state}=await fixture(t);let candidatePath;
  await assert.rejects(manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
    validateCandidate:async cwd=>{candidatePath=cwd;throw Object.assign(Error('actual review rejected'),{code:'COMPLETION_REVIEW_FAILED'});}}),
    error=>error.code==='COMPLETION_REVIEW_FAILED'&&error.workspacePath===candidatePath);
  assert.equal(await readFile(path.join(candidatePath,'result.txt'),'utf8'),'real delivered result');
  assert.equal((await other.compactWorkspace(candidatePath)).removed,true,'idle failed candidate can still be reclaimed exactly');
  await manager.restoreWorkspace(candidatePath);
  assert.equal(await readFile(path.join(candidatePath,'result.txt'),'utf8'),'real delivered result');
});

test('a removed candidate does not replace the original review failure with a release error',async t=>{
  const {root,manager,state}=await fixture(t);let candidatePath;
  await assert.rejects(manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
    validateCandidate:async cwd=>{
      candidatePath=cwd;
      // Reproduce an obsolete cleaner removing even a natively locked worktree.
      await rm(cwd,{recursive:true,force:true});
      throw Object.assign(Error('original hook failed'),{code:'HOOK_EXECUTION_FAILED'});
    }}),error=>error.code==='HOOK_EXECUTION_FAILED'&&error.workspacePath===candidatePath);
});

test('release failure is attached without masking the review error or deleting its candidate',async t=>{
  const {manager,state}=await fixture(t),prepare=manager.prepare.bind(manager);let cwd;
  manager.prepare=async(...args)=>{
    const current=await prepare(...args),release=current.protection.release;
    current.protection.release=async()=>{await release();throw Object.assign(Error('release unavailable'),{code:'EACCES'});};
    return current;
  };
  await assert.rejects(manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
    validateCandidate:async candidate=>{cwd=candidate;throw Object.assign(Error('original hook failed'),{code:'HOOK_EXECUTION_FAILED'});}}),
    error=>error.code==='HOOK_EXECUTION_FAILED'&&error.cleanupErrors?.[0]?.code==='EACCES'&&error.workspacePath===cwd);
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),'real delivered result');
});

test('direct execution uses the apply owner protection without attempting a second lock',async t=>{
  const {root,manager,other,state,worker}=await fixture(t);let reviewed=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,workspace:manager,reviewTurn:async options=>{
    reviewed++;
    assert.equal((await other.compactWorkspace(options.cwd)).reason,'locked-workspace');
    assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'real delivered result');
    return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'文件实际可读',evidence:['result.txt读回通过']})};
  }});
  const receipt=await executor.finish({...state,runId:'source',workerPath:worker},{status:'completed',nodeId:'ROOT',objective:'交付result.txt'});
  assert.ok(receipt.appliedFiles.includes('result.txt'));assert.equal(reviewed,1);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'real delivered result');
});

test('invalidated apply keeps its cancelled reviewer protected until it really exits',async t=>{
  const {root,manager,other,state}=await fixture(t);
  let finish,first,attempts=0,cleaned;
  const pending=new Promise(resolve=>finish=resolve),cleanupDone=new Promise(resolve=>cleaned=resolve);
  const cleanup=manager.cleanup.bind(manager);
  manager.cleanup=async value=>{await cleanup(value);if(value.integrationPath===first)cleaned();};
  try {
    const result=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
      validateCandidate:async cwd=>{
        if(++attempts===1){first=cwd;throw Object.assign(Error('observed input changed'),{code:'REVIEW_INPUT_CHANGED',reviewPending:pending});}
        assert.equal((await other.compactWorkspace(first)).reason,'locked-workspace');
        assert.equal(await readFile(path.join(first,'result.txt'),'utf8'),'real delivered result');
      }});
    assert.equal(attempts,2);assert.ok(result.appliedFiles.includes('result.txt'));
    assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'real delivered result');
    assert.equal((await other.compactWorkspace(first)).reason,'locked-workspace');
  } finally {finish();await cleanupDone;}
  await assert.rejects(lstat(first),{code:'ENOENT'});
});

test('changed-input cancellation retires only the disposable attempt before a stopped review resumes',async t=>{
  const {root,manager,state,worker}=await fixture(t);
  const run={checkpoint:{...state,workerPath:worker},workspacePath:worker,retainedWorkspaces:[],integrationTimings:[]};
  const reviewed=[];
  const executor=createDirectNodeWorkspace({projectRoot:root,workspace:manager,reviewTurn:async({cwd})=>{
    reviewed.push(cwd);
    if(reviewed.length===1)throw Object.assign(Error('observed input changed'),{code:'REVIEW_INPUT_CHANGED',file:'input.txt'});
    await writeFile(path.join(cwd,'review-repair.txt'),'new repair must survive interruption');
    throw Object.assign(Error('review interrupted'),{code:'HOOK_EXECUTION_FAILED'});
  }});
  await assert.rejects(executor.finish({...state,runId:'source',workerPath:worker},{status:'completed',nodeId:'ROOT',objective:'交付真实文件',
    onRetainedWorkspace:entry=>run.retainedWorkspaces.push(entry),
    onTiming:sample=>{run.integrationTimings.push(sample);run.retainedWorkspaces=continuationWorkspaceReceipts(run);}}),error=>{
    run.workspacePath=error.workspacePath;
    run.retainedWorkspaces.push(...error.retainedWorkspaces);
    return error.code==='COMPLETION_REVIEW_FAILED'&&error.review?.causeCode==='HOOK_EXECUTION_FAILED';
  });
  assert.equal(reviewed.length,2);
  assert.ok(!run.retainedWorkspaces.some(entry=>entry.workspacePath===reviewed[0]));
  const continuation=await resolveContinuationWorkspace({projectRoot:root,run});
  assert.equal(continuation.workerPath,reviewed[1]);
  assert.equal(await readFile(path.join(continuation.workerPath,'review-repair.txt'),'utf8'),'new repair must survive interruption');
});
