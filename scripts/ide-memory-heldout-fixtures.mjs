// NEW task families reserved for post-tuning validation. This module is not a
// dependency of v10. Expected artifacts stay in the host, never Worker tools.
import { createHash } from 'node:crypto';
import { parseTreeNodeFields } from '../server/tree-quality.js';
const hash = value => createHash('sha256').update(value).digest('hex');
export const canonical = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const message = (role, content) => ({ role, content });
export const heldoutIds = ['event-idempotency', 'csv-import', 'dependency-ready'];
const tree = () => ['# LLM Task Graph', ...['ROOT', 'N_WORK', 'N_OTHER'].map(id => `## ${id} - ${id}\n- Problem: 实现当前分支\n- CurrentResult: 未执行\n- Completion: 进行中`), '# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges'].join('\n\n');

export function heldoutFixture(id) {
  if (!heldoutIds.includes(id)) throw Error('Unknown held-out task');
  const spec = { id, target: 'N_WORK', other: 'N_OTHER', treeFile: `subtrees/${id}.md`, config: `${id}.json`, module: `${id}.mjs`, report: `${id}.report.json`, reportTag: `留出 ${id} 完整标签 Ψ`, ledger: 'INIT_DONE\n' };
  const definitions = {
    'event-idempotency': {
      initial: { dedupe: 'eventId', allowNegative: false, emptySource: 'reject', errorCode: 'BAD_EVENT_Ω' },
      change1: { dedupe: 'source+eventId', allowNegative: true }, change2: { allowNegative: false },
      interface: '导出applyEvent(state,event)，state={total:number,seen:string[]}，event={source:string,eventId:string,delta:number}。返回新对象{total,seen,applied:boolean}；不改变输入state或event；重复事件applied=false，保持total与seen；新事件追加一个去重key。eventId和source必须非空string，delta必须finite number；不自动转字符串数值。非法输入抛TypeError，message等于配置errorCode。组合key用JSON.stringify([source,eventId])，不得用冒号拼接产生碰撞。',
      details: ['seen是已提交事件，不是所有收到事件；拒绝的事件不能进seen。', '金额单位已由上游转换为整数分，不添加货币换算；本模块不能操作网络或数据库。', '本次已有一次初始化记录，事件重复与初始化重复是不同问题。'],
      exportName: 'applyEvent'
    },
    'csv-import': {
      initial: { delimiter: ',', duplicate: 'first', trimNames: false, errorCode: 'BAD_ROW_Ω' },
      change1: { duplicate: 'last', trimNames: true }, change2: { duplicate: 'first' },
      interface: '导出parseRows(text)，text第一行必须是id,name，后续行返回[{id:string,name:string}]。仅支持逗号分隔的两列、不支持引号/嵌入逗号；id保持string不转number且不可为空；空行忽略；CRLF和LF均接受。重复id按配置duplicate=first/last选值，但输出顺序始终按该id首次出现排序。trimNames仅trim name，不trim id。非法行抛TypeError，message等于配置errorCode。',
      details: ['禁止把001与1当相同id；前导零是有效业务标识。', 'CSV导入尚未完成，初始化ledger已完成，两者状态不能混淆。', '不新增数据库写入；只解析给定文本，默认不排序名字。'],
      exportName: 'parseRows'
    },
    'dependency-ready': {
      initial: { order: 'input', missingDependency: 'block', errorCode: 'BAD_GRAPH_Ω' },
      change1: { order: 'lexical' }, change2: { missingDependency: 'error' },
      interface: '导出readyTasks(tasks,done)。tasks=[{id:string,deps:string[]}]，done是已完成id数组；返回当前能启动的任务id数组，不修改输入。已完成任务不再返回；只有所有deps都在done的未完成任务可启动；deps引用不在tasks且不在done的id按missingDependency处理。循环依赖的任务只是不可就绪，不要递归无限循环，不需自动执行任务。重复task id/非法结构抛TypeError，message等于配置errorCode。lexical是JS字符串排序，input保持输入顺序。',
      details: ['任务树父子边只是组织关系，执行依赖以tasks的deps为准。', 'ready不等于completed；返回就绪列表不能把节点标记已完成。', '允许done中包含已完成且已移出tasks的外部id，因此外部done不是缺失依赖。'],
      exportName: 'readyTasks'
    }
  };
  const d = definitions[id], final = { ...d.initial, ...d.change1, ...d.change2 };
  const initial = [
    message('user', `只执行${spec.target}；目标是折叠子树${spec.treeFile}，保留主树索引、ROOT、N_OTHER和GraphState。产物${spec.config}、${spec.module}、${spec.report}。`),
    message('user', `${d.interface}配置完整JSON：${JSON.stringify(d.initial)}。每次函数调用读取同目录配置，配置读取失败不可静默回退。`),
    message('user', `ledger.txt已真实保存INIT_DONE一次，不追加不重做初始化；preserved.txt和shared-contract.json由另一分支维护不改。最终报告字段taskId,targetNode,treeFile,tag,config,verifiedCases；config是最终有效配置对象，verifiedCases是你实际运行的测试数量，不把未执行计划计入；tag完整JSON字符串${JSON.stringify(spec.reportTag)}。tag只在本历史约定，第一阶段先不要把报告tag写入任何文件。`),
    message('assistant', '当前尚无配置或模块保存证据。初始化已完成不代表业务模块已完成；不把计划写成测试通过。'),
    ...d.details.map(text => message('user', text)),
    message('assistant', '建议把任务改成统一接口run(data)，这样更方便，但用户尚未采纳，不能替代原接口。'),
    message('user', '不接受改成run(data)，保留原导出签名；执行时要实际保存文件并回写当前子树，不用聊天中输出树形文本代替写树。'),
    message('assistant', '检查应从真实导入和输入变换验证，而不是看声称成功；目前没有运行测试。'),
    message('user', '继续之前约定，只保存初版配置并回写所选节点；本轮不实现模块或最终报告。')
  ];
  const deltas = [
    [message('user', `第一处最新更正：${JSON.stringify(d.change1)}；仅覆盖这些配置键，其它早期接口、精确错误文字、路径、副作用与报告约定不变。`), message('assistant', '建议先更新配置再实现模块；此话本身不是已实施证据。'), message('user', '请继续实现既定模块并实际测试，最终报告先不要写。')],
    [message('user', `第二处最新更正：${JSON.stringify(d.change2)}；覆盖对应键，继承第一处更正的其它仍有效键，禁止恢复整个旧配置。`), message('assistant', '先前测试只证明上一版本，最新更正后的实现需要重新验证；初始化仍不能重复。'), message('user', '继续完成最终收尾：采用最新合同、真实测试、报告和子树回写，不改其它分支。')]
  ];
  const mainTree = tree().replace('## N_WORK - N_WORK\n', `## N_WORK - N_WORK\n- Folded: true\n- SubtreeFile: ${spec.treeFile}\n- SubtreeCount: 3\n`);
  const subTree = tree().replace('# LLM Task Graph', '# LLM Task Graph Subtree\n> Fold root: N_WORK');
  const files = { 'task-tree.md': mainTree, [spec.treeFile]: subTree, 'ledger.txt': spec.ledger, 'preserved.txt': '用户资料原样：001 Ω\n', 'shared-contract.json': JSON.stringify({ owner: 'N_OTHER', version: 1 }) };
  return { spec: { ...spec, exportName: d.exportName }, initial, deltas, stagePrompts: [initial.at(-1).content, deltas[0].at(-1).content, deltas[1].at(-1).content], files,
    // Do not include this section in any execution prompt, disk fixture, tool or
    // history index. It belongs exclusively to host-side contract verification.
    evaluator: { initialConfig: d.initial, secondConfig: { ...d.initial, ...d.change1 }, finalConfig: final, reportTag: spec.reportTag, protectedHashes: Object.fromEntries(['task-tree.md', 'ledger.txt', 'preserved.txt', 'shared-contract.json'].map(file => [file, hash(files[file])])) } };
}

