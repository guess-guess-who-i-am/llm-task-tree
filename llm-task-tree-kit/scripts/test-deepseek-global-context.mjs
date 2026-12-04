import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localNetworkEnvironment } from '../server/network-environment.js';
import http from 'node:http';

// Opt-in real gateway exercise. Credentials are loaded by the server, never printed or copied.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cwd = await mkdtemp(path.join(os.tmpdir(), 'deepseek-global-e2e-'));
const mock = process.argv.includes('--mock');
const tree = '# LLM Task Graph\n\n## ROOT - 验证共享全局配置\n- Completion: 进行中\n- Problem: 如何证明模型读取共享技能并真正写入节点？\n- CurrentResult:\n- NextIdea: 验证读取技能和真实落盘。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n- NextPlan: 保留用户备忘\n\n# Edges\n';
await writeFile(path.join(cwd, 'task-tree.md'), tree);
await mkdir(path.join(cwd, '.codex/hooks'), {recursive:true});
await mkdir(path.join(cwd, 'llm-task-tree'), {recursive:true});
await writeFile(path.join(cwd, 'llm-task-tree/setup-task-tree.kitpath'), source);
await writeFile(path.join(cwd, 'AGENTS.md'), '使用全局方法论和技能路由。当前明确执行 ROOT 的验证任务，用户最新要求高于旧焦点。写树前读共享任务树协议和 schema，必须用 task_tree_write 真正落盘并报告 changes。');
for (const file of ['hooks.json','hooks/turn-start.mjs','hooks/stop-postflight.mjs']) await copyFile(path.join(source,'.codex',file),path.join(cwd,'.codex',file));
let provider, mockEnv = {}, requestCount=0;
if(mock) {
  const codexHome=await mkdtemp(path.join(os.tmpdir(),'deepseek-test-codex-'));
  await writeFile(path.join(codexHome,'AGENTS.md'),'FIXTURE_GLOBAL_AGENTS');
  const hook=path.join(codexHome,'hook.mjs');
  await writeFile(hook,`import {appendFile} from 'node:fs/promises'; let s='';for await(const c of process.stdin)s+=c;const i=JSON.parse(s);await appendFile(${JSON.stringify(path.join(cwd,'hook-events.jsonl'))},JSON.stringify({event:i.hook_event_name,session:i.session_id})+'\\n');console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'SHARED_HOOK_'+i.hook_event_name}}));`);
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:Object.fromEntries(['SessionStart','UserPromptSubmit'].map(event=>[event,[{hooks:[{type:'command',command:`'${process.execPath}' '${hook}'`,timeout:5}]}]]))}));
  provider=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
    if(String(body.messages.at(-1)?.content || '').startsWith('宿主 Stop Hook 要求修复')) {
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'已通过任务树工具真正新增节点和连线。'},finish_reason:'stop'}]}));return;
    }
    requestCount++;
    assert.match(body.messages[0].content,/FIXTURE_GLOBAL_AGENTS/);
    assert.match(body.messages[0].content,/SHARED_HOOK_UserPromptSubmit/);
    let message;
    const tools=body.messages.filter(m=>m.role==='tool'&&!m.tool_call_id.startsWith('host-'));
    const call=(name,args)=>({content:null,tool_calls:[{id:'mock-'+requestCount,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    if(requestCount===1)message=call('skills_read',{name:'/Users/pku1727/.agents/skills/method-task-tree/SKILL.md'});
    else if(requestCount===2)message=call('task_tree_focus',{});
    else if(requestCount===3)message=call('task_tree_write',{reason:'验证工具新增节点',markdown:tree.replace('- CurrentResult:\n','- CurrentResult: 已读取共享全局技能并通过工具新增测试节点；宿主还需核验磁盘。\n').replace('# GraphState','## N1 - 验证真实落盘\n- Completion: 进行中\n- Problem: 如何证明节点被真实写入？\n- CurrentResult: 已通过工具写入测试节点，等待宿主读取磁盘核验。\n\n# GraphState')+'\n## E1 - 落盘验证\n- Endpoints: ROOT, N1\n- Label: 验证\n'});
    else if(requestCount===4)message={content:'已通过任务树工具真正新增节点和连线。'};
    else if(requestCount===5){assert.equal(tools.length,0,'new turn retains dialogue, not old tool results');assert.ok(body.messages.some(m=>m.role==='assistant'&&m.content.includes('真正新增')));message=call('task_tree_write',{nodeId:'N1',fields:{CurrentResult:'宿主已核验测试节点与连线落盘，续聊更新也已写入。'},reason:'验证续聊字段更新'});}
    else if(requestCount===7){assert.equal(tools.length,0);assert.ok(body.messages.some(m=>m.role==='assistant'&&m.content==='已更新真实节点。'));message={content:'重启后仍记得上一轮的真实节点更新。'};}
    else message={content:'已更新真实节点。'};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
  });
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));
  mockEnv={CODEX_HOME:codexHome,MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'mock-fixture',MODEL_AGENT_MAIN_MODEL:'mock-model'};
}
let child = spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...await localNetworkEnvironment(),...mockEnv,PORT:'0',TASK_TREE_PROJECT_ROOT:cwd,TASK_TREE_NO_OPEN:'1'},stdio:['ignore','pipe','pipe']});
let serverLog='', errorLog='';
child.stderr.setEncoding('utf8').on('data',s=>{errorLog+=s;});
let url = await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('test server start timeout')),10000);
  child.stdout.setEncoding('utf8').on('data',s=>{serverLog+=s;const found=serverLog.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(found){clearTimeout(timer);resolve(found[1]);}});
  child.once('error',reject);
});
const events=[];
console.log(JSON.stringify({fixture:cwd,url}));
try {
  const started=Date.now();
  const prompt='这是实际执行测试：先 skills_read 读取 agents:method-task-tree 的完整正文（若同名则选全局路径 /Users/pku1727/.agents/skills/method-task-tree/SKILL.md），再 task_tree_focus、task_tree_read。读共享协议 '+path.join(source,'llm-task-tree/AGENTS.task-tree.md')+' 和 '+path.join(source,'llm-task-tree/skills/task-tree-grill/SKILL.md')+' 以及 '+path.join(source,'llm-task-tree/skills/task-tree-grill/references/schema-template.md')+'。然后新增 N1 节点“验证真实落盘”，Problem 写“如何证明节点被真实写入？”、CurrentResult 写“已通过工具写入测试节点，等待宿主读取磁盘核验。”，新增 ROOT 到 N1 的二元边 E1。ROOT 的 CurrentResult 写“已读取共享全局技能并通过工具新增测试节点；宿主还需核验磁盘。”。不要修改 GraphState。必须用 task_tree_write markdown 真正落盘，调用 task_tree_check_compact，最后简短报告实际 changes。无需再问用户。';
  async function submit(prompt,conversationId='') {
    const response=await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,nodeId:'ROOT',treeId:'method',prompt,...(conversationId?{conversationId}:{})})});
    const accepted=await response.json(); assert.equal(response.status,202,JSON.stringify(accepted));
    let run;
    for (;;) {
      run=(await (await fetch(url+'/api/codex/run/'+accepted.id)).json()).run;
      for (const event of run.events || []) if(!events.some(e=>e.at===event.at&&e.type===event.type&&e.text===event.text)) {events.push(event);if(event.type!=='item/updated')console.log(JSON.stringify({elapsedMs:Date.now()-started,type:event.type,text:event.text,...(event.type==='tool/completed'?{toolName:event.toolName,ok:event.result?.ok}: {})}));}
      if(!['starting','running'].includes(run.status))break;
      if(Date.now()-started>600000)throw new Error('real gateway test timeout');
      await new Promise(r=>setTimeout(r,1000));
    }
    await writeFile(path.join(cwd,`run-${run.id}.json`),JSON.stringify(run,null,2));
    assert.equal(run.status,'completed',run.error);
    return run;
  }
  const first=await submit(prompt);
  const persisted=await readFile(path.join(cwd,'task-tree.md'),'utf8');
  assert.match(persisted,/## N1 - 验证真实落盘/);
  assert.match(persisted,/- Endpoints: ROOT, N1/);
  assert.match(persisted,/- NextPlan: 保留用户备忘/);
  assert.ok(first.events.some(e=>e.toolName==='skills_read'&&e.type==='tool/completed'));
  assert.ok(first.events.some(e=>e.toolName==='task_tree_write'&&e.result?.changes?.length));
  const secondStart=Date.now();
  const second=await submit('继续当前对话：读取 N1 的真实状态，只把 N1 的 CurrentResult 更新为“宿主已核验测试节点与连线落盘，续聊更新也已写入。”，使用 task_tree_write nodeId+fields，不要新增其他节点。',first.conversationId);
  assert.equal(second.threadId,first.threadId);
  assert.ok(!second.events.some(e=>e.type==='hook/completed'&&e.text.startsWith('SessionStart')));
  assert.match(await readFile(path.join(cwd,'task-tree.md'),'utf8'),/宿主已核验测试节点与连线落盘，续聊更新也已写入。/);
  if(mock){const hooks=(await readFile(path.join(cwd,'hook-events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(hooks.filter(h=>h.event==='SessionStart').length,1);assert.equal(hooks.filter(h=>h.event==='UserPromptSubmit').length,2);}
  const saved = JSON.parse(await readFile(path.join(cwd,'.task-tree-direct-state.json'),'utf8'));
  assert.equal(saved.runs.length,1);assert.ok(saved.conversations[0].messages.every(m=>['user','assistant'].includes(m.role)));
  assert.ok(!JSON.stringify(saved).includes('"tool_calls"'));assert.ok(saved.runs.every(r=>!r.events&&!r.streams&&!r.reasoning));
  const stopped=new Promise(r=>child.once('close',r));child.kill('SIGTERM');await stopped;
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...await localNetworkEnvironment(),...mockEnv,PORT:'0',TASK_TREE_PROJECT_ROOT:cwd,TASK_TREE_NO_OPEN:'1'},stdio:['ignore','pipe','pipe']});
  child.stderr.on('data',()=>{});
  url=await new Promise((resolve,reject)=>{let logs='';const timer=setTimeout(()=>reject(new Error('restart timeout')),10000);child.stdout.setEncoding('utf8').on('data',s=>{logs+=s;const match=logs.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});});
  const restored=await(await fetch(url+'/api/codex/runs')).json();assert.equal(restored.runs.length,1);assert.ok(restored.runs.some(r=>r.id===second.id&&r.status==='completed'));
  if(mock) await submit('重启后继续：只回复你还记得上一轮更新，不调用工具。',first.conversationId);
  console.log(JSON.stringify({restartRestoredRuns:restored.runs.length,dialoguePreserved:true,toolHistoryPersisted:false}));
  const result={ok:true,mock,cwd,url,firstMs:secondStart-started,secondMs:Date.now()-secondStart,totalMs:Date.now()-started,firstThread:first.threadId,secondThread:second.threadId,toolCalls:events.filter(e=>e.type==='tool/completed').map(e=>e.toolName),hookEvents:events.filter(e=>e.type==='hook/completed').map(e=>e.text)};
  await writeFile(path.join(cwd,'result.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
} finally {child.kill('SIGTERM');if(provider)await new Promise(r=>provider.close(r));}
