import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import {readRequestText} from './test-request-body.js';

test('real HTTP routes, model consumers, node execution, embeddings and browser settings use the three connections', { timeout: 120000 }, async t => {
  const source = path.resolve(import.meta.dirname, '..');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'api-settings-e2e-'));
  const file = path.join(cwd, 'api-connections.json');
  await mkdir(path.join(cwd, 'knowledge'));
  await mkdir(path.join(cwd, 'codex'));
  await writeFile(path.join(cwd, 'knowledge', 'guide.md'), '# 设置指南\n\n配置三个独立的 API，节点执行、一起想及知识库模型分别使用对应配置。');
  await writeFile(path.join(cwd, 'task-tree.md'), '# LLM Task Graph\n## ROOT - API 配置测试\n- Problem: 验证 API\n- NextIdea: 回答配置已生效\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const calls = [];
  const provider = http.createServer(async (req, res) => {
    const raw=await readRequestText(req);
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ url: req.url, authorization: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: ['chat-a', 'chat-b', 'vectors'].map(id => ({ id })) }));
    if (req.url.endsWith('/embeddings')) return res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
    if(body.tools?.some(t=>t.function.name==='task_tree_inspect_first')&&!body.tools.some(t=>t.function.name==='exec_command')) {
      return res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'inspect',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'knowledge/guide.md'})}}]}}]}));
    }
    if (body.tool_choice === 'required' && body.tools?.some(t => t.function.name === 'task_tree_continue_single')) {
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'mode', type: 'function', function: { name: 'task_tree_continue_single', arguments: JSON.stringify({ category:'tiny_mechanical',scope:'读取并返回一项配置',evidence:['回归夹具只核对单项配置值'],reason: '只读配置回归，无独立交付分支', nextCheckpoint: '返回配置结果' }) } }] } }] }));
    }
    if (body.tools?.some(t => t.function.name === 'completion_review_submit')) {
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'review', type: 'function', function: { name: 'completion_review_submit', arguments: JSON.stringify({ verdict: 'pass', reason: '已核对只读配置结果', evidence: ['配置路由请求已记录'], dependencyScope:{complete:false,files:[]} }) } }] } }] }));
    }
    const content = JSON.stringify(body.messages);
    const text = content.includes('【功能验收】') ? '{"verdict":"pass","reason":"已核对"}' : '配置已生效。';
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${provider.address().port}`;
  const child = spawn(process.execPath, [path.join(source, 'server.js')], { cwd: source,
    env: { ...process.env, PORT: '0', TASK_TREE_PROJECT_ROOT: cwd, TASK_TREE_GLOBAL_ENV_FILE: path.join(cwd, '.env'),
      TASK_TREE_API_CONNECTIONS_FILE: file, TASK_TREE_NO_OPEN: '1', CODEX_HOME: path.join(cwd, 'codex') }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill(); await new Promise(resolve => provider.close(resolve)); });
  const baseUrl = await new Promise((resolve, reject) => {
    let log = '', errors = '';
    const timer = setTimeout(() => reject(new Error('startup timeout ' + errors)), 10000);
    child.stderr.on('data', c => errors += c);
    child.stdout.on('data', c => { log += c; const match = log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    child.once('error', reject);
  });
  async function api(route, body, method = 'POST') {
    const response = await fetch(baseUrl + route, body === undefined ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    assert(response.ok, JSON.stringify(result));
    return result;
  }
  const config = Object.fromEntries(['execution', 'collaboration', 'knowledge'].map(kind => [kind, {
    baseUrl: `${endpoint}/${kind}/v1`, apiKey: `${kind}-secret`, reuseExecution: false,
    model: kind === 'execution' ? 'chat-a' : 'chat-b', reasoningEffort: { execution:'high', collaboration:'low', knowledge:'medium' }[kind],
    ...(kind === 'knowledge' ? { embeddingModel: 'vectors' } : {})
  }]));
  await api('/api/api-connections', { connections: { execution: config.execution } }, 'PUT');
  const sharedAgents = (await api('/api/model-agents')).models;
  assert.equal(sharedAgents[0].model, 'chat-a');
  assert.equal(sharedAgents[0].baseUrl, config.execution.baseUrl);
  assert.equal((await api('/api/knowledge/config')).config.chat.model, 'chat-a');
  await api('/api/api-connections', { connections: config }, 'PUT');
  const lists = await Promise.all(['execution', 'collaboration', 'knowledge'].map(kind => api('/api/api-connections/models', { kind })));
  assert(lists.every(result => result.ok && result.models.length === 3));
  assert.doesNotMatch(JSON.stringify(await api('/api/api-connections')), /secret/);
  const agents = (await api('/api/model-agents')).models;
  assert.equal(agents[0].model, 'chat-b');
  assert.equal(agents[0].baseUrl, config.collaboration.baseUrl);
  const together = await api('/api/model-agents/run', { nodeId: 'ROOT', treeId: 'method', question: '简短回答', modelIds: [agents[0].id], useKnowledgeSearch: false, includeWeb: false });
  assert.equal(together.results[0].ok, true, JSON.stringify(together));
  const knowledge = await api('/api/knowledge/config');
  assert.equal(knowledge.config.embedding.model, 'vectors');
  assert.equal(knowledge.config.embedding.baseUrl, config.knowledge.baseUrl);
  assert.equal(knowledge.config.chat.model, 'chat-b');
  await api('/api/knowledge/ask', { question: '设置指南是什么', includeKnowledge: false, includeWeb: false, useLlmQuery: false });
  await api('/api/knowledge/reindex', {});
  let status;
  for (let i = 0; i < 200; i++) {
    status = await api('/api/knowledge/reindex-status');
    if (!status.job?.running && !status.running) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert(calls.some(c => c.url.endsWith('/knowledge/v1/embeddings') && c.body.model === 'vectors'), JSON.stringify(status));
  const accepted = await api('/api/codex/run', { progress: true, nodeId: 'ROOT', treeId: 'method', prompt: '只回复：配置已生效。不要修改文件' });
  let run;
  for (let i = 0; i < 1000; i++) {
    run = (await api('/api/codex/run/' + accepted.id)).run;
    if (!['starting', 'running'].includes(run.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.modelRequest.reasoningEffort, 'high');
  assert(run.events.some(event => event.type === 'model/request-sent' && /high/.test(event.text || event.message || '')), JSON.stringify(run.events));
  for (const kind of ['execution', 'collaboration', 'knowledge']) {
    const matching = calls.filter(c => c.url.endsWith(`/${kind}/v1/chat/completions`));
    assert(matching.length, kind + ' did not make a real model call');
    assert(matching.every(c => c.authorization === `${'Bearer '}${kind}-secret` && c.body.model === config[kind].model), kind + ' routed incorrectly');
    assert(matching.every(c => c.body.reasoning_effort === config[kind].reasoningEffort), kind + ' omitted reasoning effort');
  }
  await t.test('tree settings route real execution and review to their dedicated API while other trees stay shared',async()=>{
    await api('/api/trees',{id:'dedicated',title:'专用树',role:'method'});
    await api('/api/trees',{id:'follows',title:'统一树',role:'method'});
    assert.equal((await api('/api/api-connections?tree=dedicated')).scope.mode,'inherit');
    await api('/api/api-connections?tree=dedicated',{mode:'tree'},'PUT');
    const treeConfig={execution:{baseUrl:`${endpoint}/tree/v1`,apiKey:'tree-secret',model:'tree-model',reasoningEffort:'low'}};
    await api('/api/api-connections?tree=dedicated',{connections:treeConfig},'PUT');
    const [own,shared]=await Promise.all([api('/api/model-agents?tree=dedicated'),api('/api/model-agents?tree=follows')]);
    assert.equal(own.models[0].model,'tree-model');assert.equal(shared.models[0].model,'chat-b');
    assert.equal((await api('/api/knowledge/config?tree=dedicated')).config.chat.model,'tree-model');
    const before=calls.length;
    const accepted=await api('/api/codex/run',{progress:true,nodeId:'ROOT',treeId:'dedicated',prompt:'只回复：专用配置已生效。不要修改文件'});
    let ownRun;
    for(let i=0;i<1000;i++){
      ownRun=(await api('/api/codex/run/'+accepted.id)).run;
      if(!['starting','running'].includes(ownRun.status))break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(ownRun.status,'completed',ownRun.error);
    const modelCalls=calls.slice(before).filter(c=>c.url.endsWith('/chat/completions'));
    assert(modelCalls.length);assert(modelCalls.every(c=>c.url==='/tree/v1/chat/completions'&&c.authorization==='Bearer tree-secret'&&c.body.model==='tree-model'));
    assert(modelCalls.some(c=>c.body.tools?.some(t=>t.function.name==='completion_review_submit')),'independent checker also uses tree API');
    await api('/api/api-connections?tree=dedicated',{mode:'inherit'},'PUT');
    assert.equal((await api('/api/model-agents?tree=dedicated')).models[0].model,'chat-b');
    await api('/api/api-connections?tree=dedicated',{mode:'tree'},'PUT');
    assert.equal((await api('/api/model-agents?tree=dedicated')).models[0].model,'tree-model');
    const unknown=await fetch(baseUrl+'/api/api-connections?tree=missing');assert.equal(unknown.status,404);
  });
  const require = createRequire(import.meta.url);
  let repositoryRoot = source;
  while (!existsSync(path.join(repositoryRoot, 'prototype/swimlane-view/node_modules/playwright')) && path.dirname(repositoryRoot) !== repositoryRoot) repositoryRoot = path.dirname(repositoryRoot);
  const { chromium } = require(path.join(repositoryRoot, 'prototype/swimlane-view/node_modules/playwright'));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(baseUrl);
  await page.locator('#topbarMoreBtn').click();
  await page.locator('#apiConnectionsBtn').click();
    await page.locator('[data-api-scope]').selectOption('global');
  await page.locator('[data-api-kind="execution"] [data-api-save]').waitFor();
  assert.equal(await page.locator('dialog fieldset').count(), 3);
  assert.equal(await page.locator('[data-api-kind="execution"] [data-field="apiKey"]').inputValue(), '');
  assert.equal(await page.locator('[data-api-kind="execution"] [data-field="model"] option').count(), 4);
  assert.equal(await page.locator('[data-api-kind="execution"] [data-field="reasoningEffort"]').inputValue(), 'high');
  assert.equal(await page.locator('[data-api-kind="collaboration"] [data-field="reasoningEffort"]').inputValue(), 'low');
  assert.equal(await page.locator('[data-api-kind="knowledge"] [data-field="reasoningEffort"]').inputValue(), 'medium');
  assert.equal(await page.locator('[data-api-kind="execution"] [data-field="reasoningEffort"] option').count(), 8);
  for (const field of ['plannerReasoningEffort', 'reviewReasoningEffort']) {
    assert.equal(await page.locator(`[data-api-kind="execution"] [data-field="${field}"] option`).count(), 9);
  }
  await page.locator('[data-api-kind="execution"] [data-api-save]').click();
  await page.getByText('配置已保存，模型列表已更新。请选择需要的模型；选择后自动保存。', { exact: true }).waitFor();
  await page.locator('[data-api-kind="execution"] [data-field="model"]').selectOption('chat-b');
  await page.getByText('模型选择已保存，将用于下一次请求。', { exact: true }).waitFor();
  assert.equal((await api('/api/api-connections')).connections.execution.model, 'chat-b');
  await page.locator('[data-api-kind="execution"] [data-field="reasoningEffort"]').selectOption('xhigh');
  await page.getByText('模型选择已保存，将用于下一次请求。', { exact: true }).waitFor();
  assert.equal((await api('/api/api-connections')).connections.execution.reasoningEffort, 'xhigh');
  await page.locator('[data-api-kind="execution"] details summary').click();
  await page.locator('[data-api-kind="execution"] [data-field="plannerReasoningEffort"]').selectOption('low');
  await page.getByText('模型选择已保存，将用于下一次请求。', { exact: true }).waitFor();
  assert.equal((await api('/api/api-connections')).connections.execution.plannerReasoningEffort, 'low');
  await page.locator('[data-api-kind="collaboration"] [data-field="reuseExecution"]').check();
  await page.locator('[data-api-kind="collaboration"] [data-api-save]').click();
  await page.getByText('配置已保存，模型列表已更新。请选择需要的模型；选择后自动保存。', { exact: true }).waitFor();
  assert.equal((await api('/api/api-connections')).connections.collaboration.effective.baseUrl, config.execution.baseUrl);
  await page.locator('.apiConnectionsDialog').evaluate(el => el.scrollTop = 0);
  await page.screenshot({ path: path.join(repositoryRoot, 'artifacts/api-connections-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.locator('.apiConnectionsDialog').evaluate(el => el.getBoundingClientRect().width <= window.innerWidth));
  await page.screenshot({ path: path.join(repositoryRoot, 'artifacts/api-connections-mobile.png') });
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).execution.model, 'chat-b');

  await t.test('tree editor preserves dedicated settings and switches back to shared without changing other trees',async()=>{
    await page.locator('[data-api-close]').click();
    await page.goto(baseUrl+'/?tree=dedicated');
    await page.locator('#topbarMoreBtn').click();await page.locator('#apiConnectionsBtn').click();
    const mode=page.locator('[data-api-mode]');await mode.waitFor();
    assert.equal(await mode.inputValue(),'tree');
    assert.equal(await page.locator('[data-api-kind="execution"] [data-field="model"]').inputValue(),'tree-model');
    await mode.selectOption('inherit');
    await page.getByText('当前树 API 模式已保存，下次请求生效。',{exact:true}).waitFor();
    assert(await page.locator('[data-api-kind="execution"] [data-field="model"]').isDisabled());
    assert.equal(await page.locator('[data-api-kind="execution"] [data-field="model"]').inputValue(),'chat-b');
    await mode.selectOption('tree');
    await page.getByText('当前树 API 模式已保存，下次请求生效。',{exact:true}).waitFor();
    assert.equal(await page.locator('[data-api-kind="execution"] [data-field="model"]').inputValue(),'tree-model');
    assert.equal(await page.locator('[data-api-kind="execution"] [data-field="apiKey"]').inputValue(),'');
    await page.locator('[data-api-scope]').selectOption('global');
    await page.locator('[data-api-kind="execution"] [data-field="model"]').waitFor();
  });
  await t.test('new settings UI detects an old project backend instead of displaying empty or fake effort choices', async () => {
    const legacyPuts = [];
    const legacyResponse = async route => {
      if (route.request().method() === 'PUT') legacyPuts.push(route.request().postDataJSON());
      const response = await route.fetch();
      const payload = await response.json();
      for (const connection of Object.values(payload.connections || {})) {
        delete connection.reasoningOptions;
        delete connection.reasoningEffort;
        delete connection.plannerReasoningEffort;
        delete connection.reviewReasoningEffort;
      }
      await route.fulfill({ response, json: payload });
    };
    await page.route(/\/api\/api-connections(?:\?|$)/, legacyResponse);
    await page.route(/\/api\/api-connections\/models(?:\?|$)/, legacyResponse);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('[data-api-close]').click();
    await page.locator('#topbarMoreBtn').click();
    await page.locator('#apiConnectionsBtn').click();
    await page.locator('[data-api-scope]').selectOption('global');
    const worker = page.locator('[data-api-kind="execution"] [data-field="reasoningEffort"]');
    await worker.waitFor();
    assert.equal(await worker.isDisabled(), true, 'legacy servers cannot save reasoning settings');
    for (const field of ['plannerReasoningEffort', 'reviewReasoningEffort']) {
      assert.equal(await page.locator(`[data-api-kind="execution"] [data-field="${field}"]`).isDisabled(), true);
    }
    assert.equal(await worker.locator('option').count(), 1, 'explain missing capability instead of an empty select');
    assert.match(await worker.textContent(), /更新项目服务/);
    assert.match(await page.locator('.apiConnectionsDialog').textContent(), /任务结束后/);
    await page.locator('[data-api-kind="execution"] [data-api-save]').click();
    await page.getByText('配置已保存，模型列表已更新。请选择需要的模型；选择后自动保存。', { exact: true }).waitFor();
    assert.equal(await worker.isDisabled(), true, 'save completion must not re-enable unsupported controls');
    assert(legacyPuts.length);
    for (const put of legacyPuts) {
      assert(!Object.keys(put.connections.execution).some(key => /reasoning/i.test(key)), 'do not claim unsupported settings were saved');
    }
    await page.unroute(/\/api\/api-connections(?:\?|$)/);
    await page.unroute(/\/api\/api-connections\/models(?:\?|$)/);
    await page.locator('[data-api-close]').click();
    await page.locator('#topbarMoreBtn').click();
    await page.locator('#apiConnectionsBtn').click();
    await page.locator('[data-api-scope]').selectOption('global');
    await worker.waitFor();
    assert.equal(await worker.isEnabled(), true, 'reopening after backend update recovers normally');
    assert.equal(await worker.locator('option').count(), 8);
  });
});
