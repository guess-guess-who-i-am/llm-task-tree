import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {workerRuntimeRevision} from './runtime-revision.js';
import {sharedAgentSocket} from './shared-agent-worker.js';

test('warm worker identity follows actual executable revision rather than a manually bumped constant',async()=>{
  const home=path.resolve('/tmp/context-worker-generation-test');
  const revision=await workerRuntimeRevision(path.resolve(import.meta.dirname,'..'));
  const digest=createHash('sha256').update(`${home}:runtime:${revision}`).digest('hex').slice(0,20);
  assert.ok(sharedAgentSocket(home).includes(digest),'updated clients must not silently reuse an older loaded runtime');
});

test('shared worker exits after its last client closes instead of becoming an orphan', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shared-worker-idle-'));
  const socketPath = path.join(root, 'worker.sock');
  const previousGrace = process.env.TASK_TREE_WORKER_IDLE_GRACE_MS;
  process.env.TASK_TREE_WORKER_IDLE_GRACE_MS = '250';
  let runtime;
  t.after(async () => {
    if (previousGrace === undefined) delete process.env.TASK_TREE_WORKER_IDLE_GRACE_MS;
    else process.env.TASK_TREE_WORKER_IDLE_GRACE_MS = previousGrace;
    await runtime?.close().catch(() => {});
    if (runtime?.worker?.pid) try { process.kill(runtime.worker.pid, 'SIGTERM'); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  runtime = await createSharedAgentRuntime({ cwd: root, socketPath });
  const pid = runtime.worker.pid;
  await runtime.close();
  for (let i = 0; i < 80; i++) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`worker ${pid} remained alive after its last client closed`);
});
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSharedAgentRuntime } from './shared-agent-worker.js';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import {spawn} from 'node:child_process';
import { historySnapshot } from './history-retrieval.js';

test('a broker whose startup caller disappears exits even before its first client connects',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'shared-worker-unclaimed-'));
  const child=spawn(process.execPath,[path.join(import.meta.dirname,'shared-agent-worker.js'),'--serve',path.join(root,'worker.sock')],{
    stdio:'ignore',env:{...process.env,TASK_TREE_WORKER_IDLE_GRACE_MS:'250'}
  });
  t.after(async()=>{if(child.exitCode===null)child.kill('SIGTERM');await rm(root,{recursive:true,force:true});});
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  let timer;
  const outcome=await Promise.race([exited,new Promise(resolve=>{timer=setTimeout(()=>resolve('still-running'),2000);})]);
  clearTimeout(timer);
  assert.notEqual(outcome,'still-running','an unclaimed worker must not remain resident forever');
  assert.equal(outcome.code,0);
});

test('yielded command sessions cross shared RPC but cannot be stopped by a sibling Agent',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'shared-command-session-'));
  const socketPath=path.join(root,'worker.sock');let runtimes=[];
  t.after(async()=>{await Promise.all(runtimes.map(r=>r.close()));if(runtimes[0])try{process.kill(runtimes[0].worker.pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
  runtimes=await Promise.all([0,1].map(()=>createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),socketPath})));
  const first=await runtimes[0].call('exec_command',{command:`"${process.execPath}" -e 'console.log("alive");for(;;){}'`,yieldMs:100});
  assert.equal(first.running,true);
  assert.equal((await runtimes[0].pendingCommands())[0].sessionId,first.sessionId);
  assert.deepEqual(await runtimes[1].pendingCommands(),[]);
  await assert.rejects(runtimes[1].call('command_session',{sessionId:first.sessionId,action:'stop'}),/session|会话/);
  const stop=await runtimes[0].call('command_session',{sessionId:first.sessionId,action:'stop'});
  assert.equal(stop.cancelled,true);assert.equal(stop.running,false);
  assert.deepEqual(await runtimes[0].pendingCommands(),[]);
  assert.equal((await runtimes[1].call('exec_command',{command:'echo sibling-alive'})).ok,true);
});

