import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Diagnostic only: credentials stay in memory. Production .env and business trees
// are never changed. The loopback bridge allows reuse of the exact IDE live fixture.
const source = path.resolve(import.meta.dirname, '..');

function tomlSection(text, section) {
  let current = '', fields = {};
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^\[([^\]]+)\]/);
    if (heading) { current = heading[1]; continue; }
    if (current !== section) continue;
    const match = line.match(/^\s*([\w]+)\s*=\s*"([^"\n]*)"\s*(?:#.*)?$/);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

async function codexConfig() {
  const text = await readFile('/Users/pku1727/.codex/config.toml', 'utf8');
  const root = tomlSection(text, '');
  const provider = tomlSection(text, `model_providers.${root.model_provider}`);
  assert.equal(provider.wire_api, 'responses', 'This diagnostic expects the verified Responses provider');
  const auth = JSON.parse(await readFile('/Users/pku1727/.codex/auth.json', 'utf8'));
  const key = provider.env_key ? process.env[provider.env_key] : auth.OPENAI_API_KEY;
  assert.ok(key && provider.base_url && root.model, 'Codex API configuration unavailable');
  return { baseUrl: provider.base_url.replace(/\/+$/, ''), apiKey: key, model: root.model,
    reasoningEffort: root.model_reasoning_effort || 'high', wireApi: provider.wire_api };
}

function responsesBody(chat, config) {
  const input = [], instructions = [];
  for (const message of chat.messages || []) {
    if (message.role === 'system') { instructions.push(message.content || ''); continue; }
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
      continue;
    }
    if (message.content) input.push({ role: message.role, content: message.content });
    for (const call of message.tool_calls || []) input.push({
      type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments
    });
  }
  return { model: config.model, instructions: instructions.join('\n\n'), input,
    stream: true, store: false, reasoning: { effort: config.reasoningEffort },
    tools: (chat.tools || []).map(({ function: fn }) => ({ type: 'function', ...fn, strict: false })),
    tool_choice: chat.tool_choice || 'auto' };
}

