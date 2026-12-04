import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createAgentWebTools} from '../server/agent-web-tools.js';
const hundred=process.argv.includes('--hundred');
const dir=hundred?'docs/web-search-research/hundred-pages':'docs/web-search-research/fulltext';await mkdir(dir,{recursive:true});
const web=createAgentWebTools({cwd:process.cwd(),env:process.env});
const knownUrls=[
 'https://proceedings.mlr.press/v235/kim24y.html',
 'https://aclanthology.org/2023.acl-long.99/',
 'https://aclanthology.org/2021.acl-long.316/',
 'https://proceedings.neurips.cc/paper_files/paper/2025/hash/ae03bdef276132fae089692445725635-Abstract-Conference.html',
 'https://arxiv.org/html/2312.04511v3',
 'https://arxiv.org/html/2602.07359v1',
 'https://docs.searxng.org/admin/settings/settings_outgoing.html',
 'https://raw.githubusercontent.com/SqueezeAILab/LLMCompiler/main/src/llm_compiler/task_fetching_unit.py',
 'https://raw.githubusercontent.com/langchain-ai/open_deep_research/main/src/open_deep_research/utils.py',
 'https://raw.githubusercontent.com/firecrawl/firecrawl/main/apps/api/src/controllers/v2/batch-scrape.ts',
 'https://raw.githubusercontent.com/searxng/searxng/master/searx/search/__init__.py',
 'https://raw.githubusercontent.com/assafelovic/gpt-researcher/master/gpt_researcher/skills/researcher.py'
];
const urls=hundred?JSON.parse(await readFile('docs/web-search-research/batch-quality-final.json')).records[0].results.slice(0,100).map(x=>x.url):knownUrls;
const start=performance.now();const records=await Promise.all(urls.map(async(url,index)=>{
 const began=performance.now();
 try{const result=await web.fetch_url({url});await writeFile(`${dir}/${index}.json`,JSON.stringify(result,null,2));return {url,index,status:'completed',elapsedMs:Math.round(performance.now()-began),bytes:result.bytes,characters:result.content.length,truncated:result.truncated,title:result.title,suspectedChallenge:/just a moment|access denied|captcha|verify you are human|attention required/i.test(result.title),path:`${dir}/${index}.json`};}
 catch(error){return {url,index,status:'failed',elapsedMs:Math.round(performance.now()-began),error:error.message};}
}));
const report={at:new Date().toISOString(),totalMs:Math.round(performance.now()-start),requests:urls.length,completed:records.filter(x=>x.status==='completed').length,records};
await writeFile(hundred?'docs/web-search-research/hundred-pages-live.json':'docs/web-search-research/fulltext-live.json',JSON.stringify(report,null,2));console.log(JSON.stringify({totalMs:report.totalMs,requests:report.requests,completed:report.completed,failures:records.filter(x=>x.status==='failed'),suspectedChallenges:records.filter(x=>x.suspectedChallenge)}));
