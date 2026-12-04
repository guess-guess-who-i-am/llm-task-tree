import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';
const runtime=await createSharedAgentRuntime({cwd:process.cwd()});
const report={at:new Date().toISOString(),tools:runtime.tools.map(x=>x.function.name).filter(x=>x.includes('web_search'))};
try {
 assert.ok(report.tools.includes('web_search_batch'));
 assert.ok((await runtime.call('skills_list',{query:'parallel-web-research'})).skills.length,'skill discoverable');
 const started=performance.now();
 report.search=await runtime.call('web_search_batch',{queries:[{query:'LLMCompiler ICML parallel function calling',direction:'parallel'},{query:'WebThinker NeurIPS 2025 deep research search',direction:'research'}],topK:5});
 report.elapsedMs=Math.round(performance.now()-started);assert.equal(report.search.counts.queries,2);
 // Availability of relevant live results is reported separately from contract validity.
 report.liveRelevant=report.search.results.some(x=>/LLMCompiler|WebThinker/i.test(x.title));
 report.contractOk=true;
}catch(error){report.contractOk=false;report.error=error.message;process.exitCode=1;}
finally{await runtime.close();await mkdir('docs/web-search-research',{recursive:true});await writeFile('docs/web-search-research/runtime-live.json',JSON.stringify(report,null,2));console.log(JSON.stringify({contractOk:report.contractOk,liveRelevant:report.liveRelevant,elapsedMs:report.elapsedMs,counts:report.search?.counts,error:report.error}));}
