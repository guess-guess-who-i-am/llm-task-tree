import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,readFile,rm,mkdir,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {TREE_READING_OUTLINE} from './tree-reading.js';
import {findChromium} from './graph-render.js';
import {readRequestText} from './test-request-body.js';

test('whole-page reading uses explicit model generation, selective updates, persistent editing and responsive prose',{timeout:60000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-browser-'));
 const source='# LLM Task Graph\n## ROOT - 避免重复预约\n- Position: 80, 80\n- Problem: 两个人同时约同一个时段怎么办？\n- Approach: 保存时原子占用时段，让只有一人成功。\n## SLOT - 原子占用\n- Position: 500, 80\n- Problem: 怎样让查询与保存不能被另一个请求插入？\n- Notes: 用唯一约束拒绝同一时段的重复预约。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## E1 - 原子占用解决并发冲突\n- Endpoints: ROOT, SLOT\n';
 await writeFile(path.join(root,'task-tree.md'),source);
 const initial={title:'为什么预约不能先查再保存',sections:[
  {id:'problem',title:'从两个人同时预约谈起',markdown:'小李和小王都想约九点。如果都先看到空位，再分别保存，就可能出现重复预约。\n\n目标是让同一时段只有一个人成功，其余人能重新选择。',sourceRefs:['task-tree.md#ROOT'],dependsOn:[]},
  {id:'method',title:'把查询与占用合成一次决定',markdown:'前面的问题出在查询与保存之间留有空隙。因此，把“判断是否空闲”和“占用”交给一次不可分割的数据库操作。\n\n### 一个最小例子\n\n令 $x$ 表示占用结果，成功时为 1，失败时为 0。同一时段必须满足：\n\n$$\nx_1+x_2\\le 1\n$$\n\n这里 $x_1$ 和 $x_2$ 分别代表小李和小王的结果。若小李得到 1，小王就只能得到 0。\n\n1. 尝试保存预约。\n2. 冲突时提示重新选择。',sourceRefs:['task-tree.md#SLOT'],dependsOn:['problem']}
 ]};
 initial.sections=TREE_READING_OUTLINE.map(({id,title})=>({...initial.sections.find(s=>s.id===id)||{id,markdown:'预约设计说明。',sourceRefs:['task-tree.md#ROOT'],dependsOn:[]},title}));
 const calls=[];let hold=false,release,streamFirst=true,providerFailure=false,malformedOnce=false;
 const provider=http.createServer(async(req,res)=>{
  const raw=await readRequestText(req);const body=JSON.parse(raw);calls.push(body);
  if(hold)await new Promise(resolve=>release=resolve);
  if(providerFailure){res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'invalid document'}}]}));return;}
  if(malformedOnce){malformedOnce=false;res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'{broken'}}]}));return;}
  const payload=JSON.parse(body.messages[1].content);
  const result=payload.targetIds.length?{sections:payload.targetIds.map(id=>({...initial.sections.find(s=>s.id===id),markdown:'前文提出并发冲突，因此由数据库唯一约束原子地决定谁占用时段。另一人收到可重选的提示。'}))}:initial;
  if(streamFirst){
   streamFirst=false;res.setHeader('content-type','text/event-stream');
   const text=JSON.stringify(result);
   res.write('data: '+JSON.stringify({choices:[{delta:{content:text.slice(0,100)}}]})+'\n\n');
   await new Promise(resolve=>release=resolve);
   res.end('data: '+JSON.stringify({choices:[{delta:{content:text.slice(100)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');return;
  }
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(result)}}]}));
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>{release?.();provider.closeAllConnections();provider.close();});
 const sourceRoot=path.resolve(import.meta.dirname,'..');
 const child=spawn(process.execPath,[path.join(sourceRoot,'server.js')],{cwd:sourceRoot,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),MODEL_AGENT_MAIN_BASE_URL:'http://127.0.0.1:'+provider.address().port+'/v1',MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model'},stdio:['ignore','pipe','pipe']});
 let log='',errors='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>errors+=b);
 t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(root,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(errors||log)),12000);child.stdout.on('data',()=>{const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);});
 const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
 const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
 await page.clock.install();
 await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await page.evaluate(()=>{clearInterval(reloadTimer);document.querySelector('#projectOverviewDialog')?.close();});
 await page.locator('#treeReadingBtn').click();const dialog=page.locator('.treeReading');
 await dialog.getByRole('heading',{name:'把分散的节点，串成一篇讲得通的文章'}).waitFor();
 assert.equal(calls.length,0,'opening never invokes the model');
 await dialog.getByRole('button',{name:'整理整页讲解'}).click();
 await dialog.locator('[role=status]').filter({hasText:/已生成.*100/}).waitFor({timeout:5000});
 assert.equal(await dialog.locator('[data-reading-section]').count(),0,'progress arrives before persistence');
 release();
 await dialog.getByRole('heading',{name:'1. 问题定义',exact:true}).waitFor();
 assert.equal(calls.length,1);assert.ok(calls.every(call=>!call.tools),'text generation does not launch tool loops or execution');
 assert.equal(await dialog.locator('.treeReadingProse .katex-display').count(),1,'display math is rendered');
 assert.equal(await dialog.locator('.treeReadingProse h6').count(),1,'Markdown headings render as headings');
 assert.equal(await dialog.locator('.treeReadingProse ol li').count(),2);
 assert.equal(await page.evaluate(()=>{const r=document.querySelector('.treeReading').getBoundingClientRect();return r.width===innerWidth&&r.height===innerHeight;}),true,'reading fills the viewport');
 const docPath=path.join(root,'.task-tree-reading',(await readdir(path.join(root,'.task-tree-reading')))[0]);
 const old=JSON.parse(await readFile(docPath,'utf8'));delete old.styleHash;old.sections=old.sections.filter(s=>['problem','method'].includes(s.id));await writeFile(docPath,JSON.stringify(old));
 await dialog.getByRole('button',{name:'检查变化'}).click();
 const reframe=dialog.getByRole('button',{name:'按六部分框架整理'});await reframe.waitFor();assert.equal(await reframe.isEnabled(),true);assert.equal(calls.length,1);
 assert.ok(await dialog.locator('[data-reading-section=method] .treeReadingProse').textContent(),'old prose remains readable');
 await reframe.click();await page.waitForFunction(()=>document.querySelectorAll('[data-reading-section]').length===6);assert.equal(calls.length,2);
 const untouched=await dialog.locator('[data-reading-section=problem] .treeReadingProse').innerHTML();
 const diskBefore=await readFile(path.join(root,'task-tree.md'),'utf8');assert.equal(diskBefore,source,'reading does not rewrite the source tree');
 await writeFile(path.join(root,'task-tree.md'),source.replace('用唯一约束','由数据库用唯一约束'));
 await dialog.getByRole('button',{name:'检查变化'}).click();
 await page.waitForFunction(()=>!document.querySelector('[data-reading-section=method] [data-reading-stale]').hidden);
 assert.equal(calls.length,2);
 if(process.env.TASK_TREE_READING_EVIDENCE_DIR){await mkdir(process.env.TASK_TREE_READING_EVIDENCE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.TASK_TREE_READING_EVIDENCE_DIR,'desktop.png')});}
 await dialog.locator('[data-reading-section=method]').getByRole('button',{name:'更新本节'}).click();
 await page.waitForFunction(()=>document.querySelector('[data-reading-section=method] .treeReadingProse')?.textContent.includes('另一人收到可重选'));
 assert.equal(calls.length,3);assert.equal(await dialog.locator('[data-reading-section=problem] .treeReadingProse').innerHTML(),untouched);
 await dialog.locator('[data-reading-section=problem]').getByRole('button',{name:'编辑',exact:true}).click();
 await dialog.getByLabel('正文（Markdown，可写公式）').fill('我的解释：先说清楚问题，再解释为什么要原子占用。');
 await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),true,'Escape must not discard the editor');
 await dialog.getByRole('button',{name:'保存本节'}).click();
 await page.waitForFunction(()=>!document.querySelector('.treeReadingEditor'));
 await dialog.getByRole('button',{name:'关闭整页讲解'}).click();await page.locator('#treeReadingBtn').click();
 await dialog.getByText('我的解释：先说清楚问题，再解释为什么要原子占用。',{exact:true}).waitFor();
 assert.equal(calls.length,3,'manual editing and reopening do not call a model');
 await dialog.locator('[data-reading-section=problem] .treeReadingSources').evaluate(el=>el.open=true);
 assert.match(await dialog.locator('[data-reading-section=problem] .treeReadingSources a').getAttribute('href'),/tree=method.*node=ROOT/);
 await page.setViewportSize({width:390,height:844});
 assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'narrow screens do not overflow the page');
 if(process.env.TASK_TREE_READING_EVIDENCE_DIR)await page.screenshot({path:path.join(process.env.TASK_TREE_READING_EVIDENCE_DIR,'mobile.png')});
 await page.setViewportSize({width:1440,height:1000});
 malformedOnce=true;hold=false;
 const beforeRepair=calls.length;
 await dialog.locator('[data-reading-section=method]').getByRole('button',{name:'更新本节'}).click();
 await page.waitForFunction(()=>!document.querySelector('[data-reading-refresh]').disabled);
 assert.equal(calls.length-beforeRepair,2,'one malformed response is repaired without a second click');
 assert.equal(await dialog.locator('[data-reading-section]').count(),6);
 assert.doesNotMatch(await dialog.locator('[role=status]').textContent(),/格式不完整/);
 providerFailure=true;hold=false;
 const previous=await readFile(docPath,'utf8');
 await dialog.locator('[data-reading-section=method]').getByRole('button',{name:'更新本节'}).click();
 await dialog.locator('[role=status]').filter({hasText:'模型返回的讲解格式不完整'}).waitFor();
 assert.equal(await readFile(docPath,'utf8'),previous,'streamed error never overwrites the saved article');
 const poll=page.waitForResponse(response=>response.url().includes('/api/tree-reading?')&&response.request().method()==='GET');
 await page.clock.fastForward(15000);await poll;
 await page.waitForFunction(()=>!document.querySelector('[data-reading-refresh]').disabled);
 assert.match(await dialog.locator('[role=status]').textContent(),/模型返回的讲解格式不完整/,'read-only polling must not erase the failed generation receipt');
 assert.equal(await dialog.locator('[data-reading-cancel]').isVisible(),false,'stream errors leave the busy state');
 await page.route('**/api/tree-reading?*',async route=>{
  if(route.request().method()==='POST')await route.fulfill({status:200,contentType:'application/x-ndjson',body:JSON.stringify({type:'progress',phase:'writing',characters:12,elapsedMs:20})+'\n'});
  else await route.continue();
 });
 await dialog.locator('[data-reading-section=method]').getByRole('button',{name:'更新本节'}).click();
 await dialog.locator('[role=status]').filter({hasText:'未收到完成结果'}).waitFor();
 assert.equal(await readFile(docPath,'utf8'),previous,'premature EOF never certifies or replaces prose');
 await page.unroute('**/api/tree-reading?*');
 providerFailure=false;release=null;
 hold=true;await dialog.locator('[data-reading-section=method]').getByRole('button',{name:'更新本节'}).click();
 await page.waitForFunction(()=>!document.querySelector('[data-reading-cancel]').hidden);
 while(!release)await new Promise(resolve=>setTimeout(resolve,10));
 await dialog.getByRole('button',{name:'取消整理'}).click();release();
 await dialog.getByText('已取消整理，已有讲解保留。',{exact:true}).waitFor();
 assert.ok(await dialog.locator('[data-reading-section=method] .treeReadingProse').textContent());
 assert.deepEqual(pageErrors,[]);
});
