import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {buildRunOutcomeSummary} from './tree-context.js';
import {assertTaskInputs} from './review-input-materials.js';
import {registerReviewInputs} from './review-input-materials.js';

test('delegation remains distinct from completed delivery in progress, details and outcome counts',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'delegated-state-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'.task-tree-runs'));
  const run={id:'delegated',status:'running',jobs:[{taskId:'parent',status:'completed',splitChildren:['child'],output:'交棒'},
    {taskId:'child',parentTaskId:'parent',status:'running'}]};
  await writeFile(path.join(root,'.task-tree-runs/delegated.json'),JSON.stringify(run));
  const api=createParallelCodexCoordinator({projectRoot:root});
  for(const options of [{},{view:'progress'}]){
    const result=await api.snapshot(run.id,options);
    assert.equal(result.jobs[0].status,'delegated');
    assert.equal(result.jobs[0].deliveryStatus,'waiting');
    assert.deepEqual(result.jobs[0].splitChildren,['child']);
    assert.equal(result.jobs[1].parentTaskId,'parent','compact progress must preserve the child ownership contract');
  }
  assert.equal((await api.getJob(run.id,'parent')).job.status,'delegated');
  assert.match(buildRunOutcomeSummary(run),/交付 0\/1.*交棒 1/);
});

test('declared task inputs are checked before execution without following symlinks or copying other data',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'input-dependency-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'intake'));
  await writeFile(path.join(root,'intake/authorized.txt'),'input fixture');
  await assertTaskInputs(root,['intake/authorized.txt']);
  await assert.rejects(assertTaskInputs(root,['intake/missing.txt']),error=>error.code==='TASK_INPUT_UNAVAILABLE'&&/登记/.test(error.message));
  await symlink('authorized.txt',path.join(root,'intake/shortcut.txt'));
  await assert.rejects(assertTaskInputs(root,['intake/shortcut.txt']),{code:'REVIEW_INPUT_SYMLINK'});
  await assert.rejects(assertTaskInputs(root,['../outside']),{code:'REVIEW_INPUT_PATH_INVALID'});
  assert.equal(await readFile(path.join(root,'intake/authorized.txt'),'utf8'),'input fixture');
});

test('missing private input is investigated by the worker, then registration resumes only that branch', {timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'input-resume-git-'));
  let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 输入恢复\n- Problem: 复用已登记输入完成交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'.gitignore'),'local/\n');
  await mkdir(path.join(root,'local'));
  await writeFile(path.join(root,'local/unregistered.txt'),'unregistered fixture');
  const calls=[];
  api=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
    if(id==='consumer'){
      try { await readFile(path.join(options.cwd,'local/input.txt')); } catch(error) {
        if(error.code!=='ENOENT')throw error;
        assert.match(options.prompt,/输入待调查/);
        return options.toolHandler('task_tree_delivery_blocked',{kind:'external-dependency',recovery:{condition:'原任务所需用户输入或配置已补齐且可读取',action:'请补充缺失的原始输入或配置，然后继续原分支'},reason:'需要原始用户输入',evidence:['实际读取 local/input.txt 返回 ENOENT'],attempts:[{approach:'读取指定输入',result:'不存在；无法从无关输入推导原文'}]});
      }
      assert.equal(await readFile(path.join(options.cwd,'local/input.txt'),'utf8'),'authorized fixture');
      await assert.rejects(readFile(path.join(options.cwd,'local/unregistered.txt')),{code:'ENOENT'});
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),`delivered ${id}`);
    return {status:'completed',output:`交付${id}`};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"实际输入与交付已核对"}'})});
  const run=await api.start([{taskId:'consumer',nodeId:'ROOT',instruction:'使用指定输入完成消费者交付',inputPaths:['local/input.txt']},
    {taskId:'sibling',nodeId:'ROOT',instruction:'完成无输入依赖的独立成果'}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const failed=await api.wait(run.id);
  assert.equal(failed.status,'blocked',failed.error);
  assert.equal(failed.jobs.find(job=>job.taskId==='consumer').failure.code,'DELIVERY_BLOCKED');
  assert.deepEqual(calls.slice().sort(),['consumer','sibling'],'missing inputs must reach the worker for investigation');
  assert.equal(await readFile(path.join(root,'sibling.txt'),'utf8'),'delivered sibling');
  await writeFile(path.join(root,'local/input.txt'),'authorized fixture');
  await registerReviewInputs(root,{action:'register',paths:['local/input.txt']});
  await api.resume(run.id);
  const recovered=await api.wait(run.id);
  assert.equal(recovered.status,'accepted',recovered.error);
  assert.equal(calls.filter(id=>id==='consumer').length,2);
  assert.equal(calls.filter(id=>id==='sibling').length,1,'successful siblings must not rerun');
  assert.equal(await readFile(path.join(root,'consumer.txt'),'utf8'),'delivered consumer');
});

