// Called only after execution owners have drained and state is durably saved.
// Close the port before native Node teardown: process.exit can itself stall in
// libuv cleanup, otherwise an exiting process still looks like a live listener.
export async function finishProjectShutdown({servers,saved=true,send=process.connected?process.send.bind(process):undefined,exit=code=>process.exit(code),notifyTimeoutMs=2000}={}){
 for(const server of servers||[]){
  if(!server)continue;
  server.close();
  server.closeAllConnections?.();
 }
 // The supervisor waits for this acknowledgement before launching a
 // replacement. A half-open IPC channel must not hold that replacement back
 // forever, so the acknowledgement gets a deadline of its own.
 if(saved&&send)await new Promise(resolve=>{
  // The deadline must outlive the wait it bounds. An unref'd timer lets the
  // process exit before the acknowledgement callback runs, so the shutdown
  // paths that rely on this timeout (a half-open channel, a send that never
  // calls back) ended in an unfinished exit instead of a clean one. Keeping it
  // referenced costs at most notifyTimeoutMs at shutdown and makes the bound
  // real.
  const timer=setTimeout(resolve,notifyTimeoutMs);
  const done=()=>{clearTimeout(timer);resolve();};
  try{send({type:'task-tree/shutdown-ready'},done);}catch{done();}
 });
 exit(saved?0:1);
}
