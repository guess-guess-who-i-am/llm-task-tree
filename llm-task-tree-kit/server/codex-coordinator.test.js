import {ALLOCATION_GUIDANCE} from './execution-allocation.js';
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildPlannerPrompt,
  PLANNER_TOOLS,
  buildBranchPlannerPrompt,
  buildBranchInputContext,
  buildWorkerPrompt,
  compactWorkerOutput,
  canWorkerSplit,
  assignReviewRepairJobs,
  inferParallelDependencies,
  createParallelCodexCoordinator,
  normalizeParallelPlan,
  validateParallelJobs,
  normalizeWorkerInputPaths
} from "./codex-coordinator.js";
import { createGitWorkspaceManager } from "./parallel-worktree.js";
import {createWorkerDeliveryGuard} from './execution-coordination.js';
import {recordParallelBranchResults} from './parallel-branch-tree.js';
import {patchNodeFields} from './tree-node-patch.js';
import { saveAttachment } from './chat-attachments.js';
import { updateNodeMaterial } from './node-materials.js';

const exec = promisify(execFile);

test('behavior contract preserves business outcomes while permitting an explicitly replaced DOM',()=>{
 const behaviorContract={preserve:['用户能看见分析依据并导出报告'],replace:['旧.profile-chart改为#chart-profile']};
 const jobs=validateParallelJobs([{taskId:'report',nodeId:'ROOT',instruction:'实现正式报告',behaviorContract}]);
 assert.deepEqual(jobs[0].behaviorContract,behaviorContract);
 const prompt=buildWorkerPrompt(jobs[0]);
 assert.ok(prompt.includes(behaviorContract.preserve[0]));assert.ok(prompt.includes(behaviorContract.replace[0]));
 assert.match(prompt,/不为满足旧选择器或类名把新版修回旧版/);
 assert.throws(()=>validateParallelJobs([{taskId:'report',nodeId:'ROOT',instruction:'实现正式报告',behaviorContract:{preserve:'anything'}}]),/behaviorContract/);
});

// Mock workspaces must honor the real producer contract: the source business
// tree exists in each isolated worker before host execution records are added.
async function mockWorker(root,cwd){
  await mkdir(cwd,{recursive:true});
  await writeFile(path.join(cwd,'task-tree.md'),await readFile(path.join(root,'task-tree.md')));
  return cwd;
}


// Model the workspace producer's current seed contract. These tests use
// symbolic commits; the real Git baseline behavior is exercised separately.
async function seedMockWorkerBaseline(cwd,sourceCommit,files){
  assert.ok(sourceCommit);assert.ok(files.length);
  await Promise.all(files.map(file=>readFile(path.join(cwd,file))));
  return sourceCommit;
}


test('standalone planner exposes local partition comparison and preserves its result-to-job instructions',()=>{
  assert.ok(PLANNER_TOOLS.some(t=>t.function.name==='task_tree_compare_execution'));
  assert.ok(PLANNER_TOOLS.some(t=>t.function.name==='task_tree_read'));
  assert.ok(!PLANNER_TOOLS.some(t=>/plan_execute|split_work|exec_command/.test(t.function.name)));
  const prompt=buildPlannerPrompt('# LLM Task Graph\n## ROOT - 本轮任务\n- Problem: 交付全部模块\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  assert.match(prompt,/partition生成平衡分组/);assert.match(prompt,/分组逐项转成jobs/);
  assert.equal(prompt.split(ALLOCATION_GUIDANCE).length-1,1);
});

test('external absolute inputs stay explicit while project paths enter the review snapshot', () => {
  const project = '/tmp/claude-project';
  assert.deepEqual(normalizeWorkerInputPaths([
    'intake/normalized/wechat',
    `${project}/docs/source.md`,
    '/private/tmp/claude-analysis/mounted/Claude.app/Contents/Resources/app.asar'
  ], project), {
    relativePaths: ['intake/normalized/wechat', 'docs/source.md'],
    externalPaths: ['/private/tmp/claude-analysis/mounted/Claude.app/Contents/Resources/app.asar']
  });
  const prompt = buildWorkerPrompt({
    taskId: 'external', nodeId: 'ROOT', instruction: '只读分析外部应用', writeSet: [],
    externalInputPaths: ['/private/tmp/claude-analysis/mounted/Claude.app/Contents/Resources/app.asar']
  });
  assert.match(prompt, /外部输入引用/);
  assert.match(prompt, /不可用时报告具体路径/);
});

test('a new run forks a busy persistent context and preserves the original key', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-busy-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 上下文分叉\n- Problem: 并行执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let attempts = 0;
  const contextKeys = [];
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: path.join(root, 'integration'), snapshotCommit: 'base' }; },
    async head() { return 'base'; },
    async createWorker(_runId, _taskId, _commit, { contextKey } = {}) {
      attempts += 1;
      contextKeys.push(contextKey);
      if (attempts === 1) throw Object.assign(new Error('已有任务持有上下文'), { code: 'CONTEXT_BUSY' });
      const worker = path.join(root, 'worker');
      await mkdir(worker, { recursive: true });
      await writeFile(path.join(worker, 'task-tree.md'), await readFile(path.join(root, 'task-tree.md')));
      return worker;
    },
    async inspectChanges() { return { changedFiles: [], violations: [] }; },
    async summarize() { return { changedFiles: [], stat: '', patchPreview: '' }; },
    async commit() { return 'commit'; }, async integrate() {},
    async accept() { return { appliedFiles: [] }; }, async removeWorker() {}, async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({
    projectRoot: root, workspace,
    startTurn: async options => {
      assert.equal(options.routingPrompt,'完成独立分析');
      assert.match(options.prompt,/Task id: agent-core/,'complete execution handoff remains separate from discovery');
      await options.onAccepted?.({ threadId: 'fresh-thread', turnId: 'fresh-turn' });
      return { status: 'completed', threadId: 'fresh-thread', output: '分支完成' };
    }
  });
  const started = await coordinator.start([{ taskId: 'agent-core', nodeId: 'ROOT', instruction: '完成独立分析', writeSet: [], dependsOn: [], contextKey: 'root-53175bcc05' }], { incremental: true, finalReviewOnly: true });
  const done = await coordinator.wait(started.id);
  await coordinator.drain();
  assert.equal(done.status, 'accepted', done.error);
  assert.equal(contextKeys[0], 'root-53175bcc05');
  assert.notEqual(contextKeys[1], contextKeys[0]);
  assert.equal(done.jobs[0].contextForkedFrom, 'root-53175bcc05');
  assert.ok(done.events.some(event => event.type === 'context_forked_busy'));
});

test('directory delivery passes the real completion guard and Git integration without rewriting its contract',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'directory-delivery-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'directory-delivery-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Delivery Test']);await git(['config','user.email','delivery@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 目录交付\n- Problem: 保存可运行模块\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let calls=0,reviews=0;
  const contract=[{path:'module/',mode:'update'}];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      calls++;
      assert.equal(await options.completionGuard(),undefined,'ordinary completion does not scan directories');
      await mkdir(path.join(options.cwd,'module/src'),{recursive:true});
      await writeFile(path.join(options.cwd,'module/src/index.mjs'),'export const value = 42;\n');
      await writeFile(path.join(options.cwd,'module/README.md'),'模块与验证结果\n');
      assert.equal(await options.completionGuard(),undefined,'directory fulfills the original contract');
      return {status:'completed',threadId:'directory-worker',output:'模块已交付'};
    },
    reviewTurn:async options=>{
      reviews++;
      assert.match(await readFile(path.join(options.cwd,'module/src/index.mjs'),'utf8'),/value = 42/);
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'模块文件已核对'})};
    }});
  const run=await coordinator.start([{taskId:'module',nodeId:'ROOT',instruction:'实现模块并交付目录',writeSet:[],dependsOn:[],deliverables:contract}],{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls,1);assert.equal(reviews,1);
  assert.deepEqual(done.jobs[0].deliverables,contract);
  assert.equal(done.jobs[0].deliveryReceipt,undefined);
  assert.match(await readFile(path.join(root,'module/src/index.mjs'),'utf8'),/value = 42/);
  assert.match(await readFile(path.join(root,'module/README.md'),'utf8'),/模块/);
});

for(const guidance of [false,true])test(`merge resume publishes the ${guidance?'new guided':'original'} Git delivery, not later checkout drift`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'delivery-snapshot-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'delivery-snapshot-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 成果整合\n- Problem: 保留版本\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'keep.txt'),'must survive');
  await writeFile(path.join(root,'remove.txt'),'intentionally obsolete');
  const workspace=createGitWorkspaceManager({projectRoot:root,tempRoot});
  const integrate=workspace.accept.bind(workspace);
  let workerPath,turns=0,interrupt=true;
  workspace.accept=async (...args)=>{
    if(interrupt){
      await rm(path.join(workerPath,'keep.txt'),{force:true});
      await writeFile(path.join(workerPath,'new.txt'),'late drift');
      throw new Error('独立合并失败：测试中断');
    }
    return integrate(...args);
  };
  const startTurn=async options=>{
    turns++;workerPath=options.cwd;
    await rm(path.join(workerPath,'remove.txt'),{force:true});
    if(turns===2){
      const mail=await options.beforeModelRequest();
      assert.ok(mail.some(item=>item.content.includes('落实新版成果')));
      await writeFile(path.join(workerPath,'keep.txt'),'must survive');
    }
    await writeFile(path.join(workerPath,'new.txt'),turns===1?'original delivery':'guided delivery');
    return {status:'completed',threadId:'snapshot-worker',output:'已交付'};
  };
  const first=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn});
  const started=await first.start([{taskId:'product',nodeId:'ROOT',instruction:'替换旧产物，保留无关文件',writeSet:[],dependsOn:[],
    deliverables:[{path:'remove.txt',mode:'delete'},{path:'new.txt',mode:'update'}]}],{incremental:true,finalReviewOnly:true});
  assert.equal((await first.wait(started.id)).status,'failed');
  interrupt=false;
  await first.drain();
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs',started.id+'.json'),'utf8')).jobs[0];
  assert.ok(saved.workspaceCheckpoint?.commit,'ordinary workspace recovery remains available');
  assert.notEqual(saved.workspaceCheckpoint.commit,saved.workerDelivery.commit);
  const git=args=>exec('git',args,{cwd:root});
  const changed=async commit=>new Set((await git(['diff','--name-only',saved.sourceCommit,commit])).stdout.trim().split('\n'));
  assert.ok((await changed(saved.workspaceCheckpoint.commit)).has('keep.txt'),'draft snapshot contains the accidental removal');
  const productPaths=await changed(saved.workerDelivery.commit);
  assert.ok(productPaths.has('remove.txt')&&productPaths.has('new.txt')&&!productPaths.has('keep.txt'));
  const restarted=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn});
  await restarted.resume(started.id,guidance?{resumeGuidance:[{taskId:'product',clientMessageId:'new-guidance',content:'落实新版成果'}]}:undefined);
  const done=await restarted.wait(started.id);await restarted.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(turns,guidance?2:1,'only new guidance should require a model turn');
  assert.equal(await readFile(path.join(root,'new.txt'),'utf8'),guidance?'guided delivery':'original delivery');
  assert.equal(await readFile(path.join(root,'keep.txt'),'utf8'),'must survive');
  await assert.rejects(readFile(path.join(root,'remove.txt')),{code:'ENOENT'});
});

test('planner dependency references serialize consumers but leave unrelated work parallel',()=>{
  const inferred=inferParallelDependencies([
    {taskId:'download',title:'下载 A5 包',instruction:'下载并解包',deliverables:[{path:'a5-artifacts/package.js',mode:'update'}],dependsOn:[]},
    {taskId:'analyze',title:'分析包内实现',instruction:'读取已解包文件，输出源码分析',inputPaths:['a5-artifacts/package.js'],deliverables:[{path:'a5-analysis/mechanism.md',mode:'update'}],writeSet:['a5-analysis/mechanism.md'],dependsOn:[]},
    {taskId:'report',title:'综合报告',instruction:'基于已交付的包与源码分析写报告',inputPaths:['a5-artifacts/package.js','a5-analysis/mechanism.md'],writeSet:['a5-analysis/report.md'],dependsOn:[]}
  ]);
  assert.deepEqual(inferred.jobs.map(job=>job.dependsOn),[[],['download'],['download','analyze']]);
  assert.equal(inferred.repairs.length,2);
  const unrelated=inferParallelDependencies([
    {taskId:'a',title:'检查A',instruction:'独立核对A',dependsOn:[]},
    {taskId:'b',title:'检查B',instruction:'独立核对B',dependsOn:[]}
  ]);
  assert.deepEqual(unrelated.jobs.map(job=>job.dependsOn),[[],[]]);
});

test('worker distinguishes execution reporting from required business-tree delivery',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'worker-business-delivery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const graph=id=>`# LLM Task Graph\n## ${id} - 业务交付\n- Problem: 更新实际业务结论\n- CurrentResult: 待交付\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
  const business=graph('BUSINESS');await writeFile(path.join(root,'task-tree.md'),business);
  await mkdir(path.join(root,'subtrees'));
  await writeFile(path.join(root,'subtrees/index.md'),graph('P_fixture').replace('# GraphState','## P_A - 执行记录\n- CurrentResult: 宿主正在推进本分支，尚未交付。\n# GraphState'));
  await writeFile(path.join(root,'subtrees/P_A.md'),graph('P_A').replace('待交付','宿主正在推进本分支，尚未交付。'));
  const job={taskId:'A',nodeId:'BUSINESS',executionNodeId:'P_A',subtreeFile:'subtrees/P_A.md',instruction:'更新指定业务节点',writeSet:[],workerPath:root,
    deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['BUSINESS']}]};
  const prompt=buildWorkerPrompt(job);
  assert.match(prompt,/宿主根据实际合入回执同步执行汇报节点/);
  assert.match(prompt,/业务目标要求的树内容仍由执行者实际修改/);
  assert.match(prompt,/交付合同.*不是文件权限白名单/);
  assert.match(prompt,/显式指定已知treeId/);
  const guard=createWorkerDeliveryGuard(job,{projectRoot:root});
  await recordParallelBranchResults(root,{id:'fixture',status:'checking',finalReviewOnly:true,branchTree:{path:'subtrees/index.md'},jobs:[{...job,status:'completed'}]});
  assert.match(await readFile(path.join(root,job.subtreeFile),'utf8'),/本分支已实施并整合，待整体最终验收/);
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),business,'host reporting must not invent a business-tree delivery');
  assert.equal(await guard(),undefined,'host completion does not demand tree changes');
  await writeFile(path.join(root,'task-tree.md'),patchNodeFields(business,'BUSINESS',{CurrentResult:'已按原始资料完成业务结论，缺口已保留。'}).markdown);
  assert.equal(await guard(),undefined,'the specified business node must actually change');
});

