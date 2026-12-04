import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createPeerMailbox} from './peer-mailbox.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);

const tree='# LLM Task Graph\n## ROOT - 整体目标\n- Problem: 交付完整目标\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
test('final review preserves modified and deleted product files instead of overlaying stale registered inputs',async t=>{
  for(const change of ['modify','delete']){
    const root=await mkdtemp(path.join(os.tmpdir(),'review-product-input-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    await writeFile(path.join(root,'task-tree.md'),tree);
    await mkdir(path.join(root,'docs'));
    await writeFile(path.join(root,'docs/contract.md'),'original contract');
    for(const args of [['init','-q'],['config','user.name','Fixture'],['config','user.email','fixture@invalid'],['add','.'],['commit','-qm','tracked business contract']])await exec('git',args,{cwd:root});
    await writeFile(path.join(root,'.task-tree-review-inputs.json'),JSON.stringify({schema:1,paths:['docs/contract.md']}));
    const workspace=createGitWorkspaceManager({projectRoot:root});
    const state=await workspace.prepare('product-input');
    const input=await workspace.captureReviewInputs(root);
    if(change==='modify')await writeFile(path.join(root,'docs/contract.md'),'authorized current contract');
    else await rm(path.join(root,'docs/contract.md'));
    let reviews=0;
    const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
      reviews++;
      if(change==='modify')assert.equal(await readFile(path.join(options.cwd,'docs/contract.md'),'utf8'),'authorized current contract');
      else await assert.rejects(readFile(path.join(options.cwd,'docs/contract.md')),{code:'ENOENT'});
      return {status:'completed',output:'{"verdict":"pass","reason":"当前产物已核对"}'};
    }});
    await executor.reviewIntegrated({...state,runId:'product-input'},{nodeId:'ROOT',objective:'核验当前产物',reviewInputs:[input]});
    assert.equal(reviews,1);
  }
});
test('six branches integrate before one final checker; repairs and failure retain honest receipts', {timeout:60000},async t=>{
  for(const verdict of ['pass','failed']) {
    const root=await mkdtemp(path.join(os.tmpdir(),'single-final-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    await writeFile(path.join(root,'task-tree.md'),tree);
    let reviews=0,repairs=0,earlyApplied=false,release;const controller=new AbortController();
    const hold=new Promise(resolve=>release=resolve);
    t.after(()=>release());
    const coordinator=createParallelCodexCoordinator({projectRoot:root,
      startTurn:async options=>{
        const task=options.prompt.match(/^Task id: (.+)$/m);
        // This fixture deliberately leaves the reported failure unrepaired.
        // A repair request is not a new worker task and must not parse as one.
        if(!task){if(++repairs===3)controller.abort();return {status:'completed',output:'本例没有产生修复变化'};}
        const id=task[1];
        if(id==='j5'){
          await hold;
          const mail=await options.beforeModelRequest();
          assert.ok(mail.some(message=>message.content.includes('保留用户补充的验收要求')));
        }
        await writeFile(path.join(options.cwd,`${id}.txt`),id);
        return {status:'completed',output:`实际保存${id}`,threadId:`t-${id}`};
      },reviewTurn:async options=>{
        reviews++;
        assert.match(options.prompt,/完整目标/);
        assert.match(options.prompt,/SHARED_CONTRACT/);
        assert.match(options.prompt,/保留用户补充的验收要求/);
        assert.match(options.prompt,/用户运行中补充要求/);
        assert.doesNotMatch(options.prompt,/执行者报告|peerConsultations|changedFiles|j0\.txt|j5\.txt/);
        for(let i=0;i<6;i++)assert.equal(await readFile(path.join(options.cwd,`j${i}.txt`),'utf8'),`j${i}`);
        return {status:'completed',output:JSON.stringify({verdict,reason:'统一任务验收',evidence:['六份真实产物'],...(verdict==='failed'?{issues:[{id:'R1',problem:'目标遗漏',files:['j0.txt'],acceptanceCriteria:'补齐目标遗漏'}]}:{}),rootCause:'测试根因：目标遗漏',caseStudy:'本案可观察缺口',solution:'补齐缺口'})};
      }});
    const run=await coordinator.start(Array.from({length:6},(_,i)=>({taskId:`j${i}`,nodeId:'ROOT',instruction:`交付j${i}`})),
      {treeId:'method',nodeId:'ROOT',signal:controller.signal,incremental:true,finalReviewOnly:true,objective:'完整目标',sharedContract:'SHARED_CONTRACT'});
    for(let i=0;i<250;i++){
      if(await readFile(path.join(root,'j0.txt'),'utf8').catch(()=>null)){earlyApplied=true;break;}
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(earlyApplied,true,'fast branch must apply before slow branch finishes');
    assert.equal(reviews,0,'no individual branch checker');
    const pending=await coordinator.get(run.id);
    assert.equal(pending.jobs.find(j=>j.taskId==='j0').acceptanceStatus,'pending');
    await coordinator.sendAgentMessage(run.id,{taskId:'j5',content:'保留用户补充的验收要求',clientMessageId:'final-review-guidance'});
    release();
    const result=await coordinator.wait(run.id);await coordinator.drain();
    assert.equal(reviews,1,result.error);
    assert.equal(result.status,verdict==='pass'?'accepted':'stopped',result.error);
    assert.equal(result.review.verdict,verdict);
    assert.ok(result.jobs.every(job=>job.acceptanceStatus===(verdict==='pass'?'passed':'failed')));
    assert.ok(result.jobs.every(job=>!job.review));
    assert.equal(await readFile(path.join(root,'j0.txt'),'utf8'),'j0','failed final review must retain integrated work');
    if(verdict==='failed'){assert.equal(repairs,3);assert.equal(controller.signal.aborted,true);}
  }
});

test('an execution failure before final review leaves acceptance pending and an original-run retry replaces stale branch states',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'final-review-not-started-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const summarize=workspace.summarize.bind(workspace);
  let failSummary=true,reviews=0,workerStarted,releaseWorker;
  const started=new Promise(resolve=>{workerStarted=resolve;});
  const hold=new Promise(resolve=>{releaseWorker=resolve;});
  t.after(releaseWorker);
  workspace.summarize=async (...args)=>{
    if(failSummary){failSummary=false;throw new Error('fixture: execution snapshot read failed');}
    return summarize(...args);
  };
  const options={
    projectRoot:root,workspace,startTurn:async ({cwd})=>{
      await writeFile(path.join(cwd,'result.txt'),'retained');
      throw new Error('fixture: execution interrupted before handoff');
    },reviewTurn:async ()=>{
      reviews++;
      return {status:'completed',output:'{"verdict":"pass","reason":"核验恢复后的实际产物"}'};
    },
  };
  const coordinator=createParallelCodexCoordinator(options);
  const run=await coordinator.start([{taskId:'result',nodeId:'ROOT',instruction:'保存 result.txt',writeSet:['result.txt']}],
    {incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:false});
  const failure=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(failure.status,'failed',failure.error);
  assert.equal(reviews,0);
  assert.equal(failure.review,null);
  assert.equal(failure.jobs[0].acceptanceStatus,'pending','an execution exception cannot fail an unstarted review');

  // Replay the contradicted state captured on the old running IDE.
  const receiptPath=path.join(root,'.task-tree-runs',run.id+'.json');
  const prior=JSON.parse(await readFile(receiptPath,'utf8'));
  prior.jobs[0].acceptanceStatus='failed';
  await writeFile(receiptPath,JSON.stringify(prior));
  const restarted=createParallelCodexCoordinator({...options,startTurn:async ({cwd})=>{
    workerStarted();await hold;
    await writeFile(path.join(cwd,'result.txt'),'verified');
    return {status:'completed',output:'已保存可验收文件'};
  }});
  await restarted.resume(run.id,{taskIds:['result']});
  await started;
  try{
    const live=await restarted.get(run.id,{view:'progress'});
    assert.equal(live.jobs[0].status,'running');
    assert.equal(live.jobs[0].acceptanceStatus,'pending','the live retry is waiting for a new verdict');
  }finally{releaseWorker();}
  const done=await restarted.wait(run.id);await restarted.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(done.jobs[0].acceptanceStatus,'passed');
  assert.equal(reviews,1);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'verified');
});

test('final review holds its Git lock across independent compaction and releases it on interruption',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'final-review-protected-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'result.txt'),'actual integrated result');
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const state=await workspace.prepare('protected');
  const other=createGitWorkspaceManager({projectRoot:root});
  let candidate;
  const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
    candidate=options.cwd;
    assert.deepEqual(await other.compactWorkspace(candidate),{removed:false,reason:'locked-workspace'});
    await assert.rejects(other.removeWorker(candidate),{code:'WORKSPACE_IN_USE'});
    assert.equal(await readFile(path.join(candidate,'result.txt'),'utf8'),'actual integrated result');
    throw new Error('model interrupted');
  }});
  await assert.rejects(executor.reviewIntegrated({...state,runId:'protected'},{nodeId:'ROOT',objective:'核对实际产物'}),/model interrupted/);
  assert.ok(candidate);
  assert.equal(await readFile(path.join(candidate,'result.txt'),'utf8'),'actual integrated result');
  assert.equal((await other.compactWorkspace(candidate)).removed,true,'failed review releases its lock for recoverable cold storage');
  await other.restoreWorkspace(candidate);
  assert.equal(await readFile(path.join(candidate,'result.txt'),'utf8'),'actual integrated result');
});

