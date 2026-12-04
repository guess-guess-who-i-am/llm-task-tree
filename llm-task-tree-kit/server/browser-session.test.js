import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createBrowserSessions} from './browser-session.js';
const delay=ms=>new Promise(r=>setTimeout(r,ms));

test('closing every viewer releases presence without cancelling project execution',async t=>{
 const sessions=createBrowserSessions({leaseMs:1000}),other=createBrowserSessions({leaseMs:1000});
 t.after(()=>{sessions.dispose();other.dispose();});
 const signal=sessions.signal,otherSignal=other.signal;
 const a=sessions.connect('a',()=>{}),b=sessions.connect('b',()=>{});
 other.connect('other',()=>{});
 a.close();b.close();await delay(3150);
 assert.equal(sessions.size,0);assert.equal(signal.aborted,false);
 sessions.connect('reopened',()=>{});assert.equal(sessions.signal,signal);
 const reason=new DOMException('Explicit service shutdown','AbortError');sessions.stop(reason);
 assert.equal(signal.aborted,true);assert.equal(signal.reason,reason);assert.equal(otherSignal.aborted,false);
 sessions.connect('late-viewer',()=>{});assert.equal(sessions.signal,signal,'viewers cannot reset a shutdown execution signal');
});

test('lease expiration reclaims only presence and ACK renews the viewer',async t=>{
 const sessions=createBrowserSessions({leaseMs:100});t.after(()=>sessions.dispose());
 let ended=0;const signal=sessions.signal;sessions.connect('tab',()=>{ended++;});
 await delay(70);sessions.ack('tab');await delay(50);assert.equal(sessions.size,1);
 await delay(3250);assert.equal(sessions.size,0);assert.equal(ended,1);assert.equal(signal.aborted,false);
 sessions.connect('tab',()=>{});assert.equal(sessions.signal,signal);sessions.dispose();assert.equal(signal.aborted,false);
});

test('HTTP stream interruption and final-page release preserve running work; explicit stop still cancels',async t=>{
 const sessions=createBrowserSessions({leaseMs:1000});
 const server=http.createServer((req,res)=>sessions.handle(req,res));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{sessions.dispose();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${server.address().port}/api/browser-session`,controller=new AbortController();
 const response=await fetch(base+'/events?id=tab',{signal:controller.signal});assert.equal(response.status,200);
 const signal=sessions.signal;controller.abort();await delay(50);assert.equal(signal.aborted,false);
 const released=await fetch(base+'/release?id=tab',{method:'POST'});assert.equal(released.status,204);
 await delay(3150);assert.equal(sessions.size,0);assert.equal(signal.aborted,false);
 sessions.stop();assert.equal(signal.aborted,true);
});
