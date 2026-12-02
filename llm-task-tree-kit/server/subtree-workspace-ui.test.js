import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { findChromium } from './graph-render.js';
import { parseTreeNodeFields } from './tree-quality.js';
import {readRequestText} from './test-request-body.js';

const source = path.resolve(import.meta.dirname, '..');
const { chromium } = createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
const main = '# LLM Task Graph\n## ROOT - 项目总目标\n- Problem: 保留主树并独立操作子树\n## N1 - 身体底盘\n- Folded: true\n- SubtreeFile: subtrees/N1.md\n- SubtreeCount: 3\n## N2 - 兄弟分支\n- Problem: 不应被修改\n# GraphState\n- Current: ROOT\n- Next: N2\n# Edges\n## E1 - 底盘\n- Endpoints: ROOT, N1\n## E2 - 兄弟\n- Endpoints: ROOT, N2\n';
// Saving a subtree folds its root summary (title, Problem, Completion,
// CurrentResult) into the parent index by design: /api/subtree-file answers with
// the synchronized stub. The rest of the parent must stay byte-identical, so
// compare with those synced summary lines removed.
const stripFoldSummary = text => text.replace(/^- (?:Problem|Completion|CurrentResult):[^\n]*\n/gm, '');
const sub = '# LLM Task Graph Subtree\n> Fold root: N1\n## N1 - 身体底盘\n- Problem: 保持健康\n## N1_A - 睡眠\n- Problem: 建立作息\n- NextIdea: 保存睡眠记录\n## N1_B - 时间\n- Problem: 安排时间\n# GraphState\n- Current: N1\n- Next: N1_A\n# Edges\n## EA - 睡眠\n- Endpoints: N1, N1_A\n## EB - 时间\n- Endpoints: N1, N1_B\n';
let root, runtimeHome, child, browser, base, gateway;
const attachmentModelRequests = [];
let cancelledFixtureStreams = 0;
test('agent guidance HTTP endpoint persists receipts, deduplicates and distinguishes invalid, missing and finished targets',async()=>{
  const id='agent-guidance-contract';
  const run={id,status:'running',jobs:[{taskId:'a',status:'running',instruction:'完成A'},{taskId:'done',status:'completed',instruction:'完成B'}],events:[]};
  await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
  const file=path.join(root,'.task-tree-runs',id+'.json');await writeFile(file,JSON.stringify(run));
  const post=async(body,runId=id)=>{
    const response=await fetch(`${base}/api/codex/parallel/${runId}/messages`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,...await response.json()};
  };
  const body={taskId:'a',content:'补齐验收要求',clientMessageId:'request-1'};
  const saved=await post(body);assert.equal(saved.status,202);assert.equal(saved.message.status,'queued');
  assert.equal((await post(body)).message.id,saved.message.id);
  assert.equal(JSON.parse(await readFile(file,'utf8')).userMessages.length,1);
  assert.equal((await post({...body,taskId:'missing'})).code,'AGENT_NOT_FOUND');
  // A finished branch must not silently accept guidance into a frozen run;
  // the host asks the user to confirm an independent continuation instead.
  assert.equal((await post({...body,taskId:'done',clientMessageId:'done'})).code,'FOLLOWUP_CONFIRMATION_REQUIRED');
  assert.equal((await post({...body,content:' '})).status,400);
  assert.equal((await post({...body,content:'改变请求'})).status,409);
  assert.equal((await post(body,'missing-run')).code,'RUN_NOT_FOUND');
});

