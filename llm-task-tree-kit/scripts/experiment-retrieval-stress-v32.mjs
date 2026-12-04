// Fresh retrieval stress set after v31 investigation. Wider contract density
// and missing-metadata cases deliberately challenge a small fixed top-k.
import {readFile,writeFile} from 'node:fs/promises';
import {buildLocalIndex,retrieveLocal} from './assistant-recall-local-v31.mjs';
import {retrievalFixture,scoreSources} from './experiment-retrieval-local-v31.mjs';
import {sha} from './assistant-recall-memory-v27.mjs';

export function stressFixture(seed){
 const base=retrievalFixture(seed),{archive,...request}=base.input;
 const rows=structuredClone(archive),gold=[...base.gold],density=2+seed%9;
 const scoped=!!request.nodeId;
 for(let i=0;i<density;i++){
  const node=seed%5===0?'N_OTHER':request.nodeId;
  // This is a public thread identifier, never a hidden expected source ID.
  const metadata=scoped?{nodeId:node,treeId:request.treeId}:{};
  const wanted=seed%5!==0;
  const append=(role,content,required)=>{const id='m'+rows.length;rows.push({role,content,...metadata});if(required)gold.push(id);};
  append('user',wanted?'原节点新增第'+i+'条交付约定：保留它，后面一起实施。':'另一个节点新增约定，不更改原节点。',wanted);
  append('assistant','新增交付约定：报告第'+i+'字段使用精确标记“约束  '+seed+'-'+i+' Ω”，接口参数字段key'+i+'不得丢失。',wanted);
  append('user','接受本条，其它约定继续有效。',wanted);
  for(let j=0;j<3;j++)rows.push({role:j%2?'assistant':'user',content:'其它节点展示改动'+i+'-'+j+'：调整背景，不更改交付。',...(scoped?{nodeId:'N_OTHER_'+i+'_'+j,treeId:request.treeId}:{})});
 }
 // Exact labels/values and gold never enter the query or index metadata.
 return {input:{...request,archive:rows,query:request.query+'。完整落实原节点所有新增交付约定，不能遗漏任何一条。'},gold,density,family:base.family,scoped,seed};
}
export async function runStress(out){
 const methods=[{id:'full',method:'full',k:1},{id:'scene',method:'scene',k:4},...[4,8,12,24].flatMap(k=>['bm25','hybrid'].map(method=>({id:method+'-'+k,method,k})))],rows=[];
 for(let seed=96;seed<192;seed++){
  const f=stressFixture(seed),t=performance.now(),index=buildLocalIndex(f.input.archive),indexMs=performance.now()-t;
  for(const m of methods){const r=retrieveLocal(index,{...f.input,...m});rows.push({seed,family:f.family,scoped:f.scoped,density:f.density,method:m.id,...scoreSources(r,f.gold,index.sources.length),indexMs,retrievalMs:r.retrievalMs,byteRatio:Buffer.byteLength(JSON.stringify(r.sources))/Buffer.byteLength(JSON.stringify(index.sources)),modelCalls:0,billableTokens:0});}
 }
 const summaries=methods.map(m=>{const rs=rows.filter(r=>r.method===m.id),q=(p)=>rs.map(r=>r.retrievalMs).sort((a,b)=>a-b)[Math.floor(rs.length*p)];return {method:m.id,cases:rs.length,complete:rs.filter(r=>r.allRequired).length,recall:rs.reduce((n,r)=>n+r.recall,0)/rs.length,precision:rs.reduce((n,r)=>n+r.precision,0)/rs.length,byteRatio:rs.reduce((n,r)=>n+r.byteRatio,0)/rs.length,retrievalMedianMs:q(.5),retrievalP95Ms:q(.95),scopedComplete:rs.filter(r=>r.scoped&&r.allRequired).length,scopedTotal:rs.filter(r=>r.scoped).length};});
 const manifest=Object.fromEntries(await Promise.all(['scripts/assistant-recall-local-v31.mjs','scripts/experiment-retrieval-local-v31.mjs','scripts/experiment-retrieval-stress-v32.mjs'].map(async f=>[f,sha(await readFile(f))])));
 const report={schema:'local-retrieval-stress/v32',createdAt:new Date().toISOString(),manifest,scope:'Fresh seeds96..191 after v31 development. Variable 2..10 added obligations, node collisions, missing scope metadata. No gold to retrieval, full messages not clipped. Local bytes != API tokens. Synthetic stress, not independent human/paper benchmark.',summaries,rows};await writeFile(out,JSON.stringify(report,null,2)+'\n');return report;
}
if(process.argv[1]===import.meta.filename){const r=await runStress(process.argv[2]||'docs/agent-context-research/local-retrieval-stress-v32.json');console.log(JSON.stringify(r.summaries,null,2));}
