import test from 'node:test';
import assert from 'node:assert/strict';
import {assignReviewRepairJobs} from './codex-coordinator.js';
import {buildRepairTaskBaseline,scopeRepairIssues} from './repair-task-context.js';
import {ALLOCATION_GUIDANCE} from './execution-allocation.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';

const jobs=[
  {taskId:'reference',instruction:'取得正式题本，无法取得时交申请草稿。',changedFiles:['docs/reference.md'],acceptanceCriteria:['记录取得状态'],deliverables:[{path:'docs/reference.md',mode:'update'}],dependsOn:[]},
  {taskId:'model',instruction:'完成配对实验及评分模型。',changedFiles:['model.json'],sharedContract:'predict({answers,window})，不得改为位置参数。',dependsOn:[]},
  {taskId:'delivery',instruction:'消费 reference 和 model 的成果，接入用户报告入口。',changedFiles:['README.md'],acceptanceCriteria:['真实入口生成报告，证据不足不得冒充效度'],dependsOn:['reference','model']}
];
const issues=[{id:'R1',problem:'入口仍只生成生活评价，补题本说明未完成当前情绪报告。',files:['app/report.js','docs/reference.md','model.json','README.md']}];

test('repair children keep precise defect context and local acceptance while parent owns integration',()=>{
 const findings=[{id:'A',problem:'乘数错误',files:['a.mjs'],acceptanceCriteria:'app返回[6,8]',inputPaths:['input/a.json']},
   {id:'B',problem:'签名错误',files:['b.mjs']}];
 const child={instruction:'修复a乘数',deliverables:[{path:'a.mjs',mode:'update'}],acceptanceCriteria:['a(3)=6']};
 const local=scopeRepairIssues(child,findings);
 assert.deepEqual(local.map(item=>item.id),['A']);
 assert.match(local[0].problem,/乘数错误/);
 assert.equal(local[0].acceptanceCriteria,'a(3)=6');
 assert.equal(local[0].parentAcceptanceReference,'app返回[6,8]','aggregate findings remain visible as a reference, not a child completion gate');
 assert.deepEqual(local[0].inputPaths,['input/a.json']);
 assert.deepEqual(findings[0].acceptanceCriteria,'app返回[6,8]','parent aggregate acceptance is preserved');
 const selected=scopeRepairIssues({...child,deliverables:[{path:'new.mjs',mode:'update'}]},findings,['B']);
 assert.deepEqual(selected.map(item=>item.id),['B']);
 assert.throws(()=>scopeRepairIssues(child,findings,['missing']),/issueIds/);
});

test('cross-branch product defect belongs to the existing final consumer, never the first matched research file',()=>{
  for(const order of [jobs,[jobs[1],jobs[2],jobs[0]]]){
    const assigned=assignReviewRepairJobs(order,{issues});
    assert.equal(assigned.length,1);
    assert.equal(assigned[0].owner.taskId,'delivery');
    assert.deepEqual(assigned[0].contributors.map(j=>j.taskId).sort(),['model','reference']);
  }
});

test('a local defect remains with its original specialist; summary-only and unrelated consumers do not take ownership',()=>{
  const local=assignReviewRepairJobs(jobs,{issues:[{id:'M',problem:'model数值错误',files:['model.json']}]});
  assert.equal(local[0].owner.taskId,'model');
  const summary={taskId:'summary',deliveryRole:'source-tree-summary',dependsOn:['reference','model'],changedFiles:['task-tree.md']};
  const side={taskId:'other',dependsOn:['reference'],changedFiles:['other.js']};
  const assigned=assignReviewRepairJobs([jobs[0],jobs[1],summary,side],{issues:[{id:'R',problem:'接口联动',files:['docs/reference.md','model.json']}]});
  assert.ok(['reference','model'].includes(assigned[0].owner.taskId));
});

test('an unowned app file plus one research owner still reaches its consumer; unknown work is not silently narrowed to research',()=>{
  const assigned=assignReviewRepairJobs(jobs,{issues:[{id:'R',problem:'已有资料但新应用入口未实现',files:['new-app.mjs','docs/reference.md']}]});
  assert.equal(assigned[0].owner.taskId,'delivery');
  assert.deepEqual(assigned[0].contributors.map(j=>j.taskId),['reference']);
});