test('Agent workbench shows live workers and accepts scoped guidance without losing drafts or scroll position',async t=>{
  const page=await pageFor(t);page.setDefaultTimeout(20000);
  const run={id:'agents-fixture',status:'running',objective:'协作实现',jobs:[
    {taskId:'a',title:'实现读取',instruction:'完整任务：实现读取与验证，保留所有验收要求。',status:'running',startedAt:new Date().toISOString(),completedTools:3,activity:{label:'正在调用 read_file'},liveOutput:Array.from({length:50},(_,i)=>`第 ${i} 行进展`).join('\n\n')},
    {taskId:'b',title:'实现写入',instruction:'实现写入并协调接口。',status:'running',liveOutput:'B 继续工作，不等待用户。'}],userMessages:[],peerMessages:[{id:'peer',fromTaskId:'a',toTaskId:'b',question:'统一返回哪些字段？',response:'使用 id 和 status。'}]};
  const posts=[],queuedItems=[];let hold;
  await page.route(/\/api\/codex\/parallel\/agents-fixture(?:\?.*)?$/,route=>route.fulfill({json:{run}}));
  await page.route(/\/api\/codex\/parallel\/agents-fixture\/jobs\/[^/?]+(?:\?.*)?$/,route=>{
    const id=new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({json:{job:run.jobs.find(job=>job.taskId===id),userMessages:run.userMessages,peerMessages:run.peerMessages}});
  });
  // Guidance now travels through the shared durable queue, so that is the
  // request to intercept; the old per-run messages endpoint is no longer called
  // by the composer and intercepting it left this test waiting forever.
  await page.route('**/api/chat/queue*',async route=>{
    const method=route.request().method();
    if(method!=='POST')return route.fulfill({json:{queue:{items:queuedItems,paused:false}}});
    const payload=route.request().postDataJSON();posts.push(payload);
    if(posts.length===1){await new Promise(resolve=>{hold=resolve;});await route.abort('failed');return;}
    // The queue carries the addressee inside target. Publish it there so the
    // composer's own queue view updates, and also into the run view because the
    // per-agent record list is what renders each message's delivery state.
    queuedItems.push({id:'saved-message',revision:1,status:'queued',
      content:payload.content,intent:payload.intent,clientMessageId:payload.clientMessageId,
      target:payload.target,createdAt:new Date().toISOString()});
    run.userMessages.push({id:'saved-message',taskId:payload.target?.taskId,status:'queued',
      content:payload.content,intent:payload.intent,clientMessageId:payload.clientMessageId,
      createdAt:new Date().toISOString()});
    await route.fulfill({status:202,json:{queue:{items:queuedItems,paused:false}}});
  });
  // Exercise the actual table entry, and verify node dialogues expose the same run.
  await page.evaluate(run=>{
    renderParallelRun(run);document.getElementById('codexParallelDialog').showModal();
    const markup=directRunParallelHtml({parallel:run});
    if(!markup.includes('data-agent-run="agents-fixture"'))throw new Error('node entry missing');
  },run);
  await page.locator('[data-agent-task="a"]').click();
  await page.waitForFunction(()=>document.querySelector('#parallelAgentOutput')?.textContent.includes('第 49 行'));
  assert.match(await page.locator('#parallelAgentActivity').innerText(),/3 次工具调用/);
  // The task detail used to sit behind a <summary>; it now lives in the record
  // view, so reveal it the way a user does instead of toggling a removed element.
  await page.locator('#parallelAgentViewConversation').click();
  assert.match(await page.locator('#parallelAgentTask').innerText(),/保留所有验收要求/);
  await page.locator('#parallelAgentInput').fill('只指导 A，补齐校验');
  await page.locator('[data-agent-select="b"]').click();
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'');
  await page.locator('#parallelAgentInput').fill('B 的草稿');
  await page.locator('[data-agent-select="a"]').click();
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'只指导 A，补齐校验');
  await page.locator('#parallelAgentSend').click();
  await page.waitForFunction(()=>document.querySelector('#parallelAgentSend').disabled);
  await page.locator('[data-agent-select="b"]').click();
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'B 的草稿');
  for(let i=0;i<100&&!hold;i++)await new Promise(resolve=>setTimeout(resolve,10));
  hold();
  await page.locator('[data-agent-select="a"]').click();
  await page.waitForFunction(()=>!document.querySelector('#parallelAgentSend').disabled);
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'只指导 A，补齐校验');
  await page.locator('#parallelAgentSend').click();
  await page.waitForFunction(()=>document.querySelector('#parallelAgentMessages').textContent.includes('等待下一次模型请求送达'));
  assert.equal(posts.length,2);assert.equal(posts[0].clientMessageId,posts[1].clientMessageId,'uncertain network retry reuses its message id');
  assert.equal(posts[1].target.taskId,'a');
  assert.equal(await page.locator('#parallelAgentInput').inputValue(),'');
  assert.match(await page.locator('#parallelAgentMessages').innerText(),/统一返回哪些字段/);
  run.userMessages[0].status='delivered';run.jobs[0].liveOutput+='\n\n新的进度';
  await page.locator('#parallelAgentContent').evaluate(el=>{el.scrollTop=40;});
  await page.waitForFunction(()=>document.querySelector('#parallelAgentOutput').textContent.includes('新的进度'));
  assert.equal(await page.locator('#parallelAgentContent').evaluate(el=>el.scrollTop),40,'stream does not force scrolling');
  assert.match(await page.locator('#parallelAgentMessages').innerText(),/已交给模型/);
  await page.screenshot({path:path.join(source,'artifacts/agent-workbench-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.locator('#parallelAgentDialog').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.screenshot({path:path.join(source,'artifacts/agent-workbench-mobile.png')});
  run.jobs[0].status='completed';run.jobs[0].acceptingGuidance=false;
  await page.waitForFunction(()=>document.querySelector('#parallelAgentInput').disabled);
  assert.match(await page.locator('#parallelAgentHint').innerText(),/回到节点/);
  await page.locator('#parallelAgentClose').click();
  assert.equal(await page.locator('#codexParallelDialog').evaluate(el=>el.open),true,'closing workbench returns to its parent dialog');
  assert.equal(posts.length,2,'viewing/switching/closing never starts tasks');
});

test('failed node turn resumes through an empty Send with history, while empty editing and duplicate clicks stay guarded', async t => {
  const post = body => fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await fetch(base + '/api/codex/conversation?treeId=method&nodeId=N2', { method: 'DELETE' });
  const first = await (await post({ treeId: 'method', nodeId: 'N2', progress: true, prompt: '[DIALOGUE_FAILURE_FIXTURE] 先完成剩余工作' })).json();
  for (let i = 0; i < 500; i++) {
    const run = (await (await fetch(base + '/api/codex/run/' + first.id)).json()).run;
    if (run.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const failedRun = (await (await fetch(base + '/api/codex/run/' + first.id)).json()).run;
  assert.equal(failedRun.status, 'failed', JSON.stringify({ phase: failedRun.phase, requests: attachmentModelRequests.length, events: failedRun.events?.slice(-3) }));
  const page = await pageFor(t); page.setDefaultTimeout(20000);
  await page.locator('#directRunReopenBtn').click();
  await page.locator('#directRunConversationSelect').selectOption(first.id);
  await page.locator('[data-direct-run-edit="0"]').click();
  await page.locator('#directRunMessageInput').fill('');
  let sends = 0; page.on('request', r => { if (new URL(r.url()).pathname === '/api/codex/run' && r.method() === 'POST') sends++; });
  await page.locator('#directRunSendBtn').click();
  assert.equal(sends, 0, 'blank historical edit must never be interpreted as continuation');
  await page.locator('#directRunCancelEditBtn').click();
  await page.locator('#directRunMessageInput').fill('');
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
  await page.locator('#directRunSendBtn').dblclick();
  const acceptedResponse = await response;
  assert.equal(acceptedResponse.status(), 202);
  const sent = acceptedResponse.request().postDataJSON();
  assert.equal(sent.fresh, false); assert.equal(sent.nodeId, 'N2'); assert.match(sent.prompt, /继续.*未完成/);
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  assert.equal(sends, 1, 'double click submits one turn only');
  const request = attachmentModelRequests.at(-1);
  assert(request.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[DIALOGUE_FAILURE_FIXTURE]')));
  assert(request.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('继续')));
  await page.locator('#directRunMessageInput').fill('按我的新要求继续');
  // A new requirement on a finished node is durable queued work now: the page
  // hands it to /api/chat/queue and the server dispatches it, so there is no
  // page-visible /api/codex/run request to await. Observe the queue handover and
  // then wait for the model request that actually carries the new requirement.
  const queued = page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat/queue' && r.request().method() === 'POST');
  await page.locator('#directRunSendBtn').click();
  const queuedResponse = await queued;
  assert.equal(queuedResponse.status(), 202);
  assert.equal(queuedResponse.request().postDataJSON().content, '按我的新要求继续');
  const carried = () => attachmentModelRequests.some(entry => (entry.messages || []).some(message =>
    message.role === 'user' && typeof message.content === 'string' && message.content.includes('按我的新要求继续')));
  for (let i = 0; i < 300 && !carried(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(carried(), 'queued requirement reaches the node dialogue on the next model request');
  // Deleting a conversation is refused while its node still runs. The queued
  // requirement is real execution, so wait for the node to settle rather than
  // asserting an immediate delete against a busy node.
  let deleted = 0;
  for (let i = 0; i < 300; i++) {
    deleted = (await fetch(base + '/api/codex/conversation?treeId=method&nodeId=N2', { method: 'DELETE' })).status;
    if (deleted === 200) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(deleted, 200);
});
test('node dialogue stops live output independently, edits and resends with attachments, and exports full desktop records', async t => {
  const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const latest = async id => (await (await fetch(base + '/api/codex/run/' + id)).json()).run;
  const finished = async id => {
    for (let i = 0; i < 100; i++) { const run = await latest(id); if (['completed', 'failed', 'stopped'].includes(run.status)) return run; await new Promise(r => setTimeout(r, 50)); }
    throw new Error('fixture turn did not finish');
  };
  const exported = [];
  t.after(async () => {
    for (const file of exported) await rm(file);
    for (const nodeId of ['N2', 'ROOT']) await fetch(base + '/api/codex/conversation?treeId=method&nodeId=' + nodeId, { method: 'DELETE' });
  });
  const local = path.join(root, '编辑原附件.txt'); await writeFile(local, 'EDIT_ORIGINAL_ATTACHMENT_FULL_TEXT');
  const imported = await post('/api/chat/attachments/import?treeId=method&nodeId=N2', { path: local });
  const { attachment } = await imported.json();
  const started = await post('/api/codex/run', { treeId: 'method', nodeId: 'N2', progress: true, prompt: '[DIALOGUE_CANCEL_FIXTURE] 原问题', attachments: [attachment.id] });
  assert.equal(started.status, 202); const first = await started.json();
  const other = await post('/api/codex/run', { treeId: 'method', nodeId: 'ROOT', progress: true, prompt: '另节点正常执行' });
  const otherRun = await other.json();
  const page = await pageFor(t); page.setDefaultTimeout(30000);
  await page.locator('#directRunReopenBtn').click();
  await page.locator('#directRunConversationSelect').selectOption(first.id);
  await page.waitForFunction(() => document.querySelector('[data-direct-run-disclosure="live-process"]')?.textContent.includes('停止前的部分中文输出'));
  assert.equal(await page.locator('[data-direct-run-edit="0"]').isDisabled(), true);
  assert.equal(await page.locator('#directRunSendBtn').isDisabled(), false);
  assert.equal(await page.locator('#directRunSendBtn').innerText(), '加入队列');
  assert.equal((await post('/api/codex/run/' + first.id + '/stop', { treeId: 'reference', nodeId: 'N2' })).status, 404);
  // Export during execution includes the live partial text, never the tool log.
  const liveExport = await (await post('/api/codex/conversation/export', { treeId: 'method', nodeId: 'N2' })).json(); exported.push(liveExport.path);
  assert.match(await readFile(liveExport.path, 'utf8'), /停止前的部分中文输出/);
  assert.equal(path.dirname(liveExport.path), path.join(os.homedir(), 'Desktop'));
  await page.locator('#directRunStopBtn').click();
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('本轮已停止'));
  assert.equal((await finished(first.id)).status, 'stopped');
  assert.equal((await finished(otherRun.id)).status, 'completed', 'other nodes remain unaffected');
  assert.ok(cancelledFixtureStreams > 0, 'gateway streaming connection was actually closed');
  assert.equal(await page.locator('#directRunSendBtn').isDisabled(), false);
  assert.equal(await page.locator('#directRunStopBtn').isVisible(), false);
  assert.equal((await post('/api/codex/run/' + first.id + '/stop', { treeId: 'method', nodeId: 'N2' })).status, 200, 'repeat stop is idempotent');
  const durable = JSON.parse(await readFile(path.join(root, '.task-tree-direct-state.json'), 'utf8'));
  const stoppedMessage=durable.conversations.find(c=>c.nodeId==='N2').messages.at(-1);
  const stoppedRun=durable.runs.find(run=>run.id===first.id);
  assert.equal(stoppedMessage.role,'assistant');
  assert.ok(stoppedMessage.content.startsWith('停止前的部分中文输出\n\n【未合入成果回执】'));
  assert.ok(stoppedMessage.content.includes(first.id));
  assert.ok(stoppedMessage.content.includes(JSON.stringify(stoppedRun.workspacePath||stoppedRun.checkpoint.workerPath)));
  assert.match(stoppedMessage.content,/状态：已停止/);
  assert.match(stoppedMessage.content,/先核对并复用原候选/);
  await page.reload(); if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').click(); await page.locator('#directRunConversationSelect').selectOption(first.id);
  await page.locator('#directRunMessageInput').fill('LATER_TURN_TO_BE_REPLACED'); await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  await page.locator('#directRunMessageInput').fill('保留草稿');
  await page.locator('[data-direct-run-edit="0"]').click();
  assert.match(await page.locator('#directRunMessageInput').inputValue(), /原问题/);
  await page.locator('#directRunCancelEditBtn').click(); assert.equal(await page.locator('#directRunMessageInput').inputValue(), '保留草稿');
  await page.locator('[data-direct-run-edit="0"]').click();
  const changed = '编辑后的新问题全文' + '完整中文'.repeat(2000);
  await page.locator('#directRunMessageInput').fill(changed);
  // Editing and resending an existing message is still direct execution: it
  // replaces history rather than adding queued work, so the page POSTs /api/codex/run.
  const resentResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
  await page.locator('#directRunSendBtn').click(); const resent = await (await resentResponse).json();
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  const request = attachmentModelRequests.at(-1), payloadText = JSON.stringify(request.messages);
  assert.ok(payloadText.includes(changed)); assert.match(payloadText, /编辑原附件.txt/);
  assert.doesNotMatch(payloadText, /EDIT_ORIGINAL_ATTACHMENT_FULL_TEXT/);
  assert.doesNotMatch(payloadText, /LATER_TURN_TO_BE_REPLACED|停止前的部分中文输出/);
  const backups = await (await import('node:fs/promises')).readdir(path.join(root, '.task-tree-dialogue-backups'));
  const backup = JSON.parse(await readFile(path.join(root, '.task-tree-dialogue-backups', backups.find(n => n.endsWith('-edited.json'))), 'utf8'));
  assert.equal(backup.schema, 'task-tree-dialogue-recovery/v1');
  assert.ok(backup.runs.some(run=>run.id===resent.id || run.id===first.id), 'recovery keeps exact run/workspace references');
  assert.doesNotMatch(JSON.stringify(backup), /LATER_TURN_TO_BE_REPLACED/, 'recovery index does not duplicate chat bodies');
  assert.equal((await post('/api/codex/run', { treeId: 'method', nodeId: 'N2', progress: true, prompt: '旧页面编辑', sourceRunId: first.id, editMessageIndex: 0 })).status, 409);
  for (const index of [1, -1, 999, '0']) assert.equal((await post('/api/codex/run', { treeId: 'method', nodeId: 'N2', progress: true, prompt: '错误索引', sourceRunId: resent.id, editMessageIndex: index })).status, 400);
  assert.equal((await post('/api/codex/run', { treeId: 'method', nodeId: 'N2', progress: true, prompt: ' ', sourceRunId: resent.id, editMessageIndex: 0 })).status, 400);
  const exportResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/conversation/export');
  await page.locator('#directRunExportBtn').click(); const file = (await (await exportResponse).json()).path; exported.push(file);
  const markdown = await readFile(file, 'utf8'); assert.ok(markdown.includes(changed)); assert.match(markdown, /编辑原附件.txt/);
  assert.doesNotMatch(markdown, /tool\/completed|工具执行记录|LATER_TURN_TO_BE_REPLACED/);
  await page.waitForFunction(() => document.querySelector('#directRunActionStatus').textContent.includes('已导出到桌面'));
  assert.equal((await post('/api/codex/conversation/export', {})).status, 400);
  assert.equal((await post('/api/codex/conversation/export', { treeId: 'method', nodeId: 'ABSENT' })).status, 404);
  await page.screenshot({ path: path.join(source, 'artifacts/dialogue-actions-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await page.locator('#directRunExportBtn').boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 390);
  await page.screenshot({ path: path.join(source, 'artifacts/dialogue-actions-mobile.png') });
});
test('compact chain dock always offers copy, hides the long command and remembers collapse on desktop and mobile', async t => {
  const page = await pageFor(t);
  t.after(async () => { await writeFile(path.join(root, 'task-tree.md'), main); await writeFile(path.join(root, 'subtrees/N1.md'), sub); });
  const beforeCount = attachmentModelRequests.length;
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedChainText = text; } } }));
  assert.equal(await page.locator('#chainLoopCmdCopyBtn').isVisible(), true, 'copy must be available without expanding the chain');
  assert.ok((await page.locator('.chainDock').boundingBox()).height <= 44);
  assert.equal(await page.locator('#chainSlot').isVisible(), false);
  await page.locator('#chainLoopCmdCopyBtn').click();
  const copied = await page.evaluate(() => window.copiedChainText);
  assert.match(copied, /^\/loop 3m/); assert.match(copied, /GraphState.NextPlan/); assert.match(copied, /chain-advance/);
  assert.ok(copied.includes(new URL(base).port));
  await page.locator('#toggleChainDockBtn').focus(); await page.keyboard.press('Space');
  assert.equal(await page.locator('#toggleChainDockBtn').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#chainSlot').isVisible(), true);
  assert.equal(await page.locator('#chainLoopCmdText').count(), 0, 'no large command block remains in the workspace');
  assert.ok((await page.locator('.chainDock').boundingBox()).height <= 104);
  await page.locator('[data-node-id="N2"] [data-action="add-to-chain"]').dispatchEvent('click');
  await page.waitForSelector('.chainCard[data-chain-id="N2"]');
  assert.match(await page.locator('#chainDockSummary').innerText(), /1 个节点/);
  await page.waitForFunction(() => document.querySelector('#saveState').textContent === '已保存');
  await page.reload(); await page.waitForSelector('.graphNode');
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  assert.equal(await page.locator('#chainSlot').isVisible(), true, 'expanded choice survives reload');
  await page.screenshot({ path: path.join(source, 'artifacts/compact-chain-desktop.png') });
  await page.locator('#toggleChainDockBtn').click();
  await page.reload(); await page.waitForSelector('.graphNode');
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  assert.equal(await page.locator('#chainSlot').isVisible(), false, 'collapsed choice survives reload');
  assert.equal(await page.locator('#chainLoopCmdCopyBtn').isVisible(), true);
  await enter(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedChainText = text; } } }));
  await page.locator('#chainLoopCmdCopyBtn').click();
  assert.ok((await page.evaluate(() => window.copiedChainText)).includes('subtree=subtrees%2FN1.md'));
  await page.locator('[data-node-id="N1_A"] [data-action="add-to-chain"]').dispatchEvent('click');
  await page.waitForSelector('.chainCard[data-chain-id="N1_A"]', { state: 'attached' });
  await page.waitForFunction(() => document.querySelector('#saveState').textContent === '已保存');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok((await page.locator('.chainDock').boundingBox()).height <= 44);
  const copyBounds = await page.locator('#chainLoopCmdCopyBtn').boundingBox();
  assert.ok(copyBounds.x >= 0 && copyBounds.x + copyBounds.width <= 390);
  const hit = await page.locator('#toggleChainDockBtn').evaluate(el => {
    const rect = el.getBoundingClientRect();
    const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return { clickable: el.contains(target), target: target?.id,
      bounds: Object.fromEntries(['.layout', '.graphPane', '.graphViewport', '.chainDock'].map(selector => {
        const node = document.querySelector(selector), box = node.getBoundingClientRect();
        return [selector, { top: box.top, bottom: box.bottom, height: box.height }];
      })) };
  });
  assert.equal(hit.clickable, true, JSON.stringify(hit));
  await page.locator('#toggleChainDockBtn').click();
  assert.ok((await page.locator('.chainDock').boundingBox()).height <= 124);
  await page.screenshot({ path: path.join(source, 'artifacts/compact-chain-mobile.png') });
  await page.setViewportSize({ width: 820, height: 844 });
  await page.locator('#toggleChainDockBtn').click();
  assert.equal(await page.locator('#chainSlot').isVisible(), false);
  await page.locator('#chainLoopCmdCopyBtn').click();
  assert.equal(attachmentModelRequests.length, beforeCount, 'copy and collapse never execute a model');
});
test('node next-step editors directly accept pasted images, dropped documents and local clipboard paths', async t => {
  const page = await pageFor(t); await enter(page); page.setDefaultTimeout(15000);
  const query = '?treeId=method&nodeId=N1_A';
  t.after(async () => {
    await fetch(base + '/api/codex/conversation' + query, { method: 'DELETE' });
    const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
    for (const ref of materials) await fetch(base + '/api/node/materials' + query, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ref.id }) });
  });
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('[data-focus-lens-node="N1_A"]').first().click();
  const input = page.locator('[data-focus-lens-next-idea="N1_A"]');
  const original = await input.inputValue(), beforeCount = attachmentModelRequests.length;
  const prevented = await input.evaluate(el => {
    const data = new DataTransfer();
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    data.items.add(new File([bytes], '直接粘贴.png', { type: 'image/png' }));
    data.setData('text/plain', '/clipboard/image.png');
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    el.dispatchEvent(event); return event.defaultPrevented;
  });
  assert.equal(prevented, true, 'the next-step editor must consume image paste instead of inserting its path');
  await page.waitForSelector('.focusLensNextWork .nodeEditorMaterial img');
  await input.evaluate(el => {
    for (const name of ['拖入的文档.txt', '连续拖入.txt']) {
      const data = new DataTransfer(); data.items.add(new File(['DIRECT_EDITOR_DOCUMENT_' + name], name, { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    }
  });
  await page.waitForFunction(() => document.querySelectorAll('.focusLensNextWork .nodeEditorMaterial').length === 3);
  const require = createRequire(import.meta.url);
  const { createCanvas } = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas');
  const jpeg = createCanvas(20, 20).toBuffer('image/jpeg');
  const imagePath = path.join(root, "Tiger'e 有空格.jpg"), documentPath = path.join(root, '粘贴的原文.md');
  await writeFile(imagePath, jpeg); await writeFile(documentPath, 'LOCAL_DOCUMENT_FULL_TEXT_END');
  for (const value of [imagePath, 'file://' + encodeURI(documentPath)]) {
    assert.equal(await input.evaluate((el, value) => {
      const data = new DataTransfer(); data.setData('text/plain', value);
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      el.dispatchEvent(event); return event.defaultPrevented;
    }, value), true);
  }
  await page.waitForFunction(() => document.querySelectorAll('.focusLensNextWork .nodeEditorMaterial').length === 5);
  assert.equal(await input.inputValue(), original);
  assert.equal(await page.locator('#nodeMaterialsDialog').evaluate(el => el.open), false, 'no attachment button or popup is needed');
  assert.equal(attachmentModelRequests.length, beforeCount, 'adding materials does not execute the model');
  const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
  assert.equal(materials.length, 5); assert.ok(materials.every(m => m.enabled));
  const image = materials.find(m => m.name === path.basename(imagePath));
  assert.deepEqual(Buffer.from(await (await fetch(base + image.url)).arrayBuffer()), jpeg);
  await rm(imagePath); await rm(documentPath);
  assert.deepEqual(Buffer.from(await (await fetch(base + image.url)).arrayBuffer()), jpeg, 'import takes a durable snapshot');
  // Ordinary prose, copied document text and remote URLs remain normal text input.
  for (const value of ['文档正文直接放在说明中', 'https://example.com/image.png', '请看 /tmp/photo.png 然后分析']) {
    assert.equal(await input.evaluate((el, value) => {
      const data = new DataTransfer(); data.setData('text/plain', value);
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      el.dispatchEvent(event); return event.defaultPrevented;
    }, value), false);
  }
  await page.screenshot({ path: path.join(source, 'artifacts/node-editor-materials.png') });
  await page.reload(); await page.waitForSelector('[data-node-id="N1_A"]');
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('[data-focus-lens-node="N1_A"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.focusLensNextWork .nodeEditorMaterial').length === 5);
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
  await page.locator('[data-focus-lens-action="run-agent"]').click(); await response;
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  const request = attachmentModelRequests.at(-1);
  assert.ok(request, 'materials must reach the model as source references');
  assert.match(JSON.stringify(request), /原件：|完整文字：/);
  assert.doesNotMatch(JSON.stringify(request), /data:image|DIRECT_EDITOR_DOCUMENT_|LOCAL_DOCUMENT_FULL_TEXT_END/);
});

