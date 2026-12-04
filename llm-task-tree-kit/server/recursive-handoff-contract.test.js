import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {materializeParallelBranches} from './parallel-branch-tree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'recursive-handoff-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完整交付\n- Problem: 递归后仍遵守接口并完成交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const global='所有输出使用 UTF-8';
  const jobs=[
    {taskId:'parent',sharedContract:global},
    {taskId:'parent.child',parentTaskId:'parent',sharedContract:global+'\n父分支发现：记录用竖线分隔'},
    {taskId:'parent.child.leaf',parentTaskId:'parent.child',sharedContract:global+'\n父分支发现：记录用竖线分隔\n子分支发现：空值写成 NA'}
  ].map(job=>({...job,nodeId:'ROOT',title:job.taskId,instruction:'按指定接口保存实际交付物',dependsOn:[],writeSet:[],inputPaths:['requirements/'],acceptanceCriteria:['交付物遵守接口']}));
  return {root,run:{id:'handoff',objective:'完整交付',sourceTree:{id:'method',path:'task-tree.md'},sharedContract:global,jobs}};
}

test('three-level persisted tasks and plan retain the same effective contracts and ancestry as live workers',async t=>{
  const {root,run}=await fixture(t);
  await materializeParallelBranches(root,run);
  const plan=JSON.parse(await readFile(path.join(root,run.branchTree.planPath),'utf8'));
  for(const job of run.jobs){
    const task=JSON.parse(await readFile(path.join(root,job.taskFile),'utf8'));
    assert.equal(task.sharedContract,job.sharedContract,`task contract: ${job.taskId}`);
    assert.equal(task.parentTaskId,job.parentTaskId,`task ancestry: ${job.taskId}`);
    const saved=plan.jobs.find(item=>item.taskId===job.taskId);
    assert.equal(saved.sharedContract,job.sharedContract,`plan contract: ${job.taskId}`);
    assert.equal(saved.parentTaskId,job.parentTaskId,`plan ancestry: ${job.taskId}`);
  }
});

test('branch tree shows actual recursive parent edges without inventing execution dependencies',async t=>{
  const {root,run}=await fixture(t);
  await materializeParallelBranches(root,run);
  const tree=await readFile(path.join(root,run.branchTree.path),'utf8');
  for(const [i,job] of run.jobs.entries()){
    const parent=run.jobs.find(item=>item.taskId===job.parentTaskId);
    const expected=parent?.executionNodeId||'P_handoff';
    assert.ok(tree.includes(`## EP${i} - 分支\n- Endpoints: ${expected}, ${job.executionNodeId}\n`));
    assert.deepEqual(job.dependsOn,[],'parent display must not make children wait for their delegated parent');
  }
});

test('selective append preserves unrelated task contents and contracts need not be present',async t=>{
  const {root,run}=await fixture(t);
  delete run.sharedContract;
  for(const job of run.jobs)delete job.sharedContract;
  await materializeParallelBranches(root,run);
  const untouched=path.join(root,run.jobs[0].taskFile);
  const marker=(await readFile(untouched,'utf8'))+'\n';
  await writeFile(untouched,marker);
  await materializeParallelBranches(root,run,[run.jobs[2]]);
  assert.equal(await readFile(untouched,'utf8'),marker);
  const task=JSON.parse(await readFile(path.join(root,run.jobs[2].taskFile),'utf8'));
  assert.equal(Object.hasOwn(task,'sharedContract'),false);
});

test('selectively updating a descendant does not drop unrelated persisted context references',async t=>{
  const {root,run}=await fixture(t);
  run.jobs[0].branchContext='父分支所需的独立现有输入';
  await materializeParallelBranches(root,run);
  const before=JSON.parse(await readFile(path.join(root,run.branchTree.planPath),'utf8'));
  await materializeParallelBranches(root,run,[run.jobs[2]]);
  const after=JSON.parse(await readFile(path.join(root,run.branchTree.planPath),'utf8'));
  assert.deepEqual(after.jobs[0].branchContextFiles,before.jobs[0].branchContextFiles);
  assert.ok(after.jobs[0].branchContextFiles.length);
});

