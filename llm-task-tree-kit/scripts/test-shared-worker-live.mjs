import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Read-only opt-in probes against the two installed services. No credentials printed.
const targets=[{url:'http://127.0.0.1:5491',cwd:path.resolve(import.meta.dirname,'../macos/IDE/workspace')},{url:'http://127.0.0.1:5866',cwd:path.join(os.homedir(),'Desktop/建模世界')}];
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function run(target,prompt,conversationId) {
  const start=performance.now();
  const before=await(await fetch(target.url+'/api/tree')).json();
  const response=await fetch(target.url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,nodeId:'ROOT',treeId:'method',conversationId,prompt})});
  const accepted=await response.json();assert.equal(response.status,202,JSON.stringify(accepted));
  let current, seen=0;
  do {
    current=(await(await fetch(target.url+'/api/codex/run/'+accepted.id)).json()).run;
    for(const e of current.events.slice(seen))if(['runtime/ready','hook/completed','tool/completed'].includes(e.type))console.log(JSON.stringify({url:target.url,elapsedMs:Math.round(performance.now()-start),type:e.type,toolName:e.toolName,runtimeMs:e.runtimeMs,worker:e.worker,reports:e.reports?.map(r=>({durationMs:r.durationMs,warning:Boolean(r.stderr)}))}));
    seen=current.events.length;
    if(performance.now()-start>180_000)throw new Error('live probe timeout');
    if(['running','starting'].includes(current.status))await new Promise(r=>setTimeout(r,250));
  }while(['running','starting'].includes(current.status));
  assert.equal(current.status,'completed',current.error);
  const after=await(await fetch(target.url+'/api/tree')).json();assert.equal(digest(after),digest(before),'read-only probe cannot change tree');
  const disk=JSON.parse(await readFile(path.join(target.cwd,'.task-tree-direct-state.json'),'utf8'));
  const saved=disk.runs.find(r=>r.id===current.id);assert.equal(saved.output,current.output);
  assert.ok(!saved.events&&!saved.streams&&!saved.reasoning);assert.ok(saved.messages.every(m=>['user','assistant'].includes(m.role)));
  const global=JSON.parse(await readFile(path.join(os.homedir(),'.codex/task-tree-dialogues',current.threadId+'.json'),'utf8'));
  assert.ok(global.messages.every(m=>['user','assistant'].includes(m.role)));
  const worker=current.events.find(e=>e.type==='runtime/ready')?.worker;
  return {url:target.url,runId:current.id,threadId:current.threadId,conversationId:current.conversationId,totalMs:Math.round(performance.now()-start),worker,output:current.output};
}
const first=await Promise.all(targets.map(t=>run(t,'这是只读配置验证：只调用一次 task_tree_focus 获取当前树，然后用一句中文回答“读到了真实任务树”。不要改文件、不要执行旧 NextIdea，也不要输出长解释。', 'shared-worker-probe-'+randomUUID())));
assert.equal(first[0].worker.pid,first[1].worker.pid);
const continued=await run(targets[0],'继续上一轮，只用一句中文回答上一轮让你调用的工具名字；不要再调用工具，不要改文件。',first[0].conversationId);
assert.equal(continued.threadId,first[0].threadId);assert.match(continued.output,/task_tree_focus/);
console.log(JSON.stringify({ok:true,sharedPid:first[0].worker.pid,first,continued},null,2));