test('a tree summary mentioned in a product issue is a contributor, not a missing prerequisite of the implementation owner',()=>{
  const summary={taskId:'summary',deliveryRole:'source-tree-summary',dependsOn:['delivery'],changedFiles:['task-tree.md']};
  const assigned=assignReviewRepairJobs([...jobs,summary],{issues:[{id:'R',problem:'入口错误且树需同步',files:['app.mjs','docs/reference.md','model.json','task-tree.md']}]});
  assert.equal(assigned[0].owner.taskId,'delivery');
  assert.ok(assigned[0].contributors.some(j=>j.taskId==='summary'));
});

test('distinct cross-branch findings assigned to the same consumer become one repair session',()=>{
  const extra=[{taskId:'c',changedFiles:['c.js']},{taskId:'d',changedFiles:['d.js']}];
  const consumer={...jobs[2],dependsOn:['reference','model','c','d']};
  const assigned=assignReviewRepairJobs([jobs[0],jobs[1],...extra,consumer],{issues:[
    {id:'A',problem:'reference/model接口联动',files:['docs/reference.md','model.json']},
    {id:'B',problem:'c/d接口联动',files:['c.js','d.js']}
  ]});
  assert.equal(assigned.length,1,'the same retained agent cannot repair two isolated candidates simultaneously');
  assert.deepEqual(assigned[0].issues.map(x=>x.id),['A','B']);
  assert.deepEqual(assigned[0].contributors.map(x=>x.taskId).sort(),['c','d','model','reference']);
});

test('a consumer of a delegated parent owns defects spanning its completed child branches',()=>{
  const parent={taskId:'parent',splitChildren:['reference','model']};
  const consumer={...jobs[2],dependsOn:['parent']};
  const assigned=assignReviewRepairJobs([parent,jobs[0],jobs[1],consumer],{issues:[{id:'R',problem:'递归成果未接入应用',files:['docs/reference.md','model.json']}]});
  assert.equal(assigned[0].owner.taskId,'delivery');
  assert.deepEqual(assigned[0].contributors.map(j=>j.taskId).sort(),['model','reference']);
});

test('repair reference preserves user outcome, shared final criteria and involved branch contracts',()=>{
  const run={objective:'输入中文回答后生成当前多维报告；不能拿生活评价替代。',acceptanceCriteria:['从CLI和网页验证实际报告，不以归档存在代替。'],jobs};
  const b=buildRepairTaskBaseline(run,jobs[2],{contributors:[jobs[0],jobs[1]]});
  const contract=JSON.parse(b.split('\n').at(-1));
  assert.equal(contract.userObjective,run.objective);
  assert.deepEqual(contract.runAcceptanceCriteria,run.acceptanceCriteria);
  assert.deepEqual(contract.relatedTasks.map(j=>j.taskId),['reference','model']);
  assert.equal(contract.relatedTasks[1].sharedContract,jobs[1].sharedContract);
  assert.equal(contract.relatedTasks[0].originalRequirements,jobs[0].instruction);
  assert.match(b,/局部.*不能.*替代|不能.*局部/);
});

