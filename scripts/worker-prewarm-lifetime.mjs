/** A keepalive owns its tool connection; graph warmup failure cannot drop it. */
export function createPrewarmLease(openRuntime) {
  let runtime;
  return {
    async get(){
      runtime ||= await openRuntime();
      return runtime;
    },
    async close(){
      const current=runtime;runtime=undefined;
      if(current)await current.close();
    }
  };
}

/** Serial, bounded retries stay in the service instead of crash/relaunch loops. */
export async function runPrewarmLoop({cycle,onError,signal,intervalMs=60000,retryMs=5000,
    sleep=ms=>new Promise(resolve=>{
      const finish=()=>{clearTimeout(timer);signal?.removeEventListener('abort',finish);resolve();};
      const timer=setTimeout(finish,ms);signal?.addEventListener('abort',finish,{once:true});
      if(signal?.aborted)finish();
    })}) {
  let failures=0;
  while(!signal?.aborted){
    try{await cycle();failures=0;}catch(error){failures++;onError(error);}
    if(signal?.aborted)break;
    await sleep(failures?Math.min(intervalMs,retryMs*2**Math.min(failures-1,4)):intervalMs);
  }
}

/** Reinstall preserves the user's saved login choice unless explicitly changed. */
export function loginPrewarmEnabled(args,installedPlist='') {
  if(args.includes('--login')&&args.includes('--no-login'))throw Error('Choose --login or --no-login');
  if(args.includes('--login'))return true;
  if(args.includes('--no-login'))return false;
  return /<key>KeepAlive<\/key>\s*<true\s*\/>/.test(installedPlist);
}
