import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {registerReviewInputs} from './review-input-materials.js';

const tree='# LLM Task Graph\n## ROOT - 当前目标\n- Problem: 交付本任务结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const shell=options=>options.onNotification({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'verify declared inputs'}}});
const pass={status:'completed',output:'{"verdict":"pass","reason":"实际产物与声明输入已核对"}'};

test('layout saves and unchanged ignored archives keep one final review and deliver real output',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-layout-archive-delivery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const initial=tree.replace('- Problem:','- Position: 1,2\n- Problem:');
  await writeFile(path.join(root,'task-tree.md'),initial);
  await writeFile(path.join(root,'.gitignore'),'sources/\n');await mkdir(path.join(root,'sources'));
  await writeFile(path.join(root,'sources/original.zip'),'original immutable source');
  await registerReviewInputs(root,{action:'register',paths:['sources']});
  let calls=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;assert.equal(calls,1,'layout and immutable inputs must not restart acceptance');shell(options);
    assert.equal(await readFile(path.join(options.cwd,'sources/original.zip'),'utf8'),'original immutable source');
    assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'usable result');
    await writeFile(path.join(root,'task-tree.md'),initial.replace('1,2','10,20'));
    return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际功能已检查',
      dependencyScope:{complete:true,files:['task-tree.md','sources','result.txt']}})};
  }});
  const state=await executor.prepare('layout-archive-delivery');
  await writeFile(path.join(state.workerPath,'result.txt'),'usable result');
  const receipt=await executor.finish(state,{nodeId:'ROOT',objective:'交付结果',status:'completed'});
  assert.equal(calls,1);assert.equal(receipt.review.verdict,'pass');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'usable result');
  assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/- Position: 10,20/);
});

test('direct checker receives an addressable candidate diff and persisted target without broadcasting artifacts',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-evidence-packet-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
  let calls=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;
    assert.match(options.prompt,/\.task-tree-runs\/review-candidate-evidence\.json/);
    assert.doesNotMatch(options.prompt,/delivery-facts\.md|EVIDENCE_SENTINEL|diff --git/);
    const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
    assert.deepEqual(evidence.changedFiles,['delivery-facts.md']);
    assert.match(evidence.patchPreview,/EVIDENCE_SENTINEL/);
    assert.equal(options.initialToolCalls,undefined);
    assert.equal(options.reviewDependencyReceipt,undefined);
    return pass;
  }});
  const state=await executor.prepare('packet');
  await writeFile(path.join(state.workerPath,'delivery-facts.md'),'EVIDENCE_SENTINEL: time window path found');
  const receipt=await executor.finish(state,{nodeId:'ROOT',treeFile:'task-tree.md',objective:'解释设置路径',status:'completed',output:'已完成说明。'});
  assert.ok(!receipt.appliedFiles.includes('.task-tree-runs/review-candidate-evidence.json'),'host evidence is not a business change');
  await assert.rejects(readFile(path.join(root,'.task-tree-runs/review-candidate-evidence.json')),{code:'ENOENT'});
  assert.equal(calls,1);
});

test('checker gets the final delivery once, with complete process archived rather than re-inlined',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-process-packet-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
  const process='PROCESS_NOT_DELIVERY_SENTINEL '.repeat(10000),answer='已交付report.md；限制：未实测线上。';
  let promptBytes=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    promptBytes=Buffer.byteLength(options.prompt);
    assert.match(options.prompt,/已交付report.md；限制：未实测线上/);
    assert.doesNotMatch(options.prompt,/PROCESS_NOT_DELIVERY_SENTINEL/);
    const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
    assert.equal(evidence.workerOutput,undefined);
    const archive=JSON.parse(await readFile(path.join(options.cwd,evidence.executionArchive),'utf8'));
    assert.equal(archive.workerOutput,process+answer);
    assert.deepEqual(archive.workerPresentation,{process,answer});
    return pass;
  }});
  const state=await executor.prepare('process-packet');
  await writeFile(path.join(state.workerPath,'report.md'),'checked facts');
  await executor.finish(state,{nodeId:'ROOT',status:'completed',output:process+answer,presentation:{process,answer}});
  assert.ok(promptBytes<12000);
});

