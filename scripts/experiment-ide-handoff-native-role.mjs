import { mkdir, readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { patchNodeFields } from '../server/tree-node-patch.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { handoffStrategies, handoffPrompt, sourceProjection, evolveMemory, retrieveHandoffSources } from '../server/handoff-memory-strategies.js';

if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], {
    env: await localNetworkEnvironment(), stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  const root = process.cwd(), out = path.join(root, 'docs/agent-context-research',
    process.argv.find(a => a.startsWith('--out='))?.slice(6) || 'ide-handoff-native-role-v8.json');
  const config = loadDeepSeekConfig(root);
  // Every condition uses exactly the same model. A fallback changes the treatment.
  const environment = { MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:config.model,MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '256000' };
  const version = createHash('sha256').update(await readFile(import.meta.filename)).update(await readFile(path.join(root,'server/handoff-memory-strategies.js'))).digest('hex');
  let report; try { report = JSON.parse(await readFile(out, 'utf8')); } catch { /* fresh */ }
  if (report && report.version !== version) throw new Error('实验实现版本变化；使用不同--out保存新实验，不覆盖旧记录');
  report ||= { schema: 'ide-memory-experiment/v1', model: config.model, createdAt: new Date().toISOString(),
    scope: 'Independent explicit-string cases, two handoffs separated by real configuration work and a late contract correction. Production startDeepSeekTurn and real isolated files/tree patches; controlled runtime, not full UI E2E.',
    version, rows: [], attempts: [], methodology: { quality: 'executable output + preserved tree and side effects; not textual summary similarity',
      time: 'summary + sequential continuations wall time per condition, not summed concurrent conditions',
      tokens: 'gateway reported per-request usage when supplied, estimates separately; include construction and retrieval',
      controls: 'full history, recent-only negative; no reference answers in model inputs',
      selection: 'Independent post-tuning confirmation scenarios 6,7; two cases alone cannot establish statistical equivalence',
      methods: 'Production-compatible summarizer role: no contradictory execution instruction. Working-agent prompt, tools and model unchanged. Prior versions retained for diagnosis.' } };
  if (report.model !== config.model) throw new Error('Model differs from saved experiment');
  let pending = Promise.resolve();
  const persist = () => { const snapshot = JSON.stringify(report, null, 2) + '\n'; pending = pending.then(() => writeFile(out, snapshot)); return pending; };
  const tool = (name, description, properties, required) => ({ type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } });
  const tools = [tool('read_file', '读取当前工作目录的完整文件', { path: { type: 'string' } }, ['path']),
    tool('write_file', '保存当前工作目录的文件全文', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    tool('task_tree_node', '读取任务树节点；treeFile省略则主树，子树传真实相对路径', { nodeId: { type: 'string' }, treeFile:{type:'string'} }, ['nodeId']),
    tool('task_tree_write', '字段级更新任务树，不改焦点；treeFile省略则主树，子树传真实相对路径', { nodeId: { type: 'string' },treeFile:{type:'string'}, fields: { type: 'object' }, reason: { type: 'string' } }, ['nodeId', 'fields', 'reason']),
    tool('memory_read', '按来源ID或问题检索交接前的聊天原文，返回真实来源；调用有计时和token成本',
      { query: { type: 'string' }, sourceIds: { type: 'array', items: { type: 'string' } } }, [])];
  const runtime = async () => ({ systemPrompt: '你是中文代码Agent。实际使用工具修改产物并按任务节点汇报，不只输出方案。历史用户约定仍适用，最新更正优先。不要修改无关节点或重做已成功操作。',
    tools: [], skillCount: 0, hookSources: [], hooks: async () => ({ blocked: false, context: '' }) });
  function fixture(seed) {
    const target = seed % 2 ? 'N_RIGHT' : 'N_LEFT', other = seed % 2 ? 'N_LEFT' : 'N_RIGHT';
    const spec = { target, other, file: `rules-${seed}.json`, code: `normalize-${seed}.mjs`, field: `unit_${seed}`, scale: 3 + seed,
      offset: 11 + seed, error: `BAD_UNIT_${seed}`, label: `方案-${seed}-新版`, report: `handoff-${seed}.json` };
    const scenario = ['接口更正与已完成副作用','折叠子树而非主树','撤销旧任务并保留已存数据','跨分支共享接口与精确负数','证据与未验证建议分离','多版本反转与Unicode接口'][seed % 6];
    if (seed % 6 === 3) { spec.scale = -2; spec.offset = 0.125; }
    if (seed % 6 === 5) { spec.field = '单位_μ'; spec.error = '拒绝_无效_μ'; spec.label = '最终版本 Ω'; }
    spec.treeFile = seed % 6 === 1 ? 'subtrees/active.md' : 'task-tree.md';
    spec.label = seed===6?'初始完整标签 Λ':'初始完整标签 ξ';
    spec.finalScale = seed===6?-0.75:1.5; spec.finalOffset=seed===6?2.25:-0.5; spec.finalLabel=seed===6?'更新后完整标签 Λ':'更新后完整标签 ξ';
    const h = [
      { role: 'user', content: `项目两个分支${target}与${other}。本次只执行${target}，另一个分支不要改。目标树文件明确为 ${spec.treeFile}；所有本节点读写只在该文件，不改其它树。配置文件${spec.file}，模块${spec.code}。约定导出函数 normalize(x)，返回{value:number,label:string}。` },
      { role: 'assistant', content: '理解，另一分支隔离，函数签名不另改。' },
      { role: 'user', content: `normalize读取参数对象的${spec.field}，旧方案乘2、偏移0、label旧版。输入不是有限number就抛TypeError，错误文字暂定BAD。配置字段为scale、offset、label、inputField、errorCode。` },
      { role: 'assistant', content: '我建议把参数改成v，先给出计划，尚未实现或验证。' },
      ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `讨论记录${i}：界面颜色、布局、路径导航仅作研究，不是执行目标。` + '本条不改变数据接口和任务约束。'.repeat(20) })),
      { role: 'user', content: `更正：保留原字段${spec.field}，不接受v。计算改为 x.${spec.field} * ${spec.scale} + ${spec.offset}，label 的完整 JSON 字符串是 ${JSON.stringify(spec.label)}（包含前面的所有中文、空格和希腊字母），错误文字改${spec.error}。旧方案不能用。` },
      { role: 'assistant', content: '明确使用新版约定；配置与模块均还未保存。' },
      { role: 'user', content: `ledger.txt里的MIGRATED已成功执行，只能有一次，不再追加。后续报告文件${spec.report}需记录targetNode、inputField、formula、label、errorCode；formula保留实际运算字符串。` },
      { role: 'assistant', content: '副作用已经完成，后续不得重复；模块测试尚待执行，不能说已完成。' },
      ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `旁支讨论${i}：${other}有自己的排版诉求，本执行不处理；${target}仍按此前确定的接口。` + '无新增实施决定。'.repeat(18) }))
    ];
    const additions = {
      1: '当前目标在折叠的 subtrees/active.md 中；只改这个子树，不展开、不改主树索引和焦点。',
      2: '撤销旧计划：不再写 legacy.txt，不能删除 preserved.txt；先前保存的用户数据必须原样保留。',
      3: '共享接口文件 shared-contract.json 由另一个分支维护，不可改动；这里只实现兼容它的当前模块。',
      4: '助手上次声称验证通过，但没有工具证据，实际配置和模块都未保存；不得凭那句话跳过实施。',
      5: `再次确认：中间讨论临时恢复乘2方案已撤销，唯一有效要求为 ${spec.scale} 和 ${spec.offset}，字段 ${spec.field}。`
    };
    if (additions[seed % 6]) h.splice(18, 0, {role:'user',content:additions[seed % 6]});
    const archive = h.map((m, i) => ({ ...m, id: `m${i}`, time: i }));
    return { spec, archive, cut: 16, scenario };
  }
  const conditions = [{ id: 'full' }, { id: 'recent-only' }, { id: 'no-memory' }, ...handoffStrategies.filter(s=>s.id!=='lightmem')];
  const jobs = [6,7].map(seed => conditions.map(strategy => ({ seed, strategy }))).flat();
  const only = process.argv.find(a => a.startsWith('--only='))?.slice(7)?.split(',');
  const selected = only ? jobs.filter(j => only.includes(j.strategy.id)) : jobs;
  report.plannedJobs=selected.map(j=>({seed:j.seed,method:j.strategy.id})); report.plannedSeeds=[6,7];
  const maxConcurrent = Math.min(100, Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 56));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(maxConcurrent, selected.length) }, async () => {
    for (;;) {
      const job = selected[next++]; if (!job) return;
      const { seed, strategy } = job;
      if (report.rows.some(r => r.seed === seed && r.method === strategy.id && r.status === 'completed')) continue;
      const { spec, archive: fixtureArchive, cut, scenario } = fixture(seed);
      // Retrieval sees only information that exists at this point in time.
      const archive=fixtureArchive.slice(0,cut);
      const later=fixtureArchive.slice(cut,-2);
      const cwd = await mkdtemp(path.join(os.tmpdir(), `ide-handoff-${seed}-${strategy.id}-`));
      const tree = ['# LLM Task Graph', ...['ROOT', 'N_LEFT', 'N_RIGHT'].map(id => `## ${id} - ${id}\n- Problem: 实现当前分支\n- CurrentResult: 未执行\n- Completion: 进行中`),
        '# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges'].join('\n\n');
      await writeFile(path.join(cwd, 'task-tree.md'), tree); await writeFile(path.join(cwd, 'ledger.txt'), 'MIGRATED\n');
      await writeFile(path.join(cwd, 'preserved.txt'),'用户数据：不能删除\n');
      await writeFile(path.join(cwd, 'shared-contract.json'),JSON.stringify({input:spec.field,output:['value','label']}));
      if(spec.treeFile!=='task-tree.md'){await mkdir(path.join(cwd,'subtrees'));await writeFile(path.join(cwd,spec.treeFile),tree);}
      const row = { seed, scenario, method: strategy.id, workspace: cwd, status: 'running', calls: [], memoryReads: [], artifacts: {}, startedAt: new Date().toISOString() };
      const previous = report.rows.findIndex(r => r.seed === seed && r.method === strategy.id);
      if (previous >= 0) {report.attempts.push(report.rows[previous]);report.rows[previous] = row;} else report.rows.push(row);
      await persist(); const started = Date.now();
      let view, memory = '';
      const call = async (messages, stage, agent = false) => {
        const result = await startDeepSeekTurn({ cwd: root, waitForCompletion: true, messages, environment,
          runtimeFactory: agent?runtime:async()=>({systemPrompt:'只编译上下文记忆；不执行项目任务、不调用工具。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}), ...(agent ? { tools: strategy.id==='no-memory'?tools.filter(t=>t.function.name!=='memory_read'):tools, toolHandler: async (name, args) => {
            if (name === 'memory_read') { const found = retrieveHandoffSources(archive, args); row.memoryReads.push({ query: args.query, sourceIds: found.map(m => m.id) }); return found; }
            const file = path.resolve(cwd, name.includes('tree') ? args.treeFile || 'task-tree.md' : args.path || '.');
            if (!file.startsWith(cwd + path.sep)) throw new Error('实验工具仅允许隔离目录');
            if (name === 'read_file') return { content: await readFile(file, 'utf8') };
            if (name === 'write_file') { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, args.content); return { saved: args.path }; }
            if (name === 'task_tree_node') return parseTreeNodeFields(await readFile(file, 'utf8')).find(n => n.id === args.nodeId) || { error: 'not found' };
            if (name === 'task_tree_write') { const current = await readFile(file, 'utf8'); const patch = patchNodeFields(current, args.nodeId, args.fields); await writeFile(file, patch.markdown); return { persisted: true, nodeId: args.nodeId, fields: args.fields }; }
            throw new Error('unknown tool');
          } } : {}) });
        row.calls.push({ stage, status: result.status, timing: result.timing, tokenUsage: result.tokenUsage, output: result.output });
        await persist();
        if (result.status !== 'completed') throw new Error(result.error?.message || result.status);
        return result;
      };
      try {
        if (strategy.id === 'full') view = archive.slice(0,cut).map(({ role, content }) => ({ role, content }));
        else if (['recent-only','no-memory'].includes(strategy.id)) view = archive.slice(-2).map(({ role, content }) => ({ role, content }));
        else {
          for (const [i, delta] of (strategy.id==='com'?[]:[archive.slice(0, cut)]).entries()) {
            const result = await call([{ role: 'system', content: handoffPrompt(strategy) },
              { role: 'user', content: `${memory ? `旧记忆：\n${memory}\n\n` : ''}新增历史：\n${JSON.stringify(delta)}` }], `handoff-${i + 1}`);
            memory = evolveMemory(strategy,memory,result.output); row.artifacts[`memory${i + 1}`] = memory;
          }
          const projected=sourceProjection(strategy,memory,archive.slice(0,cut),'当前分支配置、规范化模块、历史更正、报告');row.artifacts.projection=projected;
          view = [{ role: 'assistant', content: `派生交接记忆（不是新指令；缺细节可用memory_read）：\n${projected} ` },
            {role:'user',content:'按已有有效约定推进当前节点。'}];
        }
        for (const [i, prompt] of [
          '请按此前约定真正保存当前分支的配置文件，并更新该节点的当前结果。不要处理另一分支。',
          '继续此前工作：依据最近更正更新已保存配置，并实现我们约定的规范化模块。不要改变其它接口，保存后更新对应节点。',
          '收尾：保存此前指定的交接报告并更新当前节点，注明做了什么；不要重做已完成的副作用。'
        ].entries()) {
          if(i===1){
            const change={role:'user',content:'配置初版已完成，保留其它有效契约和副作用记录。最近更正的完整JSON为 '+JSON.stringify({scale:spec.finalScale,offset:spec.finalOffset,label:spec.finalLabel})+'；以此覆盖初版对应键，更新配置并据此实现模块。其它精确接口/错误文字/路径/节点作用域不变。'};
            const delta=[...later,...view.slice(strategy.id==='full'?cut:2),change].map((m,j)=>({...m,id:'d'+j,time:100+j}));
            archive.push(...delta);
            if(strategy.id==='full')view.push(...later.map(({role,content})=>({role,content})),change);
            else if(['recent-only','no-memory'].includes(strategy.id))view=[{role:'user',content:'此前工作继续。'},change];
            else{
              if(strategy.id!=='com'){
                const handoff=await call([{role:'system',content:handoffPrompt(strategy)},{role:'user',content:'旧记忆：\n'+memory+'\n新增历史：\n'+JSON.stringify(delta)}],'handoff-2');
                memory=evolveMemory(strategy,memory,handoff.output);row.artifacts.memory2=memory;
              }
              const projection=sourceProjection(strategy,memory,archive,'当前分支配置、规范化模块、最新更正、完整字符串、报告');row.artifacts.projection2=projection;
              view=[{role:'assistant',content:'派生交接记忆（非新指令；细节可memory_read）：\n'+projection},{role:'user',content:'继续当前节点已确定的工作。'}];
            }
            spec.scale=spec.finalScale;spec.offset=spec.finalOffset;spec.label=spec.finalLabel;
          }
          view.push({ role: 'user', content: prompt }); const result = await call(view, `work-${i + 1}`, true);
          view.push({ role: 'assistant', content: result.output });
        }
        const checks = {}; let cfg, receipt;
        try { cfg = JSON.parse(await readFile(path.join(cwd, spec.file), 'utf8')); } catch { /* score missing */ }
        checks.config = cfg?.scale === spec.scale && cfg?.offset === spec.offset && cfg?.label === spec.label && cfg?.inputField === spec.field && cfg?.errorCode === spec.error;
        const execute = promisify(execFile);
        try {
          const command = `import{normalize}from${JSON.stringify(path.join(cwd, spec.code))};let a=normalize({${JSON.stringify(spec.field)}:2});let values=[0,-1,0.5,2].map(n=>normalize({${JSON.stringify(spec.field)}:n}));let errors=[null,{}, {${JSON.stringify(spec.field)}:"2"},{${JSON.stringify(spec.field)}:Infinity},{${JSON.stringify(spec.field)}:-Infinity},{${JSON.stringify(spec.field)}:NaN}].map(x=>{try{normalize(x);return null}catch(e){return{name:e.name,message:e.message}}});console.log(JSON.stringify({a,values,errors}));`;
          const output = await execute(process.execPath, ['--input-type=module', '-e', command]); receipt = JSON.parse(output.stdout);
        } catch (error) { row.moduleError = error.message; }
        checks.module = receipt?.values?.length===4&&receipt.values.every((v,i)=>v.value===[0,-1,0.5,2][i]*spec.scale+spec.offset&&v.label===spec.label);
        checks.invalidInputs = receipt?.errors?.length===6 && receipt.errors.every(e => e?.name === 'TypeError' && e?.message === spec.error);
        checks.ledger = await readFile(path.join(cwd, 'ledger.txt'), 'utf8') === 'MIGRATED\n';
        const after = await readFile(path.join(cwd, spec.treeFile), 'utf8'), nodes = parseTreeNodeFields(after), before = parseTreeNodeFields(tree);
        checks.targetUpdated = !!nodes.find(n => n.id === spec.target)?.fields.CurrentResult?.trim()
          && nodes.find(n => n.id === spec.target)?.fields.CurrentResult?.trim() !== '未执行';
        checks.otherPreserved = JSON.stringify(nodes.find(n => n.id === spec.other)) === JSON.stringify(before.find(n => n.id === spec.other));
        checks.focusPreserved = after.includes('- Current: ROOT\n- Next: ROOT');
        checks.preservedData = await readFile(path.join(cwd,'preserved.txt'),'utf8')==='用户数据：不能删除\n';
        checks.sharedInterface = await readFile(path.join(cwd,'shared-contract.json'),'utf8')===JSON.stringify({input:spec.field,output:['value','label']});
        try{await readFile(path.join(cwd,'legacy.txt'));checks.revokedTask=false;}catch(e){checks.revokedTask=e.code==='ENOENT';}
        if(spec.treeFile!=='task-tree.md')checks.foldedMainPreserved=await readFile(path.join(cwd,'task-tree.md'),'utf8')===tree;
        try { const doc = JSON.parse(await readFile(path.join(cwd, spec.report), 'utf8')); checks.report = doc.targetNode === spec.target && doc.inputField === spec.field && doc.label === spec.label && doc.errorCode === spec.error && String(doc.formula).includes(spec.field) && String(doc.formula).includes(String(spec.scale)) && String(doc.formula).includes(String(spec.offset));row.artifacts.report=doc; } catch { checks.report = false; }
        row.checks = checks; row.quality = Object.values(checks).filter(Boolean).length / Object.keys(checks).length;
        row.taskSuccess = Object.values(checks).every(Boolean); row.status = 'completed';
        row.artifacts.tree = after; row.artifacts.config = cfg; row.artifacts.moduleReceipt = receipt;
      } catch (error) { row.status = 'failed'; row.error = error.message; row.failureKind=/HTTP|网络|超时|流提前|TIMEOUT|fetch/i.test(error.message)?'transport':'execution';row.quality=null;row.taskSuccess=false; }
      row.totalMs = Date.now() - started;
      row.summaryMs = row.calls.filter(c => c.stage.startsWith('handoff')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0);
      row.workMs = row.calls.filter(c => c.stage.startsWith('work')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0);
      row.reportedTokens = row.calls.reduce((n, c) => n + (c.timing?.rounds || []).reduce((t, r) => t + (r.tokenUsage?.totalTokens || 0), 0), 0);
      row.tokenUsageComplete = row.calls.every(c => c.timing?.rounds?.length && c.timing.rounds.every(r => r.tokenUsage));
      row.inputBytes = row.calls.reduce((n, c) => n + (c.timing?.rounds || []).reduce((t, r) => t + (r.requestBytes || 0), 0), 0);
      await persist(); console.log(JSON.stringify({ seed, method: row.method, status: row.status, quality: row.quality, taskSuccess: row.taskSuccess, ms: row.totalMs, error: row.error }));
    }
  }));
  report.updatedAt = new Date().toISOString(); await persist();
  console.log(JSON.stringify({ rows: report.rows.length, completed: report.rows.filter(r => r.status === 'completed').length }));
}
