import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseCompletionReview,completionReviewFailure} from './node-completion-review.js';
import {runReviewRepairCycle} from './review-repair-cycle.js';
import {assignReviewRepairJobs,createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

test('failed without findings is corrected by the reviewer, never manufactured into a repair',()=>{
  for(const extra of [{},{issues:[]},{advisories:[{id:'A',problem:'可选补充'}]}]){
    assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',reason:'尚不能确认',evidence:['未取得决定性证据'],...extra})),
      error=>error.review?.failureCategory==='review-format');
    assert.throws(()=>assignReviewRepairJobs([{taskId:'a'}],{verdict:'failed',reason:'尚不能确认',...extra}),/具体.*问题|可执行.*问题/);
  }
});

test('host retains a candidate unchanged for unclassified, advisory-only or externally blocked review',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-disposition-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const artifact=path.join(root,'result.txt');await writeFile(artifact,'已有成果');
  for(const review of [
    {verdict:'failed',reason:'尚不能确认'},
    {verdict:'failed',reason:'需要补充',advisories:[{id:'A',problem:'可选附录'}]},
    {verdict:'failed',failureCategory:'product-rejected',reason:'没有具体问题'},
    {verdict:'blocked',reason:'测试数据库离线',evidence:['连接返回 ECONNREFUSED']}
  ]){
    let repairs=0,commits=0;
    await assert.rejects(runReviewRepairCycle({candidatePath:root,review:async()=>review,
      repair:async()=>{repairs++;await writeFile(artifact,'猜测修改');},commit:async()=>{commits++;}}),
      error=>error.code==='COMPLETION_REVIEW_FAILED'&&error.workspacePath===root
        &&error.review.repairStatus===(review.verdict==='blocked'?'blocked':'no-actionable-issues'));
    assert.equal(repairs,0);assert.equal(commits,0);assert.equal(await readFile(artifact,'utf8'),'已有成果');
  }
});

test('external blockers are explicit unfinished outcomes rather than product rejection or pass',()=>{
  const review={verdict:'blocked',reason:'真实采集依赖外部来源上线',evidence:['远端未连接；候选无可复现的实现错误']};
  assert.deepEqual(parseCompletionReview(JSON.stringify(review)),review);
  const error=completionReviewFailure(review);
  assert.equal(error.failureCategory,'review-blocked');
  assert.match(error.message,/验收受阻|外部.*阻/);
  assert.doesNotMatch(error.message,/需要修复|验收发现阻断目标的问题/);
  assert.throws(()=>parseCompletionReview(JSON.stringify({...review,issues:[{id:'R',problem:'实际实现错误'}]})),{code:'COMPLETION_REVIEW_FAILED'});
});

test('a fresh reviewer receives previous findings and evidence without replaying the execution history',async()=>{
  const first={verdict:'failed',reason:'接口返回错误',issues:[{id:'R',problem:'返回0而非42',files:['api.js']}],evidence:['同一接口实际返回0']};
  let repairs=0;
  const final=await runReviewRepairCycle({candidatePath:'/candidate',review:async(attempt,previousReview)=>{
    if(!attempt){assert.equal(previousReview,undefined);return first;}
    assert.deepEqual(previousReview,first);return {verdict:'pass',reason:'修复验证通过'};
  },repair:async()=>{repairs++;}});
  assert.equal(final.verdict,'pass');assert.equal(repairs,1);
});

test('an unclassified maintenance label alone cannot cause a speculative repair',async()=>{
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'failed',reason:'维护有问题',failureCategory:'task-tree-maintenance'}),
    repair:async()=>assert.fail('缺少实际维护码，不能交回执行')}),error=>error.review.repairStatus==='no-actionable-issues');
  const assigned=assignReviewRepairJobs([{taskId:'a'}],{failureCategory:'task-tree-maintenance',maintenanceIssues:['TREE_NOT_UPDATED'],reason:'节点未更新'});
  assert.equal(assigned[0].issues[0].id,'TREE_NOT_UPDATED');
});

test('standalone parallel candidate blocked by an external service never starts repair or publishes',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-blocked-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'parallel-blocked-workers-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Review Test']);await git(['config','user.email','review@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 完成接口并核对数据库\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let repairs=0,reviews=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{const task=options.prompt.match(/^Task id: (.+)$/m)[1];await writeFile(path.join(options.cwd,task+'.txt'),task);return {status:'completed',output:JSON.stringify({event:'completed',evidence:task+'.txt'})};},
    repairTurn:async()=>{repairs++;assert.fail('外部服务离线不能触发业务返修');},
    reviewTurn:async()=>{reviews++;return {status:'completed',output:JSON.stringify({verdict:'blocked',reason:'必要数据库未上线，服务恢复后续接验收',evidence:['实际连接被拒绝']})};}
  });
  const started=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`交付${taskId}.txt`,writeSet:[taskId+'.txt'],dependsOn:[]})),{incremental:false,finalReviewOnly:true,objective:'完成两个文件并核对真实数据库'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'failed');assert.equal(done.review.verdict,'blocked');assert.equal(repairs,0);assert.equal(reviews,1);
  await assert.rejects(readFile(path.join(root,'a.txt')),{code:'ENOENT'});
  assert.equal(await readFile(path.join(done.workspacePath,'a.txt'),'utf8'),'a');
});
