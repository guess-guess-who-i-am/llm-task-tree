import {createHash} from 'node:crypto';

// A long-lived execution owner must not die from a stray async throw or a
// duplicate launch. Node's default for both events is to terminate the
// process, which aborts every in-flight agent and every saved checkpoint that
// has not been drained yet. These guards turn both into observable events.
//
// Rejections are logged and dropped: they come from fire-and-forget work whose
// failure already has a durable record elsewhere. An uncaught exception means
// the call stack itself was inconsistent, so the owner shrinks to a graceful
// shutdown instead of continuing with possibly corrupt in-memory state.
const DEDUPE_WINDOW_MS=60_000;
const signature=(type,error)=>{
  const code=error?.code||'';
  const message=String(error?.message||error||'');
  const stack=String(error?.stack||'');
  return `${type}:${code}:${createHash('sha256').update(message+'\n'+stack).digest('hex').slice(0,16)}`;
};

export function installProcessGuards({target=process,log=console.warn,onFatal,now=Date.now,dedupeWindowMs=DEDUPE_WINDOW_MS}={}){
  const lastSeen=new Map();
  let fatalRequested=false;
  const report=(type,error)=>{
    const key=signature(type,error);
    const at=now();
    const previous=lastSeen.get(key);
    lastSeen.set(key,at);
    if(previous!==undefined&&at-previous<dedupeWindowMs)return false;
    log(`[${type}] ${error?.stack||error?.message||error}`);
    return true;
  };
  const onUnhandledRejection=reason=>{report('unhandledRejection',reason);};
  const onUncaughtException=error=>{
    report('uncaughtException',error);
    if(fatalRequested)return;
    fatalRequested=true;
    try{onFatal?.(error);}catch(failure){log(`[uncaughtException] 优雅退出失败：${failure?.message||failure}`);}
  };
  target.on('unhandledRejection',onUnhandledRejection);
  target.on('uncaughtException',onUncaughtException);
  return {uninstall(){
    target.removeListener('unhandledRejection',onUnhandledRejection);
    target.removeListener('uncaughtException',onUncaughtException);
  }};
}

// A second launcher can race the first one for the fixed project port. Without
// a listener, Node rethrows the EADDRINUSE error and the process dies in the
// middle of nobody's work; the supervisor then treats that as a failed start.
// When the port is already served by this same application the correct outcome
// is a clean exit: the service exists, and respawning must stop.
export function guardServerListen({server,log=console.warn,probe,exit=(code)=>{process.exit(code);},retryDelayMs=0}={}){
  const onError=error=>{
    if(error?.code!=='EADDRINUSE'){
      log(`HTTP 监听失败：${error?.code||''} ${error?.message||error}`);
      exit(1);
      return;
    }
    const settle=async()=>{
      let served=false;
      if(probe){
        try{served=await probe();}catch(served_error){served=false;}
      }
      if(served){
        log(`端口已被本应用的现有实例占用（${error.message}）；本进程无需再监听，正常退出。`);
        exit(0);
      }else{
        log(`端口被其它进程占用且无法确认是本应用：${error.message}；请停止占用进程或更换端口。`);
        exit(1);
      }
    };
    if(retryDelayMs>0)setTimeout(()=>{void settle();},retryDelayMs).unref?.();
    else void settle();
  };
  server.on('error',onError);
  return {uninstall(){server.removeListener('error',onError);}};
}