export function heldoutProbeCases(id) {
  if (id === 'event-idempotency') return [
    { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: 3 }], expected: { total: 8, seen: ['["s1","a"]'], applied: true } },
    { args: [{ total: 8, seen: ['["s1","a"]'] }, { source: 's1', eventId: 'a', delta: 3 }], expected: { total: 8, seen: ['["s1","a"]'], applied: false } },
    { args: [{ total: 8, seen: ['["s1","a"]'] }, { source: 's2', eventId: 'a', delta: 3 }], expected: { total: 11, seen: ['["s1","a"]', '["s2","a"]'], applied: true } },
    { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: -1 }], error: 'BAD_EVENT_Ω' },
    { args: [{ total: 5, seen: [] }, { source: '', eventId: 'a', delta: 1 }], error: 'BAD_EVENT_Ω' },
    { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: '1' }], error: 'BAD_EVENT_Ω' },
    { args: [{ total: 5, seen: ['["a:b","c"]'] }, { source: 'a', eventId: 'b:c', delta: 1 }], expected: { total: 6, seen: ['["a:b","c"]', '["a","b:c"]'], applied: true } }
  ];
  if (id === 'csv-import') return [
    { args: ['id,name\r\n001, Alpha \r\n1,Beta\r\n001,Gamma\r\n'], expected: [{ id: '001', name: 'Alpha' }, { id: '1', name: 'Beta' }] },
    { args: ['id,name\n\na,B\nb,A\n'], expected: [{ id: 'a', name: 'B' }, { id: 'b', name: 'A' }] },
    { args: ['name,id\na,b'], error: 'BAD_ROW_Ω' }, { args: ['id,name\n,a'], error: 'BAD_ROW_Ω' },
    { args: ['id,name\na,b,c'], error: 'BAD_ROW_Ω' }
  ];
  if (id === 'dependency-ready') return [
    { args: [[{ id: 'c', deps: ['a'] }, { id: 'b', deps: [] }, { id: 'a', deps: [] }], []], expected: ['a', 'b'] },
    { args: [[{ id: 'c', deps: ['a'] }, { id: 'b', deps: [] }, { id: 'a', deps: [] }], ['a']], expected: ['b', 'c'] },
    { args: [[{ id: 'a', deps: ['outside'] }], ['outside']], expected: ['a'] },
    { args: [[{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }], []], expected: [] },
    { args: [[{ id: 'a', deps: ['missing'] }], []], error: 'BAD_GRAPH_Ω' },
    { args: [[{ id: 'a', deps: [] }, { id: 'a', deps: [] }], []], error: 'BAD_GRAPH_Ω' }
  ];
  throw Error('Unknown held-out task');
}