test('final delivery protects the candidate before reviewer startup and through post-review publication',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-publication-lease-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const other=createGitWorkspaceManager({projectRoot:root});
  const state=await workspace.prepare('publication');
  let candidate,reviewReturned=false,postReviewChecks=0;
  const inspect=workspace.inspectChanges.bind(workspace);
  workspace.inspectChanges=async(cwd,...args)=>{
    if(cwd===candidate&&reviewReturned){
      postReviewChecks++;
      assert.deepEqual(await other.compactWorkspace(cwd),{removed:false,reason:'locked-workspace'});
      await assert.rejects(readFile(path.join(path.dirname(cwd),'integration','.git')),{code:'ENOENT'},
        'the unused integration checkout is absent, while the actual candidate remains protected');
    }
    return inspect(cwd,...args);
  };
  const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
    await writeFile(path.join(options.cwd,'verified.txt'),'verified delivery');
    reviewReturned=true;
    return {status:'completed',output:'{"verdict":"pass","reason":"真实成果已验证"}'};
  }});
  const result=await executor.reviewIntegrated({...state,runId:'publication'},{nodeId:'ROOT',objective:'保存验收成果',
    onReviewCandidate:async receipt=>{
      candidate=receipt.workspacePath;
      assert.deepEqual(await other.compactWorkspace(candidate),{removed:false,reason:'locked-workspace'});
      await assert.rejects(readFile(path.join(path.dirname(candidate),'integration','.git')),{code:'ENOENT'},
        'no unused integration copy is needed to protect the actual candidate');
    }});
  assert.equal(result.review.verdict,'pass');
  assert.ok(postReviewChecks>=2,'protection spans final tree validation and publication inventory');
  assert.equal(await readFile(path.join(root,'verified.txt'),'utf8'),'verified delivery');
  await assert.rejects(readFile(path.join(candidate,'verified.txt')),{code:'ENOENT'},'successful delivery releases protection for cleanup');
});