test('real Git three-level delegation delivers from persisted local contracts, with one final review', {timeout:45000}, async t=>{
  const {root}=await fixture(t);
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'recursive-handoff-state-'));
  t.after(()=>rm(tempRoot,{recursive:true,force:true}));
  const calls=[];let reviews=0;
  const product=file=>({path:file,mode:'update'});
  const job=(id,file,instruction,extra={})=>({taskId:id,title:id,instruction,writeSet:[file],deliverables:[product(file)],dependsOn:[],...extra});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
      const taskFile=options.prompt.match(/^Branch subtree: (.+)\.md$/m)?.[1]+'.task.json';
      const task=JSON.parse(await readFile(path.join(options.cwd,taskFile),'utf8'));
      assert.ok(options.prompt.includes(task.sharedContract),'on-demand task agrees with the immediate prompt');
      if(id==='parent'){
        await options.toolHandler('task_tree_split_work',{reason:'发现两份独立产品，避免重复实现',sharedContract:'记录用竖线分隔',jobs:[
          job('records','records.txt','实现记录导出及独立质量统计', {sharedContract:'空值写成 NA'}),
          job('index','index.txt','生成独立索引文件')
        ]});
      }else if(id==='parent.records'){
        assert.match(task.sharedContract,/空值写成 NA/);
        await options.toolHandler('task_tree_split_work',{reason:'实际数据导出与独立计数可同时交付',sharedContract:'列顺序为姓名、备注',jobs:[
          job('data','records.txt','生成最终数据文件：姓名甲，备注为空'),
          job('count','count.txt','生成独立质量统计，空值计数为1')
        ]});
      }else if(id==='parent.records.data'){
        for(const value of ['UTF-8','记录用竖线分隔','空值写成 NA','列顺序为姓名、备注'])assert.ok(task.sharedContract.includes(value),value);
        assert.equal(task.parentTaskId,'parent.records');
        const separator=task.sharedContract.includes('竖线')?'|':',';
        const empty=task.sharedContract.includes('空值写成 NA')?'NA':'';
        await writeFile(path.join(options.cwd,'records.txt'),['甲',empty].join(separator)+'\n');
      }else if(id==='parent.records.count')await writeFile(path.join(options.cwd,'count.txt'),'1\n');
      else if(id==='parent.index'){
        assert.ok(!task.sharedContract.includes('空值写成 NA'),'local record contract must not leak into independent sibling');
        await writeFile(path.join(options.cwd,'index.txt'),'records\n');
      }else assert.fail(id);
      return {status:'completed',output:'指定实际交付物已保存'};
    },reviewTurn:async options=>{
      reviews++;
      assert.equal(await readFile(path.join(options.cwd,'records.txt'),'utf8'),'甲|NA\n');
      assert.equal(await readFile(path.join(options.cwd,'count.txt'),'utf8'),'1\n');
      assert.equal(await readFile(path.join(options.cwd,'index.txt'),'utf8'),'records\n');
      return {status:'completed',output:'{"verdict":"pass","reason":"三份真实交付已核验"}'};
    }
  });
  const started=await coordinator.start([job('parent','records.txt','交付完整记录、独立统计和索引',{nodeId:'ROOT'})],{incremental:true,finalReviewOnly:true,sharedContract:'所有输出使用 UTF-8'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(reviews,1);
  assert.deepEqual(calls.sort(),['parent','parent.index','parent.records','parent.records.count','parent.records.data'].sort());
  assert.equal(await readFile(path.join(root,'records.txt'),'utf8'),'甲|NA\n');
});

test('starting and appending keep global and per-job interface additions together',async t=>{
  const {root}=await fixture(t);
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'local-contract-state-'));
  t.after(()=>rm(tempRoot,{recursive:true,force:true}));
  let release,entered;const waiting=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
  t.after(()=>release());
  const observed=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    observed.push(options.prompt);
    if(id==='a'){entered();await waiting;}
    return {status:'completed',output:'已完成本支任务'};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"接口传递测试"}'})});
  const make=id=>({taskId:id,nodeId:'ROOT',instruction:`完成${id}的独立任务`,writeSet:[],dependsOn:[],sharedContract:`${id}的局部接口`});
  const run=await coordinator.start([make('a')],{incremental:true,finalReviewOnly:true,sharedContract:'全局接口'});
  const finish=coordinator.wait(run.id);await started;
  try {await coordinator.append(run.id,{jobs:[make('b')]});}finally{release();}
  await finish;await coordinator.drain();
  assert.equal(observed.length,2);
  for(const [i,id] of ['a','b'].entries()){
    assert.ok(observed[i].includes('全局接口'));
    assert.ok(observed[i].includes(`${id}的局部接口`),`${id} must retain per-job contract`);
  }
});
