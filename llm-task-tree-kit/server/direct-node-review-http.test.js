import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDirectNodeWorkspace } from './direct-node-workspace.js';
import { startDeepSeekTurn } from './deepseek-run.js';
import { createAgentRuntime } from './agent-runtime.js';
import {readRequestText} from './test-request-body.js';

test('HTTP read-only reviewers retain global Hook, full Skill and real verification while handing repairs back to execution', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project'), codexHome = path.join(root, 'codex');
  await mkdir(projectRoot); await mkdir(path.join(codexHome, 'skills', 'review-demo'), { recursive: true });
  await writeFile(path.join(projectRoot, 'task-tree.md'), '# LLM Task Graph\n## ROOT - HTTP 验收\n- Problem: 返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(codexHome, 'AGENTS.md'), 'GLOBAL_REVIEW_RULE');
  const skill = '---\nname: review-demo\ndescription: reviewer fixture\n---\nFULL_SKILL_BODY\n';
  await writeFile(path.join(codexHome, 'skills/review-demo/SKILL.md'), skill);
  const hook = path.join(root, 'hook.mjs'), hookLog = path.join(root, 'hooks.jsonl');
  await writeFile(hook, `import {appendFile} from 'node:fs/promises';let s='';for await(const c of process.stdin)s+=c;let i=JSON.parse(s);await appendFile(${JSON.stringify(hookLog)},JSON.stringify({event:i.hook_event_name,session:i.session_id})+'\\n');console.log(JSON.stringify({additionalContext:'GLOBAL_REVIEW_HOOK_'+i.hook_event_name}));`);
  await writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop'].map(event => [event, [{ hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}` }] }]])) }));
  const bodies = [], providerErrors = [];
  const provider = http.createServer(async (req, res) => {
    try {
      const raw=await readRequestText(req);
      const body = JSON.parse(raw); bodies.push(body);
      assert.match(body.messages[0].content, /GLOBAL_REVIEW_RULE/);
      assert.match(JSON.stringify(body.messages),/开工前源码基线/,'review and repair provider must receive source baseline');
      assert.match(body.messages[0].content, /GLOBAL_REVIEW_HOOK_UserPromptSubmit/);
      assert.ok(body.messages.some(m=>typeof m.content==='string'&&m.content.includes('WIRE_CONTRACT_RETURN_42')),'every review and execution repair must receive the same planner contract');
      assert.equal(body.response_format, undefined);
      const call = (name, args) => ({ content: null, tool_calls: [{ id: `call-${bodies.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      const checking = body.tools.some(tool => tool.function.name === 'completion_review_submit');
      let message;
      if (checking) {
        assert.ok(body.tools.some(tool => tool.function.name === 'skills_read'));
        assert.ok(body.tools.some(tool => tool.function.name === 'completion_review_verify'));
        assert.ok(!body.tools.some(tool => ['exec_command','exec_commands','task_tree_write','write_file'].includes(tool.function.name)), 'review cannot edit even through ordinary shell');
        if (!body.messages.some(m => m.role === 'tool' && m.name === 'skills_read')) message = call('skills_read', { name: 'review-demo' });
        else if (!body.messages.some(m => m.role === 'tool' && m.name === 'completion_review_verify')) {
          assert.ok(body.messages.some(m => m.role === 'tool' && m.content.includes('FULL_SKILL_BODY')));
          const program = "import f from './result.mjs';if(typeof f()!=='number')throw Error('wrong type');console.log('verified'+f());";
          message = call('completion_review_verify', { command: `${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(program)}`, yieldMs: 30000, testWorkspace: false });
        } else {
          const verification=JSON.parse(body.messages.findLast(m => m.name === 'completion_review_verify').content);
          assert.equal(verification.exitCode,0,JSON.stringify(verification));
          const passed=verification.stdout.includes('verified42');
          assert.ok(passed||verification.stdout.includes('verified0'));
          message = call('completion_review_submit', { verdict: passed?'pass':'failed', reason: passed?'执行阶段已修复，独立只读验证通过':'实际返回0，退回执行阶段修复', evidence: [passed?'verified42':'verified0'],
            ...(!passed?{issues:[{id:'return-value',problem:'result.mjs实际返回0，必须返回数值42',files:['result.mjs'],acceptanceCriteria:'实际执行得到数值42'}]}:{}),dependencyScope:{complete:false,files:[]} });
        }
      } else {
        assert.ok(JSON.stringify(body.messages).includes('实际返回0'),'the previous execution stage must receive the actual rejection');
        if(body.tools.some(tool=>tool.function.name==='task_tree_inspect_first')
          &&!body.tools.some(tool=>tool.function.name==='exec_command'))
          message=call('read_file',{path:'result.mjs'});
        else if (body.tool_choice === 'required' && body.tools.some(tool => tool.function.name === 'task_tree_continue_single'))
          message = call('task_tree_continue_single',{category:'tiny_mechanical',scope:'只修复result.mjs的同步返回值',evidence:['只读验收已经实际验证返回0而非42'],reason:'只需修复一个同步返回值，没有独立的大型修复成果',nextCheckpoint:'保留已有文件并将返回值修为42'});
        else if (!body.messages.some(m => m.role === 'tool' && m.name === 'exec_command')) {
          assert.ok(body.tools.some(tool => tool.function.name === 'exec_command'));
          const program="import {readFile,writeFile} from 'node:fs/promises';if(await readFile('preserved.txt','utf8')!=='已有成果，不重做')throw Error('lost artifact');await writeFile('result.mjs','export default () => 42;\\n');let f=(await import('./result.mjs')).default;if(f()!==42)throw Error('wrong');console.log('execution-repaired42');";
          message=call('exec_command',{command:`${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(program)}`});
        } else {
          assert.ok(body.messages.some(m=>m.role==='tool'&&m.content.includes('execution-repaired42')));
          message=call('structured_result_submit',{event:'completed',evidence:'执行阶段保留已有成果并修复返回值，命令实际验证42，交回只读验收'});
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
    } catch (error) { if(process.env.REVIEW_HTTP_TRACE)console.error(error); providerErrors.push(error.message); res.writeHead(400); res.end(error.message); }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => provider.close(resolve)));
  let reviews = 0, repairs = 0;
  const start = options => {
    return startDeepSeekTurn({ ...options, environment: { ...options.environment, CODEX_HOME: codexHome,
      TASK_TREE_GLOBAL_ENV_FILE: path.join(root, 'nonexistent.env'), MODEL_AGENT_MAIN_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      MODEL_AGENT_MAIN_API_KEY: 'fixture', MODEL_AGENT_MAIN_MODEL: 'fixture', MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '' },
      runtimeFactory: opts => createAgentRuntime({ ...opts, homeDir: root }) });
  };
  const executor = createDirectNodeWorkspace({ projectRoot, reviewTurn: options => {reviews++;return start(options);}, repairTurn: options => {
    repairs++;
    assert.equal(options.completionReview,undefined);
    assert.equal(options.threadId,'original-execution-thread');
    return start(options);
  } });
  const state = await executor.prepare('http-review');
  await writeFile(path.join(state.workerPath, 'result.mjs'), 'export default () => 0;\n');
  await writeFile(path.join(state.workerPath,'preserved.txt'),'已有成果，不重做');
  const receipt = await executor.finish(state, { nodeId: 'ROOT', objective: 'result.mjs 返回42，不修改任务树', sharedContract:'WIRE_CONTRACT_RETURN_42：默认同步函数返回数值42；不是字符串。', status: 'completed',threadId:'original-execution-thread' });
  assert.deepEqual(providerErrors,[]);
  assert.equal(reviews, 2); assert.equal(repairs, 1);
  assert.deepEqual(receipt.review.evidence, ['verified42']);
  assert.equal(await readFile(path.join(projectRoot, 'result.mjs'), 'utf8'), 'export default () => 42;\n');
  assert.equal(await readFile(path.join(projectRoot,'preserved.txt'),'utf8'),'已有成果，不重做');
  const hooks = (await readFile(hookLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(hooks.map(h => h.event), Array.from({length:3},()=>['SessionStart', 'UserPromptSubmit', 'Stop']).flat());
  assert.equal(new Set(hooks.map(h => h.session)).size, 3);
  const diagnosticRoot=path.join(projectRoot,'.task-tree-diagnostics');
  const files=await readdir(diagnosticRoot);
  assert.ok(files.some(f=>f.startsWith('turn-')),'review model records belong to the live project, not its disposable candidate');
  assert.ok(files.some(f=>f.startsWith('review-')));
  const trace=(await Promise.all(files.map(f=>readFile(path.join(diagnosticRoot,f),'utf8')))).join('');
  const events=trace.trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e=>e.operation==='review.dependencies.validate'&&e.status==='completed'));
  assert.ok(events.some(e=>e.event==='model/round-completed'));
  assert.ok(!receipt.appliedFiles.some(f=>f.startsWith('.task-tree-diagnostics/')));
  assert.doesNotMatch(trace,/GLOBAL_REVIEW_RULE|FULL_SKILL_BODY|sha256|contextSha256/);
});
