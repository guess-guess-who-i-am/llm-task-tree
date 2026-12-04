import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const require=createRequire(import.meta.url);
const {chromium}=require('../prototype/swimlane-view/node_modules/playwright');
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const fn=source.slice(source.indexOf('function directRunParallelHtml('),source.indexOf('\nfunction directRunCompletionNotice('));
const css=await readFile(new URL('../public/styles.css',import.meta.url),'utf8');
const browser=await chromium.launch({headless:true});
try {
  const page=await browser.newPage();
  await page.setContent('<!doctype html><html lang="zh"><meta charset="utf-8"><body><main style="max-width:800px;margin:20px auto;padding:12px" id="progress"></main></body></html>');
  await page.addStyleTag({content:css});
  await page.evaluate(({fn})=>{
    const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
    const render=new Function('escapeHtml','attr',fn+';return directRunParallelHtml;')(escape,escape);
    document.querySelector('#progress').innerHTML=render({parallel:{id:'example',reason:'独立章节并行，完成后统一验收。',jobs:[
      {taskId:'chapter-1',title:'第1节：资料分析',status:'running',activity:{label:'已完成 read_file'},communication:{label:'已收到2条回复，继续自己的任务'},contextActivity:{message:'本分支上下文已压缩'},executionStrategy:{reason:'按独立资料分片继续并发'}},
      {taskId:'chapter-2',title:'第2节：指标与例子',status:'running',activity:{label:'正在调用 exec_command'},communication:{label:'1条批量咨询等待回复'}}]}});
  },{fn});
  await mkdir(new URL('../artifacts/',import.meta.url),{recursive:true});
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:800});
    for(const text of ['本分支上下文已压缩','已收到2条回复，继续自己的任务','执行方式：按独立资料分片继续并发'])assert.ok(await page.getByText(text,{exact:true}).isVisible());
    assert.equal(await page.getByRole('button',{name:'查看进展 / 对话'}).count(),2);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:fileURLToPath(new URL(`../artifacts/agent-progress-${width}.png`,import.meta.url)),fullPage:true});
  }
  console.log('branch progress: desktop/mobile strategy, compaction, batched messages and conversation entries visible; no horizontal overflow');
}finally{await browser.close();}
