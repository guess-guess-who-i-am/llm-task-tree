import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
const exec=promisify(execFile),delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn){const deadline=Date.now()+5000;while(!fn()&&Date.now()<deadline)await delay(5);assert.ok(fn(),'expected live transition did not occur');}

test('live coordination adds the missing original entry owner, pipelines its input and delivers through real Git',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'supervision-real-git-'));
 const tempRoot=await mkdtemp(path.join(os.tmpdir(),'supervision-real-state-'));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
 const git=args=>exec('git',args,{cwd:root});
 await git(['init']);await git(['config','user.name','Supervision Test']);await git(['config','user.email','test@example.invalid']);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 用户原入口\n- Problem: 在原入口得到当前多维结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'app.mjs'),'console.log(JSON.stringify({kind:"life",score:Number(process.argv[2])}));\n');
 await git(['add','.']);await git(['commit','-m','initial entry']);
 let deliveryStarted=false,reviews=0;const intervals={};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,
  workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
  supervisorTurn:async options=>{
   await options.toolHandler('task_tree_supervision_inspect',{taskIds:['evidence','inputs']});
   await options.toolHandler('task_tree_coordinate',{reason:'两个支持任务没有覆盖原入口，补齐真正交付负责人',
    messages:[{taskId:'evidence',key:'stop-polishing',content:'保存适用字段依据交给delivery，不再重复排版。'}],
    jobs:[{taskId:'delivery',nodeId:'ROOT',title:'原入口实际交付',instruction:'消费evidence任务的evidence.md，在已有app.mjs按输入输出当前多维结果并运行入口验证',writeSet:['app.mjs'],dependsOn:['evidence','inputs'],inputPaths:['evidence.md'],
     deliverables:[{path:'app.mjs',mode:'update'}],acceptanceCriteria:['app.mjs对2和-3输出不同的current多维结果']}]
   });return {status:'completed',output:'补齐入口职责并指导资料交付'};
  },startTurn:async options=>{
   const taskId=['evidence','inputs','delivery'].find(id=>options.prompt.includes(`Task id: ${id}`));
   assert.ok(taskId,options.prompt.slice(0,100));intervals[taskId]={start:Date.now()};
   if(taskId==='evidence'){
    await options.toolHandler('task_tree_peer_exchange',{resume:'已核查本夹具字段依据；当前分工没有原入口交付负责人'});
    options.onNotification({method:'tool/completed',params:{toolCallId:'checkpoint',toolName:'task_tree_peer_exchange',result:{ok:true}}});
    let received=false;const deadline=Date.now()+5000;
    while(!received&&Date.now()<deadline){received=JSON.stringify(await options.beforeModelRequest()).includes('不再重复排版');if(!received)await delay(5);}
    assert.ok(received,'evidence worker receives actual queued guidance');
    await writeFile(path.join(options.cwd,'evidence.md'),'已验证：本工程夹具以输入值表示效价，以绝对值表示唤醒。不是临床效度声明。\n');
   }
   if(taskId==='inputs'){await waitFor(()=>deliveryStarted);await writeFile(path.join(options.cwd,'inputs.md'),'正数和负数均为本工程夹具的合法输入。\n');}
   if(taskId==='delivery'){
    deliveryStarted=true;
    assert.match(await readFile(path.join(options.cwd,'evidence.md'),'utf8'),/已验证/);
    await writeFile(path.join(options.cwd,'app.mjs'),'const v=Number(process.argv[2]);console.log(JSON.stringify({kind:"current",valence:v,arousal:Math.abs(v)}));\n');
    const {stdout}=await exec(process.execPath,['app.mjs','2'],{cwd:options.cwd});assert.deepEqual(JSON.parse(stdout),{kind:'current',valence:2,arousal:2});
   }
   intervals[taskId].end=Date.now();return {status:'completed',output:`${taskId}实际交付`};
  },reviewTurn:async options=>{
   reviews++;
   for(const value of [2,-3]){const {stdout}=await exec(process.execPath,['app.mjs',String(value)],{cwd:options.cwd});assert.deepEqual(JSON.parse(stdout),{kind:'current',valence:value,arousal:Math.abs(value)});}
   return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'真实原入口对变化输入正确'})};
  }});
 const run=await coordinator.start([
  {taskId:'evidence',nodeId:'ROOT',instruction:'核查并保存本夹具字段依据，不能替代原入口交付',deliverables:[{path:'evidence.md',mode:'update'}],writeSet:['evidence.md'],dependsOn:[]},
  {taskId:'inputs',nodeId:'ROOT',instruction:'核查正负输入，不能代替生成结果',deliverables:[{path:'inputs.md',mode:'update'}],writeSet:['inputs.md'],dependsOn:[]}
 ],{objective:'原app.mjs入口按不同输入返回当前多维结果',finalReviewOnly:true});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(reviews,1);
 assert.deepEqual(done.jobs.find(job=>job.taskId==='delivery').dependsOn,['evidence'],'supervisor additions audit unsupported edges without discarding real artifact inputs');
 assert.ok(intervals.delivery.start<intervals.inputs.end&&intervals.inputs.start<intervals.delivery.end,'delivery overlaps unfinished independent work');
 for(const value of [2,-3]){const {stdout}=await exec(process.execPath,['app.mjs',String(value)],{cwd:root});assert.deepEqual(JSON.parse(stdout),{kind:'current',valence:value,arousal:Math.abs(value)});}
 assert.ok(done.result.appliedFiles.includes('app.mjs'));
 console.log(JSON.stringify({kind:'real-git-supervision-overlap',intervals,reviews,appliedFiles:done.result.appliedFiles}));
});