test('cross-branch repair changes the real app entry and survives candidate merge, without replaying successful research',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'goal-repair-app-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'goal-repair-git-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Goal Test']);await git(['config','user.email','goal@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 实际用户入口\n- Problem: 通过真实入口交付结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'app.mjs'),'export const generate=()=>({kind:"life"});\n');
  await git(['add','.']);await git(['commit','-m','fixture']);
  const initial=[],repairs=[];let reviews=0;
  const check=async cwd=>{
    const {stdout}=await exec(process.execPath,['--input-type=module','-e',"import {generate} from './app.mjs';console.log(JSON.stringify(generate({answers:[2,4],window:'now'})))"],{cwd});
    return JSON.parse(stdout);
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async o=>{
      const id=o.prompt.match(/^Task id: (.+)$/m)?.[1];initial.push(id);
      if(id==='reference')await writeFile(path.join(o.cwd,'reference.md'),'只含工程夹具说明，不构成科学证据。');
      if(id==='model')await writeFile(path.join(o.cwd,'model.mjs'),'export const predict=({answers,window})=>({kind:"current",window,dimensions:{calm:answers[0],energy:answers[1]}});\n');
      if(id==='delivery')await writeFile(path.join(o.cwd,'README.md'),'模型与资料就绪；主入口尚未接入。');
      await o.onAccepted?.({threadId:`original-${id}`,turnId:`initial-${id}`});
      return {status:'completed',threadId:`original-${id}`,output:JSON.stringify({event:'completed',evidence:'本分支实物已落盘'})};
    },
    repairTurn:async o=>{
      repairs.push(o.threadId);assert.equal(o.threadId,'original-delivery');
      assert.ok(o.systemPrompt.includes('predict({answers,window})'));
      assert.ok(o.systemPrompt.includes('不得将工程夹具称真人效度'));
      assert.ok(o.systemPrompt.includes('真实入口必须返回current及原时间窗'));
      await writeFile(path.join(o.cwd,'app.mjs'),"import {predict} from './model.mjs';export const generate=input=>predict(input);\n");
      assert.deepEqual(await check(o.cwd),{kind:'current',window:'now',dimensions:{calm:2,energy:4}});
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'真实调用已得到current、now及两维原值'})};
    },
    reviewTurn:async o=>{
      reviews++;const actual=await check(o.cwd);
      return {status:'completed',output:JSON.stringify(actual.kind==='current'?{verdict:'pass',reason:'原入口行为正确',evidence:['实际调用产生current及两维结果']}:
        {verdict:'failed',reason:'资料完成但核心入口未接入',evidence:['实际调用只产生life'],issues:[{id:'R1',problem:'消费已完成的资料和模型修复原app入口',files:['app.mjs','reference.md','model.mjs','README.md'],acceptanceCriteria:'原入口得到current及输入时间窗和两维原值'}]})};
    }
  });
  const plan=[
    {taskId:'reference',nodeId:'ROOT',instruction:'记录工程夹具说明，不得将工程夹具称真人效度',deliverables:[{path:'reference.md',mode:'update'}]},
    {taskId:'model',nodeId:'ROOT',instruction:'实现工程夹具predict模型',sharedContract:'predict({answers,window})',deliverables:[{path:'model.mjs',mode:'update'}]},
    {taskId:'delivery',nodeId:'ROOT',instruction:'消费 reference 和 model 的成果接入app.mjs',dependsOn:['reference','model'],deliverables:[{path:'README.md',mode:'update'},{path:'app.mjs',mode:'present'}]}
  ];
  const run=await coordinator.start(plan,{incremental:true,finalReviewOnly:true,objective:'从原应用入口生成当前多维报告，不用生活评价代替。',acceptanceCriteria:['真实入口必须返回current及原时间窗']});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.deepEqual(await check(root),{kind:'current',window:'now',dimensions:{calm:2,energy:4}});
  assert.deepEqual(repairs,['original-delivery']);assert.equal(reviews,2);
  assert.deepEqual(initial.sort(),['delivery','model','reference']);
  assert.equal(done.reviewRepairs[0].sourceTaskId,'delivery');
  assert.equal(await readFile(path.join(root,'reference.md'),'utf8'),'只含工程夹具说明，不构成科学证据。');
});

