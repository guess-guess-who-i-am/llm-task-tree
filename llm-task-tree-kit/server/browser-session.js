// Viewer presence is not execution ownership. Closing or suspending a browser
// may release its resources, but only explicit service shutdown cancels work.
export function createBrowserSessions({leaseMs=45000}={}) {
  const tabs=new Map(),controller=new AbortController();let disposed=false;
  function cancel(reason=new DOMException('IDE服务正在关闭；执行已停止，已有成果保留','AbortError')) {
    if(controller.signal.aborted||disposed)return;
    controller.abort(reason);
  }
  function ack(id) {const tab=tabs.get(id);if(tab)tab.lastAck=Date.now();return Boolean(tab);}
  function connect(id,end) {
    const previous=tabs.get(id);
    const tab={lastAck:Date.now(),end,close(){
      if(tabs.get(id)!==tab)return;
      tabs.delete(id);end();
    }};
    tabs.set(id,tab);previous?.end();return tab;
  }
  const sweep=setInterval(()=>{
    for(const tab of tabs.values())if(Date.now()-tab.lastAck>=leaseMs)tab.close();
  },Math.min(1000,leaseMs/4));sweep.unref?.();
  function handle(req,res) {
    const url=new URL(req.url,'http://localhost');
    if(!url.pathname.startsWith('/api/browser-session/'))return false;
    const id=url.searchParams.get('id');
    if(!id||!/^[\w-]{1,100}$/.test(id)){res.writeHead(400);res.end('Invalid browser session');return true;}
    if(url.pathname==='/api/browser-session/events'&&req.method==='GET'){
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no'});
      res.write('event: ping\ndata: connected\n\n');
      const tab=connect(id,()=>res.end());
      const ping=setInterval(()=>res.write('event: ping\ndata: alive\n\n'),10000);ping.unref?.();
      // EventSource reconnects after ordinary network loss. Retain its lease
      // until explicit pagehide release or expiry; never infer close from TCP.
      res.on('close',()=>{clearInterval(ping);});
    }else if(req.method==='POST'&&['/api/browser-session/ack','/api/browser-session/release'].includes(url.pathname)){
      req.resume();
      if(url.pathname.endsWith('/release'))tabs.get(id)?.close();else ack(id);
      res.writeHead(204);res.end();
    }else {res.writeHead(405);res.end();}
    return true;
  }
  return {connect,ack,handle,get signal(){return controller.signal;},get size(){return tabs.size;},
    stop:cancel,dispose(){disposed=true;clearInterval(sweep);for(const tab of tabs.values())tab.close();}};
}