test('node execution waits for every in-flight material save and submits once with the saved contents', async t => {
  const page = await pageFor(t); await enter(page); page.setDefaultTimeout(15000);
  const query = '?treeId=method&nodeId=N1_A';
  t.after(async () => {
    // This test leaves queued work behind. Deleting while the node still runs is
    // refused, and the leftovers then disturb the next test's saves.
    for (let i = 0; i < 300; i++) {
      const response = await fetch(base + '/api/codex/conversation' + query, { method: 'DELETE' });
      if (response.status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
    for (const ref of materials) await fetch(base + '/api/node/materials' + query, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ref.id }) });
  });
  const releases = [];
  await page.route('**/api/chat/attachments?*', async route => {
    await new Promise(resolve => releases.push(resolve)); await route.continue();
  });
  let sends = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/codex/run' && r.method() === 'POST') sends++; });
  await page.locator('[data-node-id="N1_A"]').evaluate(el => {
    for (const name of ['等待资料一.txt', '等待资料二.txt']) {
      const data = new DataTransfer(); data.items.add(new File(['WAIT_MATERIAL_CONTENT_' + name], name, { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    }
    const button = el.querySelector('[data-action="run-direct"]'); button.click(); button.click();
  });
  await page.waitForFunction(() => document.querySelector('#saveState').textContent.includes('保存'));
  assert.equal(sends, 0, 'must not submit while uploads are pending');
  while (releases.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  releases[0]();
  await page.waitForResponse(r => new URL(r.url()).pathname === '/api/node/materials' && r.request().method() === 'POST');
  assert.equal(sends, 0, 'first saved file is not enough');
  const accepted = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
  releases[1]();
  assert.equal((await accepted).status(), 202, 'saving must automatically resume the original click');
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  assert.equal(sends, 1, 'duplicate clicks during saving create only one execution');
  const input = JSON.stringify(attachmentModelRequests.at(-1).messages);
  assert.match(input, /等待资料一.txt/); assert.match(input, /等待资料二.txt/);
  assert.doesNotMatch(input, /WAIT_MATERIAL_CONTENT_/);
});

test('failed material save reports failure instead of silently executing without the material', async t => {
  const page = await pageFor(t); await enter(page);
  let release;
  await page.route('**/api/chat/attachments?*', async route => {
    await new Promise(resolve => release = resolve);
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'fixture material save failed' }) });
  });
  let sends = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/codex/run' && r.method() === 'POST') sends++; });
  await page.evaluate(() => {
    window.materialSaveNotices = [];
    new MutationObserver(() => window.materialSaveNotices.push(document.querySelector('#saveState').textContent))
      .observe(document.querySelector('#saveState'), { childList: true, characterData: true, subtree: true });
  });
  await page.locator('[data-node-id="N1_A"]').evaluate(el => {
    const data = new DataTransfer(); data.items.add(new File(['not saved'], '保存失败.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    el.querySelector('[data-action="run-direct"]').click();
  });
  while (!release) await new Promise(resolve => setTimeout(resolve, 10));
  release();
  await page.waitForFunction(() => window.materialSaveNotices.some(text => text.includes('fixture material save failed')));
  assert.equal(sends, 0);
});

test('local attachment import validates explicit paths and node scope without running a model', async t => {
  const file = path.join(root, '导入协议.txt'); await writeFile(file, 'IMPORT_CONTRACT_END');
  const send = (nodeId, body, type = 'application/json') => fetch(base + '/api/chat/attachments/import?treeId=method&nodeId=' + nodeId,
    { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });
  assert.equal((await send('N1_A', { path: 'relative.txt' })).status, 400);
  assert.equal((await send('N1_A', { path: path.join(root, '不存在.txt') })).status, 404);
  assert.equal((await send('N1_A', { path: root })).status, 400);
  assert.equal((await send('ABSENT', { path: file })).status, 404);
  assert.equal((await send('N1_A', { path: file }, 'text/plain')).status, 415);
  const result = await send('N1_A', { path: file }); assert.equal(result.status, 201, await result.clone().text());
  const { attachment } = await result.json();
  assert.equal(await (await fetch(base + attachment.url)).text(), 'IMPORT_CONTRACT_END');
  const foreign = new URL(base + attachment.url); foreign.searchParams.set('nodeId', 'N2');
  assert.equal((await fetch(foreign)).status, 403);
});
test('node-card drops keep their original node while navigating, and failed path imports can be retried', async t => {
  const page = await pageFor(t), query = '?treeId=method&nodeId=N2';
  t.after(async () => {
    const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
    for (const ref of materials) await fetch(base + '/api/node/materials' + query, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ref.id }) });
  });
  const input = page.locator('[data-node-id="N2"] .nextIdeaInput');
  assert.equal(await input.evaluate(el => {
    const data = new DataTransfer(); data.setData('text/plain', '/tmp/no-such-node-material-image-123456.png');
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    el.dispatchEvent(event); return event.defaultPrevented;
  }), true);
  await page.waitForFunction(() => document.querySelector('[data-node-id="N2"] .nodeEditorMaterialStatus').textContent.includes('不存在'));
  await page.route('**/api/chat/attachments?*', async route => {
    await new Promise(resolve => setTimeout(resolve, 250)); await route.continue();
  });
  const count = attachmentModelRequests.length;
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/api/node/materials' && r.request().method() === 'GET' && r.url().includes('nodeId=N2'));
  await page.locator('[data-node-id="N2"]').evaluate(el => {
    const data = new DataTransfer(); data.items.add(new File(['ORIGINAL_NODE_N2_DOCUMENT'], '切换时拖入.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await enter(page);
  await saved;
  const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
  assert.equal(materials.length, 1); assert.equal(materials[0].name, '切换时拖入.txt');
  assert.equal((await (await fetch(base + '/api/node/materials?treeId=method&nodeId=N1_A')).json()).materials.length, 0);
  assert.equal(attachmentModelRequests.length, count);
});
test('node materials survive reload, select execution payloads and join a draft conversation without calling the model', async t => {
  const page = await pageFor(t); await enter(page);
  const query = '?treeId=method&nodeId=N1_A';
  t.after(async () => {
    await fetch(base + '/api/codex/conversation' + query, { method: 'DELETE' });
    const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
    for (const ref of materials) await fetch(base + '/api/node/materials' + query, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ref.id }) });
  });
  const beforeCount = attachmentModelRequests.length;
  await page.locator('[data-node-id="N1_A"] [data-action="materials"]').dispatchEvent('click');
  await page.locator('#nodeMaterialsFileInput').setInputFiles({ name: '节点资料.md', mimeType: 'text/markdown', buffer: Buffer.from('NODE_LIBRARY_DOCUMENT_123\n完整正文，不只是文件名') });
  await page.waitForFunction(() => document.querySelector('#nodeMaterialsStatus').textContent.includes('资料已保存'));
  assert.equal(attachmentModelRequests.length, beforeCount, 'saving must not call the model');
  assert.equal(await page.locator('[data-material-select]').isChecked(), true);
  await page.reload(); await page.waitForSelector('[data-node-id="N1_A"]');
  await page.locator('[data-node-id="N1_A"] [data-action="materials"]').dispatchEvent('click');
  await page.waitForSelector('.nodeMaterial');
  assert.match(await page.locator('.nodeMaterial').innerText(), /节点资料.md/);
  await page.locator('[data-material-select]').uncheck();
  await page.waitForFunction(() => document.querySelector('#nodeMaterialsStatus').textContent.includes('选择已保存'));
  await page.locator('[data-material-chat]').click();
  assert.equal(attachmentModelRequests.length, beforeCount);
  assert.match(await page.locator('#directRunDialogStatus').innerText(), /尚未调用模型/);
  await page.locator('#directRunMessageInput').fill('单次分析资料');
  await page.locator('#directRunUseMaterials').uncheck();
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  assert.ok(JSON.stringify(attachmentModelRequests.at(-1)).includes('节点资料.md'), 'explicit draft source reference reaches provider');
  assert.doesNotMatch(JSON.stringify(attachmentModelRequests.at(-1)), /NODE_LIBRARY_DOCUMENT_123/);
  await page.locator('#directRunMessageInput').fill('本轮不使用节点资料');
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(() => !document.querySelector('#directRunSendBtn').disabled);
  assert.doesNotMatch(JSON.stringify(attachmentModelRequests.at(-1)), /NODE_LIBRARY_DOCUMENT_123/);
  await page.locator('#directRunMaterialsBtn').click();
  await page.locator('[data-material-select]').check();
  await page.waitForFunction(() => document.querySelector('#nodeMaterialsStatus').textContent.includes('选择已保存'));
  await page.locator('#nodeMaterialsClose').click();
  await page.locator('#directRunDialogClose').click();
  // Node execution is a real direct turn (no queue), so observe the actual POST
  // and then the model request that carries the enabled library reference.
  const directResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
  await page.locator('[data-node-id="N1_A"] [data-action="run-direct"]').dispatchEvent('click');
  await directResponse;
  await page.waitForFunction(() => document.querySelector('#directRunDialogStatus').textContent.includes('执行完成'));
  const carriedMaterials = () => JSON.stringify(attachmentModelRequests.at(-1) || {}).includes('节点资料.md');
  for (let i = 0; i < 200 && !carriedMaterials(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(carriedMaterials(), 'direct execution automatically includes enabled library reference');
  // Queued work keeps the node busy, and deleting a conversation is refused
  // while it runs. Delete once the conversation has actually settled.
  for (let i = 0; i < 200; i++) {
    if (await page.locator('#directRunDeleteBtn').isEnabled()) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await page.locator('#directRunDeleteBtn').click();
  await page.waitForFunction(() => document.querySelector('#directRunTranscript').textContent.includes('从节点右上角'));
  assert.equal((await (await fetch(base + '/api/node/materials' + query)).json()).materials.length, 1, 'deleting chat does not delete library');
  await page.locator('#directRunDialogClose').click();
  await page.locator('[data-node-id="N1_A"] [data-action="materials"]').dispatchEvent('click');
  await page.waitForSelector('.nodeMaterial');
  // Paste and drop both use node storage, not a running conversation.
  await page.evaluate(() => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    const data = new DataTransfer(); data.items.add(new File([bytes], '节点图片.png', { type: 'image/png' }));
    document.querySelector('#nodeMaterialsDialog').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForSelector('.nodeMaterial img');
  await page.waitForFunction(() => !document.querySelector('#nodeMaterialsAdd').disabled);
  await page.evaluate(() => {
    const data = new DataTransfer(); data.items.add(new File(['DROP_NODE_MATERIAL'], '拖入资料.txt', { type: 'text/plain' }));
    document.querySelector('#nodeMaterialsDialog').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => document.querySelectorAll('.nodeMaterial').length === 3 && !document.querySelector('#nodeMaterialsAdd').disabled);
  await page.screenshot({ path: path.join(source, 'artifacts/node-materials.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok((await page.locator('#nodeMaterialsDialog').boundingBox()).width <= 390);
  assert.equal(await page.locator('[data-material-select]').first().isVisible(), true);
  await page.screenshot({ path: path.join(source, 'artifacts/node-materials-mobile.png') });
  await page.locator('#nodeMaterialsClose').click();
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('[data-focus-lens-node="N1_A"]').first().click();
  await page.locator('[data-focus-lens-action="materials"]').click();
  await page.waitForSelector('.nodeMaterial');
  assert.match(await page.locator('#nodeMaterialsTitle').innerText(), /睡眠/);
  const { materials } = await (await fetch(base + '/api/node/materials' + query)).json();
  const crossNode = await fetch(base + '/api/node/materials?treeId=method&nodeId=N2', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: materials[0].id }) });
  assert.equal(crossNode.status, 403);
  const crossTree = await fetch(base + '/api/node/materials?treeId=reference&nodeId=N1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: materials[0].id }) });
  assert.equal(crossTree.status, 403);
  assert.equal((await (await fetch(base + '/api/node/materials?treeId=method&nodeId=N2')).json()).materials.length, 0);
});
test('explicit local JPEG paths become first-request source references and persist without conversion', async t => {
  const treeBefore = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  t.after(() => fetch(base + '/api/codex/conversation?treeId=method&nodeId=N2', { method: 'DELETE' }));
  const require = createRequire(import.meta.url);
  const { createCanvas } = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas');
  const bytes = createCanvas(20, 20).toBuffer('image/jpeg');
  const file = path.join(root, "Tiger'e photo.jpg");
  await writeFile(file, bytes);
  const previousCount = attachmentModelRequests.length;
  const response = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ treeId: 'method', nodeId: 'N2', progress: true, prompt: `${file}里面是什么？只回答，不改树。` }) });
  assert.equal(response.status, 202, await response.clone().text());
  const accepted = await response.json();
  let completed;
  for (let i = 0; i < 200; i++) {
    completed = (await (await fetch(base + `/api/codex/run/${accepted.id}`)).json()).run;
    if (['completed', 'failed'].includes(completed.status)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(completed.status, 'completed', completed.error);
  const request = attachmentModelRequests[previousCount];
  assert.doesNotMatch(JSON.stringify(request), /data:image|image_url/);
  assert.match(JSON.stringify(request), /view_image|原件：/);
  const durable = JSON.parse(await readFile(path.join(root, '.task-tree-direct-state.json'), 'utf8'));
  assert.ok(durable.conversations.find(c => c.nodeId === 'N2').messages.find(m => m.role === 'user').attachments?.length, 'durable dialogue must retain the original image reference');
  assert.ok(!completed.events.some(e => e.toolName === 'exec_command'), 'no sips or format conversion');
  assert.equal(await readFile(path.join(root, 'task-tree.md'), 'utf8'), treeBefore);
});
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'subtree-workspace-ui-'));
  runtimeHome = await mkdtemp(path.join(os.tmpdir(), 'subtree-workspace-codex-'));
  await mkdir(path.join(root, 'subtrees')); await writeFile(path.join(root, 'task-tree.md'), main);
  await writeFile(path.join(root, 'subtrees/N1.md'), sub);
  await mkdir(path.join(root, 'trees'));
  await writeFile(path.join(root, 'trees/reference.md'), main);
  await writeFile(path.join(root, 'task-trees.json'), JSON.stringify({ schema: 'task-tree-registry/v1', activeMethod: 'method', trees: [
    { id: 'method', title: '方法树', role: 'method', path: 'task-tree.md' },
    { id: 'reference', title: '另一棵树', role: 'reference', path: 'trees/reference.md' }
  ] }));
  gateway = http.createServer(async (req, res) => {
    const input=await readRequestText(req);
    const body = JSON.parse(input);
    if (body.tool_choice === 'required' && body.tools?.some(t => t.function.name === 'task_tree_continue_single')) {
      attachmentModelRequests.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'mode-fixture',type:'function',function:{name:'task_tree_continue_single',arguments:JSON.stringify({category:'tiny_mechanical',scope:'接收单条资料并返回固定确认',evidence:['UI夹具只验证资料接收与一句确认'],reason:'只读资料与界面回归，无独立交付分支',nextCheckpoint:'接收资料并返回回答'})}}]}}]}));return;
    }
    if (body.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('【功能验收】'))) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'review-fixture',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify({verdict:'pass',reason:'夹具对话已交付',evidence:['夹具只读问答已核对'],dependencyScope:{complete:false,files:[]}})}}]}}]}));
      return;
    }
    attachmentModelRequests.push(body);
    const currentUser = JSON.parse(input).messages.findLast(m => m.role === 'user');
    if (currentUser?.content?.includes?.('[DIALOGUE_FAILURE_FIXTURE]')) {
      res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"fixture model failure"}}'); return;
    }
    if (input.includes('[DIALOGUE_CANCEL_FIXTURE]')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"停止前的部分中文输出"}}]}\n\n');
      const timer = setTimeout(() => res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'), 10000);
      res.on('close', () => { clearTimeout(timer); if (!res.writableEnded) cancelledFixtureStreams++; });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '附件内容已收到，可以继续对话。' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  child = spawn(process.execPath, [path.join(source, 'server.js')], { cwd: source,
    env: { ...process.env, CODEX_HOME: runtimeHome, PORT: '0', TASK_TREE_PROJECT_ROOT: root, TASK_TREE_NO_OPEN: '1',
      TASK_TREE_GLOBAL_ENV_FILE: path.join(root, '.env'), TASK_TREE_API_CONNECTIONS_FILE: path.join(root, 'api-connections.json'),
      MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '', MODEL_AGENT_MAIN_FALLBACK_MODELS: '',
      MODEL_AGENT_MAIN_BASE_URL: `http://127.0.0.1:${gateway.address().port}`, MODEL_AGENT_MAIN_API_KEY: 'fixture', MODEL_AGENT_MAIN_MODEL: 'fixture' }, stdio: ['ignore', 'pipe', 'pipe'] });
  base = await new Promise((resolve, reject) => {
    let log = '', errors = '';
    const timer = setTimeout(() => reject(new Error('Startup timeout: ' + errors)), 10000);
    child.stderr.on('data', c => errors += c);
    child.stdout.on('data', c => { log += c; const m = log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.once('error', reject);
  });
  const executablePath = findChromium();
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
});
after(async () => {
  await browser?.close();
  if (child && child.exitCode === null) { const stopped = new Promise(resolve => child.once('exit', resolve)); child.kill(); await stopped; }
  await new Promise(resolve => { if (!gateway) return resolve(); gateway.close(resolve); gateway.closeAllConnections?.(); });
  if (runtimeHome) await rm(runtimeHome, { recursive: true, force: true });
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 2 });
});

