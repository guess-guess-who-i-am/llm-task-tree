import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {findChromium} from '../llm-task-tree-kit/server/graph-render.js';
const {chromium}=createRequire(import.meta.url)('/Users/pku1727/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const base='http://127.0.0.1:5735',runId='8be86b5e-a50b-4c90-9323-fcd04072995c';
const json=async path=>{const r=await fetch(base+path,{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);return r.json();};
const initial=await json('/api/project');
const browser=await chromium.launch({headless:true,executablePath:findChromium()});
const samples=[],startedAt=Date.now();
let silent;
try{
 const page=await browser.newPage();await page.goto(base,{waitUntil:'domcontentloaded'});await page.waitForTimeout(1000);await page.reload({waitUntil:'domcontentloaded'});await page.close();
 // A connected but non-ACKing viewer models suspension, not explicit Stop.
 const controller=new AbortController();silent=controller;
 const stream=await fetch(base+'/api/browser-session/events?id=lifecycle-probe-'+Date.now(),{signal:controller.signal});assert.equal(stream.status,200);
 for(const target of [0,5000,47000,51000]){
  const wait=target-(Date.now()-startedAt);if(wait>0)await new Promise(r=>setTimeout(r,wait));
  const [project,{run}]=await Promise.all([json('/api/project'),json('/api/codex/run/'+runId)]);
  const sample={elapsedMs:Date.now()-startedAt,pid:project.pid,status:run.status,phase:run.progress?.phase,updatedAt:run.updatedAt,error:run.error,events:(run.events||[]).slice(-3).map(e=>({type:e.type,text:e.text}))};samples.push(sample);
  assert.equal(project.instanceId,initial.instanceId,'viewer loss must not restart the server');
  assert.notEqual(run.status,'stopped','viewer loss must not cancel the resumed task');
 }
 const receipt={startedAt:new Date(startedAt).toISOString(),finishedAt:new Date().toISOString(),runtimeRevision:initial.runtimeRevision,runId,realPageReloadedAndClosed:true,unackedViewerDurationMs:Date.now()-startedAt,defaultLeaseMs:45000,samples};
 await writeFile('docs/5735-lifecycle-20261115/live.json',JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt));
}finally{silent?.abort();await browser.close();}
