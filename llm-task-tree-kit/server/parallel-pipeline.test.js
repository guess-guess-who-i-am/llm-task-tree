import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createParallelCodexCoordinator, deriveParallelGoal } from './codex-coordinator.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';
import { createGitWorkspaceManager } from './parallel-worktree.js';
import { createTaskTreeAgentTools } from './task-tree-agent-tools.js';
import { registerReviewInputs } from './review-input-materials.js';

const exec = promisify(execFile);
const tree = id => `# LLM Task Graph\n## ROOT - 项目\n- Problem: 完成项目\n## ${id} - 阶段\n- Problem: 完成独立结果\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
test('the default parallel objective executes the node NextIdea, never the stale GraphState NextPlan', () => {
  const markdown = tree('SOURCE').replace('- Problem: 完成独立结果', '- Problem: 完成独立结果\n- NextIdea: 修复编辑按钮')
    .replace('- Next: SOURCE', '- Next: SOURCE\n- NextPlan: 已废弃的旧计划');
  assert.equal(deriveParallelGoal(markdown).immediate, '修复编辑按钮');
  assert.equal(deriveParallelGoal(markdown, '用户最新目标').immediate, '用户最新目标');
});
async function fixture(t, initialized = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-pipeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), tree('SOURCE'));
  if (initialized) {
    await exec('git', ['init', '-q'], { cwd: root });
    await exec('git', ['add', '.'], { cwd: root });
    await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base'], { cwd: root });
  }
  return root;
}

test('adaptive real Git experiment downloads once then overlaps six complete modules without a second planner', {timeout:60000},async t=>{
  const root=await fixture(t,true);
  const modules=Array.from({length:6},(_,i)=>`module${i}`);
  const calls=[],progress=[],intervals=[];let active=0,peak=0,release;
  const both=new Promise(resolve=>{release=resolve;});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
    const interval={taskId:id,start:performance.now(),exitCode:0};intervals.push(interval);
    if(id==='download')await writeFile(path.join(options.cwd,'package.txt'),'single package');
    else if(modules.includes(id)){
      assert.equal(await readFile(path.join(options.cwd,'package.txt'),'utf8'),'single package','materialize the shared input before launching consumers');
      active++;peak=Math.max(peak,active);if(active===modules.length)release();await Promise.race([both,new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}))]);
      await writeFile(path.join(options.cwd,`${id}.md`),'verified module and tests');active--;
    }else if(id==='report'){
      for(const file of modules.map(id=>`${id}.md`))assert.equal(await readFile(path.join(options.cwd,file),'utf8'),'verified module and tests');
      await writeFile(path.join(options.cwd,'report.md'),'assembled report');
    }
    if(id==='report'||id==='source-tree-delivery'){
      const file=path.join(options.cwd,'task-tree.md');
      const {patchNodeFields}=await import('./tree-node-patch.js');
      const {markdown}=patchNodeFields(await readFile(file,'utf8'),'SOURCE',{CurrentResult:'六个完整模块及其测试均已完成。',NextIdea:'进入整体验收。'});
      await writeFile(file,markdown);
    }else if(!['download',...modules].includes(id))throw new Error(`unexpected model task ${id}`);
    interval.end=performance.now();return {status:'completed',output:`${id} actual output saved`};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"完整模块、公共输入与汇总已核对"}'})});
  const state={};
  const handler=createAdaptiveNodeExecution({coordinator,workspace:{async hasChanges(){return false;},async refresh(){}},state,nodeId:'SOURCE',treeScope:{tree:{id:'method',path:'task-tree.md'}},onProgress:update=>progress.push(update)});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{reason:'一个公共输入后六个独立完整模块',jobs:[
    {taskId:'download',title:'公共输入',instruction:'下载一次公共输入',deliverables:[{path:'package.txt',mode:'update'}]},
    ...modules.map(id=>({taskId:id,title:id,instruction:`消费公共输入，实现完整${id}模块并测试`,inputPaths:['package.txt'],deliverables:[{path:`${id}.md`,mode:'update'}]})),
    {taskId:'report',title:'汇总',instruction:'汇总真实模块成果',inputPaths:modules.map(id=>`${id}.md`),deliverables:[{path:'report.md',mode:'update'}]}
  ]},{signal:t.signal});
  const done=await coordinator.get(result.runId);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls.filter(id=>id==='download').length,1);
  assert.equal(peak,6,'all six ready modules must overlap rather than start in pairs');
  const moduleIntervals=intervals.filter(item=>modules.includes(item.taskId));
  assert.ok(Math.max(...moduleIntervals.map(item=>item.start))<Math.min(...moduleIntervals.map(item=>item.end)),'actual overlap, not a configured concurrency claim');
  assert.equal(calls.filter(id=>id!=='source-tree-delivery').at(-1),'report');
  assert.equal(result.hostCompletion.status,'completed');
  assert.equal(await readFile(path.join(root,'report.md'),'utf8'),'assembled report');
  assert.ok(progress.some(update=>update.jobs?.some(job=>job.workerCompleted&&job.integrationPhase?.name==='integrating')));
  const view=await coordinator.get(result.runId,{view:'progress'});
  assert.ok(view.jobs.every(job=>job.integrationPhase&&job.workerCompleted));
  t.diagnostic(JSON.stringify({wave:modules,width:peak,intervals,retries:0,timeouts:0,skippedConsumers:0,model:'deterministic fixture; no paid requests'}));
});

test('dependent workers inherit ignored inputs registered by their completed producer',async t=>{
  const root=await fixture(t,true);
  await writeFile(path.join(root,'.gitignore'),'intake/\n');
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const calls=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
    if(id==='prepare-input'){
      const source=path.join(options.cwd,'intake/normalized/wechat');
      await mkdir(source,{recursive:true});
      await writeFile(path.join(source,'messages.json'),'normalized source material');
      await registerReviewInputs(options.cwd,{action:'register',paths:['intake/normalized/wechat']});
    }else if(id==='consume-input'){
      assert.equal(await readFile(path.join(options.cwd,'intake/normalized/wechat/messages.json'),'utf8'),'normalized source material');
      await writeFile(path.join(options.cwd,'analysis.md'),'analysis based on handed-off material');
    }
    return {status:'completed',output:`${id} 完成`};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"忽略输入已通过依赖收据交接并用于分析"}'})});
  const run=await coordinator.start([
    {taskId:'prepare-input',nodeId:'SOURCE',instruction:'生成并登记本地规范化资料'},
    {taskId:'consume-input',nodeId:'SOURCE',instruction:'读取前置任务的规范化资料并完成分析',dependsOn:['prepare-input'],inputPaths:['intake/normalized/wechat']}
  ],{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.deepEqual(calls,['prepare-input','consume-input']);
  assert.equal(await readFile(path.join(root,'analysis.md'),'utf8'),'analysis based on handed-off material');
});

test('final checker can read the complete host assignment and evidence manifest without copied reports in prompt',async t=>{
  const root=await fixture(t,true);
  let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'完整内容');return {status:'completed',output:'UNIQUE_WORKER_EVIDENCE'};},
    reviewTurn:async options=>{
      checks++;
      const manifestPath='.task-tree-runs/coordination-evidence.json';
      assert.ok(options.prompt.includes(manifestPath),'the checker must receive a real manifest locator');
      const manifest=JSON.parse(await readFile(path.join(options.cwd,manifestPath),'utf8'));
      assert.equal(manifest.jobs[0].instruction,'写好完整结果');
      assert.equal(manifest.jobs[0].evidence,undefined,'narration stays outside the compact overview');
      const archive=JSON.parse(await readFile(path.join(options.cwd,manifest.executionArchive),'utf8'));
      assert.equal(archive.jobs[0].evidence,'UNIQUE_WORKER_EVIDENCE');
      assert.deepEqual(manifest.jobs[0].acceptanceCriteria,['结果必须是完整内容']);
      assert.equal(manifest.jobs[0].deliveryReceipt[0].status,'satisfied');
      assert.doesNotMatch(options.prompt,/UNIQUE_WORKER_EVIDENCE/);
      return {status:'completed',output:'{"verdict":"pass","reason":"已按合同核对产物"}'};
    }});
  const run=await coordinator.start([{taskId:'A',nodeId:'SOURCE',instruction:'写好完整结果',
    deliverables:[{path:'result.txt',mode:'update'}],acceptanceCriteria:['结果必须是完整内容']}],{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(checks,1);
  assert.ok(!done.result.appliedFiles.some(file=>file.endsWith('coordination-evidence.json')));
});

test('direct node delegation always delivers the selected source node after every terminal branch integrates',async t=>{
  const root=await fixture(t,true);
  await writeFile(path.join(root,'task-tree.md'),tree('SOURCE').replace('- Problem: 完成独立结果','- Problem: 完成独立结果\n- CurrentResult: 旧状态'));
  const calls=[],order=[];let active=0,peak=0,release,ready;
  const gate=new Promise(resolve=>{release=resolve;});
  const both=new Promise(resolve=>{ready=resolve;});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
    if(id==='left'||id==='right'){
      active++;peak=Math.max(peak,active);if(active===2)ready();await gate;
      await writeFile(path.join(options.cwd,`${id}.txt`),`${id} finished`);active--;order.push(id);
    }else if(id==='source-tree-delivery'){
      assert.ok(order.includes('left')&&order.includes('right'),'summary starts only after both terminal results integrate');
      const treeFile=path.join(options.cwd,'task-tree.md');
      const before=await readFile(treeFile,'utf8');
      const {patchNodeFields}=await import('./tree-node-patch.js');
      const {markdown}=patchNodeFields(before,'SOURCE',{CurrentResult:'左右模块均已完成并通过验证。',NextIdea:'进入整体验收。'});
      await writeFile(treeFile,markdown);order.push('summary');
    }else throw new Error(`unexpected task ${id}`);
    return {status:'completed',output:`${id} actual delivery`};
  },reviewTurn:async options=>{
    const treeFile=await readFile(path.join(options.cwd,'task-tree.md'),'utf8');
    assert.match(treeFile,/左右模块均已完成并通过验证/,'final reviewer must inspect source-node delivery in merged candidate');
    return {status:'completed',output:'{"verdict":"pass","reason":"两分支成果与来源节点回写均已核对"}'};
  }});
  const run=await coordinator.start([
    {taskId:'left',nodeId:'SOURCE',instruction:'完成左模块',deliverables:[{path:'left.txt',mode:'update'}]},
    {taskId:'right',nodeId:'SOURCE',instruction:'完成右模块',deliverables:[{path:'right.txt',mode:'update'}]}
  ],{incremental:true,finalReviewOnly:true,treeId:'method',subtree:'task-tree.md',nodeId:'SOURCE',ensureSourceTreeDelivery:true});
  await both;assert.equal(peak,2,'business branches remain concurrent');release();
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.deepEqual(calls.slice(0,2).sort(),['left','right']);
  assert.equal(calls[2],'source-tree-delivery');
  assert.equal(order.at(-1),'summary');
  assert.equal(done.deliveryTarget.status,'applied');
  assert.ok(done.deliveryTarget.treeChanges.length>0);
  assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/左右模块均已完成并通过验证/);
});

test('coordinator sends a missing declared artifact back only to its owner before final acceptance',async t=>{
  const root=await fixture(t,true),counts=new Map();let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1],n=(counts.get(id)||0)+1;counts.set(id,n);
    if(id==='B'||n>1)await writeFile(path.join(options.cwd,`${id}.txt`),'落盘成果');
    await options.onAccepted?.({threadId:`thread-${id}`,turnId:`${id}-${n}`});
    return {status:'completed',threadId:`thread-${id}`,output:'我已经完成了'};
  },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"两个成果均已存在"}'};}});
  const run=await coordinator.start(['A','B'].map(id=>({taskId:id,nodeId:'SOURCE',instruction:`交付${id}`,deliverables:[{path:`${id}.txt`,mode:'update'}]})),{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(counts.get('A'),2);assert.equal(counts.get('B'),1);assert.equal(checks,1);
  assert.ok(done.events.some(event=>event.type==='coordination_recovery_scheduled'&&event.taskId==='A'));
});

test('a context-summary failure rotates only the affected worker from its durable checkpoint',async t=>{
  const root=await fixture(t,true),calls=new Map(),directories=new Map();let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1],n=(calls.get(id)||0)+1;calls.set(id,n);
    await options.onAccepted?.({threadId:`thread-${id}-${n}`,turnId:`turn-${id}-${n}`});
    if(id==='A'&&n===1) {
      directories.set(id,options.cwd);await writeFile(path.join(options.cwd,'partial.txt'),'保存的事实');
      return {status:'failed',threadId:'thread-A-1',output:'partial.txt已保存，A.txt未完成',error:{message:'摘要重复',code:'CONTEXT_SUMMARY_NO_PROGRESS'}};
    }
    if(id==='A') {
      assert.equal(options.cwd,directories.get(id));assert.equal(options.forceNewThread,true);assert.equal(options.threadId,'');
      assert.equal(await readFile(path.join(options.cwd,'partial.txt'),'utf8'),'保存的事实');
      const handoff=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-context/handoff.json'),'utf8'));
      assert.match(handoff.currentResult,/partial.txt/);assert.equal(handoff.parentThreadId,'thread-A-1');
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),'已完成');
    return {status:'completed',threadId:`thread-${id}-${n}`,output:'已完成实际交付'};
  },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"检查点续跑后成果完整"}'};}});
  const run=await coordinator.start(['A','B'].map(id=>({taskId:id,nodeId:'SOURCE',instruction:`交付${id}`,deliverables:[{path:`${id}.txt`,mode:'update'}]})),{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls.get('A'),2);assert.equal(calls.get('B'),1);assert.equal(checks,1);
  assert.equal(done.jobs.find(job=>job.taskId==='A').contextGeneration,2);
});

test('missing delivery is not attempt-capped; an evidenced inability closes it without final acceptance', {timeout:30000},async t=>{
  const root=await fixture(t,true);let calls=0,checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    calls++;
    if(calls===3){
      await assert.rejects(readFile(path.join(options.cwd,'required-user-sample.txt')),e=>e.code==='ENOENT');
      await options.toolHandler('task_tree_delivery_blocked',{kind:'external-dependency',recovery:{condition:'required-user-sample.txt包含真实用户样本',action:'请补充原任务要求的真实用户样本，然后继续原分支'},reason:'验收必需的用户样本未提供，不能伪造',evidence:['实际读取 required-user-sample.txt 返回 ENOENT'],attempts:[{approach:'读取必需用户样本',result:'ENOENT，用户尚未提供',toolCallIds:['required-sample-read']}]});
    }
    return {status:'completed',output:'只输出文字，没有落盘'};
  },
    reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"不应到这里"}'};}});
  const run=await coordinator.start([{taskId:'A',nodeId:'SOURCE',instruction:'必须写result.txt',deliverables:[{path:'result.txt',mode:'update'}]}],{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'blocked');assert.equal(calls,3);assert.equal(checks,0);
  assert.match(done.error,/用户样本未提供/);assert.equal(done.coordination.phase,'blocked');
  assert.match(done.jobs[0].deliveryBlocker.evidence[0],/ENOENT/);
});

test('final-only pipeline publishes reviewer progress while completed workers remain pending acceptance',async t=>{
  const root=await fixture(t,true);
  let release,started;
  const hold=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  t.after(()=>release());
  const progress=[];let checks=0,repairs=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'真实产物');return {status:'completed',output:'本轮全部完成'};},
    reviewTurn:async options=>{
      checks++;options.onNotification({method:'tool/started',params:{toolName:'read_file'}});
      started();await hold;
      if(checks===1){
        await assert.rejects(readFile(path.join(options.cwd,'missing.txt')),{code:'ENOENT'});
        return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'缺少指定交付物',issues:[{id:'missing',problem:'缺少 missing.txt',files:['missing.txt'],acceptanceCriteria:'missing.txt 内容为补齐'}]})};
      }
      assert.equal(await readFile(path.join(options.cwd,'missing.txt'),'utf8'),'补齐');
      return {status:'completed',output:'{"verdict":"pass","reason":"执行者已补齐交付物"}'};
    },repairTurn:async options=>{
      repairs++;assert.match(options.prompt,/原 Task id: A/);
      await writeFile(path.join(options.cwd,'missing.txt'),'补齐');
      return {status:'completed',output:'missing.txt 已补齐'};
    }});
  const run=await coordinator.start([{taskId:'A',nodeId:'SOURCE',instruction:'完成完整任务'}],{incremental:true,finalReviewOnly:true,onProgress:p=>progress.push(p)});
  await ready;
  const pending=await coordinator.get(run.id);
  assert.equal(pending.status,'checking');assert.equal(pending.jobs[0].status,'completed');
  assert.ok(progress.some(p=>p.event==='final_review_progress'&&p.detail.notification.params.toolName==='read_file'));
  release();const finished=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(finished.status,'accepted',finished.error);assert.equal(checks,2);assert.equal(repairs,1);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'真实产物');
  assert.equal(await readFile(path.join(root,'missing.txt'),'utf8'),'补齐');
});

test('parallel snapshot initializes a plain project and an unborn Git repository without staging user files', async t => {
  for (const unborn of [false, true]) {
    const root = await fixture(t);
    if (unborn) await exec('git', ['init', '-q'], { cwd: root });
    await writeFile(path.join(root, '.env'), 'PRIVATE_SENTINEL=never-snapshot\n');
    await writeFile(path.join(root, '.gitignore'), '.task-tree-runs/\n');
    const manager = createGitWorkspaceManager({ projectRoot: root });
    const prepared = await manager.prepare('bootstrap');
    try {
      assert.equal(await readFile(path.join(prepared.integrationPath, 'task-tree.md'), 'utf8'), tree('SOURCE'));
      await assert.rejects(readFile(path.join(prepared.integrationPath, '.env')), { code: 'ENOENT' });
      assert.equal((await exec('git', ['diff', '--cached', '--name-only'], { cwd: root })).stdout, '');
    } finally { await manager.cleanup({ ...prepared, runId: 'bootstrap' }); }
  }
});

test('a failed model result cannot be committed, integrated or reported as completed', async t => {
  const root = await fixture(t);
  let commits = 0;
  const workspace = {
    async prepare() { return { integrationPath: root, snapshotCommit: 'base' }; },
    async head() { return 'base'; }, async createWorker() { return root; },
    async inspectChanges() { return { changedFiles: ['partial.txt'] }; },
    async commit() { commits++; return 'partial'; }, async integrate() {}, async removeWorker() {},
    async summarize() { return { changedFiles: [] }; }, async accept() { return { appliedFiles: [] }; }, async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace,
    startTurn: async () => ({ status: 'failed', threadId: 'failed-thread', output: 'partial text', error: { message: 'HTTP 502' } }) });
  const run = await coordinator.start([{ taskId: 'A', nodeId: 'SOURCE', instruction: '完成结果', writeSet: [], dependsOn: [] }]);
  const finished = await coordinator.wait(run.id); await coordinator.drain();
  assert.equal(finished.status, 'failed');
  assert.equal(finished.jobs[0].status, 'failed');
  assert.match(finished.jobs[0].error, /502/);
  assert.equal(commits, 0);
});

test('incremental branch receipts include owner repairs and read-only recheck evidence', { timeout: 30000 }, async t => {
  const root = await fixture(t, true);
  const evidence = ['实际运行验证返回42'];
  let workers=0,repairs=0,checks=0;
  const coordinator = createParallelCodexCoordinator({ projectRoot: root,
    startTurn: async options => {
      if(options.prompt.includes('【执行阶段修复回交】')){
        repairs++;assert.equal(options.threadId,'worker-A');
        assert.equal(await readFile(path.join(options.cwd,'original.txt'),'utf8'),'完成\n');
        await writeFile(path.join(options.cwd,'verified.mjs'),'console.log(42);\n');
        assert.equal((await exec(process.execPath,['verified.mjs'],{cwd:options.cwd})).stdout.trim(),'42');
        return {status:'completed',output:JSON.stringify({event:'completed',evidence:'verified.mjs 已补齐并实际运行返回42'})};
      }
      workers++;
      await writeFile(path.join(options.cwd, 'original.txt'), '完成\n');
      await options.onAccepted?.({threadId:'worker-A',turnId:'turn-A'});
      return { status: 'completed', threadId:'worker-A', output: 'original.txt 已完成' };
    }, reviewTurn: async options => {
      checks++;assert.match(options.prompt,checks===1?/只读验收者/:/只读修复复验者/);
      if(checks===1){
        await assert.rejects(readFile(path.join(options.cwd,'verified.mjs')),{code:'ENOENT'});
        return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'缺少可运行验证产物',issues:[{id:'verification',problem:'缺少 verified.mjs',files:['verified.mjs'],acceptanceCriteria:'执行 verified.mjs 返回42'}]})};
      }
      assert.equal((await exec(process.execPath, ['verified.mjs'], { cwd: options.cwd })).stdout.trim(), '42');
      return { status: 'completed', output: JSON.stringify({ verdict: 'pass', reason: '执行者已补齐验证产物', evidence }) };
    }
  });
  const run = await coordinator.start([{ taskId: 'A', nodeId: 'SOURCE', instruction: '交付原始与验证产物' }], { incremental: true, finalReviewOnly:false });
  const finished = await coordinator.wait(run.id); await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error);
  assert.equal(workers,1);assert.equal(repairs,1);assert.equal(checks,2);
  assert.ok(finished.jobs[0].changedFiles.includes('verified.mjs'));
  assert.ok(finished.jobs[0].appliedFiles.includes('verified.mjs'));
  assert.deepEqual(finished.jobs[0].review.evidence, evidence);
  assert.equal(await readFile(path.join(root, 'verified.mjs'), 'utf8'), 'console.log(42);\n');
});

test('an independent pipeline reviewer sees the integrated Git candidate and can prevent application', { timeout: 30000 }, async t => {
  for (const verdict of ['failed', 'pass']) {
    const root = await fixture(t, true);
    const reviews = [];
    const coordinator = createParallelCodexCoordinator({
      projectRoot: root,
      workspace: createGitWorkspaceManager({ projectRoot: root }),
      startTurn: async options => {
        const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
        assert.ok(taskId);
        await writeFile(path.join(options.cwd, `${taskId}.txt`), `${taskId}\n`);
        await options.onAccepted?.({ threadId: `worker-${taskId}`, turnId: `turn-${taskId}` });
        return { status: 'completed', threadId: `worker-${taskId}`, output: '{"event":"completed","evidence":"真实文件已写入","peerRequests":[]}' };
      },
      reviewTurn: async options => {
        reviews.push(options);
        assert.match(options.prompt, /按当前目标完成两份文件/);
        assert.doesNotMatch(options.prompt, /diff --git|改动文件|执行者报告|真实改动文件/);
        assert.doesNotMatch(options.prompt, /真实文件已写入|A\.txt|B\.txt/);
        assert.equal(await readFile(path.join(options.cwd, 'A.txt'), 'utf8'), 'A\n');
        assert.equal(await readFile(path.join(options.cwd, 'B.txt'), 'utf8'), 'B\n');
        assert.equal(options.persistDialogue, false);
        assert.equal(options.messages, undefined, 'checker must not receive a copied conversation/context transcript');
        assert.equal(options.dialogueContext, undefined, 'checker exchange must not enter durable user dialogue');
        return { status: 'completed', output: JSON.stringify({ verdict, reason: verdict === 'failed' ? '发现未完成项且无法修复' : '结果完整' }) };
      }
    });
    const run = await coordinator.start([
      { taskId: 'A', nodeId: 'SOURCE', instruction: '创建 A.txt', writeSet: ['A.txt'], dependsOn: [] },
      { taskId: 'B', nodeId: 'SOURCE', instruction: '创建 B.txt', writeSet: ['B.txt'], dependsOn: [] }
    ], { objective: '按当前目标完成两份文件', contextMessages: [{ role: 'user', content: '过期上下文' }],
      historyMessages: [{ role: 'user', content: '聊天归档不应进入最终检查' }] });
    await coordinator.wait(run.id);
    await coordinator.drain();
    const finished = await coordinator.get(run.id);
    assert.equal(reviews.length, 1);
    assert.equal(finished.review.status, verdict === 'pass' ? 'passed' : 'failed');
    assert.equal(finished.status, verdict === 'pass' ? 'accepted' : 'failed');
    if (verdict === 'failed') {
      await assert.rejects(readFile(path.join(root, 'A.txt')), { code: 'ENOENT' });
      await assert.rejects(readFile(path.join(root, 'B.txt')), { code: 'ENOENT' });
    } else {
      assert.equal(await readFile(path.join(root, 'A.txt'), 'utf8'), 'A\n');
      assert.equal(await readFile(path.join(root, 'B.txt'), 'utf8'), 'B\n');
    }
  }
});

test('the final pipeline reviewer returns defects to the original owner and rechecks before application', { timeout: 30000 }, async t => {
  const root = await fixture(t, true);
  let reviews = 0, repairs = 0;
  const coordinator = createParallelCodexCoordinator({
    projectRoot: root,
    workspace: createGitWorkspaceManager({ projectRoot: root }),
    startTurn: async options => {
      await writeFile(path.join(options.cwd, 'original.txt'), '原成果\n');
      await options.onAccepted?.({ threadId: 'worker-A', turnId: 'turn-A' });
      return { status: 'completed', threadId: 'worker-A', output: '{"event":"completed","peerRequests":[]}' };
    },
    reviewTurn: async options => {
      reviews++;
      assert.match(options.prompt, reviews===1?/只读验收者/:/只读修复复验者/);
      if(reviews===1){
        await assert.rejects(readFile(path.join(options.cwd,'repair.txt')),{code:'ENOENT'});
        return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'缺少补齐产物',issues:[{id:'repair',problem:'缺少 repair.txt',files:['repair.txt'],acceptanceCriteria:'repair.txt 内容为补齐'}]})};
      }
      assert.equal(await readFile(path.join(options.cwd,'repair.txt'),'utf8'),'补齐\n');
      return { status: 'completed', output: JSON.stringify({ verdict: 'pass', reason: '执行者已补齐，独立复验通过' }) };
    },
    repairTurn: async options => {
      repairs++;
      assert.equal(options.threadId,'worker-A');assert.match(options.prompt,/原 Task id: A/);
      assert.equal(await readFile(path.join(options.cwd,'original.txt'),'utf8'),'原成果\n');
      await writeFile(path.join(options.cwd, 'repair.txt'), '补齐\n');
      return { status: 'completed', output: '已修复' };
    }
  });
  const run = await coordinator.start([{ taskId: 'A', nodeId: 'SOURCE', instruction: '交付结果', writeSet: ['original.txt'], dependsOn: [] }]);
  await coordinator.wait(run.id);
  await coordinator.drain();
  const finished = await coordinator.get(run.id);
  assert.equal(finished.status, 'accepted', finished.error);
  assert.equal(finished.review.status, 'passed');
  assert.equal(reviews, 2);
  assert.equal(repairs, 1);
  assert.deepEqual(finished.result.appliedFiles.sort(), ['original.txt', 'repair.txt']);
  assert.equal(await readFile(path.join(root, 'repair.txt'), 'utf8'), '补齐\n');
});

test('tool-server PID and port files never cause spurious merges, while task metadata edits remain allowed', async t => {
  const root = await fixture(t, true);
  const manager = createGitWorkspaceManager({ projectRoot: root });
  const prepared = await manager.prepare('runtime-files');
  const worker = await manager.createWorker('runtime-files', 'A', prepared.snapshotCommit);
  try {
    await writeFile(path.join(worker, '.task-tree-server.pid'), '12345');
    await writeFile(path.join(worker, '.task-tree-port'), '12345');
    await writeFile(path.join(worker, 'result.txt'), 'real result');
    const inspected = await manager.inspectChanges(worker, prepared.snapshotCommit);
    assert.deepEqual(inspected.changedFiles, ['result.txt']);
    const commit = await manager.commit(worker, 'worker', prepared.snapshotCommit);
    const files = (await exec('git', ['diff', '--name-only', prepared.snapshotCommit, commit], { cwd: worker })).stdout;
    assert.equal(files, 'result.txt\n');
  } finally { await manager.removeWorker(worker); await manager.cleanup({ ...prepared, runId: 'runtime-files' }); }
});

test('explicit tool workspace wins over provider root; branch field patches cannot overwrite the live source tree', { timeout: 30000 }, async t => {
  const source = await fixture(t);
  const worker = await fixture(t);
  await mkdir(path.join(worker, 'subtrees'));
  await writeFile(path.join(worker, 'subtrees/BRANCH.md'), tree('BRANCH'));
  const bridge = await createTaskTreeAgentTools({ cwd: worker, environment: {
    TASK_TREE_PROJECT_ROOT: source, TASK_TREE_CONTEXT_TREE_FILE: 'subtrees/BRANCH.md'
  } });
  try {
    const focus = await bridge.call('task_tree_focus');
    assert.equal(focus.projectRoot, worker);
    assert.equal(focus.nextNode.id, 'BRANCH');
    const receipt = await bridge.call('task_tree_write', { nodeId: 'BRANCH', fields: { CurrentResult: '只修改隔离分支。' }, reason: '验证隔离字段补丁' });
    assert.ok(receipt.changes.some(change => change.nodeId === 'BRANCH' && change.after === '只修改隔离分支。'));
    assert.match(await readFile(path.join(worker, 'subtrees/BRANCH.md'), 'utf8'), /只修改隔离分支/);
    assert.equal(await readFile(path.join(source, 'task-tree.md'), 'utf8'), tree('SOURCE'));
    assert.equal(await readFile(path.join(worker, 'task-tree.md'), 'utf8'), tree('SOURCE'));
  } finally {
    await bridge.close();
    const pid = Number(await readFile(path.join(worker, '.task-tree-server.pid'), 'utf8').catch(() => 0));
    if (pid) {
      try { process.kill(pid, 'SIGTERM'); } catch(error) { if(error.code!=='ESRCH')throw error; }
      const deadline=Date.now()+5000;
      while(Date.now()<deadline){
        try { process.kill(pid,0); } catch(error) { if(error.code==='ESRCH')break;throw error; }
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},'fixture service must settle before its project directory is removed');
    }
  }
});

test('selected tree gets eight host-maintained branch records, runs concurrently and merges every result', { timeout: 30000 }, async t => {
  const root = await fixture(t, true);
  await mkdir(path.join(root, 'trees'));
  await writeFile(path.join(root, 'trees/selected.md'), tree('SELECTED'));
  await writeFile(path.join(root, 'task-trees.json'), JSON.stringify({ activeMethod: 'method', trees: [
    { id: 'method', role: 'method', path: 'task-tree.md', title: '主树' },
    { id: 'selected', role: 'reference', path: 'trees/selected.md', title: '选中树' }
  ] }));
  const jobs = Array.from({ length: 8 }, (_, i) => ({ taskId: `job${i}`, nodeId: 'SELECTED', title: `结果${i}`,
    instruction: `写入独立结果${i}`, writeSet: [`result${i}.txt`], dependsOn: [] }));
  let started = 0, active = 0, maximum = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const startTurn = async options => {
    if (options.prompt.includes('Automatic Parallel Planner')) {
      assert.match(options.prompt, /SELECTED/);
      return { threadId: 'planner', output: JSON.stringify({ summary: '八项结果', jobs }) };
    }
    const id = options.prompt.match(/^Task id: (.+)$/m)?.[1];
    const call = options.initialToolCalls[0];
    const nodeId = JSON.parse(call.function.arguments).nodeId;
    assert.equal(nodeId, 'SELECTED', 'workers read the real source content, not the host reporting node');
    assert.equal(options.environment.TASK_TREE_MAINTENANCE_OWNER,'host');
    const executionNodeId=options.prompt.match(/^Execution node: (.+)$/m)?.[1];
    assert.ok(executionNodeId);
    assert.notEqual(executionNodeId,nodeId);
    const relative = options.prompt.match(/^Branch subtree: (.+)$/m)?.[1];
    assert.ok(relative, 'worker must be told exactly where its editable subtree lives');
    const markdown = await readFile(path.join(options.cwd, relative), 'utf8');
    assert.match(markdown, new RegExp(`## ${executionNodeId} -`));
    active++; maximum = Math.max(maximum, active);
    if (++started === jobs.length) release();
    await barrier;
    await writeFile(path.join(options.cwd, `${id}.txt`), `result ${id}\n`);
    active--;
    return { status: 'completed', threadId: `thread-${id}`, output: JSON.stringify({ event: 'completed', evidence: id }) };
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn });
  t.after(() => { release(); });
  const run = await coordinator.plan({ objective: '完成八项独立结果', treeId: 'selected', nodeId: 'SELECTED' });
  const finished = await coordinator.wait(run.id); await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error);
  assert.equal(maximum, 8);
  assert.equal(finished.sourceTree.path, 'trees/selected.md');
  const registry = JSON.parse(await readFile(path.join(root, 'task-trees.json'), 'utf8'));
  assert.equal(registry.activeMethod, 'method', 'do not move the human project focus');
  assert.ok(!registry.trees.some(item => item.id === finished.branchTree.id),'execution branches belong under the original tree');
  assert.equal(await readFile(path.join(root,'trees/selected.md'),'utf8'),tree('SELECTED'),'host execution records do not rewrite the business source');
  assert.deepEqual(finished.branchTree.sourceLink,{treeId:'selected',path:'trees/selected.md',nodeId:'SELECTED'});
  assert.ok(!registry.trees.some(item => item.id === finished.branchTree.id && !item.runtimeKind));
  const runTree = await readFile(path.join(root, finished.branchTree.path), 'utf8');
  assert.equal((runTree.match(/- SubtreeFile:/g) || []).length, 8);
  assert.equal(new Set(finished.jobs.map(j => j.executionNodeId)).size, 8);
  for (const job of finished.jobs) {
    assert.equal(await readFile(path.join(root, `${job.taskId}.txt`), 'utf8'), `result ${job.taskId}\n`);
    const record=await readFile(path.join(root, job.subtreeFile), 'utf8');
    assert.match(record,/- Completion: 已完成/,'host persists the completed branch receipt');
    assert.doesNotMatch(record,/尚未执行，结果待/);
  }
  assert.equal(await readFile(path.join(root, 'task-tree.md'), 'utf8'), tree('SOURCE'));
  assert.equal((await exec('git', ['ls-files', '--unmerged'], { cwd: root })).stdout, '');
});

