import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {accountParallelModelRounds} from './parallel-token-accounting.mjs';
const input=path.resolve(process.argv[2]),output=path.resolve(process.argv[3]);
const data=JSON.parse(await readFile(input,'utf8'));
const median=values=>{const a=[...values].sort((a,b)=>a-b);return a.length?(a[(a.length-1)>>1]+a[a.length>>1])/2:null;};
const cases=data.cases.map(item=>{
 const rounds=accountParallelModelRounds(item.run,item.parallelRun);
 const events=item.run?.events||[];const waits=[];let waiting;
 for(const event of events){if(event.type==='execution/capacity-waiting')waiting=event.at;
  else if(waiting&&event.type==='runtime/loading'){waits.push((Date.parse(event.at)-Date.parse(waiting))/1000);waiting=undefined;}}
 const jobs=(item.parallelRun?.jobs||[]).filter(job=>!job.splitChildren?.length&&job.deliveryRole!=='source-tree-summary');
 return {id:item.id,family:item.family,strategy:item.strategy,status:item.status,quality:item.quality,
  eligible:item.eligible&&item.sourceUnchanged,revision:item.servingRuntime?.revision,wallSeconds:item.wallMs/1000,
  tokens:item.tokens,...rounds,
  queue:{observed:waits.length>0,observedSeconds:waits.reduce((s,v)=>s+v,0),limitation:'No event does not establish zero contention; wall time is never silently corrected.'},
  summaryAgents:(item.parallelRun?.jobs||[]).filter(job=>job.deliveryRole==='source-tree-summary').length,
  jobs:jobs.map(job=>({taskId:job.taskId,estimate:job.workEstimate,instruction:job.instruction,seconds:(Date.parse(job.finishedAt)-Date.parse(job.startedAt))/1000})),
  loadRatio:jobs.length?Math.max(...jobs.map(job=>Date.parse(job.finishedAt)-Date.parse(job.startedAt)))/(jobs.reduce((s,job)=>s+Date.parse(job.finishedAt)-Date.parse(job.startedAt),0)/jobs.length):null};
});
const cohorts=[];
for(const family of [...new Set(cases.map(c=>c.family))])for(const revision of [...new Set(cases.filter(c=>c.family===family).map(c=>c.revision))]){
 const members=cases.filter(c=>c.family===family&&c.revision===revision);
 const strategies=[...new Set(members.map(c=>c.strategy))].map(strategy=>{const samples=members.filter(c=>c.strategy===strategy),valid=samples.filter(c=>c.eligible);return {
  strategy,samples:samples.length,completePasses:valid.length,wallMedianSeconds:median(valid.map(c=>c.wallSeconds)),
  modelRoundsMedian:median(valid.map(c=>c.modelRounds)),knownTokensMedian:median(valid.map(c=>c.tokens?.totalTokens).filter(Number.isFinite)),
  allObservedPass:samples.length>0&&samples.every(c=>c.eligible),observedQueueSeconds:samples.reduce((s,c)=>s+c.queue.observedSeconds,0)};});
 const single=strategies.find(s=>s.strategy==='single');
 const candidates=strategies.filter(s=>s.allObservedPass).sort((a,b)=>a.wallMedianSeconds-b.wallMedianSeconds);
 cohorts.push({family,revision,strategies,observedFastest:candidates[0]?.strategy||null,
  singleCapability:{successes:single?.completePasses||0,samples:single?.samples||0,frontier:'unknown; successful small samples do not locate a capability limit'},
  comparison:'Same immutable runtime/model/contracts. Co-loaded small samples are exploratory; no universal worker-count or statistical speed guarantee.'});
}
const result={input,model:data.design.model,sourceUnchanged:data.sourceUnchanged,cases,cohorts,
 limitations:['Legacy family names describe a fixture, not calibrated reasoning difficulty.','Eligibility and pass labels reflect the original registered checks; post-hoc common counterexamples must also be examined before claiming quality equivalence.','Real work time, implementation difficulty and dependency span are separate.','Worker model durations are not added to represent user wall time.','Incomplete/failed samples and missing usage remain visible.']};
await writeFile(output,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({output,cohorts}));
