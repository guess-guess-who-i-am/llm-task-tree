import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import http from 'node:http';
import path from 'node:path';
import {load} from 'cheerio';
import {findChromium} from './graph-render.js';

test('real browser exposes live repair beside three finished agents, including tools and full output without model summaries',async t=>{
  const {chromium}=createRequire(new URL('../../package.json',import.meta.url))('./prototype/swimlane-view/node_modules/playwright');
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const declarations=[...app.matchAll(/^(?:async )?function (\w+)\(/gm)];
  const fn=name=>{const i=declarations.findIndex(match=>match[1]===name);assert.ok(i>=0,name);return app.slice(declarations[i].index,declarations[i+1]?.index??app.length);};
  const functions=['directRunParallelHtml','directRunAgentActivityHtml','directRunDisclosureHtml','directRunBrief'].map(fn).join('\n');
  const original=load(await readFile(new URL('../public/index.html',import.meta.url),'utf8'));
  const dialog=original('#parallelAgentDialog').toString();
  const script=await readFile(new URL('../public/parallel-agents.js',import.meta.url),'utf8');
  const css=await readFile(new URL('../public/styles.css',import.meta.url),'utf8');
  const controls={canMessage:false,canPause:false,canResume:false,reason:'本页展示返修实际执行；整体继续请回原节点。'};
  const repair={taskId:'repair-a',sourceTaskId:'a',role:'repair',title:'返修第 1 次 · 资料分支',status:'running',summary:'R1：修复输出错误',instruction:'R1：修复输出错误',contextResumed:true,controls,
    startedAt:new Date().toISOString(),activity:{label:'正在调用 read_file'},activeTools:{read:'read_file'},liveOutput:'已定位输出错误，正在核对 result.txt。'};
  repair.parentRepairTaskId='repair-parent';repair.parentTaskId='repair-parent';
  const parent={taskId:'repair-parent',sourceTaskId:'a',role:'repair',title:'返修统筹',status:'delegated',splitChildren:['repair-a'],controls};
  const run={id:'fixture',status:'checking',jobs:['a','b','c'].map(taskId=>({taskId,title:'原分支 '+taskId,status:'completed',controls})),repairJobs:[parent,repair]};
  let summaryRequests=0;
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname.endsWith('/summary')){summaryRequests++;res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'empty',summary:''}));return;}
    if(url.pathname.includes('/api/codex/parallel/')){
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify(url.pathname.includes('/jobs/')?{job:url.pathname.endsWith('/repair-parent')?parent:repair,userMessages:[],peerMessages:[]}:{run}));return;
    }
    if(url.pathname==='/parallel.js'){res.setHeader('content-type','text/javascript; charset=utf-8');res.end(script);return;}
    if(url.pathname==='/styles.css'){res.setHeader('content-type','text/css');res.end(css);return;}
    if(url.pathname==='/fixture.js'){
      res.setHeader('content-type','text/javascript; charset=utf-8');
      res.end(`const escapeHtml=s=>String(s).replaceAll('<','&lt;'),attr=escapeHtml;const directRunDurationLabel=()=>'';${functions}\ndocument.getElementById('transcript').innerHTML=directRunParallelHtml(${JSON.stringify({status:'running',parallel:run})});`);return;
    }
    res.setHeader('content-type','text/html; charset=utf-8');res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head><body><main id="transcript"></main>${dialog}<script src="/fixture.js"></script><script src="/parallel.js"></script></body></html>`);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const executablePath=findChromium(),browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:950}});page.setDefaultTimeout(6000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(errors,[]);assert.equal(await page.locator('#transcript .parallelAgentEntry').count(),5);
  await page.locator('[data-agent-task="repair-parent"]').click();
  await page.locator('#parallelAgentBrief').getByText('子任务：返修第 1 次 · 资料分支',{exact:false}).waitFor();
  await page.locator('#parallelAgentList [data-agent-select="repair-a"]').click();
  await page.locator('#parallelAgentNowTitle').getByText('查看资料与代码').waitFor();
  assert.match(await page.locator('#parallelAgentBrief').innerText(),/上级返修：返修统筹/);
  assert.equal(await page.locator('#parallelAgentList button').count(),5);
  assert.match(await page.locator('#parallelAgentBrief').innerText(),/续接原 Agent 会话/);
  assert.equal(await page.locator('#parallelAgentSend').isDisabled(),true);
  await page.locator('#parallelAgentViewConversation').click();
  await page.locator('#parallelAgentOutput > p').getByText(/已定位输出错误/).waitFor();
  delete repair.startedAt;repair.status='blocked';repair.error='正式输入需外部授权；收到后继续';repair.finishedAt=new Date().toISOString();repair.activeTools={};run.status='failed';
  await page.locator('#parallelAgentActivity').getByText(/待补充条件或上游完成/).waitFor();
  assert.match(await page.locator('#parallelAgentActivity').innerText(),/启动时间未记录/);
  assert.equal(summaryRequests,0,'repair viewing does not require another model round');
  assert.deepEqual(errors,[]);
  const dir=path.resolve(import.meta.dirname,'../../docs/reviewer-repair-fix-20261112');await mkdir(dir,{recursive:true});
  await page.screenshot({path:path.join(dir,'repair-visible-desktop.png')});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(dir,'repair-visible-mobile.png')});
});
