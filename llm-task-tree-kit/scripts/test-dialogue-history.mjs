import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
const source=path.resolve(import.meta.dirname,'..');
const cwd=await mkdtemp(path.join(os.tmpdir(),'dialogue-history-'));
await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 验证文字\n- Problem: 如何恢复完整历史？\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,TASK_TREE_PROJECT_ROOT:cwd,PORT:'0'},stdio:['ignore','pipe','pipe']});
child.stderr.on('data',()=>{});
const url=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(new Error('server startup timeout')),10_000);child.stdout.setEncoding('utf8').on('data',chunk=>{text+=chunk;const match=text.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);});
try {
  const question='问题全文'.repeat(3000),answer='回答全文'.repeat(5000);
  const turns=Array.from({length:30},(_,i)=>({id:'turn-'+i,question:question+i,models:{main:{answer:answer+i,toolEvents:[{query:'TRANSIENT_TOOL_SENTINEL'}]}},autoRetrieval:{executedQuery:'TRANSIENT_RETRIEVAL_SENTINEL'}}));
  const history=Array.from({length:30},(_,i)=>({id:'kb-'+i,kind:'ask',query:question+i,answer:answer+i,results:[{content:'TRANSIENT_SEARCH_SENTINEL'}]}));
  for(const [api,body] of [['/api/model-conversations',{nodes:{ROOT:turns}}],['/api/knowledge/history',{history}]]){
    const res=await fetch(url+api,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(res.status,200,await res.text());
  }
  const model=await(await fetch(url+'/api/model-conversations')).json();assert.equal(model.nodes.ROOT.length,30);assert.equal(model.nodes.ROOT[0].question,question+'0');assert.equal(model.nodes.ROOT[29].models.main.answer,answer+'29');
  const kb=await(await fetch(url+'/api/knowledge/history')).json();assert.equal(kb.history.length,30);assert.equal(kb.history[0].answer,answer+'0');
  for(const file of ['model-node-conversations.json','knowledge-chat-history.json'])assert.ok(!(await readFile(path.join(cwd,file),'utf8')).includes('TRANSIENT_'));
  console.log(JSON.stringify({ok:true,modelTurns:30,knowledgeTurns:30,questionChars:question.length,answerChars:answer.length,toolResultsStored:false}));
}finally{const stopped=new Promise(r=>child.once('close',r));child.kill('SIGTERM');await stopped;}
