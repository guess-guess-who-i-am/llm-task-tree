import http from 'node:http';
import https from 'node:https';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm,chmod,access} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';

const SESSION='io.task-tree.session',LIFETIME='io.task-tree.lifetime',OWNER='io.task-tree.owner';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// A lease follows Docker's API boundary, not shell text: Compose and nested SDK
// calls inherit the same endpoint. A detached watchdog survives its parent's death.
export function createDockerResourceLease({env=process.env,cwd=os.tmpdir()}={}){
 let starting,child,closing,closed=false;
 async function start(){
  if(closed)throw Error('Docker resource lease is closed');
  if(starting)return starting;
  starting=(async()=>{
   let endpoint=env.DOCKER_HOST;
   if(env.DOCKER_CONTEXT&&env.DOCKER_CONTEXT!=='default'){
    const {stdout}=await promisify(execFile)('docker',['context','inspect',env.DOCKER_CONTEXT,'--format','{{json .Endpoints.docker}}'],{env,timeout:5000,maxBuffer:65536});
    endpoint=JSON.parse(stdout).Host;
   }
   if(endpoint&&!/^(unix|tcp|https?):\/\//.test(endpoint)){
    console.error('Docker resource ownership unavailable for this explicit nonlocal transport; endpoint unchanged');
    return env;
   }
   if(!endpoint){
    const desktop=path.join(env.HOME||os.homedir(),'.docker/run/docker.sock');
    try{await access(desktop);endpoint='unix://'+desktop;}catch{endpoint='unix:///var/run/docker.sock';}
   }
   const directory=await mkdtemp(path.join(os.tmpdir()==='/tmp'?os.tmpdir():'/tmp','tt-docker-'));
   const socket=path.join(directory,'api.sock'),session=randomUUID();
   child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--reaper'],{
    detached:true,stdio:['ignore','ignore','inherit','ipc'],env:{...env,DOCKER_HOST:endpoint}});
   const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Docker lease watchdog did not initialize')),10000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});child.once('exit',()=>{clearTimeout(timer);reject(Error('Docker lease watchdog exited before readiness'));});
    child.on('message',message=>{if(message.type==='ready'){clearTimeout(timer);resolve();}});
   });
   child.send({type:'start',socket,directory,session,endpoint,cwd,
    runId:env.TASK_TREE_DIAGNOSTICS_RUN_ID||'',taskId:env.TASK_TREE_DIAGNOSTICS_TASK_ID||''});
   try{await ready;}catch(error){child.disconnect();throw error;}
   return {...env,DOCKER_HOST:'unix://'+socket,DOCKER_CONTEXT:undefined,DOCKER_TLS_VERIFY:undefined,DOCKER_CERT_PATH:undefined};
  })();
  return starting;
 }
 return {environment:start,close(){
  if(closing)return closing;
  closed=true;
  closing=(async()=>{
   if(!starting)return;
   try{await starting;}catch{return;}
   if(!child)return;
   await new Promise((resolve,reject)=>{
    if(child.exitCode!==null||child.signalCode!==null){resolve();return;}
    const timer=setTimeout(()=>{child.unref();child.channel?.unref();reject(Object.assign(Error('临时容器回收尚未确认，独立回收进程继续重试；数据保留'),{code:'RESOURCE_CLEANUP_PENDING'}));},30000);
    child.once('exit',()=>{clearTimeout(timer);resolve();});
    if(child.connected)child.send({type:'close'});
   });
  })();return closing;
 }};
}

