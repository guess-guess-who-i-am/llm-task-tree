import {readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {collectParallelTurnTimings,accountParallelTokens} from './parallel-token-accounting.mjs';
import {summarizeTiming,summarizeParallel} from './analyze-node-granularity.mjs';
const file=path.resolve(process.argv[2]||'docs/tree-history-parallel-hookfix-20261012.json');
do {
const data=JSON.parse(await readFile(file,'utf8'));
const samples=data.cases.map(c=>{
  const turns=collectParallelTurnTimings(c.run,c.parallelRun);
  const roles=turns.map(({role,timing})=>({role,...summarizeTiming(timing),
    ...(!Array.isArray(timing.hooks)?{hookMs:null,startupHookMs:null}:{}),
    ...(!Array.isArray(timing.tools)?{localToolsMs:null,delegationMs:null}:{}),
    tokens:accountParallelTokens({timing},null)}));
  const models=[...new Set(turns.flatMap(({timing})=>[...(timing.rounds||[]),...(timing.summaryRequests||[])].map(r=>r.model).filter(Boolean)))];
  return {id:c.id,family:c.family,width:c.width,repeat:c.repeat,status:c.status,
    finishedAt:c.finishedAt||null,wallMs:c.wallMs||null,
    elapsedSoFarMs:c.finishedAt?null:Date.now()-Date.parse(c.startedAt),
    actualWorkers:c.actualWorkers||c.run?.parallel?.jobs?.length||null,
    observedAgentTurns:roles.length,models,
    eligible:Boolean(c.eligible)&&models.length===1&&models[0]===data.design.model,
    quality:c.quality||null,error:c.error||c.run?.error||'',
    tokens:accountParallelTokens(c.run,c.parallelRun),roles,...summarizeParallel(c.parallelRun)};
});
const pairs=[];
for(const s of samples.filter(s=>s.width>1&&s.eligible)){
  const baseline=samples.find(b=>b.family===s.family&&b.repeat===s.repeat&&b.width===1&&b.eligible);
  if(baseline)pairs.push({baseline:baseline.id,candidate:s.id,speedup:baseline.wallMs/s.wallMs,
    tokenRatio:baseline.tokens.complete&&s.tokens.complete?s.tokens.totalTokens/baseline.tokens.totalTokens:null});
}
const report={observedAt:new Date().toISOString(),source:file,design:data.design,
  finished:samples.filter(s=>s.finishedAt).length,planned:data.design.families.length*data.design.widths.length*data.design.repeats,
  allFinished:Boolean(data.finishedAt),pairs,samples,
  caveats:['One repeat and concurrent co-load: exploratory, not a universal granularity optimum.',
    'Time is measured end-to-end, including planning, reviews and merges, with polling resolution <=3s.',
    'Tokens add across agents; API attempts without reported usage remain unknown, not zero.',
    'Observed agent turns are instrumented executions, not simultaneously active agents.',
    'Per-role hook sums are work costs, not the sum used for parallel wall-clock comparison.']};
const output=file.replace(/\.json$/,'-analysis.json');
await writeFile(output,JSON.stringify(report,null,2)+'\n');
const seconds=ms=>Number.isFinite(ms)?(ms/1000).toFixed(2):'尚无完整计时';
const lines=['# Hook修复后：真实单节点并行复测','',
  `统计时间：${report.observedAt}。${report.finished}/${report.planned}组结束；模型${data.design.model}，窗口${data.design.contextWindowTokens}，6组共载。`,
  '','每组同样交付八个模块；独立测试覆盖接口、边界与输入不变。保留全局Hook、分支检查和Git合入。仅同题、同模型、同重复、完整合格的样本计算加速。',
  '','## 各组结果',''];
for(const s of samples){
  lines.push(`- ${s.id}：${s.status}；整体${seconds(s.wallMs)}秒${s.elapsedSoFarMs===null?'':`，已运行${seconds(s.elapsedSoFarMs)}秒`}；实际Worker ${s.actualWorkers??'尚未拆分'}；质量${s.quality?`${s.quality.passed}/${s.quality.total}`:'待最终验证'}；已报告token ${s.tokens.totalTokens.toLocaleString()}（输入${s.tokens.inputTokens.toLocaleString()}、输出${s.tokens.outputTokens.toLocaleString()}；${s.tokens.complete?'已记录轮次usage齐全':'尚不完整'}）。`);
  if(s.error)lines.push(`  失败：${s.error}`);
}
lines.push('','## 同题对照','');
if(!pairs.length)lines.push('尚无完整合格配对，不能判定并行提速。');
for(const p of pairs)lines.push(`- ${p.candidate} 对 ${p.baseline}：加速比 ${p.speedup.toFixed(3)}；token比例${p.tokenRatio===null?'未知':p.tokenRatio.toFixed(3)}。加速比大于1才更快，token比例小于1才更省。`);
lines.push('','## 各Agent分解','');
for(const s of samples){lines.push(`### ${s.id}`,'');for(const r of s.roles)lines.push(`- ${r.role}：总计${seconds(r.totalMs)}秒，Hook累计${seconds(r.hookMs)}秒，模型${seconds(r.modelMs)}秒，本地工具累计${seconds(r.localToolsMs)}秒，${r.rounds}轮；已报告token ${r.tokens.totalTokens.toLocaleString()}。`);lines.push('');}
lines.push('## 边界','',
  '这一批每条件一次，且六组同时共载，仅作探索性证据；不能从一次结果推出最优Worker数。父Agent等待子任务的时间包含在父耗时内，不与子Agent再次相加。正在运行的轮次不一定已写入计时，缺失usage也不等于免费。全部函数调用记录、模型响应头/流式计时、Git操作和分支检查重叠信息保存在对应analysis.json。');
await writeFile(file.replace(/\.json$/,'.zh.md'),lines.join('\n')+'\n');
console.log(JSON.stringify({output,finished:report.finished,planned:report.planned,pairs,samples:samples.map(s=>({id:s.id,status:s.status,wallMs:s.wallMs,elapsedSoFarMs:s.elapsedSoFarMs,workers:s.actualWorkers,quality:s.quality?.passed,tokens:s.tokens.totalTokens,usageComplete:s.tokens.complete}))},null,2));
if(!process.argv.includes('--watch')||report.allFinished)break;
await delay(30_000);
} while(true);
