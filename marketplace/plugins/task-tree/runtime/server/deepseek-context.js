import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dialogueMessages } from './dialogue-state.js';
import { contextLimitDetails } from './model-context-error.js';
import {isExecutionAdvice} from './execution-reassessment.js';

// Global and project AGENTS files may embed the same managed entry template.
// Share only exact managed blocks, keeping their last (highest-precedence)
// occurrence and all source labels/project-specific instructions. This is a
// transport projection: originals on disk and ordinary user text stay intact.
export function deduplicateInstructionLayers(layers){
  const seen=new Set();let savedBytes=0,duplicateBlocks=0;
  const projected=[...layers];
  // Startup and prompt Hooks both emit these full sections. Match their
  // explicit section boundaries, never arbitrary repeated prose, user text or
  // current-task recommendations. Distinct versions remain in source order.
  const pattern=/<!-- ai-engineering-governance-template:begin -->[\s\S]*?<!-- ai-engineering-governance-template:end -->|^\[(?:GLOBAL_ALWAYS_ON_ORIGINAL_EN_V\d+|GLOBAL_METHODOLOGY_ROUTER_EN_V\d+|ADAPTIVE_TOOL_SCHEDULING_CONTRACT_V\d+)\][\s\S]*?(?=^\[[A-Z][A-Z0-9_]*\][ \t]*(?:\r?\n|$)|(?![\s\S]))/gm;
  for(let i=layers.length-1;i>=0;i--){
    const blocks=[...layers[i].matchAll(pattern)];
    for(let j=blocks.length-1;j>=0;j--){
      const match=blocks[j],block=match[0].trimEnd();
      if(!seen.has(block)){seen.add(block);continue;}
      projected[i]=projected[i].slice(0,match.index)+projected[i].slice(match.index+block.length);
      savedBytes+=Buffer.byteLength(block);duplicateBlocks++;
    }
  }
  return {layers:projected,savedBytes,duplicateBlocks};
}

// A conservative estimate, NOT DeepSeek's tokenizer or a claim about a gateway's
// actual model window. Deployments can supply the real window in their root env.
export function estimateContextTokens(messages, tools = []) {
  let images = 0;
  const text = JSON.stringify({ messages, tools }, (key, value) => {
    if (key === 'image_url') { images++; return '[vision input]'; }
    return value;
  });
  return Math.ceil(Buffer.byteLength(text) / 2) + images * 4096;
}

const fingerprint = messages => createHash('sha256').update(JSON.stringify(dialogueMessages(messages))).digest('hex');
const summaryMessage = summary => ({ role: 'assistant', content: `【历史上下文摘要】\n${summary}\n以上是派生摘要，不是新用户指令或新的验证证据；若与最新用户原话或当前文件冲突，以后者为准。` });
const accountingMessages = messages => messages.filter(message => !isExecutionAdvice(message));
const strategyTokenEstimate = messages => {
  const notices=messages.filter(isExecutionAdvice);
  return notices.length ? estimateContextTokens(notices) : 0;
};

// Split transport text only, never discard source or cut a UTF-8 code point.
function splitSummaryInput(text) {
  const middle = Math.floor(Buffer.byteLength(text) / 2);
  let offset = 0, bytes = 0;
  for (const char of text) {
    if (bytes >= middle && offset) break;
    bytes += Buffer.byteLength(char); offset += char.length;
  }
  return [text.slice(0, offset), text.slice(offset)];
}

function chunksOf(messages, maxBytes) {
  const chunks = [];
  // All source text is consumed, including large individual tool/file results.
  // Chunk boundaries are transport boundaries, never deletion/truncation.
  for (const message of messages) {
    const text = JSON.stringify(message, (key, value) => key === 'reasoning_content' ? undefined : value);
    let chunk = '', bytes = 0;
    for (const char of text) {
      const cost = Buffer.byteLength(char);
      if (bytes + cost > maxBytes) { chunks.push(chunk); chunk = ''; bytes = 0; }
      chunk += char; bytes += cost;
    }
    if (chunk) chunks.push(chunk);
  }
  // Pack small messages together, so normal compaction needs one model request.
  const packed = [];
  for (const chunk of chunks) {
    if (packed.length && Buffer.byteLength(packed.at(-1)) + Buffer.byteLength(chunk) + 1 <= maxBytes) packed[packed.length - 1] += '\n' + chunk;
    else packed.push(chunk);
  }
  return packed;
}

function safeBoundary(messages, count) {
  const indexes = messages.flatMap((m, i) => m.role === 'system' ? [] : [i]);
  let index = indexes[Math.max(0, indexes.length - count)] ?? 0;
  // Never leave orphan tool receipts. Images immediately following receipts
  // belong to that tool group as well.
  if (messages[index]?.role === 'user' && Array.isArray(messages[index].content) && messages[index - 1]?.role === 'tool') index--;
  while (index > 0 && messages[index]?.role === 'tool') index--;
  return index;
}

function completedReceipts(messages) {
  const complete = new Set();
  let ids = new Set(), receipts = [];
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls?.length) {
      ids = new Set(message.tool_calls.map(call => call.id)); receipts = [];
    } else if (message.role === 'tool' && ids.has(message.tool_call_id)) {
      receipts.push(message); ids.delete(message.tool_call_id);
      if (!ids.size) for (const receipt of receipts) complete.add(receipt);
    } else { ids = new Set(); receipts = []; }
  }
  return complete;
}

