import {readFile,writeFile} from 'node:fs/promises';
import {projectedMemory,sha} from './assistant-recall-memory-v27.mjs';
import {recallFixture} from './assistant-recall-fixtures-v27.mjs';
const input=process.argv[2]||'docs/agent-context-research/assistant-recall-v28-matrix.json';
const raw=await readFile(input,'utf8'),study=JSON.parse(raw);
const rows=study.rows.map(row=>{
 const work=row.calls.filter(c=>c.stage.startsWith('work'));
 const rounds=work.flatMap(c=>c.timing.rounds||[]),tools=work.flatMap(c=>c.timing.tools||[]);
 const f=recallFixture(row.caseId);let eager;
 if(row.method==='seem'){
  // Index may include stage-1 updates on completed rows; initial frozen index
  // is stored in the index-0 output, not inferred from the final memory.
  const initial=JSON.parse(row.calls.find(c=>c.stage==='index-0').output).memory;
  const projected=JSON.parse(projectedMemory(row.method,initial,f.archive,f.stages[0]));
  eager={archiveMessages:f.archive.length,expandedMessages:projected.sourceEvidence.length,
   indexBytes:Buffer.byteLength(JSON.stringify(initial)),projectionBytes:Buffer.byteLength(JSON.stringify(projected)),archiveBytes:Buffer.byteLength(JSON.stringify(f.archive))};
 }
 return {caseId:row.caseId,method:row.method,success:row.success,status:row.status,error:row.error,
  indexMs:row.indexMs,workMs:row.workMs,activeMs:row.activeMs,reportedTokens:row.reportedTokens,
  roundCount:rounds.length,networkHeaderMs:rounds.reduce((n,r)=>n+r.requestMs,0),streamMs:rounds.reduce((n,r)=>n+r.streamMs,0),
  startupHookMs:work.reduce((n,c)=>n+(c.timing.hooks||[]).filter(h=>h.event==='UserPromptSubmit').reduce((a,h)=>a+h.durationMs,0),0),
  toolDurations:tools.map(t=>({name:t.toolName,preHookMs:t.preHookMs,executeMs:t.executeMs,postHookMs:t.postHookMs})),
  summaries:work.flatMap(c=>c.timing.summaryRequests||[]).map(s=>({ms:s.totalMs,rounds:s.rounds?.length})),
  lastRound:rounds.at(-1)&&((r)=>({inputTokens:r.tokenUsage?.inputTokens,outputTokens:r.tokenUsage?.outputTokens,
   finish:r.finishReason,totalMs:r.totalMs,reasoningChars:r.reasoningChars}))(rounds.at(-1)),eager};
});
const output={schema:'assistant-recall-diagnosis/v28',sourceHash:sha(raw),rows,
 conclusions:{lexicalExpansion:'SEEM adaptation eagerly restores every source with any token overlap. All three initial indices expand 53/53 original messages.',
 localCapacity:'Failure text originates in createDeepSeekContext.prepare, not HTTP context rejection. It uses UTF-8 byte/2 estimates, fixed system inputs and the latest inseparable reasoning/tool group. Actual model-token capacity exhaustion is NOT established.',
 longGeneration:'Full/amount generated 65536 output tokens and returned finish=length before delivery. This is separate from missing-history quality.',
 cost:'Cold index compilation and model-driven retrieval are online model work. Resident local lookups are millisecond operations; warm reuse and cold total must not be mixed.',
 causalLimit:'Multiple mechanisms coexist. Eager expansion is verified, but not proven to be the sole cause of every local-capacity failure. v29 tests semantic source selection without raw-source eager expansion.'}};
const out=input.replace(/\.json$/,'.diagnosis.json');await writeFile(out,JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({out,eager:rows.filter(r=>r.eager).map(({caseId,eager})=>({caseId,...eager})),failures:rows.filter(r=>!r.success).map(({caseId,method,status,lastRound,error})=>({caseId,method,status,lastRound,error}))},null,2));