test('restart during final checking resumes only the final review and preserves integrated artifacts',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'final-review-restart-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'saved.txt'),'integrated');
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const checkpoint=await workspace.prepare('interrupted');
  await mkdir(path.join(root,'.task-tree-runs'));
  await writeFile(path.join(root,'.task-tree-runs','interrupted.json'),JSON.stringify({id:'interrupted',status:'checking',
    workspace:checkpoint,incremental:true,finalReviewOnly:true,objective:'完整目标',goal:{immediate:'完整目标',history:[]},jobs:[{taskId:'a',nodeId:'ROOT',status:'completed',acceptanceStatus:'pending'}],events:[]}));
  let requests=0,reviews=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>{requests++;throw new Error('must not replay');},reviewTurn:async()=>{
    reviews++;return {status:'completed',output:'{"verdict":"pass","reason":"恢复验收通过"}'};
  }});
  await coordinator.get('interrupted');await coordinator.drain();
  const result=await coordinator.get('interrupted');
  assert.equal(result.status,'accepted',result.error);assert.equal(result.review.verdict,'pass');
  assert.equal(reviews,1);assert.equal(result.jobs[0].acceptanceStatus,'passed');
  assert.equal(requests,0);assert.equal(await readFile(path.join(root,'saved.txt'),'utf8'),'integrated');
});

