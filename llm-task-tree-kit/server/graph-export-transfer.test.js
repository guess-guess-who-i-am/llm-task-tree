import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as turn} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {readExportJson} from '../public/graph-html-export.js';
import {serveOfflineUiAssets} from './widget-bundle.js';

function streamFetch(t) {
  let controller,signal;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    signal=options.signal;
    return new Response(new ReadableStream({start(c){controller=c;signal.addEventListener('abort',()=>c.error(signal.reason),{once:true});}}));
  });
  return {send:bytes=>controller.enqueue(bytes),close:()=>controller.close(),signal:()=>signal};
}

test('progressing transfer outlives the idle interval and preserves split Chinese bytes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const source=streamFetch(t),progress=[];
  const operation=readExportJson('/assets','资源',{onProgress:bytes=>progress.push(bytes)});
  await turn();
  const bytes=new TextEncoder().encode('{"title":"中文全文"}');
  t.mock.timers.tick(20000);source.send(bytes.subarray(0,11));await turn();
  t.mock.timers.tick(20000);source.send(bytes.subarray(11,13));await turn();
  t.mock.timers.tick(20000);source.send(bytes.subarray(13));await turn();
  source.close();assert.deepEqual(await operation,{title:'中文全文'});
  assert.deepEqual(progress,[11,13,bytes.length]);
  t.mock.timers.tick(30001);assert.equal(source.signal().aborted,false);
});

test('no response headers aborts after thirty idle seconds',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let signal;
  t.mock.method(globalThis,'fetch',(url,options)=>new Promise((resolve,reject)=>{
    signal=options.signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const operation=readExportJson('/assets','资源');
  const rejected=assert.rejects(operation,{name:'TimeoutError',message:'资源连续30秒未收到数据，请检查连接后重试'});
  t.mock.timers.tick(30000);await rejected;assert.equal(signal.aborted,true);
});

test('a response body that stops transferring is aborted and unlocked',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const source=streamFetch(t);
  const operation=readExportJson('/assets','资源');await turn();
  source.send(new TextEncoder().encode('{'));await turn();
  const rejected=assert.rejects(operation,{name:'TimeoutError'});
  t.mock.timers.tick(30001);await rejected;assert.equal(source.signal().aborted,true);
});

test('caller cancellation preserves its reason and clears the idle timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const source=streamFetch(t),cancel=new AbortController();
  const operation=readExportJson('/assets','资源',{signal:cancel.signal});await turn();
  const reason=new Error('用户取消'),rejected=assert.rejects(operation,error=>error===reason);
  cancel.abort(reason);await rejected;t.mock.timers.tick(30001);
  assert.equal(source.signal().reason,reason);
});

test('HTTP errors and incomplete JSON are explicit failures',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('{"error":"实际错误"}',{status:503}));
  await assert.rejects(readExportJson('/assets','资源'),/实际错误/);
  globalThis.fetch=async()=>new Response('<html>bad gateway</html>',{status:502});
  await assert.rejects(readExportJson('/assets','资源'),/HTTP 502/);
  globalThis.fetch=async()=>new Response('{"incomplete":');
  await assert.rejects(readExportJson('/assets','资源'),/数据不完整或格式错误/);
});

test('compressed export assets decode identically and honor gzip refusal',async()=>{
  async function request(encoding){
    let headers,body,status;
    const res={writeHead(code,value){status=code;headers=value;},end(value){body=value;}};
    await serveOfflineUiAssets({headers:encoding?{'accept-encoding':encoding}:{}},res,fileURLToPath(new URL('../public/',import.meta.url)));
    assert.equal(status,200);assert.equal(headers['content-length'],body.length);
    assert.equal(headers.vary,'Accept-Encoding');return {headers,body};
  }
  const plain=await request(),gzip=await request('br, gzip'),refused=await request('gzip;q=0, identity');
  assert.equal(gzip.headers['content-encoding'],'gzip');
  assert.deepEqual(gunzipSync(gzip.body),plain.body);
  assert.deepEqual(refused.body,plain.body);assert.equal(refused.headers['content-encoding'],undefined);
  assert.ok(gzip.body.length<plain.body.length/2);
  console.log(JSON.stringify({uncompressedBytes:plain.body.length,gzipBytes:gzip.body.length}));
});
