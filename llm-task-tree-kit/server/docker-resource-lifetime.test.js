import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createDockerResourceLease} from './docker-resource-lifetime.js';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCommandSessions} from './command-sessions.js';
import {readRequestText} from './test-request-body.js';
const quote=v=>`'${v.replaceAll("'", "'\\''")}'`;
async function daemon(t,{createDelay=0,stopFailures=0}={}){
 const dir=await mkdtemp(path.join(os.tmpdir(),'docker-fixture-')),socket=path.join(dir,'d.sock');
 const containers=new Map(),requests=[];
 const server=http.createServer(async(req,res)=>{
  const body=await readRequestText(req);
  requests.push({method:req.method,url:req.url,body});
  const u=new URL(req.url,'http://docker');res.setHeader('content-type','application/json');
  if(u.pathname.endsWith('/containers/create')){const spec=JSON.parse(body),id='c'+containers.size;if(createDelay)await new Promise(r=>setTimeout(r,createDelay));containers.set(id,{Id:id,Labels:spec.Labels||{},spec,running:true});res.writeHead(201);res.end(JSON.stringify({Id:id}));}
  else if(u.pathname.endsWith('/containers/json')){const filters=JSON.parse(u.searchParams.get('filters')||'{}');res.end(JSON.stringify([...containers.values()].filter(c=>c.running&&(filters.label||[]).every(s=>{const p=s.indexOf('=');return c.Labels[s.slice(0,p)]===s.slice(p+1);}))))}
  else if(/\/containers\/[^/]+\/stop$/.test(u.pathname)){if(stopFailures-->0){res.writeHead(503);res.end('{}');return;}const id=u.pathname.split('/').at(-2);containers.get(id).running=false;res.writeHead(204);res.end();}
  else {res.end('{}');}
 });await new Promise(r=>server.listen(socket,r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 return {socket,containers,requests};
}
const createCommand=(spec={})=>`${quote(process.execPath)} --input-type=module -e ${quote(`import http from 'node:http';const body=${JSON.stringify(JSON.stringify(spec))};const q=http.request({socketPath:process.env.DOCKER_HOST.slice(7),path:'/v1.47/containers/create',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},r=>r.pipe(process.stdout));q.on('error',e=>{console.error(e);process.exitCode=1});q.end(body);`)}`;
test('daemon-owned containers stop when their command runtime closes, preserving data and other owners',async t=>{
 const d=await daemon(t);d.containers.set('unrelated',{Id:'unrelated',Labels:{},running:true});
 const commands=createCommandSessions({cwd:os.tmpdir(),env:{...process.env,DOCKER_HOST:'unix://'+d.socket,TASK_TREE_DIAGNOSTICS_RUN_ID:'r1',TASK_TREE_DIAGNOSTICS_TASK_ID:'t1'}});
 t.after(()=>commands.close());
 const result=await commands.start(createCommand({Image:'fixture',Labels:{custom:'keep'}}));assert.equal(result.exitCode,0,result.stderr);
 const created=[...d.containers.values()].find(c=>c.Id!=='unrelated');
 await commands.close();
 assert.equal(created.running,false,'killing the shell alone leaves a detached container alive');
 assert.equal(d.containers.get('unrelated').running,true);
 assert.equal(created.Labels.custom,'keep');assert.equal(created.Labels['io.task-tree.run'],'r1');
 assert.equal(d.requests.some(r=>r.method==='DELETE'),false,'data/volumes must never be deleted');
});

const waitFor=async(check)=>{const end=Date.now()+8000;while(!check()){if(Date.now()>end)throw Error('condition not reached');await new Promise(r=>setTimeout(r,20));}};
test('concurrent leases and explicit persistent services retain distinct ownership',async t=>{
 const d=await daemon(t),env={...process.env,DOCKER_HOST:'unix://'+d.socket};
 const a=createCommandSessions({cwd:os.tmpdir(),env}),b=createCommandSessions({cwd:os.tmpdir(),env});t.after(()=>Promise.all([a.close(),b.close()]));
 await Promise.all([a.start(createCommand()),b.start(createCommand({Labels:{'io.task-tree.session':'forged'},HostConfig:{RestartPolicy:{Name:'always'}}}))]);
 const cb=[...d.containers.values()].find(c=>c.spec.HostConfig),ca=[...d.containers.values()].find(c=>c!==cb);assert.notEqual(ca.Labels['io.task-tree.session'],cb.Labels['io.task-tree.session']);
 assert.equal(cb.spec.HostConfig.RestartPolicy.Name,'no');
 await a.start(createCommand({Labels:{'io.task-tree.lifetime':'persistent','io.task-tree.owner':os.tmpdir(),'io.task-tree.service':'demo'}}));
 await a.close();assert.equal(ca.running,false);assert.equal(cb.running,true);assert.equal([...d.containers.values()].at(-1).running,true);
 await b.close();assert.equal(cb.running,false);
});
test('closing during accepted delayed create waits for its daemon acknowledgment',async t=>{
 const d=await daemon(t,{createDelay:350}),commands=createCommandSessions({env:{...process.env,DOCKER_HOST:'unix://'+d.socket}});t.after(()=>commands.close());
 await commands.start(createCommand(),{yieldMs:0});await waitFor(()=>d.requests.some(r=>r.url.endsWith('/containers/create')));
 await commands.close();assert.equal(d.containers.size,1);assert.equal([...d.containers.values()][0].running,false);
});
test('watchdog recovers after abrupt owner death and transient daemon stop failure',async t=>{
 const d=await daemon(t,{stopFailures:1});
 const source=`import {createCommandSessions} from ${JSON.stringify(new URL('./command-sessions.js',import.meta.url).href)};const commands=createCommandSessions({env:process.env});await commands.start(${JSON.stringify(createCommand())});console.log('created');setInterval(()=>{},1000);`;
 const parent=spawn(process.execPath,['--input-type=module','-e',source],{env:{...process.env,DOCKER_HOST:'unix://'+d.socket},stdio:['ignore','pipe','pipe']});t.after(()=>{try{parent.kill('SIGKILL');}catch{}});
 await once(parent.stdout,'data');assert.equal(d.containers.size,1);parent.kill('SIGKILL');await once(parent,'exit');
 await waitFor(()=>![...d.containers.values()][0].running);
 assert.equal(d.requests.filter(r=>r.url.includes('/stop?')).length,2);
});
test('Docker streaming response headers reach clients before any response body',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'docker-stream-')),socket=path.join(dir,'d.sock');let release;
 const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.flushHeaders();release=()=>res.end('{}');});
 await new Promise(r=>server.listen(socket,r));
 const lease=createDockerResourceLease({env:{...process.env,DOCKER_HOST:'unix://'+socket}}),env=await lease.environment();let timer;
 try{
  const headers=new Promise((resolve,reject)=>{const q=http.get({socketPath:env.DOCKER_HOST.slice(7),path:'/events'},res=>{res.resume();resolve(res.statusCode);});q.on('error',reject);});
  assert.equal(await Promise.race([headers,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('stream headers buffered until body')),1000);})]),200);
 }finally{clearTimeout(timer);release?.();await lease.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
test('Docker POST hijack forwards the HTTP body before waiting for protocol upgrade',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'docker-hijack-')),socket=path.join(dir,'d.sock'),sockets=new Set();
 const body=JSON.stringify({Detach:false,Tty:false});let received='';
 const server=http.createServer();server.on('upgrade',(req,client,head)=>{
  sockets.add(client);client.on('error',()=>{});client.once('close',()=>sockets.delete(client));
  const consume=chunk=>{received+=chunk.toString();if(received.length>=body.length){client.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');client.end('stdout');}};
  if(head.length)consume(head);client.on('data',consume);
 });await new Promise(r=>server.listen(socket,r));
 const lease=createDockerResourceLease({env:{...process.env,DOCKER_HOST:'unix://'+socket}}),env=await lease.environment();let q,timer;
 try{
  const result=new Promise((resolve,reject)=>{
   q=http.request({socketPath:env.DOCKER_HOST.slice(7),method:'POST',path:'/v1.47/exec/test/start',headers:{connection:'Upgrade',upgrade:'tcp','content-type':'application/json','content-length':Buffer.byteLength(body)}});
   q.on('error',reject);q.on('upgrade',(res,stream,head)=>{let output=head.toString();stream.on('data',c=>output+=c);stream.on('end',()=>resolve(output));stream.on('error',reject);});q.end(body);
  });
  assert.equal(await Promise.race([result,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('POST body withheld until upgrade')),1000);})]),'stdout');
  assert.equal(received,body);
 }finally{clearTimeout(timer);q?.destroy();await lease.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

for(const status of [101,200])test(`fragmented Docker POST body and stdin survive ${status} hijack`,async t=>{
 const {default:net}=await import('node:net');
 const dir=await mkdtemp(path.join(os.tmpdir(),'docker-split-')),socket=path.join(dir,'d.sock'),sockets=new Set();
 const body=JSON.stringify({Detach:false,Tty:false});let received=Buffer.alloc(0),sent=false;
 const server=http.createServer();server.on('upgrade',(req,client,head)=>{
  sockets.add(client);client.on('error',()=>{});client.once('close',()=>sockets.delete(client));
  const consume=chunk=>{
   received=Buffer.concat([received,chunk]);
   if(received.length>=body.length&&!sent){sent=true;client.write(`HTTP/1.1 ${status} OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n${status===101?'Connection: Upgrade\r\nUpgrade: tcp':'Connection: close'}\r\n\r\n`);}
   if(received.length>=body.length+5)client.end('stdout');
  };if(head.length)consume(head);client.on('data',consume);
 });await new Promise(r=>server.listen(socket,r));
 const lease=createDockerResourceLease({env:{...process.env,DOCKER_HOST:'unix://'+socket}}),env=await lease.environment();let stream,timer;
 try{
  const result=new Promise((resolve,reject)=>{
   stream=net.createConnection(env.DOCKER_HOST.slice(7));let output='';stream.on('error',reject);stream.on('data',x=>output+=x);stream.on('end',()=>resolve(output));
   stream.on('connect',()=>{stream.write(`POST /exec/test/start HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`+body.slice(0,3));setTimeout(()=>stream.write(body.slice(3)+'stdin'),20);});
  });
  const output=await Promise.race([result,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fragmented handshake timed out')),1500);})]);
  assert.match(output,/Content-Type: application\/vnd.docker.raw-stream/i);assert.ok(output.endsWith('stdout'));assert.equal(received.toString(),body+'stdin');
 }finally{clearTimeout(timer);stream?.destroy();await lease.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
