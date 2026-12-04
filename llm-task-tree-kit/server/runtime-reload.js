// Reload admission belongs to the process holding execution ownership. A
// supervisor's idle snapshot cannot establish that writes are finished here.
export function createRuntimeReload({isBusy,isWriting,drain,persist,timeoutMs=20000}) {
 let active=false;
 // Set when a reload was admitted and the process is about to exit for it.
 // The shutdown that follows must still treat this as a code replacement.
 let replacing=false;
 // A drain that outlived its deadline is still running and still writing. It
 // must stay the only one: letting a second request start another drain makes
 // two loops interleave their persists and can record a half-applied state.
 let inFlight=null;
 return {get active(){return active;},get replacing(){return replacing;},set replacing(value){replacing=Boolean(value);},async request({checkpoint=false}={}){
  if(active||inFlight||isWriting()||isBusy())return {status:409,body:{error:'PROJECT_BUSY'}};
  active=true;
  let timer;
  try{
   const flush=async()=>{
    if(isBusy())return false;
    await drain();
    if(isBusy())return false;
    await persist();
    return true;
   };
   const running=Promise.resolve().then(flush).finally(()=>{if(inFlight===running)inFlight=null;});
   inFlight=running;
   // The losing branch of the race must not surface as an unhandled rejection
   // when the drain fails after the deadline already answered the caller.
   running.catch(()=>{});
   const drained=await Promise.race([running,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),timeoutMs);})]);
   if(!drained)return {status:409,body:{error:'RUNTIME_DRAIN_PENDING'}};
   return {status:202,body:{ok:true,checkpoint}};
  }catch(error){throw error;}
  finally{clearTimeout(timer);active=false;}
 }};
}
