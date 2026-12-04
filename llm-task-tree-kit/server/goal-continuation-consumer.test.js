import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
const tree='# LLM Task Graph\n## ROOT - 同步\n- Problem: 最新要求是同步入口产生真实任务\n## A - 实现\n- CurrentResult: 待验证\n# GraphState\n- Current: A\n- Next: A\n# Edges\n';
const completed=evidence=>({status:'completed',output:evidence,structuredOutput:JSON.stringify({event:'completed',evidence})});
for(const kind of ['core-unfinished','external','out-of-scope','achieved'])test(`real finish consumer routes ${kind} by goal impact`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'goal-consumer-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);await writeFile(path.join(root,'result.txt'),'pending');
  let reviews=0,repairs=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    reviews++;assert.match(options.prompt,/用户目标：同步入口产生真实任务/);
    const actual=await readFile(path.join(options.cwd,'result.txt'),'utf8');
    if(kind==='external')return {status:'completed',output:JSON.stringify({verdict:'blocked',goalSatisfied:false,blockedBy:'external-prerequisite',reason:'核心验证依赖尚未授权的真人输入',evidence:['已核对真实采集入口，没有授权参与者']})};
    if(kind==='core-unfinished'&&actual!=='verified')return {status:'completed',output:JSON.stringify({verdict:'failed',goalSatisfied:false,reason:'最新同步目标尚未验证',evidence:['result.txt=pending'],issues:[{id:'sync',problem:'同步入口未验证',files:['result.txt'],acceptanceCriteria:'实际验证后写入verified'}]})};
    return {status:'completed',output:JSON.stringify({verdict:'pass',goalSatisfied:true,reason:'最新同步入口目标已由实际结果验证',evidence:['result.txt=verified'],...(kind==='out-of-scope'?{advisories:[{id:'old',problem:'历史14项不在本次同步修复范围'}]}:{})})};
  },repairTurn:async options=>{
    repairs++;
    if(kind==='external'){
      const evidence='已调查授权入口及合法替代，仍缺必要真人输入，不能合成；保留候选，取得授权后续验';
      return {status:'completed',recoveryVerified:true,output:evidence,structuredOutput:JSON.stringify({event:'blocked',evidence})};
    }
    assert.equal(kind,'core-unfinished');await writeFile(path.join(options.cwd,'result.txt'),'verified');return completed('实际验证通过，result.txt=verified');
  }});
  const state=await executor.prepare(`goal-${kind}`);
  await writeFile(path.join(state.workerPath,'result.txt'),['out-of-scope','achieved'].includes(kind)?'verified':'pending');
  if(kind==='external'){
    let retained;
    await assert.rejects(executor.finish(state,{status:'completed',nodeId:'A',objective:'同步入口产生真实任务'}),error=>{
      assert.equal(error.failureCategory,'review-blocked');assert.equal(error.review.verdict,'blocked');assert.match(error.review.reason,/真人|授权/);
      assert.equal(error.review.recoveryVerified,true);retained=error.workspacePath;return true;
    });
    assert.equal(repairs,1);assert.equal(await readFile(path.join(retained,'result.txt'),'utf8'),'pending');return;
  }
  const receipt=await executor.finish(state,{status:'completed',nodeId:'A',objective:'同步入口产生真实任务'});
  assert.equal(receipt.review.goalSatisfied,true);assert.equal(receipt.review.verdict,'pass');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'verified');
  assert.equal(repairs,kind==='core-unfinished'?1:0);assert.equal(reviews,kind==='core-unfinished'?2:1);
  if(kind==='out-of-scope')assert.equal(receipt.review.advisories[0].id,'old');
});
