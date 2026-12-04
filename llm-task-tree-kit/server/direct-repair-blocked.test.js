import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {executeReviewRepair} from './execution-review-repair.js';
import {runReviewRepairCycle} from './review-repair-cycle.js';

test('direct repair submits a structured blocker, preserves evidence and never reviews it as a fix',{timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'direct-repair-blocked-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 完成真实输入验证\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let checks=0,repairs=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:root,
    review:async()=>{checks++;return {verdict:'failed',reason:'缺真实输入',issues:[{id:'R',problem:'完成真实输入验证'}]};},
    repair:args=>executeReviewRepair(args,{nodeId:'ROOT',objective:'使用授权数据验证'},async options=>{
      repairs++;assert.deepEqual(options.outputSchema?.properties.event.enum,['completed','blocked']);
      await writeFile(path.join(options.cwd,'evidence.txt'),'已核实需权利人授权，尚未回复');
      return {status:'completed',recoveryVerified:true,structuredOutput:JSON.stringify({event:'blocked',evidence:'授权尚未回复，收到授权后继续原验证'})};
    })}),error=>error.review?.verdict==='blocked'&&/授权/.test(error.message));
  assert.equal(checks,1);assert.equal(repairs,1);assert.match(await readFile(path.join(root,'evidence.txt'),'utf8'),/尚未回复/);
});
