import {createHash,randomUUID} from 'node:crypto';
import {mkdir,lstat,readFile,writeFile,rename,unlink,rmdir,stat} from 'node:fs/promises';
import {setTimeout as pause} from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';

export function providerFailureKind(status,detail=''){
  if(status===503)return 'availability';
  if(status===401)return 'authentication';
  if(status===402||[403,429].includes(status)&&/insufficient(?:[_ ]user)?[_ ]quota|not enough quota|quota.{0,25}(exceed|exhaust)|insufficient.{0,20}(balance|credit)|余额不足|额度不足|欠费/i.test(detail))return 'quota';
  return '';
}
export const isProviderTransportReset=code=>['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(code);
export function providerErrorStatus(error){
  if(!error||typeof error!=='object')return 0;
  const status=Number(error.status||error.statusCode||error.status_code||error.httpStatus||error.code);
  if(providerFailureKind(status,String(error.message||'')))return status;
  if(/^(?:invalid_api_key|authentication_error|unauthorized|api_key_revoked)$/i.test(error.code||error.type||''))return 401;
  return providerFailureKind(429,`${error.code||''} ${error.type||''} ${error.message||''}`)==='quota'?402:0;
}
const readState=async file=>{try{return JSON.parse(await readFile(file,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}};
// The identity is opaque: neither credentials, raw provider errors nor user
// prompts are written to disk. Upgraded processes on this host share it.
export function createProviderCircuit(config,{directory=path.join(os.tmpdir(),`task-tree-provider-circuit-${process.getuid?.()??createHash('sha256').update(os.homedir()).digest('hex').slice(0,16)}`),now=Date.now,cooldownMs=60000,rateLimitWindowMs=60000,rateLimitSpacingMs=1000}={}){
  const key=createHash('sha256').update(JSON.stringify([config.apiKey,[...config.baseUrls].sort()])).digest('hex');
  const file=path.join(directory,`${key}.json`),probe=path.join(directory,`${key}.probe`),lock=path.join(directory,`${key}.lock`);
  const rateFile=path.join(directory,`${key}.rate.json`);
  let lastTicket;
  const privateDirectory=async()=>{
    await mkdir(directory,{recursive:true,mode:0o700});const info=await lstat(directory);
    if(!info.isDirectory()||process.getuid&&(info.uid!==process.getuid()||(info.mode&0o077)))throw Error('模型故障记录目录必须私有且属于当前用户');
  };
  const blocked=state=>Object.assign(new Error(`IDE执行模型通道${state.kind==='availability'?'暂时不可用':`的同一账户已发生${state.kind==='quota'?'额度不足':'鉴权失效'}`}；暂停新增请求，已有成果和候选保留。${state.kind==='availability'?'冷却后由宿主自动安排单个恢复探测；成功即恢复该通道。':'修复账户额度或鉴权后，点击继续恢复原任务。'}这不代表项目业务API或其他账户不可用，也不是要求Worker停止业务调用的用户指令。`),
    {code:'MODEL_PROVIDER_BLOCKED',stage:'model-request',failureCategory:'provider',providerFailureKind:state.kind,
      ...(state.status?{httpStatus:state.status}:{}),...(state.transportCode?{causeCode:state.transportCode}:{}),
      retryAt:state.retryAt,providerGeneration:state.id});
  const clearProbe=async(ticket)=>{
    if(!ticket?.probeId)return;
    const owner=await readState(probe);
    if(owner?.id===ticket.probeId)await unlink(probe).catch(error=>{if(error.code!=='ENOENT')throw error;});
    ticket.probeId=null;
  };
  const locked=async (action,signal)=>{
    signal?.throwIfAborted();
    await privateDirectory();
    for(;;){
      signal?.throwIfAborted();
      try {await mkdir(lock,{mode:0o700});break;}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        const owner=await readState(path.join(lock,'owner')).catch(error=>{if(error instanceof SyntaxError)return null;throw error;});
        let stale=false;
        if(owner?.pid){try{process.kill(owner.pid,0);}catch(dead){stale=dead.code==='ESRCH';}}
        else {try{stale=Date.now()-(await stat(lock)).mtimeMs>30000;}catch(error){if(error.code==='ENOENT')continue;throw error;}}
        if(stale){await unlink(path.join(lock,'owner')).catch(error=>{if(error.code!=='ENOENT')throw error;});await rmdir(lock).catch(error=>{if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;});continue;}
        // Contention is not a provider failure. Keep a live owner intact and
        // wait cooperatively until it releases; request cancellation still
        // interrupts the wait, independent of the holder's lifetime.
        try {await pause(10,undefined,{signal});}
        catch(error){signal?.throwIfAborted();throw error;}
      }
    }
    try {signal?.throwIfAborted();await writeFile(path.join(lock,'owner'),JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});signal?.throwIfAborted();return await action();}
    // A waiter may recreate `owner` between the unlink and the rmdir, and a
    // sibling may already have removed the directory. Neither is a provider
    // failure, and throwing here replaced a successful model request with an
    // unrelated filesystem error.
    finally {await unlink(path.join(lock,'owner')).catch(error=>{if(error.code!=='ENOENT')throw error;});
      await rmdir(lock).catch(error=>{if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code))throw error;});}
  };
  const release=(ticket=lastTicket)=>ticket?.probeId?locked(()=>clearProbe(ticket)):Promise.resolve();
  const saveRate=async state=>{
    const temporary=`${rateFile}.${randomUUID()}.tmp`;
    try {await writeFile(temporary,JSON.stringify(state)+'\n',{flag:'wx',mode:0o600});await rename(temporary,rateFile);}
    finally {await unlink(temporary).catch(()=>{});}
  };
  const api={
    // A 429 is temporary admission pressure, not revoked credentials. Share
    // its cooldown across projects/processes, then release callers in slots
    // instead of replaying the same burst at Retry-After. Normal accounts
    // have no imposed pacing. With no server hint, an RPM rejection needs a
    // full minute to retire the previous request window; subsequent rejected
    // paced windows halve admission throughput rather than burning retries.
    async rateLimited({retryAfterMs=0}={}){
      return locked(async()=>{
        const previous=await readState(rateFile),current=now();
        const cooling=previous&&previous.retryAt>current;
        const spacingMs=cooling?previous.spacingMs:Math.min(rateLimitWindowMs,
          Math.max(rateLimitSpacingMs,(previous?.spacingMs||0)*2));
        const retryAt=Math.max(previous?.retryAt||0,current+(retryAfterMs>0?retryAfterMs:rateLimitWindowMs));
        await saveRate({retryAt,nextAt:Math.max(retryAt,previous?.nextAt||0),spacingMs});
        return {retryAt,delayMs:retryAt-current,spacingMs};
      });
    },
    async waitForRateLimit(signal,onWait=()=>{}){
      let paced=false;
      for(;;){
        signal?.throwIfAborted();
        const state=await locked(async()=>{
          const rate=await readState(rateFile);if(!rate)return null;
          paced=true;
          const current=now(),allowedAt=Math.max(rate.retryAt,rate.nextAt);
          if(current<allowedAt)return {delayMs:allowedAt-current,retryAt:allowedAt,spacingMs:rate.spacingMs};
          await saveRate({...rate,nextAt:current+rate.spacingMs});return null;
        },signal);
        if(!state)return {paced};
        await onWait(state);
        try {await pause(Math.min(state.delayMs,30000),undefined,{signal});}
        catch(error){signal?.throwIfAborted();throw error;}
        // Re-read shared state: a sibling may have renewed the cooldown.
      }
    },
    // `force` is the user's own resume of a blocked branch: they have already
    // acted on the account, so a real request is better evidence than a
    // persisted cooldown. It still allows only one probe at a time.
    beforeRequest(signal,expectedGeneration,{force=false}={}){return locked(async()=>{
      const state=await readState(file);
      if(!state)return lastTicket={};
      if(!force&&expectedGeneration&&state.id!==expectedGeneration)throw blocked(state);
      if(!force&&now()<state.retryAt)throw blocked(state);
      const id=randomUUID();
      // One probe at a time: a successful probe clears the shared generation
      // and releases every waiting branch, so a wider wave would only add load
      // to a provider that just failed. A probe whose owner is gone is not a
      // live attempt; reaping it must not fail the caller whose request would
      // otherwise have gone out.
      for(let attempt=0;attempt<2;attempt+=1){
        try {await writeFile(probe,JSON.stringify({id,pid:process.pid})+'\n',{flag:'wx',mode:0o600});return lastTicket={probeId:id,generation:state.id};}
        catch(error){
          if(error.code!=='EEXIST')throw error;
          const owner=await readState(probe);
          let dead=!owner?.pid;
          if(owner?.pid){try{process.kill(owner.pid,0);}catch(deadProcess){dead=deadProcess.code==='ESRCH';}}
          if(!dead)throw blocked(state);
          await unlink(probe).catch(()=>{});
        }
      }
      throw blocked(state);
    },signal);},
    // Wait through one shared fault generation. A sibling's failed probe
    // renews the generation and returns control to the durable scheduler.
    // Quota and authentication are included when the caller keeps the branch
    // alive for an account repair; the wait is bounded by maxWaitMs.
    async waitForRecovery(signal,onWait=()=>{}, {kinds=['availability'],maxWaitMs=Infinity}={}){
      let generation,lastNotice;
      const deadline=now()+maxWaitMs;
      for(;;){
        try{return await api.beforeRequest(signal,generation);}
        catch(error){
          if((!error.providerFailureKind||!kinds.includes(error.providerFailureKind))
            ||generation&&generation!==error.providerGeneration)throw error;
          if(now()>=deadline)throw error;
          generation=error.providerGeneration;
          const delayMs=Math.max(0,error.retryAt-now()),notice=`${generation}:${error.retryAt}`;
          if(notice!==lastNotice){lastNotice=notice;onWait({delayMs,retryAt:error.retryAt,kind:error.providerFailureKind});}
          try{await pause(delayMs?Math.min(delayMs,30000):250,undefined,{signal});}
          catch(error){signal?.throwIfAborted();throw error;}
        }
      }
    },
    async failure({status,detail='',retryAfterMs=0,transportCode},ticket=lastTicket){
      const reset=isProviderTransportReset(transportCode);
      const kind=reset?'availability':providerFailureKind(status,detail);if(!kind)return false;
      return locked(async()=>{const temporary=`${file}.${randomUUID()}.tmp`;
      let state;
      try {
        const previous=await readState(file);
        state=kind==='availability'&&previous&&previous.kind!=='availability'?previous:
          // Ordinary requests already in flight are observations of the same
          // outage, not failed recovery probes. Replacing its generation here
          // aborts all waiters and repeatedly restarts their workspace setup.
          // A stale probe likewise cannot overwrite a newer outage. Only the
          // current probe may renew a temporary generation after a real retry.
          kind==='availability'&&previous?.kind==='availability'
            &&(!ticket?.probeId||ticket.generation!==previous.id)
            ?{...previous,retryAt:Math.max(previous.retryAt,retryAfterMs>0?now()+retryAfterMs:0)}:
          // A provider that names an explicit Retry-After owns the cadence: it
          // knows when it can serve again. The local cooldown is only the
          // fallback when the response carries no such hint.
          {id:randomUUID(),kind,...(reset?{transportCode}:{status}),openedAt:now(),retryAt:Math.max(retryAfterMs>0?now()+retryAfterMs:now()+cooldownMs,kind==='availability'?previous?.retryAt||0:0)};
        await writeFile(temporary,JSON.stringify(state)+'\n',{flag:'wx',mode:0o600});await rename(temporary,file);}
      finally {await unlink(temporary).catch(()=>{});await clearProbe(ticket);}
      return blocked(state);
      });
    },
    success(ticket=lastTicket){if(!ticket?.probeId)return Promise.resolve();return locked(async()=>{
      // A response that started before the fault cannot clear a newer fault.
      if(ticket?.probeId&&(await readState(file))?.id===ticket.generation)await unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
      await clearProbe(ticket);
    });},
    release
  };
  return api;
}
