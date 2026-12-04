import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
const base=process.env.SEARCH_BENCH_BASE || 'http://127.0.0.1:5505';
const output=path.resolve(process.argv[2] || 'docs/web-search-research/baseline.json');
const queries=[
  'LLMCompiler ICML 2024 parallel function calling',
  'Nature Science AI deep research agent parallel literature search',
  'ICML ICLR SIGIR 2025 multi query retrieval search agent',
  'NeurIPS 2025 concurrent web search research agent',
  'reciprocal rank fusion SIGIR 2009 Cormack Clarke',
  'SIGIR 2024 query expansion large language models Query2doc',
  'SearXNG parallel engine search GitHub',
  'GPT Researcher concurrent search async GitHub',
  'open deep research LangChain parallel async GitHub',
  'Open WebSearch parallel search engines cache GitHub'
];
const start=performance.now();const records=[];
await mkdir(path.dirname(output),{recursive:true});
const normalize=value=>{try{const u=new URL(value);u.hash='';for(const key of [...u.searchParams.keys()])if(/^(utm_|fbclid|gclid)/i.test(key))u.searchParams.delete(key);return u.href.replace(/\/$/,'');}catch{return value;}};
await Promise.all(queries.map(async(query,index)=>{
  const started=performance.now();let record;
  try{const response=await fetch(base+'/api/web-search/search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,topK:15}),signal:AbortSignal.timeout(60000)});const data=await response.json();record={index,query,status:response.status,elapsedMs:Math.round(performance.now()-started),...data};}
  catch(error){record={index,query,error:error.message,elapsedMs:Math.round(performance.now()-started)};}
  records.push(record);console.log(JSON.stringify({index,elapsedMs:record.elapsedMs,count:record.results?.length || 0,error:record.error,failures:record.failures}));
}));
const urls=records.flatMap(r=>(r.results || []).map(x=>normalize(x.url)));
const report={startedAt:new Date(Date.now()-(performance.now()-start)).toISOString(),base,totalMs:Math.round(performance.now()-start),queries:queries.length,rawResults:urls.length,uniqueResults:new Set(urls).size,records:records.sort((a,b)=>a.index-b.index)};
await writeFile(output,JSON.stringify(report,null,2));console.log(JSON.stringify({...report,records:undefined,output}));
