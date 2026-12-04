import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {serveProjectArtifact} from '../llm-task-tree-kit/server/project-artifacts.js';
import {findChromium} from '../llm-task-tree-kit/server/graph-render.js';

const root=path.resolve(import.meta.dirname,'..'),kit=path.join(root,'llm-task-tree-kit');
const source=await readFile(path.join(kit,'public/app.js'),'utf8');
const declarations=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)];
const names=['escapeHtml','modelArtifactUrl','renderModelImage','resizeModelPreview','renderModelHtml','renderInlineMarkdown','renderKatexExpression','isMarkdownTableRow','isMarkdownTableSeparator','splitMarkdownTableRow','renderMarkdownTableBlock','renderMarkdownLite','directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml'];
const functions=names.map(name=>{const i=declarations.findIndex(x=>x[1]===name);assert.ok(i>=0,name);return source.slice(declarations[i].index,declarations[i+1]?.index??source.length);}).join('\n');
const project=await mkdtemp(path.join(os.tmpdir(),'ide-media-browser-'));
await mkdir(path.join(project,'reports'));
await writeFile(path.join(project,'reports/chart.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="180" viewBox="0 0 480 180"><rect width="480" height="180" rx="12" fill="#e8f3ed"/><text x="24" y="36" font-family="sans-serif" font-size="22" fill="#234a3b">模型生成的实验图</text><rect x="24" y="60" width="220" height="28" rx="4" fill="#4d9276"/><rect x="24" y="100" width="340" height="28" rx="4" fill="#75b49b"/><text x="24" y="158" font-family="sans-serif" font-size="16" fill="#234a3b">结果直接显示在对话里</text></svg>');
await writeFile(path.join(project,'reports/result.html'),'<h1>本地报告</h1><img src="chart.svg"><button onclick="this.textContent=\'已切换\'">切换</button><script>try{parent.document.body.dataset.escaped="yes"}catch{document.body.dataset.isolated="yes"}</script>');
const fenced='```html\n<h1>内嵌页面</h1><button onclick="this.textContent=\'已完成\'">完成</button><script>try{parent.document.body.dataset.escaped="yes"}catch{document.body.dataset.isolated="yes"}</script>\n```';
const content='图片结果\n![图表](reports/chart.svg)\n\n'+fenced+'\n\n[本地报告](reports/result.html)';
const script=`const attr=escapeHtml;${functions}\ndocument.querySelector('#transcript').innerHTML=directRunMessageHtml(${JSON.stringify({role:'assistant',content})},0);`;
const css=await readFile(path.join(kit,'public/styles.css'));
const server=createServer((req,res)=>{
 if(req.url.startsWith('/api/artifact/'))return void serveProjectArtifact(req,res,project);
 if(req.url==='/render.js'){res.writeHead(200,{'content-type':'text/javascript'});res.end(script);return;}
 if(req.url==='/styles.css'){res.writeHead(200,{'content-type':'text/css'});res.end(css);return;}
 res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><style>body{margin:20px;background:#edf3ef}#transcript{max-width:850px;margin:auto}</style><main id="transcript"></main><script src="/render.js"></script>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const {chromium}=createRequire(import.meta.url)('/Users/pku1727/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const browser=await chromium.launch({headless:true,executablePath:findChromium()});
const results=[];
try{
 for(const width of [1280,390]){
  const page=await browser.newPage({viewport:{width,height:1100}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(()=>document.querySelector('.modelOutputImage')?.naturalWidth>0);
  const frames=page.frames().filter(frame=>frame!==page.mainFrame());assert.equal(frames.length,2);
  await frames[0].waitForSelector('h1');assert.equal(await frames[0].locator('h1').textContent(),'内嵌页面');
  await frames[0].locator('button').click();assert.equal(await frames[0].locator('button').textContent(),'已完成');
  assert.equal(await frames[0].locator('body').getAttribute('data-isolated'),'yes');
  await frames[1].waitForFunction(()=>document.querySelector('img')?.naturalWidth>0);
  assert.ok(await frames[1].evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'local HTML image fits the preview');
  await frames[1].locator('button').click();assert.equal(await frames[1].locator('button').textContent(),'已切换');
  assert.equal(await frames[1].locator('body').getAttribute('data-isolated'),'yes');
  assert.equal(await page.locator('body').getAttribute('data-escaped'),null);assert.deepEqual(errors,[]);
  await page.waitForFunction(()=>[...document.querySelectorAll('.modelOutputFrame')].every(frame=>parseFloat(frame.style.height)>0&&parseFloat(frame.style.height)<400));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no mobile horizontal overflow');
  await mkdir(path.join(root,'docs/model-output-media-20261115'),{recursive:true});
  await page.screenshot({path:path.join(root,`docs/model-output-media-20261115/preview-${width}.png`),fullPage:true});
  results.push({width,imagesLoaded:true,htmlPreviews:2,interactive:true,parentIsolated:true,pageErrors:errors});await page.close();
 }
 console.log(JSON.stringify(results,null,2));
 await writeFile(path.join(root,'docs/model-output-media-20261115/browser.json'),JSON.stringify(results,null,2)+'\n');
}finally{await browser.close();await new Promise(r=>server.close(r));await rm(project,{recursive:true,force:true});}
