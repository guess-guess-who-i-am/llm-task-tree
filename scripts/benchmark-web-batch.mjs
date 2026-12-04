import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
const base=process.env.SEARCH_BENCH_BASE || 'http://127.0.0.1:5518';
const output=path.resolve(process.argv[2] || 'docs/web-search-research/batch-live.json');
const queries=[
 'LLMCompiler ICML parallel function calling',
 'SearXNG concurrent engines search timeout',
 'GPT Researcher concurrent queries research asyncio gather',
 'LangChain open deep research parallel searches URL deduplication',
 'Firecrawl batch scrape concurrency queue',
 'reciprocal rank fusion SIGIR retrieval multiple queries',
 'HyDE ACL retrieval query expansion',
 'WebThinker NeurIPS 2025 deep research search',
 'Search R1 reinforcement learning search tool',
 'W&D Scaling Parallel Tool Calling Efficient Deep Research Agents',
 'web search engine query drift irrelevant results site operator',
 'parallel web retrieval connection pooling rate limiting',
 'multi query retrieval search diverse evidence',
 'search engine scraping anti bot empty results DuckDuckGo',
 'public document retrieval parallel full text PDF'
];
await mkdir(path.dirname(output),{recursive:true});
async function run(label,concurrency,refresh){
 const started=performance.now();
 const response=await fetch(base+'/api/web-search/batch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({queries,topK:15,concurrency,refresh}),signal:AbortSignal.timeout(180000)});
 const result=await response.json();if(!response.ok)throw new Error(JSON.stringify(result));
 console.log(label,JSON.stringify({elapsedMs:Math.round(performance.now()-started),counts:result.counts,timing:result.timing,warnings:result.queries?.filter(x=>x.warnings?.length).length}));
 return {label,elapsedMs:Math.round(performance.now()-started),...result};
}
const records=[];
const modes=[['parallel-cold',100,true],['parallel-cache',100,false],['serial-cold',1,true],['parallel-repeat',100,true]];
for(const [label,c,refresh] of process.argv.includes('--single')?modes.slice(0,2):modes){
 records.push(await run(label,c,refresh));await writeFile(output,JSON.stringify({base,at:new Date().toISOString(),queries,records},null,2));
}
