import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

test('a live repair is visible in progress, detail and original agent history without changing original jobs',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-visible-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'repair-visible-workers-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 修复输出\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let ready,release,checks=0;
  const arrived=new Promise(r=>ready=r),gate=new Promise(r=>release=r);t.after(()=>release());
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'wrong');return {status:'completed',output:'已有成果'};},
    reviewTurn:async()=>({status:'completed',output:JSON.stringify(++checks===1?{verdict:'failed',reason:'内容错误',issues:[{id:'R',problem:'应输出正确结果',files:['result.txt']}]}:{verdict:'pass',reason:'内容正确'})}),
    repairTurn:async options=>{
      options.onNotification({method:'item/updated',params:{item:{type:'agentMessage',delta:'正在定位 result.txt 的错误'}}});
      options.onNotification({method:'tool/started',params:{toolCallId:'read-result',toolName:'read_file'}});
      ready();await gate;
      await writeFile(path.join(options.cwd,'result.txt'),'fixed');
      options.onNotification({method:'tool/completed',params:{toolCallId:'read-result',toolName:'read_file',result:{ok:true}}});
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'result.txt 已修复并验证'})};
    }});
  const started=await coordinator.start([{taskId:'a',title:'原执行者',nodeId:'ROOT',instruction:'写 result.txt',writeSet:['result.txt']}],{incremental:false,finalReviewOnly:true,objective:'输出正确结果'});
  const donePromise=coordinator.wait(started.id);
  await arrived;
  try{
    const progress=await coordinator.snapshot(started.id,{view:'progress'});
    assert.equal(progress.jobs.length,1);assert.equal(progress.jobs[0].status,'completed');
    assert.equal(progress.repairJobs.length,1);
    const repair=progress.repairJobs[0];
    assert.equal(repair.sourceTaskId,'a');assert.equal(repair.role,'repair');assert.equal(repair.status,'running');
    assert.ok(repair.startedAt);assert.deepEqual(repair.activeTools,{'read-result':'read_file'});
    assert.equal(repair.controls.canMessage,false);assert.equal(repair.liveOutput,undefined,'progress does not copy transcripts');
    const detail=await coordinator.getJob(started.id,repair.taskId);
    assert.match(detail.job.liveOutput,/正在定位/);assert.match(detail.job.instruction,/应输出正确结果/);
    const agents=await coordinator.listAgents();
    assert.equal(agents.length,1);assert.equal(agents[0].taskId,repair.taskId);
    const history=await coordinator.readAgent(agents[0].agentId);
    assert.equal(history.turns.length,2);assert.equal(history.turns.at(-1).sourceTaskId,'a');
  }finally{release();}
  const done=await donePromise;await coordinator.drain();
  assert.equal(done.status,'accepted');assert.equal(done.repairJobs[0].status,'completed');assert.ok(done.repairJobs[0].finishedAt);
  assert.equal(done.repairJobs[0].output,undefined,'public repair cards do not duplicate retained reports');
  const restarted=createParallelCodexCoordinator({projectRoot:root});
  const restoredAgents=await restarted.listAgents();assert.equal(restoredAgents.length,1);
  const restored=await restarted.readAgent(restoredAgents[0].agentId);
  assert.equal(restored.turns.length,2);assert.equal(restored.turns.at(-1).report,'result.txt 已修复并验证');
  const latest=await restarted.agentTool('agent_read',{agentId:restoredAgents[0].agentId,detail:'latest'});
  assert.equal(latest.report,'result.txt 已修复并验证');
  await assert.rejects(restarted.messageAgent({agentId:restoredAgents[0].agentId,content:'指导',clientMessageId:'no-misroute'}),{code:'AGENT_READ_ONLY'});
});