test('event waits and host guidance wakeups cross RPC without cancelling the command or a sibling',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'shared-command-event-'));
  const socketPath=path.join(root,'worker.sock');let runtimes=[];
  t.after(async()=>{await Promise.all(runtimes.map(runtime=>runtime.close()));await rm(root,{recursive:true,force:true});});
  runtimes=await Promise.all([0,1].map(()=>createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),socketPath})));
  const first=await runtimes[0].call('exec_command',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0});
  const diagnosis=await runtimes[0].call('command_session',{sessionId:first.sessionId,action:'poll',waitMs:0});
  assert.equal(diagnosis.running,true);assert.equal(diagnosis.timedOut,false);
  const pending=runtimes[0].call('command_session',{sessionId:first.sessionId,action:'wait'});
  assert.equal(typeof runtimes[0].interruptCommandWaits,'function');
  await runtimes[1].interruptCommandWaits();
  await runtimes[0].interruptCommandWaits();
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'guidance');assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);
  const stopped=await runtimes[0].call('command_session',{sessionId:first.sessionId,action:'stop'});
  assert.equal(stopped.running,false);
  assert.equal((await runtimes[1].call('exec_command',{command:'echo sibling-preserved'})).stdout,'sibling-preserved\n');
});

test('concurrent worker sessions resolve relative skills and keep caller command paths with bundled rg',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'shared-worker-tools-'));
  const home=path.join(root,'home'),cwd=path.join(root,'project'),socketPath=path.join(root,'worker.sock');
  const skill='llm-task-tree/skills/demo/SKILL.md';
  await mkdir(home);await mkdir(path.dirname(path.join(cwd,skill)),{recursive:true});
  await writeFile(path.join(cwd,skill),'---\nname: demo\n---\n完整方法');
  await writeFile(path.join(cwd,'marker.txt'),'双录入测试');
  let runtimes=[];
  t.after(async()=>{
    await Promise.all(runtimes.map(r=>r.close()));
    if(runtimes[0])try{process.kill(runtimes[0].worker.pid,'SIGTERM');}catch{}
    await rm(root,{recursive:true,force:true});
  });
  runtimes=await Promise.all(Array.from({length:4},(_,i)=>createSharedAgentRuntime({cwd,homeDir:home,codexHome:home,socketPath,
    environment:{PATH:path.join(root,`caller-${i}`)}})));
  assert.equal(new Set(runtimes.map(r=>r.worker.pid)).size,1);
  const started=performance.now();
  await Promise.all(runtimes.map(async(r,i)=>{
    const [method,search,env]=await Promise.all([
      r.call('skills_read',{name:skill}),r.call('exec_command',{command:'rg -n 双录入 marker.txt'}),
      r.call('exec_command',{command:`"${process.execPath}" -e 'console.log(process.env.PATH)'`})]);
    assert.equal(method.content,'---\nname: demo\n---\n完整方法');
    assert.equal(search.ok,true,search.stderr);assert.match(search.stdout,/1:双录入测试/);
    assert.ok(env.stdout.trim().split(path.delimiter).includes(path.join(root,`caller-${i}`)));
    assert.ok(!env.stdout.trim().split(path.delimiter).includes(path.join(root,`caller-${(i+1)%4}`)));
  }));
  console.log(JSON.stringify({parallelToolCalls:12,totalMs:performance.now()-started}));
});

