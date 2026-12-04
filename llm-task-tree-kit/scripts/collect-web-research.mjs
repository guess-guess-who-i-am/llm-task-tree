import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createAgentWebTools} from '../server/agent-web-tools.js';
const directory='docs/web-search-research/sources';
await mkdir(directory,{recursive:true});
const web=createAgentWebTools({cwd:process.cwd(),env:process.env});
const sources=[
 ['webthinker-paper','https://proceedings.neurips.cc/paper_files/paper/2025/hash/ae03bdef276132fae089692445725635-Abstract-Conference.html'],
 ['deepresearch-definition','https://nips.cc/virtual/2025/124586'],
 ['gar-paper','https://aclanthology.org/2021.acl-long.316/'],
 ['rrf-paper','https://research.google/pubs/reciprocal-rank-fusion-outperforms-condorcet-and-individual-rank-learning-methods/'],
 ['llmcompiler-dispatch','https://raw.githubusercontent.com/SqueezeAILab/LLMCompiler/main/src/llm_compiler/task_fetching_unit.py'],
 ['firecrawl-batch','https://raw.githubusercontent.com/firecrawl/firecrawl/main/apps/api/src/controllers/v2/batch-scrape.ts'],
 ['llmcompiler-paper','https://proceedings.mlr.press/v235/kim24y.html'],
 ['hyde-paper','https://aclanthology.org/2023.acl-long.99/'],
 ['query2doc-paper','https://aclanthology.org/2023.emnlp-main.585/'],
 ['width-depth-preprint','https://arxiv.org/abs/2602.07359'],
 ['nature-paper2agent','https://www.nature.com/articles/s41586-026-11044-y'],
 ['nature-eye-review','https://www.nature.com/articles/s41433-025-04138-w'],
 ['stackoverflow-concurrency','https://api.stackexchange.com/2.3/questions/40639432/answers?site=stackoverflow&sort=votes&filter=withbody'],
 ['gpt-researcher-retriever','https://raw.githubusercontent.com/assafelovic/gpt-researcher/master/gpt_researcher/actions/retriever.py'],
 ['gpt-researcher-query','https://raw.githubusercontent.com/assafelovic/gpt-researcher/master/gpt_researcher/actions/query_processing.py'],
 ['langchain-research','https://raw.githubusercontent.com/langchain-ai/open_deep_research/main/src/open_deep_research/deep_researcher.py'],
 ['langchain-utils','https://raw.githubusercontent.com/langchain-ai/open_deep_research/main/src/open_deep_research/utils.py'],
 ['searx-search','https://raw.githubusercontent.com/searxng/searxng/master/searx/search/__init__.py'],
 ['searx-processor','https://raw.githubusercontent.com/searxng/searxng/master/searx/search/processors/online.py']
];
for(const [repo,branch,pattern] of [['SqueezeAILab-LLMCompiler','main',/fetch|compiler|executor|schedule/i],['mendableai-firecrawl','main',/batch.*scrape|concurrency-limiter|worker\.ts$/i]]){
 const tree=JSON.parse(await readFile(`${directory}/${repo}-tree.json`));
 console.log(repo,tree.tree.filter(x=>pattern.test(x.path)).map(x=>x.path).slice(0,25));
}
await Promise.all(sources.map(async([name,url])=>{
 const started=performance.now();
 try{const result=await web.fetch_url({url});await writeFile(`${directory}/${name}.json`,JSON.stringify({url,elapsedMs:Math.round(performance.now()-started),...result},null,2));console.log(name,result.title,result.content.length);}
 catch(error){await writeFile(`${directory}/${name}.json`,JSON.stringify({url,error:error.message}));console.log(name,error.message);}
}));