test('single-branch automatic plans write verified status back to the exact selected source tree', { timeout: 30000 }, async t => {
  const root = await fixture(t, true);
  await mkdir(path.join(root, 'trees'));
  const selectedTree = tree('SELECTED').replace('- Problem: 完成独立结果', '- Problem: 完成独立结果\n- CurrentResult: 尚未完成\n- NextIdea: 待推进');
  await writeFile(path.join(root, 'trees/selected.md'), selectedTree);
  await writeFile(path.join(root, 'task-trees.json'), JSON.stringify({ activeMethod: 'method', trees: [
    { id: 'method', role: 'method', path: 'task-tree.md', title: '主树' },
    { id: 'selected', role: 'reference', path: 'trees/selected.md', title: '用户选中的业务树' }
  ] }));
  let workerCalls = 0;
  const coordinator = createParallelCodexCoordinator({ projectRoot: root,
    startTurn: async options => {
      if (options.prompt.includes('Automatic Parallel Planner')) {
        return { threadId: 'planner', output: JSON.stringify({ summary: '一个业务分支', jobs: [
          { taskId: 'analysis', nodeId: 'SELECTED', title: '业务分析', instruction: '完成并验证业务分析', deliverables: [{ path: 'analysis.md', mode: 'update' }] }
        ] }) };
      }
      const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
      if (taskId === 'analysis') {
        workerCalls++;
        assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE, 'trees/selected.md');
        assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID, 'SELECTED');
        assert.match(options.prompt, /treeId=selected；文件=trees\/selected\.md；节点=SELECTED/);
        await writeFile(path.join(options.cwd, 'analysis.md'), '经验证的业务分析结果');
        const sourcePath = path.join(options.cwd, 'trees/selected.md');
        const markdown = await readFile(sourcePath, 'utf8');
        assert.match(markdown, /- CurrentResult: 尚未完成/);
        assert.match(markdown, /- NextIdea: 待推进/);
        await writeFile(sourcePath, markdown
          .replace('- CurrentResult: 尚未完成', '- CurrentResult: 业务分析已完成并通过独立验收。')
          .replace('- NextIdea: 待推进', '- NextIdea: 按证据推进下一项业务工作。'));
        assert.match(await readFile(sourcePath, 'utf8'), /业务分析已完成并通过独立验收/);
      } else {
        assert.equal(taskId, 'analysis');
        await writeFile(path.join(options.cwd, 'analysis.md'), '经验证的业务分析结果');
      }
      return { status: 'completed', threadId: `thread-${taskId}`, output: `${taskId} 已完成实际写入` };
    },
    reviewTurn: async () => ({ status: 'completed', output: '{"verdict":"pass","reason":"已检查分析产物和来源树节点回写"}' })
  });
  const run = await coordinator.plan({ objective: '完成一个业务分析', treeId: 'selected', nodeId: 'SELECTED', ensureSourceTreeDelivery: true });
  const finished = await coordinator.wait(run.id); await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error);
  assert.equal(workerCalls, 1, 'the existing terminal worker must deliver the source node without a redundant agent');
  assert.equal(finished.deliveryTarget.treeId, 'selected');
  assert.equal(finished.deliveryTarget.path, 'trees/selected.md');
  assert.equal(finished.deliveryTarget.nodeId, 'SELECTED');
  assert.equal(finished.deliveryTarget.status, 'applied');
  assert.deepEqual(finished.deliveryTarget.appliedFiles, ['trees/selected.md']);
  assert.ok(finished.deliveryTarget.treeChanges.length > 0, 'the exact source-tree node change must be in the merge receipt');
  assert.match(await readFile(path.join(root, 'trees/selected.md'), 'utf8'), /业务分析已完成并通过独立验收/);
  assert.equal(await readFile(path.join(root, 'task-tree.md'), 'utf8'), tree('SOURCE'), 'delivery must not silently switch or edit another tree');
});