test('shared history RPC isolates concurrent nodes, reuses indexes and rebuilds from durable dialogue after restart',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'history-rpc-')),home=path.join(root,'home');await mkdir(home);
  const socketPath=path.join(root,'worker.sock'),runtimes=[];let pid;
  const open=async()=>{
    const r=await createSharedAgentRuntime({cwd:root,codexHome:home,homeDir:home,socketPath});
    runtimes.push(r);pid=r.worker.pid;return r;
  };
  t.after(async()=>{await Promise.all(runtimes.map(r=>r.close()));if(pid)try{process.kill(pid,'SIGTERM');}catch{}});
  const [a,b,c]=await Promise.all([open(),open(),open()]);
  const threadId='deepseek-'+randomUUID(),archive=[{role:'user',content:'讨论导出'},
    {role:'assistant',content:'  CSV完整原文\n中文保留。  '},{role:'user',content:'可以'}];
  await a.saveDialogue(threadId,archive);
  const snapshot=historySnapshot(archive,{project:root,node:'A',threadId});
  const [readA,readB,readC]=await Promise.all([
    a.openHistory(snapshot),b.openHistory(snapshot),
    c.openHistory(historySnapshot([{role:'user',content:'节点C独有内容'}],{project:root,node:'C'}))
  ]);
  const [x,y,z]=await Promise.all([readA('history_search',{query:'CSV'}),readB('history_search',{query:'CSV'}),readC('history_search',{query:'CSV'})]);
  assert.deepEqual(x.sources.map(s=>s.content),archive.map(s=>s.content));
  assert.equal(y.indexReused,true);assert.equal(z.sources.length,0);
  await assert.rejects(readC('history_read',{sourceIds:x.sourceIds}),/UNKNOWN_HISTORY_SOURCE/);
  const all=await Promise.all(Array.from({length:100},()=>readA('history_search',{query:'CSV'})));
  assert.ok(all.every(r=>r.indexMs===0&&r.modelCalls===0));
  await Promise.all(runtimes.map(r=>r.close()));process.kill(pid,'SIGTERM');
  for(let i=0;i<100;i++){
    let alive;try{process.kill(pid,0);alive=true;}catch{alive=false;}
    if(!alive)break;await new Promise(r=>setTimeout(r,20));
  }
  const next=await open(),saved=await next.loadDialogue(threadId);
  assert.deepEqual(saved,archive);
  const restored=await next.openHistory(historySnapshot(saved,{project:root,node:'A',threadId}));
  const result=await restored('history_search',{query:'CSV'});
  assert.equal(result.indexReused,false);assert.deepEqual(result.sourceIds,x.sourceIds);
  const edited=await next.openHistory(historySnapshot([...saved.slice(0,-1),{role:'user',content:'改为 JSON'}],{project:root,node:'A',threadId}));
  await assert.rejects(edited('history_read',{sourceIds:x.sourceIds}),/UNKNOWN_HISTORY_SOURCE/);
});

test('shared worker RPC keeps an hour-long tool alive; manual stop still closes only that caller',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'long-rpc-')),socketPath=path.join(root,'worker.sock');
  let release,ready;const called=new Promise(r=>ready=r);const sockets=new Set();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.setEncoding('utf8');let buffer='';
    socket.on('data',chunk=>{buffer+=chunk;for(;;){const at=buffer.indexOf('\n');if(at<0)break;
      const message=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);
      if(message.method==='open')socket.write(JSON.stringify({id:message.id,result:{tools:[]}})+'\n');
      else {release=()=>socket.write(JSON.stringify({id:message.id,result:{ok:true}})+'\n');ready();}
    }});
  });
  await new Promise(r=>server.listen(socketPath,r));
  const controller=new AbortController(),runtime=await createSharedAgentRuntime({cwd:root,socketPath,signal:controller.signal});
  t.after(async()=>{await runtime.close();for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));});
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const operation=runtime.call('long_tool',{});await called;t.mock.timers.tick(3600000);release();
  assert.deepEqual(await operation,{ok:true});
  const cancelled=runtime.call('other_tool',{});controller.abort();await assert.rejects(cancelled,/关闭|abort/i);
});

