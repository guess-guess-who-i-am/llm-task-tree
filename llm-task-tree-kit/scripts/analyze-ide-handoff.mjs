import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const files=process.argv.slice(2).filter(a=>!a.startsWith('--'));
const mean=values=>values.length?values.reduce((a,b)=>a+b,0)/values.length:null;
const median=values=>{const a=[...values].sort((a,b)=>a-b);if(!a.length)return null;const middle=Math.floor(a.length/2);return a.length%2?a[middle]:(a[middle-1]+a[middle])/2;};
export function pareto(rows){return rows.filter(a=>!rows.some(b=>b!==a && b.quality>=a.quality && b.tokens<=a.tokens && b.timeMs<=a.timeMs
  && (b.quality>a.quality || b.tokens<a.tokens || b.timeMs<a.timeMs)));}
// Earlier wrappers incorrectly labelled socket termination as execution. The
// observable transport code outranks that label; raw files remain untouched.
const transportFailure=r=>r.status==='failed'&&(r.failureKind==='transport'||/UND_ERR_|MODEL_(?:HEADERS|STREAM)|ECONNRESET|ECONNREFUSED|ENOTFOUND/.test(r.error||'')||(!r.failureKind&&/HTTP|网络|超时|流提前|TIMEOUT|fetch/i.test(r.error||'')));
const evaluated=r=>!r.evaluationInvalidReason&&(r.status==='completed'||(r.status==='failed'&&!transportFailure(r)));
if(process.argv[1]===import.meta.filename && !files.length)throw new Error('Pass experiment JSON paths');
export function analyzeReport(source,{expectedSeeds,artifactAudit,sourceSha256}={}){
  if(source.schema==='ide-memory-stage-resume/v1')throw Error('Recovery records require resume diagnostics: scripts/analyze-resumed-handoff.mjs; interrupted costs are not fresh trial Pareto measurements');
  if(artifactAudit?.sourceVersion&&artifactAudit.sourceVersion!==source.version)throw Error('Artifact audit version differs from experiment');
  if(sourceSha256&&artifactAudit?.sourceSha256&&artifactAudit.sourceSha256!==sourceSha256)throw Error('Artifact audit snapshot differs from experiment; snapshot then re-audit');
  const report={...source,rows:source.rows.map(row=>{
    // v9 forced optional compaction below capacity, then rejected the manager's
    // legitimate no-relief/full-history fallback before any agent work ran.
    // Reproduced with its real summary output; keep raw failed records intact.
    if(source.schema==='ide-global-contract/v1'&&row.method==='hybrid-compact'&&row.error==='Production context cache not established')return {...row,evaluationInvalidReason:'Experimental mandatory-cache requirement rejected production full-history fallback; no handoff work observed'};
    const audit=artifactAudit?.rows.find(a=>a.seed===row.seed&&a.method===row.method);
    if(row.status!=='completed'||!artifactAudit)return row;
    if(row.runtimeValid===false)return {...row,taskSuccess:false};
    if(source.schema==='ide-handoff-candidates/v1'){
      const staticSuccess=typeof audit?.contractTaskSuccess==='boolean'?audit.contractTaskSuccess:null;
      const dynamicSuccess=row.dynamicAudit?.dynamicConfig;
      return {...row,taskSuccess:staticSuccess===false||dynamicSuccess===false?false:staticSuccess===true&&dynamicSuccess===true?true:null};
    }
    return {...row,taskSuccess:typeof audit?.contractTaskSuccess==='boolean'?audit.contractTaskSuccess:null};
  })};
  const completed=report.rows.filter(r=>r.status==='completed');
  const groups=[...new Set(report.rows.map(r=>r.method))].map(method=>{
    const all=report.rows.filter(r=>r.method===method), rows=completed.filter(r=>r.method===method), scored=all.filter(evaluated);
    const paired=rows.flatMap(r=>{const base=completed.find(b=>b.method==='full' && b.seed===r.seed);return base?[{qualityDelta:typeof r.taskSuccess==='boolean'&&typeof base.taskSuccess==='boolean'?Number(r.taskSuccess)-Number(base.taskSuccess):null,checklistDelta:r.quality-base.quality,tokenRatio:base.tokenUsageComplete&&r.tokenUsageComplete&&base.reportedTokens?r.reportedTokens/base.reportedTokens:null,timeRatio:r.totalMs/base.totalMs,seed:r.seed}]:[];});
    return{method,attempted:all.length,completed:rows.length,running:all.filter(r=>r.status==='running').length,
      transportFailures:all.filter(transportFailure).length,
      methodologyFailures:all.filter(r=>!!r.evaluationInvalidReason).length,
      executionFailures:all.filter(r=>r.status==='failed'&&!transportFailure(r)&&!r.evaluationInvalidReason).length,
      evaluated:scored.length,unknownQuality:scored.filter(r=>r.status==='completed'&&typeof r.taskSuccess!=='boolean').length,
      success:rows.filter(r=>r.taskSuccess===true).length,quality:scored.every(r=>r.status!=='completed'||typeof r.taskSuccess==='boolean')?mean(scored.map(r=>r.status==='completed'&&r.taskSuccess?1:0)):null,checklistQuality:mean(rows.map(r=>r.quality)),
      tokens:scored.every(r=>r.tokenUsageComplete)?mean(scored.map(r=>r.reportedTokens)):null,
      timeMs:mean(scored.map(r=>r.totalMs)),medianMs:median(scored.map(r=>r.totalMs)),summaryMs:mean(scored.map(r=>r.summaryMs)),
      workMs:mean(scored.map(r=>r.workMs)),memoryReads:mean(scored.map(r=>r.memoryReads.length)),paired,
      failedChecks:rows.flatMap(r=>Object.entries(r.checks||{}).filter(([,v])=>!v).map(([check])=>({seed:r.seed,check}))) };
  });
  // Do not rank means from different or incomplete seed sets. A slow pending
  // arm is not silently dropped to make another arm look faster.
  const plannedSeeds=expectedSeeds||report.plannedSeeds||report.plannedJobs?.map(j=>j.seed);
  const seeds=[...new Set(plannedSeeds||report.rows.map(r=>r.seed))].sort((a,b)=>a-b);
  const complete=method=>!!plannedSeeds&&seeds.length>0&&seeds.every(seed=>report.rows.some(r=>r.method===method&&r.seed===seed&&evaluated(r)))
    &&report.rows.filter(r=>r.method===method&&evaluated(r)).length===seeds.length;
  const baselineComplete=complete('full');
  const comparable=baselineComplete?groups.filter(g=>complete(g.method) && g.quality!==null && g.tokens!==null && g.method!=='no-memory'):[];
  const baselineQuality=groups.find(g=>g.method==='full')?.quality;
  const rounds=completed.flatMap(r=>r.calls.flatMap(c=>(c.timing?.rounds||[]).map(t=>({method:r.method,seed:r.seed,stage:c.stage,...t}))));
  const result={model:report.model,version:report.version,updatedAt:new Date().toISOString(),
    interpretation:'Primary Pareto quality is whole-task success fraction, not a high average from preserved-but-unfinished work. Paper-inspired IDE migrations, not original replication. Pilot seeds are parameter variants; v3/v4 add scenarios. Gateway load affects wall time.',
    total:report.rows.length,planned:report.plannedJobs?.length||null,notStarted:report.plannedJobs?.filter(j=>!report.rows.some(r=>r.method===j.method&&r.seed===j.seed)).length??null,
    planKnown:!!plannedSeeds,qualityBasis:artifactAudit?'independent-artifact-contract-audit (unknown audit is unknown quality; raw scores retained)':'original executable checks',checklistBasis:'original checks, not artifact audit',completed:completed.length,seeds,groups,
    paretoCompleteOnly:pareto(comparable).map(g=>g.method),
    paretoNoObservedQualityLoss:pareto(comparable.filter(g=>baselineQuality!==null&&g.quality>=baselineQuality)).map(g=>g.method),
    qualityEquivalenceBoundary:'No observed quality loss on this planned sample set, not a statistical equivalence claim. Cheap early task failures are excluded from this quality-preserving selection, but remain in the general three-objective frontier.',
    timing:{rounds:rounds.length,requestMedianMs:median(rounds.map(r=>r.requestMs).filter(Number.isFinite)),
      firstDeltaMedianMs:median(rounds.map(r=>r.firstDeltaMs).filter(Number.isFinite)),streamMedianMs:median(rounds.map(r=>r.streamMs).filter(Number.isFinite))}};
  return result;
}
if(process.argv[1]===import.meta.filename)for(const file of files){
  const sourceText=await readFile(file,'utf8'),report=JSON.parse(sourceText);
  const expected=process.argv.find(a=>a.startsWith('--expected-seeds='))?.slice(17).split(',').map(Number);
  const auditPath=process.argv.find(a=>a.startsWith('--artifact-audit-file='))?.slice(22);
  const artifactAudit=auditPath||process.argv.includes('--artifact-audit')?JSON.parse(await readFile(auditPath||file.replace(/\.json$/,'.artifact-audit.json'),'utf8')):undefined;
  const sourceSha256=createHash('sha256').update(sourceText).digest('hex');
  const result={source:path.resolve(file),sourceSha256,...analyzeReport(report,{expectedSeeds:expected,artifactAudit,sourceSha256})};
  const out=file.replace(/\.json$/,artifactAudit?'.contract-analysis.json':'.analysis.json');await writeFile(out,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
}
