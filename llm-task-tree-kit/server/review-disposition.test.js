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
import {readStoredRun} from './shared-context-storage.js';

test('failed without findings is corrected by the reviewer, never manufactured into a repair',()=>{
  for(const extra of [{},{issues:[]},{advisories:[{id:'A',problem:'可选补充'}]}]){
    assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',reason:'尚不能确认',evidence:['未取得决定性证据'],...extra})),
      error=>error.review?.failureCategory==='review-format');
    assert.throws(()=>assignReviewRepairJobs([{taskId:'a'}],{verdict:'failed',reason:'尚不能确认',...extra}),/具体.*问题|可执行.*问题/);
  }
});

test('host retains a candidate unchanged for unclassified or advisory-only review',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-disposition-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const artifact=path.join(root,'result.txt');await writeFile(artifact,'已有成果');
  for(const review of [
    {verdict:'failed',reason:'尚不能确认'},
    {verdict:'failed',reason:'需要补充',advisories:[{id:'A',problem:'可选附录'}]},
    {verdict:'failed',failureCategory:'product-rejected',reason:'没有具体问题'}
  ]){
    let repairs=0,commits=0;
    await assert.rejects(runReviewRepairCycle({candidatePath:root,review:async()=>review,
      repair:async()=>{repairs++;await writeFile(artifact,'猜测修改');},commit:async()=>{commits++;}}),
      error=>error.code==='COMPLETION_REVIEW_FAILED'&&error.workspacePath===root
        &&error.review.repairStatus==='no-actionable-issues');
    assert.equal(repairs,0);assert.equal(commits,0);assert.equal(await readFile(artifact,'utf8'),'已有成果');
  }
});

test('external blockers are explicit unfinished outcomes rather than product rejection or pass',()=>{
  const review={verdict:'blocked',reason:'真实采集依赖外部来源上线',evidence:['远端未连接；候选无可复现的实现错误']};
  assert.deepEqual(parseCompletionReview(JSON.stringify(review)),review);
  const error=completionReviewFailure(review);
  assert.equal(error.failureCategory,'review-blocked');
  assert.match(error.message,/待补充必要条件/);
  assert.doesNotMatch(error.message,/需要修复|验收发现阻断目标的问题/);
  assert.throws(()=>parseCompletionReview(JSON.stringify({...review,issues:[{id:'R',problem:'实际实现错误'}]})),{code:'COMPLETION_REVIEW_FAILED'});
});

test('a fresh reviewer receives previous findings and evidence without replaying the execution history',async()=>{
  const first={verdict:'failed',reason:'接口返回错误',issues:[{id:'R',problem:'返回0而非42',files:['api.js']}],evidence:['同一接口实际返回0']};
  let repairs=0;
  const final=await runReviewRepairCycle({candidatePath:'/candidate',review:async(attempt,previousReview)=>{
    if(!attempt){assert.equal(previousReview,undefined);return first;}
    const {repairHistory,repeatedGoalFailures,repairDelta,...finding}=previousReview;
    assert.deepEqual(repairDelta,{known:false},'缺少宿主改动回执是未知，不是假定没有改动');
    assert.deepEqual(finding,first);assert.deepEqual(repairHistory,[]);assert.equal(repeatedGoalFailures,0);
    return {verdict:'pass',reason:'修复验证通过'};
  },repair:async()=>{repairs++;}});
  assert.equal(final.verdict,'pass');assert.equal(repairs,1);
});

test('an unclassified maintenance label alone cannot cause a speculative repair',async()=>{
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'failed',reason:'维护有问题',failureCategory:'task-tree-maintenance'}),
    repair:async()=>assert.fail('缺少实际维护码，不能交回执行')}),error=>error.review.repairStatus==='no-actionable-issues');
  const assigned=assignReviewRepairJobs([{taskId:'a'}],{failureCategory:'task-tree-maintenance',maintenanceIssues:['TREE_NOT_UPDATED'],reason:'节点未更新'});
  assert.equal(assigned[0].issues[0].id,'TREE_NOT_UPDATED');
});

test('reviewer prerequisite observation is investigated by execution before the real Git candidate is accepted',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-blocked-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'parallel-blocked-workers-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Review Test']);await git(['config','user.email','review@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 完成接口并核对数据库\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let repairs=0,reviews=0,workers=0,ready=false;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{workers++;const task=options.prompt.match(/^Task id: (.+)$/m)[1];await writeFile(path.join(options.cwd,task+'.txt'),task);return {status:'completed',output:JSON.stringify({event:'completed',evidence:task+'.txt'})};},
    repairTurn:async()=>{repairs++;ready=true;return {status:'completed',output:JSON.stringify({event:'completed',evidence:'核对真实服务并恢复连接，已有文件保留'})};},
    reviewTurn:async()=>{reviews++;return {status:'completed',output:JSON.stringify(ready?{verdict:'pass',reason:'外部服务恢复，已有两个文件验收通过'}:{verdict:'blocked',reason:'必要数据库未上线，服务恢复后续接验收',evidence:['实际连接被拒绝']})};}
  });
  const started=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`交付${taskId}.txt`,writeSet:[taskId+'.txt'],dependsOn:[]})),{incremental:false,finalReviewOnly:true,objective:'完成两个文件并核对真实数据库'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(done.review.verdict,'pass');
  assert.equal(done.reviewRepairs?.length,1);
  assert.equal(workers,2,'恢复条件不重跑已完成Worker');
  assert.equal(reviews,2);assert.equal(repairs,1);
  assert.equal(await readFile(path.join(root,'a.txt'),'utf8'),'a');
  assert.equal(await readFile(path.join(root,'b.txt'),'utf8'),'b');
});

