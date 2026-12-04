// History cost is dominated by one thing: every tool receipt ever produced is
// re-sent on every later round, even when nothing refers to it again. Real runs
// show input growing ~3.5k tokens per round and 63-66% of all billed tokens
// being that re-sent history.
//
// The fix cannot be "drop old messages": that would discard the user's actual
// requirements and the evidence a branch must still deliver against. It also
// cannot rewrite messages from the middle, because every rewrite invalidates
// the provider's cached prompt prefix and costs more than it saves.
//
// So this only elides the *body* of a tool receipt that is (a) older than a
// recent window, (b) not the source of any later reference, and (c) already
// summarised by a compact placeholder the model can still read. Elided bodies
// remain retrievable by tool-call id, so no evidence is lost, only its
// repeated transmission.
const ELIDED = Symbol('elidedObservation');

// Elision is only safe when the body can be re-obtained from its real source.
// A file read can be re-read from its path. A command's output is saved by the
// output store when it was large, and its archived paths are named here. A
// receipt whose source is unknown is left intact rather than guessed at.
const RECOVERABLE = {
  read_file: 'path', read_files: 'path', read_document: 'path', skills_read: 'path',
  task_tree_read: 'path', task_tree_node: 'nodeId', task_tree_summary: 'tree',
  exec_command: 'archivedOutput', exec_commands: 'archivedOutput', parallel_commands: 'archivedOutput',
  web_search: 'query', web_search_batch: 'query', fetch_url: 'url'
};

export function isElidedObservation(message) {
  return Boolean(message && message[ELIDED]);
}

function parseContent(message) {
  try { return JSON.parse(message.content); } catch { return null; }
}

// Identity of the underlying source, not of the call. Two reads of the same
// path are one source; they differ only in when they happened.
function sourceKey(message, parsed) {
  const kind = RECOVERABLE[message.name];
  if (!kind) return '';
  if (kind === 'path' && typeof parsed?.path === 'string' && parsed.path) return `path:${parsed.path}`;
  if (kind === 'url' && typeof parsed?.url === 'string' && parsed.url) return `url:${parsed.url}`;
  if (kind === 'nodeId' && typeof parsed?.nodeId === 'string') return `node:${parsed.nodeId}`;
  if (kind === 'tree') return `tree:${message.taskId || 'default'}`;
  if (kind === 'archivedOutput' && parsed?.archivedOutput?.stdoutPath) return `out:${parsed.archivedOutput.stdoutPath}`;
  if (kind === 'query' && typeof parsed?.query === 'string') return `q:${parsed.query}`;
  return '';
}

// How the model gets this same body back, stated precisely. Never "unavailable".
function recoveryHint(message, parsed) {
  const kind = RECOVERABLE[message.name];
  if (kind === 'path' && typeof parsed?.path === 'string' && parsed.path)
    return `重新读取 ${parsed.path} 即可得到同样内容（可用 read_file 指定 offset/limit 只取需要的窗口）。`;
  if (kind === 'url' && typeof parsed?.url === 'string' && parsed.url)
    return `重新 fetch_url(${parsed.url}) 可得到同样内容；大页面的完整正文保存在 source.textPath。`;
  if (kind === 'archivedOutput' && parsed?.archivedOutput?.stdoutPath)
    return `完整输出保存在 ${parsed.archivedOutput.stdoutPath}（stderr：${parsed.archivedOutput.stderrPath || '无'}），按需定向检索。`;
  if (kind === 'nodeId' && typeof parsed?.nodeId === 'string')
    return `用 task_tree_node(${parsed.nodeId}) 重新读取该节点；当前树是最新版本。`;
  if (kind === 'query' && typeof parsed?.query === 'string')
    return `用相同关键词重新检索即可复现；不要重复调用同一检索来获取同一结果。`;
  return '结果正文已省略；需要时按相同参数重新执行本工具。';
}