test('real upload UI sends source references, supports attachment-only messages and restores file links', async t => {
  const response = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ treeId: 'method', nodeId: 'N2', progress: true, prompt: '建立测试对话，不调用工具。' }) });
  assert.equal(response.status, 202);
  const page = await pageFor(t);
  page.setDefaultTimeout(15000);
  await page.locator('#directRunReopenBtn').click();
  await page.waitForFunction(() => !document.querySelector('#directRunSendBtn')?.disabled);
  await page.locator('#directRunFileInput').setInputFiles({ name: '测试说明.md', mimeType: 'text/markdown', buffer: Buffer.from('ATTACHMENT_UI_SENTINEL_987\n文档正文，不是文件名') });
  await page.waitForFunction(() => document.querySelector('#directRunAttachments')?.textContent.includes('已就绪'));
  await page.locator('#directRunMessageInput').fill('');
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(() => document.querySelector('#directRunTranscript')?.querySelector('.directRunSavedAttachment'));
  await page.waitForFunction(() => !document.querySelector('#directRunSendBtn')?.disabled);
  // The follow-up with the attachment is durable queued work: the page has
  // saved it, but the server dispatches it on its own schedule. Wait for the
  // model request that carries the saved reference instead of asserting against
  // whichever request happened to be the newest.
  const carries = name => () => attachmentModelRequests.some(r => JSON.stringify(r.messages).includes(name));
  for (let i = 0; i < 300 && !carries('测试说明.md')(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(carries('测试说明.md')(), 'the saved attachment reference reaches the model');
  assert.ok(attachmentModelRequests.every(r => !JSON.stringify(r.messages).includes('ATTACHMENT_UI_SENTINEL_987')));
  assert.equal(await page.locator('.directRunSavedAttachment').innerText(), '▤ 测试说明.md');
  const url = await page.locator('.directRunSavedAttachment').getAttribute('href');
  assert.match(await (await fetch(base + url)).text(), /ATTACHMENT_UI_SENTINEL_987/);
  const foreign = new URL(base + url); foreign.searchParams.set('nodeId', 'ROOT');
  assert.equal((await fetch(foreign)).status, 403);
  await page.reload();
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').click();
  await page.waitForSelector('.directRunSavedAttachment');
  assert.equal(await page.locator('.directRunSavedAttachment').getAttribute('href'), url);
  await page.locator('#directRunFileInput').setInputFiles({ name: '不能上传.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
  await page.waitForFunction(() => document.querySelector('#directRunAttachments')?.textContent.includes('不支持'));
  assert.equal(await page.locator('#directRunSendBtn').isDisabled(), true);
  await page.locator('[data-remove-attachment]').click();
  assert.equal(await page.locator('#directRunSendBtn').isDisabled(), false);
  const invalid = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ treeId: 'method', nodeId: 'ROOT', progress: true, prompt: '附件测试', attachments: ['bad-id'] }) });
  assert.equal(invalid.status, 400);
  await page.evaluate(() => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    for (const type of ['paste', 'drop']) {
      const data = new DataTransfer(); data.items.add(new File([bytes], type + '.png', { type: 'image/png' }));
      const event = type === 'paste' ? new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true });
      document.querySelector('#directRunComposer').dispatchEvent(event);
    }
  });
  await page.waitForFunction(() => document.querySelectorAll('.directRunAttachmentDraft img').length === 2 && !document.querySelector('#directRunSendBtn').disabled);
  // A new message (with or without attachments) is handed to the durable queue,
  // so the failure to simulate is the queue's own handover.
  await page.route('**/api/chat/queue', route => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'fixture submission failed' }) }));
  // Other background status updates can replace the error before polling sees it.
  await page.evaluate(() => {
    window.uploadStatusHistory = [];
    new MutationObserver(() => window.uploadStatusHistory.push(document.querySelector('#saveState').textContent))
      .observe(document.querySelector('#saveState'), { childList: true, characterData: true, subtree: true });
  });
  const failedSubmission = page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat/queue' && r.status() === 502);
  await page.locator('#directRunSendBtn').click();
  await failedSubmission;
  // The composer reports a failed handover in its own notice; #saveState is
  // generic page status and is not the place this error surfaces.
  await page.waitForFunction(() => document.querySelector('#directRunActionStatus')?.textContent.includes('fixture submission failed')
    && !document.querySelector('#directRunSendBtn').disabled);
  assert.equal(await page.locator('.directRunAttachmentDraft').count(), 2, 'failed submission must preserve attachments');
  await page.unroute('**/api/chat/queue');
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(() => document.querySelectorAll('.directRunSavedAttachment img').length === 2 && !document.querySelector('#directRunSendBtn').disabled);
  assert.ok(attachmentModelRequests.some(r => /原件：/.test(JSON.stringify(r))));
  assert.ok(attachmentModelRequests.every(r => !/data:image/.test(JSON.stringify(r))));
  await page.screenshot({ path: path.join(source, 'artifacts/chat-attachments.png') });
  await page.locator('#directRunFileInput').setInputFiles({ name: '未发送.txt', mimeType: 'text/plain', buffer: Buffer.from('unsent draft') });
  await page.waitForFunction(() => document.querySelector('#directRunAttachments')?.textContent.includes('已就绪'));
  await page.locator('#directRunDeleteBtn').click();
  await page.waitForFunction(() => document.querySelectorAll('.directRunAttachmentDraft').length === 0);
  const misplaced = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: '附件', attachments: [] }) });
  assert.equal(misplaced.status, 400, 'non-node execution must not silently ignore attachments');
});
async function pageFor(t, width = 1440) {
  const context = await browser.newContext({ viewport: { width, height: 960 } });
  // These local UI tests do not exercise remote KaTeX delivery. An unavailable
  // CDN otherwise blocks DOMContentLoaded before any product behavior runs.
  await context.route('https://cdn.jsdelivr.net/**', route => route.abort());
  t.after(() => context.close());
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => console.error('Fixture browser error:', error.message));
  page.setDefaultTimeout(30000);
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.graphNode[data-node-id="N1"]');
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  return page;
}
async function enter(page) {
  await page.locator('[data-node-id="N1"] [data-action="edit-subtree"]').dispatchEvent('click');
  try { await page.waitForSelector('[data-node-id="N1_A"]'); }
  catch(error) { throw new Error(error.message + '\nUI state: ' + await page.locator('#saveState').innerText()); }
  await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
}

