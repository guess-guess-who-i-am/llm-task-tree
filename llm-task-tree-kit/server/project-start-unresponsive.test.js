import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ensureProjectServer,stablePortFor} from './projects.js';

test('a listening but unresponsive project is diagnosed without spawning a competing process',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'project-unresponsive-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# graph');await writeFile(path.join(root,'server.js'),'fixture');
 const sockets=new Set(),server=createServer(socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(stablePortFor(root),'127.0.0.1',resolve);});
 t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(resolve=>server.close(resolve));});
 let spawned=0;
 await assert.rejects(ensureProjectServer(root,{fetchImpl:async()=>{throw Error('HTTP timeout');},
   spawnImpl:()=>{spawned++;return {unref(){}};},timeoutMs:25,sleep:async()=>{}}),error=>{
  assert.equal(error.code,'PROJECT_SERVICE_UNRESPONSIVE');assert.match(error.message,/占用.*无响应/);return true;
 });
 assert.equal(spawned,0,'an HTTP timeout is not evidence that no listener exists');
});

test('MCP cannot turn an unresponsive recorded listener into a second service',{timeout:15000},async t=>{
 const {createTaskTreeAgentTools}=await import('./task-tree-agent-tools.js');
 const {readFile}=await import('node:fs/promises');
 const root=await mkdtemp(path.join(os.tmpdir(),'mcp-unresponsive-'));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const sockets=new Set(),server=createServer(socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const port=server.address().port;await writeFile(path.join(root,'.task-tree-port'),String(port)+'\n');
 const api=await createTaskTreeAgentTools({cwd:root});
 t.after(async()=>{
  const current=Number(await readFile(path.join(root,'.task-tree-port'),'utf8').catch(()=>''));
  if(current&&current!==port){const p=await fetch(`http://127.0.0.1:${current}/api/project`,{signal:AbortSignal.timeout(1000)}).then(r=>r.json(),()=>null);if(p?.root===root)try{process.kill(p.pid,'SIGTERM');}catch{}}
  await api.close();for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});
 });
 await assert.rejects(api.call('task_tree_server',{action:'start'}),/无响应.*未重复启动|无响应.*未另起/);
 assert.equal(Number(await readFile(path.join(root,'.task-tree-port'),'utf8')),port,'the original endpoint must remain recorded');
});
