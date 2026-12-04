const nodeFields = ["problem", "approach", "input", "output", "metrics", "notes"];
const offlineMode = Boolean(window.__taskTreeOffline);

// API credentials stay outside tree Markdown; each tree can inherit or opt in.
function installApiConnectionsDialog() {
  const trigger = document.getElementById('apiConnectionsBtn');
  if (!trigger) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'apiConnectionsDialog';
  dialog.setAttribute('aria-label', 'API 配置');
  document.body.append(dialog);
  const style = document.createElement('style');
  style.textContent = `.apiConnectionsDialog{width:min(760px,calc(100vw - 32px));max-height:85vh;overflow:auto;border:1px solid #cbd5ce;border-radius:14px;padding:24px;background:#fafcf9;color:#25322b;font:14px/1.6 system-ui}.apiConnectionsDialog::backdrop{background:#14251c70}.apiConnectionsDialog header{display:flex;align-items:center;justify-content:space-between}.apiConnectionsDialog h2{margin:0}.apiConnectionsDialog fieldset{border:1px solid #d1dbd4;border-radius:10px;margin:18px 0;padding:16px}.apiConnectionsDialog legend{font-weight:600}.apiConnectionsDialog label{display:block;margin:10px 0}.apiConnectionsDialog input:not([type=checkbox]),.apiConnectionsDialog select{display:block;width:100%;box-sizing:border-box;padding:9px;border:1px solid #bbc9bf;border-radius:6px;background:white;color:#25322b}.apiConnectionsDialog input[type=checkbox]{margin-right:8px}.apiConnectionsDialog button{padding:8px 12px;cursor:pointer;border:1px solid #bbc9bf;border-radius:6px}.apiConnectionsDialog .apiStatus{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:8px}.apiConnectionsDialog [data-api-error]{color:#a32b2b}.apiConnectionsDialog .apiActions{display:flex;gap:8px;flex-wrap:wrap}.apiConnectionsDialog small{display:block;color:#51665a}`;
  document.head.append(style);
  style.textContent += `.apiConnectionsDialog label:has(input[type=checkbox]){display:flex;align-items:center;gap:8px}.apiConnectionsDialog input[type=checkbox]{display:inline-block;width:auto;flex:0 0 auto;margin:0}.apiConnectionsDialog header{position:sticky;top:-24px;background:#fafcf9;padding:12px 0;z-index:1}#apiConnectionsBtn{min-width:82px;white-space:nowrap}.apiConnectionsDialog select[multiple]{min-height:100px}`;
  let settings, busy = false, scope, editing = 'tree', targetTree;
  const settingsUrl = route => `${route}?tree=${encodeURIComponent(targetTree)}&scope=${editing}`;
  const inherited = () => editing === 'tree' && scope?.mode === 'inherit';
  const labels = { execution: '节点执行 / Planner', collaboration: '选文讨论 / 改写', knowledge: '知识库' };
  async function request(url, options) {
    const response = await fetch(url, options);
    const result = await response.json();
    if (!response.ok || result.error && !result.connections) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  }
  const optionsFor = (models, selected, empty = '请选择模型') => {
    const items = [...new Set([selected, ...models].filter(Boolean))];
    return `<option value="">${empty}</option>` + items.map(m => `<option value="${attr(m)}" ${m === selected ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('');
  };
  const reasoningSelect = (own, field, label, inherit = false) => {
    if (!Array.isArray(own.reasoningOptions) || !own.reasoningOptions.length || !Object.hasOwn(own, field)) {
      return `<label>${label}<select data-field="${field}" data-api-unsupported disabled><option value="">需更新项目服务才能设置</option></select></label>`;
    }
    const selected = own[field] || (inherit ? 'inherit' : 'auto');
    const options = [...(inherit ? [{ value: 'inherit', label: '跟随执行 Worker 的设置' }] : []), ...(own.reasoningOptions || [])];
    return `<label>${label}<select data-field="${field}">${options.map(option => `<option value="${attr(option.value)}" ${option.value === selected ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select></label>`;
  };
  function render() {
    dialog.innerHTML = `<header><h2>API 配置</h2><button type="button" data-api-close aria-label="关闭 API 配置">×</button></header>
      <label>编辑范围<select data-api-scope><option value="tree" ${editing === 'tree' ? 'selected' : ''}>当前树：${escapeHtml(scope?.title || targetTree)}</option><option value="global" ${editing === 'global' ? 'selected' : ''}>统一配置（供跟随它的树共用）</option></select></label>
      ${editing === 'tree' ? `<label>当前树使用<select data-api-mode><option value="inherit" ${scope?.mode === 'inherit' ? 'selected' : ''}>跟随统一 API 配置</option><option value="tree" ${scope?.mode === 'tree' ? 'selected' : ''}>本树专用 API 配置</option></select></label><p>${inherited() ? '下方显示统一配置；编辑统一配置请切换编辑范围。' : '仅本树使用下方配置；执行、子 agent、Planner 和验收均沿用本树选择。'}切回统一会保留本树已保存的专用设置。</p>` : '<p>修改后对跟随统一配置的树生效，本树专用配置不受影响。</p>'}
      <p>填写 API 地址和密钥；保存后自动加载模型列表。密钥留空保留旧值。下次请求生效，正在进行的请求不改变。</p>
      ${Object.values(settings).some(own => !Array.isArray(own.reasoningOptions) || !own.reasoningOptions.length || !Object.hasOwn(own, 'reasoningEffort')) ? '<p role="alert" data-api-version-warning>当前项目仍在运行旧版后端，暂时不能保存推理强度。已有任务和结果不受影响。任务结束后，用原来的启动入口重新打开本项目以更新服务，再重新打开 API 配置；刷新页面本身不会更新后端。地址、密钥和模型仍可正常配置。</p>' : ''}
      <div role="status" data-api-notice></div>` + Object.entries(labels).map(([kind, label]) => {
      const own = settings[kind], effective = own.effective;
      return `<fieldset data-api-kind="${kind}" ${inherited() ? 'disabled' : ''}><legend>${label}</legend>
        ${kind !== 'execution' ? `<label><input type="checkbox" data-field="reuseExecution" ${own.reuseExecution ? 'checked' : ''}>复用节点执行的地址和密钥（模型可单独选择）</label>` : ''}
        <div data-api-credentials ${own.reuseExecution ? 'hidden' : ''}>
          <label>Base URL<input type="url" data-field="baseUrl" value="${attr(own.baseUrl || '')}" placeholder="https://example.com/v1" autocomplete="off"></label>
          <label>API Key<input type="password" data-field="apiKey" placeholder="${own.hasApiKey ? '已保存；留空保留' : '请输入 API Key'}" autocomplete="new-password"></label>
          <label><input type="checkbox" data-field="clearKey">清除已保存的密钥</label>
        </div>
        ${own.reuseExecution ? `<small>当前共用：${escapeHtml(effective.baseUrl || '尚未配置')}</small>` : ''}
        ${kind !== 'collaboration' ? `<label>${kind === 'knowledge' ? '问答模型' : '模型'}<select data-field="model">${optionsFor(effective.models, own.model)}</select></label>` : ''}
        ${kind === 'collaboration' ? `<label>一起想的模型（按住 ⌘ / Ctrl 可多选）<select multiple size="4" data-field="selectedModels">${[...new Set([...(own.selectedModels || []), own.model, ...effective.models].filter(Boolean))].map(m => `<option value="${attr(m)}" ${(own.selectedModels || [own.model]).includes(m) ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}</select></label>` : ''}
        ${reasoningSelect(own, 'reasoningEffort', kind === 'execution' ? '执行 Worker 推理强度' : '推理强度')}
        ${kind === 'execution' ? `<details><summary>Planner / 检查 Agent 单独设置</summary>${reasoningSelect(own, 'plannerReasoningEffort', 'Planner 推理强度', true)}${reasoningSelect(own, 'reviewReasoningEffort', '检查 Agent 推理强度', true)}</details>` : ''}
        <small>强度选择后自动保存，下次执行生效。默认不发送 reasoning_effort；其他值原样发送。支持哪些强度取决于模型和网关，模型列表不能确认支持范围；不支持会明确报错，不会静默降级。${kind === 'knowledge' ? '推理强度仅用于问答和检索处理，不用于 Embedding。' : ''}</small>
        ${kind === 'knowledge' ? `<label>向量模型（Embedding）<select data-field="embeddingModel">${optionsFor(effective.models, own.embeddingModel, '请选择支持 /embeddings 的模型')}</select></label><small>列表本身不保证模型支持向量接口；更换向量模型后需重建知识库索引。</small>` : ''}
        <div class="apiActions"><button type="button" data-api-save="${kind}">保存并加载模型</button><button type="button" data-api-models="${kind}">刷新模型列表</button></div>
        <div class="apiStatus" ${effective.error ? 'data-api-error' : ''}>${escapeHtml(effective.error || (effective.checkedAt ? `${effective.models.length} 个模型 · 检测于 ${new Date(effective.checkedAt).toLocaleString()}` : '尚未获取模型列表'))}</div>
      </fieldset>`;
    }).join('');
  }
  async function refreshConsumers() {
    await Promise.all([loadModelAgents({ force: true }), loadKnowledgeConfig({ force: true })]);
    renderKnowledgePanel();

  }
  async function update(kind, discover) {
    if (busy) return;
    busy = true;
    const controls = () => [...dialog.querySelectorAll('button:not([data-api-close]), input, select')];
    controls().forEach(input => input.disabled = true);
    const section = dialog.querySelector(`[data-api-kind="${kind}"]`);
    const notice = dialog.querySelector('[data-api-notice]');
    notice.textContent = discover ? '正在保存并获取模型列表…' : '正在保存模型选择…';
    try {
      const fields = {};
      section.querySelectorAll('[data-field]:not([data-api-unsupported])').forEach(input => {
        fields[input.dataset.field] = input.multiple ? [...input.selectedOptions].map(o => o.value) : input.type === 'checkbox' ? input.checked : input.value;
      });
      if (kind === 'collaboration') fields.model = fields.selectedModels[0] || '';
      const saved = await request(settingsUrl('/api/api-connections'), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connections: { [kind]: fields } }) });
      settings = saved.connections;
      let result;
      if (discover) {
        result = await request(settingsUrl('/api/api-connections/models'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind }) });
        settings = result.connections;
      }
      render();
      controls().forEach(input => input.disabled = true);
      await refreshConsumers();
      dialog.querySelector('[data-api-notice]').textContent = result?.error ? `配置已保存；${result.error}` : discover ? '配置已保存，模型列表已更新。请选择需要的模型；选择后自动保存。' : '模型选择已保存，将用于下一次请求。';
    } catch (error) {
      dialog.querySelector('[data-api-notice]').textContent = '配置失败：' + error.message;
    } finally {
      busy = false;
      controls().forEach(input => input.disabled = input.hasAttribute('data-api-unsupported'));
    }
  }
  dialog.addEventListener('click', event => {
    if (event.target.closest('[data-api-close]')) dialog.close();
    const button = event.target.closest('[data-api-save], [data-api-models]');
    if (button) void update(button.dataset.apiSave || button.dataset.apiModels, true);
  });
  dialog.addEventListener('change', async event => {
    if(event.target.matches('[data-api-scope], [data-api-mode]')) {
      if(busy)return;
      const changingMode=event.target.matches('[data-api-mode]');
      const requested=event.target.value;
      busy=true;
      try {
        if(!changingMode)editing=requested;
        const result=await request(settingsUrl('/api/api-connections'),changingMode?{
          method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({mode:requested})}:undefined);
        settings=result.connections;scope=result.scope;render();
        await refreshConsumers();
        dialog.querySelector('[data-api-notice]').textContent=changingMode?'当前树 API 模式已保存，下次请求生效。':'';
      }catch(error){render();dialog.querySelector('[data-api-notice]').textContent='配置失败：'+error.message;}
      finally{busy=false;}
      return;
    }
    const kind = event.target.closest('[data-api-kind]')?.dataset.apiKind;
    if (!kind) return;
    if (event.target.dataset.field === 'reuseExecution') {
      event.target.closest('fieldset').querySelector('[data-api-credentials]').hidden = event.target.checked;
    }
    if (['model', 'embeddingModel', 'selectedModels', 'reasoningEffort', 'plannerReasoningEffort', 'reviewReasoningEffort'].includes(event.target.dataset.field)) void update(kind, false);
  });
  trigger.addEventListener('click', async () => {
    targetTree = viewTreeId; editing = 'tree';
    dialog.innerHTML = '<p>正在读取 API 配置…</p>';
    if (!dialog.open) dialog.showModal();
    try {
      const result = await request(settingsUrl('/api/api-connections')); settings=result.connections;scope=result.scope;
      render();
    } catch (error) { dialog.textContent = '无法读取配置：' + error.message + '（按 Esc 关闭）'; }
  });
}
installApiConnectionsDialog();

function installTopbarMenu() {
  const menu = document.getElementById('topbarMore');
  const trigger = document.getElementById('topbarMoreBtn');
  const panel = document.getElementById('topbarMorePanel');
  if (!menu || !trigger || !panel) return;
  const close = () => { menu.open = false; trigger.setAttribute('aria-expanded', 'false'); };
  const items = () => [...panel.querySelectorAll('button,input')].filter(el => !el.hidden && !el.disabled && el.getClientRects().length);
  menu.addEventListener('toggle', () => trigger.setAttribute('aria-expanded', String(menu.open)));
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) close();
    else if (event.target.closest('#topbarMorePanel button')) close();
  });
  document.addEventListener('focusin', event => { if (menu.open && !menu.contains(event.target)) close(); });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); trigger.focus(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.target.matches('input')) return;
    event.preventDefault(); menu.open = true; trigger.setAttribute('aria-expanded', 'true');
    const controls = items(); if (!controls.length) return;
    const current = controls.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : event.key === 'ArrowDown' ? (current + 1) % controls.length : (current < 0 ? controls.length - 1 : (current - 1 + controls.length) % controls.length);
    controls[next].focus();
  });
}
installTopbarMenu();
const KB_TOP_K = 20;
const KB_WEB_TOP_K = 8;
const KB_PREVIEW_CHARS = 520;
const KB_CONTEXT_SNIPPET_CHARS = 1600;
const KB_CONTEXT_MAX_CHARS = 36000;
const IO_FILE_PREVIEW_CHARS = 3600;
const KB_HISTORY_STORAGE_KEY = "taskTree.knowledgeHistory";
const LEFT_PANE_WIDTH_STORAGE_KEY = "taskTree.leftPaneWidth";
const LEFT_PANE_COLLAPSED_STORAGE_KEY = "taskTree.leftPaneCollapsed.v3";
const RIGHT_PANE_COLLAPSED_STORAGE_KEY = "taskTree.rightPaneCollapsed.v3";
const CHAIN_DOCK_COLLAPSED_STORAGE_KEY = "taskTree.chainDockCollapsed.v1";
const LEFT_PANE_MIN_WIDTH = 260;
const LEFT_PANE_MAX_WIDTH = 960;
const USER_GRAPH_STATE_STORAGE_KEY = "taskTree.userGraphState";
/** Set by task_tree_render, which screenshots this page to show the graph inside a chat. */
const snapshotMode = new URLSearchParams(window.location.search).get("snapshot") === "1";
/** Set by task_tree_open, which embeds this page as an interactive widget inside a chat. */
const embedMode = new URLSearchParams(window.location.search).get("embed") === "1"
  || window.__taskTreeEmbed === true;

// Set before the first paint, so the chat renders the compact layout instead of reflowing into it.
if (embedMode) document.body.classList.add("embedMode");

/**
 * Resolves a lazily imported module.
 *
 * Inside the chat widget the page is inlined into a document on a foreign origin, so `/flow-view.js`
 * would resolve to a path that does not exist there. The bundle ships those sources along and they
 * are handed to `import()` as blob urls instead.
 */
const lazyModuleUrls = new Map();
function moduleUrl(publicPath) {
  const inlined = window.__taskTreeLazyModules?.[publicPath];
  if (!inlined) return publicPath;
  if (!lazyModuleUrls.has(publicPath)) {
    lazyModuleUrls.set(publicPath, URL.createObjectURL(new Blob([inlined.replace(/(from\s*['"])(\.[^'"]+)(['"])/g,(_,before,relative,after)=>before+moduleUrl(new URL(relative,'https://inline.invalid'+publicPath).pathname)+after)], { type: "text/javascript" })));
  }
  return lazyModuleUrls.get(publicPath);
}

/**
 * Tells the embedding widget the frame really loaded.
 *
 * A blocked subframe and an unreachable port both look like an empty box from the outside, so
 * silence is the only signal the widget can act on.
 */
function signalEmbedHost(stage) {
  if (!embedMode || window.parent === window) return;
  window.parent.postMessage({ type: "task-tree-embed-ready", stage }, "*");
}

signalEmbedHost("loaded");

/**
 * Asks the chat for room.
 *
 * A widget is handed a card a few hundred pixels tall, which is a poor place to read a graph. The
 * host decides whether to grant the request and may ignore one that comes without a click, so the
 * toggle stays available either way.
 */
async function askChatDisplayMode(mode) {
  try {
    const answer = await window.openai?.requestDisplayMode?.({ mode });
    return answer?.mode || window.openai?.displayMode || "inline";
  } catch {
    return window.openai?.displayMode || "inline";
  }
}

function chatDisplayMode() {
  return window.openai?.displayMode || "inline";
}

async function toggleChatDisplayMode() {
  const next = chatDisplayMode() === "fullscreen" ? "inline" : "fullscreen";
  const got = await askChatDisplayMode(next);
  applyChatDisplayMode(got);
  if (got !== next) setSaveState(next === "fullscreen" ? "这个对话不给铺满，先在小窗里看" : "已请求收回");
}

/**
 * Settles the page into the chat.
 *
 * A card a few hundred pixels tall is not a place to read a graph, so it opens expanded and the
 * toggle is there to give the room back. The first fit ran while the side panes were still
 * collapsing and the bar was still wrapping, so the scale it picked is stale by now.
 */
async function enterEmbedLayout() {
  els.embedExpandBtn?.removeAttribute("hidden");
  applyChatDisplayMode(await askChatDisplayMode("fullscreen"));
  // The host resizes the widget on its own schedule; nothing else notices inside a sandbox.
  window.addEventListener("resize", () => scheduleFitGraphToViewport());
}

function applyChatDisplayMode(mode) {
  const full = mode === "fullscreen";
  document.body.classList.toggle("embedFullscreen", full);
  if (els.embedExpandBtn) {
    els.embedExpandBtn.textContent = full ? "⤡" : "⤢";
    els.embedExpandBtn.title = full ? "收回对话里的小窗" : "在对话里铺开";
    els.embedExpandBtn.setAttribute("aria-pressed", full ? "true" : "false");
  }
  // The viewport just changed size and nothing else watches for that inside a widget.
  waitNextFrame(2).then(() => fitGraphToViewport(full ? 32 : 24)).catch(() => {});
}
const nodeFieldLabels = {
  Position: "position",
  Size: "size",
  Completion: "completion",
  Problem: "problem",
  Approach: "approach",
  Input: "input",
  Output: "output",
  Metrics: "metrics",
  Notes: "notes",
  CurrentResult: "currentResult",
  RootCauseAnalysis: "rootCauseAnalysis",
  CaseStudy: "caseStudy",
  NextIdea: "nextIdea",
  SelectedSkills: "selectedSkills",
  CodeLoc: "codeLoc",
  Folded: "folded",
  SubtreeFile: "subtreeFile",
  SubtreeCount: "subtreeCount",
  ReadStatus: "readStatus",
  ReadFingerprint: "readFingerprint"
};
const edgeFieldLabels = {
  Endpoints: "endpoints",
  LabelPosition: "labelPosition",
  LabelOffset: "labelOffset",
  Label: "label",
  Notes: "notes"
};

let nodes = [];
let edges = [];
let selectedId = null;
let ioPreviewNodeId = null;
let currentFocusId = "";
let nextFocusId = "";
let nextPlan = "";
let chainText = "";
let chainAutoAdvance = false;
let chainForceNext = "";
let chainRunStatus = "";
let chainDrag = null;
let dirty = false;
let draftLink = null;
let saveTimer = null;
let saveInFlight = false;
let saveInFlightPromise = null;
let saveAgain = false;
let editNodeId = null;
let editEdgeId = null;
const expandedEdgeLabelIds = new Set();
let lastLoadedMarkdown = "";
let lastSavedMarkdown = "";
// Validator returned by /api/tree. Polling with it lets an unchanged tree
// answer 304 instead of re-sending the whole markdown every 1.4 s.
let polledTreeEtag = "";
let reloadTimer = null;
let versions = [];
let pendingSaveReason = "";
let pendingSaveBackup = false;
let currentVersionTimer = null;
let skillPanelNodeId = null;
let skillRecommendations = [];
let skillPanelLoading = false;
let skillPanelError = "";
let skillApplyNotice = "";
let modelAgents = [];
let modelPanelError = "";
let modelNodeTurns = {};
const ioFilePreviewCache = new Map();
const ioFilePreviewRequests = new Set();
let modelNodeConversationsSaveTimer = null;
let modelNodeConversationsSavePromise = Promise.resolve();
const MODEL_NODE_CONVERSATIONS_STORAGE_KEY = "taskTree.modelNodeTurns";
let knowledgeConfig = null;
let knowledgeIndex = null;
let webSearchConfig = null;
let openWebSearchStatus = null;
let knowledgeHistory = [];
let knowledgeHistoryScrollTop = 0;
let knowledgeHistoryShouldStickToBottom = true;
let knowledgeHistorySaveTimer = null;
let knowledgeHistorySaveInFlight = false;
let knowledgeHistorySaveAgain = false;
let knowledgeLoading = false;
let knowledgeError = "";
let knowledgeRetrievalStatus = "";
let knowledgeReindexJob = null;
let leftPaneCollapsed = false;
let rightPaneCollapsed = false;
let chainDockCollapsed = true;
let leftPaneWidth = null;
const floatingPanelOffsets = { io: {}, skill: {}, model: {} };
const floatingPanelSizes = { io: {} };
const neighborHintOffsets = {};
const neighborGuideVisibleIds = new Set();
let edgeDimOpacity = 0.35;
let zoomSensitivity = 1.5;
const graphView = { x: 40, y: 34, scale: 0.88 };
let shouldAutoFitView = true;
let workspaceMode = "main";
let workspaceSwitchInFlight = false;
let activeSubtreePath = "";
let activeSubtreeFoldRoot = "";
const workspaceSnapshots = [];
let treeRegistry = { trees: [], activeMethod: "method" };
let viewTreeId = "";
let activeMethodTreeId = "method";
let maintenanceStatus = null;
const treeMarkdownCache = new Map();
let treeLoadController = null;
let treeLoadSequence = 0;
let modelAgentsLoaded = false;
let modelAgentsPromise = null;
let knowledgeConfigLoaded = false;
let knowledgeConfigPromise = null;
let serverFeaturesPromise = null;
let focusLensId = "";
let focusLensOpen = false;
const directRunPollers = new Map();
const directRunStates = new Map();
const directRunEtags = new Map();
const directRunPollRequests = new Map();
const deletedDirectRunIds = new Set();
const directRunDeletingNodes = new Set();
let activeDirectRunId = "";
let directRunDialogExpanded = false;
let directRunRenderPending = false;
let directRunTranscriptRunId = "";
let directRunTranscriptMessageSignature = "";
let directRunTranscriptFollowOutput = true;
let directRunTranscriptRendering = false;
let directRunConversationListSignature = "";
const card = {
  width: 520,
  height: 720,
  minWidth: 400,
  minHeight: 420,
  compactMinWidth: 340,
  compactMaxWidth: 480,
  compactMinHeight: 150,
  compactMaxHeight: 420,
  compactFocusMaxHeight: 560
};
const NODE_CARD_COMPACT_STORAGE_KEY = "taskTree.nodeCardCompact";
const PROJECT_OVERVIEW_SEEN_KEY = "taskTree.projectOverviewSeen";
const GRAPH_MAX_SCALE = 2.4;
const nodeDetailsOpenIds = new Set();
const renderedCompactNodeSizes = new Map();
const renderedCompactNodeKeys = new WeakMap();
let compactNodeMeasureFrame = 0;
let nodeCardCompact = (() => {
  try {
    const saved = localStorage.getItem(NODE_CARD_COMPACT_STORAGE_KEY);
    if (saved === null) return true;
    return saved !== "0" && saved !== "false";
  } catch {
    return true;
  }
})();

const els = {
  nodeMaterialsDialog: document.querySelector('#nodeMaterialsDialog'),
  nodeMaterialsTitle: document.querySelector('#nodeMaterialsTitle'),
  nodeMaterialsClose: document.querySelector('#nodeMaterialsClose'),
  nodeMaterialsAdd: document.querySelector('#nodeMaterialsAdd'),
  nodeMaterialsFileInput: document.querySelector('#nodeMaterialsFileInput'),
  nodeMaterialsStatus: document.querySelector('#nodeMaterialsStatus'),
  nodeMaterialsList: document.querySelector('#nodeMaterialsList'),
  directRunMaterialsBtn: document.querySelector('#directRunMaterialsBtn'),
  directRunUseMaterials: document.querySelector('#directRunUseMaterials'),
  graphPane: document.querySelector(".graphPane"),
  graphViewport: document.querySelector("#graphViewport"),
  graphCanvas: document.querySelector("#graphCanvas"),
  edges: document.querySelector("#edges"),
  edgeLabels: document.querySelector("#edgeLabels"),
  nodesLayer: document.querySelector("#nodesLayer"),
  focusLens: document.querySelector("#focusLens"),
  focusLensClose: document.querySelector("#focusLensClose"),
  focusLensTrail: document.querySelector("#focusLensTrail"),
  focusLensBody: document.querySelector("#focusLensBody"),
  directRunReopenBtn: document.querySelector("#directRunReopenBtn"),
  directRunDialog: document.querySelector("#directRunDialog"),
  directRunDialogTitle: document.querySelector("#directRunDialogTitle"),
  directRunDialogStatus: document.querySelector("#directRunDialogStatus"),
  directRunProgress: document.querySelector("#directRunProgress"),
  directRunError: document.querySelector("#directRunError"),
  directRunErrorDetails: document.querySelector("#directRunErrorDetails"),
  directRunErrorSummary: document.querySelector("#directRunErrorSummary"),
  directRunDialogClose: document.querySelector("#directRunDialogClose"),
  directRunExpandBtn: document.querySelector("#directRunExpandBtn"),
  directRunPrevBtn: document.querySelector("#directRunPrevBtn"),
  directRunNextBtn: document.querySelector("#directRunNextBtn"),
  directRunConversationSelect: document.querySelector("#directRunConversationSelect"),
  directRunDeleteBtn: document.querySelector("#directRunDeleteBtn"),
  directRunExportBtn: document.querySelector("#directRunExportBtn"),
  directRunStopBtn: document.querySelector("#directRunStopBtn"),
  directRunEditHint: document.querySelector("#directRunEditHint"),
  directRunCancelEditBtn: document.querySelector("#directRunCancelEditBtn"),
  directRunActionStatus: document.querySelector("#directRunActionStatus"),
  directRunTranscript: document.querySelector("#directRunTranscript"),
  directRunComposer: document.querySelector("#directRunComposer"),
  directRunMessageInput: document.querySelector("#directRunMessageInput"),
  directRunAttachBtn: document.querySelector("#directRunAttachBtn"),
  directRunFileInput: document.querySelector("#directRunFileInput"),
  directRunAttachments: document.querySelector("#directRunAttachments"),
  directRunSendBtn: document.querySelector("#directRunSendBtn"),
  nodeCount: document.querySelector("#nodeCount"),
  linkState: document.querySelector("#linkState"),
  saveState: document.querySelector("#saveState"),
  versionState: document.querySelector("#versionState"),
  versionPaneSummary: document.querySelector("#versionPaneSummary"),
  versionList: document.querySelector("#versionList"),
  addChildBtn: document.querySelector("#addChildBtn"),
  edgeDimOpacityInput: document.querySelector("#edgeDimOpacity"),
  zoomSensitivityInput: document.querySelector("#zoomSensitivity"),
  zoomSensitivityValue: document.querySelector("#zoomSensitivityValue"),
  nodeCardCompactBtn: document.querySelector("#nodeCardCompactBtn"),
  projectOverviewBtn: document.querySelector("#projectOverviewBtn"),
  focusLensOpenBtn: document.querySelector("#focusLensOpenBtn"),
  projectOverviewDialog: document.querySelector("#projectOverviewDialog"),
  projectOverviewClose: document.querySelector("#projectOverviewClose"),
  projectOverviewTitle: document.querySelector("#projectOverviewTitle"),
  projectOverviewMeta: document.querySelector("#projectOverviewMeta"),
  projectOverviewBody: document.querySelector("#projectOverviewBody"),
  layoutTreeBtn: document.querySelector("#layoutTreeBtn"),
  fitViewBtn: document.querySelector("#fitViewBtn"),
  embedExpandBtn: document.querySelector("#embedExpandBtn"),
  saveBtn: document.querySelector("#saveBtn"),
  reloadBtn: document.querySelector("#reloadBtn"),
  openInCodexBtn: document.querySelector("#openInCodexBtn"),
  codexThreadsBtn: document.querySelector("#codexThreadsBtn"),
  codexThreadMenu: document.querySelector("#codexThreadMenu"),
  codexParallelDialog: document.querySelector("#codexParallelDialog"),
  codexParallelClose: document.querySelector("#codexParallelClose"),
  parallelOpenTree: document.querySelector('#parallelOpenTree'),
  codexParallelForm: document.querySelector("#codexParallelForm"),
  codexParallelStageRail: document.querySelector("#codexParallelStageRail"),
  codexParallelObjectiveBar: document.querySelector("#codexParallelObjectiveBar"),
  codexParallelObjective: document.querySelector("#codexParallelObjective"),
  codexParallelRows: document.querySelector("#codexParallelRows"),
  codexParallelState: document.querySelector("#codexParallelState"),
  codexParallelGoalReview: document.querySelector("#codexParallelGoalReview"),
  codexParallelGoalLabel: document.querySelector("#codexParallelGoalLabel"),
  codexParallelGoalText: document.querySelector("#codexParallelGoalText"),
  codexParallelGoalStatus: document.querySelector("#codexParallelGoalStatus"),
  codexParallelGoalResult: document.querySelector("#codexParallelGoalResult"),
  codexParallelDeliveryTarget: document.querySelector("#codexParallelDeliveryTarget"),
  parallelOpenSourceTree: document.querySelector("#parallelOpenSourceTree"),
  codexParallelPlanTools: document.querySelector("#codexParallelPlanTools"),
  codexParallelAppendNode: document.querySelector("#codexParallelAppendNode"),
  codexParallelAddBranch: document.querySelector("#codexParallelAddBranch"),
  codexParallelTableWrap: document.querySelector("#codexParallelTableWrap"),
  codexParallelResume: document.querySelector("#codexParallelResume"),
  codexParallelEvidenceControls: document.querySelector("#codexParallelEvidenceControls"),
  codexParallelEvidenceReview: document.querySelector("#codexParallelEvidenceReview"),
  codexParallelEvidenceFile: document.querySelector("#codexParallelEvidenceFile"),
  codexParallelEvidenceResult: document.querySelector("#codexParallelEvidenceResult"),
  codexParallelRegenerate: document.querySelector("#codexParallelRegenerate"),
  shutdownBtn: document.querySelector("#shutdownBtn"),
  knowledgeState: document.querySelector("#knowledgeState"),
  knowledgePaneSummary: document.querySelector("#knowledgePaneSummary"),
  kbEnvInfo: document.querySelector("#kbEnvInfo"),
  kbLibrarySelect: document.querySelector("#kbLibrarySelect"),
  kbSearchAllLibraries: document.querySelector("#kbSearchAllLibraries"),
  kbLibraryStats: document.querySelector("#kbLibraryStats"),
  kbRetrievalDiversify: document.querySelector("#kbRetrievalDiversify"),
  kbRetrievalMaxChunks: document.querySelector("#kbRetrievalMaxChunks"),
  kbRetrievalMaxChunksVal: document.querySelector("#kbRetrievalMaxChunksVal"),
  kbRetrievalPool: document.querySelector("#kbRetrievalPool"),
  kbRetrievalPoolVal: document.querySelector("#kbRetrievalPoolVal"),
  kbRetrievalSaveBtn: document.querySelector("#kbRetrievalSaveBtn"),
  kbRetrievalStatus: document.querySelector("#kbRetrievalStatus"),
  kbReindexBtn: document.querySelector("#kbReindexBtn"),
  kbReindexAllBtn: document.querySelector("#kbReindexAllBtn"),
  kbQuestion: document.querySelector("#kbQuestion"),
  kbUseForModels: document.querySelector("#kbUseForModels"),
  kbUseWebSearch: document.querySelector("#kbUseWebSearch"),
  kbSearchBtn: document.querySelector("#kbSearchBtn"),
  kbAskBtn: document.querySelector("#kbAskBtn"),
  kbClearHistoryBtn: document.querySelector("#kbClearHistoryBtn"),
  kbIndexInfo: document.querySelector("#kbIndexInfo"),
  kbHistorySummary: document.querySelector("#kbHistorySummary"),
  kbHistory: document.querySelector("#kbHistory"),
  filePreviewDialog: document.querySelector("#filePreviewDialog"),
  filePreviewTitle: document.querySelector("#filePreviewTitle"),
  filePreviewContent: document.querySelector("#filePreviewContent"),
  filePreviewClose: document.querySelector("#filePreviewClose"),
  layoutMain: document.querySelector(".layout"),
  chainAutoAdvanceBtn: document.querySelector("#chainAutoAdvanceBtn"),
  chainDock: document.querySelector(".chainDock"),
  chainDockSummary: document.querySelector("#chainDockSummary"),
  toggleChainDockBtn: document.querySelector("#toggleChainDockBtn"),
  chainSlot: document.querySelector("#chainSlot"),
  chainClearBtn: document.querySelector("#chainClearBtn"),
  chainLoopHelpBtn: document.querySelector("#chainLoopHelpBtn"),
  chainLoopHelpDialog: document.querySelector("#chainLoopHelpDialog"),
  chainLoopHelpClose: document.querySelector("#chainLoopHelpClose"),
  chainLoopHelpPort: document.querySelector("#chainLoopHelpPort"),
  chainLoopHelpPrompt: document.querySelector("#chainLoopHelpPrompt"),
  chainLoopHelpCopyBtn: document.querySelector("#chainLoopHelpCopyBtn"),
  chainLoopCmdCopyBtn: document.querySelector("#chainLoopCmdCopyBtn"),
  chainRunBtn: document.querySelector("#chainRunBtn"),
  projectSwitchBtn: document.querySelector("#projectSwitchBtn"),
  projectSwitchName: document.querySelector("#projectSwitchName"),
  projectMenu: document.querySelector("#projectMenu"),
  workspaceBanner: document.querySelector("#workspaceBanner"),
  workspaceTopic: document.querySelector("#workspaceTopic"),
  workspaceBannerExitBtn: document.querySelector("#workspaceBannerExitBtn"),
  workspaceBannerEnterBtn: document.querySelector("#workspaceBannerEnterBtn"),
  workspaceSwitchStatus: document.querySelector("#workspaceSwitchStatus"),
  workspaceBannerOpenBtn: document.querySelector("#workspaceBannerOpenBtn"),
  subtitle: document.querySelector("#subtitle"),
  treeSelect: document.querySelector("#treeSelect"),
  createTreeQuickBtn: document.querySelector("#createTreeQuickBtn"),
  activeMethodBadge: document.querySelector("#activeMethodBadge"),
  setActiveMethodBtn: document.querySelector("#setActiveMethodBtn"),
  createTreeBtn: document.querySelector("#createTreeBtn"),
  maintenanceState: document.querySelector("#maintenanceState"),
  toggleLeftPaneBtn: document.querySelector("#toggleLeftPaneBtn"),
  toggleRightPaneBtn: document.querySelector("#toggleRightPaneBtn"),
  leftPaneResizeHandle: document.querySelector("[data-pane-resize='left']")
};

function parseMarkdown(markdown) {
  const lines = markdown.split(/\r?\n/);
  const parsedNodes = [];
  const parsedEdges = [];
  const graphState = { current: "", next: "", nextPlan: "", chain: "", chainAutoAdvance: false, chainForceNext: "", chainRunStatus: "" };
  let mode = "nodes";
  let current = null;
  let activeField = null;

  function commit() {
    if (!current) return;
    if (current.kind === "edge") parsedEdges.push(current);
    else parsedNodes.push(current);
  }

  for (const line of lines) {
    if (/^#\s+Edges\s*$/i.test(line.trim())) {
      commit();
      current = null;
      activeField = null;
      mode = "edges";
      continue;
    }

    if (/^#\s+GraphState\s*$/i.test(line.trim())) {
      commit();
      current = null;
      activeField = null;
      mode = "state";
      continue;
    }

    if (mode === "state") {
      const stateField = line.match(/^-\s+(Current|Next|NextPlan|Chain|ChainAutoAdvance|ChainForceNext|ChainRunStatus):\s*(.*)$/);
      if (stateField) {
        if (stateField[1] === "Current") graphState.current = sanitizeId(stateField[2]);
        if (stateField[1] === "Next") graphState.next = sanitizeId(stateField[2]);
        if (stateField[1] === "NextPlan") graphState.nextPlan = stateField[2].trim();
        if (stateField[1] === "Chain") graphState.chain = stateField[2].trim();
        if (stateField[1] === "ChainAutoAdvance") graphState.chainAutoAdvance = /^(true|yes|1|是|on)$/i.test(stateField[2].trim());
        if (stateField[1] === "ChainForceNext") graphState.chainForceNext = sanitizeId(stateField[2]);
        if (stateField[1] === "ChainRunStatus") graphState.chainRunStatus = stateField[2].trim().toLowerCase();
      }
      continue;
    }

    const edgeHeading = line.match(/^##\s+([A-Za-z0-9_-]+)\s*(?:-\s*(.*))?$/);
    if (mode === "edges" && edgeHeading) {
      commit();
      current = {
        kind: "edge",
        id: edgeHeading[1].trim(),
        endpoints: [],
        labelX: null,
        labelY: null,
        offsetX: 0,
        offsetY: 0,
        label: edgeHeading[2]?.trim() || "",
        notes: ""
      };
      activeField = null;
      continue;
    }

    const nodeHeading = line.match(/^##\s+([A-Za-z0-9_-]+)\s+-\s+(.+)$/);
    if (mode === "nodes" && nodeHeading) {
      commit();
      current = {
        kind: "node",
        id: nodeHeading[1].trim(),
        title: nodeHeading[2].trim(),
        x: null,
        y: null,
        width: null,
        height: null,
        completion: "",
        problem: "",
        approach: "",
        input: "",
        output: "",
        metrics: "",
        notes: "",
        currentResult: "",
        rootCauseAnalysis: "",
        caseStudy: "",
        nextIdea: "",
        selectedSkills: "",
        legacyParent: "",
        folded: false,
        subtreeFile: "",
        subtreeCount: 0,
        readStatus: "",
        readFingerprint: "",
        codeLoc: ""
      };
      activeField = null;
      continue;
    }

    if (!current) continue;

    const nodeField = line.match(/^-\s+(Position|Size|Completion|Problem|Approach|Input|Output|Metrics|Notes|CurrentResult|RootCauseAnalysis|CaseStudy|NextIdea|SelectedSkills|CodeLoc|Parent|Status|Folded|SubtreeFile|SubtreeCount|ReadStatus|ReadFingerprint):\s*(.*)$/);
    if (current.kind === "node" && nodeField) {
      activeField = nodeFieldLabels[nodeField[1]] || (nodeField[1] === "Parent" ? "legacyParent" : null);
      if (nodeField[1] === "Status") activeField = "completion";
      if (!activeField) continue;
      if (activeField === "position") {
        const [x, y] = nodeField[2].split(",").map((part) => Number(part.trim()));
        current.x = Number.isFinite(x) ? x : null;
        current.y = Number.isFinite(y) ? y : null;
      } else if (activeField === "size") {
        const [width, height] = nodeField[2].split(",").map((part) => Number(part.trim()));
        current.width = Number.isFinite(width) ? width : null;
        current.height = Number.isFinite(height) ? height : null;
      } else if (activeField === "folded") {
        current.folded = /^(true|yes|1|是|已折叠)$/i.test(nodeField[2].trim());
      } else if (activeField === "subtreeCount") {
        current.subtreeCount = Number(nodeField[2]) || 0;
      } else {
        current[activeField] = nodeField[2].trim();
      }
      continue;
    }

    const edgeField = line.match(/^-\s+(Endpoints|LabelPosition|LabelOffset|Label|Notes):\s*(.*)$/);
    if (current.kind === "edge" && edgeField) {
      activeField = edgeFieldLabels[edgeField[1]];
      if (activeField === "endpoints") current.endpoints = parseEndpointList(edgeField[2]);
      else if (activeField === "labelPosition") {
        const [x, y] = edgeField[2].split(",").map((part) => Number(part.trim()));
        current.labelX = Number.isFinite(x) ? x : null;
        current.labelY = Number.isFinite(y) ? y : null;
      }
      else if (activeField === "labelOffset") {
        const [x, y] = edgeField[2].split(",").map((part) => Number(part.trim()));
        current.offsetX = Number.isFinite(x) ? x : 0;
        current.offsetY = Number.isFinite(y) ? y : 0;
      }
      else current[activeField] = edgeField[2].trim();
      continue;
    }

    const noteItem = line.match(/^\s{2}-\s?(.*)$/);
    if (noteItem && activeField) {
      const value = noteItem[1].trim();
      if (activeField === "endpoints") current.endpoints.push(...parseEndpointList(value));
      else if (activeField === "selectedSkills") {
        current.selectedSkills = current.selectedSkills
          ? `${current.selectedSkills}, ${value}`
          : value;
      } else current[activeField] = current[activeField] ? `${current[activeField]}\n${value}` : value;
      continue;
    }

    if (line.trim() && activeField && activeField !== "position") {
      current[activeField] = current[activeField] ? `${current[activeField]}\n${line.trim()}` : line.trim();
    }
  }

  commit();

  for (const node of parsedNodes) {
    if (!node.legacyParent) continue;
    parsedEdges.push({
      kind: "edge",
      id: nextEdgeId(parsedEdges),
      endpoints: [node.legacyParent, node.id],
      label: "父子/拆分",
      notes: ""
    });
  }

  return { nodes: parsedNodes, edges: normalizeEdges(parsedEdges, parsedNodes), graphState };
}

function toMarkdown(nextNodes, nextEdges) {
  const header = [
    "# LLM Task Graph",
    "",
    "> 这个文件是大模型和前端共同维护的任务图。节点保存问题空间，边保存节点之间的关系；每条边只连接两个节点。",
    ""
  ];

  const nodeBody = nextNodes.map((node) => [
    `## ${node.id} - ${node.title}`,
    "",
    bulletBlock("Position", hasPosition(node) ? `${Math.round(node.x)},${Math.round(node.y)}` : ""),
    bulletBlock("Size", hasSize(node) ? `${Math.round(node.width)},${Math.round(node.height)}` : ""),
    bulletBlock("Completion", node.completion),
    bulletBlock("Problem", node.problem),
    bulletBlock("Approach", node.approach),
    bulletBlock("Input", node.input),
    bulletBlock("Output", node.output),
    bulletBlock("Metrics", node.metrics),
    bulletBlock("Notes", node.notes),
    bulletBlock("CodeLoc", node.codeLoc),
    bulletBlock("CurrentResult", node.currentResult),
    bulletBlock("RootCauseAnalysis", node.rootCauseAnalysis),
    bulletBlock("CaseStudy", node.caseStudy),
    bulletBlock("NextIdea", node.nextIdea),
    bulletBlock("SelectedSkills", formatSelectedSkillsForMarkdown(node.selectedSkills)),
    isNodeFolded(node) ? bulletBlock("Folded", "true") : "",
    isNodeFolded(node) ? bulletBlock("SubtreeFile", node.subtreeFile) : "",
    isNodeFolded(node) ? bulletBlock("SubtreeCount", String(node.subtreeCount || 0)) : "",
    isNodeReadDone(node) ? bulletBlock("ReadStatus", node.readStatus) : "",
    isNodeReadDone(node) ? bulletBlock("ReadFingerprint", node.readFingerprint) : ""
  ].filter(Boolean).join("\n"));

  const edgeBody = nextEdges.map((edge) => [
    `## ${edge.id} - ${edge.label || "未命名关系"}`,
    "",
    bulletBlock("Endpoints", edge.endpoints.join(", ")),
    bulletBlock("LabelOffset", hasEdgeLabelOffset(edge) ? `${Math.round(edge.offsetX)},${Math.round(edge.offsetY)}` : ""),
    bulletBlock("Label", edge.label),
    bulletBlock("Notes", edge.notes)
  ].join("\n"));

  const stateBody = [
    "# GraphState",
    "",
    bulletBlock("Current", currentFocusId),
    bulletBlock("Next", nextFocusId),
    bulletBlock("NextPlan", nextPlan),
    chainText ? bulletBlock("Chain", chainText) : "",
    chainAutoAdvance ? bulletBlock("ChainAutoAdvance", "true") : "",
    chainForceNext ? bulletBlock("ChainForceNext", chainForceNext) : "",
    chainRunStatus ? bulletBlock("ChainRunStatus", chainRunStatus) : ""
  ].filter(Boolean).join("\n");

  return `${header.join("\n")}${nodeBody.join("\n\n")}\n\n${stateBody}\n\n# Edges\n\n${edgeBody.join("\n\n")}\n`;
}

function bulletBlock(label, value) {
  const normalized = String(value ?? "").trim();
  if (!normalized) return `- ${label}:`;
  const lines = normalized.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return `- ${label}: ${lines[0] || ""}`;
  return [`- ${label}:`, ...lines.map((line) => `  - ${line}`)].join("\n");
}

const NODE_READ_CONTENT_FIELDS = [
  "title",
  "completion",
  "problem",
  "approach",
  "input",
  "output",
  "metrics",
  "notes",
  "currentResult",
  "rootCauseAnalysis",
  "caseStudy",
  "nextIdea",
  "selectedSkills"
];

function hashNodeReadContent(node) {
  const payload = NODE_READ_CONTENT_FIELDS.map((field) => String(node?.[field] || "")).join("\x1e");
  let hash = 5381;
  for (let i = 0; i < payload.length; i += 1) {
    hash = ((hash << 5) + hash) ^ payload.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

function isNodeReadDone(node) {
  return String(node?.readStatus || "").trim() === "已经读完";
}

function markNodeReadDone(node, on) {
  if (!node) return;
  if (on) {
    node.readStatus = "已经读完";
    node.readFingerprint = hashNodeReadContent(node);
  } else {
    node.readStatus = "";
    node.readFingerprint = "";
  }
}

function syncReadFingerprintIfMarked(node) {
  if (!node || !isNodeReadDone(node)) return;
  node.readFingerprint = hashNodeReadContent(node);
}

function reconcileNodeReadStatus(node) {
  if (!node || !isNodeReadDone(node)) return;
  const stored = String(node.readFingerprint || "").trim();
  const current = hashNodeReadContent(node);
  if (!stored || stored !== current) {
    node.readStatus = "";
    node.readFingerprint = "";
  }
}

function readDoneButton(node) {
  const active = isNodeReadDone(node);
  return `<button type="button" data-action="toggle-read" class="readDoneBtn${active ? " active" : ""}" title="${active ? "取消已经读完" : "标记已经读完"}">读</button>`;
}

function formatSelectedSkillsForMarkdown(value) {
  const skills = parseSelectedSkills(value);
  return skills.size ? [...skills].join(", ") : "";
}

function renderTree({ repairWideRow = false } = {}) {
  subtreePresentationRenderPending = false;
  els.nodeCount.textContent = `${nodes.length} nodes · ${edges.length} edges`;
  els.linkState.textContent = draftLink ? " · 正在拖动连接线" : "";
  const positionsChanged = ensureNodePositions({ repairWideRow });
  for (const node of nodes) ensureNodeSize(node);
  const highlights = getFocusHighlights();
  const { canvasWidth, canvasHeight } = updateGraphCanvasSize();
  applyGraphTransform();
  els.nodesLayer.innerHTML = "";
  const chainIds = new Set(parseChainIds(chainText));

  for (const node of nodes) {
    const nodeCard = document.createElement("article");
    nodeCard.className = `graphNode${node.id === selectedId ? " selected" : ""}`;
    if (isNodeFolded(node)) nodeCard.classList.add("folded");
    if (isNodeComplete(node)) nodeCard.classList.add("completed");
    if (isNodeReadDone(node)) nodeCard.classList.add("readDone");
    if (chainIds.has(node.id)) nodeCard.classList.add("inChain");
    if (node.id === editNodeId) nodeCard.classList.add("editing");
    if (highlights.currentNodes.has(node.id)) nodeCard.classList.add("currentPath");
    if (highlights.nextNodes.has(node.id)) nodeCard.classList.add("nextPath");
    if (node.id === currentFocusId) nodeCard.classList.add("currentFocus");
    if (node.id === nextFocusId) nodeCard.classList.add("nextFocus");
    if (nodeCardCompact && node.id !== editNodeId) nodeCard.classList.add("compactCard");
    nodeCard.style.left = `${node.x}px`;
    nodeCard.style.top = `${node.y}px`;
    nodeCard.style.width = `${nodeWidth(node)}px`;
    nodeCard.style.height = `${displayNodeHeight(node)}px`;
    nodeCard.dataset.nodeId = node.id;
    nodeCard.innerHTML = `${renderMacroNodeSummary(node, highlights)}${renderNodeCard(node)}`;
    wireNodeCard(nodeCard, node.id);
    wireCodeLocLinks(nodeCard);
    els.nodesLayer.appendChild(nodeCard);
  }
  measureRenderedCompactNodes();
  updateGraphCanvasSize();
  renderIoPreview(highlights);
  renderSkillPanel(highlights);
  renderNeighborGuides();
  renderChainDock();
  renderWorkspaceBanner();
  syncFocusLensToolbarButton();

  rerenderEdges();
  if (focusLensOpen) renderFocusLens();
  refreshVisibleNodeMaterials();
  if (offlineMode) {
    for (const input of els.nodesLayer.querySelectorAll('input,textarea')) input.readOnly = true;
  }
  if (positionsChanged && !dirty && !saveInFlight) markDirty("将整理节点位置并按编号顺序排列");
}

// Subtree controls are delegated from the stable layer because node cards are
// rebuilt after every selection, save, zoom and focus-lens update.
els.nodesLayer?.addEventListener("click", (event) => {
  const action = event.target.closest?.("[data-action='toggle-fold'], [data-action='edit-subtree'], [data-action='manage-subtree']");
  const card = action?.closest?.("[data-node-id]");
  if (!action || !card || !els.nodesLayer.contains(action)) return;
  event.preventDefault();
  event.stopPropagation();
  handleSubtreeAction(action.dataset.action, card.dataset.nodeId)
    .catch((error) => setSaveState(`子树操作失败：${error.message}`));
});

const subtreePresentations = new Map();
let presentationGeneration = 0;
let subtreePresentationRenderPending = false;
let treeInputComposing = false;

document.addEventListener('compositionstart', () => { treeInputComposing = true; }, true);
document.addEventListener('compositionend', () => { treeInputComposing = false; }, true);

function backgroundTreeRenderBlocked() {
  // Autosave can clear dirty while the user is still typing. Keep the actual
  // editor (and its selection/IME state) alive until editing has ended.
  const active = document.activeElement;
  return treeInputComposing || !!active?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
    || !!active?.isContentEditable;
}

function flushSubtreePresentationRender() {
  if (subtreePresentationRenderPending && !backgroundTreeRenderBlocked()) renderTree();
}

function presentedNode(node) {
  const child = subtreePresentations.get(node.subtreeFile);
  const rootNode = child?.nodes.find(item => item.id === node.id);
  const view = TaskTreePresentation.overview(node, {children: child?.nodes || [], rootNode});
  return {...node, title: view.title, problem: node.problem || view.problem,
    currentResult: (!node.currentResult || /^本轮已交付/.test(node.currentResult)) && rootNode?.currentResult ? rootNode.currentResult : node.currentResult || '',
    approach: node.approach || rootNode?.approach || '', output: node.output || rootNode?.output || '',
    metrics: node.metrics || rootNode?.metrics || ''};
}

async function refreshSubtreePresentations() {
  const generation = ++presentationGeneration;
  const links = [...new Set(nodes.map(node => node.subtreeFile).filter(Boolean))];
  let cursor = 0;
  await Promise.all(Array.from({length: Math.min(6, links.length)}, async () => {
    while (cursor < links.length) {
      const path = links[cursor++];
      try {
        let markdown;
        if (offlineMode) markdown = window.__taskTreeOffline.subtrees[path];
        else {
          const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(path)}`);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          markdown = (await response.json()).markdown;
        }
        if (generation !== presentationGeneration) return;
        subtreePresentations.set(path, parseMarkdown(markdown));
      } catch (error) {
        if (generation !== presentationGeneration) return;
        subtreePresentations.delete(path);
        console.warn('子树摘要读取失败', path, error.message);
      }
    }
  }));
  if (generation === presentationGeneration && links.length) {
    subtreePresentationRenderPending = true;
    flushSubtreePresentationRender();
  }
}

function renderMacroNodeSummary(node) {
  const child = subtreePresentations.get(node.subtreeFile);
  const view = TaskTreePresentation.overview(node, {children: child?.nodes || [], rootNode: child?.nodes.find(item => item.id === node.id)});
  const meta = [node.completion, node.subtreeFile ? `${Math.max(0, (Number(node.subtreeCount) || 1) - 1)} 个子主题` : ''].filter(Boolean).join(' · ');
  return `
    <span class="nodeMacroSummary" aria-label="${attr(view.title)}">
      <strong class="nodeMacroTitle" data-node-text-field="title" title="${attr(view.title)}">${escapeHtml(view.title)}</strong>
      <small class="nodeMacroMeta">${escapeHtml(meta)}</small>
    </span>
  `;
}

function renderProjectOverview() {
  if (!els.projectOverviewBody) return;
  const tree = currentTreeEntry();
  const root = nodes.find((node) => node.id === "ROOT") || nodes[0];
  const current = nodes.find((node) => node.id === currentFocusId);
  const next = nodes.find((node) => node.id === nextFocusId);
  if (els.projectOverviewTitle) els.projectOverviewTitle.textContent = tree?.title || "项目回顾";
  if (els.projectOverviewMeta) {
    els.projectOverviewMeta.textContent = "一眼看清现在";
  }

  if (!nodes.length) {
    els.projectOverviewBody.innerHTML = '<p class="overviewEmpty">当前树还没有节点。</p>';
    return;
  }

  const purpose = overviewFirstLine(root?.problem || root?.title, "尚未记录根本目的。", 56);
  const active = next || current || root;
  const progress = overviewGlanceStatus(active?.currentResult || root?.currentResult, "还没有可靠的进度结论。", 88);
  const problem = overviewFirstLine(
    String(active?.problem || root?.problem || "").replace(/^\[子树\]\s*/, ""),
    "还没有记录当前问题。",
    64
  );
  const activeLabel = active ? `${active.id} · ${active.title || "未命名节点"}` : "尚未指定当前阶段";
  els.projectOverviewBody.innerHTML = `
    <section class="overviewThreePart overviewThreePart--purpose">
      <span class="overviewLargeLabel">根本目标</span>
      <p>${escapeHtml(purpose)}</p>
    </section>
    <section class="overviewThreePart overviewThreePart--progress">
      <span class="overviewLargeLabel">当前进度</span>
      <h3>${escapeHtml(activeLabel)}</h3>
      <p>${escapeHtml(progress)}</p>
    </section>
    <section class="overviewThreePart overviewThreePart--problem">
      <span class="overviewLargeLabel">当前问题</span>
      <p>${escapeHtml(problem)}</p>
    </section>
  `;
}

function focusLensText(value, fallback, maxChars = 360) {
  const text = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" ");
  return clipCardText(text || fallback, maxChars);
}

function focusLensFullText(value, fallback = "未填写") {
  const text = String(value || "").trim();
  return escapeHtml(text || fallback);
}

function renderFocusLensDetail(label, value) {
  if (!String(value || "").trim()) return "";
  return `<section class="focusLensDetailRow">
    <h4>${escapeHtml(label)}</h4>
    <p${selectionFieldAttr(label)}>${focusLensFullText(value)}</p>
  </section>`;
}

function syncFocusLensToolbarButton() {
  if (!els.focusLensOpenBtn) return;
  const visible = focusLensOpen && !els.focusLens?.hidden;
  const targetId = focusLensId || selectedId || nextFocusId || currentFocusId || "ROOT";
  const target = nodes.find((node) => node.id === targetId);
  els.focusLensOpenBtn.classList.toggle("is-active", visible);
  els.focusLensOpenBtn.setAttribute("aria-pressed", String(visible));
  els.focusLensOpenBtn.disabled = nodes.length === 0;
  els.focusLensOpenBtn.title = visible
    ? "关闭焦点透镜并定位到当前节点"
    : `对${target?.title || targetId || "当前节点"}打开焦点透镜`;
}

function focusLensRelations(nodeId) {
  const rootId = nodes.some((node) => node.id === "ROOT") ? "ROOT" : nodes[0]?.id;
  if (!rootId || !nodeId) return { parents: [], children: [] };
  const adjacency = buildSpanningTreeAdjacency(rootId);
  let parent = "";
  for (const [candidate, children] of adjacency) {
    if (children.includes(nodeId)) {
      parent = candidate;
      break;
    }
  }
  return {
    parents: parent ? [parent] : [],
    children: (adjacency.get(nodeId) || []).filter((id) => id !== nodeId)
  };
}

function renderFocusLensRelation(label, ids, direction) {
  const items = ids.map((id) => {
    const node = nodes.find((item) => item.id === id);
    if (!node) return "";
    return `<button type="button" class="focusLensRelation" data-focus-lens-node="${attr(id)}" aria-label="${attr(`${node.title || id}，${node.completion || "未开始"}`)}">
      <span class="focusLensRelationId">${escapeHtml(id)}</span>
      <strong>${escapeHtml(node.title || "未命名节点")}</strong>
    </button>`;
  }).join("");
  return `<section class="focusLensRelations focusLensRelations--${direction}" tabindex="0" aria-label="${attr(label)}">
    <h3>${escapeHtml(label)}</h3>
    <div class="focusLensRelationList">${items || `<p class="focusLensRelationEmpty">${direction === "before" ? "这里是起点" : "这里暂时没有下游节点"}</p>`}</div>
  </section>`;
}

function renderFocusLens() {
  if (!els.focusLens || !els.focusLensBody || !focusLensOpen) return;
  const rawNode = nodes.find((item) => item.id === focusLensId);
  const node = rawNode ? presentedNode(rawNode) : null;
  if (!node) {
    closeFocusLens({ locate: false });
    return;
  }
  const path = getPathToNode(node.id).nodes;
  if (els.focusLensTrail) {
    els.focusLensTrail.innerHTML = path.map((id, index) => {
      const item = nodes.find((candidate) => candidate.id === id);
      const separator = index ? '<span aria-hidden="true">›</span>' : "";
      return `${separator}<button type="button" class="focusLensCrumb${id === node.id ? " is-active" : ""}" data-focus-lens-node="${attr(id)}">${escapeHtml(item?.title || id)}</button>`;
    }).join("");
  }
  const relations = focusLensRelations(node.id);
  const inChain = parseChainIds(chainText).includes(node.id);
  const activeMethod = isViewingActiveMethodTree();
  const actionsOpen = Boolean(els.focusLensBody.querySelector(".focusLensActionsMenu")?.open);
  const sameNode = els.focusLensBody.querySelector(".focusLensCenter")?.dataset.nodeEditorId === node.id;
  const scrollPositions = sameNode ? Array.from(els.focusLensBody.children, (pane) => pane.scrollTop) : [];
  const bodyScrollTop = sameNode ? els.focusLensBody.scrollTop : 0;
  const detailsOpen = sameNode && Boolean(els.focusLensBody.querySelector(".focusLensDetails")?.open);
  els.focusLensBody.innerHTML = `
    ${renderFocusLensRelation("从哪里来", relations.parents, "before")}
    <article class="focusLensCenter" data-node-editor-id="${attr(node.id)}" tabindex="0" aria-label="当前节点详情">
      <header class="focusLensCenterHeader">
        <div class="focusLensCenterIdentity">
          <span class="focusLensNodeId">${escapeHtml(node.id)}</span>
          <h2>${escapeHtml(node.title || "未命名节点")}</h2>
        </div>
        <div class="focusLensHeaderActions">
          <span class="focusLensStatus">${escapeHtml(node.completion || "未开始")}</span>
          <button type="button" class="focusLensDirectRunButton" data-focus-lens-action="materials" aria-label="节点资料" title="添加、选择节点图片和文档">📎</button>
          <button type="button" class="focusLensDirectRunButton" data-focus-lens-action="run-agent" aria-label="执行此节点" title="执行此节点；模型按需拆分并行">▶</button>
        </div>
      </header>
      ${isNodeFolded(node) && node.subtreeFile ? '<button type="button" class="subtreeEnterButton" data-focus-lens-action="open-subtree">去到子树 →</button>' : ''}
      <details class="focusLensActionsMenu"${actionsOpen ? " open" : ""}>
        <summary>节点操作</summary>
        <div class="focusLensActionBar" aria-label="当前节点操作">
          <button type="button" class="${node.id === currentFocusId ? "is-active" : ""}" data-focus-lens-action="set-current" aria-pressed="${node.id === currentFocusId}">● 设为当前</button>
          <button type="button" class="${node.id === nextFocusId ? "is-active" : ""}" data-focus-lens-action="set-next" aria-pressed="${node.id === nextFocusId}">◆ 设为下一步</button>
          ${activeMethod ? `<button type="button" class="${inChain ? "is-active" : ""}" data-focus-lens-action="toggle-chain" aria-pressed="${inChain}">${inChain ? "⊖ 移出执行链" : "⊕ 加入执行链"}</button>` : ""}
          <button type="button" class="${isNodeComplete(node) ? "is-active" : ""}" data-focus-lens-action="toggle-complete" aria-pressed="${isNodeComplete(node)}">✓ ${isNodeComplete(node) ? "已完成" : "标记完成"}</button>
          <button type="button" data-focus-lens-action="edit-node">✎ 编辑完整节点</button>
        </div>
      </details>
      <div class="focusLensFields">
        ${nodeTaskDetailBox(node)}
        ${renderFocusLensDetail("背景", node.notes)}
        <section class="focusLensField focusLensField--problem">
          <h3>问题</h3>
          <p data-node-text-field="problem">${focusLensFullText(node.problem, "尚未记录要解决的问题。")}</p>
        </section>
        <section class="focusLensField focusLensField--approach">
          <h3>思路</h3>
          <p data-node-text-field="approach">${focusLensFullText(node.approach, "尚未记录解决思路。")}</p>
        </section>
        <section class="focusLensField focusLensField--result">
          <h3>结果</h3>
          <p data-node-text-field="currentResult">${focusLensFullText(node.currentResult, "尚未记录验证结果。")}</p>
        </section>
        ${renderFocusLensDetail("评价标准", node.metrics)}
      </div>
      <section class="focusLensNextWork">
        <header>
          <h3>下一步</h3>
        </header>
        <textarea class="focusLensNextIdeaInput" ${offlineMode ? 'readonly aria-label="下一步（离线只读）"' : ''} data-focus-lens-next-idea="${attr(node.id)}" placeholder="${offlineMode ? '未填写' : '写一句可执行的话，并说明服务的方向和完成判据'}">${escapeHtml(node.nextIdea || "")}</textarea>
        ${nodeEditorMaterialBox(node.id)}
      </section>
      <details class="focusLensDetails"${detailsOpen ? " open" : ""}>
        <summary>更多详情</summary>
        <div class="focusLensDetailsBody">
          ${renderFocusLensDetail("输入", node.input)}
          ${renderFocusLensDetail("输出", node.output)}
          ${renderFocusLensDetail("根因", node.rootCauseAnalysis)}
          ${renderFocusLensDetail("案例", node.caseStudy)}
          ${renderFocusLensDetail("代码与证据", node.codeLoc)}
          ${renderFocusLensDetail("已选能力", node.selectedSkills)}
          ${![node.input, node.output, node.rootCauseAnalysis, node.caseStudy, node.codeLoc, node.selectedSkills].some((value) => String(value || "").trim())
            ? '<p class="focusLensDetailsEmpty">这个节点还没有更多详情。</p>'
            : ""}
        </div>
      </details>
    </article>
    ${renderFocusLensRelation("接下来通向", relations.children, "after")}
  `;
  Array.from(els.focusLensBody.children).forEach((pane, index) => { pane.scrollTop = scrollPositions[index] || 0; });
  els.focusLensBody.scrollTop = bodyScrollTop;
  refreshVisibleNodeMaterials();
}

function openFocusLens(nodeId, { preserveActions = false } = {}) {
  const node = nodes.find((item) => item.id === nodeId) || nodes.find((item) => item.id === selectedId) || nodes[0];
  if (!node || !els.focusLens) return;
  if (els.projectOverviewDialog?.open) els.projectOverviewDialog.close();
  if (!preserveActions && els.focusLensBody) els.focusLensBody.innerHTML = "";
  focusLensId = node.id;
  focusLensOpen = true;
  selectedId = node.id;
  ioPreviewNodeId = node.id;
  els.focusLens.hidden = false;
  els.graphPane?.classList.add("has-focus-lens");
  renderFocusLens();
  renderTree();
  syncFocusLensToolbarButton();
}

function closeFocusLens({ locate = true } = {}) {
  const nodeId = focusLensId;
  focusLensOpen = false;
  focusLensId = "";
  if (els.focusLens) els.focusLens.hidden = true;
  els.graphPane?.classList.remove("has-focus-lens");
  syncFocusLensToolbarButton();
  if (locate && nodeId && nodes.some((node) => node.id === nodeId)) focusNodeInView(nodeId);
}

function resolveLensFocus(event) {
  const cardId = event?.target?.closest?.(".graphNode")?.dataset?.nodeId;
  if (cardId && nodes.some((node) => node.id === cardId)) return cardId;
  const point = graphPoint(event.clientX, event.clientY);
  let closest = null;
  let distance = Infinity;
  for (const node of nodes) {
    const centerX = (node.x || 0) + nodeWidth(node) / 2;
    const centerY = (node.y || 0) + displayNodeHeight(node) / 2;
    const nextDistance = Math.hypot(point.x - centerX, point.y - centerY);
    if (nextDistance < distance) {
      closest = node.id;
      distance = nextDistance;
    }
  }
  return closest || selectedId || nextFocusId || "ROOT";
}

function overviewFirstLine(value, fallback, maxChars = 180) {
  const line = String(value || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  return clipCardText((line || fallback).replace(/^[-*]\s+/, ""), maxChars);
}

function overviewGlanceStatus(value, fallback, maxChars = 88) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  const clauses = text.split(/[。！？；;]/).map((item) => item.trim()).filter(Boolean);
  let lead = clauses[0] || text;
  const colon = lead.indexOf("：");
  if (colon >= 6) lead = lead.slice(0, colon);
  const gap = clauses.find((item, index) => index > 0 && /(?:^|，)(仍|尚|还|待|缺|未能|未验证)/.test(item));
  return clipCardText([lead, gap].filter(Boolean).join("；") || fallback, maxChars);
}

function overviewStatus(node) {
  const status = String(node?.completion || "").trim() || "未开始";
  const focus = [node?.id === currentFocusId ? "Current" : "", node?.id === nextFocusId ? "Next" : ""].filter(Boolean);
  return [...focus, status].join(" · ") || "未开始";
}

function focusProjectOverviewNode(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  els.projectOverviewDialog?.close();
  setGraphView("tree");
  focusNodeInView(nodeId);
}

function setProjectOverviewNext(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  nextFocusId = nodeId;
  selectedId = nodeId;
  ioPreviewNodeId = nodeId;
  saveUserGraphStateFocus();
  markDirty(`将修改下一步推进节点为${nodeTitle(nodeId)}`);
  renderTree();
  renderProjectOverview();
}

function openProjectOverview() {
  if (!els.projectOverviewDialog) return;
  renderProjectOverview();
  if (!els.projectOverviewDialog.open) els.projectOverviewDialog.showModal();
}

function overviewDailyStorageKey() {
  const day = new Date().toLocaleDateString("en-CA");
  return `${PROJECT_OVERVIEW_SEEN_KEY}.${location.host}.${viewTreeId}.${day}`;
}

function maybeOpenDailyProjectOverview() {
  if (offlineMode) return;
  if (snapshotMode || embedMode || workspaceMode !== "main" || !isViewingActiveMethodTree() || nodes.length < 2) return;
  const anotherModalIsOpen = [...document.querySelectorAll("dialog[open]")]
    .some((dialog) => dialog !== els.projectOverviewDialog);
  if (anotherModalIsOpen) return;
  try {
    const key = overviewDailyStorageKey();
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
  } catch {
    // Daily recall remains optional when storage is unavailable.
  }
  openProjectOverview();
}

function renderIoPreview(highlights) {
  if (!ioPreviewNodeId) return;
  const node = nodes.find((item) => item.id === ioPreviewNodeId);
  if (!node) return;
  const preview = document.createElement("aside");
  preview.className = "ioPreview";
  if (highlights.currentNodes.has(node.id)) preview.classList.add("currentPath");
  if (highlights.nextNodes.has(node.id)) preview.classList.add("nextPath");
  const savedSize = floatingPanelSizes.io[node.id];
  const width = savedSize?.width ?? 360;
  const height = savedSize?.height ?? nodeHeight(node);
  const gap = 14;
  const baseX = (node.x || 0) - width - gap;
  const baseY = node.y || 0;
  const offset = floatingPanelOffsets.io[node.id] || { x: 0, y: 0 };
  preview.style.left = `${baseX + offset.x}px`;
  preview.style.top = `${baseY + offset.y}px`;
  preview.style.width = `${width}px`;
  preview.style.height = `${height}px`;
  const isEditing = node.id === editNodeId;
  if (isEditing) preview.classList.add("editing");
  preview.innerHTML = isEditing ? renderIoPreviewEditor(node) : renderIoPreviewReader(node);
  preview.innerHTML += `<span class="resizeHandle ioPreviewResize" title="拖动调整大小"></span>`;
  wireIoPreviewPanel(preview, node, baseX, baseY, isEditing);
  els.nodesLayer.appendChild(preview);
}

function wireIoPreviewPanel(preview, node, baseX, baseY, isEditing) {
  preview.querySelector("[data-panel-drag='io']")?.addEventListener("pointerdown", (event) => {
    startFloatingPanelDrag(event, preview, "io", node.id, baseX, baseY);
  });
  preview.querySelector("[data-io-close]")?.addEventListener("click", (event) => {
    event.stopPropagation();
    ioPreviewNodeId = null;
    renderTree();
  });
  preview.querySelector(".ioPreviewResize")?.addEventListener("pointerdown", (event) => {
    startFloatingPanelResize(event, preview, node.id);
  });
  if (isEditing) wireIoPreviewEditor(preview, node.id);
  else wireIoPreviewLinks(preview);
}

function renderIoPreviewReader(node) {
  return `
    <div class="floatingPanelHeader ioPreviewHeader" data-panel-drag="io">
      <div class="ioPreviewHeaderTitle">
        <strong>输入 / 输出</strong>
        <span>内联样例 · 每行带注释</span>
      </div>
      <button type="button" class="floatingPanelCloseBtn" data-io-close title="关闭">×</button>
    </div>
    <section class="ioPreviewSection">
      <span class="ioPreviewLabel">输入 · 中文说明与证据路径</span>
      ${ioPreviewBody(node.input, "input", node.id)}
    </section>
    <section class="ioPreviewSection">
      <span class="ioPreviewLabel">输出 · 中文结论与产物路径</span>
      ${ioPreviewBody(node.output, "output", node.id)}
    </section>
  `;
}

function renderIoPreviewEditor(node) {
  return `
    <div class="floatingPanelHeader ioPreviewHeader" data-panel-drag="io">
      <div class="ioPreviewHeaderTitle">
        <strong>编辑 输入 / 输出</strong>
        <span>简明中文；详细内容放文件</span>
      </div>
      <button type="button" class="floatingPanelCloseBtn" data-io-close title="关闭">×</button>
    </div>
    <section class="ioPreviewSection ioPreviewSectionEditing">
      <span class="ioPreviewLabel">输入 · 来源说明</span>
      <textarea class="ioPreviewEditor" data-field="input" placeholder="用户提供的实验记录；完整内容见 data/records.md">${escapeHtml(node.input || "")}</textarea>
    </section>
    <section class="ioPreviewSection ioPreviewSectionEditing">
      <span class="ioPreviewLabel">输出 · 产物说明</span>
      <textarea class="ioPreviewEditor" data-field="output" placeholder="已生成评估表和中文结论；详见 outputs/report.md">${escapeHtml(node.output || "")}</textarea>
    </section>
    <div class="ioPreviewHint">节点只写简明中文说明和必要路径；代码、原始数据、命令、日志及复杂英文术语放到证据文件。</div>
  `;
}

function wireIoPreviewEditor(container, nodeId) {
  container.querySelectorAll(".ioPreviewEditor").forEach((control) => {
    const field = control.dataset.field;
    const commit = () => updateNodeField(nodeId, field, control.value, false);
    control.addEventListener("input", commit);
    control.addEventListener("change", () => updateNodeField(nodeId, field, control.value, true));
  });
}

function renderSkillPanel(highlights) {
  const node = nodes.find((item) => item.id === skillPanelNodeId);
  if (!node) return;
  const panel = document.createElement("aside");
  panel.className = "skillPanel";
  if (highlights.currentNodes.has(node.id)) panel.classList.add("currentPath");
  if (highlights.nextNodes.has(node.id)) panel.classList.add("nextPath");
  const width = 360;
  const gap = 14;
  const baseX = (node.x || 0) + nodeWidth(node) + gap;
  const baseY = node.y || 0;
  const offset = floatingPanelOffsets.skill[node.id] || { x: 0, y: 0 };
  panel.style.left = `${baseX + offset.x}px`;
  panel.style.top = `${baseY + offset.y}px`;
  panel.style.width = `${width}px`;
  panel.style.height = `${nodeHeight(node)}px`;
  panel.innerHTML = renderSkillPanelContent(node);
  wireSkillPanel(panel, node, baseX, baseY);
  els.nodesLayer.appendChild(panel);
}

function renderSkillOptionItem(skill, { checked = false } = {}) {
  const name = skill.name || skillIdLabel(skill.id);
  const summary = String(skill.functionText || "").trim() || `用于 ${name} 相关任务。`;
  const highlight = String(skill.highlightText || "").trim();
  const match = String(skill.matchText || "").trim();
  return `
    <label class="skillOption${skill.pinned ? " pinned" : ""}">
      <input type="checkbox" value="${attr(skill.id)}" ${checked ? "checked" : ""}>
      <span class="skillOptionBody">
        <strong class="skillOptionName">${escapeHtml(name)}</strong>
        <span class="skillOptionSummary">${escapeHtml(summary)}</span>
        ${highlight ? `<span class="skillOptionHighlight">${escapeHtml(highlight)}</span>` : ""}
        ${match ? `<span class="skillOptionMatch">${escapeHtml(match)}</span>` : ""}
        ${skill.pinned ? `<em class="skillPinnedNote">已选</em>` : ""}
      </span>
    </label>
  `;
}

function renderSkillPanelContent(node) {
  if (skillPanelLoading) {
    return `
      <div class="skillPanelHeader floatingPanelHeader" data-panel-drag="skill">
        <strong>可用能力</strong>
        <button type="button" data-skill-close title="关闭">×</button>
      </div>
      <div class="skillPanelEmpty">正在根据下一步思路检索...</div>
    `;
  }
  if (skillPanelError) {
    return `
      <div class="skillPanelHeader floatingPanelHeader" data-panel-drag="skill">
        <strong>可用能力</strong>
        <button type="button" data-skill-close title="关闭">×</button>
      </div>
      <div class="skillPanelEmpty">${escapeHtml(skillPanelError)}</div>
    `;
  }
  const selected = parseSelectedSkills(node.selectedSkills);
  const panelSkills = buildSkillPanelSkills(node);
  const items = panelSkills.map((skill) => renderSkillOptionItem(skill, { checked: selected.has(skill.id) })).join("");
  return `
    <div class="skillPanelHeader floatingPanelHeader" data-panel-drag="skill">
      <strong>最相关能力 · 已去重筛选</strong>
      <button type="button" data-skill-close title="关闭">×</button>
    </div>
    <div class="skillPanelList">
      ${items || `<div class="skillPanelEmpty">没有找到明显匹配的能力，可以先把下一步写得更具体。</div>`}
    </div>
    <div class="skillPanelFooter">
      ${skillApplyNotice ? `<span class="skillApplyNotice">${escapeHtml(skillApplyNotice)}</span>` : ""}
      <span class="skillPanelFooterActions">
        <button type="button" data-skill-clear>清空全部</button>
        <button type="button" data-skill-apply>使用勾选能力</button>
      </span>
    </div>
  `;
}

function buildSkillPanelSkills(node) {
  const selected = parseSelectedSkills(node.selectedSkills);
  const byId = new Map();
  for (const skill of skillRecommendations) {
    if (skill?.id) byId.set(skill.id, { ...skill, pinned: false });
  }
  for (const id of selected) {
    if (byId.has(id)) {
      byId.get(id).pinned = true;
      continue;
    }
    byId.set(id, {
      id,
      name: skillIdLabel(id),
      functionText: `用于 ${skillIdLabel(id)} 相关任务。`,
      highlightText: "当前节点已选择；重新推荐后可查看更具体的用途与亮点。",
      matchText: "当前节点已选择",
      pinned: true
    });
  }
  return [...byId.values()].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return String(a.functionText || a.id).localeCompare(String(b.functionText || b.id));
  });
}

function skillIdLabel(id) {
  const raw = String(id || "").trim();
  const idx = raw.indexOf(":");
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

function wireSkillPanel(panel, node, baseX, baseY) {
  panel.querySelector("[data-panel-drag='skill']")?.addEventListener("pointerdown", (event) => {
    startFloatingPanelDrag(event, panel, "skill", node.id, baseX, baseY);
  });
  panel.querySelector("[data-skill-close]")?.addEventListener("click", () => {
    skillPanelNodeId = null;
    renderTree();
  });
  panel.querySelector("[data-skill-clear]")?.addEventListener("click", async () => {
    panel.querySelectorAll(".skillOption input").forEach((input) => {
      input.checked = false;
    });
    node.selectedSkills = "";
    syncReadFingerprintIfMarked(node);
    skillPanelError = "";
    skillApplyNotice = "正在清空并保存…";
    renderTree();
    try {
      await persistTreeNow(`将清空${node.title}选择的skills`, { backup: false });
      skillApplyNotice = "已清空并保存到 task-tree.md";
    } catch (error) {
      skillPanelError = error.message;
      skillApplyNotice = "";
      dirty = true;
    }
    renderTree();
  });
  panel.querySelector("[data-skill-apply]")?.addEventListener("click", async () => {
    const selected = [...panel.querySelectorAll(".skillOption input:checked")].map((input) => input.value);
    node.selectedSkills = selected.join(", ");
    syncReadFingerprintIfMarked(node);
    skillPanelError = "";
    skillApplyNotice = selected.length
      ? `正在保存 ${selected.length} 个能力…`
      : "正在清空并保存…";
    renderTree();
    try {
      await persistTreeNow(`将修改${node.title}选择的skills`, { backup: false });
      skillApplyNotice = selected.length
        ? `已保存 ${selected.length} 个能力到 task-tree.md`
        : "已清空并保存到 task-tree.md";
    } catch (error) {
      skillPanelError = error.message;
      skillApplyNotice = "";
      dirty = true;
    }
    renderTree();
  });
}

function buildModelTurnSummary(turn) {
  const source = stripMarkdownPlain(turn.question || "");
  if (!source) return "模型对话";
  if (source.length <= 30) return source;
  return `${source.slice(0, 30)}…`;
}

function normalizeModelNodeTurn(turn) {
  const models = {};
  const rawModels = turn?.models && typeof turn.models === "object" ? turn.models : {};
  for (const [modelId, entry] of Object.entries(rawModels)) {
    if (!modelId || !entry || typeof entry !== "object") continue;
    models[modelId] = {
      name: String(entry.name || modelId),
      answer: String(entry.answer || ""),
      ok: entry.ok !== false,
      error: String(entry.error || ""),
      elapsedMs: Number(entry.elapsedMs) || 0,
      toolEvents: Array.isArray(entry.toolEvents) ? entry.toolEvents : []
    };
  }
  const normalized = {
    id: String(turn?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
    createdAt: String(turn?.createdAt || new Date().toISOString()),
    question: String(turn?.question || ""),
    pendingSave: turn?.pendingSave === true,
    ...(turn?.selection ? {selection: turn.selection} : {}),
    collapsed: turn?.collapsed === true,
    includeWeb: turn?.includeWeb === true,
    useKnowledgeSearch: turn?.useKnowledgeSearch !== false,
    autoRetrieval: turn?.autoRetrieval && typeof turn.autoRetrieval === "object" ? {
      executedQuery: String(turn.autoRetrieval.executedQuery || ""),
      rewriteSource: String(turn.autoRetrieval.rewriteSource || ""),
      resultCount: Number(turn.autoRetrieval.resultCount) || 0,
      includeWeb: turn.autoRetrieval.includeWeb === true
    } : null,
    summary: String(turn?.summary || ""),
    models
  };
  if (!normalized.summary) normalized.summary = buildModelTurnSummary(normalized);
  return normalized;
}

function serializeModelNodeConversationsForStorage() {
  const nodes = {};
  for (const [nodeId, turns] of Object.entries(modelNodeTurns)) {
    if (!nodeId || !Array.isArray(turns) || !turns.length) continue;
    nodes[nodeId] = turns.map((turn) => ({
      id: turn.id,
      createdAt: turn.createdAt,
      question: turn.question,
      pendingSave: turn.pendingSave === true,
      ...(turn.selection ? {selection: turn.selection} : {}),
      collapsed: turn.collapsed === true,
      includeWeb: turn.includeWeb === true,
      useKnowledgeSearch: turn.useKnowledgeSearch !== false,
      summary: turn.summary || buildModelTurnSummary(turn),
      models: Object.fromEntries(Object.entries(turn.models || {}).map(([modelId, entry]) => [modelId, {
        name: String(entry.name || modelId),
        answer: String(entry.answer || ""),
        ok: entry.ok !== false,
        error: String(entry.error || ""),
        elapsedMs: Number(entry.elapsedMs) || 0
      }]))
    }));
  }
  return nodes;
}

function persistModelNodeConversationsToLocalStorage() {
  try {
    localStorage.setItem(MODEL_NODE_CONVERSATIONS_STORAGE_KEY, JSON.stringify(serializeModelNodeConversationsForStorage()));
  } catch (error) {
    console.warn("节点对话浏览器缓存保存失败；保留完整内存历史并继续保存到服务器。", error);
  }
}

function flushModelNodeConversationsToServer() {
  if(offlineMode)return Promise.resolve();
  clearTimeout(modelNodeConversationsSaveTimer);
  modelNodeConversationsSaveTimer = null;
  const operation = modelNodeConversationsSavePromise.catch(()=>{}).then(async()=>{
    const snapshot=Object.fromEntries(Object.entries(serializeModelNodeConversationsForStorage()).map(([key,turns])=>[key,turns.filter(turn=>turn.pendingSave)]).filter(([,turns])=>turns.length));
    if(!Object.keys(snapshot).length)return;
    const response = await fetch('/api/model-conversations',{
      method:'PUT', headers:{'content-type':'application/json'},signal:AbortSignal.timeout(10000),
      body:JSON.stringify({nodes:snapshot})
    });
    if(!response.ok)throw Error(`讨论历史未保存到服务器（${response.status}）；回答已留在本机，请点击重试保存。`);
    for(const [key,turns] of Object.entries(snapshot)){
      const saved=new Map(turns.map(turn=>[turn.id,JSON.stringify(turn)]));
      const current=serializeModelNodeConversationsForStorage()[key]||[];
      for(const turn of modelNodeTurns[key]||[])if(saved.get(turn.id)===JSON.stringify(current.find(item=>item.id===turn.id)))turn.pendingSave=false;
    }
    persistModelNodeConversationsToLocalStorage();
  });
  modelNodeConversationsSavePromise = operation;
  return operation;
}

function persistModelNodeConversations() {
  persistModelNodeConversationsToLocalStorage();
  clearTimeout(modelNodeConversationsSaveTimer);
  modelNodeConversationsSaveTimer=setTimeout(()=>{
    modelNodeConversationsSaveTimer=null;
    flushModelNodeConversationsToServer().catch(error=>setSaveState(error.message));
  },350);
}

async function loadModelNodeConversations() {
  if(offlineMode)return;
  let cached={};
  try{cached=JSON.parse(localStorage.getItem(MODEL_NODE_CONVERSATIONS_STORAGE_KEY)||'{}');}catch{}
  try{
    const response=await fetch(`/api/model-conversations?t=${Date.now()}`);
    if(!response.ok)throw Error(`读取讨论历史失败（${response.status}）`);
    const data=await response.json();readingAnnotationsAvailable=data.capabilities?.readingAnnotations===true;
    // Preserve replies produced while the initial load was in flight as well.
    let recovered=false;
    for(const source of [cached,modelNodeTurns])for(const [key,turns] of Object.entries(source||{})){
      if(!Array.isArray(turns))continue;
      const merged=new Map((data.nodes[key]||[]).map(turn=>[turn.id,turn]));
      for(const turn of turns)if(!merged.has(turn.id) && (!data.updatedAt || turn.pendingSave)){merged.set(turn.id,{...turn,pendingSave:true});recovered=true;}
      data.nodes[key]=[...merged.values()];
    }
    modelNodeTurns=Object.fromEntries(Object.entries(data.nodes).filter(([,turns])=>Array.isArray(turns)).map(([key,turns])=>[key,turns.map(normalizeModelNodeTurn)]));
    persistModelNodeConversationsToLocalStorage();
    if(recovered)await flushModelNodeConversationsToServer();
  }catch(error){
    for(const [key,turns] of Object.entries(cached||{}))if(Array.isArray(turns)&&!modelNodeTurns[key])modelNodeTurns[key]=turns.map(normalizeModelNodeTurn);
    setSaveState(error.message+'；本机记录仍可查看。');
    throw error;
  }
}

function appendModelNodeTurn(nodeId, turn) {
  modelNodeTurns[nodeId] = modelNodeTurns[nodeId] || [];
  modelNodeTurns[nodeId].push(normalizeModelNodeTurn({...turn,pendingSave:true}));
  persistModelNodeConversations();
}

function buildModelConversationForApi(nodeId, modelId) {
  const messages = [];
  for (const turn of modelNodeTurns[nodeId] || []) {
    const entry = turn.models?.[modelId];
    if (!entry) continue;
    messages.push({ role: "user", content: turn.question });
    messages.push({
      role: "assistant",
      content: entry.ok ? entry.answer : `运行失败：${entry.error || "未知错误"}`
    });
  }
  return messages;
}

function renderModelToolSummary(toolEvents) {
  if (!Array.isArray(toolEvents) || !toolEvents.length) return "";
  return `<div class="modelToolSummary">${toolEvents.map((item) => {
    const queryLabel = item.refinedQuery && item.refinedQuery !== item.query
      ? `${escapeHtml(item.query)} → ${escapeHtml(item.refinedQuery)}`
      : escapeHtml(item.query || "");
    const weakHint = item.queryWasWeak ? " · 系统已改写弱 query" : "";
    return `追加检索：${queryLabel} · ${item.resultCount || 0} 条${item.includeWeb ? " · 联网" : ""}${weakHint}${item.errors?.length ? ` · ${escapeHtml(item.errors.join("; "))}` : ""}`;
  }).join("<br>")}</div>`;
}

function startFloatingPanelDrag(event, panel, kind, nodeId, baseX, baseY) {
  if (event.button !== 0 || event.target.closest("button, input, textarea, select, a")) return;
  event.preventDefault();
  event.stopPropagation();
  panel.setPointerCapture(event.pointerId);
  const start = {
    pointerX: event.clientX,
    pointerY: event.clientY,
    left: Number.parseFloat(panel.style.left) || 0,
    top: Number.parseFloat(panel.style.top) || 0
  };

  function move(moveEvent) {
    const left = start.left + (moveEvent.clientX - start.pointerX) / graphView.scale;
    const top = start.top + (moveEvent.clientY - start.pointerY) / graphView.scale;
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    floatingPanelOffsets[kind][nodeId] = { x: left - baseX, y: top - baseY };
  }

  function up() {
    panel.removeEventListener("pointermove", move);
    panel.removeEventListener("pointerup", up);
    panel.removeEventListener("pointercancel", up);
  }

  panel.addEventListener("pointermove", move);
  panel.addEventListener("pointerup", up);
  panel.addEventListener("pointercancel", up);
}

function startFloatingPanelResize(event, panel, nodeId) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  panel.setPointerCapture(event.pointerId);
  const start = {
    pointerX: event.clientX,
    pointerY: event.clientY,
    width: Number.parseFloat(panel.style.width) || 360,
    height: Number.parseFloat(panel.style.height) || 420
  };

  function move(moveEvent) {
    const width = Math.max(280, start.width + (moveEvent.clientX - start.pointerX) / graphView.scale);
    const height = Math.max(220, start.height + (moveEvent.clientY - start.pointerY) / graphView.scale);
    panel.style.width = `${width}px`;
    panel.style.height = `${height}px`;
  }

  function up() {
    panel.removeEventListener("pointermove", move);
    panel.removeEventListener("pointerup", up);
    panel.removeEventListener("pointercancel", up);
    floatingPanelSizes.io[nodeId] = {
      width: Number.parseFloat(panel.style.width) || start.width,
      height: Number.parseFloat(panel.style.height) || start.height
    };
  }

  panel.addEventListener("pointermove", move);
  panel.addEventListener("pointerup", up);
  panel.addEventListener("pointercancel", up);
}

function renderVersions() {
  if (!els.versionList) return;
  syncPaneSummaryBar();
  if (!versions.length) {
    els.versionList.innerHTML = `<div class="versionEmpty">还没有历史版本。保存修改后，会保留可回看的不同版本。</div>`;
    return;
  }
  els.versionList.innerHTML = versions.map((item) => {
    const isCurrent = item.isCurrent === true;
    const reason = isCurrent ? "当前版本" : formatVersionReason(item.reason);
    const time = isCurrent
      ? (item.mtimeMs ? formatVersionTimeFromMs(item.mtimeMs) : "编辑中")
      : formatVersionTime(item.createdAt);
    const title = isCurrent
      ? "只读查看当前版本"
      : "只读回看；确认恢复后才会修改当前树";
    return `
    <button type="button" class="versionNode${isCurrent ? " isCurrent" : ""}" data-version="${attr(item.name)}" title="${title}">
      <span class="versionReason">${escapeHtml(reason)}</span>
      <span class="versionTime">${escapeHtml(time)}</span>
    </button>
  `;
  }).join("");
  for (const button of els.versionList.querySelectorAll("[data-version]")) {
    button.addEventListener("click", () => previewVersion(button.dataset.version));
  }
}

function versionViewContext() {
  return {treeId:viewTreeId,sequence:treeLoadSequence,mode:workspaceMode,path:activeSubtreePath||''};
}

function isVersionViewCurrent(context) {
  return context.treeId===viewTreeId && context.sequence===treeLoadSequence && context.mode===workspaceMode && context.path===(activeSubtreePath||'');
}

async function previewVersion(name) {
  if (!name) return;
  const context=versionViewContext();
  let dialog=document.getElementById('versionPreviewDialog');
  if (!dialog) {
    dialog=document.createElement('dialog');dialog.id='versionPreviewDialog';dialog.className='versionPreviewDialog';
    dialog.innerHTML=`<header><div><h2>版本回看</h2><p class="versionPreviewScope"></p></div><button type="button" class="versionPreviewClose" aria-label="关闭版本回看">×</button></header><div class="versionPreviewContent"></div><footer><span class="versionPreviewStatus" role="status"></span><button type="button" class="versionPreviewRestore">恢复此版本</button></footer>`;
    document.body.append(dialog);dialog.querySelector('.versionPreviewClose').onclick=()=>dialog.close();
  }
  const request=(dialog.previewRequest||0)+1;dialog.previewRequest=request;
  const content=dialog.querySelector('.versionPreviewContent'),restore=dialog.querySelector('.versionPreviewRestore'),status=dialog.querySelector('.versionPreviewStatus');
  content.textContent='正在读取…';restore.disabled=true;status.textContent='只读预览，不会修改当前树';
  dialog.querySelector('.versionPreviewScope').textContent=`${context.treeId} · ${context.mode==='subtree'?context.path:'主树'} · 仅此树文件的快照`;
  if(!dialog.open)dialog.showModal();
  try {
    const query=new URLSearchParams({tree:context.treeId,name});
    if(context.mode==='subtree')query.set('path',context.path);
    const response=await fetch('/api/version?'+query);
    if(!response.ok)throw new Error('无法读取此版本');
    const data=await response.json();
    if(dialog.previewRequest!==request||!dialog.open)return;
    if(!isVersionViewCurrent(context)){dialog.close();return;}
    content.innerHTML=renderMarkdownLite(data.markdown);
    restore.disabled=name==='_current.md';
    restore.onclick=async()=>{
      if(!isVersionViewCurrent(context)){dialog.close();return;}
      restore.disabled=true;
      const restored=await restoreVersion(name,context);
      if(restored)dialog.close();else {restore.disabled=false;status.textContent='恢复未完成，请查看保存状态';}
    };
  }catch(error){if(dialog.previewRequest===request){content.textContent=error.message;status.textContent='当前树未改动';}}
}

function formatVersionReason(reason) {
  const value = String(reason || "未命名版本");
  try {
    return decodeURIComponent(value).replace(/_/g, " ");
  } catch {
    return value.replace(/_/g, " ");
  }
}

function formatVersionTime(value) {
  const match = String(value || "").match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/);
  if (!match) return "";
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

function formatVersionTimeFromMs(ms) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function writeCurrentVersionSnapshot(markdown) {
  const context=versionViewContext();
  const response = await fetch(treeApiUrl("/api/current-version"), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ markdown, treeId: viewTreeId })
  });
  if (!response.ok) throw new Error("Current version snapshot failed");
  const data = await response.json().catch(() => ({}));
  if(!isVersionViewCurrent(context))return;
  if (Array.isArray(data.versions)) {
    versions = data.versions;
    renderVersions();
    if (els.versionState) els.versionState.textContent = `${versions.length} 个版本`;
  }
}

function scheduleCurrentVersionSnapshot() {
  if (workspaceMode === "subtree") return;
  clearTimeout(currentVersionTimer);
  currentVersionTimer = setTimeout(() => {
    writeCurrentVersionSnapshot(toMarkdown(nodes, edges)).catch(() => {});
  }, 1200);
}

function ensureNodePositions({ repairWideRow = false } = {}) {
  let index = 0;
  let changed = false;
  for (const node of nodes) {
    if (hasPosition(node)) continue;
    const col = index % 4;
    const row = Math.floor(index / 4);
    node.x = 40 + col * (card.width + 36);
    node.y = 40 + row * (card.height + 40);
    ensureNodeSize(node);
    index += 1;
    changed = true;
  }
  if (changed) repelOverlappingNodes();
  const rootId = getTreeRootId();
  if (rootId && (changed || repairWideRow)) {
    const adjacency = buildSpanningTreeAdjacency(rootId);
    const wideRow = [...adjacency.values()].some(ids => ids.length > 6 &&
      new Set(ids.map(id => Math.round((nodes.find(n => n.id === id)?.y || 0) / 20))).size === 1);
    if (wideRow || (changed && (TaskTreeLayout.hasNumberedOrderConflict({ nodes, adjacency })
      || TaskTreeLayout.hasOverlappingPositions({nodes, widthOf:nodeWidthById, heightOf:nodeHeightById})))) {
      const placements = TaskTreeLayout.layoutContourTree({
        rootId, adjacency, widthOf: nodeWidthById, heightOf: layoutNodeHeightById,
        aspectRatio: (els.graphViewport.clientWidth || 1000) / (els.graphViewport.clientHeight || 700),
        defaults: { width: card.width, height: card.height }
      });
      for (const node of nodes) Object.assign(node, placements.get(node.id));
      changed = true;
    }
  }
  return changed;
}

function repelOverlappingNodes() {
  let anyChanged = false;
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = (b.x || 0) - (a.x || 0);
        const dy = (b.y || 0) - (a.y || 0);
        const gapX = nodeLayoutEdgeGap(a, b);
        const gapY = Math.max(24, Math.min(36, Math.round((nodeHeight(a) + nodeHeight(b)) * 0.04)));
        const minX = (nodeWidth(a) + nodeWidth(b)) / 2 + gapX;
        const minY = (nodeHeight(a) + nodeHeight(b)) / 2 + gapY;
        if (Math.abs(dx) >= minX || Math.abs(dy) >= minY) continue;
        const pushX = dx >= 0 ? minX - dx : -minX - dx;
        const pushY = dy >= 0 ? minY - dy : -minY - dy;
        if (Math.abs(pushX) < Math.abs(pushY)) b.x = Math.max(0, (b.x || 0) + pushX);
        else b.y = Math.max(0, (b.y || 0) + pushY);
        changed = true;
        anyChanged = true;
      }
    }
    if (!changed) break;
  }
  return anyChanged;
}

function isNodeFolded(node) {
  // Older task-tree writers may persist only SubtreeFile. Treat that reference
  // as the durable folded-state marker so navigation does not silently no-op.
  return node?.folded === true
    || String(node?.folded || "").toLowerCase() === "true"
    || Boolean(String(node?.subtreeFile || "").trim());
}

function getTreeRootId() {
  return nodes.some((node) => node.id === "ROOT") ? "ROOT" : nodes[0]?.id || "";
}

function buildTreeParentMap(rootId) {
  const parentOf = new Map([[rootId, null]]);
  const adjacency = buildSpanningTreeAdjacency(rootId);
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    for (const child of adjacency.get(id) || []) {
      if (parentOf.has(child)) continue;
      parentOf.set(child, id);
      queue.push(child);
    }
  }
  return parentOf;
}

function collectSubtreeNodeIds(foldId) {
  const rootId = getTreeRootId();
  if (!rootId || !foldId) return new Set();
  const parentOf = buildTreeParentMap(rootId);
  const ids = new Set();
  for (const node of nodes) {
    let current = node.id;
    while (current) {
      if (current === foldId) {
        ids.add(node.id);
        break;
      }
      current = parentOf.get(current);
    }
  }
  return ids;
}

function toSubtreeMarkdown(subtreeNodes, subtreeEdges, foldRootId) {
  const body = toMarkdown(subtreeNodes, subtreeEdges);
  const withoutHeader = body.replace(/^# LLM Task Graph[\s\S]*?(?=^## )/m, "");
  return [
    "# LLM Task Graph Subtree",
    "",
    `> Fold root: ${foldRootId}`,
    "> 此文件保存分支详情，主树只保留索引；模型可按当前任务需要读取本文件。",
    "",
    withoutHeader.trim()
  ].join("\n");
}

async function persistTreeNow(reason, { backup = true } = {}) {
  const markdown = toMarkdown(nodes, edges);
  const response = await fetch(treeApiUrl("/api/tree"), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ markdown, reason, backup, source: "ui", treeId: viewTreeId })
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "保存 task-tree.md 失败");
  }
  const data = await response.json().catch(() => ({}));
  lastSavedMarkdown = markdown;
  lastLoadedMarkdown = markdown;
  dirty = false;
  setSaveState(data.flowSync?.changed ? `已保存 · 自动同步 ${data.flowSync.changed} 个 flow 状态` : "已保存");
}

async function deleteSubtreeFile(relativePath, reason) {
  const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(relativePath)}&reason=${encodeURIComponent(reason || "将展开子树")}`, {
    method: "DELETE"
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "删除子树文件失败");
  }
}

async function unfoldSubtree(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) throw new Error(`找不到要展开的节点：${nodeId}`);
  if (!node.subtreeFile) throw new Error(`节点「${node.title || node.id}」没有子树文件`);
  if (!isNodeFolded(node)) throw new Error(`节点「${node.title || node.id}」不是折叠子树`);
  if (!window.confirm(`展开「${node.title}」的折叠子树并写回 task-tree.md？`)) return;

  const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(node.subtreeFile)}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "读取子树文件失败");

  const parsed = parseMarkdown(data.markdown);
  const parsedIds = new Set(parsed.nodes.map((item) => item.id));
  const previousNodes = nodes;
  const previousEdges = edges;

  nodes = nodes.filter((item) => item.id !== nodeId);
  nodes.push(...parsed.nodes);

  edges = edges.filter((edge) => {
    const endpoints = edge.endpoints.filter((id) => parsedIds.has(id));
    if (!endpoints.length) return true;
    if (endpoints.length === 1 && endpoints[0] === nodeId) return true;
    return false;
  });
  edges.push(...parsed.edges);
  edges = normalizeEdges(edges, nodes);

  try {
    await persistTreeNow(`将展开子树${node.title}`);
  } catch (error) {
    nodes = previousNodes;
    edges = previousEdges;
    throw error;
  }
  renderTree();
  try {
    await deleteSubtreeFile(node.subtreeFile, `将展开子树${node.title}`);
  } catch (error) {
    setSaveState(`子树已展开并保存；旧子树文件未清理：${error.message}`);
  }
}

async function openSubtreeMembership(nodeId) {
  if (offlineMode) throw new Error('离线快照不能改变子树归属，请打开项目后操作');
  if(dirty||saveInFlightPromise)await saveTree();
  const node=nodes.find(n=>n.id===nodeId);
  if(!node)throw Error('所选节点已不存在');
  const context={treeId:viewTreeId,foldRoot:nodeId,...(workspaceMode==='subtree'?{parentPath:activeSubtreePath}:{})};
  const dialog=document.createElement('dialog');
  dialog.className='subtreeMembershipDialog';dialog.setAttribute('aria-label','管理子树范围');
  dialog.innerHTML=`<header><h2>管理子树范围</h2><button type="button" data-membership-close aria-label="关闭范围选择">×</button></header><p>勾选的节点放进「${escapeHtml(node.title||nodeId)}」子树；取消勾选则留在或移回当前画布。折叠分支连同内部内容一起移动，关系和文字保留。</p><input type="search" aria-label="搜索范围中的节点" placeholder="搜索节点名称或编号"><div class="subtreeMembershipList"></div><div role="status" aria-live="polite">正在读取当前范围…</div><footer><button type="button" data-membership-cancel>取消</button><button type="button" data-membership-preview>预览调整</button><button type="button" data-membership-save disabled>保存范围</button></footer>`;
  document.body.append(dialog);dialog.showModal();
  const list=dialog.querySelector('.subtreeMembershipList'),status=dialog.querySelector('[role=status]');
  const previewButton=dialog.querySelector('[data-membership-preview]'),save=dialog.querySelector('[data-membership-save]');
  let view,preview,busy=false,selection=new Set();
  const close=()=>{if(!busy)dialog.close();};
  dialog.querySelector('[data-membership-close]').onclick=close;dialog.querySelector('[data-membership-cancel]').onclick=close;
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  const request=async(action,extra={})=>{
    const response=await fetch('/api/subtree-file/membership',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...context,action,...extra})});
    const data=await response.json();if(!response.ok)throw Error(data.error||`HTTP ${response.status}`);return data;
  };
  const notice=(text,invalid=false)=>{status.textContent=text;status.dataset.invalid=String(invalid);};
  const setBusy=value=>{busy=value;for(const input of dialog.querySelectorAll('button,input'))input.disabled=value||input.dataset.membershipLocked==='true';save.disabled=value||!preview?.ok;};
  const render=()=>{
    const query=dialog.querySelector('input[type=search]').value.toLowerCase();list.replaceChildren();
    for(const item of view.nodes){
      if(query&&!`${item.title} ${item.id}`.toLowerCase().includes(query))continue;
      const row=document.createElement('label');row.className='subtreeMembershipRow';
      const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=selection.has(item.id);checkbox.disabled=item.locked;checkbox.dataset.membershipLocked=String(item.locked);checkbox.dataset.membershipNode=item.id;
      const content=document.createElement('span'),title=document.createElement('strong'),detail=document.createElement('small');
      title.textContent=`${item.title} · ${item.id}`;detail.textContent=`${item.location==='child'?'当前在子树内':'当前在外层画布'}${item.folded?' · 包含折叠子树':''}${item.locked?' · 画布根不能移入':''}${item.problem?' — '+item.problem:''}`;
      content.append(title,detail);row.append(checkbox,content);list.append(row);
      checkbox.onchange=()=>{if(checkbox.checked)selection.add(item.id);else selection.delete(item.id);preview=null;save.disabled=true;notice(`已选择 ${selection.size} 个内部节点，请预览后保存。`);};
    }
  };
  dialog.querySelector('input[type=search]').oninput=()=>{if(view)render();};
  previewButton.onclick=async()=>{
    if(busy||!view)return;setBusy(true);
    try {preview=await request('preview',{childNodeIds:[...selection]});notice(preview.ok?`将移入 ${preview.movedIn.length} 个、移出 ${preview.movedOut.length} 个；保存后子树包含 ${preview.childCount} 个内部节点。\n移入：${preview.movedIn.join('、')||'无'}\n移出：${preview.movedOut.join('、')||'无'}`:preview.blockers.join('\n'),!preview.ok);}
    catch(error){preview=null;notice(error.message,true);}finally{setBusy(false);render();}
  };
  save.onclick=async()=>{
    if(busy||!preview?.ok)return;setBusy(true);
    try {
      if(context.treeId!==viewTreeId||(context.parentPath||'')!==(activeSubtreePath||''))throw Error('画布已切换，请重新打开范围选择');
      const result=await request('apply',{childNodeIds:[...selection],revision:preview.revision});
      dialog.close();treeMarkdownCache.delete(context.treeId);await loadTree();
      setSaveState(`子树范围已保存 · 移入 ${result.movedIn.length} 个，移出 ${result.movedOut.length} 个`);
    }catch(error){preview=null;notice(error.message+'；可关闭后重新打开读取最新范围。',true);}finally{setBusy(false);}
  };
  try {view=await request('read');if(!dialog.isConnected)return;selection=new Set(view.nodes.filter(item=>item.selected&&!item.locked).map(item=>item.id));render();notice(`当前子树 ${view.nodes.filter(item=>item.location==='child').length} 个内部节点；勾选后预览调整。`);}
  catch(error){notice(error.message,true);previewButton.disabled=true;}
}

function buildSubtreeWorkerPrompt(node) {
  const subtreePath = node.subtreeFile || `subtrees/${node.id}-subtree.md`;
  const port = getTaskTreePort();
  const editUrl = `${window.location.origin}${window.location.pathname}?subtree=${encodeURIComponent(subtreePath)}`;
  const loopCmd = buildChainLoopPromptText({ subtreePath });
  return [
    `你是 worker-${node.id}，负责 ${node.id} → ${subtreePath}。`,
    "",
    "读：task-tree.md（stub 索引）+ 本子树文件；禁止读其它 subtrees/*.md。",
    "写：只改本子树 md + 相关代码；禁止写 task-tree.md 详文；合并只用 UI ⊞ 展开。",
    "",
    `UI 编辑子树：任务图 stub 点「编辑子树」，或浏览器打开：${editUrl}`,
    "",
    "执行：只按 Next 节点的 NextIdea（下一步思路），不要读 GraphState.NextPlan。",
    "",
    "子树 loop 命令（粘贴 Codex/Cursor）：",
    loopCmd
  ].join("\n");
}

function workspaceEntryNode() {
  const foldedNodes = nodes.filter(node => isNodeFolded(node) && node.subtreeFile);
  return foldedNodes.find(node => node.id === selectedId)
    || foldedNodes.find(node => node.id === nextFocusId)
    || (foldedNodes.length === 1 ? foldedNodes[0] : null);
}

function workspaceTopicTitle(snapshot) {
  const list=snapshot?.nodes || nodes;
  const rootId=snapshot?snapshot.activeSubtreeFoldRoot:activeSubtreeFoldRoot;
  const root=list.find(node=>node.id===rootId)||list.find(node=>node.id==='ROOT')||list[0];
  const title=String(root?.title||'').trim();
  return title&&!/^(?:子树|分支|新节点|未命名)$/i.test(title)?title:String(root?.problem||'').trim()||root?.id||'当前主题';
}

function renderWorkspaceBanner() {
  if (!els.workspaceBanner) return;
  const inSubtree = workspaceMode === "subtree" && activeSubtreePath;
  const entry = inSubtree ? null : workspaceEntryNode();
  els.workspaceBanner.setAttribute('aria-busy', String(workspaceSwitchInFlight));
  if(els.workspaceTopic){
    els.workspaceTopic.hidden=!inSubtree;
    els.workspaceTopic.textContent=inSubtree?workspaceTopicTitle():'';
    els.workspaceTopic.title=inSubtree?workspaceTopicTitle():'';
  }
  if (els.workspaceBannerEnterBtn) {
    els.workspaceBannerEnterBtn.hidden = Boolean(inSubtree);
    els.workspaceBannerEnterBtn.disabled = workspaceSwitchInFlight || !entry;
    els.workspaceBannerEnterBtn.title = entry ? `去到子树：${entry.title || entry.id}` : '先选择一个有子树的折叠节点';
  }
  if (els.workspaceBannerExitBtn) {
    els.workspaceBannerExitBtn.hidden = !inSubtree;
    els.workspaceBannerExitBtn.disabled = workspaceSwitchInFlight;
    const parent = workspaceSnapshots.at(-1);
    els.workspaceBannerExitBtn.textContent = '← 返回上一层';
    els.workspaceBannerExitBtn.title = `返回上一层：${parent?.activeSubtreePath ? workspaceTopicTitle(parent) : currentTreeEntry()?.title || '主树'}`;
  }
  if (els.subtitle) {
    els.subtitle.textContent = inSubtree
      ? `当前主题 · ${workspaceTopicTitle()}`
      : "Markdown-backed shared task memory";
  }
  if (els.versionState && inSubtree) {
    els.versionState.textContent = `${versions.length} 个子树版本`;
  }
  if (els.workspaceBannerOpenBtn) {
    els.workspaceBannerOpenBtn.hidden = !inSubtree;
    if (inSubtree) els.workspaceBannerOpenBtn.href = window.location.href;
  }
  if (els.activeMethodBadge && inSubtree) {
    els.activeMethodBadge.textContent = workspaceTopicTitle();
    els.activeMethodBadge.title = `当前主题：${workspaceTopicTitle()}；保存到 ${activeSubtreePath}`;
  }
  if (els.saveBtn) els.saveBtn.title = inSubtree ? `保存到 ${activeSubtreePath}` : '保存当前任务树';
}

async function animateWorkspaceChange(direction, update) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await update();
    return;
  }
  document.documentElement.dataset.workspaceDirection = direction;
  if (typeof document.startViewTransition === 'function') {
    const transition = document.startViewTransition(update);
    await transition.updateCallbackDone;
    // A hidden/background window can skip animation; its state change still succeeds.
    await transition.finished.catch(() => {});
  } else {
    await update();
    const offset = direction === 'enter' ? 18 : -18;
    const animation = els.graphPane.animate([
      { opacity: 0, transform: `translateX(${offset}px)` },
      { opacity: 1, transform: 'translateX(0)' }
    ], { duration: 200, easing: 'cubic-bezier(.22,.68,0,1)' });
    await animation.finished.catch(() => {});
  }
}

async function switchWorkspace(direction, operation) {
  if (workspaceSwitchInFlight) return false;
  workspaceSwitchInFlight = true;
  // Invalidate reads before awaiting the child or its transition animation.
  // Aborting saves work; the generation and workspace guards own correctness.
  treeLoadSequence++;
  treeLoadController?.abort();
  els.graphPane.inert = true;
  els.graphPane.setAttribute('aria-busy', 'true');
  els.workspaceSwitchStatus.hidden = false;
  els.workspaceSwitchStatus.textContent = direction === 'enter' ? '正在进入子树…' : '正在返回上一层…';
  renderWorkspaceBanner();
  try {
    await operation();
    return true;
  } finally {
    workspaceSwitchInFlight = false;
    els.graphPane.inert = false;
    els.graphPane.setAttribute('aria-busy', 'false');
    els.workspaceSwitchStatus.hidden = true;
    renderWorkspaceBanner();
  }
}

async function resolveSubtreeWorkspace(node, markdown) {
  const seen = new Set([node.subtreeFile]);
  let destination = node;
  let skipped = 0;
  while (true) {
    const parsed = parseMarkdown(markdown);
    const child = TaskTreePresentation.transparentChild(parsed, destination.id);
    if (!child || seen.has(child.subtreeFile)) break;
    let nextMarkdown;
    if (offlineMode) nextMarkdown = window.__taskTreeOffline.subtrees[child.subtreeFile];
    else {
      const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(child.subtreeFile)}`);
      if (!response.ok) break; // Keep the reachable shell if its destination is unavailable.
      nextMarkdown = (await response.json()).markdown;
    }
    if (typeof nextMarkdown !== 'string') break;
    seen.add(child.subtreeFile);
    destination = child;
    markdown = nextMarkdown;
    skipped++;
  }
  return {node: destination, markdown, skipped};
}

async function enterSubtreeWorkspace(node, { prefetchedMarkdown } = {}) {
  if (!node) throw new Error("请先选择一个折叠子树节点");
  if (!node.subtreeFile) throw new Error(`节点「${node.title || node.id}」没有子树文件`);
  if (!isNodeFolded(node)) throw new Error(`节点「${node.title || node.id}」不是折叠子树`);
  const switched = await switchWorkspace('enter', async () => {
    if (dirty) await saveTree();
    const lensWasOpen = focusLensOpen;
    const snapshot = {
        workspaceMode,
        activeSubtreePath,
        activeSubtreeFoldRoot,
        markdown: toMarkdown(nodes, edges),
        nodes: structuredClone(nodes),
        edges: structuredClone(edges),
        currentFocusId,
        nextFocusId,
        nextPlan,
        chainText,
        chainAutoAdvance,
        chainForceNext,
        chainRunStatus,
        lastLoadedMarkdown,
        lastSavedMarkdown,
        graphView: { ...graphView },
        selectedId,
        focusLensOpen,
        focusLensId
      };
    let markdown = prefetchedMarkdown;
    if (typeof markdown !== "string") {
      const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(node.subtreeFile)}`);
      const data = await response.json();
      if (response.status === 404) throw new Error(`子树文件不存在：${node.subtreeFile}；请恢复文件后重试`);
      if (!response.ok) throw new Error(data.error || "读取子树失败");
      markdown = data.markdown;
    }
    const resolved = await resolveSubtreeWorkspace(node, markdown);
    await animateWorkspaceChange('enter', () => {
      // Commit a parent only after the child has loaded successfully.
      workspaceSnapshots.push(snapshot);
      workspaceMode = "subtree";
      activeSubtreePath = resolved.node.subtreeFile;
      activeSubtreeFoldRoot = resolved.node.id;
      skillPanelNodeId = null;
      editNodeId = null;
      ioPreviewNodeId = null;
      loadFromMarkdown(resolved.markdown, { skipUserGraphStateLock: true, skipRestoreSave: true, markSaved: true });
      const url = new URL(window.location.href);
      url.searchParams.set("subtree", activeSubtreePath);
      window.history.replaceState({}, "", url);
      renderWorkspaceBanner();
      renderTreeSwitcher();
      renderTree();
      fitGraphToViewport();
      if (lensWasOpen) openFocusLens(resolved.node.id);
    });
    await loadVersions();
    setSaveState(`已进入子树：${activeSubtreePath}`);
  });
  // Focus the persistent return control, not a node removed by navigation.
  if (switched) els.workspaceBannerExitBtn.focus({ preventScroll: true });
}

async function exitSubtreeWorkspace() {
  if (workspaceMode !== "subtree") return;
  const sourceNodeId = activeSubtreeFoldRoot;
  let refreshError = '';
  const switched = await switchWorkspace('exit', async () => {
    if (dirty) await saveTree();
    const snapshot = workspaceSnapshots.at(-1);
    await animateWorkspaceChange('exit', async () => {
      workspaceMode = snapshot?.workspaceMode || "main";
      activeSubtreePath = snapshot?.activeSubtreePath || "";
      activeSubtreeFoldRoot = snapshot?.activeSubtreeFoldRoot || "";
      const url = new URL(window.location.href);
      if (activeSubtreePath) url.searchParams.set("subtree", activeSubtreePath);
      else url.searchParams.delete("subtree");
      window.history.replaceState({}, "", url);
      if (snapshot) {
        closeFocusLens({ locate: false });
        editNodeId = null;
        ioPreviewNodeId = null;
        nodes = snapshot.nodes;
        edges = snapshot.edges;
        currentFocusId = snapshot.currentFocusId;
        nextFocusId = snapshot.nextFocusId;
        nextPlan = snapshot.nextPlan;
        chainText = snapshot.chainText;
        chainAutoAdvance = snapshot.chainAutoAdvance;
        chainForceNext = snapshot.chainForceNext;
        chainRunStatus = snapshot.chainRunStatus;
        lastLoadedMarkdown = snapshot.lastLoadedMarkdown;
        lastSavedMarkdown = snapshot.lastSavedMarkdown;
        Object.assign(graphView, snapshot.graphView);
        selectedId = snapshot.selectedId;
        dirty = false;
        if (!offlineMode) {
          try {
            const url = workspaceMode === 'subtree'
              ? `/api/subtree-file?path=${encodeURIComponent(activeSubtreePath)}` : treeApiUrl('/api/tree');
            const response = await fetch(url, {cache:'no-store'});
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const latest = await response.json();
            loadFromMarkdown(latest.markdown, {skipUserGraphStateLock:true, skipRestoreSave:true, markSaved:true});
            if (workspaceMode === 'main') treeMarkdownCache.set(viewTreeId, {markdown: latest.markdown, loadedAt: Date.now()});
            Object.assign(graphView, snapshot.graphView);
            selectedId = nodes.some(node => node.id === snapshot.selectedId) ? snapshot.selectedId : nodes[0]?.id;
          } catch (error) {
            refreshError = error.message;
            console.warn('返回上一层时刷新失败，保留原视图', error);
          }
        }
      } else {
        await loadTree();
      }
      workspaceSnapshots.pop();
      renderWorkspaceBanner();
      renderTreeSwitcher();
      renderTree();
      if (snapshot?.focusLensOpen) openFocusLens(snapshot.focusLensId);
    });
    await loadVersions();
    setSaveState(`已返回上一层：${activeSubtreePath || '主树'}${refreshError ? `；同步失败，保留原视图（${refreshError}）` : ''}`);
  });
  if (switched) {
    const sourceCard = els.nodesLayer.querySelector(`[data-node-id="${CSS.escape(sourceNodeId)}"]`);
    (sourceCard?.querySelector('[data-action="edit-subtree"]')
      || (workspaceMode === 'subtree' ? els.workspaceBannerExitBtn : els.workspaceBannerEnterBtn)).focus({ preventScroll: true });
  }
}

async function findSubtreeWorkspaceRoute(mainMarkdown, targetPath, targetMarkdown) {
  // Direct links have no in-memory return stack. Recover actual SubtreeFile
  // ownership rather than guessing parents from filenames or node IDs.
  const visited = new Set();
  const failures = [];
  async function visit(markdown) {
    const links = parseMarkdown(markdown).nodes.filter(node => isNodeFolded(node) && node.subtreeFile);
    for (const node of links) {
      const path = node.subtreeFile.replace(/\\/g, '/');
      if (path === targetPath) return [{node, markdown: targetMarkdown}];
    }
    for (const node of links) {
      const path = node.subtreeFile.replace(/\\/g, '/');
      if (visited.has(path)) continue;
      visited.add(path);
      let childMarkdown;
      try {
        const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(path)}`, {cache:'no-store'});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '读取子树失败');
        childMarkdown = data.markdown;
      } catch (error) {
        failures.push(`${path}：${error.message}`);
        continue;
      }
      const route = await visit(childMarkdown);
      if (route) return [{node, markdown:childMarkdown}, ...route];
    }
    return null;
  }
  const route = await visit(mainMarkdown);
  if (!route && failures.length) throw new Error(`无法确认子树的上一层：${failures.join('；')}`);
  return route;
}

async function persistSubtreeNow(reason, { backup = true } = {}) {
  const markdown = workspaceMarkdown();
  const response = await fetch("/api/subtree-file", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: activeSubtreePath, markdown, reason, backup, treeId: viewTreeId })
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "保存子树失败");
  }
  subtreePresentations.set(activeSubtreePath, parseMarkdown(markdown));
  lastSavedMarkdown = markdown;
  lastLoadedMarkdown = markdown;
  dirty = false;
  setSaveState("子树已保存");
}

async function persistWorkspaceNow(reason, options) {
  if (workspaceMode === "subtree") return persistSubtreeNow(reason, options);
  return persistTreeNow(reason, options);
}

function workspaceMarkdown() {
  return workspaceMode === 'subtree'
    ? toSubtreeMarkdown(nodes, edges, activeSubtreeFoldRoot)
    : toMarkdown(nodes, edges);
}

function workspaceSaveRequest(markdown, reason, backup = false) {
  return workspaceMode === 'subtree'
    ? { url: '/api/subtree-file', method: 'POST', body: { path: activeSubtreePath, markdown, reason, backup, treeId: viewTreeId } }
    : { url: treeApiUrl('/api/tree'), method: 'PUT', body: { markdown, reason, backup, source: 'ui', treeId: viewTreeId } };
}

function chainAddButton(node) {
  if (!isViewingActiveMethodTree()) return "";
  const inChain = parseChainIds(chainText).includes(node.id);
  return `<button type="button" data-action="add-to-chain" class="chainAddBtn${inChain ? " active" : ""}" title="加入底部执行链">⊕</button>`;
}

function nodeRunButton(node) {
  const hasIdea = Boolean(String(node.nextIdea || "").trim());
  return `<button type="button" data-action="materials" class="nodeRunBtn" aria-label="${attr(node.title || node.id)}的资料" title="添加、选择节点图片和文档">📎</button><button type="button" data-action="run-direct" class="nodeRunBtn${hasIdea ? "" : " is-disabled"}" title="${hasIdea ? "执行这个节点；模型按需拆分并行" : "先填写下一步思路（NextIdea）再执行"}" aria-label="执行 ${attr(node.title || node.id)}">▶</button>`;
}

function coreNodeSummary(node, { compact = true } = {}) {
  const fields = [
    { label: "问题", value: node.problem, maxChars: compact ? 150 : null },
    { label: "思路", value: node.approach, maxChars: compact ? 180 : null },
    { label: "结果", value: node.currentResult, maxChars: compact ? 180 : null }
  ];
  return `
    <section class="coreNodeSummary" aria-label="节点核心摘要">
      ${fields.map(({ label, value, maxChars }) => coreSummaryRow(label, value, maxChars)).join("")}
    </section>
  `;
}

function selectionFieldAttr(label) {
  const field = ({问题:"problem",思路:"approach",结果:"currentResult",评价:"metrics",评价标准:"metrics",批注:"notes",说明:"notes",背景:"notes",输入:"input",输出:"output",根因:"rootCauseAnalysis",案例:"caseStudy",代码与证据:"codeLoc"})[label];
  return field ? ` data-node-text-field="${field}"` : "";
}

function coreSummaryRow(label, value, maxChars = null) {
  const raw = String(value || "").replace(/\s+/g, " ").trim();
  const text = maxChars ? clipCardText(raw, maxChars) : raw;
  const missing = !text;
  const fullTitle = raw && (text !== raw || raw.length > 75) ? ` title="${attr(raw)}"` : "";
  return `
    <span class="coreSummaryRow">
      <span class="coreSummaryLabel">${label}</span>
      <span class="coreSummaryText${missing ? " muted" : ""}"${missing ? "" : selectionFieldAttr(label)}${fullTitle}>${escapeHtml(text || "未填写")}</span>
    </span>
  `;
}

function renderNodeCard(node) {
  if (node.id !== editNodeId) node = presentedNode(node);
  const isEditing = node.id === editNodeId;
  const folded = isNodeFolded(node);
  const foldBtn = folded
    ? `<button type="button" data-action="toggle-fold" class="foldBtn active" title="展开子树">⊞</button>`
    : `<button type="button" data-action="toggle-fold" class="foldBtn" title="选择子树范围并折叠" aria-label="管理子树范围">⊟</button>`;
  if (!isEditing && folded) {
    const workerPrompt = buildSubtreeWorkerPrompt(node);
    return `
      <span class="nodeCardHeader">
        <span class="headerFields">
          <span class="nodeTitle" data-node-text-field="title">${escapeHtml(node.title)}</span>
          ${completionBadge(node)}
          <span class="foldBadge">折叠 · ${Number(node.subtreeCount) || 0} 节点</span>
          <span class="connector" data-connector="${attr(node.id)}" title="从这里拖到另一个节点连接点"></span>
        </span>
        <span class="nodeActions">
          ${foldBtn}
          ${readDoneButton(node)}
          ${nodeRunButton(node)}
          <button type="button" data-action="toggle-complete" class="completeBtn" title="完成 / 取消完成">✓</button>
          <button type="button" data-action="set-current" title="设为当前推进节点">●</button>
          <button type="button" data-action="set-next" title="设为下一步推进节点">◆</button>
          ${chainAddButton(node)}
          <button type="button" data-action="add-node" title="新增节点">＋</button>
          <button type="button" data-action="delete" title="删除节点">×</button>
        </span>
      </span>
      <div class="subtreeNavigation">
        <button type="button" data-action="manage-subtree" class="subtreeToggleButton">管理范围</button>
        <button type="button" data-action="toggle-fold" class="subtreeToggleButton" title="展开子树">展开子树</button>
        <button type="button" data-action="edit-subtree" class="subtreeEnterButton" title="直接切换到这棵子树，不展开主树">去到子树 →</button>
      </div>
      ${coreNodeSummary(node, { compact: nodeCardCompact })}
      ${nodeTaskDetailBox(node)}
      ${nodeCardCompact ? "" : readRow("说明", node.notes)}
      ${nodeCardCompact ? "" : codeLocBlock(node)}
      ${nodeCardCompact ? "" : modelSummaryBlock(node, { includeCurrentResult: false })}
      <details class="subtreeWorkerPromptBox">
        <summary>Subagent Prompt（复制给 Worker）</summary>
        <pre class="subtreeWorkerPrompt">${escapeHtml(workerPrompt)}</pre>
        <button type="button" data-action="copy-subtree-prompt">复制 Prompt</button>
      </details>
      <span class="resizeHandle" title="拖动调整节点大小"></span>
    `;
  }
  if (!isEditing) {
    if (nodeCardCompact) {
      const showFocusBoxes = node.id === nextFocusId || node.id === currentFocusId;
      return `
        <span class="nodeCardHeader">
          <span class="headerFields">
            <span class="nodeTitle" data-node-text-field="title">${escapeHtml(node.title)}</span>
            ${completionBadge(node)}
            <span class="connector" data-connector="${attr(node.id)}" title="从这里拖到另一个节点连接点"></span>
          </span>
          <span class="nodeActions">
            ${foldBtn}
            <button type="button" data-action="toggle-neighbor-guides" class="neighborGuideBtn${neighborGuideVisibleIds.has(node.id) ? " active" : ""}" title="显示/隐藏邻居跳转方向">↗</button>
            ${readDoneButton(node)}
            ${nodeRunButton(node)}
            <button type="button" data-action="toggle-complete" class="completeBtn" title="完成 / 取消完成">✓</button>
            <button type="button" data-action="set-current" title="设为当前推进节点">●</button>
            <button type="button" data-action="set-next" title="设为下一步推进节点">◆</button>
            ${chainAddButton(node)}
            <button type="button" data-action="add-node" title="新增节点">＋</button>
            <button type="button" data-action="delete" title="删除节点">×</button>
          </span>
        </span>

        ${coreNodeSummary(node)}
        ${compactNodeDetails(node)}
        ${nodeTaskDetailBox(node)}
        ${showFocusBoxes ? nextIdeaBox(node) : ""}
        ${node.id === nextFocusId ? nextPlanBox(node) : ""}
        <span class="resizeHandle" title="拖动调整节点大小"></span>
      `;
    }
    return `
      <span class="nodeCardHeader">
        <span class="headerFields">
          <span class="nodeTitle" data-node-text-field="title">${escapeHtml(node.title)}</span>
          ${completionBadge(node)}
          <span class="connector" data-connector="${attr(node.id)}" title="从这里拖到另一个节点连接点"></span>
        </span>
        <span class="nodeActions">
          ${foldBtn}
          <button type="button" data-action="toggle-neighbor-guides" class="neighborGuideBtn${neighborGuideVisibleIds.has(node.id) ? " active" : ""}" title="显示/隐藏邻居跳转方向">↗</button>
          ${readDoneButton(node)}
          ${nodeRunButton(node)}
          <button type="button" data-action="toggle-complete" class="completeBtn" title="完成 / 取消完成">✓</button>
          <button type="button" data-action="set-current" title="设为当前推进节点">●</button>
          <button type="button" data-action="set-next" title="设为下一步推进节点">◆</button>
          ${chainAddButton(node)}
          <button type="button" data-action="add-node" title="新增节点">＋</button>
          <button type="button" data-action="delete" title="删除节点">×</button>
        </span>
      </span>

      ${coreNodeSummary(node, { compact: false })}
      ${readRow("评价", node.metrics)}
      ${readRow("批注", node.notes)}
      ${nodeTaskDetailBox(node)}
      ${codeLocBlock(node)}
      ${modelSummaryBlock(node, { includeCurrentResult: false })}
      ${nextIdeaBox(node)}
      ${node.id === nextFocusId ? nextPlanBox(node) : ""}
      ${selectedSkillsBlock(node)}
      <span class="resizeHandle" title="拖动调整节点大小"></span>
    `;
  }

  return `
    <span class="nodeCardHeader">
      <span class="headerFields">
        <input class="inlineInput titleInput" data-field="title" value="${attr(node.title)}" aria-label="标题">
        <span class="connector" data-connector="${attr(node.id)}" title="从这里拖到另一个节点连接点"></span>
      </span>
      <span class="nodeActions">
        ${foldBtn}
        <button type="button" data-action="toggle-neighbor-guides" class="neighborGuideBtn${neighborGuideVisibleIds.has(node.id) ? " active" : ""}" title="显示/隐藏邻居跳转方向">↗</button>
        ${readDoneButton(node)}
        ${nodeRunButton(node)}
        <button type="button" data-action="toggle-complete" class="completeBtn" title="完成 / 取消完成">✓</button>
        <button type="button" data-action="set-current" title="设为当前推进节点">●</button>
        <button type="button" data-action="set-next" title="设为下一步推进节点">◆</button>
        ${chainAddButton(node)}
        <button type="button" data-action="add-node" title="新增节点">＋</button>
        <button type="button" data-action="delete" title="删除节点">×</button>
      </span>
    </span>
    <button type="button" class="finishNodeEdit" data-action="finish-edit">完成编辑</button>

    ${editRow("问题", "problem", node.problem)}
    ${editRow("思路", "approach", node.approach)}
    ${editRow("评价", "metrics", node.metrics)}
    ${editRow("批注", "notes", node.notes)}
    ${nodeTaskDetailBox(node)}
    ${editRow("代码", "codeLoc", node.codeLoc)}
    ${modelSummaryBlock(node)}
    ${nextIdeaBox(node)}
    ${node.id === nextFocusId ? nextPlanBox(node) : ""}
    ${selectedSkillsBlock(node)}
    <span class="resizeHandle" title="拖动调整节点大小"></span>
  `;
}

function isNodeComplete(node) {
  return String(node.completion || "").trim() === "已完成";
}

function toggleNodeComplete(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  node.completion = isNodeComplete(node) ? "" : "已完成";
  syncReadFingerprintIfMarked(node);
  markDirty(`${isNodeComplete(node) ? "将标记完成" : "将取消完成"}${nodeTitle(nodeId)}`);
  renderTree();
}

function setCurrentNode(nodeId) {
  if (!nodes.some((node) => node.id === nodeId)) return;
  currentFocusId = nodeId;
  selectedId = nodeId;
  ioPreviewNodeId = nodeId;
  saveUserGraphStateFocus();
  markDirty(`将修改当前推进节点为${nodeTitle(nodeId)}`);
  renderTree();
}

function setNextNode(nodeId) {
  if (!nodes.some((node) => node.id === nodeId)) return;
  nextFocusId = nodeId;
  selectedId = nodeId;
  ioPreviewNodeId = nodeId;
  saveUserGraphStateFocus();
  markDirty(`将修改下一步推进节点为${nodeTitle(nodeId)}`);
  renderTree();
}

function editFullNodeFromLens(nodeId) {
  if (!nodes.some((node) => node.id === nodeId)) return;
  editNodeId = nodeId;
  selectedId = nodeId;
  ioPreviewNodeId = nodeId;
  closeFocusLens({ locate: false });
  renderTree();
  requestAnimationFrame(() => focusNodeInView(nodeId));
}

async function runFocusLensNode(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  if (!String(node.nextIdea || "").trim()) {
    setSaveState("先写清楚让 Agent 继续做什么");
    els.focusLensBody?.querySelector(".focusLensNextIdeaInput")?.focus();
    return;
  }
  await runDirectNode(nodeId);
}

async function runDirectNode(nodeId) {
  const scope = { treeId: viewTreeId, nodeId }, key = directRunNodeKey(scope);
  if (nodeExecutionRequests.has(key)) return;
  nodeExecutionRequests.add(key);
  try {
    if (nodeMaterialPending.has(key)) {
      setSaveState('节点资料正在保存，保存完成后自动执行…');
      await waitForNodeMaterialSave(scope);
    }
    if (viewTreeId !== scope.treeId) throw new Error('已切换到其它树，请返回原树执行该节点。');
    const node = nodes.find((item) => item.id === nodeId);
    const nextIdea = String(node?.nextIdea || "").trim();
    if (!node || !nextIdea) {
      setSaveState("先写清楚让 Agent 继续做什么");
      return;
    }
    const prompt = [
      "【任务树节点执行】",
      `节点：${node.title || node.id}（${node.id}）`,
      `问题：${node.problem || ""}`,
      `当前思路：${node.approach || ""}`,
      `下一步：${nextIdea}`,
      "请完成这个节点的下一步工作，续接该节点的已有对话；按任务需要直接实施或拆分独立任务并行执行。不要重复其它正在执行的节点工作。完成后简要说明改动和结果。"
    ].filter(Boolean).join("\n");
    if (dirty) await saveTree();
    if (viewTreeId !== scope.treeId) throw new Error('已切换到其它树，请返回原树执行该节点。');
    const payload = await runCodex({ prompt, fresh: false, open: false, progress: true, nodeId, treeId: scope.treeId });
    if (payload?.id || payload?.runId) beginDirectRunProgress(payload);
  } finally { nodeExecutionRequests.delete(key); }
}

function handleFocusLensAction(action, nodeId) {
  if (action === 'materials') void openNodeMaterials(nodeId);
  if (action === "set-current") setCurrentNode(nodeId);
  if (action === "set-next") setNextNode(nodeId);
  if (action === "toggle-complete") toggleNodeComplete(nodeId);
  if (action === "edit-node") editFullNodeFromLens(nodeId);
  if (action === "toggle-chain") {
    if (parseChainIds(chainText).includes(nodeId)) removeNodeFromChain(nodeId);
    else addNodeToChain(nodeId);
  }
  if (action === "run-agent") {
    runFocusLensNode(nodeId).catch((error) => setSaveState(`模型没能启动：${error.message}`));
  }
  if (action === 'open-subtree') {
    enterSubtreeWorkspace(nodes.find(node => node.id === nodeId)).catch(error => setSaveState(error.message));
  }
}

async function handleSubtreeAction(action, nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (action === "edit-subtree") {
    await enterSubtreeWorkspace(node);
    return;
  }
  if (action === "manage-subtree") return openSubtreeMembership(nodeId);
  if (action !== "toggle-fold") return;
  if (offlineMode) {
    const key=`${activeSubtreePath||'main'}:${nodeId}`;
    const saved=offlineFoldViews.get(key);
    if (saved) {
      nodes=saved.nodes;edges=saved.edges;offlineFoldViews.delete(key);
    } else if (isNodeFolded(node)) {
      const markdown=window.__taskTreeOffline.subtrees[node.subtreeFile];
      if(typeof markdown!=='string')throw Error('此子树未包含在快照内');
      const parsed=parseMarkdown(markdown);
      offlineFoldViews.set(key,structuredClone({nodes,edges}));
      const ids=new Set(parsed.nodes.map(n=>n.id));
      for(const root of parsed.nodes)if(root.id===nodeId){root.folded=false;root.subtreeFile='';}
      nodes=[...nodes.filter(n=>!ids.has(n.id)),...parsed.nodes];
      edges=normalizeEdges([...edges,...parsed.edges],nodes);
    } else {
      const ids=collectSubtreeNodeIds(nodeId);
      if(ids.size<2){setSaveState('这个节点没有可折叠的分支');return;}
      const snapshot=structuredClone({nodes,edges});offlineFoldViews.set(key,snapshot);
      const file=`offline/${encodeURIComponent(key)}.md`;
      window.__taskTreeOffline.subtrees[file]=toSubtreeMarkdown(nodes.filter(n=>ids.has(n.id)),edges.filter(e=>e.endpoints.every(id=>ids.has(id))),nodeId);
      nodes=nodes.filter(n=>n.id===nodeId||!ids.has(n.id));
      edges=edges.filter(e=>e.endpoints.every(id=>nodes.some(n=>n.id===id)));
      const stub=nodes.find(n=>n.id===nodeId);stub.folded=true;stub.subtreeFile=file;
    }
    renderTree();return;
  }
  if (workspaceMode === "subtree" && isNodeFolded(node)) {
    setSaveState("调整归属请使用管理范围；完整展开请先返回上一层");
    return;
  }
  if (!node) throw new Error(`找不到节点：${nodeId}`);
  if (isNodeFolded(node)) await unfoldSubtree(nodeId);
  else await openSubtreeMembership(nodeId);
}
const offlineFoldViews=new Map();

function nextIdeaBox(node) {
  return `
    <span class="nextIdeaBox">
      <span class="nextIdeaLabel">Agent 下一步思路 · 唯一执行依据</span>
      <textarea class="nextIdeaInput" placeholder="写这个节点接下来怎么推进">${escapeHtml(node.nextIdea || "")}</textarea>
      ${nodeEditorMaterialBox(node.id)}
    </span>
  `;
}

function modelSummaryBlock(node, { includeCurrentResult = true } = {}) {
  return `
    <section class="modelFields">
      ${includeCurrentResult ? `
        <span class="modelField">
          <span class="modelFieldLabel">当前结果</span>
          ${renderModelFieldMarkdown(node.currentResult, "等待大模型填写")}
        </span>
      ` : ""}
      <span class="modelField">
        <span class="modelFieldLabel">根因分析</span>
        <span class="modelFieldText">${escapeHtml(node.rootCauseAnalysis || "等待大模型填写")}</span>
      </span>
      <details class="caseStudy">
        <summary>case_study</summary>
        <div>${escapeHtml(node.caseStudy || "等待大模型填写经典 case 和错误原因。")}</div>
      </details>
    </section>
  `;
}

function renderModelFieldMarkdown(value, placeholder) {
  const text = String(value || "").trim();
  if (!text) {
    return `<div class="modelFieldMarkdown muted">${escapeHtml(placeholder)}</div>`;
  }
  return `<div class="modelFieldMarkdown">${renderMarkdownLite(text)}</div>`;
}

function nextPlanBox(node) {
  const hasSkills = parseSelectedSkills(node?.selectedSkills).size > 0;
  const btnLabel = hasSkills ? "管理 skill" : "推荐 skill";
  return `
    <span class="nextPlanBox">
      <span class="nextPlanLabel" title="仅供你自己备忘；Agent 禁止把这里当作执行指令">用户备忘 · Agent 不执行</span>
      <textarea class="nextPlanInput" placeholder="可长期不更新；真正执行内容请写在下方「下一步思路」">${escapeHtml(nextPlan || "")}</textarea>
      <span></span>
      <button type="button" class="skillRecommendBtn" title="打开能力面板，推荐或修改 skill">${btnLabel}</button>
    </span>
  `;
}

function selectedSkillsBlock(node) {
  const selected = parseSelectedSkills(node.selectedSkills);
  if (!selected.size) return "";
  const lookup = new Map(skillRecommendations.map((skill) => [skill.id, skill]));
  const labels = [...selected].map((id) => {
    const skill = lookup.get(id);
    return skill?.name || skillIdLabel(id);
  });
  const tooltips = [...selected].map((id) => {
    const skill = lookup.get(id);
    const name = skill?.name || skillIdLabel(id);
    const summary = skill?.functionText || "";
    return summary ? `${name}：${summary}` : name;
  }).join("\n");
  return `
    <span class="selectedSkillsBox">
      <span class="selectedSkillsHeader">
        <span class="selectedSkillsLabel">已选能力 · ${selected.size}</span>
        <button type="button" class="skillOpenBtn" data-action="open-skill-panel" title="打开能力面板，查看或修改已选 skill">管理能力</button>
      </span>
      <span class="selectedSkillsText" title="${attr(tooltips)}">${escapeHtml(labels.join(" · "))}</span>
    </span>
  `;
}

function isPlausibleCodeLocPath(pathPart) {
  const p = String(pathPart || "").trim();
  if (!p || p.length > 280) return false;
  if (/^[A-Za-z]:\\/.test(p)) return true;
  if (/[\\/]/.test(p)) return true;
  if (/^\.{0,2}[\\/]/.test(p)) return true;
  if (/\.[A-Za-z0-9]{1,8}$/i.test(p)) return true;
  return false;
}

function parseCodeLocRefs(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const stripped = line.replace(/^[-*]\s+/, "").trim();
      const hashMatch = stripped.match(/^(.+?)\s+#\s+(.+)$/);
      const comment = hashMatch ? hashMatch[2].trim() : "";
      const main = hashMatch ? hashMatch[1].trim() : stripped;
      const lineMatch = main.match(/:(\d+)(?:-(\d+))?$/);
      if (lineMatch) {
        const pathPart = main.slice(0, -lineMatch[0].length).trim();
        if (isPlausibleCodeLocPath(pathPart)) {
          return {
            path: pathPart,
            line: Number.parseInt(lineMatch[1], 10) || 1,
            lineEnd: lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : null,
            comment,
            raw: stripped,
            clickable: true
          };
        }
      }
      if (isPlausibleCodeLocPath(main)) {
        return { path: main, line: 1, lineEnd: null, comment, raw: stripped, clickable: true };
      }
      return { path: "", line: 1, lineEnd: null, comment, raw: stripped, clickable: false };
    });
}

function codeLocBlock(node) {
  const text = String(node.codeLoc || "").trim();
  if (!text) return "";
  const refs = parseCodeLocRefs(text);
  const countLabel = refs.length ? `${refs.length} 处` : "…";
  const body = refs.length
    ? refs.map((ref) => renderCodeLocLine(ref)).join("")
    : `<div class="codeLocPlain">${escapeHtml(text)}</div>`;
  return `
    <details class="codeLocBox">
      <summary>代码位置 · ${countLabel}</summary>
      <div class="codeLocLines">${body}</div>
    </details>
  `;
}

function renderCodeLocLine(ref) {
  if (!ref.clickable) {
    return `<div class="codeLocPlain">${escapeHtml(ref.raw)}${ref.comment ? ` <span class="codeLocComment"># ${escapeHtml(ref.comment)}</span>` : ""}</div>`;
  }
  const label = ref.lineEnd && ref.lineEnd !== ref.line
    ? `${ref.path}:${ref.line}-${ref.lineEnd}`
    : `${ref.path}:${ref.line}`;
  return `
    <button type="button" class="codeLocLink" data-code-path="${attr(ref.path)}" data-code-line="${ref.line}" title="在 VS Code / Cursor 中打开">
      <span class="codeLocPath">${escapeHtml(label)}</span>
      ${ref.comment ? `<span class="codeLocComment"># ${escapeHtml(ref.comment)}</span>` : ""}
    </button>
  `;
}

function formatApiFetchError(error, response, action = "请求") {
  const portHint = window.location.port ? `（当前页面端口 ${window.location.port}）` : "";
  if (error?.message === "Failed to fetch" || /failed to fetch/i.test(String(error?.message || ""))) {
    return `${action}失败：任务图后台未响应${portHint}。请关闭此窗口后重新双击「打开任务图.cmd」。`;
  }
  if (response?.status === 404 && action.includes("编辑器")) {
    return "打开编辑器失败：当前后台版本过旧，请重新打开任务图（关闭窗口后再双击 打开任务图.cmd）。";
  }
  return error?.message || `${action}失败`;
}

async function probeServerFeatures() {
  try {
    const response = await fetch("/api/server-info", { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function projectRuntimeUrl(payload) {
  const url = new URL(payload.url, window.location.href);
  if (payload.updatePending && payload.desiredRevision) {
    url.searchParams.set('expectedRuntimeRevision', payload.desiredRevision);
  } else if (payload.updatePending) {
    url.searchParams.set('runtimeUpdatePending', '1');
  }
  return url.href;
}

function renderRuntimeUpdateStatus(project) {
  const url = new URL(window.location.href);
  const expected = url.searchParams.get('expectedRuntimeRevision');
  const unknownTarget = url.searchParams.get('runtimeUpdatePending') === '1';
  const verifiedCurrent = project.updatePending === false && project.desiredRevision && project.runtimeRevision === project.desiredRevision;
  const pending = project.updatePending === true || !project.runtimeRevision || (expected && project.runtimeRevision !== expected) || (unknownTarget && !verifiedCurrent);
  let banner = document.getElementById('runtimeUpdateWarning');
  if (!pending) {
    banner?.remove();
    if (expected || unknownTarget) {
      url.searchParams.delete('expectedRuntimeRevision');
      url.searchParams.delete('runtimeUpdatePending');
      history.replaceState(null, '', url.href);
    }
    return;
  }
  if (!banner) {
    banner = document.createElement('aside');
    banner.id = 'runtimeUpdateWarning';
    banner.className = 'runtimeUpdateWarning';
    banner.setAttribute('role', 'status');
    document.body.append(banner);
  }
  banner.textContent = project.runtimeRevision && !unknownTarget
    ? '后台更新尚未生效：现有任务与成果保留，新版并发修复还未加载。空闲后重新打开项目核对更新。'
    : '后台版本无法核对：现有任务与成果保留，不能确认新版并发修复已生效。空闲后重新打开项目核对更新。';
}

let backendProbePromise = null;
let backendProbeFailures = 0;

function renderBackendConnectionState(error) {
  let status = document.getElementById('backendConnectionState');
  if (!error) {
    backendProbeFailures = 0;
    if (status) { status.hidden = true; status.textContent = ''; status.title = ''; }
    return;
  }
  if (!status) {
    status = document.createElement('span');
    status.id = 'backendConnectionState';
    status.setAttribute('role', 'status');
    els.saveState.insertAdjacentElement('afterend', status);
  }
  backendProbeFailures++;
  status.hidden = false;
  status.textContent = backendProbeFailures > 1 ? '后台连接中断，正在重连' : '连接重试中';
  status.title = `/api/project · ${error.name === 'TimeoutError' ? '4 秒内未完成连接检查' : error.message}`;
}

async function probeBackendConnection() {
  if (document.hidden) return false;
  if (backendProbePromise) return backendProbePromise;
  backendProbePromise = probeBackendConnectionOnce().finally(() => { backendProbePromise = null; });
  return backendProbePromise;
}

async function probeBackendConnectionOnce() {
  try {
    const response = await fetch("/api/project", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const project = await response.json();
    renderBackendConnectionState(null);
    renderRuntimeUpdateStatus(project);
    if (els.projectSwitchName && project.name) {
      els.projectSwitchName.textContent = project.name;
      els.projectSwitchBtn?.setAttribute("title", `${project.root} · 切换使用本 IDE 的项目与对话`);
    }
    window.taskTreeRemote?.setProject(project);
    return true;
  } catch (error) {
    // A liveness probe does not say whether a tree save or knowledge query failed.
    // Keep their state intact; the next scheduled probe clears this warning.
    renderBackendConnectionState(error);
    return false;
  }
}

function wireCodeLocLinks(container) {
  container.querySelectorAll(".codeLocLink[data-code-path]").forEach((button) => {
    button.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openInEditor(button.dataset.codePath, Number.parseInt(button.dataset.codeLine, 10) || 1);
    });
  });
}

async function openInEditor(filePath, line = 1) {
  if (!filePath) return;
  setSaveState(`正在打开 ${filePath}:${line}...`);
  try {
    const response = await fetch("/api/open-in-editor", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: filePath, line })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      setSaveState(data.error || formatApiFetchError(null, response, "打开编辑器"));
      return;
    }
    setSaveState(`已在 ${data.editor || "编辑器"} 打开 ${filePath}:${line}`);
  } catch (error) {
    setSaveState(formatApiFetchError(error, null, "打开编辑器"));
  }
}

function readRow(label, value) {
  return `
    <span class="cardRow">
      <span class="cardLabel">${label}</span>
      <span class="readText"${value ? selectionFieldAttr(label) : ""}>${escapeHtml(value || "未填写")}</span>
    </span>
  `;
}

function clipCardText(value, maxChars = 120) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function completionBadge(node) {
  const text = String(node.completion || "").trim() || "未开始";
  return `<span class="completionBadge" data-completion="${attr(text)}">${escapeHtml(text)}</span>`;
}

function resultTeaser(node) {
  const text = clipCardText(node.currentResult, 90);
  if (!text) return `<span class="resultTeaser muted">尚无结果</span>`;
  return `<span class="resultTeaser" title="${attr(String(node.currentResult || "").replace(/\s+/g, " ").trim())}">结果 · ${escapeHtml(text)}</span>`;
}

function syncNodeCardCompactButton() {
  if (!els.nodeCardCompactBtn) return;
  els.nodeCardCompactBtn.setAttribute("aria-pressed", nodeCardCompact ? "true" : "false");
  els.nodeCardCompactBtn.classList.toggle("active", nodeCardCompact);
  els.nodeCardCompactBtn.textContent = nodeCardCompact ? "摘要" : "详文";
  els.nodeCardCompactBtn.title = nodeCardCompact
    ? "当前：摘要模式（点击切回详文）"
    : "当前：详文模式（点击改为摘要）";
}

function toggleNodeCardCompact() {
  editNodeId = null;
  nodeCardCompact = !nodeCardCompact;
  try {
    localStorage.setItem(NODE_CARD_COMPACT_STORAGE_KEY, nodeCardCompact ? "1" : "0");
  } catch {
    // ignore quota / private mode
  }
  syncNodeCardCompactButton();
  renderTree();
}

const nodeTaskDetailCache = new Map();
const nodeTaskDetailOpen = new Set();
function nodeTaskDetailPath(node) {
  const named=String(node.notes||'').match(/subtrees\/[^\s。；]+\.task\.json/);
  if(named)return named[0];
  if(String(node.subtreeFile||'').match(/^subtrees\/P_[^/]+\.md$/))return node.subtreeFile.replace(/\.md$/,'.task.json');
  return /^P_.+_.+/.test(node.id||'')?`subtrees/${node.id}.task.json`:'';
}
function nodeTaskDetailKey(file) {return `${viewTreeId}:${file}`;}
async function loadNodeTaskDetail(file) {
  const key=nodeTaskDetailKey(file),cached=nodeTaskDetailCache.get(key);
  if(cached?.data)return cached.data;
  if(cached?.pending)return cached.pending;
  const entry={};nodeTaskDetailCache.set(key,entry);
  entry.pending=(async()=>{
    try {
      // Unlike file previews, this endpoint returns the entire file, no maxChars.
      const response=await fetch(`/api/file?path=${encodeURIComponent(file)}&raw=1`);
      const text=await response.text();
      if(!response.ok)throw new Error(text||`HTTP ${response.status}`);
      const data=JSON.parse(text);
      if(typeof data.instruction!=='string'||!data.instruction.trim())throw new Error('任务文件缺少完整说明');
      entry.data=data;return data;
    }catch(error){entry.error=error.message;throw error;}
    finally{delete entry.pending;}
  })();
  return entry.pending;
}
function nodeTaskDetailBody(file) {
  const entry=nodeTaskDetailCache.get(nodeTaskDetailKey(file));
  if(entry?.error)return `<p role="alert">任务说明读取失败：${escapeHtml(entry.error)}</p><button type="button" data-task-detail-retry>重试</button>`;
  if(!entry?.data)return '<p>正在读取完整任务说明…</p>';
  const task=entry.data;
  const text=(heading,value)=>value?`<h4>${heading}</h4><pre>${escapeHtml(typeof value==='string'?value:JSON.stringify(value,null,2))}</pre>`:'';
  return text('任务',task.title)+text('完整任务说明',task.instruction)+text('分支上下文',task.branchContext)+text('共享接口约定',task.sharedContract)+text('前置任务',(task.dependsOn||[]).join('、'));
}
function nodeTaskDetailBox(node) {
  const file=nodeTaskDetailPath(node);if(!file)return '';
  const key=nodeTaskDetailKey(file);
  return `<details class="nodeTaskDetail" data-task-detail="${attr(file)}"${nodeTaskDetailOpen.has(key)?' open':''}><summary>完整任务说明</summary><div class="nodeTaskDetailBody">${nodeTaskDetailBody(file)}</div></details>`;
}
async function refreshNodeTaskDetail(details) {
  const file=details.dataset.taskDetail,key=nodeTaskDetailKey(file);
  try{await loadNodeTaskDetail(file);}catch{}
  if(key!==nodeTaskDetailKey(file))return;
  for(const panel of document.querySelectorAll('[data-task-detail]'))if(panel.dataset.taskDetail===file){
    panel.querySelector('.nodeTaskDetailBody').innerHTML=nodeTaskDetailBody(file);
  }
}

function compactNodeDetails(node) {
  const open = nodeDetailsOpenIds.has(node.id) ? " open" : "";
  return `
    <details class="nodeCardDetails"${open} data-node-details="${attr(node.id)}">
      <summary>详情 · 评价 / 备注 / 根因 / 证据</summary>
      ${readRow("评价", node.metrics)}
      ${readRow("批注", node.notes)}
      ${codeLocBlock(node)}
      ${modelSummaryBlock(node, { includeCurrentResult: false })}
      ${selectedSkillsBlock(node)}
    </details>
  `;
}

function ioPreviewBody(value, kind = "input", nodeId = "") {
  const text = String(value || "").trim();
  if (!text) {
    const emptyHint = kind === "output"
      ? "粘贴短结果片段，可补充输出文件路径"
      : "粘贴短输入样例，可补充源文件路径";
    return `<div class="ioPreviewEmpty muted">${emptyHint}</div>`;
  }

  const lines = parseIoLines(text);
  if (!lines.length) return `<div class="ioPreviewEmpty muted">未填写</div>`;
  const filePaths = unique(lines.flatMap((line) => detectIoLineFilePaths(line)));

  return `
    <div class="ioPreviewLines">
      ${lines.map((line) => renderIoLineRow(line)).join("")}
      ${filePaths.length ? `
        <div class="ioFileSnapshots" data-io-files-for="${attr(nodeId)}">
          ${filePaths.map((filePath) => renderIoFileSnapshot(filePath)).join("")}
        </div>
      ` : ""}
    </div>
  `;
}

function parseIoLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const stripped = line.replace(/^[-*]\s+/, "").replace(/^\d+\.\s+/, "").trim();
      const hashMatch = stripped.match(/^(.+?)\s+#\s+(.+)$/);
      if (hashMatch) {
        return { value: hashMatch[1].trim(), comment: hashMatch[2].trim() };
      }
      const slashMatch = stripped.match(/^(.+?)\s+\/\/\s+(.+)$/);
      if (slashMatch) {
        return { value: slashMatch[1].trim(), comment: slashMatch[2].trim() };
      }
      const cnMatch = stripped.match(/^(.+?)\s+[（(]([^）)]+)[）)]\s*$/);
      if (cnMatch) {
        return { value: cnMatch[1].trim(), comment: cnMatch[2].trim() };
      }
      return { value: stripped, comment: "" };
    });
}

function renderIoLineRow(line) {
  const filePath = detectFilePaths(line.value)[0];
  const valueHtml = filePath
    ? `<button type="button" class="ioPreviewLink ioPreviewValue" data-file-path="${attr(filePath)}" title="预览文件">${escapeHtml(line.value)}</button>`
    : `<span class="ioPreviewValue">${escapeHtml(line.value)}</span>`;
  const commentHtml = line.comment
    ? `<span class="ioPreviewComment">${escapeHtml(line.comment)}</span>`
    : `<span class="ioPreviewComment muted">未写注释</span>`;
  return `<div class="ioPreviewLine">${valueHtml}${commentHtml}</div>`;
}

function detectIoLineFilePaths(line) {
  return unique([
    ...detectFilePaths(line.value),
    ...detectFilePaths(line.comment)
  ]);
}

function renderIoFileSnapshot(filePath) {
  const cached = ioFilePreviewCache.get(filePath);
  if (!cached || cached.loading) {
    return `
      <section class="ioFileSnapshot is-loading" data-file-path="${attr(filePath)}">
        <header><button type="button" class="ioFilePathBtn" data-file-path="${attr(filePath)}">${escapeHtml(filePath)}</button><span>读取中</span></header>
        <pre>正在读取文件开头...</pre>
      </section>
    `;
  }
  if (cached.error) {
    return `
      <section class="ioFileSnapshot is-error" data-file-path="${attr(filePath)}">
        <header><button type="button" class="ioFilePathBtn" data-file-path="${attr(filePath)}">${escapeHtml(filePath)}</button><span>路径无效</span></header>
        <pre>${escapeHtml(cached.error)}</pre>
      </section>
    `;
  }
  const sizeText = Number.isFinite(cached.size) ? `${cached.size} bytes` : "";
  const tail = cached.truncated ? " · 已截断" : "";
  return `
    <section class="ioFileSnapshot" data-file-path="${attr(filePath)}">
      <header><button type="button" class="ioFilePathBtn" data-file-path="${attr(filePath)}">${escapeHtml(cached.path || filePath)}</button><span>${escapeHtml(sizeText + tail)}</span></header>
      <pre>${escapeHtml(cached.content || "(空文件)")}</pre>
    </section>
  `;
}

function wireIoPreviewLinks(container) {
  container.querySelectorAll("button[data-file-path]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openWorkspaceFile(button.dataset.filePath);
    });
  });
  loadIoFileSnapshots(container);
}

function loadIoFileSnapshots(container) {
  if (offlineMode) return;
  const filePaths = unique([...container.querySelectorAll(".ioFileSnapshot[data-file-path]")]
    .map((item) => item.getAttribute("data-file-path"))
    .filter(Boolean));
  for (const filePath of filePaths) loadIoFilePreview(filePath);
}

async function loadIoFilePreview(filePath) {
  if (!filePath || ioFilePreviewRequests.has(filePath)) return;
  const cached = ioFilePreviewCache.get(filePath);
  if (cached && !cached.loading) return;
  ioFilePreviewRequests.add(filePath);
  ioFilePreviewCache.set(filePath, { loading: true });
  try {
    const response = await fetch(`/api/file?path=${encodeURIComponent(filePath)}&preview=1&maxChars=${IO_FILE_PREVIEW_CHARS}`);
    const data = await response.json().catch(async () => ({ error: await response.text() }));
    if (!response.ok) {
      ioFilePreviewCache.set(filePath, { error: data.error || String(data || "无法读取文件") });
    } else {
      ioFilePreviewCache.set(filePath, data);
    }
  } catch (error) {
    ioFilePreviewCache.set(filePath, { error: error.message || "无法读取文件" });
  } finally {
    ioFilePreviewRequests.delete(filePath);
    if (ioPreviewNodeId) renderTree();
  }
}

async function openWorkspaceFile(filePath) {
  if (!filePath) return;
  if(/\.(?:html?|png|jpe?g|gif|webp|avif|svg)$/i.test(filePath)){
    window.open(`/api/file?path=${encodeURIComponent(filePath)}`,'_blank','noopener');
    setSaveState(`已打开 ${filePath}`);return;
  }
  setSaveState(`正在打开 ${filePath}...`);
  try {
    const response = await fetch(`/api/file?path=${encodeURIComponent(filePath)}&raw=1`);
    const body = await response.text();
    if (!response.ok) {
      setSaveState(`无法打开 ${filePath}`);
      if (els.filePreviewDialog) {
        els.filePreviewTitle.textContent = filePath;
        els.filePreviewContent.textContent = body || "File not found";
        els.filePreviewDialog.showModal();
      }
      return;
    }
    if (els.filePreviewDialog) {
      els.filePreviewTitle.textContent = filePath;
      els.filePreviewContent.textContent = body;
      els.filePreviewDialog.showModal();
    }
    setSaveState(`已打开 ${filePath}`);
  } catch (error) {
    setSaveState(`无法打开 ${filePath}: ${error.message}`);
  }
}

function detectFilePaths(value) {
  const text = String(value || "");
  const found = new Set();

  const add = (raw) => {
    const cleaned = cleanFilePathCandidate(raw);
    if (cleaned && isPlausibleFilePath(cleaned)) found.add(cleaned);
  };

  for (const match of text.matchAll(/\[[^\]]*]\(([^)]+)\)/g)) add(match[1]);
  for (const match of text.matchAll(/["'`]([^"'`\r\n]+?)["'`]/g)) add(match[1]);
  for (const match of text.match(/[A-Za-z]:\\[^\r\n"'`<>|?*]+?(?:\.[A-Za-z0-9]{1,8})?/g) || []) add(match);

  const chunks = text.split(/[\r\n、,，;；]+/);
  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    add(trimmed);
    for (const match of trimmed.match(/(?:[A-Za-z]:\\|(?:\.{1,2}[\\/])?)?[\w\u4e00-\u9fa5 ._-]+(?:[\\/][\w\u4e00-\u9fa5 ._-]+)*\.(?:md|txt|json|jsonl|csv|tsv|log|js|ts|tsx|css|html|yaml|yml|ps1|cmd|py|sh)/gi) || []) {
      add(match);
    }
  }

  return [...found];
}

function cleanFilePathCandidate(raw) {
  let cleaned = String(raw || "")
    .trim()
    .replace(/^path\s*[:：]\s*/i, "")
    .replace(/^file\s*[:：]\s*/i, "")
    .replace(/^路径\s*[:：]\s*/i, "")
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/[，。；;、)）\]]+$/g, "")
    .trim();

  const fileMatch = cleaned.match(/((?:[A-Za-z]:\\|(?:\.{1,2}[\\/])?)?[\w\u4e00-\u9fa5 ._-]+(?:[\\/][\w\u4e00-\u9fa5 ._-]+)*\.[A-Za-z0-9]{1,8})/);
  if (fileMatch) cleaned = fileMatch[1];
  return cleaned.trim();
}

function isPlausibleFilePath(cleaned) {
  if (!cleaned || cleaned.length > 260) return false;
  if (/[<>|?*]/.test(cleaned)) return false;
  if (/[、，。；;]/.test(cleaned)) return false;
  if (!/\.[A-Za-z0-9]{1,8}$/.test(cleaned)) return false;
  if (/^[A-Za-z]:\\/.test(cleaned)) return true;
  if (/^(?:\.{1,2}[\\/])/.test(cleaned)) return true;
  if (/^[\w\u4e00-\u9fa5 ._-]+\.[A-Za-z0-9]{1,8}$/.test(cleaned)) return true;
  return /[\\/]/.test(cleaned);
}

function detectFilePath(value) {
  return detectFilePaths(value)[0] || "";
}


function editRow(label, field, value, kind = "textarea") {
  const control = kind === "input"
    ? `<input class="inlineInput" data-field="${field}" value="${attr(value)}" aria-label="${label}">`
    : `<textarea class="inlineTextarea" data-field="${field}" aria-label="${label}">${escapeHtml(value || "")}</textarea>`;
  return `
    <span class="cardRow">
      <span class="cardLabel">${label}</span>
      ${control}
    </span>
  `;
}

function rerenderEdges(extraPath = "") {
  els.edges.innerHTML = `${renderEdges()}${extraPath}`;
  renderEdgeLabels();
}

function rerenderEdgePaths(extraPath = "") {
  els.edges.innerHTML = `${renderEdges()}${extraPath}`;
}

function renderEdges() {
  const highlights = getFocusHighlights();
  return edges.map((edge) => {
    const points = edge.endpoints.map(getNodePort).filter(Boolean);
    if (points.length < 2) return "";
    const hub = edgeHub(points, edge);
    const isLinked = Boolean(selectedId && edge.endpoints.includes(selectedId));
    const isDimmed = Boolean(selectedId && !isLinked && !highlights.currentEdges.has(edge.id) && !highlights.nextEdges.has(edge.id));
    const lines = points.map((point) => {
      const midX = (point.x + hub.x) / 2;
      const classes = ["edgePath"];
      if (highlights.currentEdges.has(edge.id)) classes.push("currentPath");
      if (highlights.nextEdges.has(edge.id)) classes.push("nextPath");
      if (isLinked) classes.push("linked");
      if (isDimmed) classes.push("dimmed");
      return `<path class="${classes.join(" ")}" data-edge="${attr(edge.id)}" d="M ${point.x} ${point.y} C ${midX} ${point.y}, ${midX} ${hub.y}, ${hub.x} ${hub.y}" />`;
    });
    const hubClasses = ["edgeHub"];
    if (expandedEdgeLabelIds.has(edge.id)) hubClasses.push("expanded");
    if (isLinked) hubClasses.push("linked");
    if (isDimmed) hubClasses.push("dimmed");
    return `${lines.join("")}<circle class="${hubClasses.join(" ")}" data-edge-hub="${attr(edge.id)}" cx="${hub.x}" cy="${hub.y}" r="6"><title>点击显示/隐藏关系</title></circle>`;
  }).join("");
}

function renderEdgeLabels() {
  els.edgeLabels.innerHTML = "";
  for (const edge of edges) {
    const points = edge.endpoints.map(getNodePort).filter(Boolean);
    if (points.length < 2) continue;
    const isEditing = edge.id === editEdgeId;
    const isExpanded = expandedEdgeLabelIds.has(edge.id);
    if (!isEditing && !isExpanded) continue;
    migrateLegacyEdgeLabelPosition(edge, points);
    const hub = edgeHub(points, edge);
    const x = hub.x + 10;
    const y = hub.y - 28;
    const label = document.createElement("section");
    label.className = `edgeEditor${isEditing ? " editing" : ""}`;
    label.style.left = `${x}px`;
    label.style.top = `${y}px`;
    label.dataset.edgeId = edge.id;
    label.innerHTML = isEditing ? renderEdgeEdit(edge) : renderEdgeRead(edge);
    wireEdgeEditor(label, edge.id);
    els.edgeLabels.appendChild(label);
  }
}

function renderEdgeRead(edge) {
  return `
    <div class="edgeReadLabel">${escapeHtml(edge.label || "未命名关系")}</div>
    <div class="edgeEndpointNames" title="连接的节点">${escapeHtml(edge.endpoints.map(nodeTitle).join(" / "))}</div>
    ${edge.notes ? `<div class="edgeReadNotes">${escapeHtml(edge.notes)}</div>` : ""}
    <button type="button" data-edge-action="delete">×</button>
  `;
}

function renderEdgeEdit(edge) {
  return `
    <input class="edgeInput" data-edge-field="label" value="${attr(edge.label)}" placeholder="关系">
    <div class="edgeEndpointNames" title="连接的节点">${escapeHtml(edge.endpoints.map(nodeTitle).join(" / "))}</div>
    <textarea class="edgeNotes" data-edge-field="notes" placeholder="边批注">${escapeHtml(edge.notes || "")}</textarea>
    <button type="button" data-edge-action="delete">×</button>
  `;
}

function wireEdgeEditor(label, edgeId) {
  label.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    startEdgeLabelDrag(event, edgeId, label);
  });
  label.addEventListener("dblclick", (event) => {
    if (event.target.closest("button")) return;
    editEdgeId = edgeId;
    expandedEdgeLabelIds.add(edgeId);
    rerenderEdges();
  });
  for (const control of label.querySelectorAll("[data-edge-field]")) {
    if (control.dataset.edgeField !== "endpoints") {
      control.addEventListener("input", () => updateEdgeField(edgeId, control.dataset.edgeField, control.value, false));
    }
    control.addEventListener("change", () => updateEdgeField(edgeId, control.dataset.edgeField, control.value, true));
  }
  label.querySelector("[data-edge-action='delete']").addEventListener("click", () => {
    const edge = edges.find((item) => item.id === edgeId);
    edges = edges.filter((edge) => edge.id !== edgeId);
    expandedEdgeLabelIds.delete(edgeId);
    if (editEdgeId === edgeId) editEdgeId = null;
    markDirty(`将删除关系${edge?.label || edgeId}`);
    rerenderEdges();
  });
}

function toggleEdgeLabel(edgeId) {
  if (!edgeId || !edges.some((edge) => edge.id === edgeId)) return;
  if (expandedEdgeLabelIds.has(edgeId)) {
    expandedEdgeLabelIds.delete(edgeId);
    if (editEdgeId === edgeId) editEdgeId = null;
  } else {
    expandedEdgeLabelIds.add(edgeId);
  }
  rerenderEdges();
}

function startEdgeLabelDrag(event, edgeId, label) {
  if (isInteractive(event.target) || event.button !== 0) return;
  const edge = edges.find((item) => item.id === edgeId);
  if (!edge) return;
  event.preventDefault();
  label.setPointerCapture(event.pointerId);
  const points = edge.endpoints.map(getNodePort).filter(Boolean);
  const base = edgeBaseHub(points);
  const start = {
    pointerX: event.clientX,
    pointerY: event.clientY,
    offsetX: Number.isFinite(edge.offsetX) ? edge.offsetX : 0,
    offsetY: Number.isFinite(edge.offsetY) ? edge.offsetY : 0,
    baseX: base.x,
    baseY: base.y
  };

  function move(moveEvent) {
    edge.offsetX = start.offsetX + (moveEvent.clientX - start.pointerX) / graphView.scale;
    edge.offsetY = start.offsetY + (moveEvent.clientY - start.pointerY) / graphView.scale;
    const hub = { x: start.baseX + edge.offsetX, y: start.baseY + edge.offsetY };
    label.style.left = `${hub.x + 10}px`;
    label.style.top = `${hub.y - 28}px`;
    rerenderEdgePaths();
  }

  function up() {
    label.removeEventListener("pointermove", move);
    label.removeEventListener("pointerup", up);
    label.removeEventListener("pointercancel", up);
    markDirty("将修改边标签和边的走线位置");
  }

  label.addEventListener("pointermove", move);
  label.addEventListener("pointerup", up);
  label.addEventListener("pointercancel", up);
}

function wireNodeCard(nodeCard, nodeId) {
  nodeCard.querySelector("[data-action='finish-edit']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    editNodeId = null;
    renderTree();
  });
  nodeCard.querySelector('[data-action="materials"]')?.addEventListener('click', event => {
    event.stopPropagation(); void openNodeMaterials(nodeId);
  });
  nodeCard.addEventListener("pointerdown", (event) => {
    if (isInteractive(event.target)) return;
    const prevSelectedId = selectedId;
    selectedId = nodeId;
    const selectionChanged = prevSelectedId !== nodeId;
    if (selectionChanged) ioPreviewNodeId = nodeId;
    for (const item of els.nodesLayer.querySelectorAll(".graphNode")) {
      item.classList.toggle("selected", item === nodeCard);
    }
    if (selectionChanged) renderTree();
    startNodeDrag(event, nodeId, nodeCard, () => {
      if (!selectionChanged && ioPreviewNodeId !== nodeId) {
        ioPreviewNodeId = nodeId;
        renderTree();
      }
    });
  });

  nodeCard.addEventListener("dblclick", (event) => {
    // Double-clicking the title is how a node enters edit; other text fields
    // keep their own editing surface and must not be swallowed by this handler.
    if (event.target.closest("button, .connector, [data-node-text-field]:not(.nodeTitle)")) return;
    if (offlineMode) { openFocusLens(nodeId); return; }
    editNodeId = nodeId;
    selectedId = nodeId;
    ioPreviewNodeId = nodeId;
    renderTree();
  });

  nodeCard.querySelector("[data-action='add-node']").addEventListener("click", (event) => {
    event.stopPropagation();
    addNodeNear(nodeId);
  });

  nodeCard.querySelector("[data-action='copy-subtree-prompt']")?.addEventListener("click", async (event) => {
    event.stopPropagation();
    const target = nodes.find((item) => item.id === nodeId);
    const text = buildSubtreeWorkerPrompt(target);
    try {
      await navigator.clipboard.writeText(text);
      setSaveState("已复制 Subagent Prompt");
    } catch {
      window.prompt("复制 Subagent Prompt：", text);
    }
  });

  nodeCard.querySelector("[data-action='toggle-neighbor-guides']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (neighborGuideVisibleIds.has(nodeId)) neighborGuideVisibleIds.delete(nodeId);
    else neighborGuideVisibleIds.add(nodeId);
    nodeCard.querySelector("[data-action='toggle-neighbor-guides']")?.classList.toggle("active", neighborGuideVisibleIds.has(nodeId));
    renderNeighborGuides();
  });

  nodeCard.querySelector("[data-action='toggle-read']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const node = nodes.find((item) => item.id === nodeId);
    if (!node) return;
    const next = !isNodeReadDone(node);
    markNodeReadDone(node, next);
    markDirty(`${next ? "将标记已经读完" : "将取消已经读完"}${nodeTitle(nodeId)}`);
    renderTree();
  });

  nodeCard.querySelector("[data-action='run-direct']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    runDirectNode(nodeId).catch((error) => setSaveState(`模型没能启动：${error.message}`));
  });

  nodeCard.querySelector("[data-action='toggle-complete']").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleNodeComplete(nodeId);
  });

  nodeCard.querySelector("[data-action='set-current']").addEventListener("click", (event) => {
    event.stopPropagation();
    setCurrentNode(nodeId);
  });

  nodeCard.querySelector("[data-action='set-next']").addEventListener("click", (event) => {
    event.stopPropagation();
    setNextNode(nodeId);
  });

  nodeCard.querySelector("[data-action='add-to-chain']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    addNodeToChain(nodeId);
  });

  nodeCard.querySelector("[data-action='delete']").addEventListener("click", (event) => {
    event.stopPropagation();
    deleteNode(nodeId);
  });

  nodeCard.querySelector(".connector").addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    startConnectorDrag(event, nodeId, nodeCard.querySelector(".connector"));
  });

  nodeCard.querySelector(".resizeHandle").addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    startNodeResize(event, nodeId, nodeCard);
  });

  for (const control of nodeCard.querySelectorAll("[data-field]")) {
    control.addEventListener("pointerdown", (event) => event.stopPropagation());
    if (control.dataset.field !== "id") {
      control.addEventListener("input", () => updateNodeField(nodeId, control.dataset.field, control.value, false));
    }
    control.addEventListener("change", () => updateNodeField(nodeId, control.dataset.field, control.value, true));
    if (control.dataset.field === "id") {
      control.addEventListener("blur", () => updateNodeField(nodeId, control.dataset.field, control.value, true));
    }
  }

  const nextPlanInput = nodeCard.querySelector(".nextPlanInput");
  if (nextPlanInput) {
    nextPlanInput.addEventListener("input", () => {
      nextPlan = nextPlanInput.value.trim();
      saveUserGraphStateFocus();
      markDirty(`将修改${nodeTitle(nodeId)}的用户备忘`);
    });
  }

  const skillRecommendBtn = nodeCard.querySelector(".skillRecommendBtn");
  if (skillRecommendBtn) {
    skillRecommendBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openSkillPanelForNode(nodeId);
    });
  }

  nodeCard.querySelector("[data-action='open-skill-panel']")?.addEventListener("click", (event) => {
    event.stopPropagation();
    openSkillPanelForNode(nodeId);
  });

  const nextIdeaInput = nodeCard.querySelector(".nextIdeaInput");
  if (nextIdeaInput) {
    nextIdeaInput.addEventListener("input", () => {
      const node = nodes.find((item) => item.id === nodeId);
      if (!node) return;
      node.nextIdea = nextIdeaInput.value.trim();
      syncReadFingerprintIfMarked(node);
      markDirty(`将修改${nodeTitle(nodeId)}的下一步思路`);
    });
  }
}

async function openSkillPanelForNode(nodeId) {
  await recommendSkillsForNode(nodeId);
}

async function recommendSkillsForNode(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  skillPanelNodeId = nodeId;
  skillPanelLoading = true;
  skillPanelError = "";
  skillApplyNotice = "";
  skillRecommendations = [];
  renderTree();
  try {
    const response = await fetch("/api/skills/recommend", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nextPlan,
        nextIdea: node.nextIdea,
        node: {
          title: node.title,
          problem: node.problem,
          approach: node.approach,
          metrics: node.metrics,
          notes: node.notes
        },
        selectedSkills: node.selectedSkills || ""
      })
    });
    if (!response.ok) throw new Error("skill 推荐失败");
    const data = await response.json();
    skillRecommendations = Array.isArray(data.recommendations) ? data.recommendations : [];
  } catch (error) {
    skillPanelError = error.message;
  } finally {
    skillPanelLoading = false;
    renderTree();
  }
}

function startConnectorDrag(event, sourceId, connector) {
  connector.setPointerCapture(event.pointerId);
  draftLink = { sourceId, pointer: graphPoint(event.clientX, event.clientY) };
  drawDraftLink();

  function move(moveEvent) {
    draftLink.pointer = graphPoint(moveEvent.clientX, moveEvent.clientY);
    drawDraftLink();
  }

  function up(upEvent) {
    connector.removeEventListener("pointermove", move);
    connector.removeEventListener("pointerup", up);
    connector.removeEventListener("pointercancel", up);
    const target = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest("[data-connector]");
    const targetId = target?.dataset.connector;
    if (targetId && targetId !== sourceId) addEdge([sourceId, targetId], `将增加${nodeTitle(sourceId)}到${nodeTitle(targetId)}的关系`);
    draftLink = null;
    rerenderEdges();
    renderTree();
  }

  connector.addEventListener("pointermove", move);
  connector.addEventListener("pointerup", up);
  connector.addEventListener("pointercancel", up);
}

function drawDraftLink() {
  if (!draftLink) return;
  const start = getNodePort(draftLink.sourceId);
  const end = draftLink.pointer;
  const midX = (start.x + end.x) / 2;
  const path = `<path class="draftPath" d="M ${start.x} ${start.y} C ${midX} ${start.y}, ${midX} ${end.y}, ${end.x} ${end.y}" />`;
  rerenderEdges(path);
}

function startNodeDrag(event, nodeId, nodeCard, onClickWithoutDrag) {
  if (offlineMode) { onClickWithoutDrag?.();return; }
  if (isInteractive(event.target) || event.button !== 0) return;
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  event.preventDefault();
  nodeCard.setPointerCapture(event.pointerId);
  let moved = false;
  const start = {
    pointerX: event.clientX,
    pointerY: event.clientY,
    nodeX: node.x || 0,
    nodeY: node.y || 0
  };

  function move(moveEvent) {
    const dx = (moveEvent.clientX - start.pointerX) / graphView.scale;
    const dy = (moveEvent.clientY - start.pointerY) / graphView.scale;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
    node.x = start.nodeX + dx;
    node.y = start.nodeY + dy;
    nodeCard.style.left = `${node.x}px`;
    nodeCard.style.top = `${node.y}px`;
    rerenderEdges();
  }

  function up() {
    nodeCard.removeEventListener("pointermove", move);
    nodeCard.removeEventListener("pointerup", up);
    nodeCard.removeEventListener("pointercancel", up);
    if (moved) markDirty(`将修改节点${nodeTitle(nodeId)}的位置`);
    else onClickWithoutDrag?.();
  }

  nodeCard.addEventListener("pointermove", move);
  nodeCard.addEventListener("pointerup", up);
  nodeCard.addEventListener("pointercancel", up);
}

function startNodeResize(event, nodeId, nodeCard) {
  if (event.button !== 0) return;
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  ensureNodeSize(node);
  nodeCard.setPointerCapture(event.pointerId);
  const start = {
    pointerX: event.clientX,
    pointerY: event.clientY,
    width: nodeWidth(node),
    height: nodeHeight(node)
  };

  function move(moveEvent) {
    node.width = Math.max(card.minWidth, start.width + (moveEvent.clientX - start.pointerX) / graphView.scale);
    node.height = Math.max(card.minHeight, start.height + (moveEvent.clientY - start.pointerY) / graphView.scale);
    nodeCard.style.width = `${node.width}px`;
    nodeCard.style.height = `${node.height}px`;
    rerenderEdges();
  }

  function up() {
    nodeCard.removeEventListener("pointermove", move);
    nodeCard.removeEventListener("pointerup", up);
    nodeCard.removeEventListener("pointercancel", up);
    markDirty(`将修改节点${nodeTitle(nodeId)}的大小`);
  }

  nodeCard.addEventListener("pointermove", move);
  nodeCard.addEventListener("pointerup", up);
  nodeCard.addEventListener("pointercancel", up);
}

function addNodeNear(sourceId = selectedId) {
  const source = nodes.find((node) => node.id === sourceId);
  const id = nextNodeId();
  const node = {
    kind: "node",
    id,
    title: "新节点",
    x: source ? source.x + 480 : 80,
    y: source ? source.y + 80 : 80,
    completion: "未开始",
    problem: "",
    approach: "",
    input: "",
    output: "",
    metrics: "",
    notes: "",
    currentResult: "",
    rootCauseAnalysis: "",
    caseStudy: "",
    nextIdea: "",
    selectedSkills: ""
  };
  nodes.push(node);
  selectedId = id;
  ioPreviewNodeId = id;
  markDirty(`将增加节点${node.title}`);
  renderTree();
}

function deleteNode(id) {
  const node = nodes.find((item) => item.id === id);
  if (!node) return;
  if (!window.confirm(`删除节点「${node.title}」？相关边也会删除。`)) return;
  nodes = nodes.filter((item) => item.id !== id);
  edges = edges.filter((edge) => !edge.endpoints.includes(id));
  if (currentFocusId === id) currentFocusId = "";
  if (nextFocusId === id) nextFocusId = "";
  neighborGuideVisibleIds.delete(id);
  delete neighborHintOffsets[id];
  if (ioPreviewNodeId === id) ioPreviewNodeId = null;
  selectedId = nodes[0]?.id || null;
  if (selectedId) ioPreviewNodeId = selectedId;
  markDirty(`将删除节点${node.title}`);
  renderTree();
}

function layoutAsTree(options = {}) {
  const { silent = false, skipFitView = false } = options;
  if (!nodes.length) return;
  const rootId = nodes.some((node) => node.id === "ROOT")
    ? "ROOT"
    : selectedId || nodes[0].id;
  const adjacency = buildSpanningTreeAdjacency(rootId);
  const top = 70;
  const left = 70;
  const skippedHyperedges = edges.filter((edge) => isLayoutHyperedge(edge)).length;

  const placements = TaskTreeLayout.layoutContourTree({
    rootId,
    adjacency,
    aspectRatio: Math.max(.5, (els.graphViewport.clientWidth || 1000) / (els.graphViewport.clientHeight || 700)),
    widthOf: nodeWidthById,
    heightOf: layoutNodeHeightById,
    left,
    top,
    defaults: { width: card.width, height: card.height }
  });
  for (const [id, point] of placements) {
    const node = nodes.find((item) => item.id === id);
    if (!node) continue;
    node.x = point.x;
    node.y = point.y;
  }

  for (const edge of edges) {
    edge.offsetX = 0;
    edge.offsetY = 0;
    edge.labelX = null;
    edge.labelY = null;
  }

  if (!silent) markDirty("将修改图谱为自上而下树形排版");
  renderTree();
  if (!skipFitView) scheduleFitGraphToViewport();
  if (skippedHyperedges && !silent) {
    setSaveState(`树形排版忽略了 ${skippedHyperedges} 条超边（>2 个端点）；请拆成多条二元边`);
  }
}

function workspaceFocusStorageKey() {
  return `${USER_GRAPH_STATE_STORAGE_KEY}.${viewTreeId}${workspaceMode === 'subtree' ? `.subtree.${activeSubtreePath}` : ''}`;
}

function saveUserGraphStateFocus() {
  if (offlineMode) return;
  try {
    if (!viewTreeId) return;
    localStorage.setItem(workspaceFocusStorageKey(), JSON.stringify({
      current: currentFocusId || "",
      next: nextFocusId || "",
      chainForceNext: chainForceNext || ""
    }));
  } catch {
    // ignore quota errors
  }
}

function readUserGraphStateFocus() {
  if (offlineMode) return null;
  try {
    if (!viewTreeId) return null;
    const key = workspaceFocusStorageKey();
    let raw = localStorage.getItem(key);
    if (!raw && workspaceMode === 'main' && viewTreeId === activeMethodTreeId) {
      raw = localStorage.getItem(USER_GRAPH_STATE_STORAGE_KEY);
      if (raw) localStorage.setItem(key, raw);
    }
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function currentTreeEntry() {
  return treeRegistry.trees.find((tree) => tree.id === viewTreeId) || null;
}

function isViewingActiveMethodTree() {
  return Boolean(viewTreeId && viewTreeId === activeMethodTreeId && currentTreeEntry()?.role === "method");
}

function treeApiUrl(pathname, extra = {}) {
  const url = new URL(pathname, offlineMode ? 'https://offline.invalid' : window.location.origin);
  if (viewTreeId) url.searchParams.set("tree", viewTreeId);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return `${url.pathname}${url.search}`;
}

function renderTreeSwitcher() {
  const current = currentTreeEntry();
  if (els.treeSelect) {
    // Branch trees are retained for recovery and reached from their owning
    // parallel-run dialog. They are not independent project trees and would
    // otherwise drown the selector with stale "并行：…" entries.
    const pickerTrees=treeRegistry.trees.filter(tree=>!tree.runtimeKind);
    els.treeSelect.innerHTML = pickerTrees.map((tree) => {
      const roleLabel = tree.role === "method" ? "方法" : tree.role === "background" ? "背景" : tree.role === "experiments" ? "实验" : tree.role === "architecture" ? "架构" : "参考";
      const activeMark = tree.id === activeMethodTreeId ? " · 活动" : "";
      const purpose = tree.role === "background"
        ? "保存背景、痛点、约束和长期证据"
        : tree.role === "architecture"
          ? "保存稳定实现契约和系统分层"
          : tree.role === "method"
            ? "保存当前方法、执行目标和下一步"
            : tree.description || "独立任务材料";
      const nodeTitle = tree.title.match(/(?:^|\n)节点：[ \t]*([^\n]+)/)?.[1];
      const title = nodeTitle && tree.title.startsWith('并行：') ? `并行：${nodeTitle}` : tree.title.split(/\r?\n/)[0];
      const label = title.length > 48 ? `${title.slice(0,48)}…` : title;
      return `<option value="${attr(tree.id)}" title="${attr(tree.title + ' · ' + purpose)}"${tree.exists === false ? ' disabled' : ''}>${escapeHtml(label)}（${roleLabel}${activeMark}${tree.exists === false ? ' · 文件缺失' : ''}）</option>`;
    }).join("");
    els.treeSelect.value = viewTreeId;
    els.treeSelect.title = current
      ? `${current.title}：${current.description || (current.role === "background" ? "保存背景、痛点、约束和长期证据" : current.role === "architecture" ? "保存稳定实现契约和系统分层" : "保存当前方法、执行目标和下一步")}`
      : "切换当前项目的任务树";
  }
  if (els.activeMethodBadge) {
    const active = isViewingActiveMethodTree();
    els.activeMethodBadge.textContent = active
      ? "方法树 · 当前执行"
      : current?.role === "background"
        ? "背景支撑 · 解释为什么做"
        : current?.role === "architecture"
          ? "架构支撑 · 解释系统怎么稳定运行"
          : `${current?.role || "独立树"} · 不进入执行流`;
    els.activeMethodBadge.title = active
      ? "当前方法树决定执行目标和执行流程"
      : current?.role === "background"
        ? "保存项目背景、用户痛点、设计约束和长期证据；不直接安排执行"
        : current?.role === "architecture"
          ? "保存稳定的 schema、界面、kit、flow 等实现契约；不直接安排执行"
          : "这棵树是独立参考材料，不直接进入执行流程";
    els.activeMethodBadge.classList.toggle("is-background", !active);
  }
  if (els.setActiveMethodBtn) {
    els.setActiveMethodBtn.hidden = current?.role !== "method" || current.id === activeMethodTreeId;
  }
  const flowButton = document.querySelector(".graphViewBtn[data-graph-view='flow']");
  if (flowButton) {
    flowButton.disabled = !isViewingActiveMethodTree();
    flowButton.title = isViewingActiveMethodTree() ? "查看活动方法树的执行流程" : "执行流程只绑定活动方法树";
  }
  const exportFlowButton = document.querySelector("#exportFlowSvgBtn");
  if (exportFlowButton) exportFlowButton.disabled = !isViewingActiveMethodTree();
  if (!isViewingActiveMethodTree() && document.querySelector(".graphViewBtn.is-active")?.dataset.graphView === "flow") {
    setGraphView("tree");
  }
  els.chainAutoAdvanceBtn?.classList.toggle("hidden", !isViewingActiveMethodTree());
  document.querySelector(".chainDock")?.classList.toggle("hidden", !isViewingActiveMethodTree());
  if (els.subtitle && current) els.subtitle.textContent = `${current.title} · ${current.path}`;
  if (workspaceMode === 'subtree') renderWorkspaceBanner();
}

let treeRegistryRequestSequence = 0;
async function loadTreeRegistryState({preserveView = false, includeRuntime = false} = {}) {
  const sequence = ++treeRegistryRequestSequence;
  const response = await fetch(`/api/trees?t=${Date.now()}${includeRuntime ? '&includeRuntime=1' : ''}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "读取任务树注册表失败");
  if (sequence !== treeRegistryRequestSequence) return data;
  treeRegistry = data;
  activeMethodTreeId = data.activeMethod || data.trees?.find((tree) => tree.role === "method")?.id || "method";
  const requested = new URL(window.location.href).searchParams.get("tree");
  const availableTrees=[...(data.trees||[]),...(data.runtimeTrees||[])];
  if (!viewTreeId) viewTreeId = availableTrees.some((tree) => tree.id === requested) ? requested : activeMethodTreeId;
  if (!preserveView && !availableTrees.some((tree) => tree.id === viewTreeId)) viewTreeId = activeMethodTreeId;
  renderTreeSwitcher();
  return data;
}

let treeChoicesRefresh;
function refreshTreeChoices() {
  if (treeChoicesRefresh) return treeChoicesRefresh;
  treeChoicesRefresh = loadTreeRegistryState({preserveView:true}).finally(()=>{treeChoicesRefresh=null;});
  return treeChoicesRefresh;
}

async function switchViewedTree(treeId) {
  if (!treeId || treeId === viewTreeId || workspaceSwitchInFlight) return;
  if (dirty || saveInFlightPromise) await saveTree();
  while (workspaceMode === "subtree") await exitSubtreeWorkspace();
  viewTreeId = treeId;
  modelAgentsLoaded=false; knowledgeConfigLoaded=false;
  modelAgentsPromise=null; knowledgeConfigPromise=null;
  const url = new URL(window.location.href);
  url.searchParams.set("tree", treeId);
  url.searchParams.delete("subtree");
  url.searchParams.delete("node");
  window.history.replaceState({}, "", url);
  selectedId = null;
  ioPreviewNodeId = null;
  shouldAutoFitView = true;
  renderTreeSwitcher();
  await loadTree({ fitView: true, registryLoaded: true });
  await restoreDirectRunConversations();
  renderDirectRunDialog();
}

async function createIndependentTree() {
  const title = window.prompt("新任务树名称（例如：项目背景支撑）", "项目背景支撑");
  if (!title?.trim()) return;
  const suggestedId = title.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `tree-${Date.now().toString(36)}`;
  const id = window.prompt("树 ID（英文、数字、-、_）", suggestedId);
  if (!id?.trim()) return;
  const roleInput = window.prompt("类型：background / method / experiments / architecture / reference", "background");
  if (!roleInput?.trim()) return;
  const role = ["background", "method", "experiments", "architecture", "reference"].includes(roleInput.trim()) ? roleInput.trim() : "reference";
  const response = await fetch("/api/trees", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: id.trim(), title: title.trim(), role, path: `trees/${id.trim()}.md`, flowEnabled: role === "method", userRequested: true })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "创建任务树失败");
  await loadTreeRegistryState();
  await switchViewedTree(data.tree.id);
}

async function setViewedTreeAsActiveMethod() {
  const current = currentTreeEntry();
  if (!current || current.role !== "method") return;
  if (dirty) await saveTree();
  const response = await fetch("/api/trees/active", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ treeId: current.id })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "切换活动方法树失败");
  activeMethodTreeId = data.activeMethod;
  treeRegistry = { ...treeRegistry, ...data, trees: treeRegistry.trees };
  renderTreeSwitcher();
  if (flowViewApi) await flowViewApi.reload();
  await loadMaintenanceStatus();
}

async function loadMaintenanceStatus() {
  if (!els.maintenanceState) return;
  try {
    const response = await fetch(`/api/maintenance/status?t=${Date.now()}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "维护检查失败");
    maintenanceStatus = data;
    const drift = data.flow?.drift || {};
    const driftCount = (drift.missingInFlow?.length || 0) + (drift.staleInFlow?.length || 0) + (drift.statusMismatch?.length || 0);
    const issueCount = (data.issues?.length || 0) + driftCount;
    const warningCount = data.warnings?.length || 0;
    els.maintenanceState.textContent = issueCount ? `维护缺口 ${issueCount}` : warningCount ? `维护警告 ${warningCount}` : "维护闭环正常";
    els.maintenanceState.classList.toggle("has-issues", issueCount > 0);
    els.maintenanceState.classList.toggle("has-warnings", issueCount === 0 && warningCount > 0);
    els.maintenanceState.title = [...(data.issues || []), ...(data.warnings || [])].map((item) => `${item.code}: ${item.message}`).join("\n") || "活动方法树、步骤证据与执行流程已闭环";
  } catch (error) {
    els.maintenanceState.textContent = "维护状态不可用";
    els.maintenanceState.classList.add("has-issues");
    els.maintenanceState.title = error.message;
  }
}

function isChainRunActive(graphState = {}) {
  return String(graphState.chainRunStatus || "").trim() === "running";
}

function nodeLayoutEdgeGap(a, b) {
  return TaskTreeLayout.edgeGap(a ? nodeWidth(a) : card.width, b ? nodeWidth(b) : card.width);
}

function isLayoutHyperedge(edge) {
  return TaskTreeLayout.isHyperedge(edge, new Set(nodes.map((node) => node.id)));
}

function buildSpanningTreeAdjacency(rootId) {
  return TaskTreeLayout.buildSpanningTreeAdjacency({
    nodeIds: nodes.map((node) => node.id),
    nodes,
    edges,
    rootId
  });
}


function nodeWidthById(id) {
  const node = nodes.find((item) => item.id === id);
  return node ? nodeWidth(node) : card.width;
}

function nodeHeightById(id) {
  const node = nodes.find((item) => item.id === id);
  return node ? nodeHeight(node) : card.height;
}

function layoutNodeHeightById(id) {
  const node = nodes.find((item) => item.id === id);
  if (!node) return card.height;
  if (usesContentSizedCard(node)) return nodeHeight(node);
  return displayNodeHeight(node);
}

function getFocusHighlights() {
  const current = getPathToNode(currentFocusId);
  const next = getPathToNode(nextFocusId);
  return {
    currentNodes: new Set(current.nodes),
    currentEdges: new Set(current.edges),
    nextNodes: new Set(next.nodes),
    nextEdges: new Set(next.edges)
  };
}

function getPathToNode(targetId) {
  if (!targetId || !nodes.some((node) => node.id === targetId)) return { nodes: [], edges: [] };
  const rootId = nodes.some((node) => node.id === "ROOT") ? "ROOT" : nodes[0]?.id;
  if (!rootId) return { nodes: [targetId], edges: [] };
  if (rootId === targetId) return { nodes: [rootId], edges: [] };

  const adjacency = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    const endpoints = edge.endpoints.filter((id) => adjacency.has(id));
    if (endpoints.length < 2) continue;
    for (const source of endpoints) {
      for (const target of endpoints) {
        if (target !== source) adjacency.get(source).push({ id: target, edgeId: edge.id });
      }
    }
  }

  const queue = [{ id: rootId, nodePath: [rootId], edgePath: [] }];
  const visited = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    for (const next of adjacency.get(item.id) || []) {
      if (visited.has(next.id)) continue;
      const nodePath = [...item.nodePath, next.id];
      const edgePath = [...item.edgePath, next.edgeId];
      if (next.id === targetId) return { nodes: nodePath, edges: edgePath };
      queue.push({ id: next.id, nodePath, edgePath });
    }
  }

  return { nodes: [targetId], edges: [] };
}

function parseChainIds(text) {
  return String(text || "")
    .split(/[,，\s]+/)
    .map((item) => sanitizeId(item))
    .filter(Boolean);
}

function syncNextFromChain() {
  const ids = parseChainIds(chainText);
  if (!ids.length) return;
  if (!nextFocusId || !ids.includes(nextFocusId)) {
    nextFocusId = ids[0];
  }
}

function setChainIds(ids, reason) {
  chainText = ids.join(", ");
  if (ids.length && chainRunStatus !== "done") chainRunStatus = "running";
  if (!ids.length) chainRunStatus = "";
  syncNextFromChain();
  markDirty(reason);
}

function addNodeToChain(nodeId) {
  const ids = parseChainIds(chainText);
  if (ids.includes(nodeId)) {
    setSaveState(`${nodeTitle(nodeId)} 已在执行链中`);
    return;
  }
  ids.push(nodeId);
  setChainIds(ids, `将把${nodeTitle(nodeId)}加入执行链`);
  renderTree();
  saveTree().catch((error) => setSaveState(error.message));
  setSaveState(`已加入执行链：${nodeTitle(nodeId)}`);
}

function removeNodeFromChain(nodeId) {
  const ids = parseChainIds(chainText).filter((id) => id !== nodeId);
  setChainIds(ids, `将把${nodeTitle(nodeId)}移出执行链`);
  if (nextFocusId === nodeId) {
    nextFocusId = ids[0] || "";
  }
  renderTree();
  saveTree().catch((error) => setSaveState(error.message));
}

function clearChain() {
  if (!parseChainIds(chainText).length) return;
  chainText = "";
  chainRunStatus = "";
  markDirty("将清空执行链");
  renderTree();
  saveTree().catch((error) => setSaveState(error.message));
  setSaveState("执行链已清空");
}

function getTaskTreePort() {
  const port = window.location.port || "";
  return port || "5177";
}

function buildChainLoopPromptText({ subtreePath = "" } = {}) {
  const port = getTaskTreePort();
  const scope = subtreePath ? `&subtree=${encodeURIComponent(subtreePath)}` : "";
  const scopeNote = subtreePath
    ? `【子树 loop · ${subtreePath}】`
    : "【链式单步·按 NextIdea 执行】";
  const treeHint = subtreePath
    ? `读 stepMarkdown（本子树 GraphState + Next 节点 NextIdea）；可 Read ${subtreePath}；禁止改 task-tree.md 详文`
    : "需要时可读完整 task-tree.md 或其它文件作上下文";
  const advanceBody = subtreePath
    ? `{ "subtree": "${subtreePath}" }`
    : "{}";
  const softStop = `powershell -File llm-task-tree-kit/scripts/chain-loop-stop.ps1 -SoftOnly -Reason "链式执行结束"`;
  return `/loop 3m ${scopeNote}
0) GET http://127.0.0.1:${port}/api/graph-state/chain-step${scope ? `?subtree=${encodeURIComponent(subtreePath)}` : ""} — shouldStopLoop 则 ${softStop} 并结束（不关闭 IDE）
1) 读 stepMarkdown：GraphState.Next + Next 节点卡片「下一步思路」(NextIdea)；不要读 GraphState.NextPlan（「下一步」）
2) 严格按 NextIdea 执行；${treeHint}；不要一轮做完 Chain 里多个节点
3) 更新 Next 节点 CurrentResult；完成则 Completion:已完成；保存${subtreePath || "task-tree.md"}
4) 若已开 ChainAutoAdvance 且本步完成 → POST http://127.0.0.1:${port}/api/graph-state/chain-advance body ${advanceBody}
5) 若 done 或 again shouldStopLoop → ${softStop}`;
}

function openChainLoopHelpDialog() {
  if (!els.chainLoopHelpDialog) return;
  if (els.chainLoopHelpPort) els.chainLoopHelpPort.textContent = getTaskTreePort();
  if (els.chainLoopHelpPrompt) {
    els.chainLoopHelpPrompt.textContent = buildChainLoopPromptText({
      subtreePath: workspaceMode === "subtree" ? activeSubtreePath : ""
    });
  }
  if (typeof els.chainLoopHelpDialog.showModal === "function") {
    els.chainLoopHelpDialog.showModal();
  }
}

async function copyChainLoopPrompt() {
  const text = buildChainLoopPromptText({
    subtreePath: workspaceMode === "subtree" ? activeSubtreePath : ""
  });
  try {
    await navigator.clipboard.writeText(text);
    setSaveState("已复制 loop 命令");
  } catch {
    window.prompt("复制 loop 命令：", text);
  }
}

function wireChainLoopHelp() {
  els.chainLoopHelpBtn?.addEventListener("click", () => openChainLoopHelpDialog());
  els.chainLoopHelpClose?.addEventListener("click", () => els.chainLoopHelpDialog?.close());
  if (els.chainLoopHelpCopyBtn) {
    els.chainLoopHelpCopyBtn.addEventListener("click", () => copyChainLoopPrompt());
  }
  els.chainLoopCmdCopyBtn?.addEventListener("click", () => copyChainLoopPrompt());
  els.workspaceBannerExitBtn?.addEventListener("click", () => {
    exitSubtreeWorkspace().catch((error) => setSaveState(error.message));
  });
  els.workspaceBannerEnterBtn?.addEventListener('click', () => {
    enterSubtreeWorkspace(workspaceEntryNode()).catch(error => setSaveState(error.message));
  });
  els.chainLoopHelpDialog?.addEventListener("click", (event) => {
    if (event.target === els.chainLoopHelpDialog) els.chainLoopHelpDialog.close();
  });
}

function renderChainDock() {
  if (!els.chainSlot) return;
  applyChainDockCollapseState({ persist: false });
  const ids = parseChainIds(chainText);
  if (els.chainAutoAdvanceBtn) {
    els.chainAutoAdvanceBtn.classList.toggle("active", chainAutoAdvance);
    els.chainAutoAdvanceBtn.setAttribute("aria-pressed", chainAutoAdvance ? "true" : "false");
  }
  const statusHint = chainRunStatus === "done" ? " · 链已跑完" : chainRunStatus === "running" ? " · 运行中" : "";
  if (els.chainDockSummary) {
    els.chainDockSummary.textContent = `${ids.length} 个节点${statusHint}`;
  }
  if (!ids.length) {
    els.chainSlot.innerHTML = `<div class="chainSlotEmpty">从节点上的 ⊕ 添加任务${statusHint}</div>`;
    return;
  }
  els.chainSlot.innerHTML = ids.map((id, index) => {
    const node = nodes.find((item) => item.id === id);
    const title = node ? escapeHtml(node.title) : id;
    const isNext = id === nextFocusId;
    return `<div class="chainCard${isNext ? " isNext" : ""}" data-chain-id="${attr(id)}" role="button" tabindex="0" title="拖动排序；点击选中节点">
      <span class="chainCardIndex">${index + 1}</span>
      <span class="chainCardTitle">${title}</span>
      <span class="chainCardId">${escapeHtml(id)}</span>
      <button type="button" class="chainCardRemove" data-chain-remove="${attr(id)}" title="移出">×</button>
    </div>`;
  }).join("");

  for (const card of els.chainSlot.querySelectorAll(".chainCard")) {
    card.addEventListener("pointerdown", startChainCardDrag);
    card.addEventListener("click", (event) => {
      if (event.target.closest("[data-chain-remove]") || card.dataset.suppressClick) {
        delete card.dataset.suppressClick;
        return;
      }
      const nodeId = card.dataset.chainId;
      if (!nodeId) return;
      selectedId = nodeId;
      nextFocusId = nodeId;
      saveUserGraphStateFocus();
      markDirty(`将把下一步设为${nodeTitle(nodeId)}`);
      renderTree();
      saveTree().catch((error) => setSaveState(error.message));
    });
  }
  for (const button of els.chainSlot.querySelectorAll("[data-chain-remove]")) {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      removeNodeFromChain(button.dataset.chainRemove);
    });
  }
}

function startChainCardDrag(event) {
  const card = event.currentTarget;
  const nodeId = card.dataset.chainId;
  if (!nodeId || event.button !== 0) return;
  if (event.target.closest("[data-chain-remove]")) return;
  event.preventDefault();
  event.stopPropagation();
  chainDrag = { nodeId, pointerId: event.pointerId, moved: false };
  card.classList.add("dragging");
  card.setPointerCapture(event.pointerId);
  card.addEventListener("pointermove", moveChainCardDrag);
  card.addEventListener("pointerup", endChainCardDrag);
  card.addEventListener("pointercancel", endChainCardDrag);
}

function moveChainCardDrag(event) {
  if (!chainDrag || chainDrag.pointerId !== event.pointerId || !els.chainSlot) return;
  const slot = els.chainSlot;
  const dragging = slot.querySelector(".chainCard.dragging");
  if (!dragging) return;
  const x = event.clientX;
  const cards = [...slot.querySelectorAll(".chainCard:not(.dragging)")];
  let insertBefore = null;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (x < rect.left + rect.width / 2) {
      insertBefore = card;
      break;
    }
  }
  if (insertBefore) slot.insertBefore(dragging, insertBefore);
  else slot.appendChild(dragging);
  chainDrag.moved = true;
}

function endChainCardDrag(event) {
  if (!chainDrag || chainDrag.pointerId !== event.pointerId) return;
  const card = event.currentTarget;
  const moved = chainDrag.moved;
  card.classList.remove("dragging");
  card.releasePointerCapture(event.pointerId);
  card.removeEventListener("pointermove", moveChainCardDrag);
  card.removeEventListener("pointerup", endChainCardDrag);
  card.removeEventListener("pointercancel", endChainCardDrag);
  const ids = [...els.chainSlot.querySelectorAll(".chainCard")].map((item) => item.dataset.chainId).filter(Boolean);
  const previous = parseChainIds(chainText).join(",");
  const next = ids.join(",");
  chainDrag = null;
  if (moved) card.dataset.suppressClick = "1";
  if (previous === next) return;
  setChainIds(ids, "将调整执行链顺序");
  renderTree();
  saveTree().catch((error) => setSaveState(error.message));
}

function toggleChainAutoAdvance() {
  chainAutoAdvance = !chainAutoAdvance;
  markDirty(chainAutoAdvance ? "将开启 ChainAutoAdvance" : "将关闭 ChainAutoAdvance");
  renderChainDock();
  saveTree().catch((error) => setSaveState(error.message));
  setSaveState(chainAutoAdvance ? "已开启自动推进" : "已关闭自动推进");
}

function addEdge(endpoints, reason = "将增加图谱关系") {
  edges.push({
    kind: "edge",
    id: nextEdgeId(edges),
    endpoints: unique(endpoints),
    labelX: null,
    labelY: null,
    offsetX: 0,
    offsetY: 0,
    label: "",
    notes: ""
  });
  markDirty(reason);
}

function updateNodeField(nodeId, field, value, shouldRender) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  const previousId = node.id;
  const normalized = field === "id" ? sanitizeId(value) : value.trim();
  node[field] = field === "title" && !normalized ? "未命名节点" : normalized;

  if (field === "id" && node.id !== previousId) {
    for (const edge of edges) {
      edge.endpoints = edge.endpoints.map((endpoint) => endpoint === previousId ? node.id : endpoint);
    }
    selectedId = node.id;
  }

  if (NODE_READ_CONTENT_FIELDS.includes(field) || field === "title") {
    syncReadFingerprintIfMarked(node);
  }

  markDirty(`将修改节点${nodeTitle(nodeId)}`);
  if (shouldRender || field === "id") renderTree();
}

function updateEdgeField(edgeId, field, value, shouldRender) {
  const edge = edges.find((item) => item.id === edgeId);
  if (!edge) return;
  if (field === "endpoints") edge.endpoints = parseEndpointList(value).filter((id) => nodes.some((node) => node.id === id));
  else edge[field] = value.trim();
  markDirty(`将修改关系${edge.label || edgeId}`);
  if (shouldRender || field === "endpoints") rerenderEdges();
}

function loadFromMarkdown(markdown, options = {}) {
  const preservedLensId = options.preserveLens && focusLensOpen ? focusLensId : "";
  const preservedSelectionId = options.background ? selectedId : preservedLensId;
  closeFocusLens({ locate: false });
  const parsed = parseMarkdown(markdown);
  if (offlineMode) {
    const ownFile=activeSubtreePath||window.__taskTreeOffline.pages[0].file;
    for(const node of parsed.nodes)if(ownFile&&node.subtreeFile===ownFile){node.subtreeFile='';node.folded=false;}
  }
  const incoming = parsed.graphState;
  const userFocus = readUserGraphStateFocus();
  const chainRunning = isChainRunActive(incoming);
  const chainFinished = incoming.chainRunStatus === "done";
  let focusRestored = false;

  if (!options.skipUserGraphStateLock && !chainRunning && !chainFinished && userFocus) {
    const ids = new Set(parsed.nodes.map((node) => node.id));
    const next = userFocus.next && ids.has(userFocus.next) ? userFocus.next : incoming.next;
    const current = userFocus.current && ids.has(userFocus.current) ? userFocus.current : incoming.current;
    const force = userFocus.chainForceNext || "";
    focusRestored = next !== incoming.next
      || current !== incoming.current
      || force !== (incoming.chainForceNext || "");
    incoming.next = next;
    incoming.current = current;
    incoming.chainForceNext = force;
  }

  lastLoadedMarkdown = markdown;
  if (options.markSaved || !focusRestored) lastSavedMarkdown = markdown;
  for (const node of parsed.nodes) reconcileNodeReadStatus(node);
  nodes = parsed.nodes;
  edges = parsed.edges;
  currentFocusId = nodes.some((node) => node.id === incoming.current) ? incoming.current : "";
  nextFocusId = nodes.some((node) => node.id === incoming.next) ? incoming.next : "";
  nextPlan = incoming.nextPlan || "";
  chainText = incoming.chain || "";
  chainAutoAdvance = incoming.chainAutoAdvance === true;
  chainForceNext = incoming.chainForceNext || "";
  chainRunStatus = incoming.chainRunStatus || "";
  selectedId = nodes.some((node) => node.id === preservedSelectionId) ? preservedSelectionId : nodes[0]?.id || null;
  renderTree({ repairWideRow: true });
  void refreshSubtreePresentations();
  if (preservedLensId && nodes.some((node) => node.id === preservedLensId)) openFocusLens(preservedLensId, { preserveActions: true });
  if (options.fitView || shouldAutoFitView) {
    scheduleFitGraphToViewport(48, { focusIfUnreadable: !offlineMode });
    shouldAutoFitView = false;
  }
  saveUserGraphStateFocus();
  dirty = focusRestored;
  if (!options.background) setSaveState(focusRestored ? "已恢复你指定的下一步焦点" : "已加载");
  if (focusRestored && !options.skipRestoreSave) {
    saveTree().catch((error) => setSaveState(`恢复焦点保存失败: ${error.message}`));
  }
}

async function loadTree(options = {}) {
  if (offlineMode) {
    const markdown=workspaceMode==='subtree'?window.__taskTreeOffline.subtrees[activeSubtreePath]:window.__taskTreeOffline.pages[0].markdown;
    loadFromMarkdown(markdown,{fitView:true,skipUserGraphStateLock:true,skipRestoreSave:true,markSaved:true});return markdown;
  }
  if (workspaceMode === 'subtree' && activeSubtreePath) {
    if (dirty) await saveTree();
    const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(activeSubtreePath)}`, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '加载子树失败');
    loadFromMarkdown(data.markdown, { fitView: options.fitView, markSaved: true, skipUserGraphStateLock: true, preserveLens: true });
    renderWorkspaceBanner();
    await loadVersions();
    setSaveState('已加载');
    return data.markdown;
  }
  if (!options.registryLoaded) await loadTreeRegistryState();
  const treeId = viewTreeId;
  const sequence = ++treeLoadSequence;
  treeLoadController?.abort();
  const controller = new AbortController();
  treeLoadController = controller;
  const cached = treeMarkdownCache.get(treeId);

  const workspacePath = activeSubtreePath;
  const ownsWorkspace = () => sequence === treeLoadSequence && treeId === viewTreeId
    && workspaceMode === "main" && activeSubtreePath === workspacePath && !workspaceSwitchInFlight;
  const applyMarkdown = (markdown, fitView = false) => {
    if (!ownsWorkspace()) return false;
    loadFromMarkdown(markdown, {
      fitView,
      skipUserGraphStateLock: !isViewingActiveMethodTree(),
      markSaved: true
    });
    renderTreeSwitcher();
    return true;
  };

  if (cached?.markdown) {
    applyMarkdown(cached.markdown, Boolean(options.fitView));
    setSaveState("已切换 · 正在同步最新内容");
  }

  const fetchLatest = async () => {
    const response = await fetch(treeApiUrl("/api/tree"), { cache: "no-store", signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "加载任务树失败");
    treeMarkdownCache.set(treeId, { markdown: data.markdown, loadedAt: Date.now() });
    if (!cached || cached.markdown !== data.markdown) {
      applyMarkdown(data.markdown, !cached && Boolean(options.fitView));
    }
    if (ownsWorkspace()) setSaveState("已加载");
    return data.markdown;
  };

  const latestPromise = cached
    ? fetchLatest().catch((error) => {
      if (error.name !== "AbortError" && ownsWorkspace()) setSaveState(`同步树失败: ${error.message}`);
      return null;
    })
    : fetchLatest();
  const navigation = new URL(window.location.href).searchParams;
  const initialSubtree = navigation.get("subtree");
  const requestedNode = navigation.get("node");
  // Resolve URL navigation against fresh main state, retaining that state for return.
  if (!cached || initialSubtree || requestedNode) await latestPromise;
  if (!ownsWorkspace()) return null;

  const secondary = [
    loadVersions({ treeId, sequence }),
    loadModelAgents(),
    loadKnowledgeConfig(),
    loadServerFeatures(),
    isViewingActiveMethodTree() ? loadMaintenanceStatus() : Promise.resolve(),
    flowViewApi && isViewingActiveMethodTree() ? flowViewApi.reload() : Promise.resolve()
  ];
  Promise.allSettled(secondary).then(() => {
    if (ownsWorkspace()) renderTreeSwitcher();
  });

  const subtreeParam = new URL(window.location.href).searchParams.get("subtree");
  if (subtreeParam && workspaceMode === "main") {
    const normalized = subtreeParam.replace(/\\/g, "/");
    const target = nodes.find((item) => isNodeFolded(item) && String(item.subtreeFile || "").replace(/\\/g, "/") === normalized);
    if (target) {
      await enterSubtreeWorkspace(target);
    } else {
      // A nested link must recover intermediate parents as well as its leaf.
      const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(normalized)}`, { cache: 'no-store' });
      const data = await response.json();
      if (!ownsWorkspace()) return null;
      if (!response.ok) throw new Error(data.error || `读取子树失败：${normalized}`);
      const parsed = parseMarkdown(data.markdown);
      const declaredRoot = data.markdown.match(/^>\s*Fold root:\s*(\S+)/m)?.[1];
      const root = parsed.nodes.find(item => item.id === declaredRoot) || parsed.nodes[0];
      if (!root) throw new Error(`子树没有可显示的节点：${normalized}`);
      const route = await findSubtreeWorkspaceRoute(lastLoadedMarkdown, normalized, data.markdown);
      if (!ownsWorkspace()) return null;
      if (route) {
        for (const entry of route) await enterSubtreeWorkspace(entry.node, {prefetchedMarkdown:entry.markdown});
      } else {
        // An unlinked standalone subtree has no intermediate owner to restore.
        await enterSubtreeWorkspace({ ...root, folded: true, subtreeFile: normalized }, { prefetchedMarkdown: data.markdown });
      }
    }
  }
  if (requestedNode) {
    // Locate after subtree routing and its scheduled fit, without changing GraphState.
    const navigationSequence = treeLoadSequence;
    await waitNextFrame();
    if (navigationSequence !== treeLoadSequence || treeId !== viewTreeId) return null;
    focusNodeInView(requestedNode);
  }
  maybeOpenDailyProjectOverview();
  return cached ? null : latestPromise;
}

async function loadModelAgents({ force = false } = {}) {
  if (!force && modelAgentsLoaded) return modelAgents;
  if (!force && modelAgentsPromise) return modelAgentsPromise;
  const requestedTree=viewTreeId;
  modelAgentsPromise = (async () => {
    try {
      const response = await fetch(treeApiUrl("/api/model-agents", {t:Date.now()}));
      if (!response.ok) throw new Error("读取模型配置失败");
      const data = await response.json();
      if(requestedTree!==viewTreeId)return modelAgents;
      modelAgents = Array.isArray(data.models) ? data.models : [];
      modelAgentsLoaded = true;
    } catch (error) {
      modelPanelError = error.message;
    } finally {
      modelAgentsPromise = null;
    }
    return modelAgents;
  })();
  return modelAgentsPromise;
}

async function loadKnowledgeConfig({ force = false } = {}) {
  if (!els.knowledgeState) return null;
  if (!force && knowledgeConfigLoaded) return knowledgeConfig;
  if (!force && knowledgeConfigPromise) return knowledgeConfigPromise;
  const requestedTree=viewTreeId;
  knowledgeConfigPromise = (async () => {
    try {
      const response = await fetch(treeApiUrl("/api/knowledge/config", {t:Date.now()}));
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "读取知识库配置失败");
      if(requestedTree!==viewTreeId)return knowledgeConfig;
      knowledgeConfig = data.config;
      knowledgeIndex = data.index;
      knowledgeReindexJob = data.reindex || knowledgeReindexJob;
      webSearchConfig = data.webSearch || null;
      openWebSearchStatus = data.openWebSearch || null;
      knowledgeError = "";
      syncRetrievalControlsFromConfig();
      syncLibraryControlsFromConfig();
      renderKnowledgePanel();
      knowledgeConfigLoaded = true;
    } catch (error) {
      knowledgeError = formatApiFetchError(error, null, "读取知识库配置");
      renderKnowledgePanel();
    } finally {
      knowledgeConfigPromise = null;
    }
    return knowledgeConfig;
  })();
  return knowledgeConfigPromise;
}

async function loadServerFeatures({ force = false } = {}) {
  if (!force && serverFeaturesPromise) return serverFeaturesPromise;
  serverFeaturesPromise = probeServerFeatures().then((serverInfo) => {
    if (!serverInfo?.features?.openInEditor) {
      setSaveState("后台版本过旧或未响应，请重新打开「打开任务图.cmd」后再试检索/打开代码");
    }
    return serverInfo;
  }).finally(() => {
    serverFeaturesPromise = null;
  });
  return serverFeaturesPromise;
}

function syncRetrievalControlsFromConfig() {
  const retrieval = knowledgeConfig?.retrieval || {};
  const maxChunks = Math.max(1, Math.min(5, Number(retrieval.maxChunksPerDoc) || 1));
  const poolMultiplier = Math.max(2, Math.min(30, Number(retrieval.candidatePoolMultiplier) || 10));
  const diversify = retrieval.diversify !== false;
  if (els.kbRetrievalDiversify) els.kbRetrievalDiversify.checked = diversify;
  if (els.kbRetrievalMaxChunks) {
    els.kbRetrievalMaxChunks.value = String(maxChunks);
    if (els.kbRetrievalMaxChunksVal) els.kbRetrievalMaxChunksVal.textContent = String(maxChunks);
  }
  if (els.kbRetrievalPool) {
    els.kbRetrievalPool.value = String(poolMultiplier);
    if (els.kbRetrievalPoolVal) els.kbRetrievalPoolVal.textContent = String(poolMultiplier);
  }
}

function updateRetrievalSliderLabels() {
  if (els.kbRetrievalMaxChunks && els.kbRetrievalMaxChunksVal) {
    els.kbRetrievalMaxChunksVal.textContent = els.kbRetrievalMaxChunks.value;
  }
  if (els.kbRetrievalPool && els.kbRetrievalPoolVal) {
    els.kbRetrievalPoolVal.textContent = els.kbRetrievalPool.value;
  }
}

function currentRetrievalSettingsFromPanel() {
  return {
    diversify: els.kbRetrievalDiversify?.checked !== false,
    maxChunksPerDoc: Math.max(1, Math.min(5, Number(els.kbRetrievalMaxChunks?.value) || 1)),
    candidatePoolMultiplier: Math.max(2, Math.min(30, Number(els.kbRetrievalPool?.value) || 10))
  };
}

async function saveKnowledgeLibraryPreferences() {
  const activeLibraryId = els.kbLibrarySelect?.value || knowledgeConfig?.activeLibraryId || "";
  const searchAllLibraries = els.kbSearchAllLibraries?.checked === true;
  try {
    const response = await fetch(treeApiUrl("/api/knowledge/config"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ activeLibraryId, searchAllLibraries })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "保存知识库选择失败");
    knowledgeConfig = data.config || knowledgeConfig;
    knowledgeError = "";
    syncLibraryControlsFromConfig();
    renderKnowledgePanel();
  } catch (error) {
    knowledgeError = formatApiFetchError(error, null, "保存知识库选择");
    renderKnowledgePanel();
  }
}

function syncLibraryControlsFromConfig() {
  const libraries = knowledgeConfig?.libraries || knowledgeIndex?.libraries || [];
  const activeId = knowledgeConfig?.activeLibraryId || libraries[0]?.id || "";
  const searchAll = knowledgeConfig?.searchAllLibraries === true;
  if (els.kbLibrarySelect) {
    els.kbLibrarySelect.innerHTML = libraries.length
      ? libraries.map((item) => `<option value="${attr(item.id)}">${escapeHtml(item.label || item.id)}</option>`).join("")
      : `<option value="">（无子文件夹）</option>`;
    if (activeId) els.kbLibrarySelect.value = activeId;
    els.kbLibrarySelect.disabled = searchAll || !libraries.length;
  }
  if (els.kbSearchAllLibraries) els.kbSearchAllLibraries.checked = searchAll;
  if (els.kbLibraryStats) {
    els.kbLibraryStats.textContent = libraries.length
      ? libraries.map((item) => `${item.label || item.id}: ${item.totalChunks || 0} 段${item.indexExists ? "" : " · 未索引"}`).join("\n")
      : `在 ${knowledgeConfig?.libraryRoot || "knowledge"}/ 下创建子文件夹后刷新页面`;
  }
}

function knowledgeRetrievalScope() {
  const searchAllLibraries = els.kbSearchAllLibraries?.checked === true;
  const activeId = els.kbLibrarySelect?.value || knowledgeConfig?.activeLibraryId || "";
  return {
    searchAllLibraries,
    libraryIds: searchAllLibraries || !activeId ? undefined : [activeId]
  };
}

async function saveKnowledgeRetrievalConfig() {
  if (!els.kbRetrievalSaveBtn) return;
  const retrieval = currentRetrievalSettingsFromPanel();
  knowledgeRetrievalStatus = "保存中…";
  els.kbRetrievalSaveBtn.disabled = true;
  renderKnowledgePanel();
  try {
    const response = await fetch(treeApiUrl("/api/knowledge/config"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retrieval })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "保存检索设置失败");
    knowledgeConfig = data.config || knowledgeConfig;
    knowledgeRetrievalStatus = `已保存 · 每篇 ${retrieval.maxChunksPerDoc} 段 · 候选池 ×${retrieval.candidatePoolMultiplier}${retrieval.diversify ? "" : " · 多样性已关"}`;
    knowledgeError = "";
    syncRetrievalControlsFromConfig();
  } catch (error) {
    knowledgeRetrievalStatus = "";
    knowledgeError = formatApiFetchError(error, null, "保存检索设置");
  } finally {
    if (els.kbRetrievalSaveBtn) els.kbRetrievalSaveBtn.disabled = false;
    renderKnowledgePanel();
  }
}

function stripMarkdownPlain(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[#>*_\[\]()!|-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildTurnSummary(turn) {
  const source = turn.kind === "ask" && turn.answer
    ? stripMarkdownPlain(turn.answer)
    : stripMarkdownPlain(turn.query);
  if (!source) return turn.kind === "ask" ? "模型问答" : "知识检索";
  if (source.length <= 30) return source;
  return `${source.slice(0, 30)}…`;
}

function isClientLowValueWebResult(item) {
  if (item?.source !== "web") return false;
  const blob = `${item.title || ""}\n${item.content || ""}\n${item.url || item.path || ""}`;
  return /北京时间|标准北京时间|time\.is|beijing-time|汉语词语|在线标准时间|几点几分/i.test(blob);
}

function normalizeKnowledgeTurn(turn) {
  const normalized = {
    id: String(turn.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
    createdAt: String(turn.createdAt || new Date().toISOString()),
    kind: turn.kind === "ask" ? "ask" : "search",
    query: String(turn.query || ""),
    executedQuery: String(turn.executedQuery || ""),
    rewriteSource: String(turn.rewriteSource || ""),
    answer: String(turn.answer || ""),
    summary: String(turn.summary || ""),
    collapsed: turn.collapsed === true,
    referencesOpen: turn.referencesOpen === true,
    includeWeb: turn.includeWeb === true,
    results: Array.isArray(turn.results) ? turn.results.filter((item) => !isClientLowValueWebResult(item)) : []
  };
  if (!normalized.summary) normalized.summary = buildTurnSummary(normalized);
  return normalized;
}

function serializeKnowledgeHistoryForStorage() {
  return knowledgeHistory.map((turn) => ({
    id: turn.id,
    createdAt: turn.createdAt,
    kind: turn.kind,
    query: turn.query,
    answer: turn.answer || "",
    summary: turn.summary || buildTurnSummary(turn),
    collapsed: turn.collapsed === true,
    referencesOpen: turn.referencesOpen === true,
    includeWeb: turn.includeWeb === true
  }));
}

function persistKnowledgeHistoryToLocalStorage() {
  try {
    localStorage.setItem(KB_HISTORY_STORAGE_KEY, JSON.stringify(serializeKnowledgeHistoryForStorage()));
  } catch (error) {
    console.warn("知识库对话浏览器缓存保存失败；保留完整内存历史并继续保存到服务器。", error);
  }
}

async function flushKnowledgeHistoryToServer() {
  if (knowledgeHistorySaveInFlight) {
    knowledgeHistorySaveAgain = true;
    return;
  }
  knowledgeHistorySaveInFlight = true;
  try {
    const response = await fetch(treeApiUrl("/api/knowledge/history"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ history: serializeKnowledgeHistoryForStorage() })
    });
    if (!response.ok) throw new Error("save failed");
  } catch {
    // localStorage still holds a copy
  } finally {
    knowledgeHistorySaveInFlight = false;
    if (knowledgeHistorySaveAgain) {
      knowledgeHistorySaveAgain = false;
      flushKnowledgeHistoryToServer();
    }
  }
}

function persistKnowledgeHistory() {
  persistKnowledgeHistoryToLocalStorage();
  clearTimeout(knowledgeHistorySaveTimer);
  knowledgeHistorySaveTimer = setTimeout(() => {
    knowledgeHistorySaveTimer = null;
    flushKnowledgeHistoryToServer();
  }, 350);
}

async function loadKnowledgeHistory() {
  let loadedFromServer = false;
  try {
    const response = await fetch(`/api/knowledge/history?t=${Date.now()}`);
    const data = await response.json();
    if (response.ok && Array.isArray(data.history) && data.history.length) {
      knowledgeHistory = data.history.map((turn) => normalizeKnowledgeTurn(turn));
      loadedFromServer = true;
    }
  } catch {
    // fall through to localStorage migration
  }
  if (!loadedFromServer) {
    try {
      const raw = localStorage.getItem(KB_HISTORY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length) {
          knowledgeHistory = parsed.map((turn) => normalizeKnowledgeTurn(turn));
          await flushKnowledgeHistoryToServer();
        }
      }
    } catch {
      knowledgeHistory = [];
    }
  }
  if (!Array.isArray(knowledgeHistory)) knowledgeHistory = [];
}

function appendKnowledgeTurn(turn) {
  const results = (Array.isArray(turn.results) ? turn.results : []).filter((item) => !isClientLowValueWebResult(item));
  knowledgeHistory.push(normalizeKnowledgeTurn({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    kind: turn.kind === "ask" ? "ask" : "search",
    query: String(turn.query || ""),
    executedQuery: String(turn.executedQuery || ""),
    rewriteSource: String(turn.rewriteSource || ""),
    answer: String(turn.answer || ""),
    collapsed: false,
    referencesOpen: false,
    includeWeb: turn.includeWeb === true,
    results
  }));
  knowledgeHistoryShouldStickToBottom = true;
  persistKnowledgeHistory();
}

function deleteKnowledgeTurn(turnId) {
  knowledgeHistory = knowledgeHistory.filter((turn) => turn.id !== turnId);
  persistKnowledgeHistory();
  renderKnowledgePanel();
}

function toggleKnowledgeTurnCollapsed(turnId) {
  const turn = knowledgeHistory.find((item) => item.id === turnId);
  if (!turn) return;
  turn.collapsed = !turn.collapsed;
  knowledgeHistoryShouldStickToBottom = false;
  persistKnowledgeHistory();
  renderKnowledgePanel();
}

function captureKnowledgeHistoryScroll() {
  if (!els.kbHistory) return;
  knowledgeHistoryScrollTop = els.kbHistory.scrollTop;
  const distanceToBottom = els.kbHistory.scrollHeight - els.kbHistory.clientHeight - els.kbHistory.scrollTop;
  knowledgeHistoryShouldStickToBottom = distanceToBottom < 48;
}

function restoreKnowledgeHistoryScroll() {
  if (!els.kbHistory) return;
  requestAnimationFrame(() => {
    if (!els.kbHistory) return;
    els.kbHistory.scrollTop = knowledgeHistoryShouldStickToBottom
      ? els.kbHistory.scrollHeight
      : knowledgeHistoryScrollTop;
  });
}

function countDistinctKnowledgeDocs(items) {
  const paths = new Set();
  for (const item of items || []) {
    if (item.source === "web") continue;
    const key = `${item.libraryId || ""}/${String(item.path || item.title || "").trim()}`;
    if (key !== "/") paths.add(key);
  }
  return paths.size;
}

function renderReferencesSummary(results) {
  const items = results || [];
  const localCount = items.filter((item) => item.source !== "web").length;
  const webCount = items.filter((item) => item.source === "web").length;
  const docCount = countDistinctKnowledgeDocs(items);
  if (!items.length) return "参考文献 · 0 条";
  if (!webCount) {
    return docCount && docCount < localCount
      ? `参考文献 · ${localCount} 段 · 覆盖 ${docCount} 篇`
      : `参考文献 · ${localCount} 段${docCount ? ` · ${docCount} 篇` : ""}`;
  }
  if (!localCount) return `参考文献 · 联网 ${webCount} 条`;
  const docPart = docCount ? ` · 本地覆盖 ${docCount} 篇` : "";
  return `参考文献 · ${items.length} 条（本地 ${localCount} · 联网 ${webCount}${docPart}）`;
}

function renderKnowledgeHistoryTurn(turn, turnIndex) {
  const summary = turn.summary || buildTurnSummary(turn);
  const collapsed = turn.collapsed === true;
  const toggleLabel = collapsed ? "展开" : "折叠";
  const results = (turn.results || []).filter((item) => !isClientLowValueWebResult(item));
  const referencesBlock = results.length
    ? `
      <details class="knowledgeReferences"${turn.referencesOpen ? " open" : ""}>
        <summary>${escapeHtml(renderReferencesSummary(results))}</summary>
        <div class="knowledgeHistoryResults">${renderKnowledgeResultItems(results)}</div>
      </details>
    `
    : "";
  return `
    <article class="knowledgeHistoryTurn${collapsed ? " is-collapsed" : ""}" data-turn-id="${attr(turn.id)}">
      <header>
        <div class="knowledgeHistoryTurnTitle">
          <strong>第 ${turnIndex + 1} 轮 · ${turn.kind === "ask" ? "问答" : "检索"}</strong>
          <div class="knowledgeTurnSummary">${escapeHtml(summary)}</div>
          <div class="knowledgeHistoryTurnMeta">${escapeHtml(new Date(turn.createdAt || Date.now()).toLocaleString())}${turn.includeWeb ? " · 联网" : ""}</div>
        </div>
        <div class="knowledgeHistoryTurnActions">
          <button type="button" data-kb-toggle-turn title="${collapsed ? "展开本轮内容" : "折叠后只显示摘要"}">${toggleLabel}</button>
          <button type="button" class="danger" data-kb-delete-turn title="删除本轮">删除</button>
        </div>
      </header>
      <div class="knowledgeHistoryBody">
        <div class="knowledgeHistoryQuery">${escapeHtml(turn.query)}</div>
        ${turn.executedQuery && turn.executedQuery !== turn.query ? `<div class="knowledgeHistoryExecutedQuery">检索词：${escapeHtml(turn.executedQuery)}${turn.rewriteSource === "llm" ? " · 大模型提取" : turn.rewriteSource ? ` · ${escapeHtml(turn.rewriteSource)}` : ""}</div>` : ""}
        ${turn.answer ? `<div class="knowledgeHistoryAnswer knowledgeAnswerMarkdown">${renderMarkdownLite(turn.answer)}</div>` : ""}
        ${referencesBlock}
      </div>
    </article>
  `;
}

function wireKnowledgeHistoryPanel() {
  if (!els.kbHistory || els.kbHistory.dataset.wired === "1") return;
  els.kbHistory.dataset.wired = "1";
  els.kbHistory.addEventListener("scroll", () => captureKnowledgeHistoryScroll());
  els.kbHistory.addEventListener("toggle", (event) => {
    const details = event.target.closest("details.knowledgeReferences");
    if (!details) return;
    const turnId = details.closest("[data-turn-id]")?.getAttribute("data-turn-id");
    const turn = knowledgeHistory.find((item) => item.id === turnId);
    if (!turn) return;
    turn.referencesOpen = details.open;
    knowledgeHistoryShouldStickToBottom = false;
    persistKnowledgeHistory();
  }, true);
  els.kbHistory.addEventListener("click", (event) => {
    const toggleBtn = event.target.closest("[data-kb-toggle-turn]");
    if (toggleBtn) {
      const turnId = toggleBtn.closest("[data-turn-id]")?.getAttribute("data-turn-id");
      if (turnId) toggleKnowledgeTurnCollapsed(turnId);
      return;
    }
    const deleteBtn = event.target.closest("[data-kb-delete-turn]");
    if (deleteBtn) {
      const turnId = deleteBtn.closest("[data-turn-id]")?.getAttribute("data-turn-id");
      if (turnId) deleteKnowledgeTurn(turnId);
    }
  });
}

async function clearKnowledgeHistory() {
  knowledgeHistory = [];
  try {
    localStorage.removeItem(KB_HISTORY_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  try {
    await fetch(treeApiUrl("/api/knowledge/history"), { method: "DELETE" });
  } catch {
    // ignore network errors
  }
  renderKnowledgePanel();
}

function renderKnowledgeResultItems(results) {
  return (results || []).map((item, index) => `
    <article class="knowledgeResult ${item.source === "web" ? "web" : ""}">
      <header>
        <strong>[${index + 1}] ${item.libraryLabel ? `[${escapeHtml(item.libraryLabel)}] ` : ""}${escapeHtml(item.title || item.path)}</strong>
        <span>${Number(item.score || 0).toFixed(3)}</span>
      </header>
      <small>${escapeHtml(item.source || "knowledge")} · ${escapeHtml(item.url || item.path || "")}</small>
      <div class="knowledgeResultBody">${renderMarkdownLite(String(item.content || "").slice(0, KB_PREVIEW_CHARS))}</div>
    </article>
  `).join("");
}

function buildKnowledgeContextFromHistory({ maxChars = KB_CONTEXT_MAX_CHARS } = {}) {
  const blocks = [];
  let used = 0;
  for (let turnIndex = 0; turnIndex < knowledgeHistory.length; turnIndex += 1) {
    const turn = knowledgeHistory[turnIndex];
    const turnHeader = `## 第${turnIndex + 1}轮 ${turn.kind === "ask" ? "问答" : "检索"}：${turn.query}`;
    if (used + turnHeader.length > maxChars) break;
    blocks.push(turnHeader);
    used += turnHeader.length + 5;
    for (let index = 0; index < (turn.results || []).length; index += 1) {
      const item = turn.results[index];
      const header = `[${index + 1}] ${item.libraryLabel ? `[${item.libraryLabel}] ` : ""}${item.title || item.path} (${item.source || "knowledge"}: ${item.url || item.path}, score=${Number(item.score || 0).toFixed(3)})`;
      const remaining = maxChars - used - header.length - 1;
      if (remaining <= 120) return blocks.join("\n\n---\n\n");
      const content = String(item.content || "").slice(0, Math.min(KB_CONTEXT_SNIPPET_CHARS, remaining));
      const block = `${header}\n${content}`;
      blocks.push(block);
      used += block.length + 5;
      if (used >= maxChars) return blocks.join("\n\n---\n\n");
    }
  }
  return blocks.join("\n\n---\n\n");
}

function buildKnowledgeRetrievalHint(currentQuery) {
  const parts = [];
  for (const turn of knowledgeHistory.slice(-6)) {
    if (turn.query) parts.push(`${turn.kind === "ask" ? "上一轮问" : "上一轮检索"}：${turn.query}`);
    if (turn.executedQuery && turn.executedQuery !== turn.query) {
      parts.push(`实际检索词：${turn.executedQuery}`);
    }
    if (turn.answer) parts.push(`上一轮答：${String(turn.answer).slice(0, 400)}`);
  }
  if (currentQuery) parts.push(`本轮问题：${currentQuery}`);
  const nodeMd = currentNodeMarkdownForKnowledge();
  if (nodeMd) parts.push(`当前节点：\n${nodeMd}`);
  return parts.filter(Boolean).join("\n\n");
}

function renderKnowledgePanel() {
  if (!els.knowledgeState) return;
  const config = knowledgeConfig || {};
  const embedding = config.embedding || {};
  if (els.kbRetrievalStatus) {
    els.kbRetrievalStatus.textContent = knowledgeRetrievalStatus || "";
  }
  if (els.kbRetrievalSaveBtn) {
    els.kbRetrievalSaveBtn.disabled = knowledgeLoading;
  }
  if (els.kbUseWebSearch) els.kbUseWebSearch.checked = Boolean(webSearchConfig?.enabled && webSearchConfig?.provider);
  const total = knowledgeIndex?.totalChunks || 0;
  const webKeyState = !webSearchConfig?.provider
    ? "关闭"
    : webSearchConfig.requiresApiKey === false
      ? "不需要 key"
      : webSearchConfig.hasApiKey
        ? "key 已配置"
        : "缺少 key";
  const webDaemonState = webSearchConfig?.provider === "openwebsearch"
    ? openWebSearchStatus?.reachable
      ? "daemon 已就绪"
      : openWebSearchStatus?.built === false
        ? "daemon 未 build"
        : "daemon 未启动（检索时会自动拉起）"
    : "";
  els.knowledgeState.textContent = knowledgeLoading ? "处理中..." : knowledgeError ? "出错" : `${total} chunks`;
  syncPaneSummaryBar();
  if (els.kbEnvInfo) {
    const libraries = config.libraries || knowledgeIndex?.libraries || [];
    const libraryRoot = config.libraryRoot || config.docsDir || "knowledge";
    const scopeLabel = config.searchAllLibraries ? "全部库" : (libraries.find((item) => item.id === config.activeLibraryId)?.label || config.activeLibraryId || "当前库");
    els.kbEnvInfo.textContent = [
      `知识库根目录: ${libraryRoot}（${libraries.length} 个子文件夹库）`,
      `当前检索范围: ${scopeLabel}`,
      `索引分块: ${config.chunk?.maxChars || 1600} 字/块 · 重叠 ${config.chunk?.overlapChars ?? 200} 字`,
      `检索送入模型: top ${KB_TOP_K} 片段 × ${KB_CONTEXT_SNIPPET_CHARS} 字（总预算 ${KB_CONTEXT_MAX_CHARS} 字）`,
      `检索多样性: 每篇最多 ${config.retrieval?.maxChunksPerDoc ?? 1} 段 · 候选池 ×${config.retrieval?.candidatePoolMultiplier ?? 10}${config.retrieval?.diversify === false ? " · 已关闭" : ""} · 可在下方滑轨调整`,
      `Embedding: ${embedding.model || "未配置"} · ${embedding.hasApiKey ? "key 已配置" : "缺少 key"}`,
      `问答模型: ${config.chat?.model || config.chat?.modelId || "未配置"}`,
      `联网搜索: ${webSearchConfig?.provider || "关闭"} · ${webKeyState}${webDaemonState ? ` · ${webDaemonState}` : ""}`,
      total ? "" : "本地索引: 空 · 点「重建当前库」或「重建全部库」",
      "配置来源: .env + knowledge-config.json"
    ].filter(Boolean).join("\n");
  }
  if (els.kbIndexInfo) {
    const job = knowledgeReindexJob || knowledgeConfig?.reindex;
    const progress = job?.running || job?.stage === "done" || job?.stage === "error"
      ? `
        <div class="knowledgeProgress">
          <div class="knowledgeProgressTrack"><span style="width:${Math.max(0, Math.min(100, Number(job.percent) || 0))}%"></span></div>
          <div>${escapeHtml(job.error || job.message || job.stage || "")}${job.running ? ` · ${job.percent || 0}%` : ""}${job.libraryLabel ? ` · ${escapeHtml(job.libraryLabel)}` : ""}</div>
        </div>
      `
      : "";
    const librarySummary = (config.libraries || []).map((item) => `${item.label}: ${item.totalChunks || 0}`).join(" · ");
    els.kbIndexInfo.innerHTML = knowledgeError
      ? escapeHtml(knowledgeError)
      : `${escapeHtml(`索引：合计 ${total} 段${librarySummary ? `（${librarySummary}）` : ""} · ${knowledgeIndex?.embeddingModel || "未建立"}`)}${progress}`;
  }
  if (els.kbHistorySummary) {
    const resultCount = knowledgeHistory.reduce((sum, turn) => sum + (turn.results?.length || 0), 0);
    els.kbHistorySummary.textContent = knowledgeHistory.length
      ? `${knowledgeHistory.length} 轮 · ${resultCount} 条片段 · 已保存到 knowledge-chat-history.json`
      : "尚无检索历史；检索或问模型后会在这里累积并写入项目文件。";
  }
  if (els.kbHistory) {
    captureKnowledgeHistoryScroll();
    els.kbHistory.innerHTML = knowledgeHistory.length
      ? knowledgeHistory.map((turn, turnIndex) => renderKnowledgeHistoryTurn(turn, turnIndex)).join("")
      : `<div class="knowledgeHistoryEmpty">在下方列表中滚动查看每轮完整输出。折叠后只显示约 30 字摘要。</div>`;
    restoreKnowledgeHistoryScroll();
  }
}

async function reindexKnowledge({ all = false } = {}) {
  knowledgeLoading = true;
  knowledgeError = "";
  renderKnowledgePanel();
  try {
    const response = await fetch(treeApiUrl("/api/knowledge/reindex"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        all,
        libraryId: els.kbLibrarySelect?.value || knowledgeConfig?.activeLibraryId || ""
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "重建索引失败");
    knowledgeReindexJob = data.job || null;
    await pollKnowledgeReindex();
  } catch (error) {
    knowledgeError = formatApiFetchError(error, null, "重建知识库索引");
  } finally {
    knowledgeLoading = false;
    renderKnowledgePanel();
  }
}

async function pollKnowledgeReindex() {
  for (let attempt = 0; attempt < 720; attempt += 1) {
    const response = await fetch(treeApiUrl("/api/knowledge/reindex-status"));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "读取索引进度失败");
    knowledgeReindexJob = data.job || null;
    renderKnowledgePanel();
    if (!knowledgeReindexJob?.running) {
      if (knowledgeReindexJob?.error) throw new Error(knowledgeReindexJob.error);
      await loadKnowledgeConfig({ force: true });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  throw new Error("索引仍在运行，请稍后查看进度。");
}

function currentNodeMarkdownForKnowledge() {
  const nodeId = nextFocusId || currentFocusId;
  if (!nodeId) return "";
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return "";
  return [
    `- Problem: ${node.problem || ""}`,
    `- Approach: ${node.approach || ""}`,
    `- Metrics: ${node.metrics || ""}`,
    `- NextIdea: ${node.nextIdea || ""}`
  ].join("\n");
}

async function searchKnowledgeFromPanel() {
  const query = els.kbQuestion?.value.trim() || "";
  if (!query) {
    knowledgeError = "需要先输入问题。";
    renderKnowledgePanel();
    return null;
  }
  knowledgeLoading = true;
  knowledgeError = "";
  renderKnowledgePanel();
  try {
    const retrievalHint = buildKnowledgeRetrievalHint(query);
    const response = await fetch(treeApiUrl("/api/knowledge/search"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query,
        topK: KB_TOP_K,
        webTopK: KB_WEB_TOP_K,
        includeWeb: els.kbUseWebSearch?.checked === true,
        contextHint: retrievalHint,
        nodeMarkdown: currentNodeMarkdownForKnowledge(),
        ...knowledgeRetrievalScope()
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "检索失败");
    appendKnowledgeTurn({
      kind: "search",
      query,
      executedQuery: data.executedQuery || data.webQuery || data.refinedQuery || query,
      rewriteSource: data.rewriteSource || "",
      includeWeb: els.kbUseWebSearch?.checked === true,
      results: Array.isArray(data.results) ? data.results : []
    });
    knowledgeIndex = data.index || knowledgeIndex;
    return data;
  } catch (error) {
    knowledgeError = formatApiFetchError(error, null, "知识库检索");
    return null;
  } finally {
    knowledgeLoading = false;
    renderKnowledgePanel();
  }
}

async function askKnowledgeFromPanel() {
  const question = els.kbQuestion?.value.trim() || "";
  if (!question) {
    knowledgeError = "需要先输入问题。";
    renderKnowledgePanel();
    return;
  }
  knowledgeLoading = true;
  knowledgeError = "";
  renderKnowledgePanel();
  const priorRetrievalContext = buildKnowledgeContextFromHistory();
  const priorAskHistory = knowledgeHistory
    .filter((turn) => turn.kind === "ask" && turn.query)
    .map((turn) => ({ question: turn.query, answer: turn.answer || "" }));
  try {
    const retrievalHint = buildKnowledgeRetrievalHint(question);
    const response = await fetch(treeApiUrl("/api/knowledge/ask"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        question,
        topK: KB_TOP_K,
        webTopK: KB_WEB_TOP_K,
        includeWeb: els.kbUseWebSearch?.checked === true,
        contextHint: retrievalHint,
        nodeMarkdown: currentNodeMarkdownForKnowledge(),
        priorRetrievalContext,
        history: priorAskHistory,
        ...knowledgeRetrievalScope()
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "知识库问答失败");
    appendKnowledgeTurn({
      kind: "ask",
      query: question,
      executedQuery: data.executedQuery || data.webQuery || data.refinedQuery || question,
      rewriteSource: data.rewriteSource || "",
      answer: data.answer || "",
      includeWeb: els.kbUseWebSearch?.checked === true,
      results: Array.isArray(data.results) ? data.results : []
    });
  } catch (error) {
    knowledgeError = formatApiFetchError(error, null, "知识库问答");
  } finally {
    knowledgeLoading = false;
    renderKnowledgePanel();
  }
}

function currentKnowledgeContextForModels() {
  if (!els.kbUseForModels?.checked || !knowledgeHistory.length) return "";
  return buildKnowledgeContextFromHistory();
}

let treePollPromise = null;
function pollTreeChanges() {
  if (treePollPromise) return treePollPromise;
  treePollPromise = pollTreeChangesOnce().finally(() => { treePollPromise = null; });
  return treePollPromise;
}

async function pollTreeChangesOnce() {
  if (document.hidden || initialTreeLoading || backgroundTreeRenderBlocked() || dirty || saveInFlight || saveTimer || workspaceSwitchInFlight) return;
  // A poll is a read of one view, not permission to overwrite whichever view
  // is active when the network response arrives (or edits made meanwhile).
  const target = { treeId: viewTreeId, mode: workspaceMode, path: activeSubtreePath,
    sequence: treeLoadSequence, loaded: lastLoadedMarkdown, saved: lastSavedMarkdown };
  const stillCurrent = () => target.treeId === viewTreeId && target.mode === workspaceMode
    && target.path === activeSubtreePath && target.sequence === treeLoadSequence
    && target.loaded === lastLoadedMarkdown && target.saved === lastSavedMarkdown
    && !backgroundTreeRenderBlocked() && !dirty && !saveInFlight && !saveTimer && !workspaceSwitchInFlight;
  if (workspaceMode === "subtree" && activeSubtreePath) {
    const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(activeSubtreePath)}&t=${Date.now()}`, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) return;
    const data = await response.json();
    if (!stillCurrent()) return;
    if (data.markdown === lastLoadedMarkdown || data.markdown === lastSavedMarkdown) {
      flushSubtreePresentationRender();
      return;
    }
    loadFromMarkdown(data.markdown, { skipUserGraphStateLock: true, skipRestoreSave: true, markSaved: true, preserveLens: true, background: true });
    await loadVersions();
    return;
  }
  const response = await fetch(treeApiUrl("/api/tree", { t: Date.now() }), {
    signal: AbortSignal.timeout(30000),
    headers: polledTreeEtag ? { "if-none-match": polledTreeEtag } : {}
  });
  if (response.status === 304) { flushSubtreePresentationRender(); return; }
  if (!response.ok) return;
  polledTreeEtag = response.headers.get("etag") || "";
  const data = await response.json();
  if (!stillCurrent()) return;
  if (data.markdown === lastLoadedMarkdown || data.markdown === lastSavedMarkdown) {
    flushSubtreePresentationRender();
    return;
  }
  if (viewTreeId) treeMarkdownCache.set(viewTreeId, { markdown: data.markdown, loadedAt: Date.now() });
  loadFromMarkdown(data.markdown, { skipUserGraphStateLock: !isViewingActiveMethodTree(), preserveLens: true, background: true });
  writeCurrentVersionSnapshot(data.markdown).catch(() => {});
  await loadVersions();
}

document.addEventListener('candidate-delivery-applied',()=>{
  // The normal polling path preserves unsaved edits and the active tree view.
  void pollTreeChanges().catch(error=>console.warn('合入后的图谱刷新失败：',error));
});

async function saveTree() {
  if (offlineMode) { dirty=false;return; }
  if (saveInFlightPromise) {
    await saveInFlightPromise;
    if (dirty || pendingSaveBackup) return saveTree();
    return;
  }
  saveInFlightPromise = saveTreeOnce();
  try {
    await saveInFlightPromise;
  } finally {
    saveInFlightPromise = null;
  }
  if (dirty || pendingSaveBackup) return saveTree();
}

async function saveTreeOnce() {
  clearTimeout(saveTimer);
  saveTimer = null;
  saveInFlight = true;
  setSaveState("保存中...");
  try {
    const markdown = workspaceMarkdown();
    const reason = pendingSaveReason || (workspaceMode === "subtree" ? "将自动保存子树修改" : "将自动保存图谱修改");
    pendingSaveReason = "";
    const backup = pendingSaveBackup;
    pendingSaveBackup = false;
    let data = {};
    const target = workspaceSaveRequest(markdown, reason, backup);
    const response = await fetch(target.url, { method: target.method,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(target.body) });
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) throw new Error(data.error || `保存失败 (HTTP ${response.status})`);
    lastSavedMarkdown = markdown;
    lastLoadedMarkdown = markdown;
    if (workspaceMode === "main" && viewTreeId) {
      treeMarkdownCache.set(viewTreeId, { markdown, loadedAt: Date.now() });
    }
    dirty = workspaceMarkdown() !== markdown;
    // An edit made while this request was in flight is not saved by it. Saying
    // "已保存" here would show a false state and let a reader trust bytes that
    // the file does not contain yet, so keep the unsaved wording and queue the
    // next write instead.
    setSaveState(dirty ? "待保存..."
      : data.flowSync?.changed ? `已保存 · 自动同步 ${data.flowSync.changed} 个 flow 状态` : "已保存");
    if (dirty) scheduleSave(80);
    await loadVersions();
    if (isViewingActiveMethodTree()) loadMaintenanceStatus().catch(() => {});
  } catch (error) {
    dirty = true;
    setSaveState(`保存失败: ${error.message}`);
    throw error;
  } finally {
    saveInFlight = false;
  }
  if (saveAgain) {
    saveAgain = false;
    scheduleSave(80);
  }
}

async function loadVersions({ treeId = viewTreeId, sequence = treeLoadSequence } = {}) {
  if (offlineMode) return;
  if (!els.versionList) return;
  const context=versionViewContext();
  try {
    const url = workspaceMode === "subtree" && activeSubtreePath
      ? `/api/subtree-file/versions?path=${encodeURIComponent(activeSubtreePath)}&t=${Date.now()}`
      : `/api/versions?tree=${encodeURIComponent(treeId)}&t=${Date.now()}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error("Version list failed");
    const data = await response.json();
    if (!isVersionViewCurrent(context) || treeId !== viewTreeId || sequence !== treeLoadSequence) return;
    versions = Array.isArray(data.versions) ? data.versions : [];
    renderVersions();
    if (els.versionState) {
      els.versionState.textContent = workspaceMode === "subtree"
        ? `${versions.length} 个子树版本`
        : `${versions.length} 个版本`;
    }
  } catch (error) {
    if(!isVersionViewCurrent(context))return;
    if (els.versionState) els.versionState.textContent = "读取失败";
    syncPaneSummaryBar();
  }
}

async function restoreVersion(name,context=versionViewContext()) {
  if (!name || !isVersionViewCurrent(context)) return false;
  setSaveState("回退中...");
  try {
    if(saveInFlightPromise)await saveInFlightPromise;
    if(!isVersionViewCurrent(context))return false;
    clearTimeout(saveTimer);saveTimer=null;clearTimeout(currentVersionTimer);
    saveAgain=false;pendingSaveReason='';pendingSaveBackup=false;
    const inSubtree = context.mode === "subtree" && context.path;
    const response = inSubtree
      ? await fetch("/api/subtree-file/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: context.path, name, currentMarkdown:workspaceMarkdown() })
        })
      : await fetch("/api/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            currentMarkdown: toMarkdown(nodes, edges),
            treeId: context.treeId
          })
        });
    if (!response.ok) throw new Error("Restore failed");
    const data = await response.json();
    if(!isVersionViewCurrent(context))return true;
    if (Array.isArray(data.versions)) versions = data.versions;
    loadFromMarkdown(data.markdown, {
      fitView: true,
      skipUserGraphStateLock: inSubtree || !isViewingActiveMethodTree(),
      skipRestoreSave: true,
      markSaved: true
    });
    lastSavedMarkdown = data.markdown;
    lastLoadedMarkdown = data.markdown;
    dirty = false;
    renderVersions();
    setSaveState(name === "_current.md" ? "已恢复当前版本" : "已回退");
    if (els.versionState) {
      els.versionState.textContent = inSubtree
        ? `${versions.length} 个子树版本`
        : `${versions.length} 个版本`;
    }
    return true;
  } catch (error) {
    if(isVersionViewCurrent(context))setSaveState(`回退失败: ${error.message}`);
    return false;
  }
}

function getNodeCenter(node) {
  return {
    x: (node.x || 0) + nodeWidth(node) / 2,
    y: (node.y || 0) + nodeHeight(node) / 2
  };
}

function getDirectNeighbors(nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return [];
  const center = getNodeCenter(node);
  const byNeighbor = new Map();

  for (const edge of edges) {
    if (!edge.endpoints.includes(nodeId)) continue;
    for (const endpoint of edge.endpoints) {
      if (endpoint === nodeId) continue;
      const neighbor = nodes.find((item) => item.id === endpoint);
      if (!neighbor) continue;
      const neighborCenter = getNodeCenter(neighbor);
      const angle = Math.atan2(neighborCenter.y - center.y, neighborCenter.x - center.x);
      const distance = Math.hypot(neighborCenter.x - center.x, neighborCenter.y - center.y);
      const edgeLabel = String(edge.label || "").trim();
      const existing = byNeighbor.get(endpoint);
      if (!existing) {
        byNeighbor.set(endpoint, {
          neighborId: endpoint,
          title: neighbor.title || endpoint,
          angle,
          distance,
          edgeLabels: edgeLabel ? [edgeLabel] : []
        });
        continue;
      }
      if (edgeLabel && !existing.edgeLabels.includes(edgeLabel)) existing.edgeLabels.push(edgeLabel);
      if (distance < existing.distance) {
        existing.angle = angle;
        existing.distance = distance;
      }
    }
  }

  return [...byNeighbor.values()].sort((a, b) => a.angle - b.angle);
}

function neighborBorderPoint(width, height, angle) {
  const halfW = width / 2;
  const halfH = height / 2;
  const absCos = Math.abs(Math.cos(angle));
  const absSin = Math.abs(Math.sin(angle));
  const tx = absCos > 1e-6 ? halfW / absCos : Infinity;
  const ty = absSin > 1e-6 ? halfH / absSin : Infinity;
  const t = Math.min(tx, ty);
  return {
    x: halfW + Math.cos(angle) * t,
    y: halfH + Math.sin(angle) * t
  };
}

function getNeighborHintOffset(sourceId, neighborId) {
  return neighborHintOffsets[sourceId]?.[neighborId] || { dx: 0, dy: 0 };
}

function setNeighborHintOffset(sourceId, neighborId, dx, dy) {
  if (!neighborHintOffsets[sourceId]) neighborHintOffsets[sourceId] = {};
  neighborHintOffsets[sourceId][neighborId] = { dx, dy };
}

function applyEdgeDimOpacity() {
  document.documentElement.style.setProperty("--edge-dim-opacity", String(edgeDimOpacity));
}

function initEdgeDimOpacityControl() {
  try {
    const saved = Number(localStorage.getItem("taskTree.edgeDimOpacity"));
    if (Number.isFinite(saved) && saved >= 0.1 && saved <= 0.9) {
      edgeDimOpacity = saved;
    }
  } catch {
    // ignore storage errors
  }
  applyEdgeDimOpacity();
  if (!els.edgeDimOpacityInput) return;
  els.edgeDimOpacityInput.value = String(Math.round(edgeDimOpacity * 100));
  els.edgeDimOpacityInput.addEventListener("input", () => {
    edgeDimOpacity = Math.max(0.1, Math.min(0.9, Number(els.edgeDimOpacityInput.value) / 100));
    applyEdgeDimOpacity();
    try {
      localStorage.setItem("taskTree.edgeDimOpacity", String(edgeDimOpacity));
    } catch {
      // ignore storage errors
    }
  });
}

function initZoomSensitivityControl() {
  try {
    const saved = localStorage.getItem("taskTree.zoomSensitivity");
    if (saved !== null && Number.isFinite(Number(saved))) zoomSensitivity = clamp(Number(saved), 0.5, 3);
  } catch { /* storage may be unavailable */ }
  if (!els.zoomSensitivityInput) return;
  const render = () => {
    els.zoomSensitivityInput.value = String(Math.round(zoomSensitivity * 100));
    if (els.zoomSensitivityValue) els.zoomSensitivityValue.textContent = `${Math.round(zoomSensitivity * 100)}%`;
  };
  render();
  els.zoomSensitivityInput.addEventListener("input", () => {
    zoomSensitivity = clamp(Number(els.zoomSensitivityInput.value) / 100, 0.5, 3);
    render();
    try { localStorage.setItem("taskTree.zoomSensitivity", String(zoomSensitivity)); } catch { /* optional persistence */ }
  });
}

function renderNeighborGuides() {
  for (const layer of els.nodesLayer.querySelectorAll(".neighborGuideLayer")) {
    layer.remove();
  }
  for (const nodeId of neighborGuideVisibleIds) {
    renderNeighborGuideForNode(nodeId);
  }
}

function renderNeighborGuideForNode(sourceId) {
  const node = nodes.find((item) => item.id === sourceId);
  if (!node) return;

  const neighbors = getDirectNeighbors(sourceId);
  if (!neighbors.length) return;

  const width = nodeWidth(node);
  const height = nodeHeight(node);
  const pad = 160;
  const rayLength = 58;
  const layer = document.createElement("div");
  layer.className = "neighborGuideLayer";
  layer.style.left = `${(node.x || 0) - pad}px`;
  layer.style.top = `${(node.y || 0) - pad}px`;
  layer.style.width = `${width + pad * 2}px`;
  layer.style.height = `${height + pad * 2}px`;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "neighborGuideSvg");
  svg.setAttribute("width", String(width + pad * 2));
  svg.setAttribute("height", String(height + pad * 2));
  svg.setAttribute("viewBox", `0 0 ${width + pad * 2} ${height + pad * 2}`);
  layer.appendChild(svg);

  for (const neighbor of neighbors) {
    const border = neighborBorderPoint(width, height, neighbor.angle);
    const startX = pad + border.x;
    const startY = pad + border.y;
    const offset = getNeighborHintOffset(sourceId, neighbor.neighborId);
    const endX = startX + Math.cos(neighbor.angle) * rayLength + offset.dx;
    const endY = startY + Math.sin(neighbor.angle) * rayLength + offset.dy;
    const relation = neighbor.edgeLabels.length ? neighbor.edgeLabels.join(" · ") : "直接连接";
    const displayTitle = String(neighbor.title || "").trim() || "未命名节点";
    const tip = `${displayTitle}\n${relation}\n拖动标签避免遮挡；轻点跳转到该邻居`;

    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("class", "neighborGuideRay");
    line.setAttribute("data-neighbor-ray", neighbor.neighborId);
    line.setAttribute("x1", String(startX));
    line.setAttribute("y1", String(startY));
    line.setAttribute("x2", String(endX));
    line.setAttribute("y2", String(endY));
    svg.appendChild(line);

    const head = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    head.setAttribute("class", "neighborGuideHead");
    head.setAttribute("data-neighbor-head", neighbor.neighborId);
    head.setAttribute("points", neighborArrowHeadPoints(endX, endY, neighbor.angle));
    svg.appendChild(head);

    const hint = document.createElement("button");
    hint.type = "button";
    hint.className = "neighborGuideHint";
    hint.style.left = `${endX}px`;
    hint.style.top = `${endY}px`;
    hint.title = tip;
    hint.innerHTML = `<span class="neighborGuideHintTitle">${escapeHtml(displayTitle)}</span>`;
    startNeighborHintDrag(hint, sourceId, neighbor.neighborId, startX, startY, neighbor.angle, rayLength);
    layer.appendChild(hint);
  }

  els.nodesLayer.appendChild(layer);
}

function neighborArrowHeadPoints(x, y, angle) {
  const size = 7;
  const backAngle1 = angle + Math.PI * 0.82;
  const backAngle2 = angle - Math.PI * 0.82;
  const p1x = x + Math.cos(backAngle1) * size;
  const p1y = y + Math.sin(backAngle1) * size;
  const p2x = x + Math.cos(backAngle2) * size;
  const p2y = y + Math.sin(backAngle2) * size;
  return `${x},${y} ${p1x},${p1y} ${p2x},${p2y}`;
}

function startNeighborHintDrag(hint, sourceId, neighborId, startX, startY, angle, rayLength) {
  hint.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    hint.setPointerCapture(event.pointerId);
    hint.classList.add("dragging");
    const offset = getNeighborHintOffset(sourceId, neighborId);
    const dragStart = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      dx: offset.dx,
      dy: offset.dy
    };
    let moved = false;
    const layer = hint.closest(".neighborGuideLayer");
    const svg = layer?.querySelector(".neighborGuideSvg");

    function updateVisual(dx, dy) {
      const endX = startX + Math.cos(angle) * rayLength + dx;
      const endY = startY + Math.sin(angle) * rayLength + dy;
      hint.style.left = `${endX}px`;
      hint.style.top = `${endY}px`;
      const line = svg?.querySelector(`line[data-neighbor-ray="${neighborId}"]`);
      if (line) {
        line.setAttribute("x2", String(endX));
        line.setAttribute("y2", String(endY));
      }
      const head = svg?.querySelector(`polygon[data-neighbor-head="${neighborId}"]`);
      if (head) head.setAttribute("points", neighborArrowHeadPoints(endX, endY, angle));
    }

    function move(moveEvent) {
      if (Math.hypot(moveEvent.clientX - dragStart.pointerX, moveEvent.clientY - dragStart.pointerY) > 4) {
        moved = true;
      }
      const dx = dragStart.dx + (moveEvent.clientX - dragStart.pointerX) / graphView.scale;
      const dy = dragStart.dy + (moveEvent.clientY - dragStart.pointerY) / graphView.scale;
      setNeighborHintOffset(sourceId, neighborId, dx, dy);
      updateVisual(dx, dy);
    }

    function up() {
      hint.classList.remove("dragging");
      hint.removeEventListener("pointermove", move);
      hint.removeEventListener("pointerup", up);
      hint.removeEventListener("pointercancel", up);
      if (!moved) focusNeighborInView(neighborId);
    }

    hint.addEventListener("pointermove", move);
    hint.addEventListener("pointerup", up);
    hint.addEventListener("pointercancel", up);
  });
}

function focusNeighborInView(neighborId) {
  focusNodeInView(neighborId);
}

function focusNodeInView(nodeId) {
  if (!nodes.some((item) => item.id === nodeId)) return;
  selectedId = nodeId;
  ioPreviewNodeId = nodeId;
  shouldAutoFitView = false;
  // Render first because layout repair can change a node's position or height.
  // Centering against the pre-render geometry leaves the restored node off-screen.
  renderTree();
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  // Browser focus/scroll helpers can change the hidden viewport's native scroll position.
  // The graph camera uses transforms exclusively, so normalize native scrolling first.
  els.graphViewport.scrollLeft = 0;
  els.graphViewport.scrollTop = 0;
  const rect = els.graphViewport.getBoundingClientRect();
  const targetX = (node.x || 0) + nodeWidth(node) / 2;
  const targetY = (node.y || 0) + displayNodeHeight(node) / 2;
  graphView.x = rect.width * 0.5 - els.graphCanvas.offsetLeft - targetX * graphView.scale;
  graphView.y = rect.height * 0.45 - els.graphCanvas.offsetTop - targetY * graphView.scale;
  applyGraphTransform();
}

function getNodePort(id) {
  const node = nodes.find((item) => item.id === id);
  if (!node) return null;
  return { x: (node.x || 0) + nodeWidth(node) / 2, y: (node.y || 0) + 48 };
}

function edgeBaseHub(points) {
  return {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length
  };
}

function edgeHub(points, edge) {
  const base = edgeBaseHub(points);
  return {
    x: base.x + (Number.isFinite(edge.offsetX) ? edge.offsetX : 0),
    y: base.y + (Number.isFinite(edge.offsetY) ? edge.offsetY : 0)
  };
}

function graphPoint(clientX, clientY) {
  const rect = els.graphViewport.getBoundingClientRect();
  return {
    x: (clientX - rect.left - graphView.x) / graphView.scale,
    y: (clientY - rect.top - graphView.y) / graphView.scale
  };
}

function normalizeEdges(nextEdges, nextNodes) {
  const ids = new Set(nextNodes.map((node) => node.id));
  return nextEdges
    .map((edge) => ({ ...edge, endpoints: unique(edge.endpoints).filter((id) => ids.has(id)) }))
    .filter((edge) => edge.endpoints.length >= 2);
}

function migrateLegacyEdgeLabelPosition(edge, points) {
  if (!hasEdgeLabelPosition(edge)) return;
  const base = edgeBaseHub(points);
  edge.offsetX = edge.labelX - (base.x + 10);
  edge.offsetY = edge.labelY - (base.y - 28);
  edge.labelX = null;
  edge.labelY = null;
}

function parseEndpointList(value) {
  return unique(String(value || "").split(/[,\s]+/).map((item) => sanitizeId(item)).filter(Boolean));
}

function nextNodeId() {
  let index = nodes.length + 1;
  const prefix = workspaceMode === 'subtree' ? `${activeSubtreeFoldRoot}_` : '';
  while (nodes.some((node) => node.id === `${prefix}N${index}`)) index += 1;
  return `${prefix}N${index}`;
}

function nextEdgeId(nextEdges = edges) {
  let index = nextEdges.length + 1;
  const prefix = workspaceMode === 'subtree' ? `E${activeSubtreeFoldRoot}_` : 'E';
  while (nextEdges.some((edge) => edge.id === `${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
}

function markDirty(reason = "将自动保存图谱修改") {
  if (offlineMode) return;
  dirty = true;
  if (!pendingSaveReason || pendingSaveReason === "将自动保存图谱修改") {
    pendingSaveReason = reason;
  }
  setSaveState("待保存");
  scheduleCurrentVersionSnapshot();
  scheduleSave();
}

function scheduleSave(delay = 450) {
  if (saveInFlight) {
    saveAgain = true;
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTree().catch((error) => {
      dirty = true;
      setSaveState(`保存失败: ${error.message}`);
    });
  }, delay);
}

function setSaveState(text) {
  if (offlineMode) text=`离线只读 · ${text}`;
  els.saveState.textContent = text;
  els.saveState.title = text;
}

function sanitizeId(value) {
  return String(value || "").trim().replace(/\s+/g, "_").replace(/[^\w-]/g, "");
}

function hasPosition(node) {
  return Number.isFinite(node.x) && Number.isFinite(node.y);
}

function ensureNodeSize(node) {
  if (!Number.isFinite(node.width)) node.width = card.width;
  if (!Number.isFinite(node.height)) node.height = card.height;
}

let measureNodeContentHeightFn = null;
let graphExportSession = false;

async function loadGraphExportModule() {
  return import(moduleUrl("/graph-export.js"));
}

async function getMeasureNodeContentHeight() {
  if (!measureNodeContentHeightFn) {
    const mod = await loadGraphExportModule();
    measureNodeContentHeightFn = mod.measureNodeContentHeight;
  }
  return measureNodeContentHeightFn;
}

function displayNodeHeight(node) {
  const saved = nodeHeight(node);
  if (graphExportSession) return saved;
  if (usesContentSizedCard(node)) return saved;
  if (nodeCardCompact && node.id !== editNodeId) {
    const focus = node.id === nextFocusId || node.id === currentFocusId;
    const detailsOpen = nodeDetailsOpenIds.has(node.id);
    if (detailsOpen && measureNodeContentHeightFn) {
      try {
        const measureNode = node.id === nextFocusId ? { ...node, nextPlan } : node;
        const contentMin = measureNodeContentHeightFn(measureNode, nodeWidth(node), isNodeFolded(node), {
          includeNextPlan: focus
        });
        return Math.max(card.compactMinHeight, Math.min(saved, contentMin));
      } catch {
        // fall through to compact estimate
      }
    }
    const estimate = isNodeFolded(node)
      ? focus ? card.compactFocusMaxHeight : card.compactMaxHeight
      : focus
        ? card.compactFocusMaxHeight
        : card.compactMaxHeight;
    return Math.max(card.compactMinHeight, Math.min(saved, estimate));
  }
  if (!measureNodeContentHeightFn) return saved;
  try {
    const measureNode = node.id === nextFocusId ? { ...node, nextPlan } : node;
    const contentMin = measureNodeContentHeightFn(measureNode, nodeWidth(node), isNodeFolded(node), {
      includeNextPlan: node.id === nextFocusId || node.id === currentFocusId
    });
    return Math.max(saved, contentMin);
  } catch {
    return saved;
  }
}

getMeasureNodeContentHeight().then(() => renderTree()).catch(() => {});

function hasSize(node) {
  return Number.isFinite(node.width) && Number.isFinite(node.height);
}

function usesContentSizedCard(node) {
  return Boolean(nodeCardCompact && !graphExportSession && node?.id !== editNodeId);
}

function cardTextUnits(value) {
  let units = 0;
  for (const char of String(value || "")) {
    if (/\s/.test(char)) units += 0.35;
    else if (char.codePointAt(0) <= 0x00ff) units += 0.58;
    else units += 1;
  }
  return units;
}

function compactNodeAutoWidth(node) {
  const titleUnits = cardTextUnits(node.title || node.id);
  const fields = [
    clipCardText(node.problem, 150),
    clipCardText(node.approach, 180),
    clipCardText(node.currentResult, 180)
  ];
  const fieldUnits = fields.map(cardTextUnits);
  const longest = Math.max(0, ...fieldUnits);
  const total = fieldUnits.reduce((sum, value) => sum + value, 0);
  let width = card.compactMinWidth;
  if (titleUnits > 12 || longest > 34 || total > 85) width = 380;
  if (titleUnits > 18 || longest > 64 || total > 160) width = 420;
  if (longest > 105 || total > 260) width = 460;
  if (node.id === currentFocusId || node.id === nextFocusId) width = Math.max(width, 420);
  return clamp(Math.round(width / 20) * 20, card.compactMinWidth, card.compactMaxWidth);
}

function semanticZoomMode() {
  if (graphView.scale < 0.44) return "overview";
  if (graphView.scale < 0.72) return "macro";
  return "detail";
}

function compactNodeMeasureKey(node, width) {
  const mode = semanticZoomMode();
  const titleSize = mode === "detail" ? 15 : Math.round(clamp(16 / Math.sqrt(graphView.scale), 18, 22));
  return [
    mode,
    titleSize,
    width,
    node.title,
    node.problem,
    node.approach,
    node.currentResult,
    node.nextIdea,
    node.id === nextFocusId ? nextPlan : "",
    isNodeFolded(node) ? "folded" : "open",
    nodeDetailsOpenIds.has(node.id) ? "details" : "summary",
    node.id === currentFocusId ? "current" : "",
    node.id === nextFocusId ? "next" : ""
  ].join("\x1f");
}

function compactNodeHeightBounds(node) {
  if (semanticZoomMode() !== "detail") return {min: 188, max: 188};
  const focus = node.id === currentFocusId || node.id === nextFocusId;
  return {min: card.compactMinHeight, max: focus ? card.compactFocusMaxHeight : card.compactMaxHeight};
}

function estimateCompactNodeHeight(node, width) {
  const bounds = compactNodeHeightBounds(node);
  if (semanticZoomMode() !== "detail") return bounds.min;

  const charsPerLine = Math.max(10, Math.floor((width - 92) / 13));
  const summaryLines = [node.problem, node.approach, node.currentResult]
    .map((value) => Math.max(1, Math.min(2, Math.ceil(cardTextUnits(value || "未填写") / charsPerLine))))
    .reduce((sum, value) => sum + value, 0);
  const focus = node.id === currentFocusId || node.id === nextFocusId;
  const estimated = 178 + summaryLines * 19 + (focus ? 112 : 0) + (node.id === nextFocusId ? 72 : 0);
  return clamp(estimated, bounds.min, bounds.max);
}

function measureRenderedCompactNodes() {
  if (!nodeCardCompact || graphExportSession || !els.nodesLayer) return false;
  const byId = new Map(nodes.map(node => [node.id, node]));
  const pending = [];
  let changed = false;
  for (const nodeCard of els.nodesLayer.querySelectorAll(".graphNode.compactCard")) {
    const node = byId.get(nodeCard.dataset.nodeId);
    if (!node || !usesContentSizedCard(node)) continue;
    const width = nodeWidth(node);
    const key = compactNodeMeasureKey(node, width);
    const previous = renderedCompactNodeSizes.get(node.id);
    // The DOM identity matters: a rebuilt card can contain a refreshed subtree
    // summary even when the owning node's fields have not changed.
    if (previous?.key === key && renderedCompactNodeKeys.get(nodeCard) === key) continue;
    const bounds = compactNodeHeightBounds(node);
    const item = {nodeCard, node, width, key, previous, bounds, height: bounds.min};
    pending.push(item);
    if (bounds.min !== bounds.max) nodeCard.style.height = "auto";
  }
  // Batch all writes before all reads. Alternating them forces a full browser
  // layout for every card; fixed-height overview cards need no layout read.
  for (const item of pending) {
    if (item.bounds.min !== item.bounds.max) {
      item.height = clamp(Math.ceil(item.nodeCard.scrollHeight + 2), item.bounds.min, item.bounds.max);
    }
  }
  for (const {nodeCard, node, width, key, previous, height} of pending) {
    renderedCompactNodeSizes.set(node.id, {key, width, height});
    renderedCompactNodeKeys.set(nodeCard, key);
    nodeCard.style.height = `${height}px`;
    if (!previous || previous.height !== height || previous.width !== width) changed = true;
  }
  return changed;
}

function scheduleCompactNodeMeasure() {
  if (!nodeCardCompact || graphExportSession || compactNodeMeasureFrame) return;
  compactNodeMeasureFrame = requestAnimationFrame(() => {
    compactNodeMeasureFrame = 0;
    if (!measureRenderedCompactNodes()) return;
    if (TaskTreeLayout.hasOverlappingPositions({nodes, widthOf:nodeWidthById, heightOf:nodeHeightById})) {
      layoutAsTree({silent:true,skipFitView:true});
    }
    updateGraphCanvasSize();
    rerenderEdges();
  });
}

function storedNodeWidth(node) {
  return Math.max(card.minWidth, Number.isFinite(node.width) ? node.width : card.width);
}

function storedNodeHeight(node) {
  return Math.max(card.minHeight, Number.isFinite(node.height) ? node.height : card.height);
}

function nodeWidth(node) {
  return usesContentSizedCard(node) ? compactNodeAutoWidth(node) : storedNodeWidth(node);
}

function nodeHeight(node) {
  if (!usesContentSizedCard(node)) return storedNodeHeight(node);
  const width = nodeWidth(node);
  const key = compactNodeMeasureKey(node, width);
  const cached = renderedCompactNodeSizes.get(node.id);
  if (cached?.key === key && cached.width === width) return cached.height;
  return estimateCompactNodeHeight(node, width);
}

function updateGraphCanvasSize() {
  const canvasWidth = Math.max(5000, ...nodes.map((node) => (node.x || 0) + nodeWidth(node) + 420));
  const canvasHeight = Math.max(3200, ...nodes.map((node) => (node.y || 0) + displayNodeHeight(node) + 360));
  els.graphCanvas.style.width = `${canvasWidth}px`;
  els.graphCanvas.style.height = `${canvasHeight}px`;
  els.edges.setAttribute("width", canvasWidth);
  els.edges.setAttribute("height", canvasHeight);
  els.edges.setAttribute("viewBox", `0 0 ${canvasWidth} ${canvasHeight}`);
  return { canvasWidth, canvasHeight };
}

function hasEdgeLabelPosition(edge) {
  return Number.isFinite(edge.labelX) && Number.isFinite(edge.labelY);
}

function hasEdgeLabelOffset(edge) {
  return Number.isFinite(edge.offsetX) && Number.isFinite(edge.offsetY) && (edge.offsetX !== 0 || edge.offsetY !== 0);
}

function getNodesBounds() {
  if (!nodes.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    const x = node.x || 0;
    const y = node.y || 0;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + nodeWidth(node));
    maxY = Math.max(maxY, y + (graphExportSession ? nodeHeight(node) : displayNodeHeight(node)));
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function scheduleFitGraphToViewport(padding = 48, options = {}) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => fitGraphToViewport(padding, options));
  });
}

function fitGraphToViewport(padding = 48, { minScale = 0.03, focusIfUnreadable = false } = {}) {
  const bounds = getNodesBounds();
  if (!bounds || !els.graphViewport) return;
  const viewportW = els.graphViewport.clientWidth || 800;
  const viewportH = els.graphViewport.clientHeight || 600;
  const contentW = Math.max(bounds.width, 240);
  const contentH = Math.max(bounds.height, 180);
  const scaleX = (viewportW - padding * 2) / contentW;
  const scaleY = (viewportH - padding * 2) / contentH;
  graphView.scale = clamp(Math.min(scaleX, scaleY), minScale, 1.4);
  graphView.x = (viewportW - contentW * graphView.scale) / 2 - bounds.minX * graphView.scale;
  graphView.y = (viewportH - contentH * graphView.scale) / 2 - bounds.minY * graphView.scale;
  applyGraphTransform();
  if (measureRenderedCompactNodes()) {
    const measured = getNodesBounds();
    graphView.scale = clamp(Math.min((viewportW-padding*2)/Math.max(measured.width,240), (viewportH-padding*2)/Math.max(measured.height,180)), minScale, 1.4);
    graphView.x = (viewportW-measured.width*graphView.scale)/2-measured.minX*graphView.scale;
    graphView.y = (viewportH-measured.height*graphView.scale)/2-measured.minY*graphView.scale;
    applyGraphTransform();
    rerenderEdges();
  }
  // Whole-graph overview is useful on demand, but hundreds of cards cannot
  // remain readable at once. Open the selected card at reading scale on load.
  if (focusIfUnreadable && graphView.scale < 0.44) {
    const node = nodes.find(item => item.id === selectedId);
    if (node) {
      graphView.scale = Math.min(1, Math.max(1, viewportW - padding * 2) / nodeWidth(node),
        Math.max(1, viewportH - padding * 2) / displayNodeHeight(node));
      focusNodeInView(node.id);
    }
  }
}

/**
 * Renders once for a screenshot: give the canvas the whole window and fit the graph into it.
 *
 * Padding is tighter than the interactive default because the capture is cropped to the viewport,
 * so every unused pixel is wasted space in the chat.
 */
async function enterSnapshotMode() {
  document.body.classList.add("snapshotMode");
  await waitNextFrame(2);
  fitGraphToViewport(28, { minScale: 0.12 });
  await waitNextFrame(2);
  document.title = "task-tree-snapshot-ready";
  window.__taskTreeSnapshotReady = true;
}

function applyGraphTransform() {
  els.graphCanvas.style.transform = `translate(${graphView.x}px, ${graphView.y}px) scale(${graphView.scale})`;
  const macro = graphView.scale < 0.72;
  const overview = graphView.scale < 0.44;
  els.graphPane?.classList.toggle("semanticZoomMacro", macro);
  els.graphPane?.classList.toggle("semanticZoomOverview", overview);
  els.graphPane?.style.setProperty("--semantic-title-size", `${clamp(16 / Math.sqrt(graphView.scale), 18, 22)}px`);
  if (els.graphPane) els.graphPane.dataset.zoomLevel = overview ? "宏观" : macro ? "结构" : "细节";
  scheduleCompactNodeMeasure();
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function unique(items) {
  return [...new Set(items)];
}

function parseSelectedSkills(value) {
  return new Set(String(value || "").split(/,\s*/).map((item) => item.trim()).filter(Boolean));
}

function nodeTitle(id) {
  return nodes.find((node) => node.id === id)?.title || id;
}

function isInteractive(target) {
  return Boolean(target.closest("input, textarea, select, button, [data-node-text-field], .connector, .codeLocBox, .codeLocLink, details, summary, a"));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function modelArtifactUrl(destination) {
  const value=String(destination||'');
  if(!value||/[\\\u0000-\u001f]/.test(value)||value.startsWith('//'))return '';
  if(/^https?:\/\/[^\s<>"\u0000-\u001f]+$/i.test(value))return value;
  if(/^[a-z][a-z0-9+.-]*:/i.test(value))return '';
  const parts=value.replace(/^\.\//,'').split('/');
  if(parts.some(part=>part==='..')||parts.slice(1).some(part=>!part))return '';
  return '/api/artifact/'+parts.map(encodeURIComponent).join('/');
}

function renderModelImage(destination,label='图片') {
  const source=/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(destination)
    ?destination:modelArtifactUrl(destination);
  if(!source)return escapeHtml(`![${label}](${destination})`);
  return `<a class="modelImageLink" href="${escapeHtml(source)}" target="_blank" rel="noopener noreferrer"><img class="modelOutputImage" src="${escapeHtml(source)}" alt="${escapeHtml(label)}" loading="lazy" referrerpolicy="no-referrer"></a>`;
}

function resizeModelPreview(event) {
  if(event.data?.type!=='task-tree/artifact-size'||!Number.isFinite(event.data.height))return;
  for(const frame of document.querySelectorAll('iframe.modelOutputFrame')){
    if(frame.contentWindow===event.source){frame.style.height=`${Math.max(120,Math.min(1000,event.data.height))}px`;break;}
  }
}
window.addEventListener('message',resizeModelPreview);

function renderModelHtml(source,{url,label='HTML 预览'}={}) {
  const origin=typeof window!=='undefined'?window.location.origin:'';
  const policy=`default-src 'none'; script-src ${origin} 'unsafe-inline' https: blob:; style-src ${origin} 'unsafe-inline' https:; img-src data: blob: http: https:; font-src data: https:; connect-src 'none'; frame-src 'none'; form-action 'none'`;
  const resizeScript="<script>(()=>{const report=()=>{const range=document.createRange();range.selectNodeContents(document.body);parent.postMessage({type:'task-tree/artifact-size',height:Math.ceil(range.getBoundingClientRect().bottom+16)},'*');};new ResizeObserver(report).observe(document.body);addEventListener('load',report);report();})();</script>";
  const document=`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"><base href="${origin}/api/artifact/"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px/1.5 system-ui;margin:16px;overflow-wrap:anywhere}img,svg,canvas{max-width:100%}</style></head><body>${source}${resizeScript}</body></html>`;
  const location=url?`src="${escapeHtml(url)}"`:`srcdoc="${escapeHtml(document)}"`;
  return `<section class="modelHtmlPreview"><div class="modelPreviewHeader">${escapeHtml(label)}${url?`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">打开</a>`:''}</div><iframe class="modelOutputFrame" title="${escapeHtml(label)}" sandbox="allow-scripts" referrerpolicy="no-referrer" ${location}></iframe></section>`;
}

function renderInlineMarkdown(value, sourceOffset = null) {
  if(sourceOffset!==null){
    let cursor=0;
    const wrap=(html,start,end,atomic=false)=>`<span data-source-start="${start}" data-source-end="${end}"${atomic?' data-source-atomic=""':''}>${html}</span>`;
    return String(value??'').split(/(`[^`\n]+`|\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|!?\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\s]+)\)|\*\*[^*]+\*\*)/g).map(part=>{
      const start=sourceOffset+cursor;cursor+=part.length;if(!part)return '';
      if(part.startsWith('**')&&part.endsWith('**'))return `<strong>${wrap(escapeHtml(part.slice(2,-2)),start+2,start+part.length-2)}</strong>`;
      if(part.startsWith('`')&&part.endsWith('`'))return `<code>${wrap(escapeHtml(part.slice(1,-1)),start+1,start+part.length-1)}</code>`;
      const link=/^\[([^\]\n]*)\]\(/.exec(part);
      if(link){const rendered=renderInlineMarkdown(part);return rendered.replace(/(<a\b[^>]*>)([\s\S]*)(<\/a>)/,(_,open,label,close)=>open+wrap(label,start+1,start+1+link[1].length)+close);}
      if(part.startsWith('$')||part.startsWith('!['))return wrap(renderInlineMarkdown(part),start,start+part.length,true);
      return wrap(escapeHtml(part),start,start+part.length);
    }).join('');
  }
  const input = String(value ?? "");
  const parts = input.split(/(`[^`\n]+`|\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|!?\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\s]+)\))/g);
  return parts.map((part) => {
    if (part.startsWith('`') && part.endsWith('`')) return `<code>${escapeHtml(part.slice(1,-1))}</code>`;
    if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) {
      return renderKatexExpression(part.slice(2, -2), true);
    }
    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
      return renderKatexExpression(part.slice(1, -1), false);
    }
    const link=/^(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/.exec(part);
    if(link){
      const destination=link[3]||link[4];
      if(link[1])return renderModelImage(destination,link[2]);
      const artifact=modelArtifactUrl(destination);
      if(artifact&&!/^https?:/i.test(destination)&&/\.html?$/i.test(destination))return renderModelHtml('',{url:artifact,label:link[2]||'HTML 预览'});
      if(artifact&&/\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(destination))return renderModelImage(destination,link[2]);
      const web=/^https?:\/\/[^\s<>"\u0000-\u001f]+$/i.test(destination);
      const local=!/^[/.]|[:\\\u0000-\u001f]/.test(destination)&&!destination.split('/').some(p=>!p||p==='.'||p==='..');
      if(web||local){
        const href=web?destination:`/api/file?path=${encodeURIComponent(destination)}`;
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link[2])}</a>`;
      }
    }
    return escapeHtml(part)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }).join("");
}

function renderKatexExpression(tex, displayMode) {
  const trimmed = String(tex || "").trim();
  if (!trimmed) return "";
  const katexLib = globalThis.katex;
  if (!katexLib?.renderToString) {
    const wrap = displayMode ? "$$" : "$";
    return `<span class="mathFallback">${escapeHtml(`${wrap}${trimmed}${wrap}`)}</span>`;
  }
  try {
    return katexLib.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: "ignore"
    });
  } catch {
    return `<span class="mathFallback">${escapeHtml(trimmed)}</span>`;
  }
}

function isMarkdownTableRow(line) {
  const trimmed = String(line || "").trim();
  return trimmed.includes("|") && /^\|?.+\|.+$/.test(trimmed);
}

function isMarkdownTableSeparator(line) {
  const trimmed = String(line || "").trim();
  return trimmed.includes("|") && trimmed.includes("-") && /^\|?[\s:|-]+\|[\s|:-]+$/.test(trimmed);
}

function splitMarkdownTableRow(line) {
  return String(line || "").trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function renderMarkdownTableBlock(tableLines, sourceOffsets=null) {
  if (!tableLines.length) return "";
  const cellsHtml=(line,index,tag)=>{
    let cursor=line.startsWith('|')?1:0;
    return splitMarkdownTableRow(line).map(cell=>{
      const start=line.indexOf(cell,cursor);cursor=start+cell.length+1;
      return `<${tag}>${renderInlineMarkdown(cell,sourceOffsets?sourceOffsets[index]+start:null)}</${tag}>`;
    }).join('');
  };
  let bodyLines = tableLines.slice(1);
  if (bodyLines[0] && isMarkdownTableSeparator(bodyLines[0])) bodyLines = bodyLines.slice(1);
  const head = `<thead><tr>${cellsHtml(tableLines[0],0,"th")}</tr></thead>`;
  const body = bodyLines.map((row,i) => {
    return `<tr>${cellsHtml(row,tableLines.length-bodyLines.length+i,"td")}</tr>`;
  }).join("");
  return `<table class="mdTable">${head}<tbody>${body}</tbody></table>`;
}

function renderMarkdownLite(value, {sourceMap=false}={}) {
  const original=String(value||'');
  const text=original.replace(/\r\n/g,'\n');
  if(/^\s*(?:<!doctype\s+html\b|<(?:html|svg|div|section|article|main|style|h[1-6]|figure|img|table)\b)/i.test(text))return renderModelHtml(text);
  const lines=text.split('\n');
  let position=0;const offsets=original.split('\n').map(line=>{const start=position;position+=line.length+1;return start;});
  const inline=(value,at=0)=>renderInlineMarkdown(value,sourceMap?offsets[index]+at:null);
  const html = [];
  let listOpen = false;
  let orderedOpen = false;
  let codeOpen = false;
  let index = 0;
  function closeList() {
    if (!listOpen) return;
    html.push("</ul>");
    listOpen = false;
  }
  function closeOrderedList() {
    if (!orderedOpen) return;
    html.push("</ol>");
    orderedOpen = false;
  }
  function closeAllLists() {
    closeList();
    closeOrderedList();
  }
  while (index < lines.length) {
    const line = lines[index];
    if (!codeOpen && line.trim() === '$$') {
      const end = lines.findIndex((item, i) => i > index && item.trim() === '$$');
      if (end >= 0) {
        closeAllLists();
        const math=renderKatexExpression(lines.slice(index + 1, end).join('\n'), true);
        html.push(sourceMap?`<span data-source-start="${offsets[index]}" data-source-end="${offsets[end]+lines[end].length}" data-source-atomic> ${math}</span>`:math);
        index = end + 1;
        continue;
      }
    }
    if(!codeOpen&&/^\s*```(?:html|htm|svg)\s*$/i.test(line)){
      const end=lines.findIndex((item,i)=>i>index&&/^\s*```\s*$/.test(item));
      if(end>=0){closeAllLists();html.push(renderModelHtml(lines.slice(index+1,end).join('\n')));index=end+1;continue;}
    }
    if (/^\s*```/.test(line)) {
      closeAllLists();
      html.push(codeOpen ? "</code></pre>" : "<pre><code>");
      codeOpen = !codeOpen;
      index += 1;
      continue;
    }
    if (codeOpen) {
      html.push(sourceMap?`<span data-source-start="${offsets[index]}" data-source-end="${offsets[index]+line.length+1}">${escapeHtml(line)}\n</span>`:`${escapeHtml(line)}\n`);
      index += 1;
      continue;
    }
    if (isMarkdownTableRow(line)) {
      const tableStart=index;const tableLines = [];
      while (index < lines.length && isMarkdownTableRow(lines[index])) {
        tableLines.push(lines[index]);
        index += 1;
      }
      closeAllLists();
      if (tableLines.length >= 2) {
        html.push(renderMarkdownTableBlock(tableLines,sourceMap?offsets.slice(tableStart,index):null));
      } else if (tableLines[0]) {
        html.push(`<p>${renderInlineMarkdown(tableLines[0],sourceMap?offsets[tableStart]:null)}</p>`);
      }
      continue;
    }
    if (!line.trim()) {
      closeAllLists();
      index += 1;
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeAllLists();
      const level = Math.min(6, heading[1].length + 3);
      html.push(`<h${level}>${inline(heading[2],line.length-heading[2].length)}</h${level}>`);
      index += 1;
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      closeOrderedList();
      if (!listOpen) {
        html.push("<ul>");
        listOpen = true;
      }
      html.push(`<li>${inline(bullet[1],line.length-bullet[1].length)}</li>`);
      index += 1;
      continue;
    }
    const ordered = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ordered) {
      closeList();
      if (!orderedOpen) {
        html.push("<ol>");
        orderedOpen = true;
      }
      html.push(`<li>${inline(ordered[1],line.length-ordered[1].length)}</li>`);
      index += 1;
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      closeAllLists();
      html.push(`<blockquote>${inline(quote[1],line.length-quote[1].length)}</blockquote>`);
      index += 1;
      continue;
    }
    closeAllLists();
    html.push(`<p>${inline(line)}</p>`);
    index += 1;
  }
  closeAllLists();
  if (codeOpen) html.push("</code></pre>");
  return html.join("");
}

function clampLeftPaneWidth(value) {
  const maxByViewport = Math.max(LEFT_PANE_MIN_WIDTH, Math.floor(window.innerWidth * 0.62));
  return clamp(value, LEFT_PANE_MIN_WIDTH, Math.min(LEFT_PANE_MAX_WIDTH, maxByViewport));
}

function readStoredLeftPaneWidth() {
  try {
    const raw = Number(localStorage.getItem(LEFT_PANE_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw > 0 ? clampLeftPaneWidth(raw) : null;
  } catch {
    return null;
  }
}

function applyLeftPaneWidth() {
  if (!els.layoutMain) return;
  if (leftPaneCollapsed) {
    els.layoutMain.style.setProperty("--left-pane-width", "0px");
    return;
  }
  const width = leftPaneWidth ?? readStoredLeftPaneWidth();
  if (width) {
    els.layoutMain.style.setProperty("--left-pane-width", `${width}px`);
  } else {
    els.layoutMain.style.removeProperty("--left-pane-width");
  }
}

function persistLeftPaneWidth() {
  if (!leftPaneWidth) return;
  try {
    localStorage.setItem(LEFT_PANE_WIDTH_STORAGE_KEY, String(Math.round(leftPaneWidth)));
  } catch {
    // ignore storage errors
  }
}

function wireLeftPaneResize() {
  const handle = els.leftPaneResizeHandle;
  if (!handle || !els.layoutMain) return;
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || leftPaneCollapsed) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const layoutRect = els.layoutMain.getBoundingClientRect();
    els.layoutMain.classList.add("is-resizing-panes");
    function move(moveEvent) {
      const next = clampLeftPaneWidth(moveEvent.clientX - layoutRect.left - 12);
      leftPaneWidth = next;
      applyLeftPaneWidth();
    }
    function up() {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      els.layoutMain.classList.remove("is-resizing-panes");
      persistLeftPaneWidth();
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
}

function applyPaneCollapseState() {
  els.layoutMain?.classList.toggle("is-left-pane-collapsed", leftPaneCollapsed);
  els.layoutMain?.classList.toggle("is-right-pane-collapsed", rightPaneCollapsed);
  document.querySelector(".knowledgePane")?.setAttribute("aria-hidden", leftPaneCollapsed ? "true" : "false");
  document.querySelector(".versionPane")?.setAttribute("aria-hidden", rightPaneCollapsed ? "true" : "false");
  applyLeftPaneWidth();
  if (els.toggleLeftPaneBtn) {
    const chevron = els.toggleLeftPaneBtn.querySelector(".workspaceSummaryChevron");
    if (chevron) chevron.textContent = leftPaneCollapsed ? "›" : "‹";
    els.toggleLeftPaneBtn.title = leftPaneCollapsed ? "展开知识库" : "收起知识库";
    els.toggleLeftPaneBtn.setAttribute("aria-expanded", leftPaneCollapsed ? "false" : "true");
  }
  if (els.toggleRightPaneBtn) {
    const chevron = els.toggleRightPaneBtn.querySelector(".workspaceSummaryChevron");
    if (chevron) chevron.textContent = rightPaneCollapsed ? "‹" : "›";
    els.toggleRightPaneBtn.title = rightPaneCollapsed ? "展开版本树" : "收起版本树";
    els.toggleRightPaneBtn.setAttribute("aria-expanded", rightPaneCollapsed ? "false" : "true");
  }
  syncPaneSummaryBar();
  try {
    localStorage.setItem(LEFT_PANE_COLLAPSED_STORAGE_KEY, leftPaneCollapsed ? "1" : "0");
    localStorage.setItem(RIGHT_PANE_COLLAPSED_STORAGE_KEY, rightPaneCollapsed ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function syncPaneSummaryBar() {
  const knowledgeSummary = knowledgeLoading
    ? "处理中"
    : knowledgeError
      ? "出错"
      : !knowledgeConfig && !knowledgeIndex
        ? "未配置"
        : knowledgeIndex?.totalChunks
          ? `${knowledgeIndex.totalChunks} 块`
          : "索引为空";
  const versionState = String(els.versionState?.textContent || "");
  const versionSummary = /失败|出错/.test(versionState)
    ? "读取失败"
    : versions.length
      ? `${versions.length} 条`
      : "无历史";

  if (els.knowledgePaneSummary) els.knowledgePaneSummary.textContent = knowledgeSummary;
  if (els.versionPaneSummary) els.versionPaneSummary.textContent = versionSummary;
  if (els.toggleLeftPaneBtn) {
    els.toggleLeftPaneBtn.classList.toggle("is-open", !leftPaneCollapsed);
    els.toggleLeftPaneBtn.setAttribute("aria-label", `${leftPaneCollapsed ? "展开" : "收起"}知识库，${knowledgeSummary}`);
  }
  if (els.toggleRightPaneBtn) {
    els.toggleRightPaneBtn.classList.toggle("is-open", !rightPaneCollapsed);
    els.toggleRightPaneBtn.setAttribute("aria-label", `${rightPaneCollapsed ? "展开" : "收起"}版本树，${versionSummary}`);
  }
}

function initPaneCollapseState() {
  try {
    const stored = (key) => localStorage.getItem(key);
    leftPaneCollapsed = stored(LEFT_PANE_COLLAPSED_STORAGE_KEY) !== "0";
    rightPaneCollapsed = stored(RIGHT_PANE_COLLAPSED_STORAGE_KEY) !== "0";
    leftPaneWidth = readStoredLeftPaneWidth();
  } catch {
    leftPaneCollapsed = true;
    rightPaneCollapsed = true;
    leftPaneWidth = null;
  }
  applyPaneCollapseState();
  wireLeftPaneResize();
  wireKnowledgeHistoryPanel();
  if (!offlineMode) {
    loadKnowledgeHistory().then(() => renderKnowledgePanel()).catch(() => renderKnowledgePanel());
    loadModelNodeConversations().catch(() => {});
  }
}

function toggleLeftPane() {
  leftPaneCollapsed = !leftPaneCollapsed;
  applyPaneCollapseState();
}

function toggleRightPane() {
  rightPaneCollapsed = !rightPaneCollapsed;
  applyPaneCollapseState();
}

function applyChainDockCollapseState({ persist = true } = {}) {
  els.chainDock?.classList.toggle("is-collapsed", chainDockCollapsed);
  if (els.toggleChainDockBtn) {
    els.toggleChainDockBtn.textContent = chainDockCollapsed ? "⌃ 执行链" : "⌄ 执行链";
    els.toggleChainDockBtn.title = chainDockCollapsed ? "展开执行链" : "收起执行链";
    els.toggleChainDockBtn.setAttribute("aria-expanded", chainDockCollapsed ? "false" : "true");
  }
  if (persist) {
    try {
      localStorage.setItem(CHAIN_DOCK_COLLAPSED_STORAGE_KEY, chainDockCollapsed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }
}

function initChainDockCollapseState() {
  try {
    chainDockCollapsed = localStorage.getItem(CHAIN_DOCK_COLLAPSED_STORAGE_KEY) !== "0";
  } catch {
    chainDockCollapsed = true;
  }
  applyChainDockCollapseState({ persist: false });
}

function toggleChainDock() {
  chainDockCollapsed = !chainDockCollapsed;
  applyChainDockCollapseState();
}

function attr(value) {
  return escapeHtml(value || "").replaceAll("'", "&#39;");
}

els.addChildBtn.addEventListener("click", () => addNodeNear());
els.nodeCardCompactBtn?.addEventListener("click", () => toggleNodeCardCompact());
els.projectOverviewBtn?.addEventListener("click", () => openProjectOverview());
let treeReadingView;
document.querySelector('#treeReadingBtn')?.addEventListener('click',async()=>{
  try {
    if(!treeReadingView){const {createReadingView}=await import(moduleUrl('/reading-view.js'));treeReadingView=createReadingView({renderMarkdown:renderMarkdownLite,readOnly:offlineMode});}
    await treeReadingView.open({treeId:viewTreeId});
  }catch(error){setSaveState(`讲解读取失败：${error.message}`);}
});
els.focusLensOpenBtn?.addEventListener("click", () => {
  if (focusLensOpen && !els.focusLens?.hidden) {
    closeFocusLens({ locate: true });
    return;
  }
  const targetId = focusLensId || selectedId || nextFocusId || currentFocusId || "ROOT";
  setGraphView("tree");
  openFocusLens(targetId);
});
els.projectOverviewClose?.addEventListener("click", () => els.projectOverviewDialog?.close());
els.projectOverviewDialog?.addEventListener("click", (event) => {
  if (event.target === els.projectOverviewDialog) els.projectOverviewDialog.close();
});
els.projectOverviewBody?.addEventListener("click", (event) => {
  const setNext = event.target.closest("[data-overview-set-next]");
  if (setNext) {
    setProjectOverviewNext(setNext.getAttribute("data-overview-set-next"));
    return;
  }
  const locate = event.target.closest("[data-overview-locate]");
  if (locate) focusProjectOverviewNode(locate.getAttribute("data-overview-locate"));
});
els.layoutTreeBtn.addEventListener("click", () => layoutAsTree());
els.nodesLayer?.addEventListener("toggle", (event) => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.classList.contains("nodeCardDetails")) return;
  if (!els.nodesLayer.contains(details)) return;
  const nodeId = details.getAttribute("data-node-details");
  if (!nodeId) return;
  if (details.open) nodeDetailsOpenIds.add(nodeId);
  else nodeDetailsOpenIds.delete(nodeId);
  const node = nodes.find((item) => item.id === nodeId);
  const cardEl = details.closest(".graphNode");
  if (node && cardEl) {
    cardEl.style.height = `${displayNodeHeight(node)}px`;
    renderEdges();
  }
}, true);
document.addEventListener('toggle',event=>{
  const details=event.target;
  if(!(details instanceof HTMLDetailsElement)||!details.dataset.taskDetail)return;
  const key=nodeTaskDetailKey(details.dataset.taskDetail);
  if(details.open){nodeTaskDetailOpen.add(key);void refreshNodeTaskDetail(details);}
  else nodeTaskDetailOpen.delete(key);
},true);
document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-task-detail-retry]');
  if(!button)return;
  event.stopPropagation();const details=button.closest('[data-task-detail]');
  nodeTaskDetailCache.delete(nodeTaskDetailKey(details.dataset.taskDetail));
  details.querySelector('.nodeTaskDetailBody').innerHTML=nodeTaskDetailBody(details.dataset.taskDetail);
  void refreshNodeTaskDetail(details);
});
els.edges?.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element) || !target.matches(".edgeHub")) return;
  const edgeId = target.getAttribute("data-edge-hub");
  if (!edgeId) return;
  event.stopPropagation();
  toggleEdgeLabel(edgeId);
});
els.edges?.addEventListener("pointerdown", (event) => {
  if (event.target instanceof Element && event.target.matches(".edgeHub")) {
    event.stopPropagation();
  }
});
els.fitViewBtn?.addEventListener("click", () => scheduleFitGraphToViewport());
els.embedExpandBtn?.addEventListener("click", () => { toggleChatDisplayMode().catch(() => {}); });
els.saveBtn.addEventListener("click", () => {
  pendingSaveReason = pendingSaveReason || "将手动保存图谱修改";
  pendingSaveBackup = workspaceMode === 'subtree';
  saveTree().catch((error) => setSaveState(error.message));
});
els.reloadBtn.addEventListener("click", () => loadTree({ fitView: true }).catch((error) => setSaveState(error.message)));
els.treeSelect?.addEventListener("change", () => {
  switchViewedTree(els.treeSelect.value).catch((error) => {
    setSaveState(error.message);
    renderTreeSwitcher();
  });
});
// Native selects snapshot options while the menu is open. Revalidate when it
// gains focus and keep polling while focused so a warm page replaces stale
// runtime-branch entries as soon as that native menu closes.
els.treeSelect?.addEventListener('focus', () => { refreshTreeChoices().catch(()=>{}); });
els.createTreeQuickBtn?.addEventListener("click", () => createIndependentTree().catch((error) => setSaveState(error.message)));
els.createTreeBtn?.addEventListener("click", () => createIndependentTree().catch((error) => setSaveState(error.message)));
els.setActiveMethodBtn?.addEventListener("click", () => setViewedTreeAsActiveMethod().catch((error) => setSaveState(error.message)));
els.filePreviewClose?.addEventListener("click", () => els.filePreviewDialog?.close());
els.filePreviewDialog?.addEventListener("click", (event) => {
  if (event.target === els.filePreviewDialog) els.filePreviewDialog.close();
});
els.directRunDialogClose?.addEventListener("click", () => {
  els.directRunDialog?.close();
});
function syncDirectRunHistoryEntry() {
  if (els.directRunReopenBtn) els.directRunReopenBtn.hidden = offlineMode || snapshotMode || Boolean(els.directRunDialog?.open);
}
els.directRunDialog?.addEventListener('close', syncDirectRunHistoryEntry);
syncDirectRunHistoryEntry();
els.directRunReopenBtn?.addEventListener("click", () => {
  renderDirectRunDialog();
  els.directRunDialog?.showModal();
  syncDirectRunHistoryEntry();
  // Reopening retries recovery after a failed startup without dropping cached history.
  restoreDirectRunConversations().catch(error => setSaveState(`对话恢复失败：${error.message}`));
});
els.directRunExpandBtn?.addEventListener("click", () => {
  directRunDialogExpanded = !directRunDialogExpanded;
  els.directRunDialog?.classList.toggle("is-expanded", directRunDialogExpanded);
  els.directRunExpandBtn.textContent = directRunDialogExpanded ? "⛶" : "⛶";
});
els.directRunConversationSelect?.addEventListener("change", () => {
  selectDirectRunConversation(els.directRunConversationSelect.value).catch(error=>setSaveState(`切换对话失败：${error.message}`));
});
els.directRunPrevBtn?.addEventListener("click", () => selectAdjacentDirectRun(-1));
els.directRunNextBtn?.addEventListener("click", () => selectAdjacentDirectRun(1));
els.directRunDeleteBtn?.addEventListener("click", () => {
  deleteDirectRunConversation().catch((error) => setSaveState(`删除节点对话失败：${error.message}`));
});
els.directRunStopBtn?.addEventListener('click', () => stopDirectRun().catch(error => setSaveState(`停止失败：${error.message}`)));
els.directRunExportBtn?.addEventListener('click', () => exportDirectRun().catch(error => setSaveState(`导出失败：${error.message}`)));
els.directRunCancelEditBtn?.addEventListener('click', () => { cancelDirectRunEdit(); renderDirectRunDialog(); });
els.directRunTranscript?.addEventListener('click', event => {
  const button = event.target.closest('[data-direct-run-edit]');
  if (!button || button.disabled) return;
  const run = directRunStates.get(activeDirectRunId);
  const index = Number(button.dataset.directRunEdit), message = run?.messages?.[index];
  if (!message || message.role !== 'user' || isDirectRunBusy(run)) return;
  cancelDirectRunEdit();
  directRunEditing = { runId: run.id, nodeKey: directRunNodeKey(run), messageIndex: index, previousDraft: els.directRunMessageInput.value };
  els.directRunMessageInput.value = message.content;
  renderDirectRunDialog(); els.directRunMessageInput.focus();
});
els.directRunTranscript?.addEventListener("scroll", () => {
  if (directRunTranscriptRendering) return;
  const transcript = els.directRunTranscript;
  directRunTranscriptFollowOutput = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 32;
});
document.addEventListener("keydown", (event) => {
  if (!els.directRunDialog?.open || !["ArrowLeft", "ArrowRight"].includes(event.key) || event.isComposing) return;
  const target = event.target;
  if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']")) return;
  event.preventDefault();
  selectAdjacentDirectRun(event.key === "ArrowLeft" ? -1 : 1);
});
els.directRunComposer?.addEventListener("submit", (event) => {
  event.preventDefault();
  continueDirectRun().catch((error) => setSaveState(`继续对话失败：${error.message}`));
});
const directRunAttachmentDrafts = new Map();
const directRunSubmittingNodes = new Set();
const directRunEnqueueRequests = new Map();
let directRunEditing = null;
const directRunActionNotices = new Map();
const directRunStoppingNodes = new Set();
const directRunExportingNodes = new Set();
const directRunTextDrafts = new Map();
let directRunDraftProjectRoot = '';
let directRunDraftRestorePromise;
let directRunDraftSaveTimer;
let directRunComposerNodeKey = '';
const directRunDirtyDrafts = new Set();
function directRunDraftStorageKey() { return `taskTree.nodeDrafts:${directRunDraftProjectRoot}`; }
function cacheDirectRunDrafts() {
  if(!directRunDraftProjectRoot)return;
  try {localStorage.setItem(directRunDraftStorageKey(),JSON.stringify([...directRunTextDrafts.values()]));}
  catch(error){setSaveState(`草稿浏览器备份失败，正在保存到项目：${error.message}`);}
}
async function flushDirectRunDrafts({keepalive=false}={}) {
  const pending=[...directRunDirtyDrafts].map(key=>[key,directRunTextDrafts.get(key)]);
  await Promise.all(pending.map(async([key,draft])=>{
    if(!draft)return;
    try {
      const response=await fetch('/api/codex/drafts',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(draft),keepalive});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||`HTTP ${response.status}`);
      if(directRunTextDrafts.get(key)===draft)directRunDirtyDrafts.delete(key);
    } catch(error){setSaveState(`草稿尚未保存到项目，浏览器副本保留：${error.message}`);}
  }));
}
function saveDirectRunDraft(run,text=els.directRunMessageInput.value) {
  if(!run||directRunEditing||window.chatQueue?.isEditing?.(document.getElementById('directRunQueue')))return;
  const key=directRunNodeKey(run),previous=directRunTextDrafts.get(key);
  const attachments=attachmentDrafts(run).filter(d=>d.status==='ready').map(d=>d.attachment);
  const draft={treeId:run.treeId,nodeId:run.nodeId,text,attachments,updatedAt:Math.max(Date.now(),(previous?.updatedAt||0)+1)};
  directRunTextDrafts.set(key,draft);directRunDirtyDrafts.add(key);cacheDirectRunDrafts();
  clearTimeout(directRunDraftSaveTimer);
  directRunDraftSaveTimer=setTimeout(()=>{void flushDirectRunDrafts();},300);
}
function syncDirectRunComposerDraft(run) {
  if(directRunEditing||window.chatQueue?.isEditing?.(document.getElementById('directRunQueue')))return;
  const key=run?directRunNodeKey(run):'';
  if(directRunComposerNodeKey===key)return;
  directRunComposerNodeKey=key;
  els.directRunMessageInput.value=directRunTextDrafts.get(key)?.text||'';
}
async function restoreDirectRunDrafts() {
  if(directRunDraftRestorePromise)return directRunDraftRestorePromise;
  directRunDraftRestorePromise=(async()=>{
    const project=await fetch('/api/project');if(!project.ok)throw new Error(`HTTP ${project.status}`);
    directRunDraftProjectRoot=(await project.json()).root;
    let cached=[];
    try {cached=JSON.parse(localStorage.getItem(directRunDraftStorageKey())||'[]');}catch{}
    for(const draft of cached) {
      const key=directRunNodeKey(draft),existing=directRunTextDrafts.get(key);
      if(!existing||draft.updatedAt>existing.updatedAt){directRunTextDrafts.set(key,draft);directRunDirtyDrafts.add(key);}
    }
    try {
      const response=await fetch('/api/codex/drafts');if(!response.ok)throw new Error(`HTTP ${response.status}`);
      for(const draft of (await response.json()).drafts||[]){
        const key=directRunNodeKey(draft),existing=directRunTextDrafts.get(key);
        if(!existing||draft.updatedAt>=existing.updatedAt){directRunTextDrafts.set(key,draft);directRunDirtyDrafts.delete(key);}
      }
    }catch(error){setSaveState(`项目草稿加载失败，保留浏览器副本：${error.message}`);}
    for(const [key,draft]of directRunTextDrafts){
      if(draft.attachments?.length&&!directRunAttachmentDrafts.has(key))directRunAttachmentDrafts.set(key,draft.attachments.map(ref=>({id:crypto.randomUUID(),name:ref.name,status:'ready',attachment:ref})));
      if((draft.text||draft.attachments?.length)&&![...directRunStates.values()].some(r=>directRunNodeKey(r)===key)) {
        const id=`draft-${crypto.randomUUID()}`;directRunStates.set(id,{id,treeId:draft.treeId,nodeId:draft.nodeId,status:'draft',messages:[],createdAt:new Date(draft.updatedAt).toISOString()});
      }
    }
    cacheDirectRunDrafts();void flushDirectRunDrafts();directRunComposerNodeKey='';
  })().catch(error=>{directRunDraftRestorePromise=null;throw error;});
  return directRunDraftRestorePromise;
}
els.directRunMessageInput?.addEventListener('input',()=>saveDirectRunDraft(directRunStates.get(activeDirectRunId)));
window.addEventListener('pagehide',()=>{cacheDirectRunDrafts();void flushDirectRunDrafts({keepalive:true});});
function cancelDirectRunEdit() {
  if (!directRunEditing) return;
  els.directRunMessageInput.value = directRunEditing.previousDraft;
  directRunEditing = null;
}
const directRunMaterialSelection = new Map();
const nodeMaterialPending = new Set();
const nodeMaterialPendingCounts = new Map();
const nodeMaterialSaveWaiters = new Map();
const nodeMaterialSaveErrors = new Map();
const nodeExecutionRequests = new Set();
const nodeEditorMaterialStates = new Map();
let materialView = null;
function beginNodeMaterialSave(scope) {
  const key = directRunNodeKey(scope);
  if (!nodeMaterialPending.has(key)) nodeMaterialSaveErrors.delete(key);
  nodeMaterialPendingCounts.set(key, (nodeMaterialPendingCounts.get(key) || 0) + 1);
  nodeMaterialPending.add(key);
}
function endNodeMaterialSave(scope, error = '') {
  const key = directRunNodeKey(scope), count = (nodeMaterialPendingCounts.get(key) || 1) - 1;
  if (error) nodeMaterialSaveErrors.set(key, [nodeMaterialSaveErrors.get(key), error].filter(Boolean).join('\n'));
  if (count) nodeMaterialPendingCounts.set(key, count);
  else {
    nodeMaterialPendingCounts.delete(key); nodeMaterialPending.delete(key);
    const failure = nodeMaterialSaveErrors.get(key);
    const waiters = nodeMaterialSaveWaiters.get(key) || [];
    nodeMaterialSaveWaiters.delete(key); nodeMaterialSaveErrors.delete(key);
    for (const waiter of waiters) failure ? waiter.reject(new Error(`节点资料保存失败：${failure}`)) : waiter.resolve();
  }
}
async function waitForNodeMaterialSave(scope) {
  const key = directRunNodeKey(scope);
  while (nodeMaterialPending.has(key)) {
    await new Promise((resolve, reject) => {
      const waiters = nodeMaterialSaveWaiters.get(key) || [];
      waiters.push({ resolve, reject }); nodeMaterialSaveWaiters.set(key, waiters);
    });
  }
}
function nodeEditorMaterialState(scope) {
  const key = directRunNodeKey(scope);
  if (!nodeEditorMaterialStates.has(key)) nodeEditorMaterialStates.set(key, { materials: [], status: '', loaded: false, loading: false, revision: 0 });
  return nodeEditorMaterialStates.get(key);
}
function nodeEditorMaterialBox(nodeId) {
  return `<span class="nodeEditorMaterials" data-material-tree="${attr(viewTreeId)}" data-material-node="${attr(nodeId)}">
    <span class="nodeEditorMaterialHint">拖入文件或粘贴图片，直接加入节点资料 <button type="button" data-editor-material-manage="${attr(nodeId)}">管理</button></span>
    <span class="nodeEditorMaterialFiles"></span><span class="nodeEditorMaterialStatus" role="status" aria-live="polite"></span></span>`;
}
function renderInlineNodeMaterials(scope) {
  const state = nodeEditorMaterialState(scope);
  for (const box of document.querySelectorAll('.nodeEditorMaterials')) {
    if (box.dataset.materialTree !== scope.treeId || box.dataset.materialNode !== scope.nodeId) continue;
    box.querySelector('.nodeEditorMaterialFiles').innerHTML = state.materials.map(ref => `<a class="nodeEditorMaterial${ref.enabled ? '' : ' is-disabled'}" href="${attr(ref.url)}" target="_blank" rel="noopener" title="${attr(ref.name)}${ref.enabled ? ' · 执行时使用' : ' · 未勾选'}">${ref.kind === 'image' ? `<img src="${attr(ref.url)}" alt="${attr(ref.name)}">` : '<span aria-hidden="true">▤</span>'}<span>${escapeHtml(ref.name)}</span>${ref.enabled ? '' : '<small>未勾选</small>'}</a>`).join('');
    box.querySelector('.nodeEditorMaterialStatus').textContent = state.status;
  }
}
async function refreshInlineNodeMaterials(scope) {
  const state = nodeEditorMaterialState(scope), revision = ++state.revision;
  state.loading = true;
  try {
    const materials = await materialRequest(scope);
    if (revision === state.revision) { state.materials = materials; state.loaded = true; }
    return true;
  } catch (error) { if (revision === state.revision) state.status = error.message; return false; }
  finally { if (revision === state.revision) state.loading = false; renderInlineNodeMaterials(scope); }
}
function refreshVisibleNodeMaterials() {
  if (offlineMode) return;
  const seen = new Set();
  for (const box of document.querySelectorAll('.nodeEditorMaterials')) {
    const scope = { treeId: box.dataset.materialTree, nodeId: box.dataset.materialNode }, key = directRunNodeKey(scope);
    if (seen.has(key)) continue; seen.add(key);
    const state = nodeEditorMaterialState(scope);
    renderInlineNodeMaterials(scope);
    if (!state.loaded && !state.loading) void refreshInlineNodeMaterials(scope);
  }
}
// Prefer clipboard bytes. A literal file path is used only when no File is available.
// Mixed prose and remote URLs stay ordinary editable text, not import requests.
function attachmentTransfer(data) {
  if (!data) return { files: [], paths: [] };
  const files = [...(data.files || [])];
  if (!files.length) files.push(...[...(data.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean));
  if (files.length) return { files, paths: [] };
  const uriList = data.getData('text/uri-list');
  const lines = (uriList || data.getData('text/plain')).split(/\r?\n/).map(line => line.trim()).filter(line => line && !(uriList && line.startsWith('#')));
  const paths = lines.map(line => {
    if ((line[0] === '"' || line[0] === "'") && line.at(-1) === line[0]) line = line.slice(1, -1);
    if (line.startsWith('file://')) {
      try { const url = new URL(line); if (url.host && url.host !== 'localhost') return ''; line = decodeURIComponent(url.pathname); } catch { return ''; }
    }
    return line.replace(/\\([ '\\])/g, '$1');
  });
  const isPath = file => /^(?:\/(?!\/)|[a-z]:[\\/])/i.test(file) && !/[\r\n\0]/.test(file) && /\.(?:png|jpe?g|webp|pdf|docx?|rtf|txt|md|csv|json|ya?ml|log|js|ts|py|go|html|css|xml)$/i.test(file);
  return { files: [], paths: paths.length && paths.every(isPath) ? [...new Set(paths)] : [] };
}
async function importNodeAttachment(scope, filePath) {
  const response = await fetch(`/api/chat/attachments/import?${materialQuery(scope)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: filePath }) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload.attachment;
}
async function addEditorNodeMaterials(scope, transfer) {
  const state = nodeEditorMaterialState(scope);
  beginNodeMaterialSave(scope); state.status = '正在保存资料…'; renderInlineNodeMaterials(scope);
  const errors = [];
  try {
    await Promise.all([
      ...transfer.files.map(file => ({ name: file.name, save: () => uploadNodeAttachment(scope, file) })),
      ...transfer.paths.map(file => ({ name: file.split(/[\\/]/).at(-1), save: () => importNodeAttachment(scope, file) }))
    ].map(async item => {
      try { const ref = await item.save(); await materialRequest(scope, 'POST', { id: ref.id }); }
      catch (error) { errors.push(`${item.name}：${error.message}`); }
    }));
    if (!await refreshInlineNodeMaterials(scope)) errors.push(`资料列表读取失败：${state.status}`);
  } finally {
    endNodeMaterialSave(scope, errors.join('\n'));
    state.status = errors.join('\n') || (nodeMaterialPending.has(directRunNodeKey(scope)) ? '正在保存资料…' : '资料已保存，执行时自动使用。');
    renderInlineNodeMaterials(scope); renderDirectRunDialog();
    if (materialView?.treeId === scope.treeId && materialView.nodeId === scope.nodeId) { materialView.materials = state.materials; renderNodeMaterials(materialView); }
  }
}
function editorMaterialScope(target) {
  const nodeId = target.closest('[data-node-editor-id]')?.dataset.nodeEditorId || target.closest('.graphNode[data-node-id]')?.dataset.nodeId;
  return nodeId ? { treeId: viewTreeId, nodeId } : null;
}
document.addEventListener('dragover', event => {
  if (editorMaterialScope(event.target) && (event.dataTransfer?.types.includes('Files') || event.dataTransfer?.types.includes('text/uri-list') || attachmentTransfer(event.dataTransfer).paths.length)) {
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
  }
});
for (const type of ['drop', 'paste']) document.addEventListener(type, event => {
  if (event.defaultPrevented || (type === 'paste' && !event.target.closest('.nextIdeaInput, [data-focus-lens-next-idea]'))) return;
  const scope = editorMaterialScope(event.target); if (!scope) return;
  const transfer = attachmentTransfer(type === 'paste' ? event.clipboardData : event.dataTransfer);
  if (!transfer.files.length && !transfer.paths.length) return;
  event.preventDefault(); event.stopPropagation();
  void addEditorNodeMaterials(scope, transfer);
});
document.addEventListener('click', event => {
  const button = event.target.closest('[data-editor-material-manage]');
  if (button) { event.stopPropagation(); void openNodeMaterials(button.dataset.editorMaterialManage); }
});
function materialQuery(scope) { return new URLSearchParams({ treeId: scope.treeId, nodeId: scope.nodeId }); }
async function materialRequest(scope, method = 'GET', body) {
  const response = await fetch(`/api/node/materials?${materialQuery(scope)}`, { method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload.materials;
}
async function uploadNodeAttachment(scope, file) {
  if (file.size > 20 * 1024 * 1024) throw new Error('超过 20 MiB，不会截断文件');
  const query = materialQuery(scope); query.set('name', file.name);
  const response = await fetch(`/api/chat/attachments?${query}`, { method: 'POST', body: file });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload.attachment;
}
function renderNodeMaterials(view) {
  if (materialView !== view) return;
  els.nodeMaterialsStatus.textContent = view.status || '';
  els.nodeMaterialsAdd.disabled = view.busy;
  els.nodeMaterialsList.innerHTML = (view.materials || []).map(item => `<article class="nodeMaterial" data-material-id="${attr(item.id)}">
    <a href="${attr(item.url)}" target="_blank" rel="noopener">${item.kind === 'image' ? `<img src="${attr(item.url)}" alt="${attr(item.name)}">` : '<span aria-hidden="true">▤</span>'}<span>${escapeHtml(item.name)}</span></a>
    <label><input type="checkbox" data-material-select="${attr(item.id)}" ${item.enabled ? 'checked' : ''} ${view.busy ? 'disabled' : ''}>执行时使用</label>
    ${item.warning ? `<small>${escapeHtml(item.warning)}</small>` : ''}
    <div><button type="button" data-material-chat="${attr(item.id)}" ${view.busy ? 'disabled' : ''}>加入本次对话</button><button type="button" data-material-remove="${attr(item.id)}" ${view.busy ? 'disabled' : ''}>移除</button></div>
  </article>`).join('') || '<p>此节点还没有资料。添加后可预览、选择或加入对话。</p>';
}
async function openNodeMaterials(nodeId, treeId = viewTreeId) {
  if (materialView?.busy && materialView.nodeId === nodeId && materialView.treeId === treeId) {
    if (!els.nodeMaterialsDialog.open) els.nodeMaterialsDialog.showModal();
    return;
  }
  const view = { nodeId, treeId, materials: [], busy: true, status: '正在读取…' };
  materialView = view;
  els.nodeMaterialsTitle.textContent = `${nodes.find(n => n.id === nodeId)?.title || nodeId} · 资料`;
  if (!els.nodeMaterialsDialog.open) els.nodeMaterialsDialog.showModal();
  renderNodeMaterials(view);
  try { view.materials = await materialRequest(view); view.status = ''; }
  catch (error) { view.status = error.message; }
  finally { view.busy = false; renderNodeMaterials(view); }
}
async function mutateNodeMaterials(view, action) {
  if (view.busy) return;
  view.busy = true; view.status = '正在保存…';
  beginNodeMaterialSave(view); renderNodeMaterials(view);
  let failure = '';
  try { await action(); }
  catch (error) { failure = error.message; view.status = failure; }
  finally { view.busy = false; endNodeMaterialSave(view, failure); renderNodeMaterials(view); renderDirectRunDialog(); await refreshInlineNodeMaterials(view); }
}
async function addNodeMaterials(files) {
  const view = materialView;
  if (!view || !files.length) return;
  await mutateNodeMaterials(view, async () => {
    const errors = [];
    await Promise.all(Array.from(files).map(async file => {
      try { const ref = await uploadNodeAttachment(view, file); await materialRequest(view, 'POST', { id: ref.id }); }
      catch (error) { errors.push(`${file.name}：${error.message}`); }
    }));
    view.materials = await materialRequest(view);
    view.status = errors.join('\n') || '资料已保存，默认勾选用于执行。';
    if (errors.length) throw new Error(errors.join('\n'));
  });
}
function openNodeMaterialChat(view, ref) {
  let run = orderedDirectRuns().find(r => r.treeId === view.treeId && r.nodeId === view.nodeId);
  if (!run) {
    run = { id: `draft-${crypto.randomUUID()}`, treeId: view.treeId, nodeId: view.nodeId, status: 'draft', messages: [], createdAt: new Date().toISOString() };
    directRunStates.set(run.id, run); // Local composer only: no model request or polling.
  }
  const drafts = attachmentDrafts(run);
  if (!drafts.some(d => d.attachment?.id === ref.id)) drafts.push({ id: crypto.randomUUID(), name: ref.name, status: 'ready', attachment: ref });
  activeDirectRunId = run.id;
  els.nodeMaterialsDialog.close();
  if (!els.directRunDialog.open) els.directRunDialog.showModal();
  renderDirectRunDialog(); els.directRunMessageInput.focus();
  saveDirectRunDraft(run);
}
els.nodeMaterialsClose?.addEventListener('click', () => els.nodeMaterialsDialog.close());
els.nodeMaterialsAdd?.addEventListener('click', () => els.nodeMaterialsFileInput.click());
els.nodeMaterialsFileInput?.addEventListener('change', () => {
  const files = [...els.nodeMaterialsFileInput.files]; els.nodeMaterialsFileInput.value = ''; void addNodeMaterials(files);
});
els.nodeMaterialsList?.addEventListener('change', event => {
  const input = event.target.closest('[data-material-select]'), view = materialView;
  if (input && view) void mutateNodeMaterials(view, async () => {
    view.materials = await materialRequest(view, 'PATCH', { id: input.dataset.materialSelect, enabled: input.checked }); view.status = '选择已保存。';
  });
});
els.nodeMaterialsList?.addEventListener('click', event => {
  const view = materialView, chat = event.target.closest('[data-material-chat]'), remove = event.target.closest('[data-material-remove]');
  if (!view || view.busy) return;
  if (chat) openNodeMaterialChat(view, view.materials.find(m => m.id === chat.dataset.materialChat));
  if (remove) void mutateNodeMaterials(view, async () => {
    view.materials = await materialRequest(view, 'DELETE', { id: remove.dataset.materialRemove }); view.status = '已解除节点关联，原文件保留供历史对话使用。';
  });
});
els.nodeMaterialsDialog?.addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }
});
els.nodeMaterialsDialog?.addEventListener('drop', event => {
  if (event.dataTransfer.files.length) { event.preventDefault(); void addNodeMaterials(event.dataTransfer.files); }
});
els.nodeMaterialsDialog?.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items || [])].filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
  if (files.length) { event.preventDefault(); void addNodeMaterials(files); }
});
els.directRunMaterialsBtn?.addEventListener('click', () => {
  const run = directRunStates.get(activeDirectRunId); if (run) void openNodeMaterials(run.nodeId, run.treeId);
});
els.directRunUseMaterials?.addEventListener('change', () => {
  const run = directRunStates.get(activeDirectRunId); if (run) directRunMaterialSelection.set(directRunNodeKey(run), els.directRunUseMaterials.checked);
});
let attachmentRenderSignature = '';
function attachmentDrafts(run) {
  if (!run) return [];
  const key = directRunNodeKey(run);
  if (!directRunAttachmentDrafts.has(key)) directRunAttachmentDrafts.set(key, []);
  return directRunAttachmentDrafts.get(key);
}
function renderAttachmentDrafts() {
  const run = directRunStates.get(activeDirectRunId);
  const drafts = attachmentDrafts(run);
  const signature = JSON.stringify([run && directRunNodeKey(run), drafts]);
  if (signature !== attachmentRenderSignature) {
    els.directRunAttachments.innerHTML = drafts.map(item => `<div class="directRunAttachmentDraft">
      ${item.attachment?.kind === 'image' ? `<img src="${attr(item.attachment.url)}" alt="${attr(item.name)}">` : '<span aria-hidden="true">▤</span>'}
      <span>${escapeHtml(item.name)}<small>${escapeHtml(item.status === 'uploading' ? '上传并解析中…' : item.error || item.attachment?.warning || '已就绪')}</small></span>
      <button type="button" data-remove-attachment="${attr(item.id)}" aria-label="移除 ${attr(item.name)}">×</button></div>`).join('');
    attachmentRenderSignature = signature;
  }
  els.directRunAttachBtn.disabled = !run;
  if(!window.chatQueue?.isEditing?.(document.getElementById('directRunQueue')))els.directRunSendBtn.disabled ||= drafts.some(item => item.status !== 'ready');
}
async function addDirectRunAttachments(files) {
  if(window.chatQueue?.isEditing?.(document.getElementById('directRunQueue')))return;
  const run = directRunStates.get(activeDirectRunId);
  if (!run) { setSaveState('请先从节点右上角打开该节点对话。'); return; }
  const drafts = attachmentDrafts(run);
  await Promise.all(Array.from(files).map(async file => {
    const item = { id: crypto.randomUUID(), name: file.name, status: 'uploading' };
    drafts.push(item); renderDirectRunDialog();
    try {
      item.attachment = await uploadNodeAttachment(run, file); item.status = 'ready';
    } catch (error) { item.status = 'failed'; item.error = error.message; }
    saveDirectRunDraft(run,directRunTextDrafts.get(directRunNodeKey(run))?.text||'');
    renderDirectRunDialog();
  }));
}
els.directRunAttachBtn?.addEventListener('click', () => els.directRunFileInput.click());
els.directRunFileInput?.addEventListener('change', () => {
  const files = [...els.directRunFileInput.files]; els.directRunFileInput.value = '';
  void addDirectRunAttachments(files);
});
els.directRunAttachments?.addEventListener('click', event => {
  const button = event.target.closest('[data-remove-attachment]');
  if (!button) return;
  const drafts = attachmentDrafts(directRunStates.get(activeDirectRunId));
  const index = drafts.findIndex(item => item.id === button.dataset.removeAttachment);
  if (index >= 0) {drafts.splice(index, 1);saveDirectRunDraft(directRunStates.get(activeDirectRunId));}
  renderDirectRunDialog();
});
els.directRunComposer?.addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }
});
els.directRunComposer?.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault(); void addDirectRunAttachments(event.dataTransfer.files);
});
els.directRunComposer?.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  if (files.length) { event.preventDefault(); void addDirectRunAttachments(files); }
});
let codexThreadRefreshTimer = null;

function closeCodexThreadMenu() {
  clearTimeout(codexThreadRefreshTimer);
  els.codexThreadMenu?.classList.add("hidden");
  els.codexThreadsBtn?.setAttribute("aria-expanded", "false");
}

async function runCodex(body = {}) {
  closeCodexThreadMenu();
  const buttons = [
    els.openInCodexBtn,
    els.codexThreadsBtn,
    els.chainRunBtn,
    els.focusLensBody?.querySelector("[data-focus-lens-action='run-agent']")
  ].filter(Boolean);
  for (const button of buttons) button.disabled = true;
  setSaveState("正在发给默认模型...");
  try {
    const options = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    };
    let res, payload, reconnectUntil = 0;
    for (;;) {
      // A transport error may follow acceptance. Never replay that POST.
      res = await fetch("/api/codex/run", options);
      payload = await res.json();
      if (res.status !== 503 || !['PROJECT_SHUTTING_DOWN', 'RUNTIME_RELOADING'].includes(payload.error)) break;
      // These responses come from admission, before any edit or model call.
      reconnectUntil ||= Date.now() + 30000;
      setSaveState('服务正在更新，保留本次修改并等待重连…');
      for (;;) {
        if (Date.now() >= reconnectUntil) throw new Error('服务尚未恢复，请稍后再次发送');
        await new Promise(resolve => setTimeout(resolve, 500));
        try {
          const status = await fetch('/api/project', { cache: 'no-store', signal: AbortSignal.timeout(2500) });
          if (status.ok && (await status.json()).runtimeState === 'ready') break;
        } catch { /* Only read-only readiness probes can cross a connection gap. */ }
      }
    }
    if(!res.ok&&payload.code==='CHAT_QUEUE_BUSY'&&payload.runId&&body.progress===true&&body.nodeId){
      const notice=`${payload.error || '当前请求正在准备'}。已刷新当前进度；本次修改和附件保留。`;
      directRunActionNotices.set(directRunNodeKey({treeId:body.treeId||viewTreeId,nodeId:body.nodeId}),notice);
      await pollDirectRun(payload.runId);
      setSaveState(notice);
      renderDirectRunDialog();
      return false;
    }
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    setSaveState(payload.status === 'starting' ? '请求已保存，正在准备执行；可以查看进度或停止' : payload.status === "running" ? "节点已开始执行，可在输出面板查看中间过程" : (payload.resumed ? "已发到原来那条会话，切过去接着做" : "已新开一条会话，切过去就能看到"));
    return payload;
  } catch (error) {
    setSaveState(`模型没能启动：${error.message}`);
    if(body.progress===true&&body.nodeId){
      directRunActionNotices.set(directRunNodeKey({treeId:body.treeId||viewTreeId,nodeId:body.nodeId}),`未发送：${error.message}。输入和附件已保留，可点击发送重试。`);
      renderDirectRunDialog();
    }
    return false;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function directRunStatusLabel(status) {
  if (status === 'draft') return '待发送 · 尚未调用模型';
  if (status === 'stopping') return '正在停止 · 等待工具清理';
  if (status === 'stopped') return '本轮已停止 · 可继续对话';
  if (status === 'blocked') return '待补充条件 · 已有成果保留';
  return status === "running" ? "执行中 · 尚未结束" : status === "completed" ? "本轮已结束 · 执行完成" : status === "failed" ? "本轮已结束 · 执行失败" : "启动中 · 尚未结束";
}

// Keep this predicate identical to the server's hasActiveWork: a branch that
// is awaiting a model response or running a tool is not waiting for the user.
function jobHasActiveWork(job) {
  return (Number.isSafeInteger(job?.activeModelRequests) && job.activeModelRequests > 0)
    || ['waiting','generating'].includes(job?.requestActivity?.status)
    || Boolean(job?.activeTools && Object.keys(job.activeTools).length);
}

function jobIsWaiting(job) {
  if (job?.status === 'waiting') return true;
  return job?.status === 'running' && job?.deliveryActivity?.status === 'waiting' && !jobHasActiveWork(job);
}

function jobIsRunning(job) {
  return ['running','preparing','retrying'].includes(job?.status)
    && (job?.deliveryActivity?.status !== 'waiting' || jobHasActiveWork(job));
}

function directRunDeliveryWaitState(run) {
  const jobs=(run?.parallel?.jobs||[]).filter(job=>!job.splitChildren?.length&&job.status!=='delegated');
  const waiting=jobs.filter(jobIsWaiting).length;
  const running=jobs.filter(jobIsRunning).length;
  return {waiting,running,allWaiting:waiting>0&&running===0};
}

function directRunDialogStatusLabel(run) {
  if (['stopped','completed','failed','blocked'].includes(run?.status)) {
    // A main turn and a retained parallel execution have separate lifetimes.
    // Use refreshed linked owner states, not a saved plan/job snapshot.
    // Reading history alone never transfers execution ownership to this turn.
    const states = (run.agentActivity?.links || []).filter(link => link.runId &&
      ['guided','resumed','continued','reused'].includes(link.relationship)).map(link => link.runStatus);
    const labels = {checking:'分工验收中',applying:'分工整合中',running:'分工进行中',
      preparing:'分工准备中',queued:'分工排队中',pausing:'分工暂停中',paused:'分工已暂停'};
    // A related execution that just stopped is not "still integrating": it is
    // finished, so the main session's own wording has to come back.
    const live = states.filter(status=>status && !['stopped','completed','failed','blocked'].includes(status));
    const related = Object.keys(labels).find(status => live.includes(status));
    if (related) {
      // Mentioning the main session is what distinguishes it from the related
      // work still running; without that contrast the plain turn wording reads
      // as if the whole picture had stopped.
      const main = {stopped:'本轮已停止',completed:'本轮已结束',failed:'本轮执行失败',blocked:'本轮待补充条件'}[run.status];
      return `${main} · 关联${labels[related]}`;
    }
  }
  const wait=directRunDeliveryWaitState(run);
  return run?.status==='running'&&wait.allWaiting?`等待交付条件变化（${wait.waiting} 个分支）`:directRunStatusLabel(run?.status);
}

function directRunDurationLabel(milliseconds) {
  const seconds = Math.max(0, Math.ceil(Number(milliseconds || 0) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} 分${seconds % 60 ? ` ${seconds % 60} 秒` : ""}` : `${seconds} 秒`;
}

function directRunProgressText(run) {
  if (!run) return "等待执行";
  if (run.status === 'draft') return '填写要求后发送；加入资料不会自动执行。';
  const progress = run.progress || {};
  const terminal = ["completed", "failed", "blocked", "stopped"].includes(run.status);
  const start = Date.parse(run.createdAt || "");
  const end = terminal ? Date.parse(run.updatedAt || "") : Date.now();
  const clockDelta = !terminal && Number.isFinite(run._progressReceivedAt) ? Math.max(0, Date.now() - run._progressReceivedAt) : 0;
  const elapsed = Number.isFinite(progress.elapsedMs) ? progress.elapsedMs + clockDelta : (Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0);
  if (terminal) return `${directRunStatusLabel(run.status)} · 本轮用时 ${directRunDurationLabel(elapsed)}${run.status === 'stopped' ? ' · 已保存的文件不会回滚，留空点击发送可继续' : run.status==='blocked'?' · 补齐条件后留空发送可继续，复用已有成果': run.status === "completed" ? " · 单轮执行结束不代表整个目标已完成，可继续发送消息" : " · 请查看下方失败原因，留空点击发送可继续"}`;
  if (run.status === 'stopping') return `正在停止模型与工具，等待清理完成 · 本轮用时 ${directRunDurationLabel(elapsed)}`;
  if (['checking','merging','repairing','finalizing'].includes(progress.phase) && Number.isFinite(progress.activityElapsedMs)) {
    const activityElapsed=progress.activityElapsedMs+(progress.activityRunning?clockDelta:0);
    const branches=progress.branchActivityLabel?` · ${progress.branchActivityLabel}`:'';
    return `${progress.label}${branches} · 本步用时 ${directRunDurationLabel(activityElapsed)} · 本轮累计 ${directRunDurationLabel(elapsed)}`;
  }
  const samples = Number(progress.sampleCount || 0);
  const remaining = Number.isFinite(progress.estimatedRemainingMs) ? Math.max(0, progress.estimatedRemainingMs - clockDelta) : progress.estimatedRemainingMs;
  const leaves=(run.parallel?.jobs||[]).filter(job=>!job.splitChildren?.length&&job.status!=='delegated');
  const waitingJobs=leaves.filter(jobIsWaiting);
  const runningJobs=leaves.filter(jobIsRunning);
  const startedParallel=['delegating','delegation-failed'].includes(progress.phase)&&run.parallel?.id&&leaves.length&&['running','preparing','queued'].includes(run.parallel.status);
  const waitingBranches=Number.isFinite(progress.waitingBranches)?progress.waitingBranches:waitingJobs.length;
  const runningBranches=Number.isFinite(progress.runningBranches)?progress.runningBranches:runningJobs.length;
  const waitingWithoutActiveBranches = waitingBranches > 0 && runningBranches === 0;
  const waitingLabel=waitingWithoutActiveBranches&&(progress.phase==='parallel'||startedParallel)
    ?`分支等待用户补充或交付条件变化（${leaves.filter(job=>job.status==='completed').length}/${leaves.length} 完成，${leaves.filter(job=>job.status==='failed').length} 失败，${leaves.filter(job=>job.status==='blocked').length} 阻塞，0 进行中，${waitingBranches} 等待）`
    :startedParallel?`正在执行拆分任务（${leaves.filter(job=>job.status==='completed').length}/${leaves.length} 完成，${runningBranches} 进行中${waitingBranches?`，${waitingBranches} 等待`:''}）${progress.branchActivityLabel?` · ${progress.branchActivityLabel}`:''}`:progress.label;
  const estimate = waitingWithoutActiveBranches ? "模型请求已暂停；恢复执行后再估时" : samples > 0 && Number.isFinite(remaining) && remaining >= 0
    ? remaining === 0 ? "已超过历史参考时长，仍在执行，结束时间暂不确定" : `预计还需约 ${directRunDurationLabel(remaining)}（参考 ${samples} 次历史执行，非承诺）`
    : progress.overEstimate ? "已超过历史参考时长，仍在执行，结束时间暂不确定" : "暂无法可靠预估结束时间（历史样本不足）";
  return `${waitingLabel || (run.status === "starting" ? "正在准备执行" : "正在执行任务")} · ${waitingWithoutActiveBranches?'任务墙钟用时':'已用时'} ${directRunDurationLabel(elapsed)} · ${estimate}`;
}

function directRunVisibleError(run) {
  if (run?.progressReadError) return `暂时无法读取执行进度：${run.progressReadError}。这不代表任务已结束，正在重新连接。`;
  if (run?.status === "blocked") {
    const recoveries=(run.parallel?.jobs||[]).filter(job=>job.status==='blocked'&&job.deliveryBlocker?.recovery);
    if(recoveries.length)return recoveries.map(job=>`${job.title||job.taskId}：${job.deliveryBlocker.reason}\n下一步：${job.deliveryBlocker.recovery.action}\n恢复时核对：${job.deliveryBlocker.recovery.condition}`).join('\n');
    return `待补充或协调：${run.review?.reason||run.error||'必要条件尚未就绪'}\n${run.review?.solution||'补齐条件后可留空发送继续，复用已有成果。'}`;
  }
  if (run?.status !== "failed") return "";
  if (run.errorSummary) return run.errorSummary;
  const error = String(run.error || [...(run.events || [])].reverse().find((event) => event.type === "failed")?.text || "后端未提供详细原因");
  if (/gate|budget|KiB|compact/i.test(error)) return `任务树写入被容量或格式检查阻止，本轮未成功完成。具体原因：${error}`;
  return `本轮执行失败：${error}`;
}

function directRunEventsHtml(run) {
  const events = (run?.events || []).filter((event) => ["queued", "turn/accepted", "model/request-sent", "model/request-retrying", "tool/started", "tool/completed", "worker/phase", "worker/status", "worker/output", "execution/finalizing", "execution/continuing", "execution/saving", "review/phase", "review/activity", "dialogue/save-warning", "completed", "failed", "blocked"].includes(event.type));
  return events.map((event) => {
    const labels = { queued: "已收到节点执行请求", "turn/accepted": "模型已接受请求", completed: "本轮执行完成", failed: "本轮执行失败", blocked:"待补充条件" };
    const tool = event.toolName || event.tool || "";
    const label = event.type === "tool/started" && tool ? `调用 ${tool}` : event.type === "tool/completed" && tool ? `${event.result?.ok === false ? "工具执行失败" : "工具执行完成"}：${tool}` : labels[event.type] || event.text || "工具执行事件";
    return `<div class="directRunSystemEvent"><span>${escapeHtml(label)}</span></div>`;
  }).join("");
}

function directRunTypingLabel(run) {
  if (run?.status === 'stopped') return '本轮已停止，可以修改消息重发或继续对话。';
  if (run?.status === 'stopping') return '正在停止模型和工具…';
  if (run?.status === 'blocked') return '等待补充条件或协调，已有成果保留；补齐后可继续。';
  if (run?.status === "completed") return "本轮已结束，模型没有返回文字回复。";
  if (run?.status === "failed") return "本轮已结束，执行失败；请查看上方失败原因。";
  if(run?.status==='running'&&run?.progress?.phase==='parallel'&&directRunDeliveryWaitState(run).allWaiting)return '模型请求已暂停，等待用户指导或交付条件变化；可在对应分支里发送指导。';
  if(run?.workerCompleted||['checking','merging','repairing'].includes(run?.progress?.phase))return run.progress?.label||run.reviewActivity?.message||'执行者已交付，正在整合并最终验收…';
  return run?.status === "running" ? "正在执行，等待下一段输出…" : "正在准备执行…";
}

function directRunNodeKey(run) {
  return JSON.stringify([run.treeId, run.nodeId]);
}

function orderedDirectRuns({allTrees=false}={}) {
  const latest = new Map();
  const runs = [...directRunStates.values()]
    .filter((run) => run.nodeId && (allTrees || run.treeId === viewTreeId))
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  for (const run of runs) latest.set(directRunNodeKey(run), run);
  return [...latest.values()].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
}

function isDirectRunBusy(run) {
  return Boolean(run && [...directRunStates.values()].some((item) =>
    directRunNodeKey(item) === directRunNodeKey(run) && ["starting", "running", "stopping"].includes(item.status)));
}

function directRunSourceUrl(run) {
  const tree = [...treeRegistry.trees, ...(treeRegistry.runtimeTrees || [])].find(item => item.id === run.treeId);
  if (!tree) return '';
  const url = new URL(window.location.href);
  url.searchParams.set('tree', run.treeId);
  url.searchParams.delete('subtree');
  url.searchParams.delete('node');
  if (run.treePath !== tree.path) url.searchParams.set('subtree', run.treePath);
  if (run.nodeId) url.searchParams.set('node', run.nodeId);
  return url.pathname + url.search + url.hash;
}

function directRunParallelHtml(run) {
  const partial=run?.parallel?.partialIntegration||run?.parallel?.result?.partialIntegration;
  const accepted=run?.status==='completed'&&(run.review?.verdict==='pass'||run.parallel?.status==='accepted');
  // These paths come from actual merge receipts, never planned deliverables or
  // candidate workspaces. Reading results must not require opening a diff.
  const safePath=value=>typeof value==='string'&&value&&!value.startsWith('/')&&!value.includes('\\')&&!value.split('/').some(p=>!p||p==='.'||p==='..');
  const files=[...new Set([...(run?.appliedFiles||[]),...(run?.parallel?.result?.appliedFiles||[]),...(partial?.appliedFiles||[])])]
    .filter(file=>safePath(file)&&/\.(md|txt|json|csv|log)$/i.test(file));
  files.sort((a,b)=>Number(/\.md$/i.test(b))-Number(/\.md$/i.test(a))||a.localeCompare(b));
  const references=new Map();
  const lastAnswer=run?.messages?.findLast(message=>message.role==='assistant');
  const reported=[run?.output,lastAnswer?.presentation?.answer||lastAnswer?.content?.split('【实际交付回执】')[0],
    ...(run?.parallel?.jobs||[]).filter(job=>job.status==='completed').map(job=>job.output)].filter(Boolean).join('\n');
  for(const match of reported.matchAll(/\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g)){
    const target=match[2]||match[3];
    // A historical answer may refer to a now-archived worker directory. Only
    // offer the corresponding project file when Git confirms it was applied.
    const matches=files.filter(file=>target===file||target.endsWith('/'+file));
    if(matches.length===1)references.set(matches[0],match[1]);
  }
  const featured=references.size?[...references].slice(0,6):files.filter(file=>/\.md$/i.test(file)&&!/(?:^|\/)(?:evidence|versions|subtrees|scripts|node_modules|vendor|\.task-tree[^/]*)\//.test(file)).slice(0,3).map(file=>[file,file]);
  const fileLink=(file,label)=>`<a href="/api/file?path=${attr(encodeURIComponent(file))}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
  const sourceUrl=safePath(run?.treePath)&&run.treeId?directRunSourceUrl(run):'';
  const source=sourceUrl
    ?`<a class="directRunResultAction" href="${attr(sourceUrl)}" target="_blank" rel="noopener" title="打开来源树并定位节点">查看来源树 · ${escapeHtml(run.nodeId||'')}</a>`:'';
  const results=files.length?`<section class="directRunArtifacts"><strong>已合入成果${accepted?' · 已验收':' · 整体验收未完成'}</strong>${featured.length?`<ul>${featured.map(([file,label])=>`<li>${fileLink(file,label)}</li>`).join('')}</ul>`:''}<details class="directRunDisclosure"><summary>全部可读文件（${files.length}）</summary><ul>${files.map(file=>`<li>${fileLink(file,file)}</li>`).join('')}</ul></details></section>`:'';
  const preview=run?.id&&run.status!=='draft'?`<button class="directRunResultAction" type="button" data-delivery-run="${attr(run.id)}">预览差异 / 选择合入</button>`:'';
  const delivery=`${directRunAgentActivityHtml(run)}${source||preview?`<nav class="directRunResultActions" aria-label="本轮成果操作">${source}${preview}</nav>`:''}${results}`;
  const visibleJobs=[...(run?.parallel?.jobs||[]),...(run?.parallel?.repairJobs||[])];
  if(!visibleJobs.length)return delivery;
  const labels={planned:'待执行',queued:'待执行',preparing:'准备中',running:'执行中',waiting:'等待补充或产物变化',retrying:'正在续跑',paused:'已暂停',pausing:'暂停中',
    completed:run.review?.verdict==='pass'?'整体验收已通过':'分支完成，等待整轮验收',delegated:'已交棒，后代交付见子分支',failed:'失败',stopped:'已停止',blocked:'依赖未完成'};
  const partialNote=partial&&!accepted
    ? `<small class="parallelCandidateReceipt">已完成分支 ${partial.completedTaskIds?.length||0} 个；${partial.appliedFiles?.length?`${partial.appliedFiles.length} 个文件已合入主项目，`:'成果保留在候选工作区，'}整体尚未通过验收。</small>`
    : '';
  const branchOrigin=run.parallel.origin==='created'?'本轮分工':run.parallel.origin==='resumed'?'恢复已有分工（含此前已完成分支）':'关联分工（创建轮次未记录）';
  return `${delivery}<section class="directRunParallelProgress"><strong>${branchOrigin} · ${run.parallel.jobs.length} 个任务${run.parallel.repairJobs?.length?` · ${run.parallel.repairJobs.length} 个返修轮次`:''}</strong>${partialNote}
    ${run.parallel.coordination?.message?`<small>协调器：${escapeHtml(run.parallel.coordination.message)}</small>`:''}
    ${run.parallel.supervision?`<small>执行协调 Agent · ${escapeHtml(({running:'正在核对目标与分工',observing:'等待新的执行证据',degraded:'本次观察失败，执行分支继续',finished:'执行阶段观察结束'})[run.parallel.supervision.status]||run.parallel.supervision.status)} · 已观察 ${Number(run.parallel.supervision.checks)||0} 次${run.parallel.supervision.lastSummary?` · ${escapeHtml(run.parallel.supervision.lastSummary)}`:''}${run.parallel.supervision.error?` · ${escapeHtml(run.parallel.supervision.error)}`:''}</small>`:''}
    <p>${escapeHtml(run.parallel.reason||'')}</p>${visibleJobs.map(job=>{const terminal=['completed','failed','stopped','delegated','blocked'].includes(job.status);const waiting=job.status==='waiting'||(job.status==='running'&&job.deliveryActivity?.status==='waiting');const waitStarted=Date.parse(job.deliveryActivity?.at||'');const failureCode=job.failure?.code||'';const applied=job.appliedFileCount||0;return `<div class="parallelAgentEntry ${job.status==='failed'?'is-failed':''}">
      <div><span>${escapeHtml(job.title||job.taskId)} <small class="parallelAgentTaskId">${escapeHtml(job.taskId)}</small> · ${escapeHtml(job.role==='repair'&&job.status==='completed'?'本次修复完成，整体以验收为准':labels[waiting?'waiting':job.status]||job.status)}</span>${job.role==='repair'?`<small>接续原任务 ${escapeHtml(job.sourceTaskId)}；${escapeHtml(job.summary||'')}</small>`:''}
      ${waiting?'<small>模型请求已暂停，等待用户指导或交付条件变化。</small>':`<small>${escapeHtml(job.error||(terminal?'本分支执行已结束。':job.integrationPhase?.label||job.activity?.label||'等待下一条活动'))}</small>`}
      ${failureCode?`<small class="parallelAgentFailure">失败代码：${escapeHtml(failureCode)}${job.failure?.stage?` · 阶段：${escapeHtml(job.failure.stage)}`:''}</small>`:''}
      ${applied?`<small class="parallelAgentApplied">已合入主项目：${applied} 个文件，${accepted?'整体验收已通过':'整体尚待验收'}</small>`:''}
      ${job.workerCompleted&&job.status==='running'?'<small>模型执行已结束；当前耗时属于整合阶段，不是重新执行业务。</small>':''}
      ${job.communication?.label?`<small>${escapeHtml(job.communication.label)}</small>`:''}
      ${job.executionStrategy?.reason?`<small>执行方式：${escapeHtml(job.executionStrategy.reason)}</small>`:''}
      ${!terminal&&job.contextActivity?.message?`<small>${escapeHtml(job.contextActivity.message)}</small>`:''}
      ${waiting&&job.deliveryActivity?.message?`<small>${escapeHtml(job.deliveryActivity.message)}</small>`:job.deliveryActivity?.status!=='resolved'&&job.deliveryActivity?.message?`<small>交付阻塞：${escapeHtml(job.deliveryActivity.message)}</small>`:''}
      ${waiting&&Number.isFinite(waitStarted)?`<small>已等待 ${directRunDurationLabel(Date.now()-waitStarted)}</small>`:''}
      ${job.status==='completed'&&job.output?directRunDisclosureHtml('directRunBranchResult','本分支结果 · 整体结论以最终验收为准',job.output,`branch-${run.parallel.id}-${job.taskId}`):''}
      </div>
      <button type="button" data-agent-run="${attr(run.parallel.id)}" data-agent-task="${attr(job.taskId)}">查看进展 / 对话</button>
    </div>`;}).join('')}</section>`;
}

function directRunAgentActivityHtml(run){
  if(!run?.id||run.status==='draft')return '';
  const activity=run.agentActivity;
  const history=`<button type="button" data-agent-history data-agent-tree="${attr(run.treeId||'')}">查看历史 Agent</button>`;
  if(activity?.tracking!=='complete')return `<section class="directRunParallelProgress" data-agent-activity><strong>本轮 Agent 关联未记录</strong><small>旧运行未记录本轮关系，不能用历史名录判断本轮是否并行。</small>${history}</section>`;
  const counts=activity.counts||{},labels={continued:'续接已有 Agent（新一轮执行请求）',resumed:'恢复已有任务',guided:'指导已有 Agent（未新建）',reused:'复用先前已接收请求（未重复启动）',observed:'仅查看历史（未启动）'};
  const states={running:'执行中',queued:'待执行',planned:'待执行',preparing:'准备中',retrying:'续跑中',completed:'分支已完成',delegated:'已交棒',waiting:'等待交付条件',paused:'已暂停',failed:'失败',blocked:'受阻',stopped:'已停止',unknown:'状态待确认'};
  const summary=`本轮新建 ${counts.created||0} · 续接 ${counts.continued||0} · 恢复 ${counts.resumed||0} · 指导 ${counts.guided||0} · 仅查看历史 ${counts.observed||0}`;
  const idle=!run.parallel?.jobs?.length&&!counts.continued&&!counts.resumed&&!counts.guided?'<small>本轮尚未派发子任务，由主 Agent 执行。</small>':'';
  const restored=counts.restoredBranches?`<small>恢复 ${counts.restoredBranches} 条已有分支记录，包含此前已完成分支；不计为新建。</small>`:'';
  const links=(activity.links||[]).map(link=>`<div class="parallelAgentEntry"><div><span>${escapeHtml(link.title||link.taskId)} · ${escapeHtml(labels[link.relationship]||'关系待确认')}</span><small>${escapeHtml(states[link.status]||'状态待确认')} · Agent ${escapeHtml(link.agentId.slice(0,18))} · 执行 ${escapeHtml(link.runId.slice(0,8))}</small></div><button type="button" data-agent-run="${attr(link.runId)}" data-agent-task="${attr(link.taskId)}">查看进展 / 对话</button></div>`).join('');
  return `<section class="directRunParallelProgress" data-agent-activity><strong>${summary}</strong>${idle}${restored}${links}${history}</section>`;
}

function directRunReviewPending(review) {
  return review?.status==='pending'||['model-quota','model-authentication'].includes(review?.failureCategory);
}

function directRunCompletionNotice(run) {
  if(run?.status==='blocked')return `待补充或协调，已有成果保留。${run.review?.solution||'补齐条件后留空发送继续，不重做已完成分支。'}`;
  if(run?.status==='completed'&&run.review?.verdict==='pass'&&run.appliedFiles?.length){
    const answer=run.messages?.findLast(message=>message.role==='assistant');
    const stale=String(answer?.presentation?.answer||answer?.content||run.output||'').includes('待宿主整合');
    return '本轮成果已合入主项目并通过最后检查。'+(stale?'执行者报告中的“待宿主整合”是提交时的旧状态；当前交付以上方成果入口和宿主回执为准。':'可从上方成果入口查看本轮结果。');
  }
  const manualFiles=[...new Set((run?.manualDeliveries||[]).flatMap(receipt=>receipt.appliedFiles||[]))];
  if(manualFiles.length&&run.status!=='completed')return `用户已选择合入 ${manualFiles.length} 个文件，主项目已更新；整体任务仍为${run.status==='failed'?'失败':run.status==='stopped'?'已停止':'执行中'}，未代表通过整体验收。未选择的候选继续保留。`;
  if(run?.parallel?.recoveryRequestedAt&&run.status==='completed')return '原失败任务已恢复并完成整合验收；下方历史报告保留，实际交付以本次验收和文件回执为准。';
  const partial=run?.parallel?.partialIntegration||run?.parallel?.result?.partialIntegration;
  if(partial&&['failed','stopped'].includes(run.status))return `本轮${run.status === 'failed' ? '失败' : '停止'}；${partial.appliedFiles?.length?`${partial.appliedFiles.length} 个文件已合入主项目，`:'已完成成果保留在候选工作区，'}整体尚未通过验收；续跑复用已完成分支。`;
  const appliedFiles=[...new Set([...(run?.appliedFiles||[]),...(run?.parallel?.result?.appliedFiles||[])])];
  if(appliedFiles.length&&['failed','stopped'].includes(run?.status))return `本轮 ${appliedFiles.length} 个文件已有原运行合入回执；${directRunReviewPending(run.review)?'最终验收中断，尚无最终结论':'整体验收尚未通过'}。候选成果继续保留，可在“预览成果 / 选择合入”核对当前差异，无需重做已完成部分。`;
  if (run?.workspacePath && ['failed','stopped'].includes(run.status)) return (
    `本轮${run.status === 'failed' ? '失败' : '停止'}；下方执行者报告不代表主树已更新。未合入候选保留在：${run.workspacePath}。${run.appliedFiles?.length ? '部分成果已合入，以上下方实际交付文件回执为准。' : '本轮没有文件合入当前项目。'}`);
  if(!run||['draft','completed','failed','stopped'].includes(run.status))return '';
  if(run.workerCompleted||['checking','merging'].includes(run.progress?.phase))return `执行者已交付，整轮尚未结束。${run.progress?.label||run.reviewActivity?.message||'正在整合并最终验收'}；验收后才会显示“本轮已结束”。`;
  if(['finalizing','repairing','saving'].includes(run.progress?.phase))return run.progress.label+'。模型文字中的“完成”不代表系统已经结束。';
  if(run.continuationMessage)return run.continuationMessage;
  return '';
}

function directRunAcceptanceResult(run) {
  if (!run || !['completed', 'failed', 'blocked', 'stopped'].includes(run.status)) return null;
  const review = run.review || null;
  const parallel = run.parallel || null;
  const accepted = run.status === 'completed' && (
    review?.verdict === 'pass' || review?.status === 'passed' || parallel?.status === 'accepted'
  );
  const evidence = Array.isArray(review?.evidence) ? review.evidence.filter(Boolean).slice(0, 5) : [];
  const scoped = review?.dependencyScope?.complete === false;
  const advisories = Array.isArray(review?.advisories) ? review.advisories.map(item => item?.problem || item).filter(Boolean).slice(0, 3) : [];
  if(run.status==='blocked'||review?.verdict==='blocked')return {
    kind:'incomplete',title:'最终验收：待补充条件',
    summary:[review?.reason||run.error||'必要条件尚未就绪',review?.solution].filter(Boolean).join('；'),evidence
  };
  if(directRunReviewPending(review))return {
    kind:'incomplete',title:'最终验收：中断，待继续',
    summary:review.reason||'最后检查未完成，尚未得出最终结论；已有合入回执和候选成果保留。',evidence
  };
  if (accepted) return {
    kind: 'passed',
    title: scoped ? '最终验收：通过（当前交付范围）' : '最终验收：通过',
    summary: review?.reason || parallel?.coordination?.message || '验收Agent已检查本轮交付，确认当前任务范围已完成。',
    evidence,
    advisories
  };
  if (run.status === 'failed') return {
    kind: 'failed',
    title: review ? '最终验收：未通过' : '本轮执行失败：未形成最终验收',
    summary: review?.reason || run.error || '本轮未完成，尚未形成可交付结果。',
    evidence
  };
  if (run.status === 'stopped') return {
    kind: 'stopped',
    title: '本轮已停止：未完成最终验收',
    summary: run.error || '本轮被停止，已保存的成果保留，可继续对话。',
    evidence
  };
  return {
    kind: 'incomplete',
    title: '本轮执行完成：未生成最终验收结论',
    summary: '模型已经结束，但系统没有收到独立验收Agent的通过结果；当前不能把本轮当作完整交付。',
    evidence
  };
}

function directRunBrief(text,fallback='详细说明已保存，可按需展开查看。') {
  const raw=String(text||'').trim(),limit=150;
  const technical=/(?:\b(?:PID\d*|ENOENT|E2BIG|stderr|stdout|exitCode|prerequisite-recovery|task_tree_\w+)\b|退出码|堆栈|^\s*at\s|(?:^|\s)\/(?:[^\s；。，]+\/)*[^\s；。，]+|\b[a-z]+_[a-z_]+\b)/i;
  if([...raw].length<=limit&&!technical.test(raw))return raw||fallback;
  const plain=raw.replace(/```[\s\S]*?```/g,'').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[*#`]/g,'');
  const parts=plain.split(/[。！？；\n]+/u).map(s=>s.trim()).filter(Boolean);
  const useful=parts.map((s,index)=>({s,index,score:/恢复条件|需要你|请提供|待补充|缺少|下一步|尚未|未完成|不能确认|仍需/.test(s)?3:/已完成|已修复|通过|未通过|根因|原因|建议|保留|无需/.test(s)?2:1}))
    .filter(item=>!technical.test(item.s)&&!/^\d{1,2}:\d{2}|\d+次.*(?:采样|来源|无变化)|\bprocessed\b/i.test(item.s))
    .sort((a,b)=>b.score-a.score||a.index-b.index);
  let summary='';
  for(const {s} of useful){
    const sentence=s+'。';
    if([...summary+sentence].length<=limit)summary+=sentence;
    else if(!summary)summary=[...s].slice(0,limit-1).join('')+'…';
    if([...summary].length>=100)break;
  }
  return summary||fallback;
}

function directRunAcceptanceHtml(run) {
  const result = directRunAcceptanceResult(run);
  if (!result) return '';
  const evidence = result.evidence.length
    ? `<details class="directRunAcceptanceEvidence"><summary>查看验收证据（${result.evidence.length}项）</summary><ul>${result.evidence.map(item => `<li>${renderMarkdownLite(String(item))}</li>`).join('')}</ul></details>`
    : '';
  const advisoryMarkup = result.advisories?.length
    ? `<details class="directRunAcceptanceEvidence"><summary>验收Agent提示（${result.advisories.length}项）</summary><ul>${result.advisories.map(item => `<li>${renderMarkdownLite(String(item))}</li>`).join('')}</ul></details>`
    : '';
  const summary=directRunBrief(result.summary,result.kind==='passed'?'当前交付已通过验收。':'本轮尚未完成，已有成果保留；具体原因见详情。');
  const details=summary!==result.summary?directRunDisclosureHtml('directRunReportDetails','查看完整说明',result.summary,'acceptance-report'):'';
  return `<section class="directRunAcceptance directRunAcceptance--${attr(result.kind)}" data-direct-run-acceptance role="status"><strong>${escapeHtml(result.title)}</strong><p>${renderMarkdownLite(summary)}</p>${details}${evidence}${advisoryMarkup}</section>`;
}

function directRunMessageParts(message) {
  const content=String(message?.content||'');
  if(message?.role!=='assistant')return {answer:content,process:'',receipt:''};
  // Historical host receipts used a standalone marker. Do not rewrite history.
  const marker=/(?:^|\r?\n)【实际交付回执】(?:\r?\n|$)/m.exec(content);
  const answer=marker?content.slice(0,marker.index).trimEnd():content;
  const receipt=marker?content.slice(marker.index).trimStart():'';
  return {answer:message.presentation?String(message.presentation.answer||''):answer,
    process:String(message.presentation?.process||''),receipt};
}

function directRunDisclosureHtml(kind,label,text,key,live=false) {
  if(!text)return '';
  return `<details class="directRunDisclosure ${kind}" data-direct-run-disclosure="${attr(key)}"><summary>${escapeHtml(label)}</summary><div class="directRunMarkdown${live?' is-streaming':''}"${key==='live-process'?' data-direct-run-process':''}>${live?escapeHtml(text):renderMarkdownLite(text)}</div></details>`;
}

function directRunMessageHtml(message,index,reportOnly=false) {
  const parts=directRunMessageParts(message),user=message.role==='user';
  if(reportOnly&&!user)return directRunDisclosureHtml('directRunWorkerReport','执行者报告',parts.answer,`m-${index}-worker`)
    +directRunDisclosureHtml('directRunProcess','执行过程',parts.process,`m-${index}-process`)
    +directRunDisclosureHtml('directRunReceipt','交付回执',parts.receipt,`m-${index}-receipt`);
  const answer=parts.answer;
  const body=parts.answer||message.attachments?.length?`<article class="directRunMessage directRunMessage--${user?'user':'assistant'}"><div class="directRunMessageRole">${user?'你':'模型'}${user?`<button type="button" class="directRunEditBtn" data-direct-run-edit="${index}">编辑重发</button>`:''}</div><div class="directRunMarkdown">${renderMarkdownLite(answer)}</div>${(message.attachments||[]).map(a=>`<a class="directRunSavedAttachment" href="${attr(a.url)}" target="_blank" rel="noopener">${a.kind==='image'?`<img src="${attr(a.url)}" alt="${attr(a.name)}">`:'▤'} ${escapeHtml(a.name)}</a>`).join('')}</article>`:'';
  return directRunDisclosureHtml('directRunProcess','执行过程',parts.process,`m-${index}-process`)+body+
    directRunDisclosureHtml('directRunReceipt','交付回执 · 节点变更与文件清单',parts.receipt,`m-${index}-receipt`);
}

function directRunLiveParts(run) {
  const raw=String(run?.output||run?.streams?.agentMessage?.text||'').trim();
  const last=run?.messages?.at(-1),saved=last?.role==='assistant'?directRunMessageParts(last):null;
  const terminal=['completed','failed','blocked','stopped'].includes(run?.status);
  const presentation=run?.presentation;
  if(saved && (terminal||run?.workerCompleted) && (
    raw && (last.content?.startsWith(raw)||raw===(saved.process+saved.answer).trim()) ||
    presentation && saved.answer===presentation.answer && (saved.answer||saved.process===presentation.process)))return {process:'',answer:''};
  if(presentation)return {process:String(presentation.process||''),answer:String(presentation.answer||'')};
  // A streaming round cannot be classified as final until tools/Stop complete.
  return terminal?{process:'',answer:raw}:{process:raw,answer:''};
}

function directRunTranscriptHtml(run) {
  if (run?.status === 'draft') return '<div class="directRunEmpty">资料已加入输入区，填写要求后发送。尚未调用模型。</div>';
  if (!run) return `<div class="directRunEmpty">从节点右上角启动一次执行，或选择一条已有会话。</div>`;
  const reasoning = String(run.reasoning || run.streams?.reasoning?.text || "").trim();
  const live = directRunLiveParts(run);
  const output = live.answer;
  const streaming = !["completed", "failed", "blocked", "stopped"].includes(run.status);
  const streamMarkup = (value) => streaming
    ? escapeHtml(value).replace(/\n/g, "<br>")
    : renderMarkdownLite(value);
  const streamClass = streaming ? " is-streaming" : "";
  const request = run.modelRequest || run.timing?.rounds?.at(-1) || run.timing;
  const modelLabel = request?.model ? `${request.model} · ${request.reasoningEffort === undefined ? '推理强度：旧记录未标注' : request.reasoningEffort === 'auto' ? '推理强度：模型默认（未指定）' : `推理强度 ${request.reasoningEffort}`}` : '';
  const statusLine = directRunEventsHtml(run);
  const notice=run.review&&['completed','failed','blocked','stopped'].includes(run.status)?'':directRunBrief(directRunCompletionNotice(run),'');
  const parallel = `<div data-direct-run-parallel>${directRunParallelHtml(run)}</div><div class="directRunCompletionNotice" role="status" data-direct-run-completion-notice${notice?'':' hidden'}>${escapeHtml(notice)}</div>`;
  const acceptance = directRunAcceptanceHtml(run);
  const messages=run.messages||[],ownerIndex=run.parallel?.ownerMessageIndex;
  const owner=Number.isInteger(ownerIndex)&&messages[ownerIndex]?.role==='user'?ownerIndex
    :!run.parallel?.jobs?.length?messages.findLastIndex(message=>message.role==='user'):-1;
  const finalAnswer=acceptance&&run.review?messages.findLastIndex(message=>message.role==='assistant'):-1;
  const prior = messages.map((message,index)=>directRunMessageHtml(message,index,index===finalAnswer)+(index===owner?parallel:'')).join('');
  return `<small data-direct-run-model>${escapeHtml(modelLabel)}</small><details class="directRunToolLog" data-direct-run-disclosure="tools"><summary>工具执行记录（可展开）</summary><div data-direct-run-events>${statusLine}</div></details>${prior}${owner<0?parallel:''}${acceptance}${reasoning ? `<details class="directRunReasoning" data-direct-run-disclosure="reasoning"><summary>思考过程</summary><div class="directRunMarkdown${streamClass}" data-direct-run-reasoning>${streamMarkup(reasoning)}</div></details>` : ""}${directRunDisclosureHtml('directRunProcess','执行过程 · '+(streaming?'正在执行':'已结束'),live.process,'live-process',streaming)}${output ? `<article class="directRunMessage directRunMessage--assistant" data-direct-run-output><div class="directRunMessageRole">${escapeHtml(run.timing?.rounds?.at(-1)?.model || run.timing?.model || "模型")}</div><div class="directRunMarkdown${streamClass}">${streamMarkup(output)}</div></article>` : streaming ? `<div class="directRunTyping" data-direct-run-typing>${directRunTypingLabel(run)}</div>` : ''}`;
}

function directRunMessageSignature(run) {
  return JSON.stringify(run?.parallel?.ownerMessageIndex??null)+'\u0001'+(run?.messages || []).map((message) => `${message.role || ""}:${message.content || ""}:${JSON.stringify(message.presentation||null)}:${(message.attachments || []).map(a => a.id).join(',')}`).join("\u0001");
}

function directRunStreamValue(run, type) {
  if(type==='output')return directRunLiveParts(run).answer;
  return String(run?.[type] || run?.streams?.reasoning?.text || '').trim();
}

function updateDirectRunStreamElement(element, value, streaming) {
  if (!element) return;
  element.classList.toggle("is-streaming", streaming);
  if (streaming) {
    if (element.textContent !== value) element.textContent = value;
    return;
  }
  element.innerHTML = renderMarkdownLite(value);
}

function renderDirectRunError(run) {
  if (!els.directRunError) return;
  const error = directRunVisibleError(run);
  if (els.directRunError.textContent !== error) els.directRunError.textContent = error;
  if (els.directRunErrorDetails) {
    const details = els.directRunErrorDetails;
    if (details.dataset.runId !== (run?.id || '')) details.open = false;
    details.dataset.runId = run?.id || '';
    details.hidden = !error;
  }
  if (els.directRunErrorSummary) els.directRunErrorSummary.textContent = run?.progressReadError ? '查看连接详情' : run?.status==='blocked' ? '查看待补充或协调条件' : '查看失败原因';
}

function renderDirectRunDialog() {
  syncDirectRunHistoryEntry();
  if (!els.directRunDialog || !els.directRunTranscript) return;
  const runs = orderedDirectRuns();
  const projectRuns=orderedDirectRuns({allTrees:true});
  if (!runs.some((item) => item.id === activeDirectRunId)) {
    const previous = directRunStates.get(activeDirectRunId);
    activeDirectRunId = runs.find((item) => previous && directRunNodeKey(item) === directRunNodeKey(previous))?.id || runs.at(-1)?.id || "";
  }
  const run = directRunStates.get(activeDirectRunId);
  if (directRunEditing && (directRunEditing.runId !== run?.id || directRunEditing.nodeKey !== directRunNodeKey(run))) cancelDirectRunEdit();
  const agentHistory=document.getElementById('directRunAgentHistory');
  if(agentHistory)agentHistory.dataset.agentTree=run?.treeId||viewTreeId;
  window.chatQueue?.setTarget(document.getElementById('directRunQueue'),run?{kind:'node',treeId:run.treeId||viewTreeId,nodeId:run.nodeId}:null);
  syncDirectRunComposerDraft(run);
  const node = nodes.find((item) => item.id === run?.nodeId);
  els.directRunDialogTitle.textContent = node?.title || run?.nodeId || "节点执行";
  els.directRunDialogStatus.textContent = run ? directRunDialogStatusLabel(run) : "等待执行";
  els.directRunDialogStatus.dataset.status = run?.status || "idle";
  if (els.directRunProgress) els.directRunProgress.textContent = directRunProgressText(run);
  renderDirectRunError(run);
  const conversationListSignature = viewTreeId+'\u0001'+projectRuns.map((item) => `${item.id}:${item.treeId}:${item.nodeId}:${item.status}:${nodes.find((nodeItem) => nodeItem.id === item.nodeId)?.title || ""}`).join("\u0001");
  if (conversationListSignature !== directRunConversationListSignature) {
    els.directRunConversationSelect.innerHTML = (run?'':'<option value="">选择已有会话…</option>')+projectRuns.map((item) => {
      const itemNode = item.treeId===viewTreeId?nodes.find((nodeItem) => nodeItem.id === item.nodeId):null;
      const treeTitle=treeRegistry?.trees?.find(t=>t.id===item.treeId)?.title||item.treeId;
      return `<option value="${attr(item.id)}" ${item.id === activeDirectRunId ? "selected" : ""}>${escapeHtml(treeTitle)} · ${escapeHtml(itemNode?.title || "节点")}（${escapeHtml(item.nodeId)}） · ${directRunStatusLabel(item.status)}</option>`;
    }).join("");
    directRunConversationListSignature = conversationListSignature;
  }
  if (els.directRunConversationSelect.value !== activeDirectRunId) els.directRunConversationSelect.value = activeDirectRunId;
  els.directRunConversationSelect.disabled = !projectRuns.length;
  els.directRunPrevBtn.disabled = runs.findIndex((item) => item.id === activeDirectRunId) <= 0;
  els.directRunNextBtn.disabled = runs.findIndex((item) => item.id === activeDirectRunId) >= runs.length - 1;
  const busy = isDirectRunBusy(run);
  const deleting = Boolean(run && directRunDeletingNodes.has(directRunNodeKey(run)));
  els.directRunSendBtn.disabled = !run || deleting || directRunSubmittingNodes.has(directRunNodeKey(run)) || window.chatQueue?.isSaving?.(document.getElementById('directRunQueue'));
  const submitting = Boolean(run && directRunSubmittingNodes.has(directRunNodeKey(run)));
  els.directRunSendBtn.textContent = window.chatQueue?.editLabel?.(document.getElementById('directRunQueue')) || (submitting ? (nodeMaterialPending.has(directRunNodeKey(run))?'等待资料保存…':'正在发送…') : directRunEditing ? '保存并重发' : busy ? '加入队列' : '发送');
  els.directRunSendBtn.title = directRunEditing ? '保存修改后的非空消息并重发' : ['failed', 'blocked', 'stopped', 'completed'].includes(run?.status) ? '输入新要求发送，或留空点击继续上一轮未完成的工作' : '发送消息';
  els.directRunMessageInput.placeholder = !directRunEditing && ['failed', 'blocked', 'stopped', 'completed'].includes(run?.status)
    ? '输入新的要求；也可留空点击发送，继续上一轮未完成的工作…'
    : '继续和当前节点对话，补充信息或要求下一步…';
  els.directRunEditHint.hidden = !directRunEditing;
  els.directRunCancelEditBtn.disabled = submitting;
  els.directRunStopBtn.hidden = !busy;
  els.directRunStopBtn.disabled = !run || run.status === 'stopping' || directRunStoppingNodes.has(directRunNodeKey(run));
  els.directRunStopBtn.textContent = run?.status === 'stopping' ? '停止中…' : '停止';
  els.directRunExportBtn.disabled = !run || run.status === 'draft' || directRunExportingNodes.has(directRunNodeKey(run));
  els.directRunActionStatus.textContent = run ? directRunActionNotices.get(directRunNodeKey(run)) || '' : '';
  els.directRunActionStatus.hidden = !els.directRunActionStatus.textContent;
  els.directRunMaterialsBtn.disabled = !run;
  els.directRunUseMaterials.checked = !run || directRunMaterialSelection.get(directRunNodeKey(run)) !== false;
  renderAttachmentDrafts();
  els.directRunDeleteBtn.disabled = !run || busy || deleting;
  els.directRunDeleteBtn.textContent = deleting ? "删除中…" : "删除";
  els.directRunDeleteBtn.title = busy ? "节点正在执行，完成后可删除对话" : "删除当前节点的全部对话记录，不删除节点";

  const transcript = els.directRunTranscript;
  const modelRequest = run?.modelRequest || run?.timing?.rounds?.at(-1) || run?.timing;
  const modelBadge = transcript.querySelector('[data-direct-run-model]');
  if (modelBadge && modelRequest?.model) modelBadge.textContent = `${modelRequest.model} · ${modelRequest.reasoningEffort === undefined ? '推理强度：旧记录未标注' : modelRequest.reasoningEffort === 'auto' ? '推理强度：模型默认（未指定）' : `推理强度 ${modelRequest.reasoningEffort}`}`;
  const output = directRunStreamValue(run, "output");
  const reasoning = directRunStreamValue(run, "reasoning");
  const streaming = !["completed", "failed", "blocked", "stopped"].includes(run?.status);
  const outputElement = transcript.querySelector("[data-direct-run-output] .directRunMarkdown");
  const process=directRunLiveParts(run).process;
  const processElement=transcript.querySelector('[data-direct-run-process]');
  const reasoningElement = transcript.querySelector("[data-direct-run-reasoning]");
  const typingElement = transcript.querySelector("[data-direct-run-typing]");
  const runChanged = (run?.id || "") !== directRunTranscriptRunId;
  const messagesChanged = directRunMessageSignature(run) !== directRunTranscriptMessageSignature;
  const outputShapeChanged = Boolean(output) !== Boolean(outputElement);
  const reasoningShapeChanged = Boolean(reasoning) !== Boolean(reasoningElement);
  const acceptanceShapeChanged = Boolean(directRunAcceptanceResult(run)) !== Boolean(transcript.querySelector('[data-direct-run-acceptance]'));
  const needsFullTranscript = runChanged || messagesChanged || outputShapeChanged || reasoningShapeChanged || acceptanceShapeChanged || Boolean(process)!==Boolean(processElement) || (!run && Boolean(directRunTranscriptRunId));
  const wasNearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 32;
  const previousScrollTop = transcript.scrollTop;

  if (needsFullTranscript) {
    const opened=new Set(runChanged?[]:[...transcript.querySelectorAll('details[open][data-direct-run-disclosure]')].map(e=>e.dataset.directRunDisclosure));
    directRunTranscriptRendering = true;
    transcript.innerHTML = directRunTranscriptHtml(run);
    for(const detail of transcript.querySelectorAll('details[data-direct-run-disclosure]'))detail.open=opened.has(detail.dataset.directRunDisclosure);
    directRunTranscriptRendering = false;
    directRunTranscriptRunId = run?.id || "";
    directRunTranscriptMessageSignature = directRunMessageSignature(run);
    if (runChanged && run) {
      directRunTranscriptFollowOutput = true;
      transcript.scrollTop = transcript.scrollHeight;
    } else if (directRunTranscriptFollowOutput && wasNearBottom) {
      transcript.scrollTop = transcript.scrollHeight;
    } else {
      transcript.scrollTop = previousScrollTop;
    }
  } else if (run) {
    const parallelElement = transcript.querySelector('[data-direct-run-parallel]');
    if (parallelElement) {
      const next = directRunParallelHtml(run);
      if (parallelElement._directRunHtml !== next) {
        const opened = new Set([...parallelElement.querySelectorAll('details[open]')].map(element => element.dataset.workerOutput));
        parallelElement.innerHTML = next;
        parallelElement._directRunHtml = next;
        for (const element of parallelElement.querySelectorAll('details')) element.open = opened.has(element.dataset.workerOutput);
      }
    }
    const eventsElement = transcript.querySelector("[data-direct-run-events]");
    const noticeElement=transcript.querySelector('[data-direct-run-completion-notice]');
    if(noticeElement){noticeElement.textContent=run.review&&['completed','failed','blocked','stopped'].includes(run.status)?'':directRunBrief(directRunCompletionNotice(run),'');noticeElement.hidden=!noticeElement.textContent;}
    const acceptanceElement=transcript.querySelector('[data-direct-run-acceptance]');
    if(acceptanceElement){const next=directRunAcceptanceHtml(run);if(next&&acceptanceElement._reportHtml!==next){const opened=[...acceptanceElement.querySelectorAll('details')].map(element=>element.open);const wrapper=document.createElement('template');wrapper.innerHTML=next;const replacement=wrapper.content.firstElementChild;replacement.querySelectorAll('details').forEach((element,index)=>{element.open=Boolean(opened[index]);});replacement._reportHtml=next;acceptanceElement.replaceWith(replacement);}}
    if (eventsElement) {
      const next = directRunEventsHtml(run);
      if (eventsElement._directRunHtml !== next) {eventsElement.innerHTML = next;eventsElement._directRunHtml = next;}
    }
    updateDirectRunStreamElement(reasoningElement, reasoning, streaming);
    updateDirectRunStreamElement(outputElement, output, streaming);
    updateDirectRunStreamElement(processElement,process,streaming);
    if (typingElement) typingElement.textContent = directRunTypingLabel(run);
    if (directRunTranscriptFollowOutput && wasNearBottom) transcript.scrollTop = transcript.scrollHeight;
  }
  for (const button of transcript.querySelectorAll('[data-direct-run-edit]')) button.disabled = busy || deleting || submitting;
}

function scheduleDirectRunDialogRender() {
  if (directRunRenderPending) return;
  directRunRenderPending = true;
  const flush = () => {
    directRunRenderPending = false;
    renderDirectRunDialog();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
  else setTimeout(flush, 50);
}

function selectAdjacentDirectRun(direction) {
  const runs = orderedDirectRuns();
  const index = runs.findIndex((item) => item.id === activeDirectRunId);
  const next = runs[index + direction];
  if (next) { activeDirectRunId = next.id; renderDirectRunDialog(); }
}

async function selectDirectRunConversation(runId) {
  const run=directRunStates.get(runId);if(!run)return;
  if(run.treeId!==viewTreeId)await switchViewedTree(run.treeId);
  activeDirectRunId=runId;renderDirectRunDialog();
}

async function continueDirectRun() {
  const run = directRunStates.get(activeDirectRunId);
  const rawMessage=String(els.directRunMessageInput?.value||'');
  const message = rawMessage.trim();
  const drafts = attachmentDrafts(run);
  const resume = !message && !drafts.length && !directRunEditing && ['failed', 'blocked', 'stopped', 'completed'].includes(run?.status);
  if (!run || (!message && !drafts.length && !resume) || drafts.some(d => d.status !== 'ready') || directRunDeletingNodes.has(directRunNodeKey(run)) || directRunSubmittingNodes.has(directRunNodeKey(run))) return;
  const sent = [...drafts];
  const editing = directRunEditing;
  directRunSubmittingNodes.add(directRunNodeKey(run));
  directRunActionNotices.delete(directRunNodeKey(run));
  renderDirectRunDialog();
  try {
  await waitForNodeMaterialSave(run);
  const node = nodes.find((item) => item.id === run.nodeId);
  const enqueueOnly=!editing&&!resume;
  const requestBody={
    prompt: message || (resume ? [
      '继续完成上一轮未完成的工作，沿用当前节点的对话和目标。先核对当前树、文件与已合入结果，只补做剩余部分，不重新执行成功步骤。',
      ...(run.error ? [`上一轮结束原因：${run.error}`] : []),
      ...(run.workspacePath ? [`上一轮未合入的隔离工作区：${run.workspacePath}。先检查可复用的产物；未经检查不要覆盖当前项目。`] : []),
      ...(run.parallel?.jobs?.length ? [`上一轮分支状态：${run.parallel.jobs.map(job => `${job.taskId}：${job.status}${job.error ? `（${job.error}）` : ''}`).join('；')}`] : [])
    ].join('\n') : '请分析本次提供的资料。'),
    useNodeMaterials: directRunMaterialSelection.get(directRunNodeKey(run)) !== false,
    attachments: sent.map(item => item.attachment.id),
    treeId: run.treeId || viewTreeId,
    fresh: false,
    open: false,
    progress: true,
    ...(resume && run.status === 'failed' && run.workerCompleted && run.workspacePath ? { resumeRunId: run.id } : {}),
    ...(editing ? { editMessageIndex: editing.messageIndex, sourceRunId: editing.runId } : {}),
    nodeId: run.nodeId
  };
  let payload;
  if(enqueueOnly){
    const key=directRunNodeKey(run),body={content:requestBody.prompt,attachments:requestBody.attachments,useNodeMaterials:requestBody.useNodeMaterials};
    const signature=JSON.stringify(body);let pending=directRunEnqueueRequests.get(key);
    if(!pending||pending.signature!==signature){pending={signature,clientMessageId:crypto.randomUUID()};directRunEnqueueRequests.set(key,pending);}
    await window.chatQueue.enqueue({kind:'node',treeId:requestBody.treeId,nodeId:run.nodeId},{clientMessageId:pending.clientMessageId,...body});
    directRunEnqueueRequests.delete(key);
    payload={queued:true};
  }else payload=await runCodex(requestBody);
  if (payload?.queued || payload?.id || payload?.runId) {
    directRunActionNotices.delete(directRunNodeKey(run));
    directRunEditing = null;
    if (run.status === 'draft'&&!payload.queued) directRunStates.delete(run.id);
    if (directRunNodeKey(directRunStates.get(activeDirectRunId)||run)===directRunNodeKey(run)&&els.directRunMessageInput.value === rawMessage) els.directRunMessageInput.value = "";
    for (const item of sent) { const index = drafts.indexOf(item); if (index >= 0) drafts.splice(index, 1); }
    if(!editing&&(!directRunTextDrafts.get(directRunNodeKey(run))||directRunTextDrafts.get(directRunNodeKey(run)).text===rawMessage))saveDirectRunDraft(run,'');
    if(editing&&directRunComposerNodeKey===directRunNodeKey(run))els.directRunMessageInput.value=editing.previousDraft;
    if(!payload.queued)beginDirectRunProgress(payload, { openDialog: true });
    if (node) setSaveState(`已继续${node.title || node.id}的对话`);
  }
  } catch(error) {
    directRunActionNotices.set(directRunNodeKey(run),`未发送：${error.message}。输入和附件已保留，可点击发送重试。`);
  } finally { directRunSubmittingNodes.delete(directRunNodeKey(run)); renderDirectRunDialog(); }
}

async function stopDirectRun() {
  const run = directRunStates.get(activeDirectRunId);
  if (!run || !isDirectRunBusy(run) || run.status === 'stopping') return;
  const key = directRunNodeKey(run);
  directRunStoppingNodes.add(key); renderDirectRunDialog();
  try {
    const {response, payload} = await readDirectRunResponse(`/api/codex/run/${encodeURIComponent(run.id)}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ treeId: run.treeId, nodeId: run.nodeId }) });
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    // Poll the authoritative result: a simultaneous completion must not regress
    // from stopped back to the earlier stopping response.
    await pollDirectRun(run.id);
    setSaveState('已请求停止；已保存的文件不会回滚');
  } catch (error) {
    directRunActionNotices.set(key, `停止请求未确认：${error.message}。正在重新读取状态；文件保存和工具清理可能仍在进行。`);
    setSaveState('停止请求未确认，正在重新连接');
  } finally {
    directRunStoppingNodes.delete(key);
    stopDirectRunPolling(run.id);
    void pollDirectRun(run.id);
    renderDirectRunDialog();
  }
}

async function exportDirectRun() {
  const run = directRunStates.get(activeDirectRunId);
  if (!run || run.status === 'draft') return;
  const key = directRunNodeKey(run);
  if (directRunExportingNodes.has(key)) return;
  directRunExportingNodes.add(key); renderDirectRunDialog();
  try {
    const response = await fetch('/api/codex/conversation/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ treeId: run.treeId, nodeId: run.nodeId }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    setSaveState(`对话已导出到桌面：${payload.path}`);
    directRunActionNotices.set(key, `已导出到桌面：${payload.path}`);
  } finally { directRunExportingNodes.delete(key); renderDirectRunDialog(); }
}

async function deleteDirectRunConversation() {
  const run = directRunStates.get(activeDirectRunId);
  if (!run || isDirectRunBusy(run)) return;
  const key = directRunNodeKey(run);
  if (run.status === 'draft') {
    cancelDirectRunEdit();directRunAttachmentDrafts.delete(key);saveDirectRunDraft(run,'');
    directRunStates.delete(run.id);renderDirectRunDialog();return;
  }
  if (directRunDeletingNodes.has(key)) return;
  directRunDeletingNodes.add(key);
  renderDirectRunDialog();
  try {
    const response = await fetch(`/api/codex/conversation?treeId=${encodeURIComponent(run.treeId || viewTreeId)}&nodeId=${encodeURIComponent(run.nodeId)}`, { method: "DELETE" });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    const ids = new Set(payload.deletedRunIds || []);
    for (const item of directRunStates.values()) if (directRunNodeKey(item) === key) ids.add(item.id);
    for (const id of ids) {
      deletedDirectRunIds.add(id);
      stopDirectRunPolling(id);
      directRunEtags.delete(id);
      directRunStates.delete(id);
    }
    directRunAttachmentDrafts.delete(key);
    cancelDirectRunEdit();saveDirectRunDraft(run,'');
    setSaveState(`已删除${run.nodeId}的对话；节点仍然保留，下次执行重新开始`);
  } finally {
    directRunDeletingNodes.delete(key);
    renderDirectRunDialog();
  }
}

// Bound only a UI control request, never the model turn or task lifetime.
// Keep the deadline until the response body is consumed as well.
async function readDirectRunResponse(url, options = {}, controller = new AbortController()) {
  const deadline = setTimeout(() => controller.abort(new Error('服务响应超时，正在重新连接')), 10000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const payload = response.status === 304 ? null : await response.json();
    return {response, payload};
  } finally { clearTimeout(deadline); }
}

function stopDirectRunPolling(runId) {
  const timer = directRunPollers.get(runId);
  if (timer) clearTimeout(timer);
  directRunPollers.delete(runId);
  const request = directRunPollRequests.get(runId);
  directRunPollRequests.delete(runId);
  request?.abort();
}

document.addEventListener('chat-queue-run',async event=>{
  const {target,runId}=event.detail||{};if(target?.kind!=='node'||!runId)return;
  const current=directRunStates.get(activeDirectRunId);
  if(!current||directRunNodeKey(current)!==directRunNodeKey(target))return;
  try{
    const response=await fetch(`/api/codex/run/${encodeURIComponent(runId)}`);if(!response.ok)return;
    const payload=(await response.json()).run;
    if(directRunNodeKey(directRunStates.get(activeDirectRunId))!==directRunNodeKey(target))return;
    if(current.status==='draft')directRunStates.delete(current.id);
    beginDirectRunProgress(payload,{openDialog:false});
  }catch(error){setSaveState(`队列已提交，读取执行进展失败：${error.message}`);}
});

document.addEventListener('parallel-agent-recovery',event=>{
  for(const run of directRunStates.values())if(run.parallel?.id===event.detail?.runId){
    stopDirectRunPolling(run.id);void pollDirectRun(run.id);
  }
});

async function pollDirectRun(runId) {
  if (deletedDirectRunIds.has(runId) || directRunPollRequests.has(runId)) return;
  const request = new AbortController();
  directRunPollRequests.set(runId, request);
  const active = () => !deletedDirectRunIds.has(runId) && directRunPollRequests.get(runId) === request;
  let delay = 200;
  try {
    const headers = {};
    const previousEtag = directRunEtags.get(runId);
    if (previousEtag) headers['if-none-match'] = previousEtag;
    const {response, payload} = await readDirectRunResponse(`/api/codex/run/${encodeURIComponent(runId)}?view=progress`, { headers }, request);
    if (!active()) return;
    if (response.status === 304) {
      const current = directRunStates.get(runId);
      if (current?.progressReadError) {
        delete current.progressReadError;
        scheduleDirectRunDialogRender();
      }
      refreshDirectRunClock(runId);
      if (!current || ["completed", "failed", "blocked", "stopped"].includes(current.status)) return;
    } else {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let run = payload.run;
      const previous=directRunStates.get(runId);
      if(!Array.isArray(run.messages)){
        if(!previous?.messages||previous.createdAt!==run.createdAt||run.messageCount!==previous.messages.length||["completed","failed","blocked","stopped"].includes(run.status)){
          const full=await readDirectRunResponse(`/api/codex/run/${encodeURIComponent(runId)}`,{},request);
          if(!full.response.ok)throw new Error(`HTTP ${full.response.status}`);
          run=full.payload.run;
        }else run={...run,messages:previous.messages};
      }
      if (!active()) return;
      const etag = response.headers.get('etag');
      if (etag) directRunEtags.set(runId, etag); else directRunEtags.delete(runId);
      run._progressReceivedAt = Date.now();
      if (run.parallel?.id) rememberCodexParallelRun({ id: run.parallel.id, status: run.parallel.status });
      directRunStates.set(runId, run);
      scheduleDirectRunDialogRender();
      if (["completed", "failed", "blocked", "stopped"].includes(run.status) && !directRunRelatedLive(run)) {
        stopDirectRunPolling(runId);
        if (run.appliedFiles?.length && run.treeId === viewTreeId) pollTreeChanges().catch(() => {});
        return;
      }
    }
  } catch (error) {
    if (!active()) return;
    const current = directRunStates.get(runId);
    if (current) {
      current.progressReadError = error.message;
      scheduleDirectRunDialogRender();
    }
    if (!current || !["starting", "running", "stopping"].includes(current.status)) return;
    delay = 1000;
  } finally {
    if (active()) {
      directRunPollRequests.delete(runId);
      const current = directRunStates.get(runId);
      if (current) current._progressCheckedAt = Date.now();
      // A stopped main session can still own related work that keeps changing.
      // Rescheduling only for live turns froze the status on "关联分工进行中"
      // forever, so the user never saw that work finish.
      if (current && (["starting", "running", "stopping"].includes(current.status)
        || ["completed", "failed", "blocked", "stopped"].includes(current.status) && directRunRelatedLive(current))) {
        const timer = directRunPollers.get(runId);
        if (timer) clearTimeout(timer);
        directRunPollers.set(runId, setTimeout(() => pollDirectRun(runId), delay));
      }
    }
  }
}

// No transcript, cards or Markdown work for an unchanged snapshot.
// Related work keeps its own lifetime after the main turn settles. Only these
// relationships mean "this turn is still waiting on someone else's execution".
function directRunRelatedLive(run) {
  return (run?.agentActivity?.links || []).some(link => link.runId
    && ['guided','resumed','continued','reused'].includes(link.relationship)
    && link.runStatus && !['stopped','completed','failed','blocked',''].includes(link.runStatus));
}

function refreshDirectRunClock(runId) {
  if (activeDirectRunId !== runId || !els.directRunDialog?.open || !els.directRunProgress) return;
  const text = directRunProgressText(directRunStates.get(runId));
  if (els.directRunProgress.textContent !== text) els.directRunProgress.textContent = text;
}

// The visible clock must keep moving even while an HTTP request is pending.
function maintainDirectRunProgress({ reconnect = false } = {}) {
  for (const run of directRunStates.values()) {
    const executing = ['starting', 'running', 'stopping'].includes(run.status);
    // A stopped/blocked snapshot is not an immutable resource: another tab or
    // a recovered owner may resume this same run. Observe the visible dialog
    // slowly without restarting execution or polling every historical run.
    const observed = typeof activeDirectRunId !== 'undefined' && activeDirectRunId === run.id
      && typeof els !== 'undefined' && els.directRunDialog?.open && run.status !== 'draft';
    if (!executing && (!observed || (!reconnect && Date.now() - (run._progressCheckedAt || 0) < 5000))) continue;
    refreshDirectRunClock(run.id);
    if (reconnect) stopDirectRunPolling(run.id);
    if (!directRunPollers.has(run.id) && !directRunPollRequests.has(run.id)) void pollDirectRun(run.id);
  }
}

async function restoreDirectRunConversations() {
  const {response, payload} = await readDirectRunResponse('/api/codex/runs');
  if (!response.ok) throw new Error(`历史记录读取失败：HTTP ${response.status}，不会清空已加载记录`);
  for (const run of payload.runs || []) {
    if (deletedDirectRunIds.has(run.id)) continue;
    run._progressReceivedAt = Date.now();
    const current=directRunStates.get(run.id);
    if(!current||String(run.updatedAt||'')>=String(current.updatedAt||''))directRunStates.set(run.id, run);
    if (['starting','running','stopping'].includes(run.status) && !directRunPollers.has(run.id)) pollDirectRun(run.id);
  }
  await restoreDirectRunDrafts();
  renderDirectRunDialog();
}

function beginDirectRunProgress(payload, { openDialog = true } = {}) {
  const runId = payload?.runId || payload?.id;
  if (!runId) return;
  payload._progressReceivedAt = Date.now();
  directRunStates.set(runId, payload);
  activeDirectRunId = runId;
  if (openDialog && !els.directRunDialog.open) els.directRunDialog.showModal();
  renderDirectRunDialog();
  stopDirectRunPolling(runId);
  pollDirectRun(runId);
}

/** Switching the target is free; only the send section spends a model turn. */
async function pinCodexThread(threadId) {
  try {
    await fetch("/api/codex/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId })
    });
    setSaveState(threadId ? "下次发送会发到这条会话" : "下次发送会新开一条会话");
  } catch (error) {
    setSaveState(`换会话失败: ${error.message}`);
  }
  await openCodexThreadMenu();
}

async function rotateCodexContext(threadId) {
  if (!threadId) return;
  closeCodexThreadMenu();
  els.openInCodexBtn.disabled = true;
  els.codexThreadsBtn.disabled = true;
  setSaveState("正在总结关键决策并建立短上下文会话...");
  try {
    const res = await fetch("/api/codex/context/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId, archiveOld: true, open: true })
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    const archiveNote = payload.archiveWarning ? "；旧会话归档失败但仍可继续" : "；旧会话已归档保留";
    const checkpointNote = payload.checkpointWarning ? "；摘要服务异常，已安全沿用上一代记忆" : "";
    setSaveState(`已换到短上下文：保留 ${payload.recentTurns} 轮近期纠错${checkpointNote}${archiveNote}`);
  } catch (error) {
    setSaveState(`上下文换代失败: ${error.message}`);
  } finally {
    els.openInCodexBtn.disabled = false;
    els.codexThreadsBtn.disabled = false;
  }
}

async function pollMainContextLifecycle() {
  const res = await fetch("/api/codex/context/status", { cache: "no-store" });
  if (!res.ok) return;
  const payload = await res.json();
  const context = payload.context || {};
  const rotation = context.lastRotation || null;
  const rotationKey = rotation?.rotatedAt ? `${rotation.threadId}:${rotation.rotatedAt}` : "";
  const warningKey = context.status === "rotation_failed" && context.warning
    ? `${context.threadId}:${context.generation}:${context.warning}`
    : "";
  let seenRotation = "";
  let seenWarning = "";
  try {
    seenRotation = localStorage.getItem("taskTree.contextRotationSeen") || "";
    seenWarning = localStorage.getItem("taskTree.contextRotationWarningSeen") || "";
  } catch {
    // Status remains useful even when storage is unavailable.
  }
  if (rotationKey && rotationKey !== seenRotation) {
    try { localStorage.setItem("taskTree.contextRotationSeen", rotationKey); } catch {}
    const reason = rotation.reason === "context_compaction" ? "检测到上下文压缩" : "上下文达到上限";
    setSaveState(`${reason}，已自动换到短上下文；目标和当前进度已保留`);
    return;
  }
  if (warningKey && warningKey !== seenWarning) {
    try { localStorage.setItem("taskTree.contextRotationWarningSeen", warningKey); } catch {}
    setSaveState(context.warning);
  }
}

function codexMenuGroup(title) {
  const label = document.createElement("p");
  label.className = "codexThreadGroup";
  label.textContent = title;
  return label;
}

/**
 * A place to tell Codex something the presets do not cover.
 *
 * The presets are built from the tree and stay correct on their own, but they can only say the
 * three things the tree knows about. This is the way to say anything else without leaving the page
 * for the chat window. The draft is kept because the menu closes on every send.
 */
function codexAskBox() {
  const wrap = document.createElement("div");
  wrap.className = "codexAsk";

  const input = document.createElement("textarea");
  input.className = "codexAskInput";
  input.rows = 3;
  input.placeholder = "直接跟 Codex 说…（Ctrl+Enter 发送）";
  try {
    input.value = localStorage.getItem("taskTree.codexDraft") || "";
  } catch {
    // a missing draft is not worth reporting
  }
  input.addEventListener("input", () => {
    try {
      localStorage.setItem("taskTree.codexDraft", input.value);
    } catch {
      // ignore storage errors
    }
  });

  const send = document.createElement("button");
  send.type = "button";
  send.className = "codexAskSend";
  send.textContent = "发送";

  const submit = async () => {
    const text = input.value.trim();
    if (!text) {
      setSaveState("先写点要 Codex 做的事");
      return;
    }
    const ok = await runCodex({ prompt: text });
    if (!ok) return;
    input.value = "";
    try {
      localStorage.removeItem("taskTree.codexDraft");
    } catch {
      // ignore storage errors
    }
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit();
    }
  });
  send.addEventListener("click", submit);

  wrap.append(input, send);
  return wrap;
}

let codexParallelRunId = "";
let codexParallelPollTimer = null;
let codexParallelPollRequest = null;
let codexParallelRun = null;
let codexParallelBranchPlanning = false;
const codexParallelStorageKey = `task-tree:codex-parallel:${location.origin}${location.pathname}`;

const parallelStatusLabels = {
  planned: "等待执行",
  queued: "等待执行",
  preparing: "准备中",
  running: "执行中",
  paused: "已暂停",
  pausing: "暂停中",
  completed: "已完成",
  failed: "失败",
  blocked: "待补充条件或上游完成"
};

function parallelRunTerminal(run) {
  if (run?.status === "failed") return true;
  if (run?.status !== "accepted") return false;
  return !["queued", "running"].includes(run.result?.cleanup?.status);
}

function parallelRunNeedsPolling(run) {
  if (["planning", "queued", "preparing", "running", "paused", "applying", "checking"].includes(run?.status)) return true;
  return run?.status === "accepted" && ["queued", "running"].includes(run.result?.cleanup?.status);
}

function parallelPollDelay(run) {
  return run?.status === "planning" ? 500 : 1000;
}

function rememberCodexParallelRun(run) {
  if (!run?.id) return;
  try {
    if (run.status === "accepted" && parallelRunTerminal(run)) localStorage.removeItem(codexParallelStorageKey);
    else localStorage.setItem(codexParallelStorageKey, run.id);
  } catch {
    // The in-memory run still works when storage is unavailable.
  }
}

function rememberedCodexParallelRunId() {
  try { return localStorage.getItem(codexParallelStorageKey) || ""; } catch { return ""; }
}

function forgetCodexParallelRun() {
  try { localStorage.removeItem(codexParallelStorageKey); } catch { /* optional persistence */ }
}

function parallelStageFor(run) {
  if (run?.status === "accepted") return "completed";
  if (run?.status === "planning" || (run?.status === "failed" && !run.jobs?.length)) return "planning";
  return "execution";
}

function renderParallelStageRail(run = { status: "planning" }) {
  const activeStage = parallelStageFor(run);
  const order = ["planning", "execution", "completed"];
  const activeIndex = order.indexOf(activeStage);
  els.codexParallelStageRail?.classList.toggle("is-error", run?.status === "failed");
  els.codexParallelStageRail?.querySelectorAll(".codexParallelStage").forEach((stage, index) => {
    stage.classList.toggle("is-complete", index < activeIndex);
    stage.classList.toggle("is-active", index === activeIndex);
    stage.setAttribute("aria-current", index === activeIndex ? "step" : "false");
  });
}

function humanizeParallelTitle(value, fallback = "并行任务") {
  return String(value || fallback)
    .replace(/业务场景代理夹具/g, "业务测试场景")
    .replace(/根目标语义回归/g, "目标一致性校验")
    .replace(/状态同步提示契约/g, "状态同步规则")
    .replace(/契约/g, "规则")
    .replace(/夹具/g, "测试场景")
    .replace(/语义回归/g, "目标校验")
    .trim();
}

function parallelTaskSummary(job) {
  return String(job?.summary || job?.instruction || "等待任务说明").trim();
}

function parallelDeliveryCounts(jobs=[]) {
  const leaves=jobs.filter(job=>job.status!=='delegated'&&!job.splitChildren?.length);
  return {completed:leaves.filter(job=>job.status==='completed').length,total:leaves.length,delegated:jobs.length-leaves.length};
}
function parallelStatusText(run) {
  if (!run) return "正在准备";
  const jobs = run.jobs || [];
  const {completed,total,delegated} = parallelDeliveryCounts(jobs);
  if (run.status === "planning") return "正在生成并行计划";
  if (run.status === "queued" || run.status === "preparing") return `已规划 ${jobs.length} 个 Worker，正在准备执行`;
  if (run.status === "running") {
    const activity=run.branchActivity;
    const work=activity?[`分支模型请求 ${activity.requests} 在途`,activity.waitingForUpstream&&`等上游 ${activity.waitingForUpstream}`,activity.preparing&&`准备 ${activity.preparing}`,
      activity.integrating&&`整合 ${activity.integrating}`,activity.tools&&`工具 ${activity.tools}`,
      activity.retrying&&`重试 ${activity.retrying}`].filter(Boolean).join(' · '):'分支正在推进';
    return `${completed}/${total} 已交付 · ${work}${delegated?` · ${delegated} 已交棒`:''}`;
  }
  if (run.status === "applying") return `${completed}/${total} 已交付，正在自动应用结果`;
  if (run.status === "checking") return `${completed}/${total} 已交付，正在最终验收`;
  if (run.status === "accepted") return `已完成并自动应用 ${completed}/${total} 个执行分支；${delegated} 个协调分支已交棒`;
  if (run.status === "failed") {
    const partial=run.result?.partialIntegration;
    const suffix=partial?`；${partial.appliedFiles?.length?`${partial.appliedFiles.length} 个文件已合入主项目`:'已完成成果保留在候选'}，续跑只重试未完成分支`:'';
    return `${run.error ? `失败：${run.error}` : `运行失败，${completed}/${total} 已交付`}${suffix}`;
  }
  return run.status || "正在准备";
}

function syncParallelAppendNodeOptions(run) {
  if (!els.codexParallelAppendNode) return;
  const previous = els.codexParallelAppendNode.value;
  els.codexParallelAppendNode.textContent = "";
  const candidates = nodes.filter((node) => node.id !== "ROOT");
  const fallbackId = run?.goal?.stageNodeId || nextFocusId || currentFocusId || candidates[0]?.id || "";
  for (const node of candidates.length ? candidates : [{ id: fallbackId, title: fallbackId }]) {
    const option = document.createElement("option");
    option.value = node.id;
    option.textContent = `${node.id} · ${node.title || node.id}`;
    els.codexParallelAppendNode.append(option);
  }
  els.codexParallelAppendNode.value = candidates.some((node) => node.id === previous)
    ? previous
    : (candidates.some((node) => node.id === fallbackId) ? fallbackId : els.codexParallelAppendNode.options[0]?.value || "");
}

function parallelJobRow(job, index) {
  const row = document.createElement("tr");
  row.dataset.taskId = job.taskId;

  const statusCell = document.createElement("td");
  const status = document.createElement("span");
  status.className = `codexParallelJobStatus ${job.status || "planned"}`;
  status.textContent = job.status==='delegated'?'已交棒':parallelStatusLabels[job.status] || job.status || "等待执行";
  statusCell.append(status);

  const branchCell = document.createElement("td");
  const head = document.createElement("div");
  head.className = "codexParallelBranchHead";
  const number = document.createElement("span");
  number.className = "codexParallelBranchNumber";
  number.textContent = String(index + 1).padStart(2, "0");
  const title = document.createElement("strong");
  title.className = "codexParallelBranchTitle";
  title.textContent = humanizeParallelTitle(job.title, job.taskId);
  head.append(number, title);
  {
    const button=document.createElement('button');button.type='button';button.className='codexParallelThreadLink';
    button.dataset.agentRun=codexParallelRunId;button.dataset.agentTask=job.taskId;button.textContent='查看进展 / 对话';
    head.append(button);
  }
  const context = document.createElement("span");
  context.className = "codexParallelContextBadge";
  context.textContent = job.contextResumed
    ? "已复用历史对话"
    : (Number(job.contextGeneration) > 1 ? "已续接历史对话" : "独立对话");
  branchCell.append(head, context);
  const id = document.createElement("small");
  id.className = "codexParallelTaskId";
  id.textContent = `任务 ID：${job.taskId}`;
  branchCell.append(id);

  const taskCell = document.createElement("td");
  const task = document.createElement("div");
  task.className = "codexParallelTaskText";
  task.textContent = parallelTaskSummary(job);
  taskCell.append(task);
  if(job.activity?.label){
    const activity=document.createElement('small');activity.textContent=job.activity.label;taskCell.append(activity);
  }
  if (job.error) {
    const error = document.createElement("div");
    error.className = "codexParallelJobError";
    error.textContent = job.error;
    taskCell.append(error);
  }
  if (job.failure?.code) {
    const failure = document.createElement("small");
    failure.className = "codexParallelFailureMeta";
    failure.textContent = `失败代码：${job.failure.code}${job.failure.stage ? ` · ${job.failure.stage}` : ""}`;
    taskCell.append(failure);
  }
  if (job.appliedFileCount) {
    const applied = document.createElement("small");
    applied.className = "codexParallelAppliedMeta";
    applied.textContent = `已合入主项目 ${job.appliedFileCount} 个文件，整体尚待验收`;
    taskCell.append(applied);
  }

  row.append(statusCell, branchCell, taskCell);
  return row;
}

function renderParallelEvidenceReceipt(receipt) {
  const status = {passed:'复验通过',failed:'复验未通过',blocked:'复验待继续'}[receipt?.status];
  els.codexParallelEvidenceResult.textContent = status ? `${status}（${receipt.revision.slice(0, 10)}）：${receipt.reason}` : '';
}

async function submitParallelEvidenceReview() {
  const input = els.codexParallelEvidenceFile;
  const file = input.files?.[0];
  input.value = '';
  const runId = codexParallelRunId;
  const button = els.codexParallelEvidenceReview;
  if (!file || !runId || button.disabled) return;
  button.disabled = true;
  els.codexParallelEvidenceResult.textContent = '正在核对所选版本的证据…';
  try {
    if (file.size > 300_000) throw new Error('请提供精简后的证据摘要');
    let manifest;
    try { manifest = JSON.parse(await file.text()); }
    catch { throw new Error('请选择有效的 JSON 证据清单'); }
    const response = await fetch(`/api/codex/parallel/${encodeURIComponent(runId)}/evidence-recheck`, {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(manifest)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '没有取得复验回执');
    if (runId === codexParallelRunId) {
      codexParallelRun.evidenceRecheck = payload.receipt;
      renderParallelEvidenceReceipt(payload.receipt);
    }
  } catch (error) {
    if (runId === codexParallelRunId) els.codexParallelEvidenceResult.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function renderParallelRun(run) {
  if (!run) return;
  codexParallelRun = run;
  codexParallelRunId = run.id;
  rememberCodexParallelRun(run);
  if (els.parallelOpenTree) els.parallelOpenTree.hidden = !run.branchTree;
  if(els.parallelOpenSourceTree)els.parallelOpenSourceTree.hidden=!run.sourceTree?.id;
  renderParallelStageRail(run);

  const objective = run.objective || run.goal?.immediate || "";
  if (objective && document.activeElement !== els.codexParallelObjective) els.codexParallelObjective.value = objective;
  const canReplan = run.status === "failed";
  els.codexParallelEvidenceControls.hidden = !["failed", "blocked", "stopped", "completed", "accepted"].includes(run.status);
  renderParallelEvidenceReceipt(run.evidenceRecheck);
  els.codexParallelResume.hidden = !canReplan || !(run.jobs || []).length;
  els.codexParallelResume.disabled = !canReplan || codexParallelBranchPlanning;
  els.codexParallelObjectiveBar.hidden = !["planning", "failed"].includes(run.status);
  els.codexParallelObjective.disabled = run.status === "planning";
  els.codexParallelRegenerate.hidden = !canReplan;
  els.codexParallelRegenerate.disabled = !canReplan;

  els.codexParallelRows.textContent = "";
  for (const [index, job] of (run.jobs || []).entries()) {
    els.codexParallelRows.append(parallelJobRow(job, index));
  }
  els.codexParallelTableWrap.hidden = !(run.jobs || []).length;

  const {completed,total,delegated} = parallelDeliveryCounts(run.jobs);
  els.codexParallelGoalReview.hidden = false;
  els.codexParallelGoalLabel.textContent = "本轮目标";
  els.codexParallelGoalText.textContent = objective || "按当前任务树自动推进";
  els.codexParallelGoalStatus.textContent = run.status === "accepted" ? "完成" : (run.status === "failed" ? "失败" : "当前进度");
  els.codexParallelGoalResult.textContent = `${completed}/${total} 个执行分支已交付；${delegated} 个协调分支已交棒`;
  if(els.codexParallelDeliveryTarget){
    const target=run.deliveryTarget;
    els.codexParallelDeliveryTarget.hidden=!target;
    els.codexParallelDeliveryTarget.textContent=target
      ?`成果目标：${target.treeId} · ${target.path} · ${target.nodeId}（${target.status==='applied'?'已合入并通过验收':target.status==='candidate-integrated'?'已写入候选，等待整体验收':target.status==='unverified'?'合入回执缺少目标树差异':'等待汇总回写'}）`
      :'';
  }
  els.codexParallelState.textContent = parallelStatusText(run);

  syncParallelAppendNodeOptions(run);
  const appendable = ["queued", "preparing", "running"].includes(run.status);
  els.codexParallelPlanTools.hidden = !appendable;
  els.codexParallelAddBranch.disabled = !appendable || codexParallelBranchPlanning;
}

function resetParallelDialog() {
  stopCodexParallelPolling();
  codexParallelRunId = "";
  codexParallelRun = null;
  codexParallelBranchPlanning = false;
  if (els.parallelOpenTree) els.parallelOpenTree.hidden = true;
  els.codexParallelRows.textContent = "";
  els.codexParallelTableWrap.hidden = true;
  els.codexParallelGoalReview.hidden = true;
  els.codexParallelPlanTools.hidden = true;
  els.codexParallelObjectiveBar.hidden = false;
  els.codexParallelObjective.disabled = true;
  els.codexParallelRegenerate.hidden = true;
  els.codexParallelRegenerate.disabled = true;
  els.codexParallelResume.hidden = true;
  els.codexParallelResume.disabled = true;
  els.codexParallelEvidenceControls.hidden = true;
  renderParallelEvidenceReceipt();
  els.codexParallelState.textContent = "正在准备";
  renderParallelStageRail();
}

function stopCodexParallelPolling() {
  clearTimeout(codexParallelPollTimer);
  codexParallelPollTimer = null;
  const request = codexParallelPollRequest;
  codexParallelPollRequest = null;
  request?.abort();
}

async function pollCodexParallelRun() {
  if (!codexParallelRunId || !els.codexParallelDialog.open) return false;
  if (codexParallelPollRequest) return true;
  clearTimeout(codexParallelPollTimer);
  codexParallelPollTimer = null;
  const runId = codexParallelRunId, request = new AbortController();
  codexParallelPollRequest = request;
  const current = () => codexParallelPollRequest === request && codexParallelRunId === runId && els.codexParallelDialog.open;
  let delay = 5000;
  try {
    const {response,payload} = await readDirectRunResponse(`/api/codex/parallel/${encodeURIComponent(runId)}?view=progress`, {}, request);
    if (!current()) return false;
    if (response.status === 404 || response.status === 410) {
      forgetCodexParallelRun();
      codexParallelRunId = '';
      return false;
    }
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    if (!payload.run || payload.run.id !== runId) throw new Error('运行记录与当前对话不符，正在重新连接');
    renderParallelRun(payload.run);
    if (parallelRunNeedsPolling(payload.run)) delay = parallelPollDelay(payload.run);
    return true;
  } catch (error) {
    if (current()) els.codexParallelState.textContent = `读取状态失败，正在重连：${error.message}`;
    return true;
  } finally {
    if (codexParallelPollRequest === request) {
      codexParallelPollRequest = null;
      // A visible terminal snapshot can be resumed by another page or owner.
      if (codexParallelRunId === runId && els.codexParallelDialog.open)
        codexParallelPollTimer = setTimeout(pollCodexParallelRun, delay);
    }
  }
}

async function generateCodexParallelPlan() {
  const objective = els.codexParallelObjective?.value.trim() || "";
  stopCodexParallelPolling();
  forgetCodexParallelRun();
  resetParallelDialog();
  els.codexParallelState.textContent = "正在生成并行计划";
  try {
    const response = await fetch("/api/codex/parallel/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ objective, treeId: viewTreeId,
        ...(workspaceMode === 'subtree' ? { subtree: activeSubtreePath } : {}),
        ...(selectedId ? { nodeId: selectedId } : {}) })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    renderParallelRun(payload.run);
    if (parallelRunNeedsPolling(payload.run)) codexParallelPollTimer = setTimeout(pollCodexParallelRun, parallelPollDelay(payload.run));
  } catch (error) {
    els.codexParallelState.textContent = error.message;
    els.codexParallelObjective.disabled = false;
    els.codexParallelRegenerate.hidden = false;
    els.codexParallelRegenerate.disabled = false;
  }
}

async function resumeCodexParallelRun() {
  const savedId = rememberedCodexParallelRunId();
  if (!savedId) return false;
  stopCodexParallelPolling();
  codexParallelRunId = savedId;
  return pollCodexParallelRun();
}

async function openCodexParallelDialog() {
  closeCodexThreadMenu();
  stopCodexParallelPolling();
  resetParallelDialog();
  if (!els.codexParallelDialog.open) els.codexParallelDialog.showModal();
  if (!(await resumeCodexParallelRun())) {
    els.codexParallelObjective.value = "";
    els.codexParallelState.textContent = '暂无并行运行。点击节点的执行按钮，模型会按需拆分。';
  }
}

async function planCodexParallelBranch() {
  if (!codexParallelRunId || !codexParallelRun || codexParallelBranchPlanning) return;
  const nodeId = els.codexParallelAppendNode?.value || codexParallelRun.goal?.stageNodeId || "";
  codexParallelBranchPlanning = true;
  els.codexParallelAddBranch.disabled = true;
  els.codexParallelState.textContent = `正在为 ${nodeId} 生成并加入新 Worker`;
  try {
    const planResponse = await fetch(`/api/codex/parallel/${codexParallelRunId}/branch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId,
        objective: codexParallelRun.objective || ""
      })
    });
    const planPayload = await planResponse.json();
    if (!planResponse.ok) throw new Error(planPayload.error || `HTTP ${planResponse.status}`);

    renderParallelRun(planPayload.run);
    if (parallelRunNeedsPolling(planPayload.run)) {
      clearTimeout(codexParallelPollTimer);
      codexParallelPollTimer = setTimeout(pollCodexParallelRun, 300);
    }
  } catch (error) {
    els.codexParallelState.textContent = error.message;
  } finally {
    codexParallelBranchPlanning = false;
    els.codexParallelAddBranch.disabled = !["queued", "preparing", "running"].includes(codexParallelRun?.status);
  }
}

async function retryFailedCodexParallelRun() {
  if (!codexParallelRunId || codexParallelRun?.status !== "failed" || codexParallelBranchPlanning) return;
  codexParallelBranchPlanning = true;
  els.codexParallelResume.disabled = true;
  els.codexParallelState.textContent = "正在保留已完成分支并续跑失败任务";
  try {
    const response = await fetch(`/api/codex/parallel/${codexParallelRunId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    renderParallelRun(payload.run);
    if (parallelRunNeedsPolling(payload.run)) {
      clearTimeout(codexParallelPollTimer);
      codexParallelPollTimer = setTimeout(pollCodexParallelRun, 300);
    }
  } catch (error) {
    els.codexParallelState.textContent = `续跑失败：${error.message}`;
  } finally {
    codexParallelBranchPlanning = false;
    els.codexParallelResume.disabled = codexParallelRun?.status !== "failed";
  }
}

function renderCodexThreadMenu({ threads = [], systemThreads = [], systemThreadCount = systemThreads.length, pinned = "", presets = [] } = {}) {
  const menu = els.codexThreadMenu;
  menu.textContent = "";
  menu.append(codexMenuGroup("发什么（发到下面选中的会话）"));
  menu.append(codexAskBox());

  for (const preset of presets) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "codexThreadItem";
    item.append(document.createTextNode(preset.label));
    if (preset.blocked || preset.hint) {
      const meta = document.createElement("span");
      meta.className = "codexThreadMeta";
      meta.textContent = preset.blocked || preset.hint;
      item.append(meta);
    }
    if (preset.blocked) {
      item.disabled = true;
      item.classList.add("blocked");
    } else {
      item.addEventListener("click", () => runCodex({ preset: preset.id }));
    }
    menu.append(item);
  }

  const parallel = document.createElement("button");
  parallel.type = "button";
  parallel.id = "codexParallelMenuItem";
  parallel.className = "codexThreadItem";
  parallel.textContent = "⇉ 查看并行运行进度";
  parallel.addEventListener("click", openCodexParallelDialog);
  menu.append(parallel);

  menu.append(document.createElement("hr"), codexMenuGroup("发到哪"));

  const fresh = document.createElement("button");
  fresh.type = "button";
  fresh.className = pinned ? "codexThreadItem" : "codexThreadItem current";
  fresh.textContent = `${pinned ? "" : "● "}＋ 新开一条会话`;
  fresh.addEventListener("click", () => pinCodexThread(""));
  menu.append(fresh);

  if (pinned) {
    const rotate = document.createElement("button");
    rotate.type = "button";
    rotate.className = "codexThreadItem";
    const title = document.createElement("span");
    title.className = "codexThreadTitle";
    title.textContent = "⇢ 总结并换到短上下文";
    const meta = document.createElement("span");
    meta.className = "codexThreadMeta";
    meta.textContent = "保留目标、产品方向、最新纠错、决策、证据和下一步";
    rotate.append(title, meta);
    rotate.addEventListener("click", () => rotateCodexContext(pinned));
    menu.append(rotate);
  }

  for (const thread of threads) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = thread.id === pinned ? "codexThreadItem current" : "codexThreadItem";

    // One line per conversation: several turns of the same prompt look like one wall of text
    // when they are allowed to wrap, and then the list is unreadable exactly when it is longest.
    const title = document.createElement("span");
    title.className = "codexThreadTitle";
    title.textContent = `${thread.id === pinned ? "● " : ""}${thread.active ? "◉ " : ""}${thread.name || thread.preview || thread.id.slice(0, 8)}`;
    item.append(title);

    const meta = document.createElement("span");
    meta.className = "codexThreadMeta";
    const when = thread.updatedAt ? new Date(thread.updatedAt * 1000).toLocaleString() : "";
    const project = thread.cwd || "";
    meta.textContent = [thread.active ? "运行中" : "已结束", project, when, thread.name ? thread.preview : ""].filter(Boolean).join(" · ");
    item.append(meta);

    item.addEventListener("click", () => pinCodexThread(thread.id));
    menu.append(item);
  }

  if (!threads.length) {
    const empty = document.createElement("p");
    empty.className = "codexThreadEmpty";
    empty.textContent = "这个项目还没有 Codex 会话";
    menu.append(empty);
  }

  if (systemThreads.length) {
    const details = document.createElement("details");
    details.className = "codexThreadSystemDetails";
    const summary = document.createElement("summary");
    summary.textContent = `任务图内部会话（已收纳 ${systemThreadCount} 条）`;
    details.append(summary);
    const labels = {
      planner: "自动规划",
      "branch-planner": "新增分支规划",
      worker: "并行分支",
      coordinator: "执行协调",
      sync: "任务树同步",
      internal: "内部任务"
    };
    const grouped = new Map();
    for (const thread of systemThreads) {
      const kind = thread.kind || "internal";
      if (!grouped.has(kind)) grouped.set(kind, []);
      grouped.get(kind).push(thread);
    }
    const visibleSystemThreads = [];
    for (const [kind, group] of grouped) {
      if (kind === "worker") visibleSystemThreads.push(...group.map((thread) => ({ thread, kind, count: 1 })));
      else visibleSystemThreads.push({ thread: group[0], kind, count: group.length });
    }
    for (const { thread, kind, count } of visibleSystemThreads) {
      const item = document.createElement("a");
      item.className = "codexThreadSystemItem";
      item.href = `codex://threads/${encodeURIComponent(thread.id)}`;
      const title = document.createElement("span");
      title.className = "codexThreadTitle";
      title.textContent = kind === "worker"
        ? (thread.name || labels[kind])
        : labels[kind] || "内部任务";
      const meta = document.createElement("span");
      meta.className = "codexThreadMeta";
      const when = thread.updatedAt ? new Date(thread.updatedAt * 1000).toLocaleString() : "";
      meta.textContent = [count > 1 ? `${count} 条历史` : "", when, "打开"].filter(Boolean).join(" · ");
      item.append(title, meta);
      details.append(item);
    }
    menu.append(details);
  }

  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "codexThreadItem";
  refresh.textContent = "↻ 刷新会话";
  refresh.addEventListener("click", () => loadCodexThreadMenu(0, true));
  menu.append(refresh);
}

async function loadCodexThreadMenu(attempt = 0, refresh = false) {
  try {
    const res = await fetch(refresh ? "/api/codex/threads?refresh=1" : "/api/codex/threads");
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    renderCodexThreadMenu(payload);
    if ((payload.cache === "warming" || payload.cache === "refreshing") && attempt < 30) {
      const loading = document.createElement("p");
      loading.className = "codexThreadEmpty";
      loading.textContent = payload.cache === "refreshing" ? "正在刷新，旧列表仍可选择" : "历史会话正在后台读取，不影响直接发送";
      els.codexThreadMenu.append(loading);
      codexThreadRefreshTimer = setTimeout(() => {
        if (!els.codexThreadMenu.classList.contains("hidden")) loadCodexThreadMenu(attempt + 1);
      }, 1000);
    } else if (!els.codexThreadMenu.classList.contains("hidden")) {
      codexThreadRefreshTimer = setTimeout(() => loadCodexThreadMenu(0, true), 3000);
    }
  } catch (error) {
    els.codexThreadMenu.innerHTML = "";
    const failed = document.createElement("p");
    failed.className = "codexThreadEmpty";
    failed.textContent = `读不到会话列表: ${error.message}`;
    els.codexThreadMenu.append(failed);
  }
}

async function openCodexThreadMenu() {
  els.codexThreadMenu.classList.remove("hidden");
  els.codexThreadsBtn.setAttribute("aria-expanded", "true");
  els.codexThreadMenu.innerHTML = "";
  els.codexThreadMenu.append(codexMenuGroup("正在打开，可先直接发送"), codexAskBox());
  await loadCodexThreadMenu();
}

// The plain click runs the tree's own next step. Embedding the graph into a chat used to be the
// default, which only made sense while the chat was where the graph lived; from the full page it
// would spend a turn to show what is already on screen. It stays in the menu.
els.openInCodexBtn?.addEventListener("click", () => {
  runDirectNode(selectedId || nextFocusId).catch(error => setSaveState(error.message));
});

// The loop used to mean "copy this command, switch to Codex, paste, press enter". Now that the
// page can start a turn itself, the chain bar spends that same turn on one click.
els.chainRunBtn?.addEventListener("click", () => runCodex({ preset: "chain" }));

function closeProjectMenu() {
  els.projectMenu?.classList.add("hidden");
  els.projectSwitchBtn?.setAttribute("aria-expanded", "false");
}

/**
 * Every project has its own server on its own fixed port, so switching means starting that one
 * (if it is asleep) and moving this window there. Its tree, its chain and its Codex conversation
 * all come with it, because they live in that project, not in this window.
 */
async function switchProject(root, name) {
  closeProjectMenu();
  setSaveState(`正在打开 ${name}...`);
  try {
    if (dirty || saveInFlightPromise) await saveTree();
    if (window.taskTreeRemote?.switchProject(root)) return;
    const res = await fetch("/api/projects/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root })
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    window.location.href = projectRuntimeUrl(payload);
  } catch (error) {
    setSaveState(`打不开 ${name}: ${error.message}`);
  }
}

function renderProjectMenu({ projects = [], loading = false, error = "" } = {}) {
  const menu = els.projectMenu;
  const focusedProjectRoot = menu.contains(document.activeElement) ? document.activeElement.dataset.projectRoot : undefined;
  menu.textContent = "";
  const heading = text => {
    const label = document.createElement("p");
    label.className = "projectMenuHeading";
    label.setAttribute("role", "presentation");
    label.textContent = text;
    menu.append(label);
  };
  heading("IDE 项目与对话");
  const remote = document.createElement('button');
  remote.type = 'button'; remote.className = 'projectItem'; remote.setAttribute('role', 'menuitem');
  remote.textContent = 'SSH 远程工作区…';
  remote.addEventListener('click', () => { closeProjectMenu(); window.taskTreeRemote?.open(); });
  menu.append(remote);
  if (loading || error || !projects.length) {
    const empty = document.createElement("p");
    empty.className = "codexThreadEmpty";
    empty.textContent = loading ? "正在读取其它项目…" : error ? `读不到其它项目: ${error}` : "本机还没有别的任务图项目";
    menu.append(empty);
    if (focusedProjectRoot) [...menu.querySelectorAll('[data-project-root]')].find(item => item.dataset.projectRoot === focusedProjectRoot)?.focus();
    return;
  }

  for (const project of projects) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.className = project.current ? "projectItem current" : "projectItem";
    item.dataset.projectRoot = project.root;
    item.append(document.createTextNode(`${project.current ? "● " : ""}${project.name}`));

    const meta = document.createElement("span");
    meta.className = "codexThreadMeta";
    meta.textContent = `${project.root} · :${project.port}`;
    item.append(meta);

    if (project.current) item.disabled = true;
    else item.addEventListener("click", () => switchProject(project.root, project.name));
    menu.append(item);
  }
  if (focusedProjectRoot) [...menu.querySelectorAll('[data-project-root]')].find(item => item.dataset.projectRoot === focusedProjectRoot)?.focus();
}

let projectMenuRequestSequence = 0;
async function openProjectMenu() {
  const sequence = ++projectMenuRequestSequence;
  els.projectMenu.classList.remove("hidden");
  els.projectSwitchBtn.setAttribute("aria-expanded", "true");
  renderProjectMenu({ loading: true });
  try {
    const res = await fetch("/api/projects");
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    if (sequence === projectMenuRequestSequence && !els.projectMenu.classList.contains("hidden")) renderProjectMenu(payload);
  } catch (error) {
    if (sequence === projectMenuRequestSequence && !els.projectMenu.classList.contains("hidden")) renderProjectMenu({ error: error.message });
  }
}

function navigateProjectMenu(event) {
  if (event.key === "Escape" && !els.projectMenu.classList.contains("hidden")) {
    event.preventDefault(); closeProjectMenu(); els.projectSwitchBtn.focus(); return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  if (els.projectMenu.classList.contains("hidden")) openProjectMenu();
  const items = [...els.projectMenu.querySelectorAll("button:not(:disabled)")];
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : event.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1);
  items[next].focus();
}
els.projectSwitchBtn?.addEventListener("keydown", navigateProjectMenu);
els.projectMenu?.addEventListener("keydown", navigateProjectMenu);

els.projectSwitchBtn?.addEventListener("click", () => {
  if (els.projectMenu.classList.contains("hidden")) openProjectMenu();
  else closeProjectMenu();
});

els.codexThreadsBtn?.addEventListener("click", () => {
  if (els.codexThreadMenu.classList.contains("hidden")) openCodexThreadMenu();
  else closeCodexThreadMenu();
});
els.codexParallelClose?.addEventListener("click", () => els.codexParallelDialog.close());
els.parallelOpenTree?.addEventListener('click', () => {
  const run=codexParallelRun;
  if(!run?.sourceTree?.id||!run.branchTree?.path)return;
  const url=new URL(window.location.href);
  url.searchParams.set('tree',run.sourceTree.id);
  url.searchParams.set('subtree',run.branchTree.path);
  url.searchParams.delete('node');
  window.location.assign(url.href);
});
els.parallelOpenSourceTree?.addEventListener('click',async()=>{
  const run=codexParallelRun,treeId=run?.sourceTree?.id;
  if(!treeId)return;
  const url=new URL(window.location.href);
  url.searchParams.set('tree',treeId);
  const target=run.branchTree?.sourceLink;
  if(target?.path&&(target.path.startsWith('subtrees/')||target.path!==run.sourceTree.path))url.searchParams.set('subtree',target.path);
  else url.searchParams.delete('subtree');
  const nodeId=target?.nodeId||run.sourceSelection?.nodeId||run.deliveryTarget?.nodeId;
  if(nodeId)url.searchParams.set('node',nodeId);else url.searchParams.delete('node');
  window.location.assign(url.href);
});
els.codexParallelRegenerate?.addEventListener("click", generateCodexParallelPlan);
els.codexParallelResume?.addEventListener("click", retryFailedCodexParallelRun);
els.codexParallelEvidenceReview?.addEventListener("click", () => els.codexParallelEvidenceFile.click());
els.codexParallelEvidenceFile?.addEventListener("change", submitParallelEvidenceReview);
els.codexParallelAddBranch?.addEventListener("click", planCodexParallelBranch);
els.codexParallelDialog?.addEventListener("close", stopCodexParallelPolling);

document.addEventListener("click", (event) => {
  if (!els.codexThreadMenu?.classList.contains("hidden") && !event.target.closest(".codexLaunch")) {
    closeCodexThreadMenu();
  }
  if (!els.projectMenu?.classList.contains("hidden") && !event.target.closest(".projectSwitch")) {
    closeProjectMenu();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  closeCodexThreadMenu();
  closeProjectMenu();
});
els.shutdownBtn?.addEventListener("click", async () => {
  if (dirty) {
    setSaveState("请先保存再关闭后台");
    return;
  }
  setSaveState("正在关闭后台...");
  try {
    await fetch("/api/shutdown", { method: "POST", keepalive: true });
    setSaveState("后台已关闭");
    setTimeout(() => {
      document.body.innerHTML = "<main class=\"shutdownScreen\"><h1>后台已关闭</h1><p>重新双击“打开任务图.cmd”即可启动。</p></main>";
    }, 250);
  } catch (error) {
    setSaveState(`关闭失败: ${error.message}`);
  }
});
els.kbReindexBtn?.addEventListener("click", () => reindexKnowledge());
els.kbReindexAllBtn?.addEventListener("click", () => reindexKnowledge({ all: true }));
els.kbLibrarySelect?.addEventListener("change", () => saveKnowledgeLibraryPreferences());
els.kbSearchAllLibraries?.addEventListener("change", () => saveKnowledgeLibraryPreferences());
els.kbRetrievalMaxChunks?.addEventListener("input", () => updateRetrievalSliderLabels());
els.kbRetrievalPool?.addEventListener("input", () => updateRetrievalSliderLabels());
els.kbRetrievalSaveBtn?.addEventListener("click", () => saveKnowledgeRetrievalConfig());
els.kbSearchBtn?.addEventListener("click", () => searchKnowledgeFromPanel());
els.kbAskBtn?.addEventListener("click", () => askKnowledgeFromPanel());
els.kbClearHistoryBtn?.addEventListener("click", () => clearKnowledgeHistory());
els.toggleLeftPaneBtn?.addEventListener("click", () => toggleLeftPane());
els.toggleRightPaneBtn?.addEventListener("click", () => toggleRightPane());
els.toggleChainDockBtn?.addEventListener("click", () => toggleChainDock());
els.chainAutoAdvanceBtn?.addEventListener("click", () => toggleChainAutoAdvance());
els.chainClearBtn?.addEventListener("click", () => clearChain());
wireChainLoopHelp();

initPaneCollapseState();
initChainDockCollapseState();
initEdgeDimOpacityControl();
initZoomSensitivityControl();
syncNodeCardCompactButton();

els.graphViewport.addEventListener("wheel", (event) => {
  if (event.target.closest(".focusLens, .edgeEditor, input, textarea, select")) return;
  const scrollableNode = event.target.closest(".graphNode");
  if (scrollableNode) {
    const canScrollUp = scrollableNode.scrollTop > 0;
    const canScrollDown = scrollableNode.scrollTop + scrollableNode.clientHeight < scrollableNode.scrollHeight - 1;
    if ((event.deltaY < 0 && canScrollUp) || (event.deltaY > 0 && canScrollDown)) return;
  }
  event.preventDefault();
  const rect = els.graphViewport.getBoundingClientRect();
  const mouseX = event.clientX - rect.left;
  const mouseY = event.clientY - rect.top;
  const beforeX = (mouseX - graphView.x) / graphView.scale;
  const beforeY = (mouseY - graphView.y) / graphView.scale;
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
  const factor = Math.exp(-clamp(delta, -120, 120) * 0.0015 * zoomSensitivity);
  const nextScale = graphView.scale * factor;
  graphView.scale = clamp(nextScale, 0.03, GRAPH_MAX_SCALE);
  graphView.x = mouseX - beforeX * graphView.scale;
  graphView.y = mouseY - beforeY * graphView.scale;
  applyGraphTransform();
}, { passive: false });

els.focusLensClose?.addEventListener("click", () => closeFocusLens({ locate: true }));
els.focusLensBody?.addEventListener("click", (event) => {
  const action = event.target.closest("[data-focus-lens-action]");
  if (action) {
    handleFocusLensAction(action.getAttribute("data-focus-lens-action"), focusLensId);
    return;
  }
  const target = event.target.closest("[data-focus-lens-node]");
  if (target) openFocusLens(target.getAttribute("data-focus-lens-node"));
});
els.focusLensBody?.addEventListener("input", (event) => {
  if (offlineMode) return;
  const input = event.target.closest("[data-focus-lens-next-idea]");
  if (!input) return;
  const nodeId = input.getAttribute("data-focus-lens-next-idea");
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return;
  node.nextIdea = input.value.trim();
  syncReadFingerprintIfMarked(node);
  markDirty(`将修改${nodeTitle(nodeId)}的下一步思路`);
});
els.focusLensBody?.addEventListener("keydown", (event) => {
  if (offlineMode) return;
  if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || !event.target.closest("[data-focus-lens-next-idea]")) return;
  event.preventDefault();
  runFocusLensNode(focusLensId).catch((error) => setSaveState(`模型没能启动：${error.message}`));
});
els.focusLensTrail?.addEventListener("click", (event) => {
  const target = event.target.closest("[data-focus-lens-node]");
  if (target) openFocusLens(target.getAttribute("data-focus-lens-node"));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && focusLensOpen && !els.focusLens?.hidden) closeFocusLens({ locate: true });
});

els.graphViewport.addEventListener("pointerdown", (event) => {
  if (event.target !== els.graphViewport && event.target !== els.graphCanvas && event.target !== els.edges && event.target !== els.nodesLayer) return;
  event.preventDefault();
  els.graphViewport.setPointerCapture(event.pointerId);
  const start = { x: event.clientX, y: event.clientY, viewX: graphView.x, viewY: graphView.y };

  function move(moveEvent) {
    graphView.x = start.viewX + moveEvent.clientX - start.x;
    graphView.y = start.viewY + moveEvent.clientY - start.y;
    applyGraphTransform();
  }

  function up() {
    els.graphViewport.removeEventListener("pointermove", move);
    els.graphViewport.removeEventListener("pointerup", up);
    els.graphViewport.removeEventListener("pointercancel", up);
  }

  els.graphViewport.addEventListener("pointermove", move);
  els.graphViewport.addEventListener("pointerup", up);
  els.graphViewport.addEventListener("pointercancel", up);
});

window.addEventListener("beforeunload", () => {
  if (!dirty || saveInFlight) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const target = workspaceSaveRequest(workspaceMarkdown(), pendingSaveReason || '将保存关闭前的工作区修改');
  fetch(target.url, {
    method: target.method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(target.body),
    keepalive: true
  }).catch(() => {});
});

let flowViewApi = null;

async function ensureFlowView() {
  if (flowViewApi) return flowViewApi;
  const host = document.getElementById("flowViewHost");
  if (!host) return null;
  const mod = await import(moduleUrl("/flow-view.js"));
  flowViewApi = mod.initFlowView({ rootEl: host });
  return flowViewApi;
}

function setGraphView(view) {
  if (view === "flow" && !isViewingActiveMethodTree()) {
    setSaveState("执行流程只绑定活动方法树；请先切换到活动方法树");
    view = "tree";
  }
  const pane = document.querySelector(".graphPane");
  const host = document.getElementById("flowViewHost");
  document.querySelectorAll(".graphViewBtn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.graphView === view);
  });
  if (view === "flow") {
    pane?.classList.add("is-flowView");
    if (host) {
      host.hidden = false;
      host.classList.add("is-visible");
    }
    ensureFlowView()
      .then((fv) => fv?.reload())
      .catch((error) => console.error("[flow-view]", error));
  } else {
    pane?.classList.remove("is-flowView");
    if (host) {
      host.hidden = true;
      host.classList.remove("is-visible");
    }
  }
  if (els.focusLens) els.focusLens.hidden = view !== "tree" || !focusLensOpen;
  if (view === "tree" && focusLensOpen) renderFocusLens();
  syncFocusLensToolbarButton();
}

document.querySelectorAll(".graphViewBtn").forEach((btn) => {
  btn.addEventListener("click", () => setGraphView(btn.dataset.graphView || "tree"));
});

document.getElementById("exportTreeSvgBtn")?.addEventListener("click", () => {
  exportTreeSvgFile().catch((error) => setSaveState(error.message));
});

const requirementsButton=document.getElementById('exportRequirementsBtn');
if(offlineMode||window.__taskTreeEmbed){if(requirementsButton)requirementsButton.hidden=true;}
else if(requirementsButton){
  // Load on first intent; do not add document code to canvas startup.
  requirementsButton.addEventListener('click',async function firstRequirementsClick(){
    requirementsButton.disabled=true;
    try{
      const {mountRequirementsExport}=await import(moduleUrl('/requirements-export.js'));
      mountRequirementsExport({button:requirementsButton,renderMarkdown:renderMarkdownLite,context:()=>({treeId:viewTreeId,path:activeSubtreePath||currentTreeEntry()?.path||'task-tree.md',markdown:workspaceMarkdown()})});
      requirementsButton.removeEventListener('click',firstRequirementsClick);requirementsButton.disabled=false;requirementsButton.click();
    }catch(error){setSaveState('需求导出加载失败：'+error.message);requirementsButton.disabled=false;}
  });
}

document.getElementById('exportTreeHtmlBtn')?.addEventListener('click',async()=>{
  const button=document.getElementById('exportTreeHtmlBtn');
  if(button.disabled)return;
  button.disabled=true;
  const controller=new AbortController();
  try{
    if(!nodes.length){setSaveState('没有可导出的节点');return;}
    const snapshot=structuredClone({nodes,edges,markdown:workspaceMarkdown()});
    const exportTreeId=viewTreeId,exportPath=activeSubtreePath||'',title=currentTreeEntry()?.title||'任务图';
    const exportRootFile=exportPath||currentTreeEntry()?.path||'task-tree.md';
    setSaveState('正在打包任务树、讲解与讨论历史…');
    const mod=await import(moduleUrl('/graph-html-export.js'));
    const read=(url,label)=>mod.readExportJson(url,label,{
      signal:controller.signal,
      onProgress:bytes=>setSaveState(`正在导出：${label}，已接收 ${Math.ceil(bytes/1024)} KB`)
    });
    const [book,assetResponse,readingResponse,historyResponse]=await Promise.all([
      mod.collectExportBook(snapshot,async node=>{
        const data=await read(`/api/subtree-file?path=${encodeURIComponent(node.subtreeFile)}`,`子树 ${node.subtreeFile}`);
        return {...parseMarkdown(data.markdown),markdown:data.markdown};
      },{title,rootPath:exportRootFile}),
      read('/api/graph-export-assets','IDE 导出资源'),
      read('/api/tree-reading?tree='+encodeURIComponent(exportTreeId)+'&all=1','整页讲解'),
      read('/api/model-conversations','讨论历史')
    ]);
    if(viewTreeId!==exportTreeId||(activeSubtreePath||'')!==exportPath)throw Error('导出期间已切换任务树，请在目标树重新导出');
    Object.assign(book,mod.collectExportReading({treeId:exportTreeId,document:readingResponse.document,documents:readingResponse.documents,discussions:historyResponse.nodes,localDiscussions:serializeModelNodeConversationsForStorage()}));
    for(const page of book.pages)page.markdown=page.graph.markdown;
    const html=mod.buildTreeGraphHtml(book,{assets:assetResponse.assets});
    mod.downloadHtml(html,`task-tree-interactive-${new Date().toISOString().slice(0,10)}.html`);
    setSaveState(`已导出交互 HTML：${book.pages.length} 个树页面、${book.readingDocuments.length} 份讲解，含本树讨论历史，可离线阅读`);
  }catch(error){setSaveState(`导出失败：${error.message}`);}
  finally{controller.abort();button.disabled=false;}
});

document.getElementById("exportFlowSvgBtn")?.addEventListener("click", () => {
  exportFlowSvgFile().catch((error) => setSaveState(error.message));
});

async function exportTreeSvgFile() {
  const button = document.getElementById('exportTreeSvgBtn');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const mod = await loadGraphExportModule();
    if (!nodes.length) {
      setSaveState("没有可导出的节点");
      return;
    }
    const graph = await mod.chooseTreeSvgExport({ nodes, edges }, async node => {
      const response = await fetch(`/api/subtree-file?path=${encodeURIComponent(node.subtreeFile)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `读取子树失败：${node.subtreeFile}`);
      return parseMarkdown(data.markdown);
    });
    if (!graph) return;
    const svg = mod.buildTreeGraphSvg(graph);
    if (!svg) {
      setSaveState("没有可导出的节点");
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    mod.downloadSvg(svg, `task-tree-graph-${stamp}.svg`);
    setSaveState(`已导出 SVG：${graph.nodes.length} 个节点，内容完整显示`);
  } catch (error) {
    setSaveState(`导出失败: ${error.message}`);
  } finally {
    if (button) button.disabled = false;
  }
}

function waitNextFrame(count = 1) {
  return new Promise((resolve) => {
    let left = count;
    const step = () => {
      if (left <= 0) {
        resolve();
        return;
      }
      left -= 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

async function exportFlowSvgFile() {
  try {
    const fv = await ensureFlowView();
    if (!fv?.exportFlowSvg) {
      setSaveState("执行流程模块未加载，请刷新页面后重试");
      return;
    }
    const ok = await fv.exportFlowSvg();
    setSaveState(ok ? "已导出流程图 SVG（矢量图）" : "流程图为空：请先在执行流程视图添加脚本块");
  } catch (error) {
    setSaveState(`导出失败: ${error.message}`);
  }
}

let initialTreeLoading = false;
async function initializeTreeView() {
  if (initialTreeLoading) return;
  initialTreeLoading = true;
  window.taskTreeBoot?.loading('正在连接项目并加载任务树…');
  try {
    if (offlineMode) {
      const book=window.__taskTreeOffline;
      viewTreeId=book.treeId;activeMethodTreeId=book.treeId;
      modelNodeTurns=book.discussions;
      treeRegistry={activeMethod:book.treeId,trees:[{id:book.treeId,title:book.title,path:book.pages[0].file,role:'method'}]};
      renderTreeSwitcher();
      await loadTree();
      const target=new URL(location.href).searchParams.get('subtree');
      if(target&&book.subtrees[target]){
        const route=await findSubtreeWorkspaceRoute(book.pages[0].markdown,target,book.subtrees[target]);
        if(route)for(const entry of route)await enterSubtreeWorkspace(entry.node,{prefetchedMarkdown:entry.markdown});
      }
      const requestedNode=new URL(location.href).searchParams.get('node');
      if(requestedNode){await waitNextFrame();focusNodeInView(requestedNode);}
      document.title=book.title+' · 离线任务图';
      window.taskTreeBoot?.ready();return;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await loadTreeRegistryState();
        await loadTree({ registryLoaded: true, fitView: snapshotMode || embedMode });
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    if (snapshotMode) await enterSnapshotMode();
    else {
      signalEmbedHost('rendered');
      restoreDirectRunConversations().catch(error => setSaveState(`对话恢复失败：${error.message}`));
      if (embedMode) enterEmbedLayout().catch(error => setSaveState(error.message));
    }
    window.taskTreeBoot?.ready();
  } catch (error) {
    setSaveState(formatApiFetchError(error, null, '加载任务图'));
    window.taskTreeBoot?.fail(error);
  } finally { initialTreeLoading = false; }
}
if (window.taskTreeBoot) window.taskTreeBoot.retryApp = initializeTreeView;
void initializeTreeView();

// Snapshot mode renders once for a screenshot; polling would only repaint under the camera.
if (!snapshotMode && !offlineMode) {
  // In the chat widget every request is a tool call across the host bridge, which is far more
  // expensive than a loopback GET, so the background polling backs off.
  const pace = embedMode ? 4 : 1;
  // Startup owns the initial registry/view. Polling it concurrently can make
  // its response stale before it has assigned a tree, and queues SSH reads.
  const canRefresh = () => !initialTreeLoading && !document.hidden;
  // Agents may create independent trees without modifying the currently viewed
  // graph. Refresh the catalog separately; preserve edits, selection and zoom.
  setInterval(() => {
    if (canRefresh()) refreshTreeChoices().catch(()=>{});
  }, 5000 * pace);
  setInterval(() => { if (canRefresh()) maintainDirectRunProgress(); }, 1000);
  const reconnectProgress = () => {
    if (!canRefresh()) return;
    maintainDirectRunProgress({ reconnect: true });
    refreshTreeChoices().catch(()=>{});
  };
  window.addEventListener('focus', reconnectProgress);
  window.addEventListener('online', reconnectProgress);
  document.addEventListener('visibilitychange', reconnectProgress);
  reloadTimer = setInterval(() => {
    if (canRefresh()) pollTreeChanges().catch(() => {});
  }, 1400 * pace);
  setInterval(() => {
    if (canRefresh()) probeBackendConnection().catch(() => {});
  }, 12000 * pace);
  setInterval(() => {
    if (canRefresh()) loadMaintenanceStatus().catch(() => {});
  }, 15000 * pace);
  setInterval(() => {
    if (canRefresh()) pollMainContextLifecycle().catch(() => {});
  }, 8000 * pace);
}

// Queue editing uses the existing composer without overwriting its ordinary draft.
document.addEventListener('chat-queue-before-edit',event=>{if(event.detail?.target?.kind==='node')cancelDirectRunEdit();});
document.addEventListener('chat-queue-compose-change',()=>scheduleDirectRunDialogRender());
els.directRunDialog?.addEventListener('close',()=>window.chatQueue?.leave?.(document.getElementById('directRunQueue')));

// Node discussions use a dialog; reading discussions live beside their text.
const deletedAnnotationThreads=new Set();
let readingAnnotationsAvailable=false;
const annotationSelection=snapshot=>Object.fromEntries(["treeId","path","nodeId","field","title","threadId","sectionId","reportId","prefix","suffix","start","end","sourceHash"].map(key=>[key,String(snapshot[key]??'')]));
TaskTreeSelection.mount({
  readOnly: () => offlineMode,
  context(nodeId, field, display) {
    const raw=nodes.find(n=>n.id===nodeId);if(!raw)return null;
    const child=subtreePresentations.get(raw.subtreeFile)?.nodes.find(n=>n.id===nodeId);
    let source=raw, path=workspaceMode==='subtree'?activeSubtreePath:'';
    const plain=v=>String(v||'').replace(/\s+/g,' ').trim();
    const shown=plain(display).replace(/…$/,'');
    if(child && (!raw[field] || !plain(raw[field]).startsWith(shown)) && plain(child[field]).startsWith(shown)){source=child;path=raw.subtreeFile;}
    const canonical=field==='title'?'Title':Object.entries(nodeFieldLabels).find(([,v])=>v===field)?.[0];
    if(!canonical || !source[field])return null;
    return {treeId:viewTreeId,path,nodeId,field:canonical,property:field,baseline:String(source[field]),title:source.title||nodeId};
  },
  agents: async(snapshot)=>{
    const response=await fetch('/api/model-agents?tree='+encodeURIComponent(snapshot.treeId));
    const data=await response.json();if(!response.ok)throw Error(data.error||'读取模型配置失败，可关闭后重试');
    return Array.isArray(data.models)?data.models:[];
  },
  renderMarkdown: renderMarkdownLite,
  currentTree:()=>viewTreeId,
  reloadHistory:loadModelNodeConversations,
  retrySave:flushModelNodeConversationsToServer,
  history: snapshot => snapshot
    ? (modelNodeTurns[`${snapshot.treeId}::${snapshot.path}::${snapshot.nodeId}`]||[])
    : Object.entries(modelNodeTurns).flatMap(([key,turns])=>turns.filter(turn=>turn.selection?.treeId===viewTreeId || key.startsWith(viewTreeId+'::')).map(turn=>({...turn,scopeKey:key}))).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))),
  assertAnnotationsReady(){if(!readingAnnotationsAvailable)throw Error('此服务正在等待空闲升级；现有讲解与讨论保留，升级后可添加批注。');},
  async createAnnotation(snapshot){
    appendModelNodeTurn(`${snapshot.treeId}::${snapshot.path}::${snapshot.nodeId}`,{id:snapshot.threadId,question:'批注',selection:{...annotationSelection(snapshot),quote:snapshot.quote,action:'annotation'},models:{}});
    document.dispatchEvent(new Event('tasktree-discussions-changed'));
    return flushModelNodeConversationsToServer().then(()=>'',error=>error.message);
  },
  collapseAnnotation(snapshot,collapsed){
    const key=`${snapshot.treeId}::${snapshot.path}::${snapshot.nodeId}`;
    for(const turn of modelNodeTurns[key]||[])if((turn.selection?.threadId||turn.id)===snapshot.threadId){turn.collapsed=collapsed;turn.pendingSave=true;}
    persistModelNodeConversations();
  },
  async deleteAnnotation(snapshot){
    const key=`${snapshot.treeId}::${snapshot.path}::${snapshot.nodeId}`;
    deletedAnnotationThreads.add(snapshot.threadId);
    const removed=(modelNodeTurns[key]||[]).filter(turn=>(turn.selection?.threadId||turn.id)===snapshot.threadId);
    modelNodeTurns[key]=(modelNodeTurns[key]||[]).filter(turn=>!removed.includes(turn));
    persistModelNodeConversationsToLocalStorage();
    const operation=modelNodeConversationsSavePromise.catch(()=>{}).then(async()=>{
      const response=await fetch('/api/model-conversations',{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:key,turnIds:removed.map(turn=>turn.id)})});
      if(!response.ok)throw Error('批注未删除，请重试');
    });
    modelNodeConversationsSavePromise=operation;
    try{await operation;}catch(error){deletedAnnotationThreads.delete(snapshot.threadId);modelNodeTurns[key]=[...(modelNodeTurns[key]||[]),...removed];persistModelNodeConversationsToLocalStorage();throw error;}
    document.dispatchEvent(new Event('tasktree-discussions-changed'));
  },
  async run(snapshot, modelIds, request, signal) {
    const historyKey=`${snapshot.treeId}::${snapshot.path}::${snapshot.nodeId}`;
    const histories=Object.fromEntries(modelIds.map(id=>[id,buildModelConversationForApi(historyKey,id)]));
    const response=await fetch('/api/model-agents/run',{method:'POST',headers:{'content-type':'application/json'},signal,
      body:JSON.stringify({treeId:snapshot.treeId,nodeId:snapshot.nodeId,modelIds,question:request.prompt,histories,selectionMode:true,useKnowledgeSearch:true,includeWeb:true,contextNodeIds:[snapshot.nodeId],...(snapshot.field==='讲解正文'?{readingSectionId:snapshot.sectionId,readingReportId:snapshot.reportId||'main'}:{})})});
    const data=await response.json();if(!response.ok)throw Error(data.error||'模型请求失败');
    const results=Array.isArray(data.results)?data.results:[];
    if(signal.aborted||snapshot.threadId&&deletedAnnotationThreads.has(snapshot.threadId))throw new DOMException('批注已删除或请求已取消','AbortError');
    appendModelNodeTurn(historyKey,{question:request.question,collapsed:snapshot.threadId?(modelNodeTurns[historyKey]||[]).find(turn=>turn.selection?.action==='annotation')?.collapsed:false,selection:{...annotationSelection(snapshot),quote:snapshot.baseline.slice(snapshot.start,snapshot.end),action:request.rewrite?'rewrite':'discussion'},models:Object.fromEntries(results.map(r=>[r.id,{...r,answer:r.answer||'',error:r.error||''}]))});
    document.dispatchEvent(new Event('tasktree-discussions-changed'));
    return {results,save:flushModelNodeConversationsToServer().then(()=>'',error=>error.message)};
  },
  async apply(snapshot,replacement) {
    if(dirty)throw Error('节点还有未保存的编辑；请先保存，再重新选择原文。改写建议会保留。');
    const response=await fetch('/api/tree/selection',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...snapshot,replacement})});
    const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(response.status===404?'当前服务仍待升级；请在任务结束、服务更新后刷新页面。改写建议保留在历史讨论中。':data.error||'保存失败，改写建议已保留');
    const currentPath=workspaceMode==='subtree'?activeSubtreePath:'';
    if(snapshot.treeId===viewTreeId && snapshot.path===currentPath && !dirty) {
      loadFromMarkdown(data.markdown,{fitView:false,markSaved:true,skipUserGraphStateLock:true,preserveLens:true});
    } else if(snapshot.treeId===viewTreeId) {await refreshSubtreePresentations();}
  }
});
