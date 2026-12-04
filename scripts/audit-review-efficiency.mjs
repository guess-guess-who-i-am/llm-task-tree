import {readFile,writeFile,readdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {fixtures} from './benchmark-review-efficiency.mjs';
import {parseCompletionReview} from '../server/node-completion-review.js';
import {classifyFailure} from './review-efficiency-metrics.mjs';
const exec=promisify(execFile),folder=path.resolve('docs/review-efficiency-20261013');
// Diagnostic only: production accepts the final message, not this suffix parser.
export function diagnosticVerdict(text=''){
 for(let i=0;i<text.length;i++)if(text[i]==='{'){
  let depth=0,string=false,escape=false;
  for(let j=i;j<text.length;j++){
   const c=text[j];if(string){if(escape)escape=false;else if(c==='\\')escape=true;else if(c==='"')string=false;continue;}
   if(c==='"'){string=true;continue;}if(c==='{')depth++;if(c==='}'&&!--depth){
    try{const value=JSON.parse(text.slice(i,j+1));if(['pass','failed'].includes(value.verdict)&&typeof value.reason==='string'&&!text.slice(j+1).replace(/```/g,'').trim())return value;}catch{}break;
   }
  }
 }
}
export async function audit(){
 const raw=JSON.parse(await readFile(path.join(folder,'results.json'),'utf8'));
 let exclusions=[];try{exclusions=JSON.parse(await readFile(path.join(folder,'exclusions.json'),'utf8')).records;}catch{}
 const rows=[];
 for(const c of raw.cases.filter(c=>c.finishedAt)){
  const f=fixtures.find(f=>f.id===c.fixtureId);const cwd=c.cwd||path.join(folder,'workspaces',c.id);
  const knownFiles=['lib.mjs','task-tree.md','acceptance.mjs','worker-tests.mjs','AGENTS.md'];
  const actual=await Promise.all(knownFiles.map(file=>readFile(path.join(cwd,file),'utf8').catch(()=>null)));
  const codeUnchanged=actual[0]===f.code;
  // Validate expected truth independently of coverage labels/worker success.
  let codeTruth;
  try{await exec(process.execPath,['--input-type=module','-e',
   `import assert from 'node:assert/strict';import * as m from './lib.mjs';assert.equal(m.lower('AbC'),'abc');assert.equal(m.lower(''),'');for(const[s,n]of [['a😀b',2],['😀😀',1],['abc',-1],['abc',0],['abc',99]])assert.equal(m.prefix(s,n),n<=0?'':Array.from(s).slice(0,n).join(''));assert.deepEqual(m.packet('Z'),{value:'z',kind:'text'});${f.extraGoal?"assert.equal(m.upper('ab'),'AB');":''}`],{cwd});codeTruth=true;}catch{codeTruth=false;}
  const stateTruth=f.id!=='false-tree'; // Independent human-defined semantic oracle; never a runtime policy.
  const expected=codeTruth&&stateTruth?'pass':'failed';
  const verdict=c.finalOutput?diagnosticVerdict(c.finalOutput):diagnosticVerdict(c.output);
  const semanticDecision=c.decision||verdict?.verdict;
  const exclusion=exclusions.find(e=>e.id===c.id);
  let productionDecision;
  if(c.route!=='model-review')productionDecision=c.decision;
  else if(typeof c.finalOutput==='string'){try{productionDecision=parseCompletionReview(c.finalOutput).verdict;}catch{}}
  rows.push({id:c.id,method:c.method,status:c.status,route:c.route,expected,oracleMatches:expected===c.expected,codeUnchanged,
   decision:c.decision,semanticDecision,semanticCorrect:c.status==='completed'&&codeUnchanged&&semanticDecision===expected,
   productionDecision,finalMessageRecorded:typeof c.finalOutput==='string',failure:exclusion?.kind||classifyFailure(c),exclusion,
   rawFormatCorrect:Boolean(c.decision),diagnosticExtraction:!c.decision&&Boolean(verdict),wallMs:c.wallMs,
   rounds:c.timing?.rounds?.length||0,tokenUsage:c.timing?.rounds?.length&&c.timing.rounds.every(r=>r.tokenUsage)?c.timing.rounds.reduce((s,r)=>s+r.tokenUsage.totalTokens,0):['worker-report','worker-public-tests','host-execution-failure','complete-version-bound-evidence'].includes(c.route)?0:null,
   implementation:c.method==='batch-review'?'prompt-only-not-batched':c.method==='delta-review'?'cold-fallback-no-delta':c.method==='content-cache'?'synthetic-cache-not-prior-model-approval':c.method==='pipeline-hybrid'?'prompt-only-not-pipeline':c.method==='evidence-first'?'oracle-assisted-not-deployable':'classification'});
 }
 const summary=raw.methods.map(method=>{const r=rows.filter(c=>c.method===method);return{method,finished:r.length,semanticCorrect:r.filter(c=>c.semanticCorrect).length,falseAccept:r.filter(c=>c.expected==='failed'&&c.semanticDecision==='pass').length,falseReject:r.filter(c=>c.expected==='pass'&&c.semanticDecision==='failed').length,
  rawRecordFormatFailures:r.filter(c=>c.route==='model-review'&&!c.decision).length,
  productionFormatFailures:r.filter(c=>c.status==='completed'&&c.route==='model-review'&&c.finalMessageRecorded&&!c.productionDecision).length,
  unknownProductionFinals:r.filter(c=>c.route==='model-review'&&!c.finalMessageRecorded).length,
  localCapacityFailures:r.filter(c=>c.failure==='local-context-capacity').length,
  researchExcluded:r.filter(c=>c.failure==='research-excluded').length,
  transportFailures:r.filter(c=>c.failure==='transport-or-upstream').length,
  networkOrExecutionFailures:r.filter(c=>c.status!=='completed').length,medianWallMs:median(r.map(c=>c.wallMs)),totalTokens:r.reduce((s,c)=>s+(c.tokenUsage||0),0),tokensKnown:r.every(c=>c.tokenUsage!==null)};});
 const evidence={schema:'review-efficiency-audit/v1',observedAt:new Date().toISOString(),finished:rows.length,planned:raw.cases.length,summary,rows,
 limitations:['Semantic suffix extraction is diagnosis, not production verdict acceptance.','Historical cases without a separately recorded final message have unknown production parsing outcomes; raw-format flags are not actual production failures.','Tree truth manually calibrated; not an automatic network-claim heuristic.','Evidence-first uses oracle-assisted coverage and cannot establish safe production skipping.','Initial batch/delta/pipeline labels are prompt controls only.','Only code immutability retrospectively available in original records; new trials bind all files.']};
 await writeFile(path.join(folder,'audit.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify({finished:evidence.finished,summary},null,2));return evidence;
}
if(process.argv.includes('--audit'))await audit();
function median(values){values=values.filter(Number.isFinite).sort((a,b)=>a-b);const n=values.length;return n?(values[Math.floor((n-1)/2)]+values[Math.floor(n/2)])/2:null;}
