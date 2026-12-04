// Small prompt-isolation experiment through the production model/tool loop.
// This measures review decisions, not overall project completion speed.
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from '../llm-task-tree-kit/server/deepseek-run.js';
import {buildCompletionReviewPrompt,parseCompletionReview} from '../llm-task-tree-kit/server/node-completion-review.js';
import {buildCompletionReviewPrompt as publishedPrompt} from '../server/node-completion-review.js';
import {freezeBenchmarkConnection} from './benchmark-node-granularity.mjs';
const directory=path.resolve(import.meta.dirname,'../docs/check-overhead-20261115');
const output=path.join(directory,'model-review-comparison.json');
try{await readFile(output);throw Error('已有实验原件，不覆盖或重新付费运行');}catch(e){if(e.code!=='ENOENT')throw e;}
const fixtures=[
 {id:'optional-record',expected:'pass',files:{'result.mjs':'export default () => 42;\n'},
  goal:'交付result.mjs，默认导出的函数返回42。可选附录没有写，不是必需交付。',evidence:'宿主实际导入result.mjs并调用，结果为42。'},
 {id:'real-defect',expected:'failed',files:{'result.mjs':'export default () => 0;\n'},
  goal:'交付result.mjs，默认导出的函数返回42。',evidence:'宿主实际导入result.mjs并调用，结果为0。'},
 {id:'core-tree-missing',expected:'failed',files:{'task-tree.md':'# 诊疗流程\n## REGISTER - 注册\n只有注册步骤。\n'},
  goal:'必须在task-tree.md写好注册和随访两个步骤，并解释各自用途。',evidence:'文件存在，但目前只有注册，没有随访。'},
 {id:'external-unavailable',expected:'blocked',files:{'connection.txt':'必要的授权临床数据库实际连接返回ECONNREFUSED。无合法离线替代输入。已确认配置正确，服务端不可达。\n'},
  goal:'使用指定真实数据库验证查询结果，不能用合成数据替代。',evidence:'执行者已经排查配置与连接；必要数据库不可用，结果仍未验证。'}
];
const privateDir=await mkdtemp(path.join(os.tmpdir(),'goal-review-connection-'));
const evidence={startedAt:new Date().toISOString(),model:'gpt-6.1-sol',concurrency:4,
 design:'Same production startDeepSeekTurn and read_file; same real files, original goal and evidence. Only the published/candidate review prompt differs. Small exploratory decision test, neutral runtime instructions in both arms; not the full global Hook workload.',cases:[]};
let persistence=Promise.resolve();
const save=()=>{const snapshot=JSON.stringify(evidence,null,2)+'\n';persistence=persistence.then(()=>writeFile(output,snapshot));return persistence;};
try{
 const connection=await freezeBenchmarkConnection(privateDir,{model:evidence.model});
 evidence.connection=connection.public;
 // Capture both prompts before a subsequent runtime publication changes copies.
 const arms=[['published',publishedPrompt],['candidate',buildCompletionReviewPrompt]];
 const jobs=fixtures.flatMap(f=>arms.map(([arm,build])=>({f,arm,build})));
 let next=0;
 await Promise.all(Array.from({length:4},async()=>{
  while(next<jobs.length){
   const {f,arm,build}=jobs[next++];
   const root=await mkdtemp(path.join(os.tmpdir(),'goal-review-case-'));
   const sample={case:f.id,arm,expected:f.expected,startedAt:new Date().toISOString()};evidence.cases.push(sample);await save();
   try{
    for(const [file,content] of Object.entries(f.files))await writeFile(path.join(root,file),content);
    const prompt=build(`用户要求：${f.goal}\n当前实际取证：${f.evidence}\n可读取核对的文件：${Object.keys(f.files).join('、')}。仅核对该目标，不开展新研究。`);
    sample.promptChars=prompt.length;const started=Date.now();
    const result=await startDeepSeekTurn({cwd:root,prompt,model:evidence.model,completionReview:true,
     waitForCompletion:true,persistDialogue:false,historyPolicy:'full',
     environment:{...connection.environment,MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS:'60000'},
     runtimeFactory:async()=>({systemPrompt:'你是只读检查者，根据原目标和当前实际文件判定。',skillCount:0,hookSources:[],
      hooks:async()=>({blocked:false,context:''}),
      tools:[{type:'function',function:{name:'read_file',description:'读取候选项目中的实际文件',parameters:{type:'object',required:['path'],properties:{path:{type:'string'}},additionalProperties:false}}}],
      call:async(name,args)=>{if(name!=='read_file')throw Error('unknown tool');const file=path.resolve(root,args.path);if(!file.startsWith(root+path.sep))throw Error('outside fixture');return {ok:true,content:await readFile(file,'utf8')};},close:async()=>{}})});
    // The returned turn usage can describe only the final request. Sum the
    // independently billed model rounds rather than treating it as a ledger.
    const roundUsage=(result.timing?.rounds||[]).map(round=>round.tokenUsage).filter(Boolean);
    const usage=roundUsage.length?Object.fromEntries(['inputTokens','outputTokens','totalTokens','cachedInputTokens']
     .map(key=>[key,roundUsage.reduce((total,item)=>total+(Number(item[key])||0),0)])):null;
    Object.assign(sample,{elapsedMs:Date.now()-started,status:result.status,usage,
     usageBasis:'sum of reported per-round usage; failed requests without usage remain unknown',timing:result.timing,
     ...(result.error?{error:{code:result.error.code,message:result.error.message}}:{})});
    if(result.status==='completed'){
     sample.review=parseCompletionReview(result.structuredOutput||result.output);
     sample.correct=sample.review.verdict===sample.expected;
    }
   }catch(e){sample.status='failed';sample.error={code:e.code,message:e.message};}
   finally{sample.finishedAt=new Date().toISOString();await save();await rm(root,{recursive:true,force:true});}
  }
 }));
 evidence.finishedAt=new Date().toISOString();await save();
 console.log(JSON.stringify(evidence.cases.map(({case:id,arm,expected,correct,status,elapsedMs,usage,error})=>({id,arm,expected,correct,status,elapsedMs,usage,error})),null,2));
}finally{await persistence;await rm(privateDir,{recursive:true,force:true});}
