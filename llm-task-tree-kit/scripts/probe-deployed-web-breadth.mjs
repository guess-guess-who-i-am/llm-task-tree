import {writeFile} from 'node:fs/promises';

// Read-only deployed-service verification; not a model call or business task.
const query='LLMCompiler ICML parallel function calling';
const records=await Promise.all([5518,5505].flatMap(port=>[undefined,15].map(async topK=>{
  const start=performance.now();
  try {
    const response=await fetch(`http://127.0.0.1:${port}/api/web-search/batch`,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({queries:[query],...(topK===undefined?{}:{topK})}),
      signal:AbortSignal.timeout(90000)
    });
    const body=await response.json(),count=body.results?.length;
    return {port,requestedTopK:topK??'default',httpStatus:response.status,
      elapsedMs:performance.now()-start,count,counts:body.counts,timing:body.timing,
      ok:response.ok&&body.queries?.[0]?.status==='completed'&&count===(topK??10)};
  }catch(error){return {port,requestedTopK:topK??'default',elapsedMs:performance.now()-start,ok:false,error:error.message};}
})));
const report={at:new Date().toISOString(),query,records};
await writeFile('docs/web-search-research/ranking-experiment/deployed-default-live.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
process.exitCode=records.every(record=>record.ok)?0:1;