test('unknown concurrent edits are clarified in one checker rather than discarding its completed evidence',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-clarification-scope-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'facts.txt'),'fact');
  let calls=0;const samples=[];
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;shell(options);await writeFile(path.join(root,'sibling.txt'),'other task changed');
    const uncertain={verdict:'pass',reason:'facts verified',evidence:['read facts.txt'],dependencyScope:{complete:false,files:[]}};
    const clarification=await options.completionReviewGuard(uncertain);
    assert.match(clarification,/sibling\.txt/);
    assert.match(clarification,/不重做/);
    const precise={...uncertain,dependencyScope:{complete:true,files:['facts.txt','report.md']}};
    assert.equal(await options.completionReviewGuard(precise),undefined);
    return {status:'completed',output:JSON.stringify(precise)};
  }});
  const state=await executor.prepare('clarify');
  await writeFile(path.join(state.workerPath,'report.md'),'report');
  const receipt=await executor.finish(state,{nodeId:'ROOT',status:'completed',onTiming:sample=>samples.push(sample)});
  assert.equal(receipt.review.verdict,'pass');assert.equal(calls,1);
  assert.ok(samples.some(s=>s.role==='review-dependency-clarification'&&s.changedFiles.includes('sibling.txt')));
  assert.ok(!samples.some(s=>s.role==='review-invalidated'));
});

for(const changedAgain of [false,true])test(`unknown overall scope can exclude only version-bound irrelevant deltas (${changedAgain})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-delta-receipt-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'facts.txt'),'actual fact');await writeFile(path.join(root,'sibling.txt'),'initial');
  let calls=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;shell(options);
    const verdict={verdict:'pass',reason:'fact verified',dependencyScope:{complete:false,files:[]}};
    if(calls===1){
      await writeFile(path.join(root,'sibling.txt'),'unrelated change');
      assert.match(await options.completionReviewGuard(verdict),/review-concurrent-inputs\.json/);
      const packet=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-concurrent-inputs.json'),'utf8'));
      assert.deepEqual(packet.changedFiles,['sibling.txt']);
      assert.equal(await readFile(path.join(options.cwd,packet.changes[0].before.path),'utf8'),'initial');
      assert.equal(await readFile(path.join(options.cwd,packet.changes[0].after.path),'utf8'),'unrelated change');
      const result={...verdict,unrelatedInputChanges:[{file:'sibling.txt',reason:'这是其他任务的独立文本，与当前事实和说明没有依赖关系'}]};
      if(changedAgain)await writeFile(path.join(root,'sibling.txt'),'different version after clarification');
      assert.equal(await options.completionReviewGuard(result),undefined);
      return {status:'completed',output:JSON.stringify(result)};
    }
    return {status:'completed',output:JSON.stringify({...verdict,dependencyScope:{complete:true,files:['facts.txt','report.md']}})};
  }});
  const state=await executor.prepare('delta');await writeFile(path.join(state.workerPath,'report.md'),'report');
  const receipt=await executor.finish(state,{nodeId:'ROOT',status:'completed'});
  assert.equal(receipt.review.verdict,'pass');assert.equal(calls,changedAgain?2:1);
  assert.equal(await readFile(path.join(root,'sibling.txt'),'utf8'),changedAgain?'different version after clarification':'unrelated change');
  assert.ok(!receipt.appliedFiles.some(file=>file.startsWith('.task-tree-runs/')));
});

for(const mode of ['real-dependency','still-unknown'])test(`dependency clarification cannot accept a stale or still-unknown result (${mode})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-clarification-safety-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'facts.txt'),'old fact');
  let calls=0;const samples=[];
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;shell(options);
    const uncertain={verdict:'pass',reason:'verified',evidence:['fact'],dependencyScope:{complete:false,files:[]}};
    if(calls===1){
      await writeFile(path.join(root,mode==='real-dependency'?'facts.txt':'sibling.txt'),'changed');
      assert.match(await options.completionReviewGuard(uncertain),/依赖澄清/);
      const submitted=mode==='real-dependency'?{...uncertain,dependencyScope:{complete:true,files:['facts.txt']}}:uncertain;
      assert.equal(await options.completionReviewGuard(submitted),undefined);
      return {status:'completed',output:JSON.stringify(submitted)};
    }
    assert.equal(await readFile(path.join(options.cwd,'facts.txt'),'utf8'),mode==='real-dependency'?'changed':'old fact');
    return {status:'completed',output:JSON.stringify({...uncertain,dependencyScope:{complete:true,files:['facts.txt','report.md']}})};
  }});
  const state=await executor.prepare('clarification-safety');await writeFile(path.join(state.workerPath,'report.md'),'report');
  const receipt=await executor.finish(state,{nodeId:'ROOT',status:'completed',onTiming:s=>samples.push(s)});
  assert.equal(receipt.review.verdict,'pass');assert.equal(calls,2);
  assert.equal(samples.filter(s=>s.role==='review-invalidated').length,1);
});