test('peer mailbox batches, deduplicates, preserves resume and survives persisted reconstruction',async()=>{
  let saves=0;
  const run={jobs:[{taskId:'a',instruction:'实现A',status:'running'},{taskId:'b',instruction:'实现B',status:'running'}]};
  let mailbox=createPeerMailbox(run,{persist:async()=>{saves++;}});
  const args={resume:'A已读接口，下一步完成缓存，不接管B',questions:[{toTaskId:'b',key:'contract',question:'字段是什么？错误如何返回？'}]};
  const posted=await mailbox.exchange('a',args);
  await mailbox.exchange('a',args);
  assert.equal(run.peerMessages.length,1);
  const b=await mailbox.drain('b');assert.equal(b.length,1);assert.match(b[0].content,/字段是什么/);
  assert.deepEqual(await mailbox.drain('b'),[]);
  // Restoring a conversation must not replay an already delivered question.
  // Its unanswered request and resume checkpoint still remain in run state.
  const restored=JSON.parse(JSON.stringify(run));mailbox=createPeerMailbox(restored);
  assert.equal((await mailbox.drain('b')).length,0);
  assert.equal(restored.peerMessages[0].status,'delivered');
  await mailbox.exchange('b',{resume:'继续B验证',answers:[{requestId:posted.receipts[0].requestId,answer:'id字段，失败返回error',evidence:'接口实现'}]});
  const a=await mailbox.drain('a');assert.match(a[0].content,/A已读接口/);assert.match(a[0].content,/id字段/);
  assert.deepEqual(await mailbox.drain('a'),[]);
  await assert.rejects(mailbox.exchange('a',{resume:'继续A',answers:[{requestId:posted.receipts[0].requestId,answer:'伪造'}]}),/无权/);
  assert.ok(saves>=3);
});

