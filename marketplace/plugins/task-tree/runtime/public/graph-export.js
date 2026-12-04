const EXPORT_FONT_FAMILY = "Segoe UI, Microsoft YaHei, sans-serif";
const EXPORT_FONT_SIZE = 13;
const EXPORT_LABEL_FONT_SIZE = 12;
const LINE_HEIGHT = 20;
const PAD = 12;
const LABEL_W = 44;
const HEADER_H = 36;
const MIN_EXPORT_WIDTH = 520;
const MAX_EXPORT_WIDTH = 960;

function escapeXml(value) {
  return String(value || "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function textAttrs({ label = false, fill, readable = false } = {}) {
  const parts = [
    `font-family="${EXPORT_FONT_FAMILY}"`,
    `font-size="${readable ? (label ? 16 : 18) : (label ? EXPORT_LABEL_FONT_SIZE : EXPORT_FONT_SIZE)}"`,
    `fill="${fill || (label ? "#176b5b" : "#29312d")}"`
  ];
  if (label) parts.push('font-weight="700"');
  return parts.join(" ");
}
let exportTextContext;
const glyphWidths = new Map();
function charDisplayWidth(ch) {
  if (!ch) return 0;
  if (glyphWidths.has(ch)) return glyphWidths.get(ch);
  const code = ch.codePointAt(0);
  let width = /\s/.test(ch) ? 4 : code <= 0x007f
    ? /[MW@%&#]/.test(ch) ? 14 : /[A-Z]/.test(ch) ? 10 : 8
    : code <= 0x00ff ? 10 : code > 0xffff ? 18 : 14;
  if (exportTextContext === undefined) {
    exportTextContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (exportTextContext) exportTextContext.font = `${EXPORT_FONT_SIZE}px ${EXPORT_FONT_FAMILY}`;
  }
  if (exportTextContext) width = Math.max(width, Math.ceil(exportTextContext.measureText(ch).width));
  glyphWidths.set(ch, width);
  return width;
}

function textDisplayWidth(text) {
  let width = 0;
  for (const ch of String(text || "")) width += charDisplayWidth(ch);
  return width;
}

function wrapLines(text, contentWidth) {
  const maxWidth = Math.max(120, contentWidth - PAD * 2 - LABEL_W);
  const result = [];
  const source = String(text || "未填写").trim() || "未填写";
  for (const para of source.split(/\r?\n/)) {
    if (!para) {
      result.push("");
      continue;
    }
    let line = "";
    let lineWidth = 0;
    for (const ch of para) {
      const nextWidth = lineWidth + charDisplayWidth(ch);
      if (line && nextWidth > maxWidth) {
        result.push(line);
        line = ch;
        lineWidth = charDisplayWidth(ch);
      } else {
        line += ch;
        lineWidth = nextWidth;
      }
    }
    if (line) result.push(line);
  }
  return result.length ? result : ["未填写"];
}

function longestLineWidth(lines) {
  return lines.reduce((max, line) => Math.max(max, textDisplayWidth(line)), 0);
}

export function getExportNodeRows(node, folded, { includeNextPlan = false, forScreen = false } = {}) {
  if (forScreen && folded) {
    return [
      { label: "问题", value: node.problem },
      { label: "思路", value: node.approach },
      { label: "结果", value: node.currentResult }
    ];
  }
  const rows = [
    { label: "问题", value: node.problem },
    { label: "思路", value: node.approach },
    ...(!forScreen ? [{ label: "输入", value: node.input }, { label: "输出", value: node.output }] : []),
    { label: "评价", value: node.metrics },
    { label: "批注", value: node.notes },
    { label: "结果", value: node.currentResult },
    { label: "根因", value: node.rootCauseAnalysis }
  ];
  if (node.codeLoc) rows.push({ label: "代码", value: node.codeLoc });
  if (node.caseStudy) rows.push({ label: "案例", value: node.caseStudy });
  if (forScreen && node.nextIdea) rows.push({ label: "Agent执行", value: node.nextIdea });
  if (forScreen && includeNextPlan && node.nextPlan) rows.push({ label: "用户备忘", value: node.nextPlan });
  if (forScreen && node.selectedSkills) rows.push({ label: "Skill", value: node.selectedSkills });
  return rows;
}

export function measureExportNode(node, exportWidth, folded, options = {}) {
  const rows = getExportNodeRows(node, folded, options).map((row) => ({
    ...row,
    lines: wrapLines(row.value, exportWidth)
  }));

  let contentWidth = exportWidth;
  for (const row of rows) {
    const needed = LABEL_W + PAD * 2 + longestLineWidth(row.lines) + 16;
    contentWidth = Math.max(contentWidth, needed);
  }
  contentWidth = Math.min(MAX_EXPORT_WIDTH, Math.max(MIN_EXPORT_WIDTH, contentWidth));

  if (contentWidth !== exportWidth) {
    for (const row of rows) {
      row.lines = wrapLines(row.value, contentWidth);
    }
  }

  let height = HEADER_H + PAD;
  for (const row of rows) {
    height += 6 + row.lines.length * (options.forScreen ? 16 : LINE_HEIGHT) + 8;
  }
  height += PAD;
  return { width: contentWidth, height: Math.max(height, 120), rows };
}

export function measureNodeContentHeight(node, width, folded, options = {}) {
  return measureExportNode(node, width, folded, { ...options, forScreen: true }).height;
}

export { MIN_EXPORT_WIDTH };

// Only read selected subtree files. Expansion belongs to the export snapshot, never
// to unfoldSubtree(), which persists the main tree and deletes the subtree file.
export async function expandExportGraph(graph, expandedFiles, loadSubtree) {
  const nodes = [], subtrees = [], seenIds = new Set();
  const edges = structuredClone(graph.edges || []);
  async function visit(source, ancestors = []) {
    const node = structuredClone(source);
    if (seenIds.has(node.id)) throw new Error(`导出节点 ID 重复：${node.id}`);
    const file = String(node.subtreeFile || '').trim();
    if (file) subtrees.push({ file, nodeId: node.id, title: node.title || node.id, depth: ancestors.length, expanded: expandedFiles.has(file) });
    if (!file || !expandedFiles.has(file)) {
      seenIds.add(node.id);
      nodes.push(node);
      return;
    }
    if (ancestors.includes(file)) throw new Error(`子树引用循环：${file}`);
    const subtree = await loadSubtree(node);
    const root = subtree.nodes?.find(item => item.id === node.id);
    if (!root) throw new Error(`子树 ${file} 缺少根节点 ${node.id}`);
    const expandedRoot = { ...node, ...structuredClone(root), folded: false, subtreeFile: '', subtreeCount: 0 };
    seenIds.add(node.id);
    nodes.push(expandedRoot);
    edges.push(...structuredClone(subtree.edges || []));
    for (const child of subtree.nodes) {
      if (child !== root) await visit(child, [...ancestors, file]);
    }
  }
  for (const node of graph.nodes || []) await visit(node);
  const uniqueEdges = new Map();
  for (const edge of edges) {
    if ((edge.endpoints || []).some(id => !seenIds.has(id))) throw new Error('导出连线引用了不存在的节点');
    const key = JSON.stringify([edge.endpoints, edge.label || '', edge.notes || '']);
    if (!uniqueEdges.has(key)) uniqueEdges.set(key, edge);
  }
  return { nodes, edges: [...uniqueEdges.values()], subtrees };
}

// Render data, not the interactive DOM: no hidden <details>, clipped card heights,
// editor widgets, CSS dependencies or foreignObject incompatibilities in the file.
export function buildTreeGraphSvg({ nodes = [], edges = [] }, { padding = 48 } = {}) {
  if (!nodes.length) return null;
  const layouts = new Map(nodes.map(node => {
    const layout = measureExportNode(node, MIN_EXPORT_WIDTH, false);
    // Export uses readable 18 px body text independently of compact canvas metrics.
    const scale=18/EXPORT_FONT_SIZE;
    const wrapReadable=(value,width)=>wrapLines(value,(width-PAD*2-LABEL_W)/scale+PAD*2+LABEL_W);
    layout.rows.forEach(row=>{row.lines=wrapReadable(row.value,layout.width);});
    layout.titleLines = wrapReadable(`${node.id} · ${node.title || node.id}`,layout.width+LABEL_W);
    layout.headerHeight = Math.max(HEADER_H, 16 + layout.titleLines.length * 28);
    layout.height=layout.headerHeight+PAD*2+layout.rows.reduce((total,row)=>total+14+row.lines.length*28,0);
    if (node.completion || node.subtreeFile) layout.height += 22;
    return [node.id, layout];
  }));
  const rootId = nodes.find(node => node.id === 'ROOT')?.id || nodes[0].id;
  const adjacency = globalThis.TaskTreeLayout.buildSpanningTreeAdjacency({ nodeIds: nodes.map(n => n.id), nodes, edges, rootId });
  const positions = globalThis.TaskTreeLayout.layoutContourTree({
    rootId, adjacency, widthOf: id => layouts.get(id).width, heightOf: id => layouts.get(id).height, left: padding, top: padding
  });
  const width = Math.max(...nodes.map(n => positions.get(n.id).x + layouts.get(n.id).width)) + padding;
  const height = Math.max(...nodes.map(n => positions.get(n.id).y + layouts.get(n.id).height)) + padding;
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<rect width="100%" height="100%" fill="#fbfbf8"/>'
  ];
  for (const edge of edges) {
    const endpoints = (edge.endpoints || []).filter(id => positions.has(id));
    if (endpoints.length < 2) continue;
    const points = endpoints.map(id => {
      const p = positions.get(id), l = layouts.get(id);
      return { x: p.x + l.width / 2, top: p.y, bottom: p.y + l.height };
    });
    const first = points[0];
    for (const end of points.slice(1)) {
      const downward = end.top >= first.top;
      const y1 = downward ? first.bottom : first.top, y2 = downward ? end.top : end.bottom;
      const mid = (y1 + y2) / 2;
      parts.push(`<path d="M ${first.x} ${y1} C ${first.x} ${mid}, ${end.x} ${mid}, ${end.x} ${y2}" fill="none" stroke="#a3b6ab" stroke-width="1.5"/>`);
      if (edge.label) parts.push(`<text x="${(first.x + end.x) / 2}" y="${mid - 6}" text-anchor="middle" ${textAttrs({readable:true, label: true })}>${escapeXml(edge.label)}</text>`);
    }
  }
  for (const node of nodes) {
    const layout = layouts.get(node.id), point = positions.get(node.id);
    const folded = Boolean(node.subtreeFile);
    parts.push(`<g data-node-id="${escapeXml(node.id)}" transform="translate(${point.x} ${point.y})">`,
      `<rect width="${layout.width}" height="${layout.height}" rx="12" fill="white" stroke="#b4cbbf"/>`,
      `<rect x="1" y="1" width="${layout.width - 2}" height="${layout.headerHeight}" rx="11" fill="#eaf3ed"/>`);
    layout.titleLines.forEach((line, index) => parts.push(`<text x="${PAD}" y="${22 + index * 28}" ${textAttrs({readable:true, label: true })}>${escapeXml(line)}</text>`));
    let y = layout.headerHeight + PAD;
    for (const row of layout.rows) {
      y += 6;
      parts.push(`<text x="${PAD}" y="${y + 18}" ${textAttrs({readable:true, label: true })}>${escapeXml(row.label)}</text>`);
      for (const line of row.lines) {
        parts.push(`<text x="${PAD + LABEL_W}" y="${y + 18}" xml:space="preserve" ${textAttrs({readable:true})}>${escapeXml(line)}</text>`);
        y += 28;
      }
      y += 8;
    }
    if (node.completion || folded) parts.push(`<text x="${PAD}" y="${layout.height - 5}" ${textAttrs({readable:true, fill: '#63776a' })}>${escapeXml([node.completion, folded ? '子树未展开' : ''].filter(Boolean).join(' · '))}</text>`);
    parts.push('</g>');
  }
  parts.push('</svg>');
  return parts.join('\n');
}

export async function chooseTreeSvgExport(graph, loadSubtree) {
  const snapshot = structuredClone(graph), expandedFiles = new Set(), cache = new Map();
  const load = async node => {
    if (!cache.has(node.subtreeFile)) {
      const promise = Promise.resolve().then(() => loadSubtree(node));
      cache.set(node.subtreeFile, promise);
      promise.catch(() => cache.delete(node.subtreeFile));
    }
    return cache.get(node.subtreeFile);
  };
  let prepared = await expandExportGraph(snapshot, expandedFiles, load);
  const dialog = document.createElement('dialog');
  dialog.className = 'treeSvgExportDialog';
  dialog.setAttribute('aria-labelledby', 'treeSvgExportTitle');
  dialog.innerHTML = `<h2 id="treeSvgExportTitle">导出 SVG</h2>
    <p>18px 大字，完整显示节点内容，自动换行、不截断。节点很多时建议使用旁边的 HTML 导出，可折叠、进入子树并鱼眼聚焦。</p>
    <fieldset><legend>选择要展开的子树</legend><div class="treeSvgExportChoices"></div></fieldset>
    <p class="treeSvgExportStatus" role="status" aria-live="polite"></p>
    <div class="treeSvgExportActions"><button type="button" data-export-cancel>取消</button><button type="button" data-export-confirm>导出 SVG</button></div>`;
  document.body.append(dialog);
  const choices = dialog.querySelector('.treeSvgExportChoices'), status = dialog.querySelector('.treeSvgExportStatus');
  const confirm = dialog.querySelector('[data-export-confirm]');
  const render = () => {
    choices.replaceChildren();
    if (!prepared.subtrees.length) choices.textContent = '当前没有折叠子树，将导出当前树的所有节点。';
    for (const item of prepared.subtrees) {
      const label = document.createElement('label');
      label.style.paddingLeft = `${item.depth * 20}px`;
      const input = document.createElement('input');
      input.type = 'checkbox'; input.checked = item.expanded; input.dataset.subtreeFile = item.file;
      label.append(input, document.createTextNode(`${item.title}（${item.nodeId}）`));
      choices.append(label);
    }
    status.textContent = `将导出 ${prepared.nodes.length} 个节点。未勾选的子树保留折叠摘要；不会修改原树。`;
  };
  render();
  return new Promise(resolve => {
    let cancelled = false;
    dialog.addEventListener('close', () => { cancelled = true; dialog.remove(); resolve(null); }, { once: true });
    dialog.querySelector('[data-export-cancel]').onclick = () => dialog.close();
    choices.addEventListener('change', async event => {
      const input = event.target;
      if (!input.matches('input[type="checkbox"]')) return;
      const file = input.dataset.subtreeFile;
      const wasExpanded = expandedFiles.has(file);
      if (input.checked) expandedFiles.add(file); else expandedFiles.delete(file);
      confirm.disabled = true;
      choices.querySelectorAll('input').forEach(el => { el.disabled = true; });
      status.textContent = '正在读取所选子树…';
      try {
        const result = await expandExportGraph(snapshot, expandedFiles, load);
        if (cancelled) return;
        prepared = result;
        render();
      } catch (error) {
        if (wasExpanded) expandedFiles.add(file); else expandedFiles.delete(file);
        if (cancelled) return;
        render();
        status.textContent = `读取子树失败：${error.message}；已恢复上一次选择，可重试或取消。`;
      } finally {
        confirm.disabled = false;
      }
    });
    confirm.onclick = () => { resolve(prepared); dialog.close(); };
    dialog.showModal();
  });
}

let cachedExportCss = null;

async function fetchExportStyles() {
  if (cachedExportCss) return cachedExportCss;
  try {
    const response = await fetch("/styles.css", { cache: "force-cache" });
    if (response.ok) cachedExportCss = await response.text();
  } catch {
    cachedExportCss = "";
  }
  return cachedExportCss || "";
}

function escapeForeignHtml(html) {
  return String(html).replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/gi, "&amp;");
}