test('dependency inference does not serialize negative references, substring names or shared write scopes',()=>{
  const jobs=inferParallelDependencies([
    {taskId:'api',title:'API实现',instruction:'实现接口',writeSet:['src/**']},
    {taskId:'docs',instruction:'无需依赖任务1，读取 api-client 的已有接口并更新说明',writeSet:['src/**']}
  ]).jobs;
  assert.deepEqual(jobs.map(job=>job.dependsOn||[]),[[],[]]);
  const appended=validateParallelJobs([
    {taskId:'new-a',nodeId:'ROOT',instruction:'输出独立数据文件',deliverables:[{path:'new.txt',mode:'update'}]},
    {taskId:'new-b',nodeId:'ROOT',instruction:'读取新生成的数据文件写报告',inputPaths:['new.txt']}
  ],{existingJobs:[{taskId:'old',dependsOn:[]}],knownTaskIds:['old']});
  assert.deepEqual(appended[1].dependsOn,['new-a'],'structured input consumption refers to this plan, not old jobs');
  assert.throws(()=>validateParallelJobs([
    {taskId:'a',nodeId:'ROOT',instruction:'读取输入，输出A',inputPaths:['b.txt'],deliverables:[{path:'a.txt',mode:'update'}]},
    {taskId:'b',nodeId:'ROOT',instruction:'读取输入，输出B',inputPaths:['a.txt'],deliverables:[{path:'b.txt',mode:'update'}]}
  ]),/环|cycle|循环/i,'invalid dependency contracts are rejected before any worker starts');
});

test('review issues return to original owners and overlapping writes do not run concurrently',()=>{
  const jobs=[{taskId:'api',changedFiles:['src/api.js'],contextThreadId:'original-api'},
    {taskId:'ui',changedFiles:['src/ui.js'],contextThreadId:'original-ui'}];
  const assigned=assignReviewRepairJobs(jobs,{reason:'两个边界失败',issues:[
    {id:'a',problem:'接口错误',files:['src/api.js']},
    {id:'b',problem:'界面错误',files:['src/ui.js']}
  ]});
  assert.deepEqual(assigned.map(item=>[item.owner.taskId,item.issues.map(issue=>issue.id)]),[['api',['a']],['ui',['b']]]);
  assert.equal(assignReviewRepairJobs(jobs.map(job=>({...job,writeSet:['src/**']})),{issues:[
    {id:'a',problem:'接口错误',files:['src/api.js']},{id:'b',problem:'界面错误',files:['src/ui.js']}
  ]}).length,2,'real file ownership takes priority over broad planning write sets');
  const shared=assignReviewRepairJobs(jobs,{issues:[{id:'both',problem:'接口联动',files:['src/api.js','src/ui.js']},
    {id:'ui',problem:'状态显示',files:['src/ui.js']}]});
  assert.equal(shared.length,1,'cross-owner issue must coalesce overlapping repair groups');
  assert.deepEqual(shared[0].issues.map(issue=>issue.id),['both','ui']);
  assert.throws(()=>assignReviewRepairJobs(jobs,{reason:'最终产物不完整',evidence:['缺少组装结果']}),/具体可执行问题/);
});

test('review-declared missing source inputs are snapshotted into the retained repair worker and rechecked', {timeout:30000}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-repair-input-handoff-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-repair-input-workspaces-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Review Input Test']);await git(['config','user.email','review-input@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 聊天核查\n- Problem: 根据明确输入完成聊天核查\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'.gitignore'),'intake/normalized/wechat/\n');
  await writeFile(path.join(root,'analysis.md'),'待核查');
  await mkdir(path.join(root,'intake/normalized/wechat'),{recursive:true});
  await writeFile(path.join(root,'intake/normalized/wechat/messages.json'),'fixture source messages');
  await git(['add','task-tree.md','.gitignore','analysis.md']);await git(['commit','-m','fixture']);
  let reviewCalls=0,repairCalls=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      await assert.rejects(readFile(path.join(options.cwd,'intake/normalized/wechat/messages.json')),{code:'ENOENT'});
      await writeFile(path.join(options.cwd,'analysis.md'),'待核查');
      await options.onAccepted?.({threadId:'original-chat-worker',turnId:'initial'});
      return {status:'completed',threadId:'original-chat-worker',output:'等待来源聊天输入'};
    },
    repairTurn:async options=>{
      repairCalls++;
      assert.equal(await readFile(path.join(options.cwd,'intake/normalized/wechat/messages.json'),'utf8'),'fixture source messages');
      assert.match(options.prompt,/本轮本地输入交接/);
      await writeFile(path.join(options.cwd,'analysis.md'),'已依据来源聊天输入完成核查');
      return {status:'completed',threadId:options.threadId,output:'已完成原文核查'};
    },
    reviewTurn:async options=>{
      reviewCalls++;
      assert.equal(await readFile(path.join(options.cwd,'analysis.md'),'utf8'),reviewCalls===1?'待核查':'已依据来源聊天输入完成核查');
      if(reviewCalls===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'缺少原始聊天核查',issues:[{
        id:'chat-source',problem:'原文输入尚未交接，无法完成核查；应交接 intake/normalized/wechat 后逐条核验。',
        files:['analysis.md'],inputPaths:['intake/normalized/wechat'],acceptanceCriteria:'读取来源消息并完成核查'}],evidence:['候选分析未使用来源消息']})};
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'原文核查已完成',evidence:['候选分析已由来源消息支持']})};
    }});
  const started=await coordinator.start([{taskId:'chat',nodeId:'ROOT',instruction:'根据本轮收到的资料完成核查',writeSet:['analysis.md']}],
    {incremental:true,finalReviewOnly:true,objective:'完成有来源输入支持的聊天核查'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(reviewCalls,2);
  assert.equal(repairCalls,1);
  assert.equal(await readFile(path.join(root,'analysis.md'),'utf8'),'已依据来源聊天输入完成核查');
  assert.ok(done.reviewRepairs[0].changedFiles.includes('analysis.md'));
});

for(const {incremental,sharedConflict} of [{incremental:false},{incremental:true},{incremental:false,sharedConflict:true}])test(`real Git failed acceptance returns issues to original concurrent workers then rechecks (${sharedConflict?'shared-tree-conflict':incremental?'incremental':'candidate'})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-owner-handback-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-owner-workspaces-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Review Test']);await git(['config','user.email','review@test.local']);
  const treeMarkdown='# LLM Task Graph\n## ROOT - 修复归属\n- Problem: 保留成果并回交修复\n- CurrentResult: 待修复\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
  await writeFile(path.join(root,'task-tree.md'),treeMarkdown);
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let reviewCalls=0,active=0,peak=0,resolutions=0;
  const executionCalls=[],repairCalls=[];
  let release;
  const bothReady=new Promise(resolve=>{release=resolve;});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      if(options.executionMode==='merge-conflict'){
        resolutions++;assert.match(options.prompt,/task-tree\.md/);
        await writeFile(path.join(options.cwd,'task-tree.md'),treeMarkdown.replace('待修复','api、ui修复均保留'));
        await exec('git',['add','task-tree.md'],{cwd:options.cwd});
        return {status:'completed',output:JSON.stringify({event:'completed',evidence:'保留两分支树状态'})};
      }
      const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
      assert.ok(id,`only original execution enters ordinary worker turns; executionMode=${options.executionMode||'ordinary'}; systemRole=${String(options.systemPrompt||'').split(/[。\n]/)[0]||'(none)'}`);executionCalls.push(id);
      await writeFile(path.join(options.cwd,`${id}.txt`),'bad');
      await options.onAccepted?.({threadId:`original-${id}`,turnId:`initial-${id}`});
      return {status:'completed',threadId:`original-${id}`,output:JSON.stringify({event:'completed',evidence:`${id}.txt`,peerRequests:[]})};
    },
    repairTurn:async options=>{
      repairCalls.push(options);active++;peak=Math.max(peak,active);
      if(active===2)release();await bothReady;
      const id=options.threadId.replace('original-','');
      assert.match(options.prompt,/原分支任务/);
      assert.ok(!options.prompt.includes(`创建${id}.txt`),'repair receives the issue and task location, not the original full implementation task');
      assert.ok(options.systemPrompt.includes(`创建${id}.txt`),'original requirements remain visible as a reference baseline, including after history compaction');
      assert.ok(options.systemPrompt.includes(`${id}接口必须保持 f([s,n])，禁止改为两个参数`),'original interface and prohibition cannot be replaced by the narrower review issue');
      assert.ok(options.systemPrompt.includes('不得删除已有患者数据'),'branch-specific constraints survive independent repair sessions');
      assert.ok(options.tools.some(tool=>tool.function.name==='task_tree_split_work'),'repair execution can delegate independent issues');
      assert.equal(await readFile(path.join(options.cwd,`${id==='api'?'ui':'api'}.txt`),'utf8'),'bad','repair inherits complete prior candidate');
      await writeFile(path.join(options.cwd,`${id}.txt`),'fixed');active--;
      await options.completionGuard({structuredOutput:JSON.stringify({verificationCommands:[{id:'repair-check',command:'echo repair-verified'}]})});
      if(sharedConflict)await writeFile(path.join(options.cwd,'task-tree.md'),treeMarkdown.replace('待修复',`${id}已修复`));
      return {status:'completed',threadId:options.threadId,output:'修复完成，等待重验'};
    },
    reviewTurn:async options=>{
      reviewCalls++;assert.equal(options.completionReview,true);
      const contents=await Promise.all(['api','ui'].map(id=>readFile(path.join(options.cwd,`${id}.txt`),'utf8')));
      if(reviewCalls===1){assert.deepEqual(contents,['bad','bad']);return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'两处缺陷',evidence:['实际内容错误'],issues:['api','ui'].map(id=>({id,problem:`${id}内容错误`,files:[`${id}.txt`],acceptanceCriteria:'内容为fixed'}))})};}
      assert.match(options.prompt,/上次定位[^]*api内容错误[^]*ui内容错误[^]*repairDelta/);
      assert.deepEqual(contents,['fixed','fixed']);
      const receipt=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
      for(const job of receipt.jobs){
        assert.equal(job.verificationReceipt.length,1,'repair verification must reach the next independent reviewer');
        assert.equal(job.verificationReceipt[0].exitCode,0);
        assert.match(await readFile(job.verificationReceipt[0].stdoutPath,'utf8'),/repair-verified/);
      }
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'修复复验通过',evidence:['两个文件正确']})};
    }
  });
  const started=await coordinator.start(['api','ui'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`创建${taskId}.txt`,
    acceptanceCriteria:[`${taskId}接口必须保持 f([s,n])，禁止改为两个参数`],sharedContract:'不得删除已有患者数据',
    writeSet:[`${taskId}.txt`],dependsOn:[]})),{incremental,finalReviewOnly:true,objective:'保留两个文件并修复'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(reviewCalls,2);assert.equal(peak,2);
  if(sharedConflict){assert.equal(resolutions,1,'real shared-tree conflict returns to original execution resolver');assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/api、ui修复均保留/);}
  assert.deepEqual(executionCalls.sort(),['api','ui'],'original success is not reimplemented');
  assert.deepEqual(repairCalls.map(call=>call.threadId).sort(),['original-api','original-ui']);
  assert.ok(repairCalls.every(call=>call.cwd!==root));
  assert.equal(done.reviewRepairs.length,2);
  assert.ok(done.reviewRepairs.every(receipt=>receipt.status==='completed'&&receipt.workspacePath));
  for(const receipt of done.reviewRepairs)assert.equal(await readFile(path.join(receipt.workspacePath,`${receipt.sourceTaskId}.txt`),'utf8'),'fixed','retained repair receipt remains usable after host cleanup');
  assert.deepEqual(await Promise.all(['api','ui'].map(id=>readFile(path.join(root,`${id}.txt`),'utf8'))),['fixed','fixed']);
});

for(const blocked of [false,true])test(`an original repair worker can split independent issues into concurrent isolated children (${blocked?'blocked child':'completed'})`,{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-repair-subdivision-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-repair-children-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Repair Test']);await git(['config','user.email','repair@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 续接修复\n- Problem: 原执行者拆分剩余问题\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let reviews=0,active=0,peak=0,release;
  const ready=new Promise(resolve=>{release=resolve;});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      await Promise.all(['a','b'].map(id=>writeFile(path.join(options.cwd,`${id}.txt`),'bad')));
      await options.onAccepted?.({threadId:'original-owner',turnId:'first'});
      return {status:'completed',threadId:'original-owner',output:'已保存两个文件'};
    },
    repairTurn:async options=>{
      assert.ok([options.systemPrompt,options.prompt].join('\n').includes('保存两个文件'),'both resumed parent and fresh repair children retain the original requirements');
      if(options.threadId==='original-owner'){
        const splitArgs={reason:'两个独立文件问题',jobs:['a','b'].map(id=>({taskId:id,title:id,instruction:`只修复${id}.txt`,writeSet:[`${id}.txt`],acceptanceCriteria:[`${id}.txt已修复`],...(!blocked?{issueIds:[id]}:{})}))};
        options.onNotification?.({method:'tool/started',params:{toolCallId:'rules',toolName:'read_file',arguments:{path:'AGENTS.md'}}});
        options.onNotification?.({method:'tool/completed',params:{toolCallId:'rules',toolName:'read_file',result:{ok:true}}});
        await assert.rejects(options.toolHandler('task_tree_split_work',{jobs:[{taskId:'copy',instruction:'保存两个文件'},{taskId:'other',instruction:'补齐独立测试'}]}),{code:'SPLIT_DUPLICATE_SCOPE'});
        await assert.rejects(options.toolHandler('task_tree_split_work',{jobs:splitArgs.jobs.map((job,i)=>i?job:{...job,issueIds:['missing']})}),/issueIds/);
        const receipt=await options.toolHandler('task_tree_split_work',splitArgs);
        assert.equal(receipt.hostCompletion.status,'completed');return {status:'completed',output:'剩余修复已并行整合'};
      }
      const id=options.prompt.match(/本子分支只执行：只修复([ab])\.txt/)?.[1];assert.ok(id);
      assert.doesNotMatch(options.prompt,new RegExp(`${id==='a'?'b':'a'}文件缺陷`),'a repair child must not receive its sibling defect as executable work');
      assert.match(options.prompt,new RegExp(`${id}\\.txt已修复`),'child receives its own completion criteria');
      active++;peak=Math.max(peak,active);if(active===2)release();await ready;
      await writeFile(path.join(options.cwd,`${id}.txt`),blocked&&id==='b'?'等待真实输入':'fixed');active--;
      // Simulate the execution adapter's verified recovery receipt. An unverified
      // declaration deliberately returns to execution and cannot end this case.
      if(blocked&&id==='b')return {status:'completed',recoveryVerified:true,output:JSON.stringify({event:'blocked',evidence:'已保存材料；仍需真实输入，取得后续接'})};
      return {status:'completed',output:`${id}已修复`};
    },
    reviewTurn:async options=>{
      reviews++;
      if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'两处错误',issues:['a','b'].map(id=>({id,problem:`${id}文件缺陷`,files:[`${id}.txt`]}))})};
      assert.deepEqual(await Promise.all(['a','b'].map(id=>readFile(path.join(options.cwd,`${id}.txt`),'utf8'))),['fixed','fixed']);
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'两个修复通过'})};
    }
  });
  const started=await coordinator.start([{taskId:'owner',nodeId:'ROOT',instruction:'保存两个文件',writeSet:['a.txt','b.txt'],dependsOn:[]}],{finalReviewOnly:true});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,blocked?'blocked':'accepted',done.error);assert.equal(peak,2);assert.equal(reviews,blocked?1:2);
  assert.equal(done.reviewRepairs.length,3,'original repair and its two children retain separate receipts');
  if(blocked){
    assert.equal(done.review.verdict,'blocked');
    assert.equal(done.reviewRepairs.filter(receipt=>receipt.status==='blocked').length,2,'child blocker propagates through its repair parent');
    assert.equal(await readFile(path.join(done.workspacePath,'a.txt'),'utf8'),'fixed','successful sibling is retained in aggregate');
    assert.equal(await readFile(path.join(done.workspacePath,'b.txt'),'utf8'),'等待真实输入');
  }else assert.ok(done.reviewRepairs.every(receipt=>receipt.status==='completed'));
});

for(const mode of ['gateway','quota','format','cancel-repair'])test(`review handback preserves candidates without product retries on ${mode}`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-handback-failure-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-handback-failure-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Failure Test']);await git(['config','user.email','failure@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保留失败产物\n- Problem: 中断不得丢失成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  const controller=new AbortController();let reviews=0,repairs=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      await writeFile(path.join(options.cwd,'result.txt'),'original product');
      await options.onAccepted?.({threadId:'original-owner',turnId:'first'});
      return {status:'completed',output:'已保存成果'};
    },
    reviewTurn:async()=>{
      reviews++;
      if(mode==='gateway')throw Object.assign(new Error('gateway unavailable'),{code:'ECONNRESET'});
      if(mode==='quota')throw Object.assign(new Error('Not enough quota to pre-consume'),{code:'MODEL_PROVIDER_UNAVAILABLE',providerFailureKind:'quota',httpStatus:403});
      return {status:'completed',output:mode==='format'?'not a verdict':JSON.stringify({verdict:'failed',reason:'问题待修复',issues:[{id:'one',problem:'缺少最后一行',files:['result.txt']}]})};
    },
    repairTurn:async options=>{
      repairs++;await writeFile(path.join(options.cwd,'result.txt'),'partially repaired product');
      controller.abort();return {status:'completed',output:'停止前成果'};
    }
  });
  const started=await coordinator.start([{taskId:'owner',nodeId:'ROOT',instruction:'保存result.txt',writeSet:['result.txt'],dependsOn:[]}],{finalReviewOnly:true,signal:controller.signal});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,mode==='cancel-repair'?'stopped':'failed');assert.equal(reviews,1);
  if(mode==='quota'){
    assert.equal(done.review.status,'pending');
    assert.equal(done.review.failureCategory,'model-quota');
    assert.ok(done.jobs.every(job=>job.status==='completed'&&job.acceptanceStatus==='pending'));
  }
  assert.equal(repairs,mode==='cancel-repair'?1:0,'gateway/format errors are not handed to implementation');
  assert.ok(done.workspacePath,'exact reviewed candidate is retained');
  const candidate=done.retainedWorkspaces.find(receipt=>receipt.role==='review-candidate');
  assert.ok(candidate?.workspacePath,'candidate location is handed through alongside latest partial repair');
  assert.equal(await readFile(path.join(candidate.workspacePath,'result.txt'),'utf8'),'original product');
  if(mode==='cancel-repair'){
    assert.equal(done.reviewRepairs[0].status,'stopped');
    assert.equal(await readFile(path.join(done.reviewRepairs[0].workspacePath,'result.txt'),'utf8'),'partially repaired product');
  }
});

for(const incremental of [false,true])test(`partly failed repair resumes the aggregate candidate and only repairs unresolved issues (${incremental?'incremental':'candidate'})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-partial-sibling-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-partial-sibling-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Partial Test']);await git(['config','user.email','partial@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 部分成功续接\n- Problem: 不丢失成功兄弟修复\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  const repairs={api:0,ui:0};let executions=0,reviews=0,failedRepairPath;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{executions++;const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];await writeFile(path.join(options.cwd,`${id}.txt`),'bad');await options.onAccepted?.({threadId:`owner-${id}`,turnId:id});return {status:'completed',threadId:`owner-${id}`,output:'成果保存'};},
    reviewTurn:async options=>{
      reviews++;
      const contents=await Promise.all(['api','ui'].map(id=>readFile(path.join(options.cwd,`${id}.txt`),'utf8')));
      if(reviews===2)assert.equal(contents[0],'fixed','the second review must inherit successful sibling repair, not original integration');
      const issues=['api','ui'].filter((id,index)=>contents[index]!=='fixed').map(id=>({id,problem:`修复${id}`,files:[`${id}.txt`]}));
      return {status:'completed',output:JSON.stringify({verdict:issues.length?'failed':'pass',reason:issues.length?'内容待修复':'通过',issues})};
    },
    repairTurn:async options=>{
      const id=options.threadId.replace('owner-','');repairs[id]++;
      if(id==='ui'&&repairs.ui===1){failedRepairPath=options.cwd;await writeFile(path.join(options.cwd,'ui.txt'),'partial improvement');throw new Error('模拟修复网关中断');}
      if(id==='ui'&&repairs.ui===2){
        assert.ok(options.prompt.includes(failedRepairPath),'resume prompt gives exact previous partial checkpoint');
        assert.match(options.prompt,/issueIds/);assert.match(options.prompt,/已包含.*不重做/);
        assert.equal(await readFile(path.join(options.cwd,'api.txt'),'utf8'),'fixed');
      }
      await writeFile(path.join(options.cwd,`${id}.txt`),'fixed');return {status:'completed',output:'定点修复'};
    }
  });
  const started=await coordinator.start(['api','ui'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`创建${taskId}.txt`,writeSet:[`${taskId}.txt`],dependsOn:[]})),{incremental,finalReviewOnly:true});
  const first=await coordinator.wait(started.id);assert.equal(first.status,'failed');
  const candidate=first.retainedWorkspaces.find(item=>item.role==='review-candidate');
  assert.equal(first.workspacePath,candidate.workspacePath,'aggregate candidate, not failed single branch, is continuation main input');
  assert.equal(await readFile(path.join(candidate.workspacePath,'api.txt'),'utf8'),'fixed');
  const partial=first.retainedWorkspaces.find(item=>item.workspacePath===failedRepairPath);
  assert.deepEqual(partial.issueIds,['ui']);assert.equal(partial.status,'failed');
  assert.ok(first.retainedWorkspaces.some(item=>item.role==='repair-worker'&&item.status==='completed'&&item.issueIds.includes('api')));
  await coordinator.resume(started.id);const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.deepEqual(repairs,{api:1,ui:2});assert.equal(executions,2);
});

