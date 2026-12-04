import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assignParallelDraftContexts, createParallelCodexCoordinator, deriveParallelContextKey} from './codex-coordinator.js';

const task = {taskId:'new-experiment',nodeId:'ROOT',title:'对照记忆方法',instruction:'完成新的对照实验',writeSet:['task-tree.md'],dependsOn:[]};
const oldContext = {contextKey:deriveParallelContextKey(task),threadId:'deepseek-old-core',nodeId:'ROOT',
  title:'实现长期记忆核心',preview:'旧任务修复义务',lastOutput:'旧任务完成',writeSet:['task-tree.md'],
  source:'parallel',generation:3,tokenUsage:{inputTokens:73000},updatedAt:'2026-11-10T01:00:00Z'};

for (const match of ['key','scope','title']) test(`new tasks never inherit an unrelated dialogue through ${match}`,()=>{
  const option={...oldContext,...(match==='scope'?{contextKey:'different'}:match==='title'?{contextKey:'different',writeSet:['elsewhere'],title:task.title}:{})};
  const [job]=assignParallelDraftContexts([{...task,contextKey:deriveParallelContextKey(task)}],[option]);
  assert.equal(job.contextThreadId,'');
  assert.equal(job.contextMatch,'new');
  assert.equal(job.contextResult||'','');
  assert.equal(job.contextLabel,task.title);
});

function mockWorkspace(root) {
  return {
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},
    async head(){return 'base';},async createWorker(){return root;},
    async inspectChanges(){return {changedFiles:[],violations:[]};},
    async commit(){return 'commit';},async integrate(){},async removeWorker(){},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},
    async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
}

for (const mode of ['default','selected','thread']) test(`persisted context lookup respects ${mode} session intent at actual dispatch`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'worker-session-isolation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 工作目标\n- Problem: 完成新任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const first=createParallelCodexCoordinator({projectRoot:root,workspace:mockWorkspace(root),startTurn:async()=>({status:'completed',threadId:oldContext.threadId,output:'旧任务完成'})});
  const old=await first.start([{...task,taskId:'old-core',title:oldContext.title,instruction:'实现旧的记忆核心'}]);
  assert.equal((await first.wait(old.id)).status,'accepted');await first.drain();
  const stored=JSON.parse(await readFile(path.join(root,'.task-tree-runs',old.id+'.json'),'utf8'));
  const contextKey=stored.jobs[0].contextKey;
  let dispatched;
  const second=createParallelCodexCoordinator({projectRoot:root,workspace:mockWorkspace(root),startTurn:async options=>{
    dispatched=options;
    return {status:'completed',threadId:'deepseek-new-task',output:'本轮新任务完成'};
  }});
  const request={...task,...(mode==='selected'?{contextPolicy:'selected',contextKey}:mode==='thread'?{contextThreadId:oldContext.threadId}:{})};
  const started=await second.start([request]);
  const done=await second.wait(started.id);await second.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(dispatched.threadId||'',mode==='default'?'':oldContext.threadId);
  assert.equal(dispatched.forkThreadId||'','');
  assert.doesNotMatch(dispatched.prompt,/旧任务修复义务/);
  assert.ok(stored.jobs[0].contextThreadId,'old agent remains stored and discoverable');
  assert.ok((await second.listAgents()).some(agent=>agent.origin.runId===old.id),'new tasks do not remove retained agent discovery');
});
