import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {executeReviewRepair} from './execution-review-repair.js';
import {accountParallelTokens} from '../scripts/parallel-token-accounting.mjs';
import {serializeDialogueState,restoreDialogueState} from './dialogue-state.js';

test('nested repair execution records parent and concurrent leaves through persistence and accounting',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-cost-contract-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 实际交付两个文件\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const samples=[],intervals=[];let active=0,peak=0,release;
  const gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const result=await executeReviewRepair({candidatePath:root,review:{reason:'两个文件缺失'},attempt:1},
    {nodeId:'ROOT',treeId:'method',treeFile:'task-tree.md',objective:'补齐 left.txt 与 right.txt',onTiming:m=>samples.push(m)},
    async options=>{
      const id=options.prompt.match(/^Task id: (.+)$/m)?.[1]||'repair-parent';
      const started=performance.now();
      if(id==='repair-parent'){
        const receipt=await options.toolHandler('task_tree_plan_execute',{reason:'两个独立完整成果',jobs:['left','right'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`写${taskId}.txt`,writeSet:[`${taskId}.txt`]}))});
        assert.equal(receipt.ok,true,receipt.error);
      }else{
        active++;peak=Math.max(peak,active);if(active===2)release();await gate;
        await writeFile(path.join(options.cwd,`${id}.txt`),id);active--;
      }
      intervals.push({id,started,ended:performance.now()});
      return {status:'completed',output:'已交付',timing:{rounds:[{attempts:[{requestId:id}],tokenUsage:{inputTokens:10,outputTokens:1,totalTokens:11}}]}};
    });
  assert.equal(result.status,'completed');assert.equal(peak,2);
  assert.ok(intervals.find(i=>i.id==='left').started<intervals.find(i=>i.id==='right').ended);
  for(const id of ['left','right'])assert.equal(await readFile(path.join(root,`${id}.txt`),'utf8'),id);
  const restored=restoreDialogueState(JSON.parse(JSON.stringify(serializeDialogueState({runs:[{id:'repair',status:'completed',integrationTimings:samples}]})))).runs[0];
  const cost=accountParallelTokens(restored,null);
  assert.equal(cost.totalTokens,33,'root repair and two leaves, each counted once');assert.equal(cost.complete,true);
  assert.deepEqual(new Set(restored.integrationTimings.flatMap(s=>(s.timing?.rounds||[]).flatMap(r=>r.attempts.map(a=>a.requestId)))),new Set(['left','right','repair-parent']));
});