test('read-only answer repair reaches fresh acceptance and final delivery without file changes',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-answer-repair-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-answer-repair-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Answer Test']);await git(['config','user.email','answer@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 答案修复\n- Problem: 算术答案正确\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  let reviews=0,repairs=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{await options.onAccepted?.({threadId:'answer-owner',turnId:'first'});return {status:'completed',threadId:'answer-owner',output:'2+2=5'};},
    repairTurn:async options=>{repairs++;assert.equal(options.threadId,'answer-owner');return {status:'completed',threadId:'answer-owner',output:'2+2=4'};},
    reviewTurn:async options=>{
      reviews++;
      if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'算术错误',issues:[{id:'arithmetic',problem:'2+2应为4'}]})};
      assert.ok(options.prompt.includes('2+2=4'),'new checker receives repaired answer, not original wrong output');
      assert.match(options.prompt,/上次定位[^]*arithmetic[^]*repairDelta/);
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'答案正确'})};
    }
  });
  const started=await coordinator.start([{taskId:'answer',nodeId:'ROOT',instruction:'回答2+2，不创建文件',writeSet:[],dependsOn:[]}],{finalReviewOnly:true,objective:'回答2+2'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(reviews,2);assert.equal(repairs,1);
  assert.equal(done.jobs[0].output,'2+2=4');assert.equal(done.result.delivery.output,'2+2=4');
});

