import {setTimeout as delay} from 'node:timers/promises';

// Shutdown waits for every execution owner to release its controller. One owner
// whose abort is ignored (a child process that never exits, a fetch without the
// signal) used to keep the old process alive forever: the supervisor then waits
// for a `close` that never arrives and never launches the replacement, so the
// project looks "running" while nothing runs. A bounded wait reports the owners
// that remain and lets shutdown finish; their durable checkpoints are already
// written before this point.
export async function waitForOwnersToRelease(owners,{timeoutMs=20_000,pollMs=20,now=Date.now,signal}={}){
  const startedAt=now();
  while(owners.size){
    if(signal?.aborted)return {released:false,remaining:[...owners.keys()],aborted:true};
    if(now()-startedAt>=timeoutMs)return {released:false,remaining:[...owners.keys()],aborted:false};
    await delay(pollMs);
  }
  return {released:true,remaining:[],aborted:false};
}
