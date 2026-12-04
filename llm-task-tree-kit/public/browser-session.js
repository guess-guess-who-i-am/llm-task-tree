// Keep hidden tabs alive too. Visibility is not evidence that the user closed a tab.
(() => {
  let stream=null,id='';
  function connect() {
    if(stream)return;
    id=crypto.randomUUID();
    stream=new EventSource('/api/browser-session/events?id='+id);
    stream.addEventListener('ping',()=>{
      void fetch('/api/browser-session/ack?id='+id,{method:'POST',keepalive:true}).catch(()=>{});
    });
  }
  window.addEventListener('pagehide',()=>{
    if(!stream)return;
    stream.close();stream=null;
    navigator.sendBeacon('/api/browser-session/release?id='+id,'');
  });
  window.addEventListener('pageshow',connect); // Includes restoration from bfcache.
  connect();
})();