test('a hard repair splits into concurrent scoped deliveries and the real merged entry satisfies both',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'goal-split-app-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'goal-split-git-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const exec=promisify(execFile),git=args=>exec('git',args,{cwd:root});
  await git(['init']);await git(['config','user.name','Goal Test']);await git(['config','user.email','goal@test.local']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 两个独立能力\n- Problem: 同时正确计算a和b\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  for(const id of ['a','b'])await writeFile(path.join(root,`${id}.mjs`),'export const run=x=>0;');
  await writeFile(path.join(root,'app.mjs'),"import {run as a} from './a.mjs';import {run as b} from './b.mjs';console.log(JSON.stringify([a(3),b(4)]));");
  await git(['add','.']);await git(['commit','-m','fixture']);
  const spans=[];let parentCalls=0,releaseChildren;
  const childrenReady=new Promise(resolve=>releaseChildren=resolve);
  t.after(()=>releaseChildren());
  const check=async cwd=>JSON.parse((await exec(process.execPath,['app.mjs'],{cwd})).stdout);
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async o=>{
      const id=o.prompt.match(/^Task id: (.+)$/m)?.[1];
      await writeFile(path.join(o.cwd,`${id}.md`),'原初分支交付，不代表功能完成');
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'当前成果已保存'})};
    },
    repairTurn:async o=>{
      const child=o.prompt.match(/本子分支只执行：修复 ([ab]) 能力/)?.[1];
      assert.equal(o.systemPrompt.split(ALLOCATION_GUIDANCE).length-1,1,'each real repair executor receives the shared allocation policy once');
      assert.ok(o.tools.some(tool=>tool.function.name==='task_tree_split_work'),'the allocation policy has an executable split tool');
      const currentBaseline=JSON.parse(o.systemPrompt.split('\n').at(-1));
      assert.ok(currentBaseline.sharedContracts?.some(value=>value.includes('原修复接口：输入使用患者编号。')));
      if(child)assert.ok(currentBaseline.sharedContracts.some(value=>value.includes('修复子接口：两个能力均返回数值。')));
      assert.equal(currentBaseline.userObjective,'原入口同时正确完成a和b');
      assert.deepEqual(currentBaseline.runAcceptanceCriteria,['app.mjs输出[6,8]']);
      if(!child){
        parentCalls++;
        o.onNotification({method:'tool/started',params:{toolCallId:'inspect',toolName:'read_file',arguments:{path:'app.mjs'}}});
        o.onNotification({method:'tool/completed',params:{toolCallId:'inspect',toolName:'read_file',result:{ok:true}}});
        await o.toolHandler('task_tree_split_work',{sharedContract:'修复子接口：两个能力均返回数值。',jobs:['a','b'].map(id=>({taskId:`fix-${id}`,title:`修复${id}`,instruction:`修复 ${id} 能力`,
          acceptanceCriteria:[`${id} 输入乘以2`],deliverables:[{path:`${id}.mjs`,mode:'update'}]}))});
      }else{
        const baseline=JSON.parse(o.systemPrompt.split('\n').at(-1));
        assert.equal(baseline.originalRequirements,`修复 ${child} 能力`);
        assert.deepEqual(baseline.acceptanceCriteria,[`${child} 输入乘以2`]);
        assert.ok(o.completionGuard,'each child has its own actual delivery guard');
        assert.equal((await o.completionGuard()).status,'missing');
        const span={child,start:performance.now()};spans.push(span);
        if(spans.length===2)releaseChildren();
        let overlapTimeout;
        try {await Promise.race([childrenReady,new Promise((_,reject)=>overlapTimeout=setTimeout(()=>reject(new Error('second repair child did not start concurrently')),10000))]);}
        finally {clearTimeout(overlapTimeout);}
        await writeFile(path.join(o.cwd,`${child}.mjs`),'export const run=x=>x*2;');
        assert.equal(await o.completionGuard(),undefined);span.end=performance.now();
      }
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:child?`真实修复${child}`:'两独立难点已交付'})};
    },
    reviewTurn:async o=>({status:'completed',output:JSON.stringify((await check(o.cwd)).join(',')==='6,8'
      ?{verdict:'pass',reason:'两个真实输出正确',evidence:['app.mjs输出[6,8]']}
      :{verdict:'failed',reason:'两个能力仍未实现',evidence:['app.mjs输出[0,0]'],issues:[{id:'R1',problem:'两个独立计算能力未实现',files:['a.mjs','b.mjs'],acceptanceCriteria:'app.mjs输出[6,8]'}]})})
  });
  const run=await coordinator.start([{taskId:'support',nodeId:'ROOT',instruction:'保存支持说明'},{taskId:'delivery',nodeId:'ROOT',instruction:'交付两个能力',sharedContract:'原修复接口：输入使用患者编号。',dependsOn:['support']}],
    {incremental:true,finalReviewOnly:true,objective:'原入口同时正确完成a和b',acceptanceCriteria:['app.mjs输出[6,8]']});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(parentCalls,1);assert.equal(spans.length,2);
  assert.ok(Math.max(...spans.map(s=>s.start))<Math.min(...spans.map(s=>s.end)),'actual child execution overlaps');
  assert.deepEqual(await check(root),[6,8]);
});