test('a missing input that is also this job\'s deliverable is reclassified and created by the worker', {timeout:30000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'self-produced-input-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 自产交付\n- Problem: 创建新入口\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const file='codex-memory-preview/app/app.js';let calls=0;
  api=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),
    startTurn:async options=>{
      calls++;
      if(options.prompt.match(/^Task id: (.+)$/m)?.[1]==='directory-output'){
        assert.match(options.prompt,/required-source.json/);
        await assert.rejects(readFile(path.join(options.cwd,'codex-memory-preview/app/required-source.json')),{code:'ENOENT'});
        return options.toolHandler('task_tree_delivery_blocked',{kind:'external-dependency',recovery:{condition:'原任务所需用户输入或配置已补齐且可读取',action:'请补充缺失的原始输入或配置，然后继续原分支'},reason:'必要原始配置缺失',evidence:['实际读取配置返回 ENOENT'],attempts:[{approach:'检查候选的必要配置',result:'文件不存在，目录交付声明不能替代其内容'}]});
      }
      assert.equal(options.prompt.match(/^Task id: (.+)$/m)?.[1],'integration-e2e');
      await mkdir(path.dirname(path.join(options.cwd,file)),{recursive:true});
      await writeFile(path.join(options.cwd,file),'export const app = true;\n');
      return {status:'completed',output:'应用入口已创建'};
    },
    reviewTurn:async options=>{assert.equal(await readFile(path.join(options.cwd,file),'utf8'),'export const app = true;\n');return {status:'completed',output:'{"verdict":"pass","reason":"新入口已由本分支创建并核对"}'}}});
  const run=await api.start([{taskId:'integration-e2e',nodeId:'ROOT',instruction:'创建新的应用入口',inputPaths:[file],deliverables:[{path:file,mode:'update'}],acceptanceCriteria:['入口文件存在']}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const done=await api.wait(run.id);await api.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls,1);
  assert.ok(done.jobs[0].inputPathRepairs.some(item=>item.path===file));
  assert.deepEqual(done.jobs[0].inputPaths,[]);assert.ok(done.result.appliedFiles.includes(file));
  assert.equal(await readFile(path.join(root,file),'utf8'),'export const app = true;\n');
  const missingSource='codex-memory-preview/app/required-source.json';
  const blocked=await api.start([{taskId:'directory-output',nodeId:'ROOT',instruction:'读取已有配置完成目录改造',
    inputPaths:[missingSource],deliverables:[{path:'codex-memory-preview/app',mode:'update'}]}],
    {nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const blockedResult=await api.wait(blocked.id);await api.drain();
  assert.equal(blockedResult.status,'blocked');
  assert.equal(blockedResult.jobs[0].failure.code,'DELIVERY_BLOCKED');
  assert.equal(calls,2,'a directory deliverable cannot mask an unrelated missing child input');
});

test('an existing source file that is also a deliverable is handed into the candidate before update', {timeout:30000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'existing-self-deliverable-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 更新已有输入\n- Problem: 读取已有内容后更新\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const file='codex-memory-preview/app/app.js';await mkdir(path.dirname(path.join(root,file)),{recursive:true});
  await writeFile(path.join(root,file),'export const version = 1;\n');
  let observed='';
  api=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),
    startTurn:async options=>{
      observed=await readFile(path.join(options.cwd,file),'utf8');
      await writeFile(path.join(options.cwd,file),'export const version = 2;\n');
      return {status:'completed',output:'已基于旧版本更新'};
    },
    reviewTurn:async options=>{
      assert.equal(await readFile(path.join(options.cwd,file),'utf8'),'export const version = 2;\n');
      return {status:'completed',output:'{"verdict":"pass","reason":"更新后的交付已核对"}'};
    }});
  const run=await api.start([{taskId:'update-existing',nodeId:'ROOT',instruction:'读取已有源码并升级实现',inputPaths:[file],
    deliverables:[{path:file,mode:'update'}]}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const done=await api.wait(run.id);await api.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(observed,'export const version = 1;\n','an existing source input must not be removed just because it is also an output');
  assert.equal(await readFile(path.join(root,file),'utf8'),'export const version = 2;\n');
});