// A placeholder must keep every fact the executor's own rules rely on: which
// call it was, whether it failed, and how to get the body back. It must never
// read as "the tool was not run" or "the result was empty".
function placeholderFor(message, parsed) {
  const failed = parsed && (parsed.ok === false || parsed.error || parsed.isError
    || parsed.hookBlocked || parsed.timedOut
    || (Number.isInteger(parsed.exitCode) && parsed.exitCode !== 0));
  return JSON.stringify({
    toolCallId: message.tool_call_id,
    toolName: message.name || '',
    observationElided: true,
    ...(failed ? { failed: true } : {}),
    ...(Number.isInteger(parsed?.exitCode) ? { exitCode: parsed.exitCode } : {}),
    ...(typeof parsed?.path === 'string' ? { path: parsed.path } : {}),
    guidance: `本次 ${message.name || '工具'} 确实执行过，结果正文因控制重复发送而省略。${recoveryHint(message, parsed)} 不要因省略而重跑同一操作。`
  });
}

// Keeps the newest `keepRecent` tool receipts intact, elides the bodies of older
// eligible ones. Messages are replaced in place with equal-length arrays so the
// conversation prefix stays stable; elision is monotonic, so a receipt is never
// re-expanded and the cached prefix is not invalidated on later rounds.
export function boundToolReceiptHistory(messages, {
  keepRecent = 24,
  minBytes = 2048,
  enabled = true
} = {}) {
  if (!enabled || !Array.isArray(messages) || !messages.length) return { messages, elided: 0, savedBytes: 0 };
  // Index every tool receipt and every id anything still refers to. A receipt a
  // later message cites must stay intact or the reference dangles.
  // The projection emits three reference shapes: a bare id string
  // ("identicalReceipt":"call-1"), and object forms whose toolCallId names the
  // anchor ("contentReference":{...,"toolCallId":"call-1"}). Eliding an anchor
  // that any of them names would leave a dangling pointer, so all three count.
  const referenced = new Set();
  for (const message of messages) {
    if (typeof message?.content !== 'string') continue;
    if (!/identicalReceipt|contentReference|outputReference|toolCallId|tool_call_id/.test(message.content)) continue;
    for (const match of message.content.matchAll(/"(?:identicalReceipt|contentReference|outputReference|toolCallId|tool_call_id)"\s*:\s*"([^"]+)"/g))
      referenced.add(match[1]);
  }
  const toolPositions = [];
  messages.forEach((message, index) => { if (message?.role === 'tool' && message.tool_call_id) toolPositions.push(index); });
  if (toolPositions.length <= keepRecent) return { messages, elided: 0, savedBytes: 0 };

  // The model must never end up with zero readable copies of a source it is
  // told to consult periodically. Re-reading the same file every few rounds is
  // a deliberate memory aid, so the newest copy of each source always stays
  // intact regardless of where it sits in the retention window.
  const newestBySource = new Map(), copiesBySource = new Map();
  messages.forEach((message, index) => {
    if (message?.role !== 'tool' || !message.tool_call_id) return;
    if (!(message.name in RECOVERABLE)) return;
    const parsed = parseContent(message);
    const key = sourceKey(message, parsed);
    if (!key) return;
    newestBySource.set(key, index);
    copiesBySource.set(key, (copiesBySource.get(key) || 0) + 1);
  });

  const cutoff = toolPositions.length - keepRecent;
  const replacements = new Map();
  let elided = 0, savedBytes = 0;
  for (let i = 0; i < cutoff; i += 1) {
    const index = toolPositions[i];
    const message = messages[index];
    if (!(message.name in RECOVERABLE)) continue;
    if (isElidedObservation(message)) continue;
    if (referenced.has(message.tool_call_id)) continue;
    const bytes = Buffer.byteLength(message.content);
    if (bytes < minBytes) continue;
    const parsed = parseContent(message);
    // A body whose source cannot be named would be silently lost. Leave it.
    if (!parsed) continue;
    // When a source was read more than once — the periodic re-read that keeps
    // the model from forgetting — the newest copy stays readable. A source read
    // exactly once is still elided: its path is named and one read is cheap.
    const key = sourceKey(message, parsed);
    if (key && (copiesBySource.get(key) || 0) > 1 && newestBySource.get(key) === index) continue;
    const content = placeholderFor(message, parsed);
    if (Buffer.byteLength(content) >= bytes) continue;
    const replacement = { ...message, content };
    Object.defineProperty(replacement, ELIDED, { value: true, enumerable: false });
    replacements.set(index, replacement);
    elided += 1;
    savedBytes += bytes - Buffer.byteLength(content);
  }
  if (!replacements.size) return { messages, elided: 0, savedBytes: 0 };
  const next = messages.map((message, index) => replacements.get(index) || message);
  return { messages: next, elided, savedBytes };
}