test('nested return goes one level at a time, including a refreshed deep link on desktop and mobile', async t => {
  const parent = sub.replace('## N1_A - 睡眠\n', '## N1_A - 睡眠\n- Folded: true\n- SubtreeFile: subtrees/N1_A.md\n- SubtreeCount: 1\n');
  const leaf = '# LLM Task Graph Subtree\n> Fold root: N1_A\n## N1_A - 睡眠\n- Problem: 深层目标\n## N1_DEEP - 深层资料\n- Problem: 保留层次\n# GraphState\n- Current: N1_A\n- Next: N1_DEEP\n# Edges\n## DEEP_EDGE - 内容\n- Endpoints: N1_A, N1_DEEP\n';
  await writeFile(path.join(root,'subtrees/N1.md'), parent);
  await writeFile(path.join(root,'subtrees/N1_A.md'), leaf);
  t.after(async()=>{
    await writeFile(path.join(root,'subtrees/N1.md'),sub);
    await rm(path.join(root,'subtrees/N1_A.md'),{force:true});
  });
  const idle = page => page.waitForFunction(()=>document.querySelector('#workspaceBanner')?.getAttribute('aria-busy')==='false');
  // The existing auto-layout/save normalizes formatting and adds geometry.
  // Check every substantive field so navigation cannot lose or move content.
  const semantics = markdown => parseTreeNodeFields(markdown).map(node=>({id:node.id,title:node.title,
    fields:Object.fromEntries(Object.entries(node.fields).filter(([key,value])=>!['Position','Size'].includes(key)&&String(value).trim())
      .map(([key,value])=>[key,String(value).trim()]))}));
  for (const width of [1440,390]) {
    const page=await pageFor(t,width);
    await enter(page);
    await page.locator('[data-node-id="N1_A"] [data-action="edit-subtree"]').dispatchEvent('click');
    await page.waitForSelector('[data-node-id="N1_DEEP"]');await idle(page);
    assert.match(await page.locator('#workspaceBannerExitBtn').getAttribute('title'), /身体底盘/);
    await page.locator('#workspaceBannerExitBtn').click();
    await page.waitForSelector('[data-node-id="N1_B"]');await idle(page);
    assert.equal(new URL(page.url()).searchParams.get('subtree'),'subtrees/N1.md');
    assert.equal(await page.locator('[data-node-id="ROOT"]').count(),0);
    assert.equal(await page.locator('[data-node-id="N1_A"] [data-action="edit-subtree"]').evaluate(el=>el===document.activeElement),true);
    await page.locator('[data-node-id="N1_A"] [data-action="edit-subtree"]').dispatchEvent('click');
    await page.waitForSelector('[data-node-id="N1_DEEP"]');await idle(page);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-node-id="N1_DEEP"]');await idle(page);
    await page.locator('#workspaceBannerExitBtn').click();
    await page.waitForSelector('[data-node-id="N1_B"]');await idle(page);
    assert.equal(new URL(page.url()).searchParams.get('subtree'),'subtrees/N1.md');
    await page.locator('#workspaceBannerExitBtn').click();
    await page.waitForSelector('[data-node-id="ROOT"]');await idle(page);
    assert.equal(new URL(page.url()).searchParams.has('subtree'),false);
    const wrote=await readFile(path.join(root,'task-tree.md'),'utf8');
    // Navigating into and out of a subtree is not an edit of the outer tree.
    // The folded index may carry a summary the server keeps in sync (its own
    // contract), but no other outer node may gain, lose or change a field.
    const outer = markdown => Object.fromEntries(parseTreeNodeFields(markdown)
      .filter(node => node.id !== 'N1')
      .map(node => [node.id, JSON.stringify([node.title, Object.fromEntries(Object.entries(node.fields)
        .filter(([key, value]) => !['Position', 'Size'].includes(key) && String(value).trim()))])]));
    assert.deepEqual(outer(wrote), outer(main), 'navigation must not rewrite other outer nodes');
    assert.deepEqual(semantics(await readFile(path.join(root,'subtrees/N1.md'),'utf8')),semantics(parent));
    assert.deepEqual(semantics(await readFile(path.join(root,'subtrees/N1_A.md'),'utf8')),semantics(leaf));
    await page.close();
  }
});

test('subtree owns focus cache; editing its current node never changes parent focus', async t => {
  const page = await pageFor(t);
  const previous = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.includes('userGraphState'))));
  await enter(page);
  const parentBeforeEdit = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  await page.locator('[data-node-id="N1_B"] [data-action="set-current"]').dispatchEvent('click');
  const current = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.includes('userGraphState'))));
  assert.ok(Object.keys(previous).length, 'fixture must capture real parent focus');
  for (const [key, value] of Object.entries(previous)) assert.equal(current[key], value, 'parent cache must stay unchanged');
  assert.ok(Object.keys(current).some(key => key.includes('subtree') && key.includes('N1.md')));
  await page.locator('#workspaceBannerExitBtn').click();
  await page.waitForSelector('[data-node-id="ROOT"]');
  assert.equal(await page.locator('[data-node-id="N1_A"]').count(), 0);
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parentBeforeEdit));
});

test('folded-root lens can enter the independent subtree and navigate its children', async t => {
  const page = await pageFor(t);
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('[data-focus-lens-node="N1"]').first().click();
  await page.locator('[data-focus-lens-action="open-subtree"]').click();
  await page.waitForSelector('[data-node-id="N1_A"]');
  assert.equal(await page.locator('#focusLens').isVisible(), true);
  assert.equal(await page.locator('.focusLensNodeId').innerText(), 'N1');
  await page.locator('[data-focus-lens-node="N1_A"]').first().click();
  assert.equal(await page.locator('.focusLensNodeId').innerText(), 'N1_A');
});

