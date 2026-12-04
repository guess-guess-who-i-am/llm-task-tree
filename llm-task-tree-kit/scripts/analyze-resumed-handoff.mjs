import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const mean = values => values.length ? values.reduce((a,b)=>a+b,0)/values.length : null;
const transport = row => row.failureKind === 'transport' || /HTTP|UND_ERR_|MODEL_(?:HEADERS|STREAM)|ECONN|ENOTFOUND|TIMEOUT|网络|超时/i.test(row.error || '');

// Recovery rows intentionally have newCalls/resumeMs, not fresh calls/totalMs.
// Never manufacture comparable cost observations from a missing receipt.
export async function analyzeRecovery(report, { sourceSha256, artifactAudit, loadSource = async file => JSON.parse(await readFile(file,'utf8')) } = {}) {
  if (report.schema !== 'ide-memory-stage-resume/v1') throw Error('Expected stage-resume diagnostics schema');
  if (artifactAudit?.sourceVersion && artifactAudit.sourceVersion !== report.version) throw Error('Artifact audit version mismatch');
  if (sourceSha256 && artifactAudit?.sourceSha256 && artifactAudit.sourceSha256 !== sourceSha256) throw Error('Artifact audit snapshot mismatch');
  const cache = new Map(), observations = [];
  for (const row of report.rows) {
    if (!['completed','referenced-completed','failed'].includes(row.status)) { observations.push({ seed: row.seed, method: row.method, status: row.status, evaluated: false }); continue; }
    const ref = row.sourceRef;
    if (!ref?.file || !Number.isInteger(ref.row) || !ref.recordSha256) throw Error('Missing exact original row provenance');
    if (!cache.has(ref.file)) cache.set(ref.file, await loadSource(ref.file));
    const original = cache.get(ref.file).rows?.[ref.row];
    if (!original || hash(JSON.stringify(original)) !== ref.recordSha256 || original.seed !== row.seed || original.method !== row.method) throw Error('Original row changed: use its original immutable source snapshot');
    if (cache.get(ref.file).version !== report.version || cache.get(ref.file).model !== report.model) throw Error('Original version/model mismatch');
    const referenced = row.status === 'referenced-completed';
    const failedTransport = row.status === 'failed' && transport(row);
    const audit = artifactAudit?.rows.find(a=>a.seed===row.seed && a.method===row.method);
    const success = failedTransport ? null : row.status === 'failed' ? false : artifactAudit ? (typeof audit?.contractTaskSuccess === 'boolean' ? audit.contractTaskSuccess : null) : (typeof row.taskSuccess === 'boolean' ? row.taskSuccess : null);
    const originalCalls = original.calls || [], newCalls = row.newCalls || [];
    const calls = [...originalCalls,...newCalls];
    const entries = calls.flatMap(c=>[...(c.timing?.rounds||[]),...(c.timing?.summaryRequests||[])]);
    const reportedTokens = entries.reduce((n,r)=>n+(r.tokenUsage?.totalTokens||0),0);
    const allCallsReported = calls.length>0 && calls.every(c=>{
      const rounds=[...(c.timing?.rounds||[]),...(c.timing?.summaryRequests||[])];
      return rounds.length>0 && rounds.every(r=>!!r.tokenUsage);
    });
    const tokensComplete = allCallsReported && (referenced ? original.tokenUsageComplete === true : row.tokenUsageComplete === true);
    observations.push({seed:row.seed,method:row.method,status:row.status,evaluated:!failedTransport,taskSuccess:success,
      transportFailure:failedTransport, originalStatus:original.status, reusedStages:row.reusedStages || [],
      originalMs:original.totalMs ?? null, resumeMs:referenced?0:row.resumeMs ?? null,
      totalComputeMs:referenced?original.totalMs ?? null:row.totalComputeMs ?? null,
      reportedTokenLowerBound:reportedTokens, tokensComplete, exactTokens:tokensComplete?reportedTokens:null,
      summaryCallMs:calls.filter(c=>/handoff|summary/.test(c.stage)).reduce((n,c)=>n+(c.timing?.totalMs||0),0),
      summaryCalls:calls.filter(c=>/handoff|summary/.test(c.stage)).length,
      memoryReads:row.memoryReads?.length ?? 0,
      limitation:tokensComplete?'Cost known, but interrupted recovery is not a randomized fresh-run timing control':'Missing original/failed-request usage; reported tokens are a lower bound, not an exact Pareto cost'});
  }
  const methods = [...new Set((report.plannedJobs || report.rows).map(r=>r.method))];
  const groups = methods.map(method=>{
    const all=observations.filter(r=>r.method===method), evaluated=all.filter(r=>r.evaluated), known=evaluated.filter(r=>typeof r.taskSuccess==='boolean');
    return {method,planned:report.plannedJobs?.filter(j=>j.method===method).length ?? null,ended:all.filter(r=>['completed','referenced-completed','failed'].includes(r.status)).length,
      success:known.filter(r=>r.taskSuccess).length,evaluated:known.length,unknownQuality:evaluated.length-known.length,
      successFraction:known.length?known.filter(r=>r.taskSuccess).length/known.length:null,
      transportFailures:all.filter(r=>r.transportFailure).length,
      meanComputeMs:mean(evaluated.map(r=>r.totalComputeMs).filter(Number.isFinite)),
      meanReportedTokenLowerBound:mean(evaluated.map(r=>r.reportedTokenLowerBound)),exactCosts:all.filter(r=>r.tokensComplete).length};
  });
  return {schema:'ide-memory-recovery-diagnostics/v1',sourceVersion:report.version,sourceSha256,
    costInterpretation:'Original failed attempts plus successful stage recovery; successful original stages reused. No strict Pareto ranking: interruptions, recovery prompts and gateway load differ from fresh trials.',
    paretoEligible:false,groups,observations};
}

if (process.argv[1] === import.meta.filename) {
  const file=process.argv.slice(2).find(a=>!a.startsWith('--'));if(!file)throw Error('Pass immutable recovery result snapshot');
  const raw=await readFile(file,'utf8'),auditPath=process.argv.find(a=>a.startsWith('--artifact-audit-file='))?.slice(22);
  const artifactAudit=auditPath?JSON.parse(await readFile(auditPath,'utf8')):undefined;
  const result=await analyzeRecovery(JSON.parse(raw),{sourceSha256:hash(raw),artifactAudit});
  const out=file.replace(/\.json$/,'.recovery-diagnostics.json');await writeFile(out,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({out:path.resolve(out),groups:result.groups,paretoEligible:false}));
}
