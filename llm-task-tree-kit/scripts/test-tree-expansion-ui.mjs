import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {findChromium} from '../server/graph-render.js';
import {parseTreeNodeFields} from '../server/tree-quality.js';

const root=path.resolve(import.meta.dirname,'..');
const fixture=path.resolve(process.argv[2]);
assert.match(fixture,/tree-expansion-live-/,'use a live-test fixture, not a user project');
const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const child=spawn(process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:fixture,TASK_TREE_NO_OPEN:'1'},stdio:['ignore','pipe','pipe']});
let browser;
try{
  const url=await new Promise((resolve,reject)=>{
    let s='';const timer=setTimeout(()=>reject(new Error('startup timeout')),10000);
    child.stdout.on('data',b=>{s+=b;const m=s.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);
  });
  const executablePath=findChromium();
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  await page.goto(url+'/?snapshot=1',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelectorAll('[data-node-id]').length>0);
  for(const id of ['ROOT','N9','N10']) assert.equal(await page.locator(`[data-node-id="${id}"]`).count(),1);
  const parent=await readFile(path.join(fixture,'task-tree.md'),'utf8');
  const ref=parseTreeNodeFields(parent).find(n=>n.id==='N9').fields.SubtreeFile.trim();
  const content=await readFile(path.join(fixture,ref),'utf8');
  const ids=parseTreeNodeFields(content).map(n=>n.id);
  await page.goto(url+'/?snapshot=1&subtree='+encodeURIComponent(ref),{waitUntil:'domcontentloaded'});
  await page.waitForFunction(id=>document.querySelector(`[data-node-id="${id}"]`),ids[1]);
  for(const id of ids) assert.equal(await page.locator(`[data-node-id="${id}"]`).count(),1,`visible node ${id}`);
  await mkdir(path.join(root,'artifacts'),{recursive:true});
  await page.screenshot({path:path.join(root,'artifacts/tree-expansion-subtree.png')});
  console.log(JSON.stringify({ok:true,mainNodesPreserved:true,visibleSubtreeNodes:ids.length,ids}));
}finally{
  await browser?.close();child.kill('SIGTERM');
}