for(const blankNarration of [false,true])test(`unavailable reviewer commands recover once through actual executor receipts without rewriting the report (blank narration: ${blankNarration})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-host-capability-')),tempRoot=await mkdtemp(path.join(os.tmpdir(),'review-host-state-'));
 t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
 const git=args=>exec('git',args,{cwd:root});await git(['init']);await git(['config','user.name','Receipt Test']);await git(['config','user.email','receipt@test.local']);
 const report=Array.from({length:247},(_,i)=>`条目${i+1}：真实来源`).join('\n');
 await writeFile(path.join(root,'report.md'),report);
 await writeFile(path.join(root,'verify-report.cjs'),"const fs=require('node:fs');const rows=fs.readFileSync('report.md','utf8').split('\\n');require('node:assert/strict').equal(rows.length,247);for(const row of rows)require('node:assert/strict').ok(row.endsWith('：真实来源'));console.log('items=247 empty=0');");
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 核查报告\n- Problem: 核查已有证据\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await git(['add','.']);await git(['commit','-m','fixture']);let reviews=0,repairs=0,evidenceCandidate;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
  startTurn:async options=>{
   await options.onAccepted?.({threadId:'report-owner',turnId:'first'});
   assert.equal(await options.completionGuard({structuredOutput:JSON.stringify({verificationCommands:[{id:'original',command:"node -e 'console.log(\"original-evidence\")'"}]})}),undefined);
   return {status:'completed',threadId:'report-owner',output:'报告已保留'};},
  repairTurn:async options=>{repairs++;assert.equal(options.threadId,'report-owner');
   assert.equal(options.cwd,evidenceCandidate,'verification recovery reuses the exact retained candidate without a new worktree');
   assert.match(options.systemPrompt,/只核查已有报告，不修改报告/);
   assert.equal(await options.completionGuard({structuredOutput:JSON.stringify({verificationCommands:[{id:'full-report',command:'node verify-report.cjs'}]})}),undefined);
   return {status:'completed',threadId:'report-owner',output:blankNarration?'':'现有报告完整，实际宿主回执已取得，无需修改报告'};},
  reviewTurn:async options=>{reviews++;
   evidenceCandidate=options.cwd;
   if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'blocked',blockedBy:'review-capability',reason:'报告未发现缺陷，但当前宿主未提供隔离命令验证，缺可读取的全文复算回执'})};
   const receipt=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8')).jobs[0].verificationReceipt;
   assert.equal(receipt.length,2,'evidence-only recovery retains the original independent command receipt');
   const recovered=receipt.find(item=>item.id==='full-report');
   assert.equal(recovered.exitCode,0);assert.equal(recovered.workspaceKind,'execution');
   assert.equal((await readFile(recovered.stdoutPath,'utf8')).trim(),'items=247 empty=0');
   assert.match(await readFile(receipt.find(item=>item.id==='original').stdoutPath,'utf8'),/original-evidence/);
   assert.equal(await readFile(path.join(options.cwd,'report.md'),'utf8'),report);
   return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际产物及宿主全文复算回执已核实',evidence:['247项非空']})};}
 });
 const started=await coordinator.start([{taskId:'report',nodeId:'ROOT',instruction:'只核查已有报告，不修改报告',writeSet:[],dependsOn:[]}],{finalReviewOnly:true,objective:'核查已有247项报告证据'});
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(repairs,1);assert.equal(reviews,2);
 assert.deepEqual(done.reviewRepairs[0].changedFiles,[]);assert.equal(await readFile(path.join(root,'report.md'),'utf8'),report);
});

test('worker ends with an actionable batching default rather than burying it in split guidance',()=>{
  const prompt=buildWorkerPrompt({taskId:'ready-checks',nodeId:'ROOT',instruction:'核对测试',writeSet:[],singleFinalReview:true});
  assert.match(prompt.split('\n').at(-1),/工具调度.*默认.*独立.*同一轮/);
  assert.match(prompt.split('\n').at(-1),/脚本内部.*并发/);
  assert.match(prompt.split('\n').at(-1),/依赖.*顺序/);
});

test('planner delivery contracts survive normalization and reach the worker without duplicating history', () => {
  const contract = { deliverables: [{ path: 'subtrees/body.md', mode: 'update', nodeIds: ['BODY'] }], acceptanceCriteria: ['节点内说明真实输入输出，不外引文档'] };
  const [job] = validateParallelJobs([{ taskId: 'body', nodeId: 'ROOT', instruction: '改写身体节点', ...contract }]);
  assert.deepEqual(job.deliverables, contract.deliverables);
  assert.deepEqual(job.acceptanceCriteria, contract.acceptanceCriteria);
  const prompt = buildWorkerPrompt(job);
  assert.match(prompt, /subtrees\/body.md/);
  assert.match(prompt, /节点内说明真实输入输出/);
});

test('worker report suggests brevity without truncating any output', () => {
  const prompt = buildWorkerPrompt({ taskId: 'short', nodeId: 'ROOT', instruction: '完成指定功能', writeSet: [], singleFinalReview: true });
  assert.ok(prompt.includes('Task: 完成指定功能'));
  assert.match(prompt, /实际命令、结果与仍未验证的衔接/);
  assert.doesNotMatch(prompt, /\d+字|字符上限|最多\d+项验证/);
  const longReport = '很长的报告'.repeat(100);
  assert.equal(compactWorkerOutput(longReport), longReport);
  const longEvidence = '证据'.repeat(500);
  const stored = JSON.parse(compactWorkerOutput('', { event: 'completed', evidence: longEvidence }));
  assert.equal(stored.evidence, longEvidence);
});

test('a provider stopped worker is visible and resumes the same session until it completes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-worker-stop-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 恢复\n- Problem: 完成任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const calls = [];
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'base' }; },
    async head() { return 'base'; },
    async createWorker(_runId, taskId) { return mockWorker(root,path.join(root,'worker',taskId)); },
    async inspectChanges() { return { changedFiles: ['result.txt'], violations: [] }; },
    async commit() { return 'worker-commit'; },
    async integrate() {},
    async removeWorker() {},
    async summarize() { return { changedFiles: ['result.txt'], stat: '1 file', patchPreview: 'result', patchTruncated: false }; },
    async accept() { return { appliedFiles: ['result.txt'] }; },
    async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn: async options => {
    assert.ok(!options.tools.some(tool=>tool.function.name==='task_tree_repair_delivery_contract'),'normal workers do not carry legacy-repair tool overhead');
    calls.push({ prompt: options.prompt, threadId: options.threadId || '' });
    await options.onAccepted?.({ threadId: 'deepseek-worker-session', turnId: `turn-${calls.length}` });
    if (calls.length === 1) return { status: 'stopped', threadId: 'deepseek-worker-session', output: '已完成读取，尚未写入' };
    return { status: 'completed', threadId: 'deepseek-worker-session', output: '{"event":"completed","evidence":"result.txt 已写入","peerRequests":[]}' };
  }});
  const run = await coordinator.start([{ taskId: 'recoverable', nodeId: 'ROOT', instruction: '完成 result.txt', writeSet: ['result.txt'], dependsOn: [] }]);
  const finished = await coordinator.wait(run.id);
  await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].threadId, 'deepseek-worker-session');
  assert.ok(finished.events.some(event => event.type === 'worker_stopped'));
  assert.ok(finished.events.some(event => event.type === 'worker_retrying'));
  assert.equal(finished.jobs[0].status, 'completed');
});

for(const kind of ['quota','authentication'])test(`explicit ${kind} recovery resumes the worker request checkpoint without automatic account retries`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'provider-explicit-checkpoint-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复\n- Problem: 完成任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let attempts=0;
 const workspace={seedWorkerBaseline:seedMockWorkerBaseline,
  async prepare(){return {integrationPath:'integration',snapshotCommit:'base'};},async head(){return 'base';},
  async createWorker(_run,id){return mockWorker(root,path.join(root,id));},
  async resumePersistentWorker(){return path.join(root,'A');},async resumeWorker(cwd){return cwd;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'saved';},async integrate(){},async removeWorker(){},
  async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
 };
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  attempts++;
  if(attempts===1){await options.onAccepted?.({threadId:'retained-account-thread',turnId:'first'});
   return {status:'failed',threadId:'retained-account-thread',error:{code:'MODEL_PROVIDER_BLOCKED',message:'account unavailable',providerFailureKind:kind,httpStatus:kind==='quota'?403:401}};}
  assert.equal(options.threadId,'retained-account-thread');assert.equal(options.resumeExecutionRequest,true);
  return {status:'completed',output:JSON.stringify({event:'completed',evidence:'saved result',peerRequests:[]})};
 }});
 const started=await coordinator.start([{taskId:'A',nodeId:'ROOT',instruction:'produce',writeSet:[],dependsOn:[]}]);
 const failed=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(failed.status,'failed');assert.equal(attempts,1);
 await coordinator.resume(started.id);const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(attempts,2);
});
test('temporary provider unavailability keeps consumers queued and resumes the retained worker after cooldown',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'provider-scheduler-recovery-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复\n- Problem: 完成任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const attempts=new Map(),resumed=[];let retryAt;
 const workspace={seedWorkerBaseline:seedMockWorkerBaseline,
  async prepare(){return {integrationPath:'integration',snapshotCommit:'base'};},async head(){return 'base';},
  async createWorker(_run,id){return mockWorker(root,path.join(root,id));},
  async resumePersistentWorker(key){resumed.push(key);return path.join(root,'A');},async resumeWorker(cwd){return cwd;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'saved';},async integrate(){},async removeWorker(){},
  async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
 };
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1],attempt=(attempts.get(id)||0)+1;attempts.set(id,attempt);
  if(id==='A'&&attempt===1){
   await writeFile(path.join(options.cwd,'saved.txt'),'completed tool receipt');
   await options.onAccepted?.({threadId:'retained-provider-thread',turnId:'first'});retryAt=Date.now()+80;
   return {status:'failed',threadId:'retained-provider-thread',error:{code:'MODEL_PROVIDER_BLOCKED',message:'temporary provider unavailable',providerFailureKind:'availability',httpStatus:503,retryAt}};
  }
  if(id==='A'){
   assert.ok(Date.now()>=retryAt);assert.equal(options.threadId,'retained-provider-thread');
   assert.equal(await readFile(path.join(options.cwd,'saved.txt'),'utf8'),'completed tool receipt');
   const current=()=>coordinator.get(started.id);
   const startedAt=new Date().toISOString();
   options.onNotification({method:'model/round-completed',params:{round:1,startedAt:'2000-01-01T00:00:00Z',finishReason:'stop',requestMs:1,streamMs:1}});
   assert.equal((await current()).jobs.find(job=>job.taskId==='A').failure?.providerFailureKind,'availability','a pre-fault response must not erase the current outage');
   options.onNotification({method:'model/round-completed',params:{round:2,startedAt,errorCode:'MODEL_PROVIDER_BLOCKED',requestMs:1,streamMs:1}});
   assert.equal((await current()).jobs.find(job=>job.taskId==='A').failure?.providerFailureKind,'availability','failed model rounds are not recovery evidence');
   options.onNotification({method:'model/round-completed',params:{round:3,startedAt,finishReason:'tool_calls',requestMs:1,streamMs:1}});
   assert.equal((await current()).jobs.find(job=>job.taskId==='A').failure,undefined,'recovery clears the banner before the business task finishes');
   assert.ok((await current()).events.some(event=>event.type==='provider_execution_recovered'));
  }else assert.equal(attempts.get('A'),2,'consumer waits for resumed producer completion');
  return {status:'completed',output:JSON.stringify({event:'completed',evidence:'saved result',peerRequests:[]})};
 }});
 const started=await coordinator.start([{taskId:'A',nodeId:'ROOT',instruction:'produce',writeSet:[],dependsOn:[]},
  {taskId:'B',nodeId:'ROOT',instruction:'consume',writeSet:[],dependsOn:['A']}]);
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(attempts.get('A'),2);assert.equal(attempts.get('B'),1);
 assert.equal(resumed.length,1);assert.ok(!done.events.some(e=>e.type==='blocked'&&e.taskId==='B'));
 assert.ok(done.events.some(e=>e.type==='provider_recovery_scheduled'));
});
test('a quota block requeues the branch and resumes it once the account answers again',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'provider-quota-scheduler-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复\n- Problem: 完成任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const attempts=new Map();let retryAt;
 const workspace={seedWorkerBaseline:seedMockWorkerBaseline,
  async prepare(){return {integrationPath:'integration',snapshotCommit:'base'};},async head(){return 'base';},
  async createWorker(_run,id){return mockWorker(root,path.join(root,id));},
  async resumePersistentWorker(key){return path.join(root,'A');},async resumeWorker(cwd){return cwd;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'saved';},async integrate(){},async removeWorker(){},
  async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
 };
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1],attempt=(attempts.get(id)||0)+1;attempts.set(id,attempt);
  if(attempt===1){
   retryAt=Date.now()+80;
   return {status:'failed',threadId:'quota-thread',error:{code:'MODEL_PROVIDER_BLOCKED',message:'账户额度不足；暂停新增请求',providerFailureKind:'quota',httpStatus:403,retryAt}};
  }
  assert.ok(Date.now()>=retryAt,'the branch waits for the recorded cooldown');
  options.onNotification({method:'model/round-completed',params:{round:1,startedAt:new Date().toISOString(),finishReason:'stop',requestMs:1,streamMs:1}});
  const job=(await coordinator.get(started.id)).jobs.find(item=>item.taskId===id);
  assert.equal(job.failure,undefined,'a working round clears the stale quota record');
  return {status:'completed',output:JSON.stringify({event:'completed',evidence:'saved result',peerRequests:[]})};
 }});
 const started=await coordinator.start([{taskId:'A',nodeId:'ROOT',instruction:'produce',writeSet:[],dependsOn:[]}]);
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);
 assert.equal(attempts.get('A'),2,'the branch resumes itself without an explicit resume');
 assert.ok(done.events.some(e=>e.type==='provider_recovery_scheduled'&&e.kind==='quota'),
   'the scheduler records an automatic quota recovery, not a dead branch');
 assert.ok(done.events.some(e=>e.type==='provider_execution_recovered'));
});

for(const afterRestart of [false,true])test(`explicit resume retries failed and dependency-blocked jobs without rerunning completed jobs${afterRestart?' after a restart with interrupted siblings':''}`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-explicit-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 恢复失败任务\n- Problem: 只重试未完成分支\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const attempts = new Map();
  const resumedContexts = [];
  const prompts = [];
  const persistentContexts = new Set();
  const activeResumed=[];
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'base' }; },
    async head() { return 'base'; },
    async createWorker(_runId, taskId, _commit, { contextKey } = {}) { persistentContexts.add(contextKey); return mockWorker(root,path.join(root,'worker',contextKey || taskId)); },
    async resumePersistentWorker(contextKey) {
      if (!persistentContexts.has(contextKey)) return '';
      resumedContexts.push(contextKey);
      return path.join(root,'worker',contextKey);
    },
    async resumeWorker(workerPath) { return workerPath; },
    async inspectChanges() { return { changedFiles: [], violations: [] }; },
    async commit() { return 'worker-commit'; },
    async integrate() {}, async removeWorker() {},
    async summarize() { return { changedFiles: [], stat: '', patchPreview: '' }; },
    async accept() { return { appliedFiles: [] }; }, async cleanup() {}
  };
  const startTurn=async options => {
    const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
    prompts.push({ taskId, prompt: options.prompt });
    const attempt = (attempts.get(taskId) || 0) + 1;
    attempts.set(taskId, attempt);
    if (['A','D'].includes(taskId) && attempt === 1) return { status: 'failed', error: new Error('临时网关超时'), output: '此前输出' };
    await options.onAccepted?.({ threadId: `thread-${taskId}`, turnId: `${taskId}-${attempt}` });
    if(taskId==='B')activeResumed.push((await coordinator.snapshot(started.id)).jobs.find(job=>job.taskId==='B'));
    return { status: 'completed', threadId: `thread-${taskId}`, output: JSON.stringify({ event: 'completed', evidence: `${taskId} 完成`, peerRequests: [] }) };
  };
  let coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn });
  const started = await coordinator.start([
    { taskId: 'A', nodeId: 'ROOT', instruction: '完成 A', writeSet: [], dependsOn: [] },
    { taskId: 'B', nodeId: 'ROOT', instruction: '完成 B', writeSet: [], dependsOn: ['A'] },
    { taskId: 'C', nodeId: 'ROOT', instruction: '完成 C', writeSet: [], dependsOn: [] },
    ...(afterRestart?[{taskId:'D',nodeId:'ROOT',instruction:'完成 D',writeSet:[],dependsOn:[]}]:[])
  ]);
  const first = await coordinator.wait(started.id);
  assert.equal(first.status, 'failed');
  assert.deepEqual(Object.fromEntries(first.jobs.map(job => [job.taskId, job.status])), { A: 'failed', B: 'blocked', C: 'completed',...(afterRestart?{D:'failed'}:{}) });
  if(afterRestart){
    await coordinator.drain();
    const file=path.join(root,'.task-tree-runs',`${started.id}.json`);
    const saved=JSON.parse(await readFile(file,'utf8'));
    saved.status='running';saved.jobs.find(j=>j.taskId==='D').status='running';
    await writeFile(file,JSON.stringify(saved));
    coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn});
  }

  await coordinator.resume(started.id);
  const finished = await coordinator.wait(started.id);
  await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error);
  assert.deepEqual(Object.fromEntries(finished.jobs.map(job => [job.taskId, job.status])), { A: 'completed', B: 'completed', C: 'completed',...(afterRestart?{D:'completed'}:{}) });
  assert.equal(activeResumed.length,1);
  assert.equal(activeResumed[0].status,'running');
  assert.equal(activeResumed[0].failure,undefined,'a resumed consumer may not report its obsolete dependency failure while executing');
  assert.deepEqual(Object.fromEntries(attempts), { A: 2, B: 1, C: 1,...(afterRestart?{D:2}:{}) });
  assert.ok(prompts.find(item => item.taskId === 'A' && item.prompt.includes('此前失败原因'))?.prompt.includes('临时网关超时'));
  assert.equal(resumedContexts.length, afterRestart?2:1, 'failed and interrupted workers resume their persistent Git workspaces');
});

test('retrying a failed merge reuses the completed worker output without another model turn', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-merge-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 合并恢复\n- Problem: 保留成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let turns = 0, integrations = 0;
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'base' }; },
    async head() { return 'base'; }, async createWorker() { return mockWorker(root,path.join(root,'saved-worker')); },
    async resumePersistentWorker() { return path.join(root,'saved-worker'); }, async resumeWorker() {},
    async inspectChanges() { return { changedFiles: ['result.md'], violations: [] }; },
    async commit() { return 'worker-commit'; },
    async integrate() { if (++integrations === 1) throw new Error('独立合并失败：临时断线'); },
    async removeWorker() {}, async summarize() { return { changedFiles: ['result.md'], stat: '', patchPreview: '' }; },
    async accept() { return { appliedFiles: ['result.md'] }; }, async cleanup() {}
  };
  const startTurn = async () => {
    turns++;
    return { status: 'completed', threadId: 'saved-thread', timing: { rounds: [{ finishReason: 'stop' }] }, output: JSON.stringify({ event: 'completed', evidence: '实际文件已保存', peerRequests: [] }) };
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn });
  const run = await coordinator.start([{ taskId: 'A', nodeId: 'ROOT', instruction: '交付结果', writeSet: [], dependsOn: [] }]);
  assert.equal((await coordinator.wait(run.id)).status, 'failed');
  await coordinator.drain();
  const file = path.join(root, '.task-tree-runs', `${run.id}.json`);
  const old = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(old.jobs[0].workerCompleted, true);
  delete old.jobs[0].workerCompleted;
  await writeFile(file, JSON.stringify(old));
  const restarted = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn });
  await restarted.resume(run.id);
  const done = await restarted.wait(run.id);
  await restarted.drain();
  assert.equal(done.status, 'accepted', done.error);
  assert.equal(turns, 1, 'completed worker must not be replayed merely because delivery failed');
  assert.equal(integrations, 2);
});

test('a genuinely indivisible node can plan one ready task', () => {
  const plan = normalizeParallelPlan(JSON.stringify({ summary: '单项交付', jobs: [{
    taskId: 'one', nodeId: 'N1', title: '交付', instruction: '完成唯一结果', writeSet: [], dependsOn: []
  }] }), '# LLM Task Graph\n## ROOT - 项目\n## N1 - 阶段\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n');
  assert.equal(plan.jobs.length, 1);
});

test('shared interface and work estimates survive planning normalization and reach all concurrent workers', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'planner-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 项目\n## N1 - 附件\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n');
  const sharedContract = '成功返回{id,url,mime}，失败返回{error}；storage负责接口，input负责消费。';
  const jobs = ['storage', 'input'].map(taskId => ({ taskId, nodeId: 'N1', instruction: `完成${taskId}并验证`, writeSet: [], dependsOn: [], workEstimate: `中：${taskId}有独立边界` }));
  const normalized = normalizeParallelPlan(JSON.stringify({ jobs, sharedContract }), '');
  assert.equal(normalized.sharedContract, sharedContract);
  assert.equal(normalized.jobs[0].workEstimate, jobs[0].workEstimate);
  assert.ok(buildBranchPlannerPrompt('', 'N1', '追加附件任务', jobs.map(job => ({ ...job, sharedContract }))).includes(sharedContract));
  const prompts = [], workerOptions = [];
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'snapshot' }; },
    async head() { return 'head'; }, async createWorker(_, id) {
      const cwd=path.join(root,'isolated',id);await mkdir(cwd,{recursive:true});
      await writeFile(path.join(cwd,'task-tree.md'),await readFile(path.join(root,'task-tree.md')));
      return cwd;
    },
    async inspectChanges() { return { changedFiles: [] }; }, async commit() { return null; },
    async integrate() {}, async removeWorker() {}, async summarize() { return { changedFiles: [], patchPreview: '' }; },
    async accept() { return { appliedFiles: [] }; }, async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn: async options => {
    if (options.prompt.includes('Automatic Parallel Planner')) return { output: JSON.stringify({ jobs, sharedContract }), threadId: 'planner' };
    prompts.push(options.prompt);
    workerOptions.push(options);
    assert.equal(options.environment.TASK_TREE_MAINTENANCE_OWNER,'host');
    assert.doesNotMatch(options.systemPrompt,/完成实际交付后保存自己相关节点/);
    assert.ok(options.prompt.includes(sharedContract));
    assert.match(options.prompt, /可以运行任务相关测试/);
    assert.match(options.prompt, /树回写 one-shot/);
    assert.doesNotMatch(options.prompt, /Do not run tests/);
    return { output: '{"event":"completed","evidence":"验证通过"}' };
  } });
  const planned = await coordinator.plan({ objective: '完成附件' });
  await coordinator.wait(planned.id); await coordinator.drain();
  assert.equal(prompts.length, 2);
  const direct = await coordinator.start(jobs, { sharedContract, objective: '完成附件' });
  await coordinator.wait(direct.id); await coordinator.drain();
  assert.equal(prompts.length, 4, 'both planning entry points propagate the same contract');
  for (const options of workerOptions) {
    assert.doesNotMatch(options.developerInstructions, /Do not run tests/);
    assert.match(options.developerInstructions, /运行相关测试/);
  }
  const gate = {};
  gate.promise = new Promise(resolve => { gate.release = resolve; });
  const appendCoordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn: async options => {
    assert.ok(options.prompt.includes(sharedContract));
    await gate.promise;
    return { status: 'completed', output: '完成' };
  } });
  const running = await appendCoordinator.start(jobs, { sharedContract, objective: '完成附件' });
  assert.equal(running.sharedContract, sharedContract);
  const appended = await appendCoordinator.append(running.id, { jobs: [{ taskId: 'extra', nodeId: 'N1', instruction: '追加工作' }] });
  assert.equal(appended.jobs.at(-1).sharedContract, sharedContract);
  gate.release();
  await appendCoordinator.wait(running.id); await appendCoordinator.drain();
});

test('80 parallel workers receive task context without replaying the full parent dialogue', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-worker-context-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 项目\n## N1 - 阶段\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n');
  const workerCalls = [];
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'snapshot' }; },
    async head() { return 'head'; }, async createWorker(_, id) {
      const cwd=path.join(root,'isolated',id);await mkdir(cwd,{recursive:true});
      await writeFile(path.join(cwd,'task-tree.md'),await readFile(path.join(root,'task-tree.md')));
      return cwd;
    },
    async inspectChanges() { return { changedFiles: [] }; }, async commit() { return null; },
    async integrate() {}, async removeWorker() {}, async summarize() { return { changedFiles: [], stat: '', patchPreview: '' }; },
    async accept() { return { appliedFiles: [] }; }, async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, workspace, startTurn: async options => {
    workerCalls.push(options);
    return { status: 'completed', output: '完成当前分支' };
  } });
  const oldRunHistory = Array.from({ length: 80 }, (_, i) => ({ role: 'assistant', content: `第${i + 1}个agent完整报告：` + '历史细节'.repeat(100) }));
  const parentDialogue = [{ role: 'user', content: '当前用户目标：完成一个明确的独立子任务' }, ...oldRunHistory];
  const jobs = Array.from({ length: 80 }, (_, index) => ({ taskId: `branch-${index + 1}`, nodeId: 'N1', instruction: `只完成分支${index + 1}` }));
  const run = await coordinator.start(jobs, {
    nodeId: 'N1', objective: '完成一个明确的独立子任务', contextMessages: parentDialogue, historyMessages: parentDialogue
  });
  const completed=await coordinator.wait(run.id);
  await coordinator.drain();
  assert.equal(completed.status,'accepted',completed.error);
  assert.equal(workerCalls.length, 80);
  for (const [index, options] of workerCalls.entries()) {
    assert.equal(options.messages, undefined, 'worker starts from its task prompt, not a copy of parent chat');
    assert.equal(options.dialogueContext, undefined, 'parent archive is not duplicated into every worker archive');
    const {historySourceMessages,...modelInput}=options;
    assert.doesNotMatch(JSON.stringify(modelInput), /第80个agent完整报告/);
    assert.match(JSON.stringify(historySourceMessages), /第80个agent完整报告/,'parent sources are available only through lazy retrieval');
    assert.match(options.prompt, new RegExp(`只完成分支${index + 1}`));
  }
});

test('planner receives branch materials; concurrent workers receive shared-stage and own-node materials from the source project', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-node-materials-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 项目\n## N1 - 阶段\n## A - 子任务\n## B - 子任务\n## OTHER - 无关\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n## E1 - 分支\n- Endpoints: N1, A\n## E2 - 分支\n- Endpoints: N1, B\n');
  for (const [nodeId, content, enabled] of [['N1', 'SHARED_STAGE_MATERIAL', true], ['A', 'A_ONLY_MATERIAL', true], ['B', 'B_ONLY_MATERIAL', true], ['A', 'DISABLED_MATERIAL', false], ['OTHER', 'UNRELATED_MATERIAL', true]]) {
    const scope = { projectRoot: root, treeId: 'method', nodeId };
    const ref = await saveAttachment({ ...scope, name: '资料.txt', bytes: Buffer.from(content) });
    await updateNodeMaterial(scope, { action: 'add', id: ref.id, enabled });
  }
  let active = 0, maximum = 0;
  const jobs = ['A', 'B'].map(nodeId => ({ taskId: nodeId, nodeId, title: nodeId, instruction: '完成独立子任务', writeSet: [], dependsOn: [] }));
  const startTurn = async options => {
    const materialPaths=options.contextMessages.map(m=>typeof m.content==='string'?m.content.match(/完整文字：(.+?)（\d+ 字节）/)?.[1]:null).filter(Boolean);
    assert.ok(materialPaths.length,'materials are available by reference instead of copied into every prompt');
    for(const file of materialPaths)assert.ok(file.startsWith(path.join(root,'.task-tree-attachments')+path.sep));
    const context=(await Promise.all(materialPaths.map(file=>readFile(file,'utf8')))).join('\n');
    assert.match(context, /SHARED_STAGE_MATERIAL/);
    assert.doesNotMatch(context, /DISABLED_MATERIAL|UNRELATED_MATERIAL/);
    if (options.prompt.includes('Automatic Parallel Planner')) {
      assert.match(context, /A_ONLY_MATERIAL/); assert.match(context, /B_ONLY_MATERIAL/);
      return { threadId: 'planner', output: JSON.stringify({ jobs }) };
    }
    const id = options.prompt.match(/^Task id: (.+)$/m)[1];
    assert.match(context, new RegExp(`${id}_ONLY_MATERIAL`));
    assert.doesNotMatch(context, new RegExp(`${id === 'A' ? 'B' : 'A'}_ONLY_MATERIAL`));
    assert.ok(!options.cwd.startsWith(root), 'worker has no copied private attachment directory');
    active++; maximum = Math.max(maximum, active);
    await options.onAccepted?.({ threadId: `thread-${id}`, turnId: id });
    await new Promise(resolve => setTimeout(resolve, 20)); active--;
    return { threadId: `thread-${id}`, output: '完成' };
  };
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare() { return { integrationPath: 'integration', snapshotCommit: 'snapshot' }; },
    async head() { return 'head'; }, async createWorker(_, id) { const cwd=await mkdtemp(path.join(os.tmpdir(),`isolated-${id}-`));t.after(()=>rm(cwd,{recursive:true,force:true}));return mockWorker(root,cwd); },
    async inspectChanges() { return { changedFiles: [], violations: [] }; }, async commit() { return null; },
    async integrate() { return { conflicts: [] }; }, async removeWorker() {},
    async summarize() { return { changedFiles: [], stat: '', patchPreview: '', patchTruncated: false }; },
    async accept() { return { appliedFiles: [] }; }, async cleanup() {}
  };
  const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn, workspace });
  const planned = await coordinator.plan({ objective: '并行完成两项' });
  const finished = await coordinator.wait(planned.id); await coordinator.drain();
  assert.equal(finished.status, 'accepted', finished.error); assert.equal(maximum, 2);
});

const shared = {
  taskId: "A",
  nodeId: "N1",
  instruction: "修改共享文件",
  writeSet: ["task-tree.md"],
  dependsOn: []
};

test("planner validation allows the requested parallel freedom but keeps a runnable DAG", () => {
  assert.equal(validateParallelJobs([shared]).length, 1);
  assert.doesNotThrow(() => validateParallelJobs([
    shared,
    { ...shared, taskId: "B", instruction:'修改共享文件中的消费者节点',writeSet: ["task-tree.md"] },
    { ...shared, taskId: "C", writeSet: ["../outside/result.txt"] },
    { ...shared, taskId: "D", writeSet: ["/tmp/direct-result.txt"] },
    { ...shared, taskId: "E", writeSet: [] }
  ]));
  assert.throws(() => validateParallelJobs([shared, { ...shared }]), /任务不能重复/);
  assert.throws(() => validateParallelJobs([{ ...shared, dependsOn: ["missing"] }]), /未知依赖/);
  assert.throws(() => validateParallelJobs([
    { ...shared, taskId: "A", dependsOn: ["B"] },
    { ...shared, taskId: "B", dependsOn: ["A"] }
  ]), /循环依赖/);
});

test("planner and workers receive tree maps and can choose full reads without raw histories", () => {
  const marker = "END-OF-COMPLETE-CONTEXT";
  const tree = [
    "# LLM Task Graph",
    "## ROOT - 根目标",
    "- Problem: 完成目标",
    "## N1 - 当前阶段",
    "- Problem: 拆分当前工作",
    "- CurrentResult: 当前阶段事实",
    "## N2 - 无关历史",
    `- Notes: ${marker}${"x".repeat(50000)}`,
    '- CurrentResult: 其它分支的最新事实',
    "# GraphState",
    "- Current: N1",
    "- Next: N1",
    "# Edges",
    "## E1 - 当前关系",
    "- Endpoints: ROOT, N1",
    "- Label: 当前关系"
  ].join("\n");
  const prompt = buildPlannerPrompt(tree);
  assert.ok(prompt.includes(ALLOCATION_GUIDANCE));
  assert.match(prompt, /20是执行中Agent资源上限/);
  assert.doesNotMatch(prompt, /不设 Worker 上限/);
  assert.match(prompt, /不执行测试/);
  assert.match(prompt, /不为填字段猜测命令/);
  assert.match(prompt, /当前阶段事实/);
  assert.doesNotMatch(prompt, new RegExp(marker));
  assert.doesNotMatch(prompt, /"branchContext":/);
  assert.ok(prompt.length < tree.length / 5, "unrelated task-tree history must not dominate the planner input");

  const worker = buildWorkerPrompt(validateParallelJobs([{
    ...shared,
    branchContext: buildBranchInputContext(shared, { markdown: tree }),
    contextResult: `历史结果\n${marker}`,
    runtimeMetadataPath: "/tmp/parallel-run-metadata"
  }])[0]);
  assert.doesNotMatch(worker, new RegExp(marker));
  assert.doesNotMatch(worker, /其它分支的最新事实/, 'unrelated sibling state is read on demand, not replayed');
  assert.match(worker, /task_tree_read/);
  assert.match(worker, /task-tree\.md/);
  assert.match(worker, /Shared run metadata directory .*\/tmp\/parallel-run-metadata/);
  assert.match(worker, /shared run metadata (may be edited|edits are direct)/i);
  assert.doesNotMatch(worker, /验收命令|test command:/i);
});

test('host reports branch execution without asking the worker to rewrite or refold its subtree', () => {
  const prompt = buildWorkerPrompt({ taskId: 'docs', nodeId: 'N3', executionNodeId: 'P_docs',
    subtreeFile: 'subtrees/P_docs.md', title: '文档', instruction: '写说明并回报来源N3', writeSet: [] });
  assert.match(prompt, /Execution node: P_docs/);
  assert.match(prompt, /Branch subtree: subtrees\/P_docs.md/);
  assert.match(prompt, /宿主根据实际合入回执同步执行汇报节点/);
  assert.match(prompt, /宿主根据实际合入回执同步执行汇报节点，不写执行流水/);
  assert.match(prompt, /交付前把判断写回来源树对应节点/);
  assert.doesNotMatch(prompt, /task_tree_write\(nodeId=P_docs,fields=/);
  assert.doesNotMatch(prompt, /task_tree_subtree\(action=write[^\n]*(?:foldRoot[:=]\s*P_docs|subtrees\/P_docs\.md)/,
    'business-tree branching guidance must not become a requirement to refold the host-owned execution subtree');
  const businessPrompt=buildWorkerPrompt({taskId:'docs',nodeId:'N3',executionNodeId:'P_docs',subtreeFile:'subtrees/P_docs.md',
    sourceTreePath:'trees/business.md',sourceTreeId:'business',sourceNodeId:'N3',instruction:'更新来源业务结论',writeSet:[]});
  assert.match(businessPrompt,/强制来源树交付目标.*treeId=business.*文件=trees\/business\.md.*节点=N3/);
  assert.match(businessPrompt,/实质内容直接更新到其所属主题节点/);
  assert.match(businessPrompt,/CurrentResult写用户效果的当前结论和仍未解决的缺口/);
});

test('dynamic worker subdivision remains available to children and rejects cyclic ancestry', () => {
  const root = { taskId: 'root', parentTaskId: '', nodeId: 'ROOT', instruction: '完成根任务', writeSet: [] };
  const child = { taskId: 'root.child', parentTaskId: 'root' };
  const grandchild = { taskId: 'root.child.leaf', parentTaskId: 'root.child' };
  assert.equal(canWorkerSplit(root, [root, child, grandchild]), true);
  assert.equal(canWorkerSplit(child, [root, child, grandchild]), true);
  assert.equal(canWorkerSplit(grandchild, [root, child, grandchild]), true);
  const cycle = [{taskId:'a',parentTaskId:'b'},{taskId:'b',parentTaskId:'a'}];
  assert.equal(canWorkerSplit(cycle[0], cycle), false);
  assert.doesNotMatch(buildWorkerPrompt(root), /只允许再拆一层|禁止递归拆分/);
});

test('worker prompt only lists sibling branches, not every task in the run', () => {
  const job = { taskId: 'access.identity', parentTaskId: 'access', nodeId: 'ROOT', instruction: '分析身份功能', writeSet: [] };
  const peers = [
    { taskId: 'access.administration', parentTaskId: 'access', title: '管理功能' },
    { taskId: 'business.collection', parentTaskId: 'business', title: '病例采集' },
    ...Array.from({ length: 50 }, (_, i) => ({ taskId: `support.topic${i}`, parentTaskId: 'support', title: `配套主题${i}` }))
  ];
  const prompt = buildWorkerPrompt(job, '', peers);
  assert.match(prompt, /access\.administration/);
  assert.doesNotMatch(prompt, /business\.collection|support\.topic/);
});

test('worker task instruction is sent once and old run bodies are read on demand',()=>{
  const instruction='UNIQUE_WORKER_TASK_交付章节接口和可验证结果';
  const oldBody='HISTORICAL_RUN_BODY_'+ '旧旁白'.repeat(3000);
  const job={taskId:'chapter',nodeId:'N3',instruction,writeSet:[],dependsOn:[],
    acceptancePrompt:`完成“${instruction}”；最终返回实际证据。`,
    branchContext:buildBranchInputContext({taskId:'chapter',nodeId:'N3',instruction},{
      goal:{root:'完成总体文档',immediate:'完成本轮'},
      history:[{runId:'old-run',status:'accepted',immediate:'上轮工作',result:oldBody}]
    })};
  const prompt=buildWorkerPrompt(job);
  assert.equal(prompt.split(instruction).length-1,1,'Task, branch context and acceptance must not copy the whole task');
  assert.doesNotMatch(prompt,/HISTORICAL_RUN_BODY/);
  assert.match(prompt,/old-run/);
  assert.match(prompt,/按需|on demand/);
  assert.doesNotMatch(prompt,/10.?15.*分钟/,'no obsolete fixed-duration task sizing');
  assert.match(prompt,/章节/);
  assert.match(prompt,/task_tree_review_inputs/);
  assert.match(prompt,/Git.*不携带|Git.*忽略/);
  assert.doesNotMatch(buildPlannerPrompt(''),/10.?15.*分钟/);
});

test('planner and workers default to useful fan-out while keeping indivisible tasks',()=>{
  const planner=buildPlannerPrompt('');
  const worker=buildWorkerPrompt({taskId:'module',nodeId:'ROOT',instruction:'完成分配模块',writeSet:[]});
  assert.ok(planner.includes(ALLOCATION_GUIDANCE));
  assert.match(planner,/工作包能各自负责、同时启动.*当前轮直接启动分工/);
  assert.match(planner,/只委派尚未完成且无人负责的范围/);
  assert.match(worker,/子Agent.*继续分工/);
  assert.ok(worker.includes(ALLOCATION_GUIDANCE));
  assert.match(worker,/增加Agent不缩短最长依赖路径且没有独立工作可承担时不再增加/);
});

test('delivery recovery makes the missing work the task instead of replaying the original implementation',()=>{
  const prompt=buildWorkerPrompt({taskId:'module',nodeId:'ROOT',instruction:'OLD_IMPLEMENTATION_DIRECTION',writeSet:[],
    taskFile:'subtrees/module.task.json',contextPreview:'OLD_REPORT',branchContext:'OLD_BACKGROUND',
    recovery:{action:'complete-delivery'},retryReason:'tests/module.test.js 缺失',
    deliveryReceipt:[{path:'tests/module.test.js',status:'missing',reason:'文件不存在'}]});
  assert.match(prompt,/Task:.*补齐/);
  assert.match(prompt,/tests\/module.test.js/);
  assert.doesNotMatch(prompt,/OLD_IMPLEMENTATION_DIRECTION|OLD_REPORT|OLD_BACKGROUND/);
  assert.match(prompt,/subtrees\/module.task.json/);
});

test('metadata-only subdivision checkpoints without publishing before independent children can start',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'metadata-split-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'metadata-split-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Worker Test']);await git(['config','user.email','workers@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 并行交付\n- Problem: 完成独立成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  const workspace=createGitWorkspaceManager({projectRoot:root,tempRoot});
  const originalPrepare=workspace.prepare.bind(workspace);let publications=0;
  workspace.prepare=async (id,...args)=>{if(id.startsWith('sync-'))publications++;return originalPrepare(id,...args);};
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const taskId=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    if(taskId==='parent'){
      const run=await coordinator.get(runId);
      const job=run.jobs.find(job=>job.taskId===taskId);
      const metadata=JSON.parse(await readFile(path.join(options.cwd,job.taskFile),'utf8'));
      await writeFile(path.join(options.cwd,job.taskFile),JSON.stringify({...metadata,checkpointNote:'执行记录；不是业务交付'}));
      const receipt=await options.toolHandler('task_tree_split_work',{reason:'两个独立业务结果',jobs:['one','two'].map(id=>({taskId:id,title:id,instruction:`完成${id}`,writeSet:[],dependsOn:[]}))});
      assert.equal(receipt.hostCompletion.status,'completed');
      assert.equal(publications,0,'administrative checkpoint must not publish a live project snapshot');
    }else await writeFile(path.join(options.cwd,`${taskId}.txt`),taskId);
    return {status:'completed',threadId:`deepseek-${taskId}`,output:'完成当前范围'};
  }});
  const started=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'交付两个独立结果',writeSet:[],dependsOn:[]}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
  const runId=started.id;
  const done=await coordinator.wait(runId);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.ok(done.events.some(event=>event.type==='worker_split_checkpoint'&&event.publicationSkipped===true));
  for(const child of ['parent.one','parent.two'])assert.equal(await readFile(path.join(root,`${child}.txt`),'utf8'),child);
});

test('real Git supports recursive child delegation and rewires consumers to the final leaves',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'recursive-workers-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'recursive-workers-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Worker Test']);await git(['config','user.email','workers@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 递归委派\n- Problem: 完成独立成果并整合\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  const called=[];
  const leaves=['root.one.x','root.one.y','root.two'];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      const taskId=options.prompt.match(/^Task id: (.+)$/m)?.[1];called.push(taskId);
      await options.onAccepted?.({threadId:`deepseek-${taskId}`,turnId:taskId});
      if(['root','root.one'].includes(taskId)){
        assert.ok(options.tools.some(tool=>tool.function.name==='task_tree_split_work'),`${taskId} has the delegation tool`);
        await writeFile(path.join(options.cwd,`${taskId}.analysis.txt`),'已核对本支剩余交付边界');
        const receipt=await options.toolHandler('task_tree_split_work',{reason:'剩余独立成果并行',jobs:
          (taskId==='root'?['one','two']:['x','y']).map(id=>({taskId:id,title:id,instruction:`完成${id}`,writeSet:[],dependsOn:[]}))});
        assert.equal(receipt.hostCompletion.status,'completed');
      }else{
        if(taskId==='consumer')for(const leaf of leaves)assert.equal(await readFile(path.join(options.cwd,`${leaf}.txt`),'utf8'),leaf);
        await writeFile(path.join(options.cwd,`${taskId}.txt`),taskId);
      }
      return {status:'completed',threadId:`deepseek-${taskId}`,output:'已完成当前交付'};
    }});
  const run=await coordinator.start([
    {taskId:'root',nodeId:'ROOT',instruction:'拆分独立成果',writeSet:[],dependsOn:[]},
    {taskId:'consumer',nodeId:'ROOT',instruction:'整合三个叶节点成果',writeSet:[],dependsOn:['root']}
  ],{incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(called.length,6);
  assert.equal(new Set(called).size,6,'parents do not restart just to acknowledge their children');
  assert.deepEqual(done.jobs.find(j=>j.taskId==='consumer').dependsOn.sort(),leaves.sort());
  for(const id of [...leaves,'consumer'])assert.equal(await readFile(path.join(root,`${id}.txt`),'utf8'),id);
  assert.equal(done.events.filter(e=>e.type==='worker_subdivided').length,2);
});

for(const blocked of [false,true])test(`delivery supplementation ${blocked?'ends only on an explicitly evidenced blocker':'survives repeated identical omissions and keeps the original session'}`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'worker-supplementation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 补齐交付\n- Problem: 实际完成测试\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let calls=0;
  const workspace={seedWorkerBaseline:seedMockWorkerBaseline,async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(){return root;},async resumePersistentWorker(){return root;},async resumeWorker(){},
    async inspectChanges(){return {changedFiles:[],violations:[]};},async removeWorker(){},async commit(){return 'commit';},
    async integrate(){},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}};
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    calls++;
    if(calls>1){
      assert.equal(options.threadId,'deepseek-supplement-session');
      assert.ok(options.systemPrompt.includes('不得删除用户资料 ZX-KEEP'),'delivery supplementation preserves constraints missing from the delivery finding');
    }
    await options.onAccepted?.({threadId:'deepseek-supplement-session',turnId:`turn-${calls}`});
    assert.equal(typeof options.completionGuard,'function');
    if(blocked)await options.toolHandler('task_tree_delivery_blocked',{kind:'external-dependency',recovery:{condition:'用户提供的原始测试样本可读取',action:'请提供原任务要求的测试样本，然后继续原分支'},reason:'已证实必需输入不存在且无法生成',evidence:['实际读取测试输入得到 ENOENT；用户尚未提供样本'],attempts:[{approach:'读取指定输入',result:'ENOENT，且用户尚未提供样本',toolCallIds:['read-required-input']}]});
    if(calls===3)await writeFile(path.join(root,'actual-test.txt'),'已补齐测试结果');
    return {status:'completed',threadId:'deepseek-supplement-session',output:'执行者准备交付'};
  }});
  const started=await coordinator.start([{taskId:'module',nodeId:'ROOT',instruction:'完成模块及验证，不得删除用户资料 ZX-KEEP',writeSet:[],dependsOn:[],
    deliverables:[{path:'actual-test.txt',mode:'present'}]}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,blocked?'blocked':'accepted',done.error);
  assert.equal(calls,1);
  if(blocked){
    assert.equal(done.jobs[0].failure.code,'DELIVERY_BLOCKED');
    assert.equal(done.jobs[0].deliveryBlocker.evidence.length,1);
    assert.equal(done.jobs[0].recoveryHistory,undefined);
  }else{
    assert.equal(done.jobs[0].recoveryHistory,undefined);
    assert.equal(done.jobs[0].deliveryReceipt,undefined);
  }
});

test('planner and workers classify independent analysis and writing as substantive deliverables',()=>{
  const planner=buildPlannerPrompt('');
  const worker=buildWorkerPrompt({taskId:'module',nodeId:'ROOT',instruction:'完成分配模块',writeSet:[]});
  for(const prompt of [planner,worker]){
    assert.equal(prompt.split(ALLOCATION_GUIDANCE).length-1,1,'all roles receive one current allocation policy');
    assert.match(prompt,/独立研究、实现或验证.*直接分工/);
    assert.doesNotMatch(prompt,/两个以上可独立交付的主要成果/,'no obsolete forced fan-out threshold');
  }
});

test('planner and workers publish common conventions without inventing an output dependency',()=>{
  const prompts=[buildPlannerPrompt(''),buildWorkerPrompt({taskId:'module',nodeId:'ROOT',instruction:'完成分配模块',writeSet:[]})];
  for(const prompt of prompts){
    assert.match(prompt,/共享字段.*术语.*风格本身不构成依赖/);
    assert.match(prompt,/公共接口、公共入口和共享文件由唯一明确负责人/);
    assert.match(prompt,/确实消费尚未产生结果的步骤才等待/);
  }
});

test('planning prefers direct final subtree delivery and keeps checking read-only',()=>{
  const planner=buildPlannerPrompt('');
  assert.match(planner,/one-shot.*直接写subtrees\/medical\.md/);
  assert.match(planner,/已有最终交付任务/);
  assert.doesNotMatch(planner,/最终检查.*同.*会话.*组装/);
  assert.match(planner,/医疗 instruction=.*直接写/);
  assert.match(planner,/药房 instruction=.*直接写/);
  const worker=buildWorkerPrompt({taskId:'module',nodeId:'ROOT',instruction:'完成分配模块',writeSet:[]});
  assert.match(worker,/必要接入明确交给后继/);
  assert.match(planner,/验收.*只读|检查.*只读/);
});

test("automatic planning retries a missing dependency and accepts the corrected ready jobs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "parallel-required-plan-"));
  await writeFile(path.join(root, "task-tree.md"), [
    "# LLM Task Graph",
    "## ROOT - 自动并行",
    "- Problem: 每次自动规划都要并行完成目标",
    "## N1 - 当前阶段",
    "- Problem: 拆成多个可执行分支",
    "# GraphState",
    "- Current: N1",
    "- Next: N1",
    "# Edges"
  ].join("\n"));

  const oneJobPlan = JSON.stringify({ jobs: [{
    taskId: "only-worker", nodeId: "N1", title: "单分支", summary: "错误的未知依赖计划",
    instruction: "完成全部目标", writeSet: ["result.txt"], dependsOn: ["missing"]
  }] });
  const twoJobPlan = JSON.stringify({
    summary: "两个分支同时推进并完成目标。",
    coverage: [{ goal: "全部目标", taskIds: ["implementation", "integration"] }],
    jobs: [
      { taskId: "implementation", nodeId: "N1", title: "实现分支", summary: "完成实现", instruction: "完成实现部分", writeSet: ["result.txt"], dependsOn: [] },
      { taskId: "integration", nodeId: "N1", title: "整合分支", summary: "完成整合", instruction: "完成整合部分", writeSet: ["result.txt"], dependsOn: [] }
    ]
  });
  let planningCalls = 0;
  const planningPrompts = [];
  let active = 0;
  let maximumActive = 0;
  const startTurn = async (options) => {
    if (options.prompt.includes("Automatic Parallel Planner")) {
      planningCalls += 1;
      planningPrompts.push(options.prompt);
      assert.equal(options.model, "gpt-6.1-sol");
      assert.equal(options.config?.model_reasoning_effort, "low");
      assert.equal(options.outputSchema?.properties?.jobs?.minItems, 1);
      assert.equal(options.outputSchema?.properties?.jobs?.items?.additionalProperties, false);
      await options.onAccepted?.({ threadId: "planner", turnId: `planner-${planningCalls}` });
      options.onNotification?.({ params: { item: { type: "reasoning" } } });
      options.onNotification?.({ params: { item: { type: "agentMessage" } } });
      options.onNotification?.({ method: "item/completed", params: { item: { type: "agentMessage" } } });
      return { threadId: "planner", turnId: `planner-${planningCalls}`, output: planningCalls === 1 ? oneJobPlan : twoJobPlan };
    }
    const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
    assert.ok(taskId);
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await options.onAccepted?.({ threadId: `thread-${taskId}`, turnId: `turn-${taskId}` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return { threadId: `thread-${taskId}`, turnId: `turn-${taskId}`, output: JSON.stringify({ event: "completed", evidence: taskId, peerRequests: [] }) };
  };
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare(runId) { const runDir=path.join(root,"runs",runId);const integrationPath=path.join(runDir,"integration");await mkdir(integrationPath,{recursive:true});return {runDir,integrationPath,snapshotCommit:"snapshot"}; },
    async syncIntegration() { return {conflicts:[]}; },
    async head() { return "head"; },
    async createWorker(_runId, taskId) { return mockWorker(root,path.join(root,'worker',taskId)); },
    async inspectChanges(workerPath) { return { changedFiles: [`${workerPath}.txt`], violations: [] }; },
    async commit(workerPath) { return `commit-${workerPath}`; },
    async integrate() { return { conflicts: [] }; },
    async removeWorker() {},
    async summarize() { return { changedFiles: ["result.txt"], stat: "1 file", patchPreview: "result", patchTruncated: false }; },
    async accept() { return { appliedFiles: ["result.txt"] }; },
    async cleanup() {}
  };

  try {
    const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn, workspace });
    const planned = await coordinator.plan({ objective: "自动完成当前目标" });
    const finished = await coordinator.wait(planned.id);
    await coordinator.drain();
    assert.equal(finished.status, "accepted", finished.error);
    assert.equal(planningCalls, 2);
    assert.ok(planningPrompts[0].includes(ALLOCATION_GUIDANCE));
    assert.match(planningPrompts[1], /引用了未知依赖/);
    assert.equal(finished.jobs.length, 2);
    assert.equal(maximumActive, 2);
    assert.equal(finished.planner.timing.model, "gpt-6.1-sol");
    assert.equal(finished.planner.timing.reasoningEffort, "low");
    assert.ok(finished.planner.timing.inputChars > 0);
    assert.equal(finished.planner.timing.outputChars, twoJobPlan.length);
    assert.ok(finished.planner.timing.acceptedMs !== null);
    assert.ok(finished.planner.timing.firstReasoningMs !== null);
    assert.ok(finished.planner.timing.firstAgentMessageMs !== null);
    assert.ok(finished.planner.timing.finalAgentMessageMs !== null);
    assert.ok(finished.events.some((event) => event.type === "plan_started" && event.parallelRequired === true && event.workerCount === 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid planning retries with structured failure context, then eight workers run concurrently and auto-apply", {timeout:30000},async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "parallel-coordinator-"));
  const marker = "COMPLETE-TREE-END";
  await writeFile(path.join(root, "task-tree.md"), [
    "# LLM Task Graph",
    "## ROOT - 并行执行",
    "- Problem: 自动完成全部目标",
    "- Metrics: 所有 Worker 完成",
    "## N1 - 当前节点",
    "- Problem: 并发执行",
    "# GraphState",
    "- Current: N1",
    "- Next: N1",
    "# Edges",
    "y".repeat(40000),
    marker
  ].join("\n"));

  let planningCalls = 0;
  const plannerPrompts = [];
  const workerPrompts = [];
  let active = 0;
  let maximumActive = 0;
  const outputMarker = "WORKER-OUTPUT-END";
  let releaseAll;
  const allStarted=new Promise(resolve=>releaseAll=resolve);
  const jobs = Array.from({ length: 8 }, (_, index) => ({
    taskId: `worker-${index + 1}`,
    nodeId: "N1",
    title: `分支${index + 1}`,
    summary: `完成第${index + 1}项`,
    instruction: `完成第${index + 1}项并保留完整上下文`,
    writeSet: ["shared/result.txt"],
    dependsOn: []
  }));
  const validPlan = JSON.stringify({
    summary: "八项工作彼此独立，全部同时执行。",
    coverage: jobs.map((job) => ({ goal: job.instruction, taskIds: [job.taskId] })),
    jobs
  });
  const invalidContractPlan=JSON.stringify({summary:'错误的交付归属',jobs:jobs.map((job,index)=>index?job:
    {...job,deliverables:[{path:'src/example.py',mode:'update',nodeIds:['N1']}]})});
  const startTurn = async (options) => {
    if (options.prompt.includes("Automatic Parallel Planner")) {
      planningCalls += 1;
      plannerPrompts.push(options.prompt);
      return {
        threadId: "planner-thread",
        turnId: `planner-${planningCalls}`,
        output: planningCalls === 1 ? "INVALID-PLAN-WITH-FULL-OUTPUT" : planningCalls===2?invalidContractPlan:validPlan
      };
    }
    const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
    assert.ok(taskId, "unexpected model call");
    workerPrompts.push(options.prompt);
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await options.onAccepted?.({ threadId: `thread-${taskId}`, turnId: `turn-${taskId}` });
    if(active===8)releaseAll();
    await allStarted;
    active -= 1;
    return {
      threadId: `thread-${taskId}`,
      turnId: `turn-${taskId}`,
      output: JSON.stringify({ event: "completed", evidence: `${taskId}\n${outputMarker}`, peerRequests: [] })
    };
  };

  let accepted = 0;
  let testCalls = 0;
  const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
    async prepare(runId) { const runDir=path.join(root,"runs",runId);const integrationPath=path.join(runDir,"integration");await mkdir(integrationPath,{recursive:true});return {runDir,integrationPath,snapshotCommit:"snapshot"}; },
    async syncIntegration() { return {conflicts:[]}; },
    async head() { return "head"; },
    async createWorker(_runId, taskId) { return mockWorker(root,path.join(root,'worker',taskId)); },
    async inspectChanges(workerPath) { return { changedFiles: [`${workerPath}.txt`], violations: [] }; },
    async runTests() { testCalls += 1; return []; },
    async commit(workerPath) { return `commit-${workerPath}`; },
    async integrate() { return { conflicts: [] }; },
    async removeWorker() {},
    async summarize() {
      return { changedFiles: ["shared/result.txt"], stat: "1 file", patchPreview: "full patch", patchTruncated: false };
    },
    async accept() { accepted += 1; return { appliedFiles: ["shared/result.txt"] }; },
    async cleanup() {}
  };

  try {
    const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn, workspace });
    const planned = await coordinator.plan({ objective: "立即并行完成全部目标" });
    assert.equal(planned.status, "planning");
    const finished = await coordinator.wait(planned.id);
    await coordinator.drain();

    assert.equal(finished.status, "accepted");
    assert.equal(planningCalls, 3);
    assert.doesNotMatch(plannerPrompts[1], /INVALID-PLAN-WITH-FULL-OUTPUT/);
    assert.match(plannerPrompts[1], /规划结果不是有效 JSON/);
    assert.match(plannerPrompts[1], /outputChars/);
    assert.match(plannerPrompts[2], /example\.py.*不能附带nodeIds/);
    assert.equal(workerPrompts.length, 8);
    assert.equal(maximumActive, 8, "all ready workers should start without an application-level cap");
    assert.ok(workerPrompts.every((prompt) => prompt.includes('task-tree-summary/v1') && prompt.includes('task_tree_read')), "every worker receives the map and an optional full read");
    assert.match(finished.summary, /8\/8/);
    assert.ok(finished.treeSummary?.fingerprint);
    const snapshot = JSON.parse(await readFile(path.join(root, finished.treeSummary.snapshotPath), 'utf8'));
    assert.equal(snapshot.fingerprint, finished.treeSummary.fingerprint);
    assert.equal(accepted, 8, "each completed branch applies once through incremental delivery");
    assert.equal(testCalls, 0, "the product flow never invokes workspace test commands");
    assert.equal(finished.jobs.length, 8);
    assert.ok(finished.jobs.every((job) => job.output.includes(outputMarker)), "worker output is returned without truncation");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("automatic planning preserves twelve and twenty useful workers and starts each ready frontier without a hidden cap", async () => {
  for (const workerCount of [12, 20]) {
    const root = await mkdtemp(path.join(os.tmpdir(), `parallel-wide-frontier-${workerCount}-`));
    await writeFile(path.join(root, "task-tree.md"), [
      "# LLM Task Graph",
      "## ROOT - 最大并行前沿",
      "- Problem: 自动拆出全部独立交付物",
      "## N1 - 当前阶段",
      "- Problem: 每个独立结果都可并行推进",
      "# GraphState",
      "- Current: N1",
      "- Next: N1",
      "# Edges"
    ].join("\n"));

    const jobs = Array.from({ length: workerCount }, (_, index) => ({
      taskId: `wide-${workerCount}-${index + 1}`,
      nodeId: "N1",
      title: `独立结果${index + 1}`,
      summary: `完成第${index + 1}个独立结果`,
      instruction: `完成第${index + 1}个独立结果`,
      writeSet: [`deliverables/result-${index + 1}.txt`],
      dependsOn: []
    }));
    const validPlan = JSON.stringify({
      summary: `将${workerCount}个互不依赖的结果全部放入同一可运行前沿。`,
      coverage: jobs.map((job) => ({ goal: job.instruction, taskIds: [job.taskId] })),
      jobs
    });
    let active = 0;
    let maximumActive = 0;
    let plannerPrompt = "";
    let releaseFrontier;
    const frontierStarted = new Promise(resolve => { releaseFrontier = resolve; });
    const startTurn = async (options) => {
      if (options.prompt.includes("Automatic Parallel Planner")) {
        plannerPrompt = options.prompt;
        return { threadId: `planner-${workerCount}`, turnId: `planner-${workerCount}`, output: validPlan };
      }
      const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
      assert.ok(taskId);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (active === workerCount) releaseFrontier();
      await options.onAccepted?.({ threadId: `thread-${taskId}`, turnId: `turn-${taskId}` });
      await frontierStarted;
      active -= 1;
      return { threadId: `thread-${taskId}`, turnId: `turn-${taskId}`, output: JSON.stringify({ event: "completed", evidence: taskId, peerRequests: [] }) };
    };
    const workspace = {
    seedWorkerBaseline:seedMockWorkerBaseline,
      async prepare(runId) { const runDir=path.join(root,"runs",runId);const integrationPath=path.join(runDir,"integration");await mkdir(integrationPath,{recursive:true});return {runDir,integrationPath,snapshotCommit:"snapshot"}; },
    async syncIntegration() { return {conflicts:[]}; },
      async head() { return "head"; },
      async createWorker(_runId, taskId) { return mockWorker(root,path.join(root,'worker',taskId)); },
      async inspectChanges(workerPath) { return { changedFiles: [`${workerPath}.txt`], violations: [] }; },
      async commit(workerPath) { return `commit-${workerPath}`; },
      async integrate() { return { conflicts: [] }; },
      async removeWorker() {},
      async summarize() { return { changedFiles: jobs.map((job) => `deliverables/${job.taskId}.txt`), stat: `${workerCount} files`, patchPreview: "complete", patchTruncated: false }; },
      async accept() { return { appliedFiles: jobs.map((job) => `deliverables/${job.taskId}.txt`) }; },
      async cleanup() {}
    };

    try {
      const coordinator = createParallelCodexCoordinator({ projectRoot: root, startTurn, workspace });
      const planned = await coordinator.plan({ objective: `并行完成${workerCount}个独立结果` });
      const finished = await coordinator.wait(planned.id);
      await coordinator.drain();
      assert.equal(finished.status, "accepted", finished.error);
      assert.equal(finished.jobs.length, workerCount, `planner output must preserve all ${workerCount} workers`);
      assert.equal(maximumActive, workerCount, `all ${workerCount} ready workers should start together`);
      assert.ok(plannerPrompt.includes(ALLOCATION_GUIDANCE));
      assert.match(plannerPrompt, /20是执行中Agent资源上限/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("real Git-backed parallel run records workspace-function and Git-command timings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "parallel-timing-project-"));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "parallel-timing-state-"));
  const git = (cwd, args) => exec("git", args, { cwd });
  try {
    await git(root, ["init"]);
    await git(root, ["config", "user.name", "Timing Test"]);
    await git(root, ["config", "user.email", "timing@test.local"]);
    await writeFile(path.join(root, "task-tree.md"), [
      "# LLM Task Graph",
      "## ROOT - 计时验证",
      "- Problem: 让每个执行阶段留下可定位的耗时证据",
      "## N1 - 并行阶段",
      "- Problem: 两个独立 Worker 并发交付",
      "# GraphState",
      "- Current: N1",
      "- Next: N1",
      "# Edges"
    ].join("\n"));
    await git(root, ["add", "task-tree.md"]);
    await git(root, ["commit", "-m", "timing fixture"]);

    const jobs = ["alpha", "beta"].map((taskId) => ({
      taskId,
      nodeId: "N1",
      title: taskId,
      instruction: `创建 ${taskId}.txt`,
      writeSet: [`${taskId}.txt`],
      dependsOn: []
    }));
    const plan = JSON.stringify({ summary: "两个独立任务并行运行", coverage: [], jobs });
    const startTurn = async (options) => {
      if (options.prompt.includes("Automatic Parallel Planner")) {
        return { threadId: "timing-planner", turnId: "timing-plan", output: plan };
      }
      const taskId = options.prompt.match(/^Task id: (.+)$/m)?.[1];
      assert.ok(taskId, "unexpected model turn");
      await writeFile(path.join(options.cwd, `${taskId}.txt`), `${taskId}\n`);
      await options.onAccepted?.({ threadId: `thread-${taskId}`, turnId: `turn-${taskId}` });
      return {
        threadId: `thread-${taskId}`,
        turnId: `turn-${taskId}`,
        output: JSON.stringify({ event: "completed", evidence: `${taskId}.txt`, peerRequests: [] })
      };
    };
    const coordinator = createParallelCodexCoordinator({
      projectRoot: root,
      startTurn,
      workspace: createGitWorkspaceManager({ projectRoot: root, tempRoot })
    });
    const planned = await coordinator.plan({ objective: "真实 Git 下验证全链路函数级计时" });
    await coordinator.wait(planned.id);
    await coordinator.drain();
    const finished = await coordinator.get(planned.id);

    assert.equal(finished.status, "accepted", finished.error);
    assert.deepEqual(finished.result.appliedFiles.sort(), ["alpha.txt", "beta.txt"]);
    assert.ok(finished.completedAt, "the full run records completion after cleanup");
    assert.ok(finished.totalDurationMs > 0, "the full run duration includes finalization");
    assert.equal(finished.result.cleanup.status, "completed");
    assert.ok(finished.result.cleanup.durationMs >= 0, "final cleanup duration is recorded");
    assert.deepEqual((await Promise.all(["alpha", "beta"].map((taskId) => readFile(path.join(root, `${taskId}.txt`), "utf8")))).sort(), ["alpha\n", "beta\n"]);
    for (const operation of ["prepare", "head", "createWorker", "inspectChanges", "commit", "syncIntegration", "summarize", "accept", "cleanup"]) {
      assert.ok(finished.workspaceTimings[operation]?.calls > 0, `missing timing for ${operation}`);
    }
    assert.ok(finished.workspaceTimings.cleanup.calls >= 2, "accept and final run cleanup calls are counted separately");
    assert.ok(finished.gitCommandTimings.calls > 0, "Git subprocess calls must be timed individually");
    // This run delivers incrementally to the source project, then refreshes
    // its integration checkout. It does not cherry-pick into that checkout.
    t.diagnostic(JSON.stringify({commands:Object.keys(finished.gitCommandTimings.byCommand),phases:[...new Set(finished.events.filter(event=>event.type==='workspace_phase_timing').map(event=>event.phase))]}));
    for (const command of ["worktree", "diff", "commit-tree", "reset", "read-tree"]) {
      assert.ok(finished.gitCommandTimings.byCommand[command]?.calls > 0, `missing git ${command} timing`);
    }
    assert.ok(finished.events.some((event) => event.type === "workspace_timing" && event.operation === "accept"));
    assert.ok(finished.events.some((event) => event.type === "git_command_timing" && event.command === "reset"));
    assert.ok(finished.events.some((event) => event.type === "workspace_phase_timing" &&
      event.phase === "integration-incremental-checkout" && !event.failed));
    assert.ok(finished.events.some((event) => event.type === "workspace_phase_timing" &&
      event.phase === "live-apply" && !event.failed), "the live delivery phase must still be timed");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});


test('coordinator persists original infrastructure failure even if final summary also fails',async t=>{
  for(const summaryFails of [false,true]){
    const root=await mkdtemp(path.join(os.tmpdir(),'coordinator-storage-failure-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 存储恢复\n- Problem: 完成任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
    const failure=Object.assign(new Error('checkout: no space left on device'),{code:'ENOSPC',stage:'workspace-checkout'});
    const workspace={seedWorkerBaseline:seedMockWorkerBaseline,async prepare(){return {integrationPath:'integration',snapshotCommit:'base'};},async head(){return 'base';},
      async createWorker(){throw failure;},async summarize(){if(summaryFails)throw Object.assign(new Error('cwd disappeared'),{code:'WORKSPACE_DIRECTORY_MISSING'});return {changedFiles:[]};}};
    const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>assert.fail('checkout must precede model')});
    const run=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'输出A'}]);
    const done=await coordinator.wait(run.id);await coordinator.drain();
    assert.equal(done.status,'failed');assert.equal(done.failure.code,'ENOSPC');assert.equal(done.failure.stage,'workspace-checkout');
    assert.equal(done.jobs[0].failure.code,'ENOSPC');
    const stored=JSON.parse(await readFile(path.join(root,'.task-tree-runs',run.id+'.json'),'utf8'));
    assert.equal(stored.failure.code,'ENOSPC');
    if(summaryFails)assert.equal(stored.failure.summaryFailure.code,'WORKSPACE_DIRECTORY_MISSING');
  }
});

test('checkpoint failure retains a resumable worker path while accepted cleanup removes stale integration paths',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'retained-worker-checkpoint-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'retained-worker-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Workspace Test']);await git(['config','user.email','workspace@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 工作区恢复\n- Problem: 保留失败检查点中的有效成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-m','fixture']);
  const workspace=createGitWorkspaceManager({projectRoot:root,tempRoot});
  const removeWorker=workspace.removeWorker.bind(workspace);let failedWorkerCheckpoint=false;
  workspace.removeWorker=async(workerPath,options)=>{
    if(!failedWorkerCheckpoint&&options?.preserveContext){
      failedWorkerCheckpoint=true;throw new Error('simulated checkpoint write failure');
    }
    return removeWorker(workerPath,options);
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
    startTurn:async options=>{
      await writeFile(path.join(options.cwd,'result.md'),'worker result remains available');
      return {status:'completed',threadId:'worker-thread',output:'产物已生成'};
    },
    reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'结果文件存在',evidence:['result.md 已写入']})})
  });
  const started=await coordinator.start([{taskId:'node',nodeId:'ROOT',instruction:'写入 result.md'}],{incremental:true,finalReviewOnly:true});
  const finished=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(finished.status,'accepted',finished.error);
  assert.ok(failedWorkerCheckpoint);
  assert.equal(finished.result.cleanup.status,'completed');
  const stored=JSON.parse(await readFile(path.join(root,'.task-tree-runs',`${started.id}.json`),'utf8'));
  const workerPath=stored.jobs[0].workerPath;
  assert.ok(workerPath,'failed checkpoint must retain its workspace locator');
  assert.equal(await readFile(path.join(workerPath,'result.md'),'utf8'),'worker result remains available');
  assert.equal(stored.workspace.integrationPath,'','accepted cleanup must not expose a deleted integration path');
  assert.ok(finished.events.some(event=>event.type==='workspace_checkpoint_failed'&&event.workspacePath===workerPath));
});

test('existing shared inputs do not create producer edges, while explicit consumers still wait',()=>{
  const jobs=[
    {taskId:'domestic',nodeId:'DOM',instruction:'读取现有背景，完成国内运营',inputPaths:['task-tree.md'],deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['DOM']}]},
    {taskId:'crossborder',nodeId:'CB',instruction:'读取现有背景，完成跨境运营',inputPaths:['task-tree.md'],deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['CB']}]},
    {taskId:'integration',nodeId:'ROOT',instruction:'汇总 domestic 和 crossborder 的本轮成果',dependsOn:['domestic','crossborder'],dependencyReason:'需要两支各自更新后的本轮成果，不能只读旧树',inputPaths:['task-tree.md'],deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['ROOT']}]}
  ];
  const ready=validateParallelJobs(jobs,{availableInputPaths:['task-tree.md']});
  assert.deepEqual(ready.map(job=>job.dependsOn),[[],[],['domestic','crossborder']]);
  assert.deepEqual(validateParallelJobs([
    {taskId:'download',nodeId:'ROOT',instruction:'下载资料',deliverables:[{path:'docs/new.pdf',mode:'update'}]},
    {taskId:'analyze',nodeId:'ROOT',instruction:'分析本轮新下载资料',inputPaths:['docs/new.pdf']}
  ],{availableInputPaths:['docs']})[1].dependsOn,['download'],'an existing folder does not supply a specific missing generated child');
  const directoryRead=[
    {taskId:'download',nodeId:'ROOT',instruction:'下载新资料',deliverables:[{path:'docs/new.pdf',mode:'update'}]},
    {taskId:'analyze',nodeId:'ROOT',instruction:'分析现有目录',inputPaths:['docs']}
  ];
  assert.deepEqual(validateParallelJobs(directoryRead,{availableInputPaths:['docs']})[1].dependsOn,[],
    'an existing broad directory read does not consume every future child');
  assert.deepEqual(validateParallelJobs([directoryRead[0],{...directoryRead[1],dependsOn:['download']}],{availableInputPaths:['docs']})[1].dependsOn,['download'],
    'an explicit request for the new directory version keeps its real producer');
  assert.throws(()=>validateParallelJobs([
    {taskId:'a',nodeId:'ROOT',instruction:'读取输入生成A',inputPaths:['b.txt'],deliverables:[{path:'a.txt',mode:'update'}]},
    {taskId:'b',nodeId:'ROOT',instruction:'读取输入生成B',inputPaths:['a.txt'],deliverables:[{path:'b.txt',mode:'update'}]}
  ],{availableInputPaths:['task-tree.md']}),/循环/,'missing mutual outputs remain a real invalid plan');
});


test('coordinator starts shared-snapshot readers concurrently without reintroducing false dependencies',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'shared-snapshot-readers-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 项目\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace={seedWorkerBaseline:seedMockWorkerBaseline,async prepare(){return {integrationPath:root,snapshotCommit:'snapshot'};},async head(){return 'head';},
    async createWorker(_,id){const cwd=path.join(root,'isolated',id);await mkdir(cwd,{recursive:true});await writeFile(path.join(cwd,'task-tree.md'),await readFile(path.join(root,'task-tree.md')));return cwd;},async inspectChanges(){return {changedFiles:[]};},async commit(){return null;},
    async integrate(){},async removeWorker(){},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},
    async accept(){return {appliedFiles:[]};},async cleanup(){}};
  const calls=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{calls.push(options.prompt);return {status:'completed',output:'已完成独立核对'};}});
  const run=await coordinator.start(['domestic','crossborder'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`读取现有任务树，核对${taskId}，使用现有任务树即可`,inputPaths:['task-tree.md'],deliverables:[{path:'task-tree.md',mode:'present'}]})));
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls.length,2);
  assert.deepEqual(done.jobs.map(job=>job.dependsOn),[[],[]]);
});

test('worker discovers cross-level input producers and real consumers with short delivery contracts',()=>{
  const job={taskId:'feature.api',parentTaskId:'feature',nodeId:'ROOT',instruction:'实现接口',writeSet:[],dependsOn:['schema'],inputPaths:['contracts/schema.json'],deliverables:[{path:'src/api.js',mode:'update'}]};
  const peers=[job,{taskId:'schema',parentTaskId:'data',title:'接口契约',instruction:'PRIVATE_FULL_UPSTREAM_PROMPT',status:'running',deliverables:[{path:'contracts/schema.json',mode:'update'}]},
    {taskId:'ui',title:'消费者页面',status:'running',inputPaths:['src/api.js']},
    {taskId:'unrelated',parentTaskId:'other',title:'UNRELATED_TASK',instruction:'UNRELATED_LARGE_PROMPT'}];
  const prompt=buildWorkerPrompt(job,'',peers,{jobs:peers});
  assert.match(prompt,/schema.*接口契约/);assert.match(prompt,/contracts\/schema.json/);assert.match(prompt,/ui.*消费者页面/);
  assert.doesNotMatch(prompt,/PRIVATE_FULL_UPSTREAM_PROMPT|UNRELATED_LARGE_PROMPT/);
  assert.match(prompt,/notices/);assert.match(prompt,/不全员广播/);
});

for(const incremental of [false,true])test(`parallel worker and whole-goal reviewer receive pre-execution source baseline (${incremental})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'parallel-source-baseline-'));
 let coordinator;t.after(async()=>{await coordinator?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 复用系统\n- Problem: 基于现有实现交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await mkdir(path.join(root,'frontend'));await writeFile(path.join(root,'frontend/README.md'),'original source absent');
 const prompts={};
 coordinator=createParallelCodexCoordinator({projectRoot:root,
  startTurn:async options=>{
   prompts.worker=options.prompt;
   assert.match(options.prompt,/开工前源码基线[^\n]*"sourceFiles":0/);
   await writeFile(path.join(options.cwd,'frontend/app.js'),'new implementation');
   return {status:'completed',output:JSON.stringify({event:'completed',evidence:'new implementation',peerRequests:[]})};
  },
  reviewTurn:async options=>{
   prompts.review=options.prompt;assert.match(options.prompt,/开工前源码基线[^\n]*"sourceFiles":0/);
   assert.equal(await readFile(path.join(options.cwd,'frontend/app.js'),'utf8'),'new implementation');
   return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'补写范围明确'})};
  }
 });
 const started=await coordinator.start([{taskId:'ui',nodeId:'ROOT',instruction:'补齐界面并如实说明来源',writeSet:['frontend/app.js'],dependsOn:[]}],{incremental,finalReviewOnly:true,objective:'复用已有系统'});
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.ok(prompts.worker&&prompts.review);
});

