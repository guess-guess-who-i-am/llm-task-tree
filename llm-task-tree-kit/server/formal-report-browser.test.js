import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from './graph-render.js';

test('formal report stays complete, white and unique through live refresh and saved history',{timeout:45000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'formal-report-browser-'));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 读懂实验结论\n- Position: 80, 80\n- Problem: 哪些结论已经核实？\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const kit=path.resolve(import.meta.dirname,'..');
  const child=spawn(process.execPath,[path.join(kit,'server.js')],{cwd:kit,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json')},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(root,{recursive:true,force:true});});
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(stderr||stdout)),12000);child.stdout.on('data',()=>{const match=stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);});
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(5000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  await page.evaluate(()=>{clearInterval(reloadTimer);document.querySelector('#projectOverviewDialog')?.close();});
  const report='## 实验结论\n\n**目前能辅助识别部分问题步骤，但还不能可靠地给每一步标注奖励。**\n\n根据上一轮保存的实验回执，结果如下。当前候选未找到对应实验报告，以下已保存结果尚未重新核对原始数据。\n\n| 评价方式 | 已有结果 | 能说明什么 |\n| --- | --- | --- |\n| 完整轨迹 | 准确率71.2% | 事后诊断 |\n\n独立留出受服务空响应和用量缺失影响，尚未完成，不能确定哪个方法最好。';
  await page.evaluate(report=>{
    directRunStates.clear();
    const run={id:'report-fixture',treeId:viewTreeId,nodeId:'ROOT',status:'completed',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),messages:[{role:'user',content:'请说明实验结论'}],output:report};
    directRunStates.set(run.id,run);activeDirectRunId=run.id;els.directRunDialog.showModal();renderDirectRunDialog();
  },report);
  const message=page.locator('.directRunMessage--assistant');
  const verify=async()=>{
    assert.equal(await message.count(),1);
    assert.equal(await message.getByRole('heading',{name:'实验结论',exact:true}).innerText(),'实验结论');
    assert.equal(await message.locator('table').count(),1);
    assert.equal(await message.locator('td').nth(1).innerText(),'准确率71.2%');
    assert.equal(await message.locator('p').count(),3);
    assert.equal(await message.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 255, 255)');
    assert.equal(await page.locator('.directRunReportDetails').count(),0);
    assert.equal((await page.locator('#directRunTranscript').innerText()).split('准确率71.2%').length-1,1);
    assert.equal(await page.locator('.directRunToolLog[open]').count(),0);
  };
  await verify();
  await page.evaluate(()=>{window.reportMessageBeforeRefresh=document.querySelector('[data-direct-run-output]');renderDirectRunDialog();});
  assert.equal(await page.evaluate(()=>window.reportMessageBeforeRefresh===document.querySelector('[data-direct-run-output]')),true,'exercise incremental update without replacing the message');
  await verify();
  await page.evaluate(report=>{const run=directRunStates.get(activeDirectRunId);run.messages.push({role:'assistant',content:report+'\n\n【实际交付回执】\n原始节点变更与文件清单',presentation:{answer:report,process:'读取保存的实验回执。'}});renderDirectRunDialog();},report);
  await verify();
  assert.equal(await page.locator('.directRunProcess[open],.directRunReceipt[open]').count(),0);
  assert.equal(await page.locator('.directRunReceipt').count(),1);
  if(process.env.TASK_TREE_REPORT_EVIDENCE_DIR){await mkdir(process.env.TASK_TREE_REPORT_EVIDENCE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.TASK_TREE_REPORT_EVIDENCE_DIR,'desktop.png')});}
  await page.setViewportSize({width:390,height:844});await verify();
  assert.equal(await message.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'report does not overflow on mobile');
  if(process.env.TASK_TREE_REPORT_EVIDENCE_DIR)await page.screenshot({path:path.join(process.env.TASK_TREE_REPORT_EVIDENCE_DIR,'mobile.png')});
  assert.deepEqual(errors,[]);
});