test('focus lens keeps three long desktop panes independently scrollable and uses one readable mobile scroll', async t => {
  const file = path.join(root, 'task-tree.md');
  const original = await readFile(file, 'utf8');
  const children = Array.from({ length: 35 }, (_, i) => `N1_C${i}`);
  const fixture = [
    '# LLM Task Graph',
    `## ROOT - ${'完整上游说明，不能挡住当前节点。'.repeat(85)}`,
    '## N1 - 长正文与很多后续节点',
    '- Problem: 三栏都能看到开头和结尾，互不带走其它栏',
    '- Approach:',
    ...Array.from({ length: 65 }, (_, i) => `  第${i + 1}段：因为需要保留完整信息，所以用滚动查看，而不是裁掉。`),
    '- Input: 详情输入尾部标记',
    '- Output: 详情输出尾部标记',
    ...children.map((id, i) => `## ${id} - 第${i + 1}个后续节点，点击后应从顶部开始看`),
    '# GraphState', '- Current: ROOT', '- Next: N1',
    '# Edges', '## EP - 上游', '- Endpoints: ROOT, N1',
    ...children.map((id, i) => `## EC${i}\n- Endpoints: N1, ${id}`)
  ].join('\n');
  await writeFile(file, fixture);
  try {
    const page = await pageFor(t);
    await page.locator('#focusLensOpenBtn').click();
    if (await page.locator('.focusLensNodeId').innerText() !== 'N1') {
      await page.locator('[data-focus-lens-node="N1"]').click();
    }
    const body = page.locator('.focusLensBody');
    const center = page.locator('.focusLensCenter');
    const before = page.locator('.focusLensRelations--before');
    const afterPane = page.locator('.focusLensRelations--after');
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 844 });
      await body.evaluate(el => { for (const pane of el.children) pane.scrollTop = 0; });
      assert.equal(await body.evaluate(el => el.scrollHeight <= el.clientHeight + 1), true,
        'desktop body must not scroll all three panes out of view together');
      assert.equal(await afterPane.locator('.focusLensRelation').first().evaluate(el =>
        el.querySelector('strong').getBoundingClientRect().width >= el.clientWidth * 0.8), true,
      'long node IDs must not squeeze relation titles into a one-character-wide strip');
      const centerTop = await center.evaluate(el => el.getBoundingClientRect().top);
      for (const pane of [before, center, afterPane]) {
        assert.equal(await pane.getAttribute('tabindex'), '0', 'scroll panes must support keyboard navigation');
        const dimensions = await pane.evaluate(el => ({ name: el.className, visible: el.clientHeight, full: el.scrollHeight }));
        assert.ok(dimensions.full > dimensions.visible + 1, JSON.stringify(dimensions));
        assert.ok(['auto', 'scroll'].includes(await pane.evaluate(el => getComputedStyle(el).overflowY)));
        await pane.focus();
        await page.keyboard.press('End');
        await page.waitForFunction(() => {
          const el = document.activeElement;
          return el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
        });
        assert.equal(await body.evaluate(el => el.scrollTop), 0);
        assert.equal(await center.evaluate(el => el.getBoundingClientRect().top), centerTop,
          'scrolling a pane must never move the center card out of the viewport');
        if (pane === afterPane) assert.equal(await pane.evaluate(el =>
          el.querySelector('.focusLensRelation:last-child').getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom - 58),
        true, 'the final relation must remain above the floating conversation button');
        await pane.evaluate(el => { el.scrollTop = 0; });
      }
      await afterPane.hover();
      await page.mouse.wheel(0, 900);
      await page.waitForFunction(() => document.querySelector('.focusLensRelations--after').scrollTop > 0);
      assert.equal(await center.evaluate(el => el.scrollTop), 0, 'right-side wheel scrolling must not scroll the center');
      if (await page.locator('.focusLensDetails').getAttribute('open') === null) {
        await page.locator('.focusLensDetails > summary').click();
      }
      await page.locator('.focusLensDetailRow').last().scrollIntoViewIfNeeded();
      assert.match(await center.innerText(), /详情输出尾部标记/);
      assert.equal(await body.evaluate(el => el.scrollTop), 0);
      // A rerender after changing a node action must keep the reading location.
      if (await page.locator('.focusLensActionsMenu').getAttribute('open') === null) {
        await page.locator('.focusLensActionsMenu > summary').click();
      }
      await center.evaluate(el => { el.scrollTop = 260; });
      const savedTop = await center.evaluate(el => el.scrollTop);
      await page.locator('[data-focus-lens-action="set-current"]').dispatchEvent('click');
      assert.equal(await center.evaluate(el => el.scrollTop), savedTop);
      assert.equal(await page.locator('.focusLensDetails').getAttribute('open'), '');
    }
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      assert.equal(await body.evaluate(el => el.scrollHeight > el.clientHeight), true);
      await page.locator(`[data-focus-lens-node="${children.at(-1)}"]`).scrollIntoViewIfNeeded();
      assert.equal(await body.evaluate(el => el.scrollTop > 0), true);
      assert.equal(await center.evaluate(el => el.scrollHeight <= el.clientHeight + 1), true,
        'mobile uses one outer scroll instead of a short nested center scroll');
    }
    await page.setViewportSize({ width: 1440, height: 844 });
    await page.locator(`[data-focus-lens-node="${children.at(-1)}"]`).click();
    assert.equal(await page.locator('.focusLensNodeId').innerText(), children.at(-1));
    assert.equal(await center.evaluate(el => el.scrollTop), 0, 'a different node starts at its top');
  } finally {
    await writeFile(file, original);
  }
});

test('focus lens shows the full approach with line breaks on main and subtree at desktop and mobile widths', async t => {
  const approach = [
    '因为需要看清完整思路，所以不能只保留开头。'.repeat(12),
    '第二段保留换行，标签按文字显示：<img src=x onerror=alert(1)> & <计划>',
    '连续内容也需要换行：' + 'LongUnbrokenText'.repeat(20),
    '最后一段：这是完整思路的结尾，必须可以滚动读到。'
  ].join('\n');
  for (const mode of ['main', 'subtree']) {
    const file = path.join(root, mode === 'main' ? 'task-tree.md' : 'subtrees/N1.md');
    const original = await readFile(file, 'utf8');
    const marker = mode === 'main' ? '- Problem: 不应被修改' : '- Problem: 建立作息';
    // Previous UI saves can reformat fields; construct this case from its own fixture.
    const fixture=mode==='main'?main:sub;
    assert.ok(fixture.includes(marker),'the approach fixture must attach to its intended node');
    await writeFile(file, fixture.replace(marker, `${marker}\n- Approach:\n${approach.split('\n').map(line => '  ' + line).join('\n')}`));
    try {
      const page = await pageFor(t);
      if (mode === 'subtree') await enter(page);
      const nodeId = mode === 'main' ? 'N2' : 'N1_A';
      await page.locator(`[data-node-id="${nodeId}"] [data-action="set-next"]`).dispatchEvent('click');
      await page.locator('#focusLensOpenBtn').click();
      const text = page.locator('.focusLensField--approach p');
      assert.equal(await text.textContent(), approach, 'approach must not lose text or line breaks');
      assert.equal(await text.locator('img').count(), 0, 'node text must remain escaped');
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await text.scrollIntoViewIfNeeded();
        const layout = await text.evaluate(el => {
          const style = getComputedStyle(el);
          return { whiteSpace: style.whiteSpace, height: el.clientHeight, fullHeight: el.scrollHeight, width: el.clientWidth, fullWidth: el.scrollWidth };
        });
        assert.equal(layout.whiteSpace, 'pre-wrap', 'line breaks must be visible');
        assert.ok(layout.fullHeight <= layout.height + 1, 'all lines must fit the paragraph');
        assert.ok(layout.fullWidth <= layout.width + 1, 'unbroken text must wrap');
        assert.equal(await page.locator('.focusLensBody').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        await text.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.setStart(el.firstChild, el.textContent.length - 25);
          const rect = range.getBoundingClientRect();
          const center = el.closest('.focusLensCenter');
          const scroll = getComputedStyle(center).overflowY === 'scroll' ? center : el.closest('.focusLensBody');
          scroll.scrollTop += rect.bottom - scroll.getBoundingClientRect().bottom + 20;
        });
        assert.equal(await text.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.setStart(el.firstChild, el.textContent.length - 25);
          const center = el.closest('.focusLensCenter');
          const scroll = getComputedStyle(center).overflowY === 'scroll' ? center : el.closest('.focusLensBody');
          const rect = range.getBoundingClientRect(), body = scroll.getBoundingClientRect();
          return rect.top >= body.top && rect.bottom <= body.bottom;
        }), true, 'the tail must be reachable by scrolling');
        if (mode === 'main' && width === 390) await page.screenshot({ path: path.join(os.tmpdir(), 'task-tree-focus-lens-full-approach.png') });
      }
      await page.close();
    } finally {
      await writeFile(file, original);
    }
  }
});

