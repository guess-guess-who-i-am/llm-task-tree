import {readFile,writeFile} from 'node:fs/promises';
import {buildLocalIndex,retrieveLocal} from './assistant-recall-local-v31.mjs';
import {retrieveAdaptive} from './assistant-recall-adaptive-v33.mjs';
import {retrievalFixture,scoreSources} from './experiment-retrieval-local-v31.mjs';
import {stressFixture} from './experiment-retrieval-stress-v32.mjs';
import {sha} from './assistant-recall-memory-v27.mjs';

const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.floor(values.length*p))];
export async function runAdaptive(out){
 const rows=[];
 // New seeds are not used to change the policy after seeing their scores.
 for(let seed=192;seed<288;seed++){
  const f=stressFixture(seed),start=performance.now(),index=buildLocalIndex(f.input.archive),indexMs=performance.now()-start;
  for(const method of ['full','bm25-4','bm25-24','adaptive']){
   const r=method==='adaptive'?retrieveAdaptive(index,f.input):retrieveLocal(index,{...f.input,method:method==='full'?'full':'bm25',k:method==='bm25-24'?24:4});
   rows.push({seed,family:f.family,scoped:f.scoped,density:f.density,method,policy:r.policy,...scoreSources(r,f.gold,index.sources.length),indexMs,retrievalMs:r.retrievalMs,byteRatio:Buffer.byteLength(JSON.stringify(r.sources))/Buffer.byteLength(JSON.stringify(index.sources)),modelCalls:0,billableTokens:0});
  }
 }
 const summaries=['full','bm25-4','bm25-24','adaptive'].map(method=>{const r=rows.filter(x=>x.method===method);return {method,cases:r.length,complete:r.filter(x=>x.allRequired).length,recall:r.reduce((n,x)=>n+x.recall,0)/r.length,precision:r.reduce((n,x)=>n+x.precision,0)/r.length,byteRatio:r.reduce((n,x)=>n+x.byteRatio,0)/r.length,retrievalMedianMs:percentile(r.map(x=>x.retrievalMs),.5),retrievalP95Ms:percentile(r.map(x=>x.retrievalMs),.95)};});
 const scales=[];
 for(const size of [100,1000,10000]){
  const archive=Array.from({length:size},(_,i)=>({role:i%2?'assistant':'user',nodeId:'N'+Math.floor(i/2)%100,treeId:'T',content:'工作节点'+Math.floor(i/2)%100+'的库存配置与报告约定，标记 '+i+' Ω，保持输入与接口，精确原文不得截断。'}));
  const start=performance.now(),index=buildLocalIndex(archive),coldIndexMs=performance.now()-start,times=[];
  for(let i=0;i<100;i++){const r=retrieveAdaptive(index,{query:'库存报告约定',nodeId:'N'+i%100,treeId:'T'});times.push(r.retrievalMs);}
  scales.push({messages:size,coldIndexMs,queries:100,warmMedianMs:percentile(times,.5),warmP95Ms:percentile(times,.95),modelCalls:0,billableTokens:0});
 }
 const manifest=Object.fromEntries(await Promise.all(['scripts/assistant-recall-local-v31.mjs','scripts/assistant-recall-adaptive-v33.mjs','scripts/experiment-retrieval-local-v31.mjs','scripts/experiment-retrieval-stress-v32.mjs','scripts/experiment-retrieval-adaptive-v33.mjs'].map(async f=>[f,sha(await readFile(f))])));
 const report={schema:'local-retrieval-adaptive/v33',createdAt:new Date().toISOString(),manifest,scope:'Fresh seeds192..287; policy frozen before scoring. Same workload templates, not external distribution validation. Adaptive is node-scene if metadata is complete, all positive BM25 candidates otherwise; empty lexical match returns full scope. Precision/bytes record over-recall. 100 warm in-memory queries per size, indexes still rebuilt on changed archive; not a proven production incremental cache.',summaries,scales,rows};await writeFile(out,JSON.stringify(report,null,2)+'\n');return report;
}
if(process.argv[1]===import.meta.filename){const r=await runAdaptive(process.argv[2]||'docs/agent-context-research/local-retrieval-adaptive-v33.json');console.log(JSON.stringify({summaries:r.summaries,scales:r.scales},null,2));}
