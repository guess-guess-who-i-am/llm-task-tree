import {readFile,writeFile} from 'node:fs/promises';
import {verifyFixture} from './benchmark-node-granularity.mjs';
import {loadThreadDialogue} from '../server/thread-dialogue-store.js';
const sum=(xs,key)=>xs.reduce((n,x)=>n+(Number(x[key])||0),0);
const compact=t=>t?{totalMs:t.totalMs,runtimeMs:t.runtimeMs,modelMs:sum(t.rounds||[],'totalMs'),headersMs:sum(t.rounds||[],'requestMs'),streamMs:sum(t.rounds||[],'streamMs'),hookMs:sum(t.hooks||[],'durationMs'),hooks:t.hooks,tools:(t.tools||[]).map(x=>({name:x.toolName,round:x.round,durationMs:x.durationMs,executeMs:x.executeMs,preHookMs:x.preHookMs,postHookMs:x.postHookMs})),rounds:(t.rounds||[]).map(x=>({round:x.round,requestMs:x.requestMs,streamMs:x.streamMs,reasoningChars:x.reasoningChars,requestBytes:x.requestBytes,model:x.model,tokenUsage:x.tokenUsage,error:x.error,attempts:x.attempts}))}:null;
const old=JSON.parse(await readFile('docs/tree-history-parallel-smallcheck-20261013.json','utf8'));
const report={at:new Date().toISOString(),old:[],new:[]};
for(const c of old.cases){
 const item={id:c.id,status:c.status,wallMs:c.wallMs,tokens:c.tokens,execution:compact(c.run.timing),checks:c.run.integrationTimings?.filter(s=>s.role==='review').map(s=>compact(s.timing)),branches:[]};
 for(const j of c.parallelRun?.jobs||[]){
  const events=c.parallelRun.events.map(e=>({type:e.type,...(e.detail||e)})).filter(e=>e.taskId===j.taskId);
  const branch={taskId:j.taskId,status:j.status,review:j.review,execution:events.filter(e=>e.type==='worker_turn_timing').map(e=>compact(e.timing)),checks:events.filter(e=>e.type==='worker_integration_timing'&&e.role==='review').map(e=>compact(e.timing))};
  if(j.status==='failed'&&j.workspacePath){const v=await verifyFixture(j.workspacePath,c.family);branch.assignedQuality=v.results.filter(r=>[...(j.taskId.matchAll(/part(\d+)/g))].map(m=>Number(m[1])).includes(r.module));}
  item.branches.push(branch);
 }
 report.old.push(item);
}
const dialogue=await loadThreadDialogue({threadId:'deepseek-b0ee7447-45d8-4d33-8450-9efa5577854c'});
report.invalidReviewFinal=dialogue.at(-1)?.content;
for(const file of ['docs/review-pipeline-live-20261013.json','docs/review-pipeline-scope-fixed-20261013.json','docs/review-pipeline-final-20261013.json','docs/review-pipeline-scope-diagnostic-20261013.json','docs/review-pipeline-verified-20261013.json']){
 try {const d=JSON.parse(await readFile(file,'utf8'));report.new.push({file,at:d.at,sourceHashes:d.sourceHashes,sourceUnchanged:d.sourceUnchanged,cases:d.cases.map(c=>({width:c.width,status:c.status,wallMs:c.wallMs,tokens:c.tokens,quality:c.quality,execution:compact(c.run?.timing),checks:c.run?.integrationTimings?.filter(s=>s.role==='review').map(s=>compact(s.timing)),scope:c.run?.integrationTimings?.filter(s=>s.role==='review-scope'),stages:c.run?.integrationTimings?.filter(s=>s.role==='review-stage'),branches:c.parallelRun?.jobs?.map(j=>({id:j.taskId,status:j.status,review:j.review})),branchTimings:c.parallelRun?.events?.filter(e=>['worker_turn_timing','worker_integration_timing'].includes(e.type)).map(e=>{const s=e.detail||e;return {type:e.type,taskId:s.taskId,role:s.role,operation:s.operation,durationMs:s.durationMs,reportOnly:s.reportOnly,timing:compact(s.timing)};})}))});}catch(e){if(e.code!=='ENOENT')throw e;}
}
report.calibration=JSON.parse(await readFile('docs/parent-coverage-with-history-20261013.json','utf8'));
await writeFile('docs/review-root-cause-20261013.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({old:report.old.map(c=>({id:c.id,status:c.status,failedBranches:c.branches.filter(b=>b.status==='failed').map(b=>({id:b.taskId,assignedQuality:b.assignedQuality}))})),new:report.new.map(d=>({file:d.file,cases:d.cases.map(c=>({width:c.width,status:c.status,wallMs:c.wallMs,scope:c.scope,checks:c.checks?.map(t=>({totalMs:t.totalMs,modelMs:t.modelMs,hookMs:t.hookMs,tools:t.tools?.map(x=>x.name)}))}))}))},null,2));
