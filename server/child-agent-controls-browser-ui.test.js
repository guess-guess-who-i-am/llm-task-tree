import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import http from 'node:http';
import path from 'node:path';
import {load} from 'cheerio';
import {findChromium} from './graph-render.js';

test('real browser scopes child messages, attachments, pause/resume and safe followup below its owning dialogue',async t=>{
  const {chromium}=createRequire(new URL('../../package.json',import.meta.url))('./prototype/swimlane-view/node_modules/playwright');
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const declarations=[...app.matchAll(/^(?:async )?function (\w+)\(/gm)];
  const fn=name=>{const i=declarations.findIndex(match=>match[1]===name);assert.ok(i>=0,name);return app.slice(declarations[i].index,declarations[i+1]?.index??app.length);};
  const functions=['directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml','directRunLiveParts','directRunEventsHtml','directRunParallelHtml','directRunReviewPending','directRunCompletionNotice','directRunAcceptanceResult','directRunAcceptanceHtml','directRunTypingLabel','directRunStreamValue','directRunTranscriptHtml'].map(fn).join('\n');
  const original=load(await readFile(new URL('../public/index.html',import.meta.url),'utf8'));
  const dialog=original('#parallelAgentDialog').toString();
  const css=await readFile(new URL('../public/styles.css',import.meta.url),'utf8');
  const script=await readFile(new URL('../public/parallel-agents.js',import.meta.url),'utf8');
  const controls={canMessage:true,canPause:true,canResume:false,messageMode:'guidance',attachmentScope:{treeId:'method',nodeId:'ROOT'}};
  const longOutput='这是完整执行记录，保留在对话中，不应挤占当前任务面板。'.repeat(100)+'\n已保存读取接口，正在运行对应测试。';
  const run={id:'mock',status:'running',jobs:[{taskId:'a',title:'补齐图片与文档的自动提取',status:'running',controls:{...controls},liveOutput:longOutput,startedAt:new Date(Date.now()-1002000).toISOString(),completedTools:63,modelUsage:{requests:30,reportedRequests:29,inputTokens:4181160,outputTokens:20611},activeTools:{test:'exec_command'}},{taskId:'b',title:'实现写入',status:'running',controls:{...controls},liveOutput:'B 继续工作'}]};
  const next={id:'next',status:'running',jobs:[{taskId:'a',title:'最新要求续接',status:'running',controls:{...controls},liveOutput:'仅执行新要求，旧成果保留'}]};
  const posts=[],messages=[];let failMessage=true;
  const agentId='agent-'+'a'.repeat(64);run.jobs[0].agentId=agentId;next.jobs[0].agentId=agentId;
  const historical={agentId,runId:'next',taskId:'a',title:'权限设计原 Agent',summary:'已完成角色矩阵',status:'running',turnCount:2};
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    res.setHeader('content-type','application/json');
    if(url.pathname==='/api/agents'){res.end(JSON.stringify({agents:[historical]}));return;}
    if(url.pathname===`/api/agents/${agentId}`){res.end(JSON.stringify({agent:{...historical,turns:[{runId:'past',taskId:'old',title:'权限设计',task:'区分医生和患者权限',status:'completed',report:'原交付：患者只读自己的记录。'},{runId:'next',taskId:'a',title:'最新续接',task:'补充撤销权限',status:'running'}]}}));return;}
    if(req.method==='POST'){
      let raw='';for await(const chunk of req)raw+=chunk;
      if(url.pathname==='/api/chat/attachments'){
        posts.push({kind:'attachment',query:Object.fromEntries(url.searchParams),raw});res.end(JSON.stringify({attachment:{id:'file-1',name:url.searchParams.get('name'),kind:'document'}}));return;
      }
      const body=JSON.parse(raw);posts.push({path:url.pathname,body});
      if(url.pathname.endsWith('/control')){
        const job=run.jobs.find(job=>url.pathname.includes(`/jobs/${job.taskId}/`));
        job.status=body.action==='pause'?'paused':'running';Object.assign(job.controls,{canPause:body.action!=='pause',canResume:body.action==='pause'});
        res.end(JSON.stringify({run}));return;
      }
      if(failMessage){failMessage=false;res.writeHead(503);res.end(JSON.stringify({error:'fixture offline'}));return;}
      if(body.mode==='followup'){res.end(JSON.stringify({run,followupRunId:'next',followupTaskId:'a'}));return;}
      if(body.mode==='resume'){run.status='running';run.jobs[0].status='running';run.jobs[0].controls={...controls};}
      messages.push({...body,status:'queued'});res.end(JSON.stringify({run,message:messages.at(-1)}));return;
    }
    if(url.pathname.endsWith('/summary')){
      const selected=url.pathname.includes('/next')?next:run;
      const id=url.pathname.match(/\/jobs\/([^/]+)\/summary$/)?.[1];
      const job=selected.jobs.find(job=>job.taskId===id);
      res.end(JSON.stringify({status:'ready',summary:job.error|| (job.liveOutput===longOutput?'已保存读取接口，正在运行对应测试。':job.liveOutput||'模型还没说明具体做法。')}));return;
    }
    if(url.pathname.includes('/api/codex/parallel/')){
      const selected=url.pathname.includes('/next')?next:run;
      const taskId=url.pathname.match(/\/jobs\/([^/]+)$/)?.[1];
      res.end(JSON.stringify(taskId?{job:selected.jobs.find(job=>job.taskId===taskId),userMessages:messages.filter(message=>message.taskId===taskId),peerMessages:[]}:{run:selected}));return;
    }
    if(url.pathname==='/parallel.js'){res.setHeader('content-type','text/javascript; charset=utf-8');res.end(script);return;}
    if(url.pathname==='/fixture.js'){
      const conversation={status:'running',messages:[{role:'user',content:'旧问题'},{role:'assistant',content:'旧回答'},{role:'user',content:'本轮实现要求'}],parallel:{...run,ownerMessageIndex:2}};
      res.setHeader('content-type','text/javascript; charset=utf-8');res.end(`const escapeHtml=s=>String(s).replaceAll('<','&lt;'),attr=escapeHtml,renderMarkdownLite=escapeHtml;${functions}\ndocument.getElementById('transcript').innerHTML=directRunTranscriptHtml(${JSON.stringify(conversation)});`);return;
    }
    if(url.pathname==='/styles.css'){res.setHeader('content-type','text/css');res.end(css);return;}
    res.setHeader('content-type','text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head><body><main id="transcript"></main>${dialog}<script src="/fixture.js"></script><script src="/parallel.js"></script></body></html>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const executablePath=findChromium();const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(5000);
  const errors=[];page.on('pageerror',error=>errors.push(error.stack||error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(errors,[]);
  assert.equal(await page.locator('#transcript').evaluate(element=>{
    const children=[...element.children],owner=children.findIndex(item=>item.textContent.includes('本轮实现要求'));
    return children.findIndex(item=>item.hasAttribute('data-direct-run-parallel'))>owner;
  }),true);
  await page.locator('[data-agent-task="a"]').click();
  const showView=async name=>{const control=page.locator('#parallelAgentViewConversation');if(await control.getAttribute('aria-pressed')!==String(name==='Conversation'))await control.click();};
  await page.locator('#parallelAgentNowTitle').getByText('执行命令或验证').waitFor();
  assert.equal(await page.locator('#parallelAgentOverview').isVisible(),true);
  assert.equal(await page.locator('#parallelAgentOutput').isVisible(),false);
  assert.equal(await page.locator('#parallelAgentActivity').isVisible(),false,'token and call counts stay out of the default view');
  assert.equal(await page.locator('#parallelAgentNowTitle').innerText(),'执行命令或验证');
  assert.equal(await page.locator('#parallelAgentStages').count(),0,'no stage hierarchy');
  assert.equal(await page.locator('#parallelAgentGraphic svg').count(),1);
  const defaultText=await page.locator('#parallelAgentDialog').innerText();
  assert.doesNotMatch(defaultText,/完整执行记录|输入.*输出.*token|最近进展|下一检查点|已用|已合入.*文件/);
  assert.match(defaultText,/已保存读取接口，正在运行对应测试/);
  assert.ok(Array.from(defaultText).length<=200,'the short summary fits the intended reading budget');
  assert.doesNotMatch(await page.locator('#parallelAgentBrief').innerText(),/…/);
  assert.equal(await page.locator('#parallelAgentElapsed').count(),0);
  assert.equal(await page.locator('#parallelAgentOutcome').count(),0);
  assert.ok(await page.locator('#parallelAgentBrief').evaluate(e=>parseFloat(getComputedStyle(e).fontSize))>=22);

  assert.equal(await page.locator('#parallelAgentViewTask').count(),0);
  assert.equal(await page.locator('#parallelAgentViewMetrics').count(),0);
  assert.equal(await page.locator('#parallelAgentList small').count(),0,'no repeated activity paragraphs in the agent list');
  const artifactDir=path.resolve(import.meta.dirname,'../../docs/agent-summary-ui-20261102');await mkdir(artifactDir,{recursive:true});
  const compact=await page.locator('#parallelAgentDialog').boundingBox();
  assert.ok(compact.height<600,'short progress should not stretch into a tall empty window');
  assert.ok(compact.width<=950,'journal has a readable compact width');
  const contentBox=await page.locator('#parallelAgentContent').boundingBox(),savedBox=await page.locator('#parallelAgentBrief').boundingBox();
  assert.ok(contentBox.y+contentBox.height-savedBox.y-savedBox.height<=24,'no empty filler below the last progress item');
  await page.screenshot({path:path.join(artifactDir,'desktop.png')});
  const contrasts=await page.evaluate(()=>{
    const rgb=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(c=>{c/=255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});
    const luminance=color=>rgb(color).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
    return ['#parallelAgentNowTitle','#parallelAgentTitle','#parallelAgentBrief','#parallelAgentViewConversation','#parallelAgentSummary'].map(selector=>{
      const el=document.querySelector(selector),color=getComputedStyle(el).color;let bg=getComputedStyle(el).backgroundColor,parent=el;
      while(bg==='rgba(0, 0, 0, 0)'&&parent.parentElement){parent=parent.parentElement;bg=getComputedStyle(parent).backgroundColor;}
      const a=luminance(color),b=luminance(bg);return {selector,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
    });
  });
  for(const value of contrasts)assert.ok(value.ratio>=4.5,JSON.stringify(value));
  await page.setViewportSize({width:1280,height:720});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:path.join(artifactDir,'desktop-720.png')});
  const outcome=await page.locator('.parallelAgentLive').boundingBox(),composer=await page.locator('#parallelAgentForm').boundingBox();
  assert.ok(outcome.y+outcome.height<=composer.y,'saved/integration state must be visible above composer at 720px height');
  const frame=await page.locator('#parallelAgentDialog').boundingBox(),pause=await page.locator('#parallelAgentPause').boundingBox();
  assert.ok(pause.y+pause.height<=frame.y+frame.height,'pause action stays in the dialog at 720px height');
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator('#parallelAgentDialog').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
  assert.equal(await page.locator('#parallelAgentNowTitle').isVisible(),true);
  await page.screenshot({path:path.join(artifactDir,'mobile.png')});
  await page.setViewportSize({width:1440,height:1000});
  await showView('Conversation');
  assert.equal(await page.locator('#parallelAgentOutput').textContent(),longOutput,'complete original narration remains available');
  await showView('Conversation');
  assert.match(await page.locator('#parallelAgentActivity').innerText(),/4181160/);
  await showView('Progress');
  await page.locator('#parallelAgentViewConversation').focus();
  await page.keyboard.press('Enter');assert.equal(await page.locator('#parallelAgentOutput').isVisible(),true);
  await showView('Progress');
  await page.locator('#parallelAgentInput').fill('仅指导 A');
  await page.locator('#parallelAgentPause').click();
  await page.getByRole('button',{name:'恢复',exact:true}).waitFor();
  assert.equal(run.jobs[0].status,'paused');assert.equal(run.jobs[1].status,'running');
  await page.locator('#parallelAgentPause').click();
  await page.getByRole('button',{name:'暂停',exact:true}).waitFor();
  await page.locator('#parallelAgentFileInput').setInputFiles({name:'说明.md',mimeType:'text/markdown',buffer:Buffer.from('必须保留旧成果')});
  await page.locator('#parallelAgentAttachments').getByText('说明.md · 已就绪').waitFor();
  await page.locator('#parallelAgentSend').click();
  await page.locator('#parallelAgentNotice').getByText(/发送未确认/).waitFor();
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'仅指导 A');
  assert.match(await page.locator('#parallelAgentAttachments').innerText(),/说明.md/);
  await page.locator('[data-agent-select="b"]').click();await page.locator('#parallelAgentInput').fill('B 草稿');
  await page.locator('[data-agent-select="a"]').click();assert.equal(await page.locator('#parallelAgentInput').inputValue(),'仅指导 A');
  await page.locator('#parallelAgentSend').click();
  await showView('Conversation');await page.locator('#parallelAgentMessages').getByText('仅指导 A').waitFor();
  const sends=posts.filter(post=>post.path?.endsWith('/messages'));
  assert.equal(sends.length,2);assert.equal(sends[0].body.clientMessageId,sends[1].body.clientMessageId);
  assert.deepEqual(sends[1].body.attachments,['file-1']);assert.equal(sends[1].body.taskId,'a');
  assert.deepEqual(posts.find(post=>post.kind==='attachment').query,{treeId:'method',nodeId:'ROOT',name:'说明.md'});
  await showView('Progress');
  const originalJobs=[...run.jobs];
  run.jobs.push(...Array.from({length:10},(_,i)=>({taskId:'extra-'+i,title:'并行分支 '+i+'：完成资料校验与原始记录整理',status:'running',controls:{...controls}})));
  await page.locator('[data-agent-select="extra-9"]').waitFor();
  const denseFrame=await page.locator('#parallelAgentDialog').boundingBox();
  assert.ok(denseFrame.height<600,'many branches scroll the roster instead of inflating short progress');
  assert.equal(await page.locator('#parallelAgentList').evaluate(e=>[...e.querySelectorAll('button')].every(b=>{const r=b.getBoundingClientRect(),p=e.getBoundingClientRect();return r.left>=p.left&&r.right<=p.right&&r.top>=p.top&&r.bottom<=p.bottom;})),true,'12 graphical agents stay visible together');
  assert.equal(await page.locator('#parallelAgentList strong').first().isVisible(),false,'names are shown once, in the selected detail');
  await page.screenshot({path:path.join(artifactDir,'dense-roster.png')});
  run.jobs=originalJobs;
  run.jobs[0].status='failed';run.jobs[0].controls={...controls,canPause:false,canResume:true,messageMode:'recover'};
  run.jobs[0].error='输入资料缺失：需要补齐原始图片。';
  await page.getByRole('button',{name:'补充并继续',exact:true}).waitFor();
  await showView('Progress');
  await page.locator('#parallelAgentNowTitle').getByText('遇到问题').waitFor();
  assert.equal(await page.locator('#parallelAgentProblem').isVisible(),false);
  await page.locator('#parallelAgentBrief').getByText('输入资料缺失：需要补齐原始图片。',{exact:true}).waitFor();
  await page.screenshot({path:path.join(artifactDir,'failed.png')});
  await showView('Conversation');
  assert.equal(await page.getByRole('button',{name:'重试',exact:true}).isEnabled(),true);
  await page.locator('#parallelAgentInput').fill('保留原成果并恢复整合');await page.locator('#parallelAgentSend').click();
  await page.locator('#parallelAgentMessages').getByText('保留原成果并恢复整合').waitFor();
  const recovery=posts.filter(post=>post.path?.endsWith('/messages')).at(-1);
  assert.equal(recovery.path,'/api/codex/parallel/mock/messages');assert.equal(recovery.body.mode,'resume');
  assert.equal(recovery.body.taskId,'a');assert.equal(run.jobs[1].status,'running');
  run.jobs[0].status='completed';delete run.jobs[0].error;run.jobs[0].controls={...controls,canPause:false,messageMode:'continue'};run.status='applying';
  await page.getByRole('button',{name:'续接',exact:true}).waitFor();
  await page.locator('#parallelAgentInput').fill('只回答新增问题');await page.locator('#parallelAgentSend').click();
  await showView('Conversation');
  await page.locator('#parallelAgentOutput').getByText('仅执行新要求，旧成果保留').waitFor();
  assert.equal(posts.filter(post=>post.path?.endsWith('/messages')).at(-1).body.mode,'followup');
  const postsBeforeHistory=posts.length;
  await page.locator('#parallelAgentDialog [data-agent-history]').click();
  await page.locator('#parallelAgentList').getByText('权限设计原 Agent').waitFor();
  assert.equal(posts.length,postsBeforeHistory,'opening history cannot execute or mutate a task');
  await page.locator('#parallelAgentList [data-agent-run="next"]').click();
  await showView('Conversation');
  await page.locator('#parallelAgentHistory:not([hidden])').waitFor();
  await page.locator('#parallelAgentHistory summary').click();
  await page.locator('#parallelAgentHistoryContent').getByText('原交付：患者只读自己的记录。').waitFor();
  await page.locator('#parallelAgentInput').fill('沿用角色矩阵补充撤销权限');
  await page.locator('#parallelAgentSend').click();
  await page.locator('#parallelAgentMessages').getByText('沿用角色矩阵补充撤销权限').waitFor();
  const reused=posts.filter(post=>post.path?.endsWith('/messages')).at(-1);
  assert.equal(reused.path,'/api/codex/parallel/next/messages');assert.equal(reused.body.taskId,'a');
  await page.locator('#parallelAgentDialog [data-agent-history]').click();
  await page.locator('#parallelAgentList [data-agent-run="next"]').click();
  await showView('Conversation');
  await page.locator('#parallelAgentHistory:not([hidden])').waitFor();
  await page.screenshot({path:path.join(artifactDir,'conversation.png')});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.locator('#parallelAgentDialog').evaluate(element=>element.scrollWidth<=element.clientWidth),true);
  assert.deepEqual(errors,[]);
  await writeFile(path.join(artifactDir,'browser-result.json'),JSON.stringify({ok:true,realBrowser:true,mockHttpOnly:true,posts:posts.length,viewports:[1440,1280,390],compactFrame:compact,denseFrame,contrasts,keyboardEnter:true,defaultVisibleCharacters:defaultText.length,completeNarrationPreserved:true,conciseModelExplanationVisible:true,errors},null,2));
  console.log(JSON.stringify({artifactDir,realBrowser:true,mockHttpOnly:true,posts:posts.length}));
});