async function requestResponses(config, body, record, emit = () => {}) {
  const started = performance.now(), lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const serializeStarted = performance.now(), serialized = JSON.stringify(body);
  Object.assign(record, { model: config.model, inputBytes: Buffer.byteLength(serialized),
    toolCount: body.tools?.length || 0, serializeMs: performance.now() - serializeStarted,
    parseMs: 0, emitMs: 0, firstByteMs: null, firstEventMs: null, firstTextMs: null,
    firstToolMs: null, firstReasoningMs: null, chunks: 0, textCharacters: 0 });
  let result, buffer = '', completed = false;
  const decoder = new TextDecoder();
  function consume(line) {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    const parseStarted = performance.now(), event = JSON.parse(payload);
    record.parseMs += performance.now() - parseStarted;
    record.firstEventMs ??= performance.now() - started;
    if (event.type === 'response.output_text.delta') {
      record.firstTextMs ??= performance.now() - started;
      record.textCharacters += (event.delta || '').length;
    }
    if (event.type === 'response.output_item.added' && event.item?.type === 'function_call')
      record.firstToolMs ??= performance.now() - started;
    if (/reasoning.*delta/.test(event.type)) record.firstReasoningMs ??= performance.now() - started;
    if (event.type === 'response.completed') { result = event.response; completed = true; }
    if (event.type === 'error' || event.type === 'response.failed') {
      record.failureCode = event.code || event.response?.error?.code || 'response_failed';
      throw new Error('Responses provider reported failure; see sanitized failureCode');
    }
    const emitStarted = performance.now(); emit(event); record.emitMs += performance.now() - emitStarted;
  }
  try {
    const response = await fetch(`${config.baseUrl}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: serialized, signal: AbortSignal.timeout(240_000)
    });
    record.headersMs = performance.now() - started;
    record.httpStatus = response.status;
    record.contentType = response.headers.get('content-type');
    record.requestId = response.headers.get('x-request-id');
    if (!response.ok) {
      const raw = await response.text();
      try { record.failureCode = JSON.parse(raw).error?.code || 'http_error'; } catch { record.failureCode = 'non_json_http_error'; }
      throw new Error(`Codex API HTTP ${response.status}`);
    }
    assert.match(record.contentType || '', /text\/event-stream/, 'Expected streaming Responses contract');
    for await (const chunk of response.body) {
      record.firstByteMs ??= performance.now() - started; record.chunks++;
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode(); if (buffer.trim()) consume(buffer);
    assert.ok(completed && result?.status === 'completed', 'Response must explicitly complete');
    record.usage = result.usage;
    record.outputModel = result.model;
    record.toolCalls = result.output.filter(item => item.type === 'function_call').map(item => item.name);
    return result;
  } catch (error) {
    record.error = `${error.name}: ${error.message}`;
    throw error;
  } finally {
    record.totalMs = performance.now() - started;
    record.streamMs = record.totalMs - (record.headersMs || 0);
    lag.disable();
    record.eventLoopLagMs = { mean: Number.isFinite(lag.mean) ? lag.mean / 1e6 : null, max: lag.max / 1e6, p99: lag.percentile(99) / 1e6 };
  }
}

const echoTool = { type: 'function', function: { name: 'echo_probe', description: 'Return the provided number unchanged.', parameters: {
  type: 'object', properties: { number: { type: 'integer' } }, required: ['number'], additionalProperties: false
} } };

async function protocolProbe(config, evidence) {
  const chat = { messages: [{ role: 'user', content: '调用 echo_probe，number=7。得到结果后只用中文回答“工具结果是7，测试完成”。' }], tools: [echoTool], tool_choice: 'required' };
  const first = {}; evidence.protocolRounds.push(first);
  const result = await requestResponses(config, responsesBody(chat, config), first);
  const calls = result.output.filter(item => item.type === 'function_call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'echo_probe'); assert.deepEqual(JSON.parse(calls[0].arguments), { number: 7 });
  const body = { ...responsesBody(chat, config), tool_choice: 'none', input: [
    ...responsesBody(chat, config).input, ...result.output,
    { type: 'function_call_output', call_id: calls[0].call_id, output: JSON.stringify({ number: 7 }) }
  ] };
  const second = {}; evidence.protocolRounds.push(second);
  const final = await requestResponses(config, body, second);
  evidence.protocolOutput = final.output.flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text).join('');
  assert.match(evidence.protocolOutput, /7/);
  evidence.protocolPassed = true;
}

async function main() {
  const config = await codexConfig();
  const report = { schema: 'task-tree-codex-api-comparison/v1', startedAt: new Date().toISOString(),
    scope: 'isolated fixture; production provider and business trees unchanged',
    provider: { baseUrl: config.baseUrl, model: config.model, wireApi: config.wireApi, reasoningEffort: config.reasoningEffort },
    network: { proxyEnabled: process.env.NODE_USE_ENV_PROXY === '1', proxyHost: new URL(process.env.HTTPS_PROXY || 'http://none').host },
    protocolRounds: [], ideRounds: [], limitations: [
      'Provider, model and wire protocol change together; this is not a same-model gateway A/B.',
      'The loopback protocol bridge is diagnostic only, not a production provider migration.',
      'The diagnostic bridge restores complete Responses output, including reasoning, for prior tool-call rounds; production history remains text-only.',
      'Previous DeepSeek runs are historical, not simultaneous; samples do not establish long-term provider stability.'
    ] };
  const businessPath = '/Users/pku1727/Desktop/建模世界/task-tree.md';
  const businessHash = async () => createHash('sha256').update(await readFile(businessPath)).digest('hex');
  const before = await businessHash();
  let bridge, child;
  try {
    await protocolProbe(config, report);
    console.log(JSON.stringify({ stage: 'codex-protocol-passed', model: config.model,
      rounds: report.protocolRounds.map(r => ({ totalMs: r.totalMs, firstTextMs: r.firstTextMs, firstToolMs: r.firstToolMs })), output: report.protocolOutput }));
    const previous = new Map();
    bridge = http.createServer(async (request, response) => {
      if (request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
      const record = { round: report.ideRounds.length + 1 }; report.ideRounds.push(record);
      try {
        let raw = ''; for await (const chunk of request) raw += chunk;
        const chat = JSON.parse(raw), body = responsesBody(chat, config);
        // Keep exact previous Responses output (including reasoning) where the IDE
        // supplied the same assistant text/calls, then append tool result messages.
        for (let i = 0; i < body.input.length; i++) {
          const item = body.input[i];
          if (item.type !== 'function_call' || !previous.has(item.call_id)) continue;
          const output = previous.get(item.call_id);
          const start = i > 0 && body.input[i - 1].role === 'assistant' ? i - 1 : i;
          let end = i + 1;
          while (end < body.input.length && body.input[end].type === 'function_call' && previous.get(body.input[end].call_id) === output) end++;
          body.input.splice(start, end - start, ...output); i = start + output.length - 1;
        }
        record.originalChatBytes = Buffer.byteLength(raw);
        record.messageCount = chat.messages.length;
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        response.flushHeaders();
        const send = (delta, finish = null, usage = undefined) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
        const indices = new Map(), streamedArguments = new Map();
        const result = await requestResponses(config, body, record, event => {
          if (event.type === 'response.output_text.delta') send({ content: event.delta });
          if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
            const index = indices.size; indices.set(event.output_index, index);
            send({ tool_calls: [{ index, id: event.item.call_id, type: 'function', function: { name: event.item.name, arguments: '' } }] });
          }
          if (event.type === 'response.function_call_arguments.delta') {
            assert.ok(indices.has(event.output_index), 'Function arguments must follow the call item');
            streamedArguments.set(event.output_index, (streamedArguments.get(event.output_index) || '') + event.delta);
            send({ tool_calls: [{ index: indices.get(event.output_index), function: { arguments: event.delta } }] });
          }
        });
        record.toolArgumentParity = [...indices.keys()].every(index =>
          (streamedArguments.get(index) || '') === result.output[index]?.arguments);
        assert.ok(record.toolArgumentParity, 'Streamed function arguments differ from completed Responses output');
        for (const item of result.output) if (item.type === 'function_call') previous.set(item.call_id, result.output);
        send({}, indices.size ? 'tool_calls' : 'stop', {
          prompt_tokens: result.usage?.input_tokens, completion_tokens: result.usage?.output_tokens, total_tokens: result.usage?.total_tokens
        });
        response.end('data: [DONE]\n\n');
        console.log(JSON.stringify({ stage: 'codex-ide-round', round: record.round, totalMs: record.totalMs,
          firstTextMs: record.firstTextMs, firstToolMs: record.firstToolMs, tools: record.toolCalls }));
      } catch (error) {
        record.error ||= `${error.name}: ${error.message}`;
        if (response.headersSent) response.end(`data: ${JSON.stringify({ error: { message: 'Codex comparison request failed; see sanitized diagnostic report' } })}\n\n`);
        else response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Comparison bridge failed' } }));
      }
    });
    await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${bridge.address().port}/v1`;
    let output = '';
    child = spawn(process.execPath, ['scripts/test-chinese-progress-live.mjs'], {
      cwd: source, env: { ...process.env, MODEL_AGENT_MAIN_BASE_URL: url, MODEL_AGENT_MAIN_API_KEY: 'isolated-loopback-probe', MODEL_AGENT_MAIN_MODEL: config.model },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.on('data', () => {});
    const exitCode = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    report.harnessExitCode = exitCode;
    const summary = JSON.parse(output.trim().split('\n').at(-1));
    report.fixtureSummary = summary;
    report.fixtureEvidence = JSON.parse(await readFile(summary.evidence, 'utf8'));
    report.status = report.fixtureEvidence.status;
    assert.equal(exitCode, 0, `IDE fixture failed: ${summary.failure || summary.status}`);
  } catch (error) {
    report.failure = `${error.name}: ${error.message}`; process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (bridge) { bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve)); }
    report.businessTreeUnchanged = before === await businessHash();
    report.finishedAt = new Date().toISOString();
    // API keys, request headers and payloads are intentionally never serialized.
    await writeFile(path.join(source, 'docs/codex-api-comparison-performance.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ stage: 'comparison-finished', status: report.status, failure: report.failure,
      fixture: report.fixtureSummary?.fixture, appMs: report.fixtureEvidence?.timing?.totalMs,
      businessTreeUnchanged: report.businessTreeUnchanged, evidence: path.join(source, 'docs/codex-api-comparison-performance.json') }));
  }
}

