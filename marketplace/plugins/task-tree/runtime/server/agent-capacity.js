import net from 'node:net';
import {AsyncLocalStorage} from 'node:async_hooks';
import {spawn} from 'node:child_process';
import {mkdir,lstat,rmdir,unlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {readGlobalExecutionProfile} from './global-execution-profile.js';

export const MAX_ACTIVE_AGENTS=20;
const slots=new AsyncLocalStorage();
// Deliberately independent of project, installation path and runtime revision.
// All upgraded IDEs owned by this OS user share the same host-wide semaphore.
export function agentCapacitySocket(){
  return process.platform==='win32'
    ? `\\\\.\\pipe\\task-tree-agent-capacity-${createHash('sha256').update(os.homedir()).digest('hex').slice(0,16)}-v1`
    : `/tmp/task-tree-agent-capacity-${process.getuid()}/v1.sock`;
}
async function privateDirectory(socketPath){
  if(process.platform==='win32')return;
  const dir=path.dirname(socketPath);
  await mkdir(dir,{recursive:true,mode:0o700});
  const info=await lstat(dir);
  if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077))throw Error('Agent 并发额度目录必须私有且归当前用户所有');
}
export async function serveAgentCapacity(socketPath,{limit,idleGraceMs=2500}={}){
  if(limit===undefined)limit=(await readGlobalExecutionProfile()).agents.hostLimit;
  if(!Number.isInteger(limit)||limit<1||limit>MAX_ACTIVE_AGENTS)throw Error('Agent 总并发上限必须在 1–20 之间');
  await privateDirectory(socketPath);
  const active=new Set(),waiting=[],clients=new Set();let idleTimer,peak=0,closing=false;
  const send=(socket,state)=>{if(!socket.destroyed)socket.write(JSON.stringify({state,limit,active:active.size,waiting:waiting.length})+'\n');};
  const drain=()=>{
    while(active.size<limit&&waiting.length){
      const socket=waiting.shift();
      if(socket.destroyed||socket.readableEnded)continue;
      active.add(socket);peak=Math.max(peak,active.size);send(socket,'acquired');
    }
  };
  const server=net.createServer(socket=>{
    if(closing){socket.destroy();return;}
    clearTimeout(idleTimer);clients.add(socket);waiting.push(socket);
    const depart=()=>{
      if(!clients.delete(socket))return;
      active.delete(socket);const index=waiting.indexOf(socket);if(index>=0)waiting.splice(index,1);
      drain();
      if(!clients.size&&idleGraceMs>0)idleTimer=setTimeout(()=>{closing=true;server.close();},idleGraceMs);
    };
    socket.on('error',()=>{});socket.once('end',depart);socket.once('close',depart);
    drain();if(!active.has(socket))send(socket,'queued');
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,()=>{server.removeListener('error',reject);resolve();});});
  if(idleGraceMs>0)idleTimer=setTimeout(()=>{if(!clients.size){closing=true;server.close();}},idleGraceMs);
  return {stats:()=>({limit,active:active.size,waiting:waiting.length,peak}),
    close:async()=>{closing=true;clearTimeout(idleTimer);for(const socket of clients)socket.destroy();await new Promise(resolve=>server.close(resolve));}};
}
const connect=socketPath=>new Promise((resolve,reject)=>{
  const socket=net.createConnection(socketPath);socket.once('error',reject);
  socket.once('connect',()=>{socket.removeListener('error',reject);resolve(socket);});
});
const absent=error=>['ENOENT','ECONNREFUSED'].includes(error.code);
const opening=new Map();
async function openBroker(socketPath,signal,limit){
  await privateDirectory(socketPath);signal?.throwIfAborted();
  try{return await connect(socketPath);}catch(error){if(!absent(error))throw error;}
  if(!opening.has(socketPath)){
    const launch=(async()=>{
      const lock=`${socketPath}.start`,deadline=Date.now()+15000;
      while(Date.now()<deadline){
        let owner=false;
        try{await mkdir(lock,{mode:0o700});owner=true;}catch(error){
          if(error.code!=='EEXIST')throw error;
          const info=await lstat(lock).catch(()=>null);
          if(info&&Date.now()-info.mtimeMs>60000)await rmdir(lock).catch(()=>{});
        }
        if(owner){
          try{
            try{const socket=await connect(socketPath);socket.end();return;}catch(error){if(!absent(error))throw error;}
            if(process.platform!=='win32')await unlink(socketPath).catch(error=>{if(error.code!=='ENOENT')throw error;});
            const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--serve-capacity',socketPath,String(limit)],{detached:true,stdio:'ignore'});
            let failure;child.once('error',error=>{failure=error;});child.once('exit',(code)=>{failure||=Error(`Agent 额度服务启动失败 (${code})`);});child.unref();
            while(Date.now()<deadline){
              if(failure)throw failure;
              try{const socket=await connect(socketPath);socket.end();return;}catch(error){if(!absent(error))throw error;}
              await delay(25);
            }
          }finally{await rmdir(lock).catch(()=>{});}
        }else{
          try{const socket=await connect(socketPath);socket.end();return;}catch(error){if(!absent(error))throw error;}
          await delay(25);
        }
      }
      throw Error('Agent 并发额度服务暂未就绪；没有绕过总上限启动任务');
    })().finally(()=>opening.delete(socketPath));
    opening.set(socketPath,launch);
  }
  await opening.get(socketPath);signal?.throwIfAborted();return connect(socketPath);
}
export async function acquireAgentSlot({socketPath=agentCapacitySocket(),limit,signal,onQueued=()=>{},onAcquired=()=>{},onLost=()=>{}}={}){
  const started=performance.now();
  signal?.throwIfAborted();
  limit ??= (await readGlobalExecutionProfile()).agents.hostLimit;
  if(!Number.isInteger(limit)||limit<1||limit>MAX_ACTIVE_AGENTS)throw Error('Agent 总并发上限必须在 1–20 之间');
  const socket=await openBroker(socketPath,signal,limit);
  return new Promise((resolve,reject)=>{
    let buffer='',granted=false,released=false;
    const abort=()=>{released=true;socket.destroy();reject(signal.reason||Error('Agent 排队已取消'));};
    signal?.addEventListener('abort',abort,{once:true});
    socket.setEncoding('utf8');
    socket.on('error',error=>{if(!granted)reject(error);});
    socket.once('close',()=>{
      signal?.removeEventListener('abort',abort);
      if(released)return;
      const error=Object.assign(Error('Agent 并发额度连接中断；保留成果，未绕过额度继续运行'),{code:'AGENT_CAPACITY_LOST'});
      if(granted)onLost(error);else reject(error);
    });
    socket.on('data',chunk=>{
      buffer+=chunk;
      for(;;){const end=buffer.indexOf('\n');if(end<0)break;const message=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
        if(message.limit>MAX_ACTIVE_AGENTS){socket.destroy();reject(Error('Agent 额度协议上限不合法'));return;}
        if(message.state==='queued')onQueued(message);
        if(message.state==='acquired'&&!granted){
          granted=true;
          onAcquired({...message,waitMs:performance.now()-started});
          resolve({limit:message.limit,release:async()=>{
            if(released)return;released=true;signal?.removeEventListener('abort',abort);
            if(socket.destroyed)return;
            await new Promise(done=>{
              const timer=setTimeout(()=>socket.destroy(),1500);timer.unref();
              socket.once('close',()=>{clearTimeout(timer);done();});socket.end();
            });
          }});
        }
      }
    });
    if(signal?.aborted)abort();
  });
}
export const runWithAgentSlot=(state,operation)=>slots.run(state,operation);
// A parent awaiting children does no model/tool work. Return its slot while
// waiting, then reacquire before it can resume. This prevents nested-pool
// starvation without imposing a recursion-depth limit or losing checkpoints.
export async function withSuspendedAgentSlot(operation){
  const state=slots.getStore();if(!state?.lease)return operation();
  await state.lease.release();state.lease=null;
  try{return await operation();}
  finally{if(!state.options.signal?.aborted)state.lease=await acquireAgentSlot(state.options);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--serve-capacity'){
  await serveAgentCapacity(process.argv[3],{limit:Number(process.argv[4])||MAX_ACTIVE_AGENTS});
}