test('eight callers in two projects share a worker and warm MCP; cancellation and projects stay isolated', async t => {
  const root = await mkdtemp(path.join(os.homedir(), '.task-tree-warm-agent-'));
  const home = path.join(root, 'home'); await mkdir(home);
  const projects = await Promise.all(['a','b'].map(async name => {
    const cwd = path.join(root, name); await mkdir(cwd);
    await writeFile(path.join(cwd, 'task-tree.md'), `# LLM Task Graph\n\n## ROOT - ${name}\n- Completion: 进行中\n- Problem: ${name}\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n`);
    await writeFile(path.join(cwd, 'marker.txt'), name); return cwd;
  }));
  const socketPath = path.join(root, 'worker.sock');
  const controllers = Array.from({length:8}, () => new AbortController());
  const started = performance.now();
  const runtimes = await Promise.all(controllers.map((c,i) => createSharedAgentRuntime({cwd:projects[i%2],codexHome:home,homeDir:home,socketPath,signal:c.signal})));
  let finalPid=runtimes[0].worker.pid;
  t.after(async () => { await Promise.all(runtimes.map(r => r.close())); try { process.kill(finalPid, 'SIGTERM'); } catch {} await rm(root,{recursive:true,force:true}); });
  assert.equal(new Set(runtimes.map(r => r.worker.pid)).size, 1);
  const values = await Promise.all(runtimes.map(r => r.call('read_file',{path:'marker.txt'})));
  values.forEach((v,i) => assert.equal(v.content, i%2 ? 'b' : 'a'));
  const focus = await Promise.all(runtimes.map(r => r.call('task_tree_focus',{})));
  focus.forEach((v,i) => assert.equal(v.projectRoot,projects[i%2]));
  const cancelledCall = runtimes[0].call('exec_command', { command: `"${process.execPath}" -e 'require("node:fs").writeFileSync("active-tool.pid",String(process.pid));setTimeout(()=>{},30000)'` }).then(() => false, () => true);
  let toolPid;
  for (let i = 0; i < 100 && !toolPid; i++) {
    toolPid = Number(await readFile(path.join(projects[0], 'active-tool.pid'), 'utf8').catch(() => ''));
    if (!toolPid) await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(toolPid, 'real tool process must be running before cancellation');
  controllers[0].abort();
  assert.equal(await cancelledCall, true);
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try { process.kill(toolPid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(alive, false, 'cancel kills the active tool process, not just its progress polling');
  await assert.rejects(runtimes[0].call('read_file',{path:'marker.txt'}));
  assert.equal((await runtimes[2].call('read_file',{path:'marker.txt'})).content,'a');
  await Promise.all(runtimes.map(r => r.close()));
  const warmStart = performance.now();
  const warm = await createSharedAgentRuntime({cwd:projects[0],codexHome:home,homeDir:home,socketPath});
  assert.equal(warm.worker.pid,runtimes[0].worker.pid);
  assert.equal(warm.worker.bridgeCount,2);
  assert.equal(warm.worker.bridgeStarts,2);
  console.log(JSON.stringify({coldEightMs:performance.now()-started,warmMs:performance.now()-warmStart,pid:warm.worker.pid,bridgeStarts:warm.worker.bridgeStarts}));
  await warm.close();
  // Global instructions are not frozen in the service: a new turn reads updates.
  await writeFile(path.join(home,'AGENTS.md'),'UPDATED_GLOBAL_INSTRUCTIONS');
  const updated = await createSharedAgentRuntime({cwd:projects[1],codexHome:home,homeDir:home,socketPath});
  assert.match(updated.systemPrompt,/UPDATED_GLOBAL_INSTRUCTIONS/);
  const threadId='deepseek-'+randomUUID();
  const contextCache={schema:'deepseek-context/v1',sourceCount:1,fingerprint:'fixture',summary:'目标与进度摘要'};
  await updated.saveDialogue(threadId,[{role:'user',content:'完整文字'},{role:'tool',content:'不存工具'},{role:'assistant',content:'已完成',tool_calls:[{id:'omit'}]}],contextCache);
  await updated.close();
  process.kill(finalPid,'SIGTERM');
  await new Promise(resolve=>setTimeout(resolve,100));
  const recovered=await createSharedAgentRuntime({cwd:projects[0],codexHome:home,homeDir:home,socketPath});
  finalPid=recovered.worker.pid;
  assert.notEqual(finalPid,runtimes[0].worker.pid);
  assert.deepEqual(await recovered.loadDialogue(threadId),[{role:'user',content:'完整文字'},{role:'assistant',content:'已完成'}]);
  assert.deepEqual(await recovered.loadContext(threadId),contextCache);
  await recovered.close();
});

test('warm MCP transports are isolated by quality mode for both arrival orders', async t=>{
  const root=await mkdtemp(path.join(os.homedir(),'.task-tree-warm-quality-'));
  const home=path.join(root,'home');await mkdir(home);
  const socketPath=path.join(root,'worker.sock'), runtimes=[];
  let pid;
  t.after(async()=>{await Promise.all(runtimes.map(r=>r.close()));if(pid)try{process.kill(pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
  for(const [index,modes] of [['a',['strict','advisory','strict']],['b',['advisory','strict','advisory']]]) {
    const cwd=path.join(root,index);await mkdir(cwd);
    await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 根\n- Notes: '+'完整文字'.repeat(3000)+'\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
    for(const mode of modes) {
      const runtime=await createSharedAgentRuntime({cwd,codexHome:home,homeDir:home,socketPath,environment:{TASK_TREE_QUALITY_MODE:mode}});
      runtimes.push(runtime);pid=runtime.worker.pid;
      const checked=await runtime.call('task_tree_check_compact',{});
      assert.equal(checked.ok,mode==='advisory',`mode ${mode} must not reuse a different policy MCP process`);
      assert.ok(checked.violations.length);
      await runtime.close();
    }
  }
  const warm=await createSharedAgentRuntime({cwd:path.join(root,'a'),codexHome:home,homeDir:home,socketPath,environment:{TASK_TREE_QUALITY_MODE:'strict'}});
  runtimes.push(warm);
  assert.equal(warm.worker.bridgeStarts,4,'two projects times two policies; same policy stays warm');
});


test('closing a shared Agent reclaims completed-shell background children without stopping a sibling', {
  timeout: 8000, skip: process.platform === 'win32'
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shared-background-cleanup-'));
  const socketPath = path.join(root, 'worker.sock');
  const runtimes = [];
  let backgroundPid;
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.close()));
    if (backgroundPid) try { process.kill(backgroundPid, 'SIGKILL'); } catch {}
    if (runtimes[0]) try { process.kill(runtimes[0].worker.pid, 'SIGTERM'); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  runtimes.push(...await Promise.all([0, 1].map(() => createSharedAgentRuntime({
    cwd: root, homeDir: root, codexHome: path.join(root, 'home'), socketPath
  }))));
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const source = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    require('node:fs').writeFileSync('background.pid',String(child.pid));child.unref();`;
  const result = await runtimes[0].call('exec_command', {
    command: `${quote(process.execPath)} -e ${quote(source)}`
  });
  assert.equal(result.ok, true);
  assert.equal(result.running, false);
  backgroundPid = Number(await readFile(path.join(root, 'background.pid'), 'utf8'));
  process.kill(backgroundPid, 0);
  await runtimes[0].close();
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try { process.kill(backgroundPid, 0); }
    catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(alive, false, 'RPC close must reclaim descendants even after a successful command receipt');
  assert.equal((await runtimes[1].call('exec_command', { command: 'echo sibling-preserved' })).stdout, 'sibling-preserved\n');
});

test('warm shared tree transport isolates yielded sessions and closing one Agent cancels only its screenshot', {timeout:25000}, async t=>{
 const {createServer}=await import('node:http');
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-tree-session-'));
 const socketPath=path.join(root,'worker.sock'),marker=path.join(root,'browser.json'),browser=path.join(root,'browser');
 await writeFile(path.join(root,'task-tree.md'),'## ROOT - 测试\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(browser,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`,{mode:0o755});
 const server=createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url==='/api/project'?{root}:{}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await writeFile(path.join(root,'.task-tree-port'),String(server.address().port));
 const clients=[];let info;
 t.after(async()=>{await Promise.all(clients.map(c=>c.close()));if(clients[0])try{process.kill(clients[0].worker.pid,'SIGTERM');}catch{}try{process.kill(info?.pid,'SIGKILL');}catch{}server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});});
 clients.push(...await Promise.all([0,1].map(()=>createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),socketPath,environment:{TASK_TREE_CHROME:browser}}))));
 const [a,b]=clients;
 const running=await a.call('task_tree_render',{});assert.equal(running.running,true);
 info=JSON.parse(await readFile(marker,'utf8'));
 assert.equal((await a.pendingCommands()).length,1);
 assert.deepEqual(await b.pendingCommands(),[],'a sibling must not inherit another Agent final-receipt gate');
 await assert.rejects(b.call('task_tree_session',{sessionId:running.sessionId,action:'stop'}),/会话|session/);
 await a.close();
 let alive=true;
 for(let i=0;i<100&&alive;i++){try{process.kill(info.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;else throw e;}if(alive)await new Promise(r=>setTimeout(r,20));}
 assert.equal(alive,false,'closing the owner must reclaim its running screenshot');
 assert.equal((await b.call('task_tree_focus',{})).projectRoot,root);
 const c=await createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),socketPath,environment:{TASK_TREE_CHROME:browser}});clients.push(c);
 assert.equal(c.worker.bridgeStarts,1,'preserve the warm transport instead of spawning one MCP per Agent');
});
