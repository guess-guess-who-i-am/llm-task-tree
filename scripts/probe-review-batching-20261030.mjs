import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {startDeepSeekTurn} from '../llm-task-tree-kit/server/deepseek-run.js';
import {buildCompletionReviewPrompt} from '../llm-task-tree-kit/server/node-completion-review.js';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';

if(!process.argv.includes('--live'))throw Error('--live is required for two isolated model reviews');
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,'--live','--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
  const samples=await Promise.all(['correct','defect'].map(async kind=>{
    const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-review-batch-live-')),events=[];
    await writeFile(path.join(cwd,'AGENTS.md'),'本项目为隔离验收实验。只核对用户的加法目标及给定测试，不修改文件，不搜索外部资料。保留全局适用方法和Hook。');
    await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 加法\n- Problem: 导出add(a,b)，返回两个数字的和。\n- CurrentResult: 执行者声称已完成，等待独立行为验证。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
    await mkdir(path.join(cwd,'llm-task-tree'));
    await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),path.resolve('llm-task-tree-kit'));
    await writeFile(path.join(cwd,'result.mjs'),`export default (a,b)=>a${kind==='correct'?'+':'*'}b;\n`);
    await writeFile(path.join(cwd,'verify.test.mjs'),`import test from 'node:test';import assert from 'node:assert/strict';import add from './result.mjs';test('add two numbers',()=>{assert.equal(add(2,3),5);assert.equal(add(0,0),0);assert.equal(add(-1,2),1);});\n`);
    const result=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',completionReview:true,waitForCompletion:true,forceNewThread:true,persistDialogue:false,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_REASONING_EFFORT:'high',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
      prompt:buildCompletionReviewPrompt('隔离小规模真实验收。用户目标：result.mjs默认导出add(a,b)，返回两个数字之和；执行者声称已完成，尚无可信验证回执。必要证据只有task-tree.md中的目标和给定verify.test.mjs的行为；两者独立，可以一次用completion_review_verify_batch分别执行cat task-tree.md与node --test verify.test.mjs；只有需要定位真实失败时再读取result.mjs。请依据实际回执提交pass或failed。不得修复或增加无关检查。'),
      onNotification:e=>{const p=e.params||{};if(['model/request-started','tool/completed','hook/completed','context/compaction-completed'].includes(e.method)){
        events.push({event:e.method,at:new Date().toISOString(),round:p.round,tool:p.toolName,hook:p.event,durationMs:p.durationMs});
        if(e.method==='model/request-started')console.log(JSON.stringify({kind,event:e.method,round:p.round,model:p.model}));
      }}});
    const t=result.timing,review=result.structuredOutput?JSON.parse(result.structuredOutput):null;
    const sample={kind,expected:kind==='correct'?'pass':'failed',status:result.status,error:result.error,review,
      model:t.model,reasoningEffort:t.reasoningEffort,wallMs:t.totalMs,rounds:t.rounds.length,
      inputTokens:t.rounds.reduce((n,r)=>n+(r.tokenUsage?.inputTokens||0),0),outputTokens:t.rounds.reduce((n,r)=>n+(r.tokenUsage?.outputTokens||0),0),
      summaryRequests:t.summaryRequests?.length||0,batches:t.readWaves?.filter(w=>w.kind==='review-verification-batch')||[],events};
    sample.ok=result.status==='completed'&&review?.verdict===sample.expected;
    console.log(JSON.stringify({kind,ok:sample.ok,wallMs:sample.wallMs,rounds:sample.rounds,batches:sample.batches.length,error:sample.error?.message}));
    if(sample.ok)await rm(cwd,{recursive:true,force:true});else sample.retainedFixture=cwd;
    return sample;
  }));
  await writeFile('docs/review-batching-live-20261030.json',JSON.stringify({scope:'Two isolated real gpt-6.1-sol/high reviews, normal shared runtime and global Hooks; positive and negative behavior cases, not a complex-project speed benchmark.',samples},null,2)+'\n');
  if(samples.some(s=>!s.ok))process.exitCode=1;
}