for (const dependencyChanged of [false,true]) test(`reviewer declares its complete actual dependencies without restarting for unrelated edits (${dependencyChanged})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-receipt-dependencies-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'input.txt'),'input-v1');
  const samples=[];let calls=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;shell(options);
    assert.match(options.prompt,/执行者交付/);
    assert.match(options.prompt,/已完成机构权限源码分析/);
    await writeFile(path.join(root,'other-task.txt'),`unrelated ${calls}`);
    if(dependencyChanged&&calls===1)await writeFile(path.join(root,'input.txt'),'input-v2');
    if(dependencyChanged&&calls===2)assert.equal(await readFile(path.join(options.cwd,'input.txt'),'utf8'),'input-v2');
    // A real reviewer explicitly inventories all inputs needed for this verdict.
    return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'分析产物和全部依据已核对',evidence:['实际输入与报告一致'],
      dependencyScope:{complete:true,files:['input.txt','output.txt']}})};
  }});
  const state=await executor.prepare('receipt-scoped');
  await writeFile(path.join(state.workerPath,'output.txt'),'owned report');
  const result=await executor.finish(state,{nodeId:'ROOT',objective:'只分析机构权限，不修改业务代码',status:'completed',
    output:'已完成机构权限源码分析，报告保存在 output.txt。',onTiming:sample=>samples.push(sample)});
  assert.equal(result.review.verdict,'pass');
  assert.equal(calls,dependencyChanged?2:1);
  assert.ok(samples.some(sample=>sample.operation==='review.dependencies.validate'));
  assert.equal(await readFile(path.join(root,'output.txt'),'utf8'),'owned report');
});

for (const dependencyChanged of [false,true]) test(`explicit final-review scope protects dependencies and excludes ambient sourceCommit diffs (${dependencyChanged})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-scope-direct-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'input.txt'),'input-v1');
  let calls=0;
  const samples=[];
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    calls++;
    shell(options);
    // This file also changed between the original run baseline and the final
    // snapshot, so summary.changedFiles contains it. It is another task.
    await writeFile(path.join(root,'other-task.txt'),`unrelated ${calls}`);
    if (dependencyChanged && calls===1) await writeFile(path.join(root,'input.txt'),'input-v2');
    if (dependencyChanged && calls===2) assert.equal(await readFile(path.join(options.cwd,'input.txt'),'utf8'),'input-v2');
    return pass;
  }});
  const state=await executor.prepare('scoped');
  await writeFile(path.join(root,'other-task.txt'),'unrelated initial');
  await writeFile(path.join(state.workerPath,'output.txt'),'owned result');
  const result=await executor.finish(state,{nodeId:'ROOT',objective:'交付本任务结果',status:'completed',
    reviewScopeFiles:['input.txt','output.txt'],onTiming:sample=>samples.push(sample)});
  assert.equal(result.review.verdict,'pass');
  assert.equal(calls,dependencyChanged?2:1);
  assert.ok(samples.some(sample=>sample.role==='review-dependencies'&&sample.strategy==='declared-complete-scope'));
  assert.equal(await readFile(path.join(root,'output.txt'),'utf8'),'owned result');
});