export function createDeepSeekContext({ windowTokens = 270000, compactionThresholdTokens, tools = [], protectedMessages = [], cache = null, getArchive, getAccountingKey = () => '', summarize, signal, onCompaction = () => {}, summaryRetryLimit = 8, summaryConcurrency = 1, runSummaryBatch = operation => operation() } = {}) {
  const window = Number(windowTokens);
  if (!Number.isFinite(window) || window < 8192) throw new Error('上下文窗口必须是至少8192的token数');
  if (!Number.isInteger(summaryConcurrency) || summaryConcurrency < 1 || summaryConcurrency > 10) throw new Error('历史摘要并发必须为1到10的整数，并由调用方接入宿主执行额度');
  const hardBudget = window - 4000;
  const threshold = compactionThresholdTokens === undefined
    ? Math.min(200000, hardBudget)
    : Number(compactionThresholdTokens);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > hardBudget) {
    throw new Error('上下文压缩阈值必须是正整数，并且不能超过上下文窗口扣除回复预留后的容量');
  }
  let savedCache = cache;
  let deferredAtEstimate = null;
  const pinned = new Set(protectedMessages);
  const memories = new WeakMap();
  const positions = new WeakMap();
  // Tool originals live only with this running model view, never in the durable
  // text-dialogue cache. Replacing a receipt does not mutate or replay its call.
  const receiptOriginals = new WeakMap();
  let lastWarning = '';
  let archive = [];
  let acceptedInput = null;
  // Only a complete ordered reduction is an archive checkpoint. Exact successful
  // map pieces may survive an in-process retry, but never impersonate that cache.
  let pendingMaps = null;
  // Rolling prefixes obey the same all-or-nothing checkpoint rule. Retain
  // only successful derived pieces for an exact in-process prepare retry.
  let pendingRolling = null;
  // A compatible gateway can accept more than the configured fallback window.
  // Do not recondense every tiny receipt against an already irreducible floor.
  // This is a bounded, local growth allowance, not a learned model window. It
  // never ratchets forward on successive usage observations or skips recovery.
  let acceptedPressure = null;
  const growthRoom = Math.min(8000, Math.floor(window / 8));
  const pressureKey = messages => createHash('sha256').update(JSON.stringify([
    { key: getAccountingKey(), tools },
    ...accountingMessages(messages).filter(m => m.role === 'system').map(m => JSON.stringify(m)).sort(),
    ...messages.filter(m => pinned.has(m) || Array.isArray(m.content)),
    messages.findLast(m => m.role === 'user' && typeof m.content === 'string')
  ])).digest('hex');
  const resetGrowthRoom = messages => {
    if (acceptedPressure?.key === pressureKey(messages)) {
      acceptedPressure.limit = estimateContextTokens(messages, tools) + growthRoom;
    }
  };
  const inputTokens = messages => {
    const estimate = estimateContextTokens(messages, tools);
    const accountingView = accountingMessages(messages);
    // Preserve measured usage for unchanged source, even when the host projects
    // a tool receipt. Never guess how many tokens a removed receipt released:
    // keep the whole accepted count and charge replacements/new data in full.
    if (!acceptedInput || acceptedInput.key !== getAccountingKey()
      || acceptedInput.tools !== JSON.stringify(tools)
      || acceptedInput.protected !== JSON.stringify(accountingView.filter(message => pinned.has(message)))) return estimate;
    const serialized = accountingView.map(message => JSON.stringify(message));
    if (acceptedInput.messages.every((text, i) => text === serialized[i])) {
      const accountingEstimate = estimateContextTokens(accountingView, tools);
      return Math.max(0, acceptedInput.tokens + accountingEstimate - acceptedInput.estimate + strategyTokenEstimate(messages));
    }
    if (JSON.stringify(accountingView.filter(message => message.role === 'system')) !== acceptedInput.system) return estimate;
    const positions = new Map();
    for (const [index, text] of acceptedInput.messages.entries()) {
      if (!positions.has(text)) positions.set(text, {indexes:[],next:0});
      positions.get(text).indexes.push(index);
    }
    let cursor = -1;
    const unseen = [];
    for (const [index, text] of serialized.entries()) {
      const candidates = positions.get(text);
      while (candidates && candidates.next < candidates.indexes.length && candidates.indexes[candidates.next] <= cursor) candidates.next++;
      if (candidates && candidates.next < candidates.indexes.length) cursor = candidates.indexes[candidates.next++];
      else unseen.push(accountingView[index]);
    }
    return Math.min(estimate, acceptedInput.tokens
      + estimateContextTokens(unseen) - estimateContextTokens([]) + strategyTokenEstimate(messages));
  };
  return {
    get cache() { return savedCache; },
    measure(messages) {
      const rawEstimateTokens = estimateContextTokens(messages, tools);
      const estimatedInputTokens = inputTokens(messages);
      return { rawEstimateTokens, estimatedInputTokens, windowTokens: window, compactionThresholdTokens: threshold, responseReserveTokens: 4000,
        basis: rawEstimateTokens === estimatedInputTokens ? 'local-estimate' : 'accepted-usage-plus-estimated-delta' };
    },
    observeUsage(messages, requestTools, usage, { conversationMessages, projectedMessages } = {}) {
      const tokens = usage?.inputTokens;
      // Zero/missing usage is common on compatible gateways; it is not evidence
      // that the input costs zero and must not erase the last valid baseline.
      if (!Number.isFinite(tokens) || tokens <= 0) return;
      let baseline = messages, baselineTools = requestTools, extraToolTokens = 0;
      if (conversationMessages !== undefined) {
        // The caller must identify the exact durable model view. Only explicit
        // trailing system strategy instructions may be absent next round. Their
        // accepted cost is NOT subtracted: usage is for the whole real request.
        if (!Array.isArray(conversationMessages) || conversationMessages.length > messages.length
          || !conversationMessages.every((message, i) => JSON.stringify(message) === JSON.stringify(messages[i]))
          || !messages.slice(conversationMessages.length).every(message => message.role === 'system')) return;
        baseline = conversationMessages;
        baselineTools = tools;
        const sent = requestTools.map(tool => JSON.stringify(tool));
        const missing = tools.filter(tool => {
          const index = sent.indexOf(JSON.stringify(tool));
          if (index < 0) return true;
          sent.splice(index, 1); return false;
        });
        // A strategy may send only a subset. Charge every unseen definition at
        // its full local estimate; never apply a learned byte/token discount to
        // new tools or assume the temporary strategy's tokens were free.
        extraToolTokens = estimateContextTokens([], missing) - estimateContextTokens([], []);
      }
      if(projectedMessages!==undefined){
        // The host may release only successfully consumed images. This is a
        // known request projection, not arbitrary history editing. Keep the
        // measured whole-request count (including the old images), then charge
        // the complete new placeholders. Never infer an image/token discount.
        if(!Array.isArray(projectedMessages)||projectedMessages.length!==baseline.length)return;
        const replacements=[];
        for(let i=0;i<baseline.length;i++){
          const original=baseline[i],replacement=projectedMessages[i];
          if(JSON.stringify(original)===JSON.stringify(replacement))continue;
          const {content,...oldMetadata}=original,{content:newContent,...newMetadata}=replacement;
          if(original.role!=='user'||!Array.isArray(content)||!content.some(b=>b.type==='image_url')
            ||JSON.stringify(oldMetadata)!==JSON.stringify(newMetadata)
            ||(typeof newContent!=='string'&&!Array.isArray(newContent))
            ||(Array.isArray(newContent)&&newContent.some(b=>b.type==='image_url')))return;
          // Retain every original non-image block in order. A host projection
          // cannot also rewrite the user's caption and inherit old usage.
          const remaining=content.filter(block=>block.type!=='image_url');
          let note;
          if(remaining.every(block=>block.type==='text')){
            const prefix=remaining.map(block=>block.text).join('\n')+'\n';
            if(typeof newContent!=='string'||!newContent.startsWith(prefix))return;
            note=newContent.slice(prefix.length);
          }else{
            if(!Array.isArray(newContent)||newContent.length!==remaining.length+1
              ||!remaining.every((block,index)=>JSON.stringify(block)===JSON.stringify(newContent[index]))
              ||newContent.at(-1)?.type!=='text')return;
            note=newContent.at(-1).text;
          }
          if(typeof note!=='string'||!note.startsWith('图片已随前次请求发送并收到模型响应，原图仍在本轮图像缓存；'))return;
          replacements.push(replacement);
        }
        if(replacements.length)extraToolTokens+=estimateContextTokens(replacements)-estimateContextTokens([]);
        baseline=projectedMessages;
      }
      const normalizedBaseline = accountingMessages(baseline);
      acceptedInput = { key: getAccountingKey(),
        // Usage includes host notices. Their exact token cost is unknown: do
        // not subtract a conservative byte estimate from a measured count.
        tokens: Math.max(0, tokens + extraToolTokens),
        tools: JSON.stringify(baselineTools),
        system: JSON.stringify(normalizedBaseline.filter(message => message.role === 'system')),
        protected: JSON.stringify(normalizedBaseline.filter(message => pinned.has(message))),
        messages: normalizedBaseline.map(message => JSON.stringify(message)),
        estimate: estimateContextTokens(normalizedBaseline, baselineTools) };
      const key = pressureKey(baseline);
      if (acceptedPressure?.key !== key) acceptedPressure = null;
      if (tokens > hardBudget && !acceptedPressure) {
        acceptedPressure = { key, limit: estimateContextTokens(baseline, tools) + growthRoom };
      }
    },
    async prepare(source, { initial = false, force = false, handoff = false } = {}) {
      signal?.throwIfAborted();
      if (force) { acceptedInput = null; acceptedPressure = null; } // A real rejection overrides earlier usage.
      let messages = source;
      // The archive and model projection can differ (attachments, tool turns).
      // Match the exact ordered dialogue, never count ephemeral tool receipts as
      // archived turns and never infer coverage from the length of model input.
      if (getArchive) archive = dialogueMessages(getArchive());
      else if (initial || !archive.length) archive = dialogueMessages(source.filter(m => !memories.has(m)));
      else {
        const fresh = source.filter(m => !memories.has(m) && !positions.has(m));
        archive.push(...dialogueMessages(fresh));
      }
      if(initial && savedCache){
        const indexes=savedCache.coveredIndexes;
        const coverageValid=indexes===undefined? savedCache.schema!=='deepseek-context/v2'
          :Array.isArray(indexes) && indexes.length>0 && indexes.every((n,i)=>Number.isInteger(n)&&n>=0&&n<savedCache.sourceCount&&(i===0||indexes[i-1]<n));
        if(typeof savedCache.summary!=='string'||!savedCache.summary.trim()||!Number.isInteger(savedCache.sourceCount)
          ||savedCache.sourceCount<=0||savedCache.sourceCount>archive.length||typeof savedCache.fingerprint!=='string'||!coverageValid)savedCache=null;
      }
      if (initial && savedCache) {
        const prefix = archive.slice(0, savedCache.sourceCount);
        const projectedPrefix = dialogueMessages(source).slice(0, savedCache.sourceCount);
        if (prefix.length === savedCache.sourceCount && fingerprint(prefix) === savedCache.fingerprint
          && projectedPrefix.length === prefix.length && fingerprint(projectedPrefix) === fingerprint(prefix)) {
          let removed = 0, inserted = false;
          const covered = new Set(savedCache.coveredIndexes || Array.from({ length: savedCache.sourceCount }, (_, i) => i));
          messages = messages.flatMap(message => {
            if (removed >= savedCache.sourceCount || !dialogueMessages([message]).length) return [message];
            if (!covered.has(removed++)) return [message];
            if (!inserted) {
              inserted = true;
              const memory = summaryMessage(savedCache.summary);
              memories.set(memory, { summary: savedCache.summary, sourceCount: savedCache.sourceCount, coveredIndexes: [...covered] });
              return [memory];
            }
            return [];
          });
        } else savedCache = null; // Editing an earlier requirement invalidates its summary.
      }
      let cursor = 0;
      const knownCovered = new Set(savedCache?.coveredIndexes || []);
      for (const message of messages) {
        const memory = memories.get(message);
        if (memory) { for (const i of memory.coveredIndexes || []) knownCovered.add(i); continue; }
        if (!dialogueMessages([message]).length) continue;
        while (knownCovered.has(cursor)) cursor++;
        if (cursor < archive.length && fingerprint([message]) === fingerprint([archive[cursor]])) positions.set(message, ++cursor);
      }
      const beforeTokens = inputTokens(messages);
      const beforeEstimateTokens = estimateContextTokens(messages, tools);
      if (acceptedPressure?.key !== pressureKey(messages)) acceptedPressure = null;
      // Usage-based calibration may forgive a conservative-estimate false alarm,
      // but it must never suppress the configured compaction threshold.
      if (!force && !handoff && acceptedPressure && beforeTokens <= threshold
        && beforeEstimateTokens <= acceptedPressure.limit) return messages;
      if (!force && !handoff && beforeTokens <= threshold) return messages;
      // Retry optional preparation once input grows past the recorded pressure
      // allowance. A provider rejection or explicit handoff always bypasses it.
      if (deferredAtEstimate !== null && !force && !handoff
        && beforeEstimateTokens <= deferredAtEstimate) return messages;
      const currentUser = messages.findLast(m => m.role === 'user' && typeof m.content === 'string');
      // Keep vision blocks in their native form. Sending Base64 to a textual
      // summarizer would be expensive and would not summarize the actual image.
      const fixed = new Set([...pinned, currentUser, ...messages.filter(m => Array.isArray(m.content) && m.content.some(block => block.type !== 'text'))]);
      let boundary = safeBoundary(messages, 6);
      let retained = messages.filter((m, i) => i >= boundary || m.role === 'system' || fixed.has(m));
      if (force || handoff || inputTokens(retained) > threshold - 2500) {
        boundary = safeBoundary(messages, 1);
        retained = messages.filter((m, i) => i >= boundary || m.role === 'system' || fixed.has(m));
      }
      let old = messages.filter((m, i) => i < boundary && m.role !== 'system' && !fixed.has(m));
      const pressure = { windowTokens: window, responseReserveTokens: 4000, beforeTokens, beforeEstimateTokens,
        components: { rules: estimateContextTokens(messages.filter(m => m.role === 'system')),
          toolDefinitions: estimateContextTokens([], tools), currentRequest: estimateContextTokens([...fixed].filter(Boolean)),
          recentTools: estimateContextTokens(retained.filter(m => m.role === 'tool')), history: estimateContextTokens(old) } };
      const capacityWarning = error => {
        if (force) throw Object.assign(new Error('模型网关已拒绝上下文容量，且当前规则、请求或工具调用无法继续缩小；原文及已保存成果保留。请核对该网关的真实模型窗口。', { cause: error }),
          { code: 'MODEL_CONTEXT_CAPACITY', stage: 'context-recovery' });
        const warningKey = createHash('sha256').update(JSON.stringify(messages)).digest('hex');
        if (warningKey !== lastWarning) onCompaction({ phase: 'capacity-warning', ...pressure, ...(error ? { error: String(error.message || error) } : {}) });
        lastWarning = warningKey;
        // The estimate is not a tokenizer or a provider rejection. Let the real
        // model decide whether this irreducible input fits its actual window.
        return messages;
      };
      // Soft pressure is advisory: if even the smallest protected tail cannot
      // reach the soft target, summarizing its small prefix buys no relief and
      // repeats on the next loop. Wait until that tool group becomes history.
      // The estimate guides compaction, but only an explicit provider rejection
      // can require recovery to succeed. Never strip latest reasoning/IDs.
      if (!force && !handoff && beforeTokens <= hardBudget && inputTokens(retained) > threshold - 2500) return messages;
      // A tiny old prefix cannot buy useful space. Soft pressure must not turn a
      // valid large current request into repeated ineffective summary requests.
      if (!force && !handoff && beforeTokens <= hardBudget && estimateContextTokens(old) < 2000) return messages;
      // When fixed rules/current input alone exceed capacity, small historical
      // prefixes cannot relieve that pressure. Do not buy repeated summaries
      // until reclaimable history itself reaches the configured soft threshold.
      // Real gateway rejection and explicit handoff still force recovery.
      const fixedFloor=retained.filter(m=>m.role==='system'||fixed.has(m));
      if(!force&&!handoff&&estimateContextTokens(fixedFloor,tools)>hardBudget&&estimateContextTokens(old)<threshold) return capacityWarning();
      const started = Date.now();
      const originalMessages = messages;
      let chunks = 0, resultCount = 0;
      const summarizeAllUnleased = async (input, previous = '', purpose = 'history', maxOutputTokens = Math.min(6000, Math.floor(hardBudget / 4)), acceptanceBytes = maxOutputTokens * 2) => {
        let summary = previous;
        let transportByteCap = Infinity;
        // The previous 8K-window target was only about 1.5KB, so one large
        // receipt became dozens of serial summary requests. Reserve space for
        // the requested summary and send a useful batch in one request; large
        // inputs still cross lossless transport boundaries and are all used.
        const outputReserve = Math.min(maxOutputTokens, purpose === 'tool-results' || purpose === 'tool-result' ? 1800 : 3200);
        const inputBytes = Math.max(4096, Math.floor((window - 2500 - outputReserve) * 3.5));
        const batches = chunksOf(input, inputBytes);
        if (!batches.length) throw new Error('没有新的可交接内容，保留现有上下文');
        // Budget the actual JSON-escaped payload, rather than multiplying raw
        // capacity by 0.45 for hypothetical escaping. Ordinary text previously
        // paid that penalty even when it contained almost no escaped chars.
        // Reserve the requested output, rolling memory and prompt overhead;
        // a real gateway rejection can still lower the transport cap below it.
        const availableBytes = () => {
          const bytes = Math.floor((window - Math.max(4000, maxOutputTokens) - 2500) * 2)
            - Buffer.byteLength(JSON.stringify(summary));
          if (bytes < 256) throw new Error('前段摘要过大，无法安全接纳增量；原文仍保留');
          return Math.min(bytes, transportByteCap);
        };
        let maxBytes = availableBytes(), piece = '', bytes = 0;
        const compressPart = async (text, prior, kind = purpose, maxOutputBytes = acceptanceBytes, segment = {}) => {
          const sourceByteBudget = Math.max(128,
            Buffer.byteLength(text) + Buffer.byteLength(prior) - Buffer.byteLength(JSON.stringify(summaryMessage(''))));
          // Requested prose size is not an exact tokenizer/UTF-8 byte contract.
          // Leave semantic headroom on the first request instead of spending a
          // second model turn on a narrowly oversized otherwise useful draft.
          // The acceptance budget and full original archive remain unchanged.
          // The requested prose length is a target, not a format gate. Repair
          // only when the full handoff would exhaust its actual input budget.
          // Keep forced provider recovery strict: its real window is unknown.
          let retryReason, payload = text, memory = prior, requestKind = kind,
            outputTarget = Math.max(128,Math.floor(Math.min(maxOutputTokens*2,maxOutputBytes)*0.8));
          let failures = 0, transientFailures = 0, unknownFailures = 0,streamStalls=0;
          const oversizedDrafts = new Set();
          // A single compaction piece may retry transient gateway failures, but
          // it must not keep a worker alive forever when the summary endpoint is
          // unavailable. This is a per-piece API recovery bound, not a task or
          // tool-round timeout; the caller can resume with the saved work.
          const maxRecoveryAttempts = Math.max(1, Number(summaryRetryLimit) || 8);
          const retry = (error, reason) => {
            retryReason = String(error.message || error);
            if (reason === 'summary-transient' && ++transientFailures > maxRecoveryAttempts) {
              throw Object.assign(new Error(`上下文摘要网关连续重试 ${maxRecoveryAttempts} 次仍未成功：${retryReason}`), {
                code: 'SUMMARY_RETRY_EXHAUSTED', cause: error
              });
            }
            failures += 1;
            onCompaction({phase:'retrying',kind:requestKind,reason,error:retryReason,attempt:failures,maxAttempts:maxRecoveryAttempts});
          };
          for (;;) {
            signal?.throwIfAborted();
            try {
              const next = await summarize(payload, memory, {
                purpose:requestKind,maxOutputTokens:Math.min(maxOutputTokens,Math.ceil(outputTarget/2)),
                maxOutputBytes:outputTarget,...segment,...(retryReason?{retryReason}: {}) }); chunks++;
              signal?.throwIfAborted();
              if(typeof next!=='string'||!next.trim())throw Object.assign(new Error('上下文摘要为空，正在重新生成；原文保留'),{code:'SUMMARY_EMPTY'});
              if(Buffer.byteLength(next)>maxOutputBytes || Buffer.byteLength(next)>=sourceByteBudget){
                const draftKey=createHash('sha256').update(next).digest('hex');
                if(oversizedDrafts.has(draftKey))throw Object.assign(new Error('摘要精炼返回了重复的超长草稿，没有释放空间；保留原文和已保存成果，不再重复压缩同一内容。'),{code:'CONTEXT_SUMMARY_NO_PROGRESS'});
                oversizedDrafts.add(draftKey);
                // Keep refining the full derived draft; never restart all raw
                // history or abandon a handoff after an attempt-count limit.
                // Repeatedly requesting the same target can plateau just over
                // the acceptance budget. Tighten the requested semantic target
                // after each oversized response, not after transport failures.
                // The acceptance budget is unchanged and every complete draft
                // (including its tail constraints) is the next repair input.
                payload=next;memory='';requestKind='summary-repair';outputTarget=Math.max(128,Math.floor(outputTarget*0.7));
                retry(new Error(`摘要正文${Buffer.byteLength(next)}字节，超过容量或未缩小原文（有效预算${Math.min(maxOutputBytes,sourceByteBudget)}字节）；请语义精炼完整草稿，不截断末尾约束`),'summary-output');
                continue;
              }
              return next;
            } catch(error) {
              signal?.throwIfAborted();
              const code=String(error.code||error.cause?.code||'');
              if(code==='MODEL_STREAM_IDLE_TIMEOUT'){
                // Before a real capacity rejection, give the business model
                // the original context instead of waiting on the same stalled
                // optional summary again. Required handoffs still recover.
                if(!force&&!handoff)throw error;
                if(++streamStalls>=3)throw Object.assign(new Error('上下文摘要响应流连续3次停滞，自动恢复仍未成功；原文与已保存成果保留。',{cause:error}),{code:'MODEL_STREAM_REQUEST_FAILED',stage:'context-summary'});
                retry(error,'summary-stream-stall');
                await delay(Math.min(10000,250*2**Math.min(streamStalls-1,5)),undefined,{signal});
                continue;
              }
              const timeout=/TIMEOUT|ETIMEDOUT/.test(code);
              if(error.name==='AbortError'||timeout||['CONTEXT_SUMMARY_IRREDUCIBLE','CONTEXT_SUMMARY_NO_PROGRESS'].includes(code))throw error;
              if(code==='MODEL_CONTEXT_REJECTED'||contextLimitDetails(error)){
                retry(error,'summary-capacity');
                // The configured execution window is not proof that the
                // summary endpoint accepts this payload. Adapt to rejection.
                const payloadBytes=Buffer.byteLength(payload),memoryBytes=Buffer.byteLength(memory);
                if(memoryBytes>256&&(memoryBytes>=payloadBytes||payloadBytes<512)){
                  memory=await compressPart(memory,'','summary-repair',Math.min(maxOutputBytes,Math.floor(memoryBytes/2)));
                  continue;
                }
                const [left,right]=splitSummaryInput(payload);
                if(!right)throw Object.assign(new Error('摘要模型连最小片段及固定摘要指令也无法接纳；请核对该端点的真实窗口。原文保留。',{cause:error}),{code:'CONTEXT_SUMMARY_IRREDUCIBLE'});
                transportByteCap=Math.min(transportByteCap,Math.max(Buffer.byteLength(left),Buffer.byteLength(right)));
                const first=await compressPart(left,memory,requestKind,maxOutputBytes,segment);
                return compressPart(right,first,requestKind,maxOutputBytes,segment);
              }
              // Automatic pressure and forced recovery use the same retry
              // policy. A failed piece is not permission to send huge raw
              // history to the main model. API wait timeouts remain explicit.
              if(error.requestExhausted||['MODEL_STREAM_INCOMPLETE','SUMMARY_EMPTY','SUMMARY_INCOMPLETE'].includes(code)
                ||/SOCKET|ECONNRESET|EPIPE/.test(code)){
                retry(error,'summary-transient');
                await delay(Math.min(10000,250*2**Math.min(failures-1,5)),undefined,{signal});
                continue;
              }
              // Authentication, invalid model parameters and programming
              // errors cannot be cured by endlessly retrying unchanged input.
              if(unknownFailures++)throw error;
              retry(error,'summary-error');
            }
          }
        };
        if (purpose === 'history' && summaryConcurrency > 1) {
          // Map only independent raw spans. A rolling prior belongs to the
          // ordered reduction, never every map. Keep small inputs on the old
          // path: use map/reduce only for >=4-piece chains.
          const planned=[];let plannedPiece='',plannedBytes=0;
          for(const batch of batches)for(const char of batch){
            const cost=Buffer.byteLength(JSON.stringify(char))-2;
            if(plannedBytes+cost>maxBytes){planned.push(plannedPiece);plannedPiece='';plannedBytes=0;}
            plannedPiece+=char;plannedBytes+=cost;
          }
          if(plannedPiece)planned.push(plannedPiece);
          if(planned.length>=4){
            // Preserve the caller's actual acceptance capacity. The existing
            // requested prose target is soft; a useful longer map must not buy
            // another model request solely to satisfy a new local 12KB gate.
            const mapBudget=acceptanceBytes;
            const key=createHash('sha256').update(JSON.stringify([getAccountingKey(),planned,maxOutputTokens,mapBudget])).digest('hex');
            if(pendingMaps?.key!==key)pendingMaps={key,summaries:new Map()};
            const completed=pendingMaps.summaries,results=new Array(planned.length);
            let nextIndex=0,failed;
            const worker=async()=>{
              while(!failed){
                signal?.throwIfAborted();
                const index=nextIndex++;if(index>=planned.length)return;
                try{
                  if(!completed.has(index))completed.set(index,await compressPart(planned[index],'','history-map',mapBudget,
                    {segmentIndex:index,segmentCount:planned.length}));
                  results[index]=completed.get(index);
                }catch(error){failed ||= error;throw error;}
              }
            };
            // Wait for already running requests to settle on failure. Nothing
            // continues in the background after a failed prepare returns.
            const workers=await Promise.allSettled(Array.from({length:Math.min(summaryConcurrency,planned.length)},worker));
            signal?.throwIfAborted();
            if(failed)throw failed;
            const rejection=workers.find(result=>result.status==='rejected');if(rejection)throw rejection.reason;
            const ordered=results.map((text,index)=>({role:'assistant',content:
              `【派生历史片段 ${index+1}/${results.length}，按原始时间顺序】\n${text}`}));
            // Reuse lossless transport/recovery for the reduction too. Very
            // large sets of derived summaries may need more than one request.
            const reduced=await summarizeAllUnleased(ordered,previous,'history-reduce',maxOutputTokens,acceptanceBytes);
            pendingMaps=null;
            return reduced;
          }
        }
        let completed, pieceIndex = 0;
        const consume = async () => {
          if (!completed) {
            const rollingHash = createHash('sha256').update(JSON.stringify([
              getAccountingKey(), purpose, previous, maxOutputTokens, acceptanceBytes, force
            ]));
            for (const batch of batches) rollingHash.update(`${Buffer.byteLength(batch)}:`).update(batch);
            const rollingKey = rollingHash.digest('hex');
            if (pendingRolling?.key !== rollingKey) pendingRolling = {key:rollingKey, pieces:new Map()};
            completed = pendingRolling.pieces;
          }
          // A resumed prepare must not repay successful prefixes. Match both
          // source and rolling prior; restore a learned transport cap too.
          // Raw input remains local and no partial archive cache is committed.
          const key = createHash('sha256').update(JSON.stringify([pieceIndex++, piece, summary])).digest('hex');
          const saved = completed.get(key);
          if (saved) { summary = saved.summary; transportByteCap = saved.transportByteCap; }
          else {
            summary = await compressPart(piece, summary);
            completed.set(key, {summary, transportByteCap});
          }
          piece = ''; bytes = 0; maxBytes = availableBytes();
        };
        for (const batch of batches) for (const char of batch) {
          const cost = Buffer.byteLength(JSON.stringify(char)) - 2;
          if (bytes + cost > maxBytes) await consume();
          piece += char; bytes += cost;
        }
        // A single safe request has no completed prefix to resume. Avoid
        // hashing/caching that common path solely for possible future retries.
        if (piece) {
          if (pieceIndex) await consume();
          else summary = await compressPart(piece, summary);
        }
        pendingRolling = null;
        return summary;
      };
      // The host can suspend its parent slot only while actual summary work is
      // running, and account for each request separately inside summarize().
      const summarizeAll=(...args)=>runSummaryBatch(()=>summarizeAllUnleased(...args));
      try {
      if (inputTokens(retained) > hardBudget - 2500) {
        const complete = completedReceipts(messages);
        const receipts = retained.filter(m => complete.has(m) && typeof m.content === 'string' && Buffer.byteLength(m.content) > 512)
          .sort((a, b) => Buffer.byteLength(b.content) - Buffer.byteLength(a.content));
        const bare = retained.map(m => receipts.includes(m) ? { ...m, content: '' } : m);
        if (!receipts.length) {
          if (!old.length) return capacityWarning();
        } else {
        onCompaction({ phase: 'started', ...pressure, kind: 'tool-results' });
        const replacements = new Map();
        const availableResultTokens = hardBudget - 2500 - inputTokens(bare);
        if (!force && availableResultTokens < 384) {
          deferredAtEstimate = beforeEstimateTokens;
          onCompaction({ phase: 'deferred', ...pressure, reason: 'summary-budget-too-small',
            error: '剩余上下文预算不足 768 字节，跳过低收益摘要请求；等待上下文增长或模型实际拒绝后再压缩。' });
          return messages;
        }
        const resultBudget = Math.min(2000, Math.max(384, availableResultTokens));
        // One model request summarizes the complete ready tool group. Keep the
        // protocol-required receipt for every tool call, but place the shared
        // factual summary only on the largest receipt and use short references
        // for the remaining receipts; this avoids duplicating the same summary.
        const originals = receipts.map(receipt => receiptOriginals.get(receipt) || receipt);
        // A protected user request may already exceed the advisory threshold.
        // That is not a 4KB summary limit: accept a useful complete draft if
        // the resulting tool group fits the remaining actual input capacity.
        // Real provider rejection still uses strict recovery below.
        const summary = await summarizeAll(originals, '', 'tool-results', resultBudget,
          force ? resultBudget * 2 : Math.max(resultBudget * 2, Math.floor(availableResultTokens * 2)));
        for (const [index, receipt] of receipts.entries()) {
          const content = index === 0
            ? `【工具批次摘要】\n${summary}\n本批已返回：${receipts.map(item => item.tool_call_id).join('、')}。不要重放已完成调用；摘要不是新的验证证据。`
            : `【工具返回已汇总】调用 ${receipt.tool_call_id} 已纳入同一批次摘要，保留调用配对，不要重放。`;
          const replacement = { ...receipt, content };
          if (estimateContextTokens([replacement]) >= estimateContextTokens([receipt])) {
            throw new Error('工具批次摘要没有释放足够空间，原始结果保留');
          }
          replacements.set(receipt, replacement);
        }
        // Commit the entire group atomically only after every summary succeeds.
        // IDs, call arguments and the assistant's reasoning remain exact.
        const projected = messages.map(m => replacements.get(m) || m);
        for (const [receipt, replacement] of replacements) receiptOriginals.set(replacement, receiptOriginals.get(receipt) || receipt);
        messages = projected;
        acceptedInput = null;
        resultCount = replacements.size;
        retained = messages.filter((m, i) => i >= boundary || m.role === 'system' || fixed.has(m));
        old = messages.filter((m, i) => i < boundary && m.role !== 'system' && !fixed.has(m));
        if (estimateContextTokens(messages, tools) < estimateContextTokens(originalMessages, tools)
          && (inputTokens(messages) <= hardBudget || !old.length)) {
          deferredAtEstimate = inputTokens(messages) > hardBudget ? estimateContextTokens(messages, tools) : null;
          resetGrowthRoom(messages);
          onCompaction({ phase: 'completed', ...pressure, afterTokens: inputTokens(messages), afterEstimateTokens: estimateContextTokens(messages, tools), kind: 'tool-results', resultCount, chunks, durationMs: Date.now() - started });
          return messages;
        }
        }
      }
      if (!old.length) return capacityWarning();
      // A large immutable floor is not a reason to resend arbitrarily growing
      // history. Reclaim useful old content even if the heuristic target cannot
      // be reached; only a real gateway rejection establishes actual capacity.
      if (!force && !handoff && estimateContextTokens(retained, tools) > hardBudget - 2500
        && estimateContextTokens(old) < 2000) return capacityWarning();
      if (!resultCount) onCompaction({ phase: 'started', ...pressure, kind: 'history' });
      const previousMemories = old.filter(m => memories.has(m));
      let summary = previousMemories.map(m => memories.get(m).summary).join('\n');
      const delta = old.filter(m => !memories.has(m));
      if (!delta.length && summary) {
        // A gateway can reject an already condensed view. Re-condense its
        // derived memory, retaining the same exact archive coverage, rather
        // than requiring new raw history or resending an unchanged request.
        summary = await summarizeAll([{ role: 'assistant', content: summary }], '', 'history',
          Math.min(6000, Math.max(128, Math.floor(estimateContextTokens([{ role: 'assistant', content: summary }]) / 2))));
      } else {
        const targetTokens = Math.min(6000, Math.floor(hardBudget / 4));
        // The threshold decides when to compact, not whether a complete draft
        // fits. Pinned user input can leave the retained request above that
        // threshold even with zero history; rewriting cannot change that floor.
        const availableMemoryBytes = Math.floor((hardBudget - estimateContextTokens(retained, tools) - 2500) * 2);
        summary = await summarizeAll(delta, summary, 'history', targetTokens,
          force ? targetTokens * 2 : Math.max(targetTokens * 2, availableMemoryBytes));
      }
      // Insert in place of the oldest condensed message, preserving all remaining
      // ordering and the exact latest request/tool-call/result objects.
      let inserted = false, memoryMessage;
      const compacted = messages.flatMap((m, i) => {
        if (i >= boundary || m.role === 'system' || fixed.has(m)) return [m];
        if (!inserted) { inserted = true; memoryMessage = summaryMessage(summary); return [memoryMessage]; }
        return [];
      });
      if (estimateContextTokens(compacted, tools) >= estimateContextTokens(originalMessages, tools)) throw new Error('摘要未能释放足够上下文；原文仍保留，本轮未执行更多工具。');
      acceptedInput = null;
      const afterTokens = inputTokens(compacted);
      // Commit only a contiguous, actually replaced dialogue prefix. Keep raw
      // archives untouched. Memory may describe tool-reported progress, but no
      // raw calls/results or reasoning are stored in this checkpoint.
      const coveredIndexes = [...new Set([...previousMemories.flatMap(m => memories.get(m).coveredIndexes || []),
        ...old.map(m => positions.get(m)).filter(Boolean).map(n => n - 1)])].sort((a, b) => a - b);
      const sourceCount = coveredIndexes.length ? coveredIndexes.at(-1) + 1 : 0;
      memories.set(memoryMessage, { summary, sourceCount, coveredIndexes });
      if (sourceCount > 0) savedCache = { schema: 'deepseek-context/v2', generation: (savedCache?.generation || 0) + 1,
        sourceCount, coveredIndexes, fingerprint: fingerprint(archive.slice(0, sourceCount)), summary };
      onCompaction({ phase: 'completed', beforeTokens, afterTokens, beforeEstimateTokens, afterEstimateTokens: estimateContextTokens(compacted, tools), sourceCount, generation: savedCache?.generation || 0,
        chunks, resultCount, durationMs: Date.now() - started, components: pressure.components });
      // Do not repeatedly condense identical derived memory just because fixed
      // rules remain over a conservative target. Growth and forced provider
      // recovery still re-enable compaction immediately.
      deferredAtEstimate = afterTokens > hardBudget ? estimateContextTokens(compacted, tools) : null;
      resetGrowthRoom(compacted);
      return compacted;
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        if (error?.code === 'MODEL_CONTEXT_CAPACITY') throw error;
        const optional = !force;
        onCompaction({ phase: optional ? 'deferred' : 'failed', beforeTokens, durationMs: Date.now() - started,
          error: String(error.message || error), ...(error.code ? { errorCode: error.code } : {}) });
        if (optional) {
          // A small intrinsic receipt (e.g. the initial tree read) does not
          // make a stalled provider stream worth another preflight. Reuse the
          // normal growth allowance, but never extend it past the hard budget.
          const stallAllowance = error.code === 'MODEL_STREAM_IDLE_TIMEOUT'
            ? Math.min(growthRoom, Math.max(0, hardBudget-beforeTokens)) : 0;
          deferredAtEstimate = beforeEstimateTokens + stallAllowance;
          // No provider rejection yet: a conservative local estimate must not
          // turn a failed auxiliary summary into a task failure.
          if (beforeTokens > hardBudget) onCompaction({ phase: 'capacity-warning', ...pressure, error: String(error.message || error) });
          return originalMessages;
        }
        throw Object.assign(new Error(`上下文摘要失败，当前输入需要压缩才能继续；原文与已保存结果保留。原因：${error.message || error}`, { cause: error }),
          { code: error.code || 'CONTEXT_SUMMARY_FAILED', stage: 'context-summary' });
      }
    }
  };
}