test('evidence recheck is bound to an integrated revision and never replays old workers or history',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'evidence-review-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await exec('git',['init','-q',root]);
  const git=async (...args)=>(await exec('git',['-C',root,...args])).stdout.trim();
  await git('-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','Release','--allow-empty');
  const revision=await git('rev-parse','HEAD');
  const id='saved-run';
  const original={id,status:'failed',objective:'OLD_OBJECTIVE_SECRET',sharedContract:'OLD_CONTRACT_SECRET',historySourceMessages:[{role:'user',content:'OLD_HISTORY_SECRET'}],
    sourceTree:{id:'business'},failure:{code:'COMPLETION_REVIEW_FAILED'},jobs:[{taskId:'built',status:'completed',dependsOn:[],commit:revision,instruction:'OLD_JOB_SECRET'}],review:{status:'pending'}};
  const runs=path.join(root,'.task-tree-runs');
  await mkdir(runs);await writeFile(path.join(runs,id+'.json'),JSON.stringify(original));
  let calls=0;let outage=true;let workerCalls=0;
  const factory=()=>createParallelCodexCoordinator({projectRoot:root,startTurn:()=>{workerCalls++;throw Error('Unexpected worker')},
    async evidenceReviewTurn(request){
      calls++;assert.doesNotMatch(JSON.stringify(request),/OLD_.*?_SECRET/);
      assert.equal(request.environment.TASK_TREE_API_TREE_ID,'business');
      assert.deepEqual(request.messages.map(message=>message.role),['system','user']);
      assert.match(request.messages[1].content,/shared image/);
      if(outage)throw Error('fixture provider 503');
      return {text:JSON.stringify({verdict:'pass',reason:'所选回归通过',findings:[{id:'release',status:'pass',evidenceIds:['smoke']}]})};
    }});
  const coordinator=factory();
  const body={revision,criteria:[{id:'release',requirement:'two endpoints use the shared image'}],evidence:[{id:'smoke',criterionId:'release',revision,result:'passed',observation:'both endpoints passed the smoke test on the shared image'}]};
  await assert.rejects(()=>coordinator.recheckEvidence(id,{...body,evidence:[{...body.evidence[0],revision:'9'.repeat(40)}]}),{code:'INVALID_REVIEW_EVIDENCE'});
  await assert.rejects(()=>coordinator.recheckEvidence(id,{...body,revision:'9'.repeat(40),evidence:[{...body.evidence[0],revision:'9'.repeat(40)}]}),{code:'REVIEW_REVISION_UNAVAILABLE'});
  assert.equal(calls,0);
  const blocked=await coordinator.recheckEvidence(id,body);
  assert.equal(blocked.status,'blocked');
  assert.doesNotMatch(JSON.stringify(blocked),/fixture provider/);
  const incomplete=await coordinator.recheckEvidence(id,{...body,criteria:[...body.criteria,{id:'external',requirement:'external receipt'}]});
  assert.equal(incomplete.status,'blocked');
  assert.deepEqual(incomplete.missingCriteria,['external']);
  assert.equal(calls,1);
  outage=false;
  const restarted=factory();
  const passed=await restarted.recheckEvidence(id,body);
  assert.equal(passed.status,'passed');
  assert.equal(passed.revision,revision);
  assert.equal((await restarted.recheckEvidence(id,body)).status,'passed');
  assert.equal(calls,2);assert.equal(workerCalls,0);
  await restarted.drain();
  const stored=JSON.parse(await readFile(path.join(runs,id+'.json'),'utf8'));
  assert.equal(stored.status,original.status);assert.deepEqual(stored.review,original.review);
  assert.equal(stored.jobs[0].status,'completed');assert.equal(stored.jobs[0].commit,revision);
});