test('an explicitly blocked repair retains new evidence without starting another review or repair',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-blocked-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'repair-blocked-workers-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Review Test']);await git(['config','user.email','review@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 完成真实输入验证\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let repairs=0,reviews=0;
  const reason='正式题本需要权利人授权；已核读来源并保存申请草稿，尚未收到回复。收到授权与真人记录后续接。';
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'已有实现');return {status:'completed',output:'已有实现保留'};},
    repairTurn:async options=>{repairs++;assert.deepEqual(options.outputSchema?.properties?.event?.enum,['completed','blocked']);await writeFile(path.join(options.cwd,'authorization.txt'),reason);
      return {status:'completed',recoveryVerified:true,output:JSON.stringify({event:'blocked',evidence:reason})};},
    reviewTurn:async()=>{reviews++;return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'真实输入未取得',
      issues:[{id:'R1',problem:'取得真实输入后验证',files:['result.txt']}],evidence:['当前输入不全']})};}
  });
  const started=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'完成真实输入验证',writeSet:['result.txt']}],
    {incremental:false,finalReviewOnly:true,objective:'使用真实输入完成验证'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'blocked');assert.equal(done.review.verdict,'blocked');
  assert.equal(repairs,1);assert.equal(reviews,1,'an explicit blocker is not a claimed fix to recheck');
  assert.match(done.error,/权利人授权/);
  assert.equal(done.reviewRepairs[0].status,'blocked');
  assert.ok(done.reviewRepairs[0].commit);
  assert.equal(await readFile(path.join(done.workspacePath,'authorization.txt'),'utf8'),reason);
  assert.equal(await readFile(path.join(done.workspacePath,'result.txt'),'utf8'),'已有实现');
  await assert.rejects(readFile(path.join(root,'authorization.txt')),{code:'ENOENT'});
});

test('real incompatible Git merge preserves completed workers and blocks only integration and its consumer',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'merge-coordination-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'merge-coordination-workers-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Fixture']);await git(['config','user.email','fixture@invalid']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 合并\n- Problem: 合并两个独立成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'result.txt'),'base');await git(['add','.']);await git(['commit','-m','base']);
  let workers=0,resolvers=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      if(options.executionMode==='merge-conflict'){
        resolvers++;await options.toolHandler('merge_conflict_read',{path:'result.txt'});
        try{await options.toolHandler('merge_conflict_blocked',{reason:'两支对字段含义的定义互斥，需确认采用定义'});}
        catch(error){return {status:'blocked',error};}
        assert.fail('must not pretend resolved');
      }
      workers++;const task=options.prompt.match(/^Task id: (.+)$/m)[1];
      await writeFile(path.join(options.cwd,'result.txt'),task);
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'result.txt'})};
    },reviewTurn:async()=>assert.fail('未整合不能进入最终验收')});
  const started=await coordinator.start([
    {taskId:'a',nodeId:'ROOT',instruction:'实现定义a',writeSet:['result.txt']},
    {taskId:'b',nodeId:'ROOT',instruction:'实现定义b',writeSet:['result.txt']},
    {taskId:'c',nodeId:'ROOT',instruction:'使用已整合的定义',dependsOn:['a','b'],dependencyReason:'消费两个新定义'}
  ],{incremental:false,finalReviewOnly:true,objective:'保留两种定义的有效意图'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'blocked',done.error);assert.equal(workers,2);assert.equal(resolvers,1);
  const blocked=done.jobs.find(job=>job.failure?.code==='MERGE_CONFLICT_BLOCKED');
  assert.equal(blocked.status,'blocked');assert.equal(blocked.workerCompleted,true);
  const stored=await readStoredRun(path.join(root,'.task-tree-runs',started.id+'.json'));
  const savedJob=stored.jobs.find(job=>job.taskId===blocked.taskId);
  assert.match(savedJob.workspaceCheckpoint.commit,/^[a-f0-9]{40,64}$/);
  assert.equal((await git(['show',`${savedJob.workspaceCheckpoint.commit}:result.txt`])).stdout,blocked.taskId);
  assert.equal(done.jobs.find(job=>job.taskId==='c').status,'blocked');
  assert.match(done.jobs.find(job=>job.taskId==='c').error,/等待上游/);
  assert.equal(done.mergeConflicts.at(-1).status,'blocked');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'base');
});
