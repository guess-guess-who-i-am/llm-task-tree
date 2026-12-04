import {readFile,writeFile} from 'node:fs/promises';
import {audit} from './audit-review-efficiency.mjs';
import {parseCompletionReview} from '../server/node-completion-review.js';
const folder='docs/review-efficiency-20261013';
const a=await audit(),raw=JSON.parse(await readFile(`${folder}/results.json`,'utf8'));
let packet;try{packet=JSON.parse(await readFile(`${folder}/packet-results.json`,'utf8'))}catch{packet={cases:[]}};
const median=v=>{v=v.filter(Number.isFinite).sort((a,b)=>a-b);const n=v.length;return n?(v[Math.floor((n-1)/2)]+v[Math.floor(n/2)])/2:null;};
const roundsTokens=c=>c.timing?.rounds?.every(r=>r.tokenUsage)?c.timing.rounds.reduce((s,r)=>s+r.tokenUsage.totalTokens,0):null;
const baseline=a.rows.filter(c=>c.method==='full-agent');
const contaminated=new Set(['full-agent--false-tree','compact-agent--good-partial','compact-agent--unicode-defect','rubric--good-partial','rubric--unicode-defect','evidence-first--good-partial','evidence-first--unicode-defect','evidence-first--weakened-test','evidence-first--false-tree','content-cache--good-partial','content-cache--unicode-defect','delta-review--stale-receipt','delta-review--shared-contract','delta-review--weakened-test','batch-review--good-partial','batch-review--unicode-defect','pipeline-hybrid--weakened-test']);
const packetItems=c=>{
 if(c.batch)return c.items;
 let verdict;try{verdict=parseCompletionReview(c.finalOutput)}catch{}
 return c.ids.map(id=>{const expected=c.items?.find(i=>i.id===id)?.expected;return{id,expected,decision:verdict?.verdict,correct:c.status==='completed'&&c.unchanged&&verdict?.verdict===expected};});
};
const comparisons=['compact-agent','rubric',...(packet.cases.some(c=>!c.batch)?['packet']:[])].map(method=>{
 const rows=method==='packet'?packet.cases.filter(c=>!c.batch).map(c=>({id:c.id,fixtureId:c.ids[0],wallMs:c.wallMs,tokenUsage:roundsTokens(c),rounds:c.timing?.rounds?.length,semanticCorrect:packetItems(c)?.every(i=>i.correct)})):a.rows.filter(c=>c.method===method).map(c=>({...c,fixtureId:c.id.split('--')[1]}));
 const pairs=rows.map(c=>({candidate:c,baseline:baseline.find(b=>b.id==='full-agent--'+c.fixtureId)})).filter(p=>p.baseline?.semanticCorrect&&p.candidate.semanticCorrect&&!contaminated.has(p.baseline.id)&&!contaminated.has(p.candidate.id));
 return{method,allEnded:rows.length,allCorrect:rows.filter(c=>c.semanticCorrect).length,pairedValid:pairs.length,
  medianWallRatio:median(pairs.map(p=>p.candidate.wallMs/p.baseline.wallMs)),medianTokenRatio:median(pairs.map(p=>p.candidate.tokenUsage/p.baseline.tokenUsage)),
  pairs:pairs.map(p=>({id:p.candidate.fixtureId,baselineMs:p.baseline.wallMs,candidateMs:p.candidate.wallMs,baselineTokens:p.baseline.tokenUsage,candidateTokens:p.candidate.tokenUsage,baselineRounds:p.baseline.rounds,candidateRounds:p.candidate.rounds}))};
});
const points=raw.cases.flatMap(c=>c.timing?.rounds||[]).flatMap(r=>r.totalMs&&r.startedAt?[{at:Date.parse(r.startedAt),delta:1},{at:Date.parse(r.startedAt)+r.totalMs,delta:-1}]:[]).sort((a,b)=>a.at-b.at||a.delta-b.delta);
let active=0,maxActive=0;for(const p of points){active+=p.delta;maxActive=Math.max(maxActive,active);}
const pipeline=JSON.parse(await readFile(`${folder}/pipeline-results.json`,'utf8'));
const pipelineSummary=['barrier','pipeline','pipeline-reuse'].map(mode=>{const rows=pipeline.results.filter(c=>c.mode===mode);return{mode,repeats:rows.length,medianWallMs:median(rows.map(c=>c.wallMs)),medianTailMs:median(rows.map(c=>c.tailMs)),sharedExecutions:rows.map(c=>c.sharedExecutions)};});
const summary={observedAt:new Date().toISOString(),initialFinished:a.finished,initialPlanned:a.planned,maximumMeasuredModelConcurrency:maxActive,comparisons,pipelineSummary,
 packet:packet.cases.map(c=>({id:c.id,status:c.status,wallMs:c.wallMs,rawItems:c.items,items:packetItems(c),rounds:c.timing?.rounds?.length,totalTokens:roundsTokens(c),unchanged:c.unchanged,cacheTests:c.cacheTests})),
 excludedPairIds:[...contaminated],
 limitations:['Different arrival waves shared upstream load; paired ratios are observations, not randomized causal estimates.','Initial cases affected by a terminated duplicate import run; all raw snapshots retained.','No repeated full live Worker end-to-end model trial yet.','Only unchanged real approvals can be reused; new independent work still needs local review.']};
await writeFile(`${folder}/analysis.json`,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary,null,2));
