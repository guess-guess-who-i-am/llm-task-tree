import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTaskTreeAgentTools} from './task-tree-agent-tools.js';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('MCP desktop navigation retains a pending warning when target revision is unavailable', async () => {
  const source = await readFile(new URL('../scripts/mcp-server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function runtimeNavigationUrl(');
  const fn = source.slice(start, source.indexOf('\n}', start) + 2);
  const context = vm.createContext({URL, HOST:'127.0.0.1'});
  vm.runInContext(fn, context);
  const url = new URL(context.runtimeNavigationUrl({port:5453, updatePending:true, desiredRevision:null}, 'method'));
  assert.equal(url.searchParams.get('runtimeUpdatePending'), '1');
  assert.equal(url.searchParams.get('tree'), 'method');
});

test('MCP start inspects a reused legacy server and reports pending without replacing it', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'mcp-runtime-refresh-'));
  let tools;
  let probes = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/project');
    probes++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({root:cwd, name:'legacy fixture', pid:42}));
  });
  t.after(async () => {
    await tools?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(cwd, {recursive:true, force:true});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await writeFile(path.join(cwd, '.task-tree-port'), String(port));
  await writeFile(path.join(cwd, 'task-tree.md'), '# LLM Task Graph\n');
  tools = await createTaskTreeAgentTools({cwd});
  const inspected = await tools.call('task_tree_server', {action:'status'});
  assert.equal(inspected.port, port);
  assert.equal(inspected.updatePending, true);
  assert.match(inspected.updateWarning, /旧版/);
  const result = await tools.call('task_tree_server', {action:'start'});
  assert.equal(result.port, port);
  assert.equal(result.startedNow, false);
  assert.equal(result.updatePending, true);
  assert.match(result.desiredRevision, /^[a-f0-9]{64}$/);
  assert.match(result.updateWarning, /旧版/);
  assert.ok(probes >= 2, 'reuse must pass through runtime validation, not just root validation');
});

test('MCP desktop and embedded consumers cannot silently discard a stale stamped runtime', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'mcp-runtime-consumers-'));
  let tools;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/project') res.end(JSON.stringify({root:cwd, runtimeRevision:'old-stamped-build', pid:42}));
    else if (req.url.startsWith('/api/flow-script')) res.end(JSON.stringify({blocks:[]}));
    else res.end('{}');
  });
  t.after(async () => {
    await tools?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(cwd, {recursive:true, force:true});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await writeFile(path.join(cwd, '.task-tree-port'), String(port));
  await writeFile(path.join(cwd, 'task-tree.md'), '# LLM Task Graph\n');
  // Prevent a real desktop launch while exercising the actual MCP entry point.
  const bin = path.join(cwd, 'bin');
  await mkdir(bin);
  for (const command of ['open', 'xdg-open']) await writeFile(path.join(bin, command), '#!/bin/sh\nexit 0\n', {mode:0o755});
  tools = await createTaskTreeAgentTools({cwd, environment:{PATH:bin}});
  const projectResponse = await tools.call('task_tree_api', {method:'GET', path:'/api/project'});
  const project = JSON.parse(projectResponse.body);
  assert.equal(project.updatePending, true, 'the widget consumes body, not the outer tool envelope');
  assert.equal(project.runtimeRevision, 'old-stamped-build');
  assert.match(project.desiredRevision, /^[a-f0-9]{64}$/);
  const opened = await tools.call('task_tree_server', {action:'open'});
  assert.equal(new URL(opened.url).searchParams.get('expectedRuntimeRevision'), project.desiredRevision);
  const widget = await tools.call('task_tree_open', {tree:'method'});
  const caption = widget.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  assert.match(caption, /expectedRuntimeRevision=/);
  assert.match(caption, /旧版/);
  assert.match(caption, /tree=method/);
  const flow = await tools.call('task_tree_flow_write', {action:'drift'});
  assert.equal(flow.updatePending, true, 'ordinary API-backed tools must not silently hide stale execution');
  assert.match(flow.updateWarning, /旧版/);
  const [apiCall, localCall] = await Promise.all([
    tools.call('task_tree_flow_write', {action:'drift'}), tools.call('task_tree_flow_status')
  ]);
  assert.equal(apiCall.updatePending, true);
  assert.equal(localCall.updatePending, undefined, 'overlapping file-only calls cannot inherit another request runtime receipt');
});
