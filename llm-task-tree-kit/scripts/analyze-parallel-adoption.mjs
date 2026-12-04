import {readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {accountParallelTokens} from './parallel-token-accounting.mjs';

const files=process.argv.slice(2);
if(!files.length)throw new Error('Pass real adoption reports explicitly');
const reports=[];
for(const file of files){
  const report=JSON.parse(await readFile(file,'utf8'));
  const state=JSON.parse(await readFile(path.join(report.root,'.task-tree-direct-state.json'),'utf8'));
  const parallel=[];
  const names=await readdir(path.join(report.root,'.task-tree-runs')).catch(error=>{if(error.code==='ENOENT')return[];throw error;});
  for(const name of names){
    if(!name.endsWith('.json')||name==='context-index.json')continue;
    parallel.push(JSON.parse(await readFile(path.join(report.root,'.task-tree-runs',name),'utf8')));
  }
  const cases=report.cases.map(item=>{
    const run=state.runs.find(r=>r.id===item.runId);
    const delegated=parallel.find(r=>r.id===run?.parallel?.id);
    const starts=(delegated?.events||[]).filter(e=>e.type==='worker_turn_started').map(e=>Date.parse(e.at));
    const spans=(delegated?.jobs||[]).flatMap(j=>j.startedAt&&j.finishedAt?[[Date.parse(j.startedAt),1],[Date.parse(j.finishedAt),-1]]:[]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    let active=0,peak=0;for(const [,change]of spans){active+=change;peak=Math.max(peak,active);}
    // Older reports did not preserve direct final-review timing; recover it from
    // the actual persisted state, never infer zero tokens from missing data.
    const tokens=item.tokens||accountParallelTokens({...run,timing:item.timing},delegated);
    return {id:item.id,kind:item.kind,status:item.status,quality:item.quality,adopted:item.adopted,jobs:item.jobs?.length||0,
      firstSplitMs:item.firstSplitMs,wallMs:item.wallMs,tokens,workerLaunchSpreadMs:starts.length>1?Math.max(...starts)-Math.min(...starts):null,peak,
      workerCriticalPathMs:spans.length?spans.at(-1)[0]-spans[0][0]:null,
      allocations:item.jobs?.map(j=>({taskId:j.taskId,title:j.title,instruction:j.instruction,dependsOn:j.dependsOn})),error:item.error};
  });
  reports.push({label:report.label,file,finishedAt:report.finishedAt,sourceHashes:report.sourceHashes,
    projectIsolation:report.design?.projectIsolation||(report.cases.length>1?'shared-invalid-for-single-node-performance':'per-case'),cases});
}
const output=path.resolve('docs/parallel-adoption-analysis-20261019.json');
await writeFile(output,JSON.stringify({createdAt:new Date().toISOString(),reports,
  limitations:['Sequential small sample with stochastic providers, not a statistically established causal speedup.','Total wall time includes final review; worker times are not summed as wall time.','Usage is provider-reported, and unreported failed/hedged attempts remain unknown.','Full runtime synthetic acceptance does not reproduce the private people project.','A before/after difference on one prompt alone does not establish adoption probability.']},null,2)+'\n');
console.log(JSON.stringify({output,reports:reports.map(r=>({label:r.label,cases:r.cases.map(c=>({id:c.id,status:c.status,passed:c.quality?.passed,adopted:c.adopted,jobs:c.jobs,seconds:Math.round(c.wallMs/1000),tokens:c.tokens.totalTokens,usageComplete:c.tokens.complete,peak:c.peak,launchSpread:c.workerLaunchSpreadMs}))}))}));
