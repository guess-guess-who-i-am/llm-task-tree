// Deterministic real runner/HTTP-path comparison. No paid model, no production
// tree edits. Bytes are measured; tokenizer estimates are not billed tokens.
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {estimateContextTokens} from '../server/deepseek-context.js';

const beforeRoot=process.argv.find(a=>a.startsWith('--before='))?.slice(9);
assert.ok(beforeRoot,'--before must point at the frozen pre-fix directory');
const source=await readFile(path.join(beforeRoot,'server/deepseek-run.js'),'utf8');
const code=source.replace(/from (['"])(\.\/[^'"]+)\1/g,(_m,_q,relative)=>
  `from ${JSON.stringify(new URL('../server/'+relative.slice(2),import.meta.url).href)}`)
  .replaceAll('import.meta.url',JSON.stringify(new URL('../server/deepseek-run.js',import.meta.url).href));
const before=(await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))).startDeepSeekTurn;
const root=await mkdtemp(path.join(os.tmpdir(),'review-duplicates-bench-'));
const content='人物事实：保持原有正文和用户约束。\n'.repeat(7000)+'必须保留的唯一尾部验收条件';
const raw={ok:true,path:'people.md',content};
const arms=new Map();
const provider=createServer(async(req,res)=>{
  // Keep multibyte Chinese intact when HTTP splits a code point across chunks.
  req.setEncoding('utf8');
  let text='';for await(const c of req)text+=c;
  const body=JSON.parse(text),state=arms.get(req.url.split('/')[1]);
  const tokens=estimateContextTokens(body.messages,body.tools);
  state.requests.push({bytes:Buffer.byteLength(text),estimatedTokens:tokens,fullCopies:body.messages.filter(m=>{
    if(m.role!=='tool')return false;try{return JSON.parse(m.content).content===content;}catch{return false;}
  }).length});
  const n=state.requests.length;
  const message=n<=5?{tool_calls:[{id:`read-${n}`,type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'people.md'})}}]}:{content:'已核对尾部验收条件，未重复修改。'};
  // Return realistic accepted input accounting so the baseline needs no
  // unrelated artificial summary. The fixture measures duplicate bytes only.
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:Math.ceil(tokens/5),completion_tokens:20}}));
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
try{
  for(const [name,start]of [['before',before],['after',startDeepSeekTurn]]){
    const state={requests:[],reads:0};arms.set(name,state);
    const begin=performance.now();
    const result=await start({cwd:root,prompt:'核对people.md，不损失尾部约束。',historyPolicy:'full',persistDialogue:false,waitForCompletion:true,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}/${name}`,
        MODEL_AGENT_MAIN_API_KEY:'fixture-not-secret',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',
        MODEL_AGENT_MAIN_CONTEXT_WINDOW:'2000000',MODEL_AGENT_MAIN_COMPACTION_THRESHOLD_TOKENS:'1500000'},
      runtimeFactory:async()=>({systemPrompt:'保留全局规则',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''})}),
      tools:[{type:'function',function:{name:'read_file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}}],
      toolHandler:async()=>{state.reads++;return raw;}});
    assert.equal(result.status,'completed',result.error?.message);assert.equal(state.reads,5);
    assert.equal(result.timing.summaryRequests?.length||0,0);assert.equal(state.requests.length,6);
    state.wallMs=performance.now()-begin;
    state.totalRequestBytes=state.requests.reduce((s,r)=>s+r.bytes,0);
    state.totalEstimatedTokens=state.requests.reduce((s,r)=>s+r.estimatedTokens,0);
    state.projectionMs=(result.timing.receiptProjections||[]).reduce((s,p)=>s+p.durationMs,0);
    state.answer=result.messages.at(-1).content;
  }
  const b=arms.get('before'),a=arms.get('after');
  assert.equal(a.answer,b.answer);assert.equal(a.requests.at(-1).fullCopies,1,JSON.stringify(a.requests.at(-1)));assert.equal(b.requests.at(-1).fullCopies,5);
  console.log(JSON.stringify({arms:Object.fromEntries(arms),savedRequestBytes:b.totalRequestBytes-a.totalRequestBytes,
    requestReduction:1-a.totalRequestBytes/b.totalRequestBytes,limitation:'真实HTTP与执行循环、固定工具输出；不是真实模型推理耗时或计费token实验。'},null,2));
}finally{await new Promise(resolve=>provider.close(resolve));await rm(root,{recursive:true,force:true});}