test('ordinary canvas can unfold subtrees in every tree on desktop and mobile without SVG export', async t => {
  for (const treeId of ['method', 'reference']) for (const width of [1440, 390]) {
    const file = path.join(root, treeId === 'method' ? 'task-tree.md' : 'trees/reference.md');
    await writeFile(file, main);
    await writeFile(path.join(root, 'subtrees/N1.md'), sub);
    const page = await pageFor(t, width);
    try {
      if (treeId !== 'method') {
        await page.goto(`${base}/?tree=${treeId}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-node-id="N1"]');
      }
      await page.evaluate(() => {
        graphView.scale = 1;
        applyGraphTransform();
      });
      const button = page.locator('[data-node-id="N1"] .subtreeNavigation [data-action="toggle-fold"]');
      assert.equal(await button.isVisible(), true, `${treeId}: normal canvas must expose unfold at ${width}px`);
      await button.scrollIntoViewIfNeeded();
      if (treeId === 'reference') await page.screenshot({ path: path.join(os.tmpdir(), `subtree-unfold-normal-${width}.png`) });
      await button.click();
      await page.waitForSelector('[data-node-id="N1_A"]');
      const saved = await readFile(file, 'utf8');
      assert.match(saved, /## N1_A - 睡眠/);
      assert.match(saved, /## N2 - 兄弟分支/);
      assert.doesNotMatch(saved, /SubtreeFile: subtrees\/N1.md/);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-node-id="N1_A"]');
    } finally {
      await page.close();
      await writeFile(file, main);
      await writeFile(path.join(root, 'subtrees/N1.md'), sub);
    }
  }
});

test('unfold keeps the subtree and folded canvas when the parent save fails', async t => {
  const page = await pageFor(t);
  let deletes = 0;
  await page.route('**/api/tree?*', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 400, json: { error: '测试保存失败' } }) : route.continue());
  await page.route('**/api/subtree-file?*', route => {
    if (route.request().method() === 'DELETE') deletes++;
    return route.continue();
  });
  try {
    await page.evaluate(() => handleSubtreeAction('toggle-fold', 'N1').catch(error => setSaveState(error.message)));
    assert.equal(deletes, 0, 'never remove the only subtree copy before its parent is saved');
    assert.equal(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8'), sub);
    assert.equal(await page.locator('[data-node-id="N1"] [data-action="edit-subtree"]').count(), 1);
    assert.equal(await page.evaluate(() => nodes.some(node => node.id === 'N1_A')), false);
    assert.match(await page.locator('#saveState').innerText(), /测试保存失败/);
  } finally {
    await writeFile(path.join(root, 'task-tree.md'), main);
    await writeFile(path.join(root, 'subtrees/N1.md'), sub);
  }
});

test('subtree controls remain clickable in macro zoom and use the delegated handler', async t => {
  const page = await pageFor(t);
  t.after(async () => {
    await writeFile(path.join(root, 'task-tree.md'), main);
    await writeFile(path.join(root, 'subtrees/N1.md'), sub);
  });
  await page.evaluate(() => document.querySelector('.graphPane')?.classList.add('semanticZoomMacro'));
  const card = page.locator('[data-node-id="N1"]');
  const navigation = card.locator('.subtreeNavigation');
  // Macro zoom deliberately keeps only the single navigation affordance: at
  // that scale the card is a summary, and three stacked buttons would cover it.
  // The enter action must stay reachable, and the fold toggle belongs to the
  // normal zoom where the full card is shown.
  assert.equal(await navigation.locator('[data-action="edit-subtree"]').isVisible(), true);
  assert.equal(await navigation.locator('[data-action="toggle-fold"]').isVisible(), false,
    'macro zoom keeps one action, not the whole navigation row');
  await navigation.locator('[data-action="edit-subtree"]').click();
  await page.waitForSelector('[data-node-id="N1_A"]');
  await page.locator('#workspaceBannerExitBtn').click();
  await page.waitForSelector('[data-node-id="ROOT"]');
  // The delegated handler must still own the fold action, so exercise it at the
  // zoom level where that control is actually offered.
  await page.locator('[data-node-id="N1"] .subtreeNavigation [data-action="toggle-fold"]').click();
  await page.waitForSelector('[data-node-id="N1_A"]');
  assert.equal(await page.locator('[data-node-id="N1"]').count(), 1);
  assert.equal(await page.locator('#workspaceBanner').getAttribute('aria-busy'), 'false');
});

test('compact subtree navigation stays in the existing header on desktop and mobile', async t => {
  for (const width of [1440, 390]) {
    const page = await pageFor(t, width);
    const enterButton = page.locator('[data-node-id="N1"] [data-action="edit-subtree"]');
    assert.match(await enterButton.innerText(), /去到子树/);
    assert.equal(await enterButton.isVisible(), true);
    const primary = page.locator('#workspaceBannerEnterBtn');
    assert.equal(await primary.evaluate(el => Boolean(el.closest('.graphPane > .paneHeader'))), true, 'navigation must share the existing header, not consume a separate row');
    assert.equal(await page.locator('#app > #workspaceBanner').count(), 0);
    assert.ok((await page.locator('.layout').boundingBox()).y <= (await page.locator('.topbar').boundingBox()).height + 1);
    assert.equal(await primary.isVisible(), true);
    assert.match(await primary.innerText(), /去到子树/);
    const entryBounds = await primary.boundingBox();
    assert.ok(entryBounds.height >= 28 && entryBounds.height <= 34 && entryBounds.width <= 140, 'navigation must be a compact readable button');
    assert.equal(await page.locator('#workspaceBanner button:visible').count(), 1);
    await primary.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-node-id="N1_A"]');
    const back = page.locator('#workspaceBannerExitBtn');
    await page.waitForFunction(() => document.querySelector('#workspaceBannerExitBtn')?.disabled === false);
    assert.equal(await back.isVisible(), true);
    assert.match(await back.innerText(), /返回上一层/);
    const bounds = await back.boundingBox();
    assert.ok(bounds.height >= 28 && bounds.height <= 34 && bounds.width <= 140);
    assert.equal(await page.locator('#workspaceBanner button:visible').count(), 1);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'back button must remain on-screen');
    assert.equal(await back.evaluate(el => el === document.activeElement), true);
    assert.ok((await page.locator('.graphPaneHeadRow > strong').boundingBox()).height <= 24, 'the title must not wrap into a vertical column');
    assert.ok((await page.locator('.graphViewToggle').boundingBox()).height <= 34, 'view controls must remain one line');
    await mkdir(path.join(source, 'artifacts'), { recursive: true });
    await page.screenshot({ path: path.join(source, `artifacts/compact-subtree-navigation-${width}.png`) });
    await back.click();
    await page.waitForSelector('[data-node-id="ROOT"]');
    await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
    assert.equal(await page.locator('[data-node-id="N1_A"]').count(), 0);
    await page.close();
  }
});

test('workspace transition uses short native motion, and reduced motion skips it', async t => {
  for (const reduce of [false, true]) {
    const page = await pageFor(t);
    await page.emulateMedia({ reducedMotion: reduce ? 'reduce' : 'no-preference' });
    const available = await page.evaluate(() => {
      window.workspaceMotionEvidence = [];
      if (!document.startViewTransition) return false;
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = callback => {
        const transition = start(callback);
        const evidence = { duration: '' };
        window.workspaceMotionEvidence.push(evidence);
        transition.ready.then(() => {
          evidence.duration = getComputedStyle(document.documentElement, '::view-transition-new(task-tree-workspace)').animationDuration;
        }).catch(() => {});
        return transition;
      };
      return true;
    });
    await enter(page);
    await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
    await page.locator('#workspaceBannerExitBtn').click();
    await page.waitForSelector('[data-node-id="ROOT"]');
    await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
    const evidence = await page.evaluate(() => window.workspaceMotionEvidence);
    if (reduce) assert.equal(evidence.length, 0, 'reduced motion must skip animations');
    else if (available) {
      assert.equal(evidence.length, 2, 'both navigation directions need an actual transition');
      for (const item of evidence) assert.ok(parseFloat(item.duration) > 0 && parseFloat(item.duration) <= 0.25);
    }
    await page.close();
  }
});

test('subtree workspace names its actual topic on desktop, mobile and reload',async t=>{
 for(const width of [1440,390]){
  const page=await pageFor(t,width);await enter(page);
  assert.equal(await page.locator('#activeMethodBadge').textContent(),'身体底盘');
  assert.equal(await page.locator('#workspaceTopic').innerText(),'身体底盘');
  assert.ok(await page.locator('#workspaceTopic').isVisible());
  assert.match(await page.locator('#subtitle').textContent(),/身体底盘/);
  assert.doesNotMatch(await page.locator('#subtitle').textContent(),/subtrees\//);
  await page.reload();await page.waitForSelector('[data-node-id="N1_A"]');
  await page.waitForFunction(()=>document.querySelector('#workspaceBanner')?.getAttribute('aria-busy')==='false');
  assert.equal(await page.locator('#activeMethodBadge').textContent(),'身体底盘');
  assert.equal(await page.locator('#workspaceTopic').innerText(),'身体底盘');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:path.join(source,`../docs/named-branches-20261115/topic-${width}.png`)});
  await page.evaluate(()=>{nodes.find(node=>node.id===activeSubtreeFoldRoot).title='面向跨时区用户的预约冲突检查与取消规则管理';renderWorkspaceBanner();});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'a longer topic must fit the mobile header');
 }
});

test('navigation remains usable without native view transitions', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => {
    document.startViewTransition = undefined;
    window.workspaceFallbackDurations = [];
    const pane = document.querySelector('.graphPane');
    const animate = pane.animate.bind(pane);
    pane.animate = (frames, options) => {
      window.workspaceFallbackDurations.push(options.duration);
      return animate(frames, options);
    };
  });
  await enter(page);
  await page.locator('#workspaceBannerExitBtn').click();
  await page.waitForSelector('[data-node-id="ROOT"]');
  await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
  assert.deepEqual(await page.evaluate(() => window.workspaceFallbackDurations), [200, 200]);
});

test('missing subtree names the absent file and remains retryable after it is restored', async t => {
  const page = await pageFor(t);
  t.after(() => writeFile(path.join(root, 'subtrees/N1.md'), sub));
  await rm(path.join(root, 'subtrees/N1.md'));
  await page.locator('#workspaceBannerEnterBtn').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent.includes('子树文件不存在：subtrees/N1.md'));
  assert.equal(await page.locator('[data-node-id="ROOT"]').count(), 1);
  assert.equal(await page.locator('#workspaceBannerEnterBtn').isEnabled(), true);
  assert.equal(await page.locator('.graphPane').evaluate(el => el.inert), false);
  await writeFile(path.join(root, 'subtrees/N1.md'), sub);
  await page.locator('#workspaceBannerEnterBtn').click();
  await page.waitForSelector('[data-node-id="N1_A"]');
  await page.locator('#workspaceBannerExitBtn').click();
  await page.waitForSelector('[data-node-id="ROOT"]');
});

test('failed subtree navigation stays on parent, unlocks controls and can be retried', async t => {
  const page = await pageFor(t);
  let requests = 0;
  await page.route('**/api/subtree-file?path=*', async route => {
    requests++;
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '测试读取失败' }) });
  });
  await page.locator('#workspaceBannerEnterBtn').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent.includes('测试读取失败'));
  assert.equal(requests, 1);
  assert.equal(await page.locator('[data-node-id="ROOT"]').count(), 1);
  assert.equal(await page.locator('#workspaceBannerEnterBtn').isEnabled(), true);
  assert.equal(await page.locator('.graphPane').evaluate(el => el.inert), false);
  await page.unroute('**/api/subtree-file?path=*');
  await page.locator('#workspaceBannerEnterBtn').click();
  await page.waitForSelector('[data-node-id="N1_A"]');
  await page.waitForFunction(() => document.querySelector('#workspaceBanner')?.getAttribute('aria-busy') === 'false');
});

test('subtree lens edits, saves, and executes its own node; mobile uses the same editor', async t => {
  const page = await pageFor(t, 390);
  await enter(page);
  const parentBeforeEdit = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  await page.locator('[data-node-id="N1_A"] [data-action="set-next"]').dispatchEvent('click');
  await page.locator('#focusLensOpenBtn').click();
  assert.equal(await page.locator('.focusLensNodeId').innerText(), 'N1_A');
  await page.locator('.focusLensNextIdeaInput').fill('子树独立执行验收');
  let request;
  await page.route('**/api/codex/run', async route => {
    request = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent !== '保存中…');
  for (let i = 0; !request && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(request, 'execution request must reach HTTP consumer');
  assert.equal(request.nodeId, 'N1_A'); assert.equal(request.treeId, 'method'); assert.equal(request.progress, true);
  assert.equal(request.preset, undefined, 'must not dispatch the parent Next preset');
  assert.match(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8'), /子树独立执行验收/);
  assert.match(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8'), /^> Fold root: N1$/m);
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parentBeforeEdit));
  assert.equal(await page.locator('.focusLensBody').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await mkdir(path.join(source, 'artifacts'), { recursive: true });
  await page.screenshot({ path: path.join(source, 'artifacts/subtree-independent-mobile.png') });
});

test('reload remains in the subtree, with layout, full editing and independent-window URL', async t => {
  const page = await pageFor(t);
  await enter(page);
  const parent = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  assert.match(await page.locator('#workspaceBannerOpenBtn').getAttribute('href'), /subtree=subtrees%2FN1.md/);
  // Reload moved into the toolbar's disclosure menu; exercise the visible UI.
  await page.locator('#topbarMoreBtn').click();
  await page.locator('#reloadBtn').click();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => !document.querySelector('#saveState')?.textContent.includes('加载中'));
  assert.equal(await page.locator('[data-node-id="ROOT"]').count(), 0, 'reload must not insert parent nodes into child workspace');
  assert.equal(await page.locator('[data-node-id="N1_A"]').count(), 1);
  await page.locator('#topbarMoreBtn').click();
  await page.locator('#layoutTreeBtn').click();
  await page.locator('#fitViewBtn').click();
  await page.locator('[data-node-id="N1_A"] [data-action="set-next"]').dispatchEvent('click');
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('.focusLensActionsMenu > summary').click();
  await page.locator('[data-focus-lens-action="edit-node"]').click();
  await page.locator('[data-node-id="N1_A"] [data-field="title"]').fill('睡眠细致分析');
  await page.locator('#saveBtn').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent === '已保存');
  assert.match(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8'), /睡眠细致分析/);
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parent));
  const versions = await (await fetch(base + '/api/subtree-file/versions?path=subtrees/N1.md')).json();
  assert.ok(versions.versions.length > 0);
  await page.screenshot({ path: path.join(source, 'artifacts/subtree-independent-desktop.png') });
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#workspaceBannerOpenBtn').click();
  const popup = await popupPromise;
  await popup.waitForSelector('[data-node-id="N1_A"]');
  assert.equal(await popup.locator('[data-node-id="ROOT"]').count(), 0);
  assert.equal(await popup.locator('#workspaceBanner').isVisible(), true);
  await popup.close();
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parent));
});

test('subtree can add and delete nodes without modifying parent nodes', async t => {
  const page = await pageFor(t);
  await enter(page);
  const parent = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  const oldIds = await page.locator('.graphNode').evaluateAll(items => items.map(el => el.dataset.nodeId));
  await page.locator('[data-node-id="N1_A"] [data-action="add-node"]').dispatchEvent('click');
  const ids = await page.locator('.graphNode').evaluateAll(items => items.map(el => el.dataset.nodeId));
  const added = ids.find(id => !oldIds.includes(id));
  assert.match(added, /^N1_N\d+$/);
  await page.locator('#saveBtn').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent === '已保存');
  assert.ok((await readFile(path.join(root, 'subtrees/N1.md'), 'utf8')).includes(`## ${added} -`));
  await page.locator(`[data-node-id="${added}"] [data-action="delete"]`).dispatchEvent('click');
  await page.locator('#saveBtn').click();
  await page.waitForFunction(() => document.querySelector('#saveState')?.textContent === '已保存');
  assert.equal(await page.locator(`[data-node-id="${added}"]`).count(), 0);
  assert.ok(!(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8')).includes(`## ${added} -`));
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parent));
});

test('parent lens still saves and executes its currently viewed node', async t => {
  const page = await pageFor(t);
  await page.locator('[data-node-id="N2"] [data-action="set-next"]').dispatchEvent('click');
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('.focusLensNextIdeaInput').fill('主树透镜执行验收');
  let request;
  await page.route('**/api/codex/run', async route => {
    request = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  const received = page.waitForResponse(response => new URL(response.url()).pathname === '/api/codex/run' && response.request().method() === 'POST');
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  await received;
  assert.equal(request.nodeId, 'N2');
  assert.equal(request.preset, undefined);
  assert.match(await readFile(path.join(root, 'task-tree.md'), 'utf8'), /主树透镜执行验收/);
});

test('lens has a compact top-right direct-single-node icon on main, subtree and another tree', async t => {
  for (const mode of ['main', 'subtree', 'reference']) {
    const page = await pageFor(t, mode === 'main' ? 1440 : 390);
    let nodeId = 'ROOT', treeId = 'method';
    if (mode === 'subtree') { await enter(page); nodeId = 'N1'; }
    if (mode === 'reference') {
      treeId = 'reference';
      await page.locator('#treeSelect').selectOption(treeId);
      await page.waitForFunction(() => document.querySelector('#saveState')?.textContent === '已加载');
    }
    await page.locator('#focusLensOpenBtn').click();
    const button = page.locator('[data-focus-lens-action="run-agent"]');
    assert.equal(await button.count(), 1);
    assert.equal(await button.isVisible(), true);
    assert.equal(await button.innerText(), '▶');
    assert.equal(await button.getAttribute('aria-label'), '执行此节点');
    assert.equal(await button.evaluate(el => el.closest('details') === null), true, 'must not be hidden in a menu');
    const bounds = await button.boundingBox();
    assert.ok(bounds.height <= 28 && bounds.width <= 28 && bounds.height >= 23);
    const header = await page.locator('.focusLensCenterHeader').boundingBox();
    assert.ok(Math.abs(header.x + header.width - bounds.x - bounds.width - 16) <= 2, 'icon must be at top right');
    await page.locator('.focusLensNextIdeaInput').fill(`单节点执行-${mode}`);
    let request, parallelCalls = 0;
    await page.route('**/api/codex/parallel**', async route => {
      if (route.request().method() === 'POST') parallelCalls++;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    const run = { id: `single-${mode}`, treeId, nodeId, status: 'running', prompt: `单节点执行-${mode}`, output: '', events: [], progress: { label: '正在执行当前节点' } };
    // Playwright matches routes newest-first, so the exact progress URL must be
    // registered last; otherwise the submission glob would also answer the poll.
    await page.route('**/api/codex/run', async route => {
      request = route.request().postDataJSON();
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(run) });
    });
    await page.route(`**/api/codex/run/${run.id}*`, async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ run: { ...run, status: 'completed', output: '本节点单独执行完毕' } }) });
    });
    await button.click();
    await page.waitForFunction(() => document.querySelector('#directRunDialog')?.open === true);
    await page.waitForFunction(() => document.querySelector('#directRunTranscript')?.textContent.includes('本节点单独执行完毕'));
    assert.equal(request.nodeId, nodeId);
    assert.equal(request.treeId, treeId);
    assert.equal(request.progress, true);
    assert.equal(request.fresh, false, 'continue the existing node conversation');
    assert.equal(request.preset, undefined);
    assert.equal(parallelCalls, 0, 'single-node action must never invoke parallel planning');
    const file = mode === 'subtree' ? 'subtrees/N1.md' : mode === 'reference' ? 'trees/reference.md' : 'task-tree.md';
    const saved = await readFile(path.join(root, file), 'utf8');
    assert.ok(saved.includes(`单节点执行-${mode}`), 'save the edited instruction before executing');
    if (mode === 'main') assert.match(saved, /^- Next: N2$/m, 'direct execution must not move global Next');
    await page.locator('#directRunDialogClose').click();
    await mkdir(path.join(source, 'artifacts'), { recursive: true });
    await page.screenshot({ path: path.join(source, `artifacts/focus-lens-direct-${mode}.png`) });
    await page.close();
  }
});

test('lens direct action with an empty instruction focuses editor without sending a model request', async t => {
  const page = await pageFor(t);
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('.focusLensNextIdeaInput').fill('');
  let requests = 0;
  await page.route('**/api/codex/run', async route => { requests++; await route.fulfill({ status: 200, body: '{}' }); });
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  assert.equal(requests, 0);
  assert.equal(await page.locator('.focusLensNextIdeaInput').evaluate(el => el === document.activeElement), true);
  assert.match(await page.locator('#saveState').innerText(), /先写清楚/);
});

test('returning to parent waits for an in-flight autosave and saves newer child edits', async t => {
  const page = await pageFor(t);
  await enter(page);
  const parent = await readFile(path.join(root, 'task-tree.md'), 'utf8');
  await page.locator('[data-node-id="N1_A"] [data-action="set-next"]').dispatchEvent('click');
  await page.locator('#focusLensOpenBtn').click();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let first = true;
  await page.route('**/api/subtree-file', async route => {
    if (route.request().method() === 'POST' && first) {
      first = false;
      await blocked;
    }
    await route.continue();
  });
  const saving = page.waitForRequest(req => new URL(req.url()).pathname === '/api/subtree-file' && req.method() === 'POST');
  await page.locator('.focusLensNextIdeaInput').fill('自动保存中的内容');
  await saving;
  await page.locator('.focusLensNextIdeaInput').fill('自动保存期间的最后修改');
  await page.locator('#workspaceBannerExitBtn').click();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await page.locator('[data-node-id="N1_A"]').count(), 1, 'switch must wait until the pending child save completes');
  release();
  await page.waitForSelector('[data-node-id="ROOT"]');
  assert.match(await readFile(path.join(root, 'subtrees/N1.md'), 'utf8'), /自动保存期间的最后修改/);
  assert.equal(stripFoldSummary(await readFile(path.join(root, 'task-tree.md'), 'utf8')), stripFoldSummary(parent));
});

