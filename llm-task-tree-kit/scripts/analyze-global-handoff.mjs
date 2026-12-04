import {readFile,writeFile} from 'node:fs/promises';
const file=process.argv[2];
if(!file)throw Error('Pass global paired runtime JSON');
const data=JSON.parse(await readFile(file,'utf8'));
const usage=r=>r.timing.rounds.every(t=>t.tokenUsage)?r.timing.rounds.reduce((n,t)=>n+t.tokenUsage.totalTokens,0):null;
const exact=output=>{
 const match=String(output).match(/```(?:json)?\s*([\s\S]*?)```/);
 try{const doc=JSON.parse(match?match[1]:output);return doc.nodeId==='ROOT'&&doc.marker==='REAL_SHARED_WORKER_OK'&&doc.version===17;}catch{return false;}
};
const pairs=[0,1,2].map(rep=>{
 const full=data.runs.find(r=>r.rep===rep&&r.mode==='full'),handoff=data.runs.find(r=>r.rep===rep&&r.mode==='handoff');
 return{rep,full:{status:full.status,timeMs:full.timing.totalMs,tokens:usage(full),exact:exact(full.output)},
  handoff:{status:handoff.status,timeMs:handoff.timing.totalMs,tokens:usage(handoff),exact:exact(handoff.output)}};
});
const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
const result={source:file,scope:data.scope,model:data.model,pairs,
 summary:{timeMs:data.summary.timing.totalMs,tokens:usage(data.summary)},
 fullMean:{timeMs:mean(pairs.map(p=>p.full.timeMs)),tokens:mean(pairs.map(p=>p.full.tokens))},
 handoffMean:{timeMs:mean(pairs.map(p=>p.handoff.timeMs)),tokens:mean(pairs.map(p=>p.handoff.tokens))},
 assertions:{...data.assertions,exactParsedValues:pairs.every(p=>p.full.exact&&p.handoff.exact)},
 costSemantics:'Sum every model round, not result.tokenUsage (last round). Single-continuation cost charges one entire summary. Reuse across repetitions is a separate scenario, not a free summary.',
 limitation:'Three short read-only paired repetitions under co-loaded gateway; validates disk/shared-worker/global Hook memory mechanism, not long project quality or stable latency.'};
result.handoffSingleContinuation={timeMs:result.summary.timeMs+result.handoffMean.timeMs,tokens:result.summary.tokens+result.handoffMean.tokens};
result.tokenRatio=result.handoffSingleContinuation.tokens/result.fullMean.tokens;
result.timeRatio=result.handoffSingleContinuation.timeMs/result.fullMean.timeMs;
await writeFile(file.replace(/\.json$/,'.analysis.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result,null,2));