function serializeGraphNode(nodeEl) {
  const clone = nodeEl.cloneNode(true);
  clone.querySelector(".resizeHandle")?.remove();
  clone.style.position = "relative";
  clone.style.left = "0";
  clone.style.top = "0";
  clone.style.width = "100%";
  clone.style.height = "100%";
  clone.style.margin = "0";
  clone.style.boxSizing = "border-box";
  return escapeForeignHtml(clone.outerHTML);
}

export async function exportLiveGraphSvg({
  edgesMarkup = "",
  nodeElements = [],
  edgeLabels = [],
  bounds,
  padding = 48
}) {
  if (!bounds || !nodeElements.length) return null;

  const css = await fetchExportStyles();
  const offsetX = padding - bounds.minX;
  const offsetY = padding - bounds.minY;
  const width = Math.max(320, bounds.width + padding * 2);
  const height = Math.max(240, bounds.height + padding * 2);
  const safeCss = css.replace(/\]\]>/g, "]]\\>");

  const parts = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs><style type="text/css"><![CDATA[${safeCss}]]></style></defs>`,
    `<rect width="100%" height="100%" fill="#fbfbf8"/>`,
    `<g transform="translate(${offsetX}, ${offsetY})">`,
    edgesMarkup
  ];

  for (const item of edgeLabels) {
    parts.push(
      `<text x="${item.x}" y="${item.y}" text-anchor="middle" ${textAttrs({ fill: "#4f6458" })}>${escapeXml(item.text)}</text>`
    );
  }

  for (const nodeEl of nodeElements) {
    const x = parseFloat(nodeEl.style.left) || 0;
    const y = parseFloat(nodeEl.style.top) || 0;
    const w = parseFloat(nodeEl.style.width) || nodeEl.offsetWidth;
    const h = parseFloat(nodeEl.style.height) || nodeEl.offsetHeight;
    const html = serializeGraphNode(nodeEl);
    parts.push(
      `<foreignObject x="${x}" y="${y}" width="${w}" height="${h}">`,
      `<div xmlns="http://www.w3.org/1999/xhtml">${html}</div>`,
      `</foreignObject>`
    );
  }

  parts.push(`</g></svg>`);
  return parts.join("\n");
}

const CONTAINER_BLOCK_TYPES = new Set(["if", "ifElse", "repeat", "forever", "repeatUntil"]);

const FLOW_COLORS = {
  hat: "#f5a623",
  task: "#4c97ff",
  ref: "#9966ff",
  control: "#ffab19",
  cap: "#ffab19",
  default: "#59c059"
};

function flowBlockText(block) {
  switch (block.type) {
    case "hat":
      return block.title || "当项目开始";
    case "task":
      return `[${block.nodeId || "?"}] ${block.title || "任务"} · ${block.status || "active"}`;
    case "ref":
      return `[参考 ${block.nodeId || "?"}] ${block.title || "参考块"}`;
    case "wait":
      return `等待 ${block.seconds ?? 1} 秒`;
    case "waitUntil":
      return "等待直到 …";
    case "stop":
      return block.label || "停止";
    case "stopAll":
      return "停止全部";
    case "if":
      return "如果 … 那么";
    case "ifElse":
      return "如果 … 那么 … 否则";
    case "repeat":
      return `重复 ${block.times || 1} 次${block.label ? ` · ${block.label}` : ""}`;
    case "forever":
      return "一直重复";
    case "repeatUntil":
      return "重复直到 …";
    default:
      return block.type || "块";
  }
}

function flowBlockColor(block) {
  if (block.type === "hat") return FLOW_COLORS.hat;
  if (block.type === "task") return FLOW_COLORS.task;
  if (block.type === "ref") return FLOW_COLORS.ref;
  if (block.type === "stop" || block.type === "stopAll") return FLOW_COLORS.cap;
  if (CONTAINER_BLOCK_TYPES.has(block.type) || block.type === "wait" || block.type === "waitUntil") {
    return FLOW_COLORS.control;
  }
  return FLOW_COLORS.default;
}

function flattenFlowBlocks(blocks, depth = 0) {
  const rows = [];
  for (const block of blocks || []) {
    rows.push({ block, depth });
    if (block.body?.length) rows.push(...flattenFlowBlocks(block.body, depth + 1));
    if (block.elseBody?.length) rows.push(...flattenFlowBlocks(block.elseBody, depth + 1));
  }
  return rows;
}

export function buildFlowGraphSvg(blocks, { mode = "project", title = "执行流程" } = {}) {
  const flat = flattenFlowBlocks(blocks);
  if (!flat.length) return null;

  const blockWidth = 620;
  const blockHeight = 34;
  const blockGap = 8;
  const leftPad = 40;
  const topPad = 48;
  const indentStep = 28;

  let height = topPad;
  const layouts = flat.map(({ block, depth }) => {
    const y = height;
    const innerWidth = Math.max(240, blockWidth - depth * indentStep - 24);
    const text = flowBlockText(block);
    const lines = wrapLines(text, innerWidth + LABEL_W);
    const extra = Math.max(0, (lines.length - 1) * LINE_HEIGHT);
    const h = blockHeight + extra;
    height += h + blockGap;
    return { block, depth, y, lines, h, color: flowBlockColor(block), innerWidth };
  });

  height += topPad;
  const width = blockWidth + leftPad * 2;

  const parts = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#eef2fb"/>`,
    `<text x="${leftPad}" y="28" ${textAttrs({ label: true, fill: "#314053" })}>${escapeXml(title)} · ${escapeXml(mode)}</text>`
  ];

  for (const item of layouts) {
    const x = leftPad + item.depth * indentStep;
    parts.push(
      `<rect x="${x}" y="${item.y}" width="${blockWidth - item.depth * indentStep}" height="${item.h}" rx="8" fill="${item.color}" opacity="0.92"/>`
    );
    item.lines.forEach((line, index) => {
      parts.push(
        `<text x="${x + 12}" y="${item.y + 22 + index * LINE_HEIGHT}" ${textAttrs({ fill: "#ffffff" })}>${escapeXml(line)}</text>`
      );
    });
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

export function downloadSvg(svg, filename) {
  if (!svg) return false;
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return true;
}