test('new branches are materialized before scheduling and start before the original branches finish', { timeout: 30000 }, async t => {
  const root = await fixture(t, true);
  let release, started, extraStarted;
  const hold = new Promise(resolve => { release = resolve; });
  const firstReady = new Promise(resolve => { started = resolve; });
  const extraReady = new Promise(resolve => { extraStarted = resolve; });
  let count = 0;
  const jobs = ['a', 'b'].map(taskId => ({ taskId, nodeId: 'SOURCE', title: taskId, instruction: `交付独立结果${taskId}`, writeSet: [], dependsOn: [] }));
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn: async options => {
    if (options.prompt.includes('Automatic Parallel Planner')) return { output: JSON.stringify({ jobs }) };
    if (options.prompt.includes('Single Parallel Branch Planner')) return { output: JSON.stringify({ job: { ...jobs[0], taskId: 'extra',instruction:'交付追加独立成果extra' } }) };
    const id = options.prompt.match(/^Task id: (.+)$/m)[1];
    const relative = options.prompt.match(/^Branch subtree: (.+)$/m)[1];
    await readFile(path.join(options.cwd, relative));
    const taskFile = relative.replace(/\.md$/, '.task.json');
    const instructions = JSON.parse(await readFile(path.join(options.cwd, taskFile), 'utf8'));
    assert.equal(instructions.taskId, id);
    if (!['a', 'b'].includes(id)) extraStarted();
    else { if (++count === 2) started(); await hold; }
    await writeFile(path.join(options.cwd, id + '.txt'), id);
    return { status: 'completed', output: JSON.stringify({ event: 'completed', evidence: id }) };
  } });
  t.after(() => { release(); });
  const run = await coordinator.plan();
  const wait = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(async () => {
      const state = await coordinator.get(run.id);
      reject(new Error(JSON.stringify({ status: state.status, error: state.error, jobs: state.jobs.map(j => ({ taskId: j.taskId, status: j.status, error: j.error })) })));
    }, 5000); timer.unref();
  })]);
  await wait(firstReady);
  const appended = await coordinator.addBranch(run.id, { nodeId: 'SOURCE' });
  assert.equal(appended.jobs.length, 3);
  await wait(extraReady);
  release();
  const result = await coordinator.wait(run.id); await coordinator.drain();
  assert.equal(result.status, 'accepted', result.error);
  const appendedId = appended.jobs.at(-1).taskId;
  assert.equal(await readFile(path.join(root, appendedId + '.txt'), 'utf8'), appendedId);
  assert.equal((await readFile(path.join(root, result.branchTree.path), 'utf8')).match(/- SubtreeFile:/g).length, 3);
});
