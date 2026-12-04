import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

for(const cleanupFails of [false,true])test(`incremental synchronization preserves the primary failure and cleans the issued snapshot (${cleanupFails})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'sync-error-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 同步\n- Problem: 保存交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const issued=[],cleaned=[];
 const workspace={
  async prepare(id){issued.push(id);return {integrationPath:root,snapshotCommit:'base'};},
  async head(){return 'base';},async createWorker(){return root;},async removeWorker(){},
  async inspectChanges(){return {changedFiles:['result.txt'],violations:[]};},async commit(){return 'changed';},
  async integrate(){return {conflicts:[]};},async accept(){return {appliedFiles:['result.txt']};},
  async syncIntegration(){throw Object.assign(new Error('SYNC_PRIMARY: upstream snapshot unavailable'),{code:'SYNC_PRIMARY'});},
  async cleanup(state){cleaned.push(state.runId);if(cleanupFails)throw new Error('CLEANUP_SECONDARY');}
 };
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>({status:'completed',output:'已交付'})});
 const run=await coordinator.start([{taskId:'one',nodeId:'ROOT',instruction:'保存结果',writeSet:['result.txt']}],{incremental:true});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'failed');assert.match(done.error,/SYNC_PRIMARY/);assert.doesNotMatch(done.error,/path.*string/);
 assert.deepEqual(cleaned,issued.filter(id=>id.startsWith('sync-')));
 if(cleanupFails)assert.ok(done.events.some(e=>e.type==='snapshot_cleanup_failed'&&e.error==='CLEANUP_SECONDARY'));
});
