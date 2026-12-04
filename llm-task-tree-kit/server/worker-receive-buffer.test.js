import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {createInterface} from 'node:readline';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setImmediate as nextTick} from 'node:timers/promises';
import {createSharedAgentRuntime} from './shared-agent-worker.js';
import {randomUUID} from 'node:crypto';

test('fragmented large Worker replies scan only incoming text, preserving UTF-8 and concurrent replies',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'worker-receive-buffer-')),socketPath=path.join(root,'worker.sock');
 const prompt='中文与表情🩺'.repeat(90000),frame=Buffer.from(JSON.stringify({id:1,result:{systemPrompt:prompt,tools:[]}})+'\n');
 const sockets=new Set();let scanChars=0,runtime;
 const original=String.prototype.indexOf;
 const server=net.createServer(socket=>{
  sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
  const lines=createInterface({input:socket,crlfDelay:Infinity});
  lines.on('line',line=>{
   const request=JSON.parse(line);
   if(request.method==='open')void(async()=>{
    for(let start=0;start<frame.length&&!socket.destroyed;start+=4093){socket.write(frame.subarray(start,start+4093));await nextTick();}
   })();
   else socket.write(JSON.stringify({id:request.id,result:{name:request.params.name,value:'🩺中文'}})+'\n');
  });
 });
 await new Promise(resolve=>server.listen(socketPath,resolve));
 t.after(async()=>{String.prototype.indexOf=original;await runtime?.close();for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
 // Count searched character ranges, not wall time: this catches quadratic
 // rescanning without a flaky machine-speed threshold. The fake server's
 // input is only a tiny open request; the measured large frame is the client.
 String.prototype.indexOf=function(needle,start=0){if(needle==='\n')scanChars+=Math.max(0,this.length-start);return original.call(this,needle,start);};
 try{runtime=await createSharedAgentRuntime({cwd:root,socketPath});}finally{String.prototype.indexOf=original;}
 assert.equal(runtime.systemPrompt,prompt);
 assert.ok(scanChars<frame.length*4,`received ${frame.length} bytes but searched ${scanChars} characters`);
 const replies=await Promise.all(['one','two','three'].map(name=>runtime.call(name,{})));
 assert.deepEqual(replies.map(reply=>reply.name),['one','two','three']);assert.ok(replies.every(reply=>reply.value==='🩺中文'));
});

test('real Worker preserves large dialogue requests and replies across multiple callers',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'worker-large-dialogue-')),socketPath=path.join(root,'worker.sock');
 const runtimes=[];
 t.after(async()=>{await Promise.all(runtimes.map(runtime=>runtime.close()));if(runtimes[0])try{process.kill(runtimes[0].worker.pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
 for(let i=0;i<2;i++)runtimes.push(await createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),socketPath}));
 const archives=[0,1].map(i=>[{role:'user',content:`caller ${i}: `+'中文🩺'.repeat(120000)}]),ids=[`deepseek-${randomUUID()}`,`deepseek-${randomUUID()}`];
 await Promise.all(runtimes.map((runtime,i)=>runtime.saveDialogue(ids[i],archives[i])));
 const replies=await Promise.all(runtimes.map((runtime,i)=>runtime.loadDialogue(ids[i])));
 assert.deepEqual(replies,archives);
});