test('closing a dirty subtree sends its keepalive save to the subtree, never the main tree', async t => {
  const page = await pageFor(t);
  await enter(page);
  await page.locator('[data-node-id="N1_A"] [data-action="set-next"]').dispatchEvent('click');
  await page.locator('#focusLensOpenBtn').click();
  await page.locator('.focusLensNextIdeaInput').fill('关闭前的子树修改');
  const saved = page.waitForRequest(req => ['POST', 'PUT'].includes(req.method()) && /\/api\/(tree|subtree-file)/.test(req.url()));
  await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
  const request = await saved;
  assert.equal(new URL(request.url()).pathname, '/api/subtree-file');
  assert.equal(request.method(), 'POST');
  assert.equal(request.postDataJSON().path, 'subtrees/N1.md');
  assert.match(request.postDataJSON().markdown, /^> Fold root: N1$/m);
});


test('subtree action controls share typography, equal widths and aligned rows at normal and macro zoom',async t=>{
  const directory=path.resolve(source,'../docs/subtree-actions-20261115');await mkdir(directory,{recursive:true});
  for(const width of [1440,390])for(const macro of [false,true]){
    const page=await pageFor(t,width);
    await page.evaluate(({width,macro})=>{
      graphView.scale=1;applyGraphTransform();
      document.querySelector('.graphPane').classList.toggle('semanticZoomMacro',macro);
      const card=document.querySelector('[data-node-id="N1"]');card.style.width=Math.min(440,width-40)+'px';card.style.height='auto';
    },{width,macro});
    const card=page.locator('[data-node-id="N1"]'),navigation=card.locator('.subtreeNavigation');
    const metrics=await navigation.evaluate(nav=>[...nav.querySelectorAll('button')].map(button=>{
      const style=getComputedStyle(button),r=button.getBoundingClientRect();return {text:button.textContent,font:style.fontSize,weight:style.fontWeight,lineHeight:style.lineHeight,x:r.x,y:r.y,width:r.width,height:r.height,overflow:button.scrollWidth>button.clientWidth};
    }));
    // Normal zoom shows all three actions on one aligned row. Macro zoom is a
    // summary scale and intentionally keeps only the enter action, so comparing
    // three buttons there would assert a layout the design does not offer.
    const visible=metrics.filter(item=>item.width>0&&item.height>0);
    assert.equal(visible.length,macro?1:3,JSON.stringify(metrics));
    assert.equal(metrics.some(item=>item.overflow&&item.width>0),false);
    for(const item of visible){
      const reference=visible[0];
      assert.equal(item.font,reference.font,JSON.stringify(metrics));
      assert.equal(item.weight,reference.weight,JSON.stringify(metrics));
      assert.ok(Math.abs(item.height-reference.height)<=1,JSON.stringify(metrics));
    }
    if(!macro){
      const [manage,expand,enter]=metrics;
      assert.ok(Math.abs(manage.width-expand.width)<=1,JSON.stringify(metrics));
      assert.ok(Math.abs(manage.y-expand.y)<=1);
      // One row: the enter action is pinned to the leading column by the
      // stylesheet, then the two toggles sit to its right. The guarantees are a
      // shared row, no overlap, and the toggles keeping equal width.
      assert.ok(Math.abs(manage.y-enter.y)<=1,'all three actions sit on one row');
      assert.ok(Math.abs(manage.width-expand.width)<=1,'the two toggles keep equal width');
      assert.ok(manage.x>=enter.x+enter.width,'the toggles never overlap the enter action');
      assert.ok(expand.x>=manage.x+manage.width,'the toggles keep their order');
    }
    await card.screenshot({path:path.join(directory,`subtree-${width}-${macro?'macro':'normal'}.png`)});
    await page.close();
  }
});
