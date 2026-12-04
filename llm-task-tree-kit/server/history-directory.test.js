import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {contextStorageSnapshot} from './shared-context-storage.js';

test('new delegation retains old goals and reusable agents without expanding unrelated branch context',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'history-directory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 用户目标\n- Problem: 完成用户要求\n- Metrics: 交付有效结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const runs=path.join(root,'.task-tree-runs');await mkdir(runs);
 const old={id:'retained-run',status:'accepted',sourceTree:{path:'task-tree.md'},goal:{immediate:'历史目标',stageNodeId:'ROOT'},jobs:[{taskId:'retained',nodeId:'ROOT',status:'completed',contextKey:'retained-key',threadId:'retained-thread',instruction:'历史责任',output:'真实历史结果',branchContext:'UNNEEDED_CONTEXT_BODY'}]};
 const {value}=contextStorageSnapshot(old); // Intentionally absent blobs: the directory has no need to read them.
 await writeFile(path.join(runs,'retained-run.json'),JSON.stringify(value));
 await writeFile(path.join(runs,'corrupt-unrelated.json'),'{');
 const coordinator=createParallelCodexCoordinator({projectRoot:root,
  startTurn:async()=>assert.fail('directory test must not invoke a model'),
  workspace:{prepare:async()=>{throw Error('fixture stops before business work');}}});
 t.after(()=>coordinator.stopActive());
 const run=await coordinator.start([{taskId:'new',nodeId:'ROOT',instruction:'当前独立责任'}],{objective:'本轮目标',nodeId:'ROOT'});
 assert.ok(run.contextOptions.some(option=>option.threadId==='retained-thread'));
 assert.ok(run.goal.history.some(item=>item.runId==='retained-run'&&item.immediate==='历史目标'));
 const done=await coordinator.wait(run.id);assert.equal(done.status,'failed');await coordinator.drain();
});
