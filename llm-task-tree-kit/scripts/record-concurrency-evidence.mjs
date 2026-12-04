import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';

const root=path.resolve(import.meta.dirname,'..');
const samples=[
  ['optimized-first','chinese-progress-live-izRI2F'],
  ['mechanism-ablation','chinese-progress-live-hq4Qob'],
  ['fold-misinterpretation-524','chinese-progress-live-lLasFE'],
  ['edge-repair-rounds','chinese-progress-live-tw7jbv'],
  ['optimized-final','chinese-progress-live-3mvUQs'],
  ['optimized-final-serial','chinese-progress-live-Rmf6sg']
];
const temp='/var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T';
const records=await Promise.all(samples.map(async([label,folder])=>{
  const file=path.join(temp,folder,'evidence.json');
  const j=JSON.parse(await readFile(file,'utf8'));
  return {label,source:file,status:j.status,applicationMs:j.timing?.totalMs,harnessMs:j.endToEndMs,
    failure:/HTTP 524/.test(j.failure||'')?'HTTP 524 A timeout occurred; turn failed':j.failure||null,error:/HTTP 524/.test(JSON.stringify(j.error||''))?'HTTP 524 A timeout occurred':j.error||null,assertions:j.assertions,
    timing:j.timing,toolResults:j.toolResults||[],output:j.output||''};
}));
const graph=JSON.parse(await readFile('/Library/hyf/并行ide/ai-engineering-governance-template/.reports/graph-query-cache-verification.json','utf8'));
const batch=JSON.parse(await readFile(path.join(root,'docs/model-batch-live-performance.json'),'utf8'));
const previousBatch=JSON.parse(await readFile(path.join(root,'docs/model-batch-live-before-default20.json'),'utf8'));
const report={schema:'concurrency-optimization-evidence/v1',samples:records,batch,previousBatch,graph,
  measurementLimits:['Non-randomized small sample; provider and Hook load differ.','Final batch and write probes overlapped in time; do not attribute wall differences solely to changed mechanism.','Model response-header waiting includes server queuing/inference/network; no internal provider spans.','Parallel tool durations are work, not wall time.'],
  focusedRegression:{finalSets:[{scope:'runtime/fold/write/read-wave',passed:35},{scope:'deepseek/MCP/worker/coordinator/planner',passed:30}],retainedChecks:['MCP quality 4 passed','dialogue and browser checks retained; not counted twice']},
  deployment:{ports:[5491,5866],kitAndPluginScopedCopies:true,businessTreeBeforeAndAfterSha256:'4cccc135344837d6b227cdfee22b653e7d4f27819e8e73353376a8efda5ee63c'}};
// No request payload, environment, API key, or provider HTTP body is copied.
await writeFile(path.join(root,'docs/concurrency-optimization-performance.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({saved:true,samples:records.map(j=>({label:j.label,status:j.status,applicationMs:j.applicationMs,rounds:j.timing?.rounds.length,failure:j.failure})),batchMs:batch.timing.totalMs}));