test('a persisted old input failure resumes after restart without replaying the successful sibling', {timeout:30000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'old-input-failure-resume-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复输入\n- Problem: 恢复旧失败分支\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const file='codex-memory-preview/app/app.js', source='required/input.txt',calls=[];
  const options={projectRoot:root, startTurn:async ({cwd,prompt,beforeModelRequest})=>{
    const id=prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
    if(id==='integration-e2e'){
      try { await readFile(path.join(cwd,source)); } catch(error) {
        if(error.code!=='ENOENT')throw error;
        // Simulate a failure written by an older runtime for restart recovery.
        throw Object.assign(new Error('old input failure'),{code:'TASK_INPUT_UNAVAILABLE'});
      }
      const guidance=await beforeModelRequest();
      assert.ok(guidance.some(message=>message.content.includes('只继续原分支')),'queued user guidance must reach the resumed worker');
      assert.equal(await readFile(path.join(cwd,source),'utf8'),'source');
      await mkdir(path.dirname(path.join(cwd,file)),{recursive:true});
      await writeFile(path.join(cwd,file),'created');
    }else await writeFile(path.join(cwd,'sibling.txt'),'preserved');
    return {status:'completed',output:'已交付'};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"交付已核对"}'})};
  api=createParallelCodexCoordinator(options);
  const run=await api.start([{taskId:'integration-e2e',nodeId:'ROOT',instruction:'读取必要输入并创建入口',inputPaths:[file,source],deliverables:[{path:file,mode:'update'}]},
    {taskId:'sibling',nodeId:'ROOT',instruction:'独立交付兄弟成果'}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const failed=await api.wait(run.id);await api.drain();
  assert.equal(failed.status,'failed');assert.equal(failed.jobs.find(j=>j.taskId==='integration-e2e').failure.code,'TASK_INPUT_UNAVAILABLE');
  assert.deepEqual(calls.slice().sort(),['integration-e2e','sibling']);
  // Reproduce the persisted declaration from the old process, before it could reclassify the output.
  const statePath=path.join(root,'.task-tree-runs',`${run.id}.json`),state=JSON.parse(await readFile(statePath,'utf8'));
  const job=state.jobs.find(j=>j.taskId==='integration-e2e');job.inputPaths=[file,source];delete job.inputPathRepairs;
  state.userMessages=[{id:'queued-guidance',clientMessageId:'original-user-message',taskId:'integration-e2e',content:'只继续原分支，保留兄弟成果',status:'queued',createdAt:new Date().toISOString()}];
  await writeFile(statePath,JSON.stringify(state));
  await mkdir(path.join(root,'required'),{recursive:true});await writeFile(path.join(root,source),'source');
  api=createParallelCodexCoordinator(options);
  await api.resume(run.id);const done=await api.wait(run.id);await api.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls.filter(id=>id==='integration-e2e').length,2);assert.equal(calls.filter(id=>id==='sibling').length,1);
  assert.equal(await readFile(path.join(root,'sibling.txt'),'utf8'),'preserved');
  assert.equal(await readFile(path.join(root,file),'utf8'),'created');
  assert.ok(done.jobs.find(j=>j.taskId==='integration-e2e').inputPathRepairs.some(item=>item.path===file));
  assert.equal(done.userMessages.find(m=>m.id==='queued-guidance').status,'delivered');
});

test('a shared account fault blocks queued dependencies while retaining successful sibling products for resume', {timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'provider-resume-git-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 故障恢复\n- Problem: 保留成功分支成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const calls=[];let available=false;
  api=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
    if(id==='account'&&!available)return {status:'failed',error:{code:'MODEL_PROVIDER_UNAVAILABLE',message:'fixture quota exhausted',httpStatus:402,stage:'model-request'}};
    await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:`交付${id}`};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"原成果与恢复交付均已核对"}'})});
  const run=await api.start([{taskId:'account',nodeId:'ROOT',instruction:'完成需模型账户的业务成果'},
    {taskId:'sibling',nodeId:'ROOT',instruction:'完成独立就绪业务成果'},
    {taskId:'consumer',nodeId:'ROOT',instruction:'使用账户分支成果完成独立消费者',dependsOn:['account']}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const failed=await api.wait(run.id);
  assert.equal(failed.status,'failed',failed.error);
  assert.equal(failed.jobs.find(job=>job.taskId==='consumer').failure.code,'MODEL_PROVIDER_BLOCKED');
  assert.deepEqual(calls.slice().sort(),['account','sibling']);
  assert.equal(await readFile(path.join(root,'sibling.txt'),'utf8'),'sibling');
  available=true;await api.resume(run.id);
  const finished=await api.wait(run.id);
  assert.equal(finished.status,'accepted',finished.error);
  assert.equal(calls.filter(id=>id==='sibling').length,1);assert.equal(calls.filter(id=>id==='consumer').length,1);
});
