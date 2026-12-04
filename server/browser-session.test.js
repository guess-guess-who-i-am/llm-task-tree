import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createBrowserSessions} from './browser-session.js';
const delay=ms=>new Promise(r=>setTimeout(r,ms));

test('last tab disconnect cancels its generation; refresh, background tabs and other projects survive',async()=>{
  let stops=0;
  const sessions=createBrowserSessions({graceMs:25,leaseMs:1000,onEmpty:()=>{stops++;}});
  const other=createBrowserSessions({graceMs:25,leaseMs:1000,onEmpty:()=>{throw Error('wrong project');}});
  const a=sessions.connect('a',()=>{}),b=sessions.connect('b',()=>{}),c=other.connect('c',()=>{});
  const original=sessions.signal;
  a.close();await delay(45);assert.equal(stops,0);assert.equal(original.aborted,false);
  b.close();await delay(5);const refresh=sessions.connect('new-page',()=>{});
  await delay(45);assert.equal(stops,0);assert.equal(sessions.signal,original);
  refresh.close();await delay(45);assert.equal(stops,1);assert.equal(original.aborted,true);assert.equal(other.signal.aborted,false);
  const reopened=sessions.connect('reopened',()=>{});
  assert.notEqual(sessions.signal,original);assert.equal(sessions.signal.aborted,false);assert.equal(original.aborted,true);
  reopened.close();c.close();sessions.dispose();other.dispose();
});

test('lost connection with no close event expires its lease; ACK renews it',async()=>{
  let stops=0;const sessions=createBrowserSessions({graceMs:10,leaseMs:40,onEmpty:()=>{stops++;}});
  sessions.connect('a',()=>{});const signal=sessions.signal;
  await delay(25);sessions.ack('a');await delay(25);assert.equal(signal.aborted,false);
  await delay(60);assert.equal(signal.aborted,true);assert.equal(stops,1);sessions.dispose();
});

test('HTTP stream close is sufficient even when pagehide beacon never arrives',async t=>{
  let stopped=false;const sessions=createBrowserSessions({graceMs:15,leaseMs:1000,onEmpty:()=>{stopped=true;}});
  const server=http.createServer((req,res)=>sessions.handle(req,res));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{sessions.dispose();server.closeAllConnections();server.close();});
  const controller=new AbortController();
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/browser-session/events?id=tab`,{signal:controller.signal});
  assert.equal(response.status,200);controller.abort();await delay(80);assert.equal(stopped,true);
});