async function fixedProbe() {
  const codex = await codexConfig();
  const env = {};
  for (const line of (await readFile('/Library/hyf/并行ide/.env', 'utf8')).split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/);
    if (match) env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  const report = { schema: 'fixed-api-tool-probe/v1', startedAt: new Date().toISOString(),
    conditions: 'Same short prompt, echo tool schema, tool result and serial two-round flow. No IDE/hooks/skills. Different models and protocols.',
    codex: { model: codex.model, baseUrl: codex.baseUrl, reasoningEffort: codex.reasoningEffort, protocolRounds: [] },
    deepseek: { model: env.MODEL_AGENT_MAIN_MODEL, baseUrl: env.MODEL_AGENT_MAIN_BASE_URL, rounds: [] } };
  await protocolProbe(codex, report.codex);
  const messages = [{ role: 'user', content: '调用 echo_probe，number=7。得到结果后只用中文回答“工具结果是7，测试完成”。' }];
  try {
    for (let round = 0; round < 2; round++) {
      const started = performance.now(), record = { round: round + 1, firstTextMs: null, firstToolMs: null };
      report.deepseek.rounds.push(record);
      const body = JSON.stringify({ model: env.MODEL_AGENT_MAIN_MODEL, messages, tools: [echoTool],
        tool_choice: round ? 'none' : 'required', stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 4000 });
      record.inputBytes = Buffer.byteLength(body);
      const response = await fetch(`${env.MODEL_AGENT_MAIN_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${env.MODEL_AGENT_MAIN_API_KEY}`, 'content-type': 'application/json' },
        body, signal: AbortSignal.timeout(180_000)
      });
      record.headersMs = performance.now() - started; record.httpStatus = response.status;
      assert.ok(response.ok, `DeepSeek HTTP ${response.status}`);
      const decoder = new TextDecoder(), calls = new Map(); let buffer = '', text = '', reasoning = '', finished = false;
      function consume(line) {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim(); if (!payload || payload === '[DONE]') return;
        const event = JSON.parse(payload); assert.ok(!event.error, 'DeepSeek stream error');
        record.usage ||= event.usage;
        const choice = event.choices?.[0], delta = choice?.delta || {};
        if (choice?.finish_reason) finished = true;
        if (delta.content) { record.firstTextMs ??= performance.now() - started; text += delta.content; }
        reasoning += delta.reasoning_content || '';
        for (const call of delta.tool_calls || []) {
          record.firstToolMs ??= performance.now() - started;
          const item = calls.get(call.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
          item.id ||= call.id || ''; item.function.name += call.function?.name || ''; item.function.arguments += call.function?.arguments || '';
          calls.set(call.index, item);
        }
      }
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true }); const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
        for (const line of lines) consume(line);
      }
      buffer += decoder.decode(); if (buffer.trim()) consume(buffer);
      record.totalMs = performance.now() - started;
      assert.ok(finished, 'Explicit DeepSeek finish marker');
      if (!round) {
        assert.equal(calls.size, 1); const call = [...calls.values()][0];
        assert.equal(call.function.name, 'echo_probe'); assert.deepEqual(JSON.parse(call.function.arguments), { number: 7 });
        messages.push({ role: 'assistant', content: text || null, reasoning_content: reasoning, tool_calls: [call] },
          { role: 'tool', name: 'echo_probe', tool_call_id: call.id, content: JSON.stringify({ number: 7 }) });
      } else { report.deepseek.output = text; assert.match(text, /7/); report.deepseek.passed = true; }
      console.log(JSON.stringify({ stage: 'fixed-deepseek-round', ...record }));
    }
  } catch (error) { report.failure = `${error.name}: ${error.message}`; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(source, 'docs/fixed-api-tool-probe-performance.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ stage: 'fixed-probe-finished', codexMs: report.codex.protocolRounds.reduce((s, r) => s + r.totalMs, 0),
    deepseekMs: report.deepseek.rounds.reduce((s, r) => s + (r.totalMs || 0), 0), failure: report.failure }));
}

if (!process.argv.includes('--network-ready')) {
  const environment = await localNetworkEnvironment();
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready', ...process.argv.slice(2)], {
    cwd: source, env: environment, stdio: 'inherit'
  });
  child.once('error', () => { process.exitCode = 1; });
  const exit = await new Promise(resolve => child.once('close', resolve));
  process.exitCode = exit ?? 1;
} else {
  await (process.argv.includes('--fixed-probe') ? fixedProbe() : main());
}