async function reaper(config){
 const {socket,directory,session,cwd,runId,taskId}=config;
 let endpoint=config.endpoint,transport=http,target;
 if(endpoint.startsWith('unix://'))target={socketPath:endpoint.slice(7)};
 else{
  const url=new URL(endpoint.replace(/^tcp:/,'http:'));
  if(!['http:','https:'].includes(url.protocol))throw Error('Unsupported Docker endpoint transport');
  const tls=url.protocol==='https:'||process.env.DOCKER_TLS_VERIFY==='1';transport=tls?https:http;
  target={hostname:url.hostname,port:url.port||(tls?2376:2375)};
  if(tls&&process.env.DOCKER_CERT_PATH){for(const [key,file] of [['ca','ca.pem'],['cert','cert.pem'],['key','key.pem']])target[key]=await readFile(path.join(process.env.DOCKER_CERT_PATH,file));}
 }
 const request=(method,url,body)=>new Promise((resolve,reject)=>{
  const req=transport.request({...target,method,path:url,timeout:20000},res=>{
   let text='';res.on('data',chunk=>{text+=chunk;});res.on('end',()=>resolve({status:res.statusCode,text}));res.on('error',reject);
  });req.on('timeout',()=>req.destroy(Error('Docker cleanup request timeout')));req.on('error',reject);req.end(body);
 });
 const tunnels=new Set(),inflight=new Set();let stopping=false,used=false;
 const server=http.createServer(async(req,res)=>{
  if(stopping){res.writeHead(503);res.end('Task resource lease is closing');return;}
  const mutation=req.method==='POST'&&/^(?:\/v[0-9.]+)?\/containers\/(?:create|[^/]+\/(?:start|restart|unpause))(?:\?|$)/.test(req.url);
  used ||= mutation;
  let done;
  const pending=mutation?new Promise(resolve=>{done=resolve;}):null;if(pending)inflight.add(pending);
  const finish=()=>{if(pending){inflight.delete(pending);done();}};
  try{
   let body;
   const create=req.method==='POST'&&/^(?:\/v[0-9.]+)?\/containers\/create(?:\?|$)/.test(req.url);
   const headers={...req.headers};
   if(create){
    const chunks=[];let bytes=0;
    for await(const chunk of req){bytes+=chunk.length;if(bytes>16*1024*1024)throw Error('Docker create specification exceeds 16 MiB');chunks.push(chunk);}
    const spec=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const labels=spec.Labels||{};
    // Persistence is explicit and discoverable, never inferred from a name.
    const persistent=labels[LIFETIME]==='persistent'&&labels[OWNER]===cwd&&Boolean(labels['io.task-tree.service']);
    spec.Labels={...labels,[OWNER]:cwd,'io.task-tree.run':runId,'io.task-tree.task':taskId,
     [LIFETIME]:persistent?'persistent':'task',...(persistent?{}:{[SESSION]:session})};
    if(persistent)delete spec.Labels[SESSION];
    // A restart policy would revive a stopped task resource after daemon restart.
    if(!persistent&&spec.HostConfig?.RestartPolicy)spec.HostConfig.RestartPolicy={Name:'no',MaximumRetryCount:0};
    body=Buffer.from(JSON.stringify(spec));headers['content-length']=body.length;delete headers['transfer-encoding'];
   }
   const upstream=transport.request({...target,method:req.method,path:req.url,headers},reply=>{
    if(!res.destroyed){res.writeHead(reply.statusCode,reply.headers);res.flushHeaders();}
    if(mutation){
     // Drain daemon acknowledgments even if the task's shell was killed. Client
     // disconnect cannot release the create/start barrier before Docker finishes.
     reply.on('data',chunk=>{if(!res.destroyed)res.write(chunk);});
     reply.once('end',()=>{finish();if(!res.destroyed)res.end();});
    }else reply.pipe(res);
    reply.once('error',()=>{finish();res.destroy();});
   });upstream.on('error',error=>{finish();if(!res.headersSent)res.writeHead(502);res.end(error.message);});
   req.on('aborted',()=>{if(!mutation)upstream.destroy();});
   if(body)upstream.end(body);else req.pipe(upstream);
  }catch(error){finish();res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({message:error.message}));}
 });
 // Docker exec/attach uses HTTP hijacking. Preserve both directions unchanged.
 server.on('upgrade',(req,client,head)=>{
  if(stopping){client.destroy();return;}
  // After HTTP upgrade Node hands us raw bytes, including any POST body.
  // Docker waits for that body before acknowledging the hijack. Forward only
  // Content-Length bytes first; subsequent bytes belong to stdin, not HTTP.
  const length=Number(req.headers['content-length']||0);
  if(!Number.isSafeInteger(length)||length<0||length>16*1024*1024||req.headers['transfer-encoding']){
   client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
  }
  client.pause();tunnels.add(client);
  const upstream=transport.request({...target,method:req.method,path:req.url,headers:req.headers});
  let remaining=length,stdin=Buffer.alloc(0),remote,timer;
  const close=()=>{clearTimeout(timer);tunnels.delete(client);upstream.destroy();remote?.destroy();};
  client.once('close',close);client.on('error',close);
  const header=(reply,decoded=false)=>{
   const headers={...reply.headers};
   if(decoded){delete headers['transfer-encoding'];headers.connection='close';}
   return `HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\n`+Object.entries(headers).flatMap(([k,v])=>(Array.isArray(v)?v:[v]).map(value=>`${k}: ${value}\r\n`)).join('')+'\r\n';
  };
  const connect=socket=>{
   clearTimeout(timer);remote=socket;remote.on('error',()=>client.destroy());
   if(stdin.length)remote.write(stdin);stdin=Buffer.alloc(0);
   client.pipe(remote);client.resume();
  };
  upstream.on('upgrade',(reply,socket,remoteHead)=>{
   client.write(header(reply));if(remoteHead.length)client.write(remoteHead);
   socket.pipe(client);connect(socket);
  });
  upstream.on('response',reply=>{
   // Older Docker endpoints return a 200 raw stream rather than 101. Node has
   // already decoded HTTP chunking, so don't forward its framing header.
   client.write(header(reply,true));reply.pipe(client);
   connect(reply.socket);reply.on('error',()=>client.destroy());
  });
  upstream.on('error',()=>client.destroy());
  const consume=chunk=>{
   const take=Math.min(remaining,chunk.length);
   if(take)upstream.write(chunk.subarray(0,take));remaining-=take;
   if(chunk.length>take)stdin=Buffer.from(chunk.subarray(take));
   if(!remaining){client.pause();client.removeListener('data',consume);upstream.end();}
  };
  timer=setTimeout(()=>{upstream.destroy(Error('Docker hijack handshake timeout'));client.destroy();},20000);
  client.on('data',consume);consume(head);
  if(remaining)client.resume();
 });
 const cleanup=async()=>{
  const filters=encodeURIComponent(JSON.stringify({label:[`${SESSION}=${session}`,`${LIFETIME}=task`]}));
  const listed=await request('GET','/containers/json?all=1&filters='+filters);
  if(listed.status!==200)throw Error(`Docker resource inventory HTTP ${listed.status}`);
  const owned=JSON.parse(listed.text);
  for(const container of owned){
   // Recheck labels ourselves: a daemon/filter regression must not broaden scope.
   if(container.Labels?.[SESSION]!==session||container.Labels?.[LIFETIME]!=='task')continue;
   const stopped=await request('POST',`/containers/${encodeURIComponent(container.Id)}/stop?t=5`);
   if(![204,304,404].includes(stopped.status))throw Error(`Docker resource stop HTTP ${stopped.status}`);
  }
 };
 const shutdown=async()=>{
  if(stopping)return;stopping=true;
  server.close();server.closeAllConnections();for(const tunnel of tunnels)tunnel.destroy();
  // Wait for already accepted creates to finish before inventory/stop. No new
  // commands can enter this lease, and a delayed daemon cannot create a late leak.
  while(inflight.size)await Promise.allSettled([...inflight]);
  if(used){let retry=0;for(;;){try{await cleanup();break;}catch(error){console.error(`Docker lease cleanup pending (${session}): ${error.message}`);await delay(Math.min(30000,1000*2**Math.min(retry++,5)));}}}
  await rm(directory,{recursive:true,force:true});process.exit(0);
 };
 process.on('message',message=>{if(message.type==='close')void shutdown();});
 process.on('disconnect',()=>void shutdown());process.on('SIGTERM',()=>void shutdown());
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});await chmod(socket,0o600);
 if(!process.connected){await shutdown();return;}
 process.send?.({type:'ready'});
}

if(process.argv[2]==='--reaper'){
 process.once('message',config=>{if(config.type==='start')reaper(config).catch(error=>{console.error(error.message);process.exit(1);});});
}