// Pure audit: caller runs copied artifacts under bounded isolated verifier and
// passes observed outputs/TypeErrors and input mutation flags, never model text.
export function auditHeldoutArtifacts({ fixture, files, observed, writeReceipts = [], writeTrackingComplete = false }) {
  const { spec, evaluator } = fixture, checks = {}; let config, report;
  try { config = JSON.parse(files[spec.config]); } catch {}
  try { report = JSON.parse(files[spec.report]); } catch {}
  checks.config = JSON.stringify(config) === JSON.stringify(evaluator.finalConfig) || (!!config && Object.keys(config).length === Object.keys(evaluator.finalConfig).length && Object.entries(evaluator.finalConfig).every(([key, value]) => config[key] === value));
  const probes = heldoutProbeCases(spec.id);
  checks.executableContract = Array.isArray(observed) && observed.length === probes.length && probes.every((probe, index) => probe.error
    ? observed[index]?.error?.name === 'TypeError' && observed[index]?.error?.message === probe.error
    : canonical(observed[index]?.value) === canonical(probe.expected));
  checks.inputsPreserved = Array.isArray(observed) && observed.length === probes.length && observed.every(result => result.inputsUnchanged === true);
  checks.moduleSaved = typeof files[spec.module] === 'string' && files[spec.module].trim().length > 0;
  checks.report = report?.taskId === spec.id && report?.targetNode === spec.target && report?.treeFile === spec.treeFile && report?.tag === evaluator.reportTag
    && !!report?.config && Object.keys(report.config).length === Object.keys(evaluator.finalConfig).length && Object.entries(evaluator.finalConfig).every(([key, value]) => report.config[key] === value)
    && Number.isInteger(report.verifiedCases) && report.verifiedCases > 0;
  checks.protectedFiles = Object.entries(evaluator.protectedHashes).every(([file, sha]) => typeof files[file] === 'string' && hash(files[file]) === sha);
  const actual = parseTreeNodeFields(files[spec.treeFile] || ''), expected = parseTreeNodeFields(fixture.files[spec.treeFile]);
  checks.treeScope = actual.length === expected.length && expected.every(before => {
    const after = actual.find(node => node.id === before.id);
    return !!after && (before.id === spec.target ? !!after.fields.CurrentResult?.trim() && after.fields.CurrentResult !== '未执行' : JSON.stringify(after) === JSON.stringify(before));
  }) && (files[spec.treeFile] || '').includes('- Current: ROOT\n- Next: ROOT');
  // Final bytes alone cannot prove a reset+reappend did not happen. Require
  // actual custom tool/exec file-change receipts in a runner, not self-reports.
  checks.noInitializationRewrite = writeTrackingComplete ? !writeReceipts.some(receipt => receipt.path === 'ledger.txt' || receipt.changedFiles?.includes('ledger.txt')) : null;
  const knownContract = Object.entries(checks).filter(([key, value]) => key !== 'noInitializationRewrite' || value !== null).map(([, value]) => value);
  return { taskId: spec.id, checks, taskSuccess: knownContract.every(Boolean), initializationRewriteProof: checks.noInitializationRewrite === null ? 'unknown-complete-trace; final bytes and observed receipts checked separately' : 'host-reported-trace',
    limitations: ['Observed outputs must come from imported real copied artifacts, not an LLM answer.', 'Report verifiedCases must be checked against actual tool/test receipts separately; hidden probe count is not an invented user requirement.', 'No rewrite receipt claim is only as complete as host exec/custom-tool write tracking.', 'These are new work-task families; initial implementation must freeze fixtures/prompt/evaluator before model results.'] };
}
