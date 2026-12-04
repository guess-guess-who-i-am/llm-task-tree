// Keep pending state references rather than serialized snapshots. A write
// covers requests made before it starts; updates during IO require a new turn.
export function createCheckpointQueue(write,{onTiming}={}) {
  const entries=new Map(),ready=[];
  let pumping=null;
  const schedule=()=>{
    if(pumping)return;
    pumping=Promise.resolve().then(async()=>{
      while(ready.length){
        const entry=ready.shift();entry.queued=false;entry.active=true;
        const generation=entry.requested,started=performance.now();
        const coveredAtStart=entry.waiters.filter(waiter=>waiter.generation<=generation);
        const waitMs=Math.max(0,...coveredAtStart.map(waiter=>started-waiter.enqueuedAt));
        let failure,failed=false;
        try{await write(entry.value);}catch(error){failure=error;failed=true;}
        // Observe actual owner queue time independently of file IO. Diagnostics
        // cannot change whether a durable save succeeds or fails.
        try{onTiming?.(entry.value,{waitMs,writeMs:performance.now()-started,requests:coveredAtStart.length,
          status:failed?'failed':'completed',...(failure?.code?{errorCode:failure.code}:{})});}catch{}
        entry.active=false;
        const covered=entry.waiters.filter(waiter=>waiter.generation<=generation);
        entry.waiters=entry.waiters.filter(waiter=>waiter.generation>generation);
        for(const waiter of covered)failed?waiter.reject(failure):waiter.resolve();
        // Already waiting owners go before this owner's newer generation.
        if(entry.waiters.length){entry.queued=true;ready.push(entry);}
        else entries.delete(entry.key);
      }
    }).finally(()=>{pumping=null;if(ready.length)schedule();});
  };
  return {
    enqueue(value){
      const key=value.id;
      let entry=entries.get(key);
      if(!entry){entry={key,value,requested:0,waiters:[],queued:false,active:false};entries.set(key,entry);}
      entry.value=value;
      const generation=++entry.requested;
      const pending=new Promise((resolve,reject)=>entry.waiters.push({generation,resolve,reject,enqueuedAt:performance.now()}));
      if(!entry.active&&!entry.queued){entry.queued=true;ready.push(entry);}
      schedule();return pending;
    },
    async drain(){while(pumping)await pumping;}
  };
}
