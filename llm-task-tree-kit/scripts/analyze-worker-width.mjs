import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';
import {analyzeCapability} from './analyze-capability-granularity.mjs';
import {summarizeParallel} from './analyze-node-granularity.mjs';

const sum=xs=>xs.reduce((n,x)=>n+(Number(x)||0),0);
export function analyzeWorkerWidth(raw){
  const cases=raw.cases.map(c=>{
    const turns=collectParallelTurnTimings(c.run,c.parallelRun);
    const models=[...new Set(turns.flatMap(({timing})=>[...(timing.rounds||[]),...(timing.summaryRequests||[])])
      .map(r=>r.model).filter(Boolean))];
    const modelMatched=models.length===1&&models[0]===raw.design.model;
    return {...c,tokens:accountParallelTokens(c.run,c.parallelRun),models,modelMatched,
      eligible:Boolean(c.eligible&&modelMatched)};
  });
  const analysis=analyzeCapability({...raw,cases});
  const referenceWidth=Math.min(...raw.design.widths);
  const widthPairs=cases.filter(c=>c.width>referenceWidth).map(c=>{
    const reference=cases.find(r=>r.width===referenceWidth&&r.family===c.family&&r.repeat===c.repeat);
    const eligible=raw.sourceUnchanged===true&&c.eligible&&reference?.eligible;
    return {candidate:c.id,reference:reference?.id||null,eligible:Boolean(eligible),
      speedup:eligible?reference.wallMs/c.wallMs:null,
      timeSavedFraction:eligible?1-c.wallMs/reference.wallMs:null,
      tokenRatio:eligible&&c.tokens.complete&&reference.tokens.complete?c.tokens.totalTokens/reference.tokens.totalTokens:null};
  });
  return {...analysis,schema:'worker-width-corrected/v1',
    widthPairs,
    measurement:'Offline recount of parent, worker, conflict resolution and the single final review; original observations unchanged.',
    samples:cases.map(c=>{
      const turns=collectParallelTurnTimings(c.run,c.parallelRun);
      const events=c.parallelRun?.events||[];
      const reviews=[...(c.run?.integrationTimings||[]),...events.filter(e=>e.type==='final_review_timing').map(e=>e.detail||e)]
        .filter(e=>e.role==='review'&&e.timing);
      const start=events.find(e=>e.type==='final_review_started');
      return {id:c.id,status:c.status,eligible:c.eligible,actualWorkers:c.actualWorkers,wallMs:c.wallMs,
        quality:c.quality,models:c.models,modelMatched:c.modelMatched,tokens:c.tokens,
        timeline:summarizeParallel(c.parallelRun).timeline,
        finalReviewCount:reviews.length,branchReviewCount:events.filter(e=>e.type==='worker_integration_timing'&&(e.detail||e).role==='review').length,
        beforeFinalReviewMs:start?Date.parse(start.at)-Date.parse(c.startedAt):null,
        finalReviewMs:sum(reviews.map(r=>r.timing.totalMs)),
        roles:turns.map(({role,timing})=>({role,totalMs:timing.totalMs,rounds:timing.rounds?.length||0,
          summaryRequests:timing.summaryRequests?.length||0,
          modelMs:sum((timing.rounds||[]).map(r=>r.totalMs)),
          hookCumulativeMs:sum((timing.hooks||[]).map(h=>h.durationMs)),
          ...accountParallelTokens({timing},null)})),
        error:c.error||c.run?.error||''};
    })};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const file=path.resolve(process.argv[2]);
  const original=await readFile(file);
  const raw=JSON.parse(original);
  if(!raw.finishedAt||raw.sourceUnchanged!==true)throw Error('Only a naturally finished, source-stable matrix may produce the final corrected report');
  const result=analyzeWorkerWidth(raw);
  result.source=file;
  result.sourceSha256=createHash('sha256').update(original).digest('hex');
  result.analysisHashes=Object.fromEntries(await Promise.all(['analyze-worker-width.mjs','parallel-token-accounting.mjs','analyze-capability-granularity.mjs'].map(async name=>
    [name,createHash('sha256').update(await readFile(path.join(import.meta.dirname,name))).digest('hex')])));
  const output=file.replace(/\.json$/,'.corrected.analysis.json');
  await writeFile(output,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({output,counts:result.counts,groups:result.groups.map(g=>({width:g.width,successes:g.successes,
    medianSeconds:g.qualifiedWallMedianMs/1000,tokens:g.qualifiedTokenMedian,missingTokenSamples:g.missingTokenSamples})),pairs:result.pairs,frontier:result.frontier},null,2));
}