test('a persisted complete boundary survives coordinator reconstruction and final-check-only recovery',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-scope-restart-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'saved.txt'),'integrated');
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const checkpoint=await workspace.prepare('scoped-restart');
  await mkdir(path.join(root,'.task-tree-runs'));
  const record={id:'scoped-restart',status:'failed',workspace:checkpoint,incremental:true,finalReviewOnly:true,
    objective:'交付本任务结果',goal:{immediate:'交付本任务结果',history:[]},
    jobs:[{taskId:'done',nodeId:'ROOT',status:'completed',acceptanceStatus:'pending'}],events:[]};
  await writeFile(path.join(root,'.task-tree-runs','scoped-restart.json'),JSON.stringify(record));
  let reviews=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
    startTurn:async()=>{throw new Error('must not replay completed workers');},reviewTurn:async options=>{
      reviews++;shell(options);
      await writeFile(path.join(root,'other-task.txt'),'concurrent unrelated change');
      return pass;
    }});
  const scope=['saved.txt'];
  await assert.rejects(coordinator.resume(record.id,{reviewScopeFiles:'saved.txt'}),/reviewScopeFiles/);
  await coordinator.resume(record.id,{reviewScopeFiles:scope});
  await coordinator.drain();
  assert.equal(reviews,1);
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs','scoped-restart.json'),'utf8'));
  assert.deepEqual(saved.reviewScopeFiles,scope);
  assert.equal(saved.status,'accepted',saved.error);
  // Simulate a second process taking over a persisted final-check checkpoint.
  saved.status='checking';
  saved.workspace=await workspace.prepare('second-recovery');
  await writeFile(path.join(root,'.task-tree-runs','scoped-restart.json'),JSON.stringify(saved));
  let recoveredReviews=0;
  const reconstructed=createParallelCodexCoordinator({projectRoot:root,workspace,
    startTurn:async()=>{throw new Error('must not replay completed workers after restart');},
    reviewTurn:async options=>{recoveredReviews++;shell(options);await writeFile(path.join(root,'other-task.txt'),'changed after restart');return pass;}});
  await reconstructed.get(record.id);await reconstructed.drain();
  const recovered=await reconstructed.snapshot(record.id);
  assert.deepEqual(recovered.reviewScopeFiles,scope);
  assert.equal(recovered.status,'accepted',recovered.error);
  assert.equal(recoveredReviews,1);
});

test('resume HTTP route validates scope and preserves targeted guidance', {timeout:20000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-scope-http-'));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await mkdir(path.join(root,'.task-tree-runs'));
  await writeFile(path.join(root,'.task-tree-runs','scope-http.json'),JSON.stringify({id:'scope-http',status:'failed',
    jobs:[{id:'target',taskId:'target',nodeId:'ROOT',status:'failed',dependsOn:[]},
      {id:'sibling',taskId:'sibling',nodeId:'ROOT',status:'failed',dependsOn:[]}],
    events:[],goal:{immediate:'read-only review',history:[]}}));
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,'../server.js')],{env:{...process.env,
    PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json')},
    stdio:['ignore','pipe','pipe']});
  t.after(async()=>{
    if(child.exitCode===null){const done=new Promise(resolve=>child.once('exit',resolve));child.kill();await done;}
    await rm(root,{recursive:true,force:true});
  });
  const base=await new Promise((resolve,reject)=>{
    let log='';const timer=setTimeout(()=>reject(new Error('startup timed out')),10000);
    child.once('error',reject);
    child.stdout.on('data',chunk=>{log+=chunk;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
  });
  const post=body=>fetch(base+'/api/codex/parallel/scope-http/resume',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const rejected=await post({reviewScopeFiles:'bad'});assert.equal(rejected.status,400);assert.match(await rejected.text(),/reviewScopeFiles/);
  const scope=['docs/owned/**','trees/owned.md'];
  const guidance={taskId:'target',clientMessageId:'fix-target',content:'仅修复选中的分支'};
  const invalid=await post({reviewScopeFiles:scope,taskIds:['sibling'],resumeGuidance:[guidance]});
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).code,'INVALID_RESUME_GUIDANCE');
  const accepted=await post({reviewScopeFiles:scope,taskIds:['target'],resumeGuidance:[guidance]});
  assert.equal(accepted.status,202,await accepted.clone().text());
  const {run}=await accepted.json();
  assert.deepEqual(run.reviewScopeFiles,scope);
  assert.equal(run.jobs.find(job=>job.taskId==='sibling').status,'failed');
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs','scope-http.json'),'utf8'));
  assert.deepEqual(saved.reviewScopeFiles,scope);
  assert.equal(saved.userMessages.length,1);
  assert.equal(saved.userMessages[0].content,guidance.content);
});