test('restart preserves dirty worker files and resumes only unfinished branch in the same context',async t=>{
  for(const selected of [false,true]){
  const root=await mkdtemp(path.join(os.tmpdir(),'worker-resume-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  if(selected){
    await writeFile(path.join(root,'selected.md'),tree);
    await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[
      {id:'method',role:'method',path:'task-tree.md'},
      {id:'selected',role:'reference',path:'selected.md'}
    ]}));
  }
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const checkpoint=await workspace.prepare('resume');
  const workerPath=await workspace.createWorker('resume','b',checkpoint.snapshotCommit,{contextKey:'resume-b',persistentContext:true});
  await writeFile(path.join(workerPath,'partial.txt'),'已完成的前半段');
  await workspace.removeWorker(workerPath,{preserveContext:true});
  await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
  await writeFile(path.join(root,'.task-tree-runs','resume.json'),JSON.stringify({id:'resume',status:'running',workspace:checkpoint,
    ...(selected?{sourceSelection:{treeId:'selected'}}:{}),
    incremental:true,finalReviewOnly:true,objective:'完整目标',goal:{immediate:'完整目标',history:[]},events:[],jobs:[
      {taskId:'a',nodeId:'ROOT',status:'completed',acceptanceStatus:'pending',output:'已整合'},
      {taskId:'b',nodeId:'ROOT',title:'续跑B',instruction:'完成后半段',writeSet:[],status:'running',sourceCommit:checkpoint.snapshotCommit,
       workerPath,contextKey:'resume-b',contextThreadId:'same-thread',contextSource:'parallel',dependsOn:[]}
    ]}));
  let workers=0,reviews=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
    startTurn:async options=>{
      workers++;assert.equal(options.cwd,workerPath);assert.equal(options.threadId,'same-thread');
      assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,selected?'selected.md':'task-tree.md');
      assert.match(options.prompt,/^Task id: b$/m);
      assert.match(options.prompt,/^Task: 完成后半段$/m);
      assert.match(options.prompt,/复用原隔离目录和会话/);
      assert.match(options.prompt,/先核对已落盘成果/);
      assert.match(options.prompt,/不重放成功操作/);
      assert.match(options.prompt,/只继续本分支剩余工作/);
      assert.equal(await readFile(path.join(options.cwd,'partial.txt'),'utf8'),'已完成的前半段');
      await writeFile(path.join(options.cwd,'final.txt'),'后半段完成');
      return {status:'completed',threadId:'same-thread',output:'已接续完成'};
    },reviewTurn:async()=>{reviews++;return {status:'completed',output:'{"verdict":"pass","reason":"全部目标完成"}'};}
  });
  await coordinator.resume('resume');await coordinator.drain();
  const result=await coordinator.get('resume');assert.equal(result.status,'accepted',result.error);
  assert.equal(result.sourceTree.path,selected?'selected.md':'task-tree.md');
  assert.equal(workers,1);assert.equal(reviews,1);
  assert.equal(await readFile(path.join(root,'partial.txt'),'utf8'),'已完成的前半段');
  assert.equal(await readFile(path.join(root,'final.txt'),'utf8'),'后半段完成');
  }
});

test('a stale checker is cancelled and replaced before its old response finishes', {timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cancel-review-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  let calls=0,releaseOld,oldStarted,replacementStarted;
  const old=new Promise(resolve=>releaseOld=resolve),started=new Promise(resolve=>oldStarted=resolve);
  const replacement=new Promise(resolve=>replacementStarted=resolve);
  let oldSignal,oldCandidate;
  const executor=createDirectNodeWorkspace({projectRoot:root,startTurn:async()=>({status:'completed',output:'冲突已解决'}),
    reviewTurn:async options=>{
      calls++;
      if(calls===1){oldSignal=options.signal;oldCandidate=options.cwd;oldStarted();await old;}
      if(calls===2)replacementStarted();
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'当前产物已核对',evidence:['真实产物']})};
    }});
  const state=await executor.prepare('cancel-test');
  await writeFile(path.join(state.workerPath,'result.txt'),'A');
  const finished=executor.finish(state,{nodeId:'ROOT',objective:'交付结果',status:'completed'});
  let deadline;
  try{
    await started;
    // Same candidate result is now live, so rebuilding needs no conflict solver.
    await writeFile(path.join(root,'result.txt'),'A');
    await Promise.race([replacement,new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(new Error('replacement must start before the original reviewer returns')),15000);
    })]);
    assert.equal(calls,2);
    assert.equal(oldSignal.aborted,true);
    const maintenance=createGitWorkspaceManager({projectRoot:root});
    assert.deepEqual(await maintenance.compactWorkspace(oldCandidate),{removed:false,reason:'locked-workspace'},
      'cancelled reviewer still owns its old checkout until it exits');
  }catch(error){
    releaseOld();
    await finished.catch(()=>{});
    throw error;
  }finally{
    clearTimeout(deadline);
    releaseOld();
  }
  const receipt=await finished;assert.equal(receipt.review.verdict,'pass');
});
