// Read-only production diagnosis: public research retrieval, no IDE mutations.
import {mkdir,writeFile} from 'node:fs/promises';
import {createTaskTreeAgentTools} from '../server/task-tree-agent-tools.js';
import {createAgentWebTools} from '../server/agent-web-tools.js';

const folder='docs/review-critical-path-20261019';
await mkdir(folder,{recursive:true});
const tree=await createTaskTreeAgentTools({cwd:process.cwd(),environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'}});
const web=createAgentWebTools({cwd:process.cwd(),env:process.env,search:args=>tree.call('task_tree_knowledge',args)});
const queries=[
  {direction:'实际并行检查与负载',query:'pytest xdist parallel tests slower than sequential stackoverflow'},
  {direction:'编译工具依赖并行',query:'LLMCompiler ICML 2024 parallel function calling dependency join'},
  {direction:'短任务调度与长尾',query:'Sparrow distributed low latency scheduling SOSP 2013'},
  {direction:'长尾剩余时间',query:'Improving MapReduce Performance Heterogeneous Environments LATE OSDI 2008'},
  {direction:'动态任务窃取与粒度',query:'Blumofe Leiserson scheduling multithreaded computations work stealing work span'},
  {direction:'增量验证和缓存',query:'Bazel Skyframe incremental evaluation dependency invalidation action cache'},
  {direction:'Agent分工边界',query:'Anthropic multi agent research system parallel subagents token task delegation 2025'},
  {direction:'并行审查成熟产品',query:'Anthropic Code Review multiple agents parallel 2026'},
  {direction:'相关获奖数据流论文',query:'Naiad timely dataflow SOSP 2013 best paper incremental'},
  {direction:'Nature团队核验适用边界',query:'Nature Virtual Lab AI agents 2025 parallel team meetings'},
  {direction:'高星检查仓库',query:'qodo-ai pr-agent parallel asyncio gather review GitHub'}
];
try{
  const supplementOnly=process.argv.includes('--supplement-only');
  if(!supplementOnly){
  const started=Date.now();
  const result=await web.web_search_batch({queries,topK:10,concurrency:100});
  await writeFile(folder+'/search.json',JSON.stringify({at:new Date().toISOString(),elapsedMs:Date.now()-started,...result},null,2)+'\n');
  console.log(JSON.stringify({elapsedMs:Date.now()-started,counts:result.counts,queries:result.queries?.map(q=>({direction:q.direction,status:q.status,warnings:q.warnings,failures:q.failures,results:q.resultUrls?.slice(0,5)}))}));
  }
  const sources=supplementOnly?[
    {id:'late-full',url:'https://www.usenix.org/legacy/events/osdi08/tech/full_papers/zaharia/zaharia_html/index.html'},
    {id:'so-parallel-slower',url:'https://stackoverflow.com/questions/42288175/why-does-pytest-xdist-make-my-tests-run-slower-not-faster'},
    {id:'so-test-load',url:'https://stackoverflow.com/questions/4637036/is-there-a-way-to-control-how-pytest-xdist-runs-tests-in-parallel'},
    {id:'claude-review',url:'https://claude.com/resources/articles/code-review'},
    {id:'naiad',url:'https://www.microsoft.com/en-us/research/publication/naiad-a-timely-dataflow-system-2'},
    {id:'virtual-lab',url:'https://www.nature.com/articles/s41586-025-09442-9'}
  ]:[
    {id:'llmcompiler',url:'https://proceedings.mlr.press/v235/kim24y.html'},
    {id:'anthropic-research',url:'https://www.anthropic.com/engineering/multi-agent-research-system'},
    {id:'skyframe',url:'https://bazel.build/reference/skyframe'},
    {id:'late',url:'https://www.usenix.org/conference/osdi-08/improving-mapreduce-performance-heterogeneous-environments'},
    {id:'langgraph-send',url:'https://raw.githubusercontent.com/langchain-ai/langgraph/main/libs/langgraph/langgraph/types.py'},
    {id:'pr-agent-suggestions',url:'https://raw.githubusercontent.com/qodo-ai/pr-agent/main/pr_agent/tools/pr_code_suggestions.py'},
    {id:'microsoft-conductor',url:'https://opensource.microsoft.com/blog/2026/05/14/conductor-deterministic-orchestration-for-multi-agent-ai-workflows'}
  ];
  const fetched=await Promise.all(sources.map(async source=>{
    const started=Date.now();
    try{
      const page=await web.fetch_url({url:source.url});
      await writeFile(folder+'/'+source.id+'.txt',page.content);
      await writeFile(folder+'/'+source.id+'.json',JSON.stringify({...page,contentFile:source.id+'.txt',content:undefined},null,2)+'\n');
      return {...source,status:'fetched',elapsedMs:Date.now()-started,chars:page.content.length,title:page.title};
    }catch(error){return {...source,status:'failed',elapsedMs:Date.now()-started,error:error.message};}
  }));
  await writeFile(folder+(supplementOnly?'/retrieval-supplement.json':'/retrieval.json'),JSON.stringify({at:new Date().toISOString(),sources:fetched},null,2)+'\n');
  console.log(JSON.stringify({sources:fetched}));
}finally{await tree.close();}
