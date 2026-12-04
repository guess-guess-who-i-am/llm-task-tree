import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createBrowserSessions} from './browser-session.js';
import {findChromium} from './graph-render.js';
const {chromium}=createRequire(import.meta.url)(path.resolve('prototype/swimlane-view/node_modules/playwright'));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(check,label)=>{for(let i=0;i<100;i++){if(check())return;await delay(25);}throw Error(label);};

test('actual browser close cancels; reload and hidden or remaining tabs do not',{timeout:20000},async t=>{
  let stops=0;const sessions=createBrowserSessions({graceMs:500,onEmpty:()=>{stops++;}});
  const script=await readFile(new URL('../public/browser-session.js',import.meta.url));
  const server=http.createServer((req,res)=>{
    if(sessions.handle(req,res))return;
    res.writeHead(200,{'content-type':'text/html'});res.end('<script>'+script+'</script><body>IDE</body>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await chromium.launch({headless:true,executablePath:findChromium()});
  t.after(async()=>{await browser.close();sessions.dispose();server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}`;
  const a=await browser.newPage(),b=await browser.newPage();
  await a.goto(url);await b.goto(url);await until(()=>sessions.size===2,'two tabs registered');
  const generation=sessions.signal;
  await a.reload();await delay(700);assert.equal(generation.aborted,false);assert.equal(stops,0);
  await a.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
  await delay(700);assert.equal(generation.aborted,false);
  await a.close();await delay(700);assert.equal(generation.aborted,false);assert.equal(sessions.size,1);
  // Simulate a bfcache pagehide/pageshow pair: the presence session is reacquired.
  await b.evaluate(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
  await delay(700);assert.equal(generation.aborted,false);
  await b.close();await until(()=>generation.aborted,'last close cancelled');assert.equal(stops,1);
  const reopen=await browser.newPage();await reopen.goto(url);await until(()=>sessions.size===1,'reopened');
  assert.notEqual(sessions.signal,generation);assert.equal(sessions.signal.aborted,false);assert.equal(stops,1,'opening does not restart stopped tasks');
});
