import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile,realpath} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {createVideoServer} from './observer.mjs';
import {browserObserverEnv} from '../../server/browser-observer-env.js';
import {createCommandSessions} from '../../server/command-sessions.js';
const playwright='/Users/pku1727/Desktop/ide/宣发平台/workbench/.runtime/node_modules/playwright/index.mjs';
const executablePath='/Users/pku1727/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
async function fixture(t){const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'agent-video-')));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,timeout=15000){const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await fn();if(value)return value;await wait(100);}throw Error('timed out');}

test('observer environment is opt-in, root scoped, retains options and rejects stale owners',async t=>{
 const root=await fixture(t),marker=path.join(root,'marker.json'),env={NODE_OPTIONS:'--no-warnings',CUSTOM:'preserved'};
 assert.equal(await browserObserverEnv({cwd:root,env,marker}),env);
 await writeFile(marker,JSON.stringify({origin:'http://127.0.0.1:9999/',token:'test-token',pid:process.pid,roots:[root]}));
 const added=await browserObserverEnv({cwd:root,env,marker});assert.match(added.NODE_OPTIONS,/--no-warnings --import/);assert.equal(added.CUSTOM,'preserved');
 assert.deepEqual(await browserObserverEnv({cwd:root,env:added,marker}),added);
 assert.equal(await browserObserverEnv({cwd:path.dirname(root),env,marker}),env);
 await writeFile(marker,JSON.stringify({origin:'https://example.com/',token:'test',pid:process.pid,roots:[root]}));assert.equal(await browserObserverEnv({cwd:root,env,marker}),env);
 await writeFile(marker,JSON.stringify({origin:'http://127.0.0.1:9999/',token:'test',pid:2147483647,roots:[root]}));assert.equal(await browserObserverEnv({cwd:root,env,marker}),env);
});

test('broker has no input API, rejects cross-origin and scope escape, removes its marker',async t=>{
 const root=await fixture(t),marker=path.join(root,'marker.json'),app=await createVideoServer({roots:[root],marker});t.after(()=>app.close());
 const request=(route,options)=>fetch(new URL(route,app.origin),options),auth={authorization:'Bearer '+app.token,'content-type':'application/json'};
 assert.equal((await request('/api/streams',{headers:{origin:'https://example.com'}})).status,403);
 assert.equal((await request('/register',{method:'POST',body:'{}'})).status,403);
 assert.equal((await request('/register',{method:'POST',headers:auth,body:JSON.stringify({id:'escape',pid:process.pid,cwd:path.dirname(root)})})).status,403);
 for(const action of ['click','mouse','keyboard','navigate','command'])assert.equal((await request('/'+action,{method:'POST',headers:auth})).status,404);
 assert.equal((await request('/frame/old-screenshot')).status,403);
 await app.close();await assert.rejects(readFile(marker),{code:'ENOENT'});
});

test('real IDE command -> Playwright -> native screencast -> WebM video, pause stops capture', {timeout:45000},async t=>{
 const root=await fixture(t),marker=path.join(root,'marker.json'),app=await createVideoServer({roots:[root],marker});t.after(()=>app.close());
 const env=await browserObserverEnv({cwd:root,env:{...process.env,QSCALE_PLAYWRIGHT_PATH:playwright},marker});
 const script=path.join(root,'browser.mjs');await writeFile(script,`import {chromium} from ${JSON.stringify(playwright)};\nconst browser=await chromium.launch({headless:true,executablePath:${JSON.stringify(executablePath)}});\nconst page=await browser.newPage({viewport:{width:800,height:500}});await page.setContent('<body style="background:#163b52;color:white"><h1>LIVE VIDEO</h1><div style="width:120px;height:120px;background:coral;animation:move 1s infinite alternate"></div><style>@keyframes move{to{transform:translateX(450px) rotate(180deg)}}</style>');console.log('BROWSER_READY');await new Promise(r=>setTimeout(r,30000));await browser.close();`);
 const commands=createCommandSessions({cwd:root,env});t.after(()=>commands.close());const receipt=await commands.start(quote(process.execPath)+' '+quote(script),{yieldMs:0});
 const list=()=>fetch(new URL('/api/streams',app.origin)).then(r=>r.json());
 let stream;try{stream=await until(async()=>{const data=await list();return data.streams[0];});}catch(e){console.log(await commands.control({sessionId:receipt.sessionId,action:'poll',waitMs:0}));throw e;}assert.equal(stream.frames,0,'no viewer, no capture');
 // Independent browser is the actual HTML video consumer, not a byte-only mock.
 const {chromium}=await import(playwright),viewer=await chromium.launch({headless:true,executablePath});t.after(()=>viewer.close());
 const page=await viewer.newPage();await page.goto(app.origin);
 await page.waitForFunction(()=>document.querySelector('video').currentTime>0.5,{timeout:20000});
 const playback=await page.locator('video').evaluate(v=>({time:v.currentTime,width:v.videoWidth,height:v.videoHeight,frames:v.getVideoPlaybackQuality().totalVideoFrames}));
 assert.ok(playback.width>0&&playback.height>0&&playback.frames>2,JSON.stringify(playback));
 await page.click('#pause');await until(()=>Promise.resolve(!app.streams.get(stream.id).active));
 await wait(1500);const frames=app.streams.get(stream.id).frames;await wait(1500);assert.equal(app.streams.get(stream.id).frames,frames,'paused viewer no longer captures');
 await page.click('#pause');await page.waitForFunction(()=>document.querySelector('video').currentTime>0.3,{timeout:15000});
 await commands.control({sessionId:receipt.sessionId,action:'stop'});
 console.log(JSON.stringify({playback,pausedFrames:frames,resumed:true,mode:'WebM VP9 video, memory only'}));
});
