import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';
import {summarizeParallel,summarizeTiming} from './analyze-node-granularity.mjs';

export function compareCompletedPairs(cases) {
  const pairs=[];
  for(const candidate of cases.filter(c=>c.width>1)) {
    const baseline=cases.find(c=>c.width===1&&c.family===candidate.family&&c.repeat===candidate.repeat);
    const eligible=c=>c?.finishedAt&&c.eligible&&c.modelMatched;
    if(!eligible(candidate)||!eligible(baseline))continue;
    const usageComplete=candidate.tokens?.complete&&baseline.tokens?.complete;
    pairs.push({family:candidate.family,repeat:candidate.repeat,width:candidate.width,
      baselineId:baseline.id,candidateId:candidate.id,baselineMs:baseline.wallMs,candidateMs:candidate.wallMs,
      speedup:baseline.wallMs/candidate.wallMs,timeSavedPercent:100*(1-candidate.wallMs/baseline.wallMs),
      tokenSavedPercent:usageComplete?100*(1-candidate.tokens.totalTokens/baseline.tokens.totalTokens):null,
      tokenRatio:usageComplete?candidate.tokens.totalTokens/baseline.tokens.totalTokens:null,
      usageComplete:Boolean(usageComplete),bothImproved:Boolean(usageComplete&&candidate.wallMs<baseline.wallMs&&candidate.tokens.totalTokens<baseline.tokens.totalTokens)});
  }
  return pairs;
}

export function analyzeTreeHistoryParallel(data) {
  const samples=data.cases.map(c=>{
    const models=[...new Set(collectParallelTurnTimings(c.run,c.parallelRun).flatMap(({timing})=>
      [...(timing.rounds||[]),...(timing.summaryRequests||[])].map(r=>r.model||r.attempts?.find(a=>a.status===200)?.model).filter(Boolean)))];
    return {...c,models,modelMatched:models.length===1&&models[0]===data.design.model,tokens:accountParallelTokens(c.run,c.parallelRun)};
  });
  return {schema:'tree-history-parallel-analysis/v1',at:new Date().toISOString(),design:data.design,
    finished: samples.filter(c=>c.finishedAt).length,planned:data.design.families.length*data.design.widths.length*data.design.repeats,
    pairs:compareCompletedPairs(samples),samples:samples.map(c=>({id:c.id,family:c.family,repeat:c.repeat,width:c.width,
      actualWorkers:c.actualWorkers,status:c.status,finishedAt:c.finishedAt,wallMs:c.wallMs,eligible:c.eligible,
      quality:c.quality,modelMatched:c.modelMatched,models:c.models,error:c.error||c.run?.error,
      tokens:c.tokens,parent:summarizeTiming(c.run?.timing),
      parentChecks:(c.run?.integrationTimings||[]).map(t=>({role:t.role,...summarizeTiming(t.timing)})),
      ...summarizeParallel(c.parallelRun)})),
    limitation:'同模型、同题、同重复且通过产物验收才比较。失败保留；缺usage不算省token。设置共载且预设模块分工，小样本不能当普遍收益、自动规划质量或确定生产阈值。'};
}

if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href) {
  const source=path.resolve(process.argv[2]||path.join(import.meta.dirname,'../docs/tree-history-parallel-20261012.json'));
  const result=analyzeTreeHistoryParallel(JSON.parse(await readFile(source,'utf8')));
  const output=source.replace('.json','-analysis.json');
  await writeFile(output,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({output,finished:result.finished,pairs:result.pairs,samples:result.samples.map(c=>({id:c.id,status:c.status,eligible:c.eligible,wallMs:c.wallMs,tokens:c.tokens}))},null,2));
}
