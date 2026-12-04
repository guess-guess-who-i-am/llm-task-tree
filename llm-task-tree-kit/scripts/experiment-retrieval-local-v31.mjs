import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {buildLocalIndex,retrieveLocal,terms} from './assistant-recall-local-v31.mjs';
import {recallCaseIds,recallFixture} from './assistant-recall-fixtures-v27.mjs';
import {sha} from './assistant-recall-memory-v27.mjs';

// Public dialogue and private expected sources are separated. The retriever
// never receives `gold`, family labels, seed, or evaluator results.
export function retrievalFixture(seed){
 const families=['literal','paraphrase','indirect','collision','correction','mixed'],family=families[seed%families.length];
 const topics=['库存补货','会员折扣','预约排队','文件归档','预算汇总','通知去重','日志轮换','租约续期','报价审批','退款结算'];
 const topic=topics[(seed*7)%topics.length],nodeId='N_'+((seed*13)%97),treeId='T_'+(seed%3),archive=[],gold=[];
 const withScope=seed%4!==0;
 const add=(role,content,node=nodeId,required=false)=>{const id='m'+archive.length;archive.push({role,content,...(withScope?{nodeId:node,treeId}:{})});if(required)gold.push(id);};
 const insert=(seed*17)%23+2;
 for(let i=0;i<40+seed%17;i++){
  if(i===insert){add('user','讨论'+topic+'，给我两种实现方式。',nodeId,true);add('assistant','第一种只演示；第二种使用动态配置，保持编号字符串，不改输入。'+topic+'接口是applyPolicy(input, config)，配置系数为'+(seed+2)+'.25，错误标签为“校验  Ω”。',nodeId,true);add('user','采用第二种，第一种不要。',nodeId,true);}
  if(i===insert+8){add('user','继续'+topic+'的报告约定。',nodeId,true);add('assistant','报告保留原引文和来源ID；输出文件report.json，tag逐字使用“核对  Ξ”，不是之前的演示标签。',nodeId,true);add('user','接受报告约定。',nodeId,true);}
  if(i===insert+12&&family==='correction'){add('user',topic+'最新更正：只把系数改为'+(seed+5)+'.75，其他约定不变。',nodeId,true);add('assistant','确认，仅更正系数；保持输出接口和报告标签。',nodeId,true);}
  const same=family==='collision'?topic:topics[(i+seed+1)%topics.length];
  add('user',same+'另一个分支的展示方案：布局、颜色、工具提示和按钮，不改变其它节点约定。','N_OTHER_'+i);
  add('assistant',same+'先保留说明，再展开细节。这是界面建议，不实施原接口，也不更改原来的报告。','N_OTHER_'+i);
 }
 const query=family==='indirect'?'沿用之前接受的第二种及报告约定，继续实施':family==='paraphrase'?topic+'照上次拍板的办法落地，恢复精确接口、配置和交付标签':family==='mixed'?topic+' implement accepted API and report.json contract':topic+'实施已接受第二种及报告约定，继承接口、参数和精确标签，若有更正采用最新的';
 return {input:{archive,query,...(withScope?{nodeId,treeId}:{})},gold,family,seed};
}
export function scoreSources(found,gold,total){
 const ids=new Set(found.sourceIds),matched=gold.filter(id=>ids.has(id)).length;
 return {recall:matched/gold.length,precision:ids.size?matched/ids.size:0,allRequired:matched===gold.length,selected:ids.size,total,missed:gold.filter(id=>!ids.has(id))};
}
export async function runLocalStudy(out){
 const methods=[{id:'full',method:'full',k:1},{id:'scene',method:'scene',k:4},{id:'hybrid-4-no-backlink',method:'hybrid',k:4,acceptanceBack:false},...[2,4,8,12].flatMap(k=>['bm25','hybrid'].map(method=>({id:method+'-'+k,method,k})))];
 const fixtures=Array.from({length:96},(_,seed)=>retrievalFixture(seed));
 const legacy=recallCaseIds.flatMap(id=>{const f=recallFixture(id);return f.stages.map((query,stage)=>({input:{archive:f.archive,query},gold:['m1','m2','m19','m20'],family:'legacy-'+id,seed:1000+stage}));});
 const rows=[];
 for(const f of [...fixtures,...legacy]){
  const before=performance.now(),index=buildLocalIndex(f.input.archive),indexMs=performance.now()-before;
  for(const m of methods){const result=retrieveLocal(index,{...f.input,...m}),s=scoreSources(result,f.gold,index.sources.length);rows.push({seed:f.seed,split:f.seed<32?'development':'heldout',family:f.family,method:m.id,...s,indexMs,retrievalMs:result.retrievalMs,sourceBytes:Buffer.byteLength(JSON.stringify(result.sources)),archiveBytes:Buffer.byteLength(JSON.stringify(index.sources)),modelCalls:0,billableTokens:0});}
 }
 const quantile=(a,p)=>[...a].sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*p))];
 const summaries=[];
 for(const split of ['development','heldout'])for(const m of methods){const rs=rows.filter(r=>r.split===split&&r.method===m.id);summaries.push({split,method:m.id,cases:rs.length,recall:rs.reduce((n,r)=>n+r.recall,0)/rs.length,complete:rs.filter(r=>r.allRequired).length,precision:rs.reduce((n,r)=>n+r.precision,0)/rs.length,byteRatio:rs.reduce((n,r)=>n+r.sourceBytes/r.archiveBytes,0)/rs.length,retrievalMedianMs:quantile(rs.map(r=>r.retrievalMs),.5),retrievalP95Ms:quantile(rs.map(r=>r.retrievalMs),.95),indexMedianMs:quantile(rs.map(r=>r.indexMs),.5)});}
 const manifest=Object.fromEntries(await Promise.all(['scripts/assistant-recall-local-v31.mjs','scripts/experiment-retrieval-local-v31.mjs','scripts/assistant-recall-fixtures-v27.mjs'].map(async f=>[f,sha(await readFile(f))])));
 const result={schema:'local-retrieval/v31',createdAt:new Date().toISOString(),manifest,scope:'Synthetic Chinese/mixed-language source recall. Stable full originals, no learned embeddings. Gold never enters retriever. Seeds0..31 development,32..95 and six old requests heldout. Byte ratios are payload proxies, not model tokens; independent actual work study required.',methods,summaries,rows};
 await mkdir(path.dirname(out),{recursive:true});await writeFile(out,JSON.stringify(result,null,2)+'\n');return result;
}
if(process.argv[1]===import.meta.filename){const out=path.resolve(process.argv[2]||'docs/agent-context-research/local-retrieval-v31.json');const report=await runLocalStudy(out);console.log(JSON.stringify(report.summaries,null,2));}
