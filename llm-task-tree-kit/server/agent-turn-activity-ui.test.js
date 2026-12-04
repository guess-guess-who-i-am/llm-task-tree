import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {retainedAgentId} from './agent-directory.js';

test('real page distinguishes this turn from history, opens the exact execution and preserves association after reload',{timeout:45000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-activity-ui-'));
  const runId=randomUUID(),agentId=retainedAgentId(runId,'old-task');
  await mkdir(path.join(root,'.task-tree-runs'));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 示例项目\n- Problem: 完成当前任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'.task-tree-runs',runId+'.json'),JSON.stringify({id:runId,status:'accepted',sourceTree:{id:'method'},sourceSelection:{treeId:'method',nodeId:'ROOT'},createdAt:'2026-11-10T00:00:00Z',updatedAt:'2026-11-10T01:00:00Z',jobs:[{taskId:'old-task',nodeId:'ROOT',title:'历史资料分析',instruction:'核对原有资料',status:'completed',output:'这是旧执行的专属报告，不是本轮新任务。'}]}));
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({runs:[{id:'current-turn',treeId:'method',nodeId:'ROOT',status:'completed',createdAt:'2026-11-11T00:00:00Z',agentTracking:true,agentLinks:[{agentId,runId,taskId:'old-task',title:'历史资料分析',relationship:'observed'}],messages:[{role:'user',content:'查看之前的结果'}],output:'已查看旧报告。'}]}));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,PORT:'0',TASK_TREE_NO_OPEN:'1',TASK_TREE_PROJECT_ROOT:root,CODEX_HOME:path.join(root,'home')},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const exit=new Promise(r=>child.once('exit',r));child.kill();await exit;}await rm(root,{recursive:true,force:true});});
  let log='';
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(log)),12000);child.stdout.on('data',data=>{log+=data;const url=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];if(url){clearTimeout(timer);resolve(url);}});child.stderr.on('data',data=>log+=data);child.once('error',reject);});
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  // Association/navigation is the subject; summaries must not invoke a paid model.
  await page.route('**/api/codex/parallel/*/jobs/*/summary*',route=>route.fulfill({json:{status:'empty',summary:''}}));
  const open=async()=>{await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();await page.locator('#directRunReopenBtn').click();};
  await open();
  const activity=page.locator('[data-agent-activity]');
  assert.match(await activity.textContent(),/本轮新建 0/);
  assert.match(await activity.textContent(),/仅查看历史 1/);
  const link=activity.locator('[data-agent-run]');assert.equal(await link.getAttribute('data-agent-run'),runId);
  await link.click();await page.waitForFunction(()=>document.querySelector('#parallelAgentDialog').open&&document.querySelector('#parallelAgentTitle').textContent.includes('历史资料分析'));
  assert.match(await page.locator('#parallelAgentTitle').textContent(),/历史资料分析/);
  assert.match(await page.locator('#parallelAgentDialog').textContent(),/旧执行的专属报告/);
  await page.locator('#parallelAgentClose').click();
  const artifact=path.resolve(import.meta.dirname,'../../docs/agent-association-20261111');
  await page.screenshot({path:path.join(artifact,'desktop.png')});
  await page.setViewportSize({width:390,height:844});
  const geometry=await page.locator('#directRunDialog').evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth}));
  assert.ok(geometry.scroll<=geometry.width+1,JSON.stringify(geometry));
  await page.screenshot({path:path.join(artifact,'mobile.png')});
  await open();assert.match(await activity.textContent(),/仅查看历史 1/);
  assert.equal((await(await fetch(base+'/api/codex/run/current-turn')).json()).run.agentActivity.links[0].runId,runId);
  // Reproduce a stopped main conversation alongside an independently resumed
  // retained plan, including a delivered linked job whose siblings still work.
  const saved=(await(await fetch(base+'/api/codex/run/current-turn')).json()).run;
  let relatedStatus='running';
  // The page polls with ?view=progress, so the pattern must cover the query too.
  await page.route('**/api/codex/run/current-turn**',route=>route.fulfill({json:{run:{...saved,status:'stopped',
    agentActivity:{...saved.agentActivity,links:saved.agentActivity.links.map(link=>({...link,relationship:'guided',status:'completed',runStatus:relatedStatus}))}}}}));
  await page.waitForFunction(()=>document.querySelector('#directRunDialogStatus').textContent==='本轮已停止 · 关联分工进行中');
  assert.equal(await page.locator('#directRunStopBtn').isVisible(),false,'reading related work cannot grant main-turn ownership or a misleading stop control');
  relatedStatus='stopped';
  await page.waitForFunction(()=>document.querySelector('#directRunDialogStatus').textContent==='本轮已停止 · 可继续对话');
  relatedStatus='running';
  await page.waitForFunction(()=>document.querySelector('#directRunDialogStatus').textContent==='本轮已停止 · 关联分工进行中');
  assert.deepEqual(errors,[]);
});
