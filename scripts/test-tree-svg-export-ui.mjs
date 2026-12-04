import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { findChromium } from '../server/graph-render.js';

const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const source = path.resolve(import.meta.dirname, '..');
const base = process.env.TEST_BASE_URL || 'http://127.0.0.1:5518';
const longText = '为什么要这样做，因为用户要看完整内容，所以不能截断。'.repeat(45) + 'MW@%'.repeat(30) + '思路完整结尾';
const tree = `# LLM Task Graph
## ROOT - 导出测试根
- Position: 80,80
- Size: 520,440
- Problem: 全字段测试
- Approach: ${longText}
- Input: 输入资料完整内容
- Output: 输出结果完整内容
- Metrics: 验收标准完整内容
- Notes: 批注完整内容
- CurrentResult: 当前结果完整内容
- RootCauseAnalysis: 原因完整内容
- CaseStudy: 案例完整内容
- NextIdea: 不要导出这条执行指令
- SelectedSkills: 不要导出技能配置
## A - 子树甲
- Position: 80,650
- Size: 520,440
- Folded: true
- SubtreeFile: subtrees/export-A.md
## B - 子树乙
- Position: 700,650
- Size: 520,440
- Folded: true
- SubtreeFile: subtrees/export-B.md
# GraphState
- Current: ROOT
- Next: ROOT
# Edges
## E1 - 甲分支
- Endpoints: ROOT,A
## E2 - 乙分支
- Endpoints: ROOT,B
`;
const files = {
  'subtrees/export-A.md': '# LLM Task Graph\n## A - 子树甲\n- Problem: 甲完整问题\n## A1 - 嵌套子树\n- SubtreeFile: subtrees/export-A1.md\n# Edges\n## EA - 甲的孩子\n- Endpoints: A,A1\n',
  'subtrees/export-A1.md': '# LLM Task Graph\n## A1 - 嵌套子树\n## A2 - 嵌套叶子完整内容\n- Output: 嵌套输出完整内容\n# Edges\n## EA1 - 嵌套关系\n- Endpoints: A1,A2\n',
  'subtrees/export-B.md': '# LLM Task Graph\n## B - 子树乙\n## B1 - 未选择乙的孩子\n'
};
const browser = await chromium.launch({ headless: true, ...(findChromium() ? { executablePath: findChromium() } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  const errors = [], writes = [], reads = [];
  let failSubtree = false;
  page.on('pageerror', error => errors.push(error.message));
  // Exercise the actual toolbar on the local server but isolate fixtures and every
  // mutation. Public assets come from the checkout, so deployment isn't required.
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (!['GET', 'HEAD'].includes(request.method())) {
      writes.push(url.pathname);
      return route.fulfill({ json: { ok: true, versions: [] } });
    }
    if (url.pathname === '/api/tree') return route.fulfill({ json: { markdown: tree, versions: [] } });
    if (url.pathname === '/api/subtree-file') {
      const file = url.searchParams.get('path'); reads.push(file);
      if (failSubtree) return route.fulfill({ status: 404, json: { error: '测试子树暂不可读' } });
      return route.fulfill({ json: { markdown: files[file] } });
    }
    const asset = { '/': 'index.html', '/app.js': 'app.js', '/styles.css': 'styles.css', '/graph-export.js': 'graph-export.js', '/tree-layout.js': 'tree-layout.js' }[url.pathname];
    if (asset && process.env.TEST_DEPLOYED_ASSETS !== '1') return route.fulfill({ body: await readFile(path.join(source, 'public', asset)), contentType: asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript' });
    return route.continue();
  });
  await page.goto(base + '/?tree=method', { waitUntil: 'domcontentloaded' });
  await page.locator('.graphNode[data-node-id="ROOT"]').waitFor();
  if (await page.locator('#projectOverviewDialog').evaluate(e => e.open)) await page.locator('#projectOverviewClose').click();
  const original = await page.evaluate(() => ({ nodes: structuredClone(nodes), edges: structuredClone(edges), dirty, selectedId, transform: document.querySelector('#graphCanvas')?.style.transform }));
  const writeCount = writes.length;
  await page.locator('#exportTreeSvgBtn').click();
  const dialog = page.locator('.treeSvgExportDialog');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('input[type="checkbox"]').count(), 2);
  assert.equal(reads.length, 0);
  await dialog.locator('[data-subtree-file="subtrees/export-A.md"]').check();
  await dialog.locator('[data-subtree-file="subtrees/export-A1.md"]').waitFor();
  await dialog.locator('[data-subtree-file="subtrees/export-A1.md"]').check();
  await page.waitForFunction(() => document.querySelector('.treeSvgExportStatus').textContent.includes('5 个节点'));
  assert.ok(await dialog.locator('label').evaluateAll(labels => labels.every(label => label.getBoundingClientRect().height < 55)), 'subtree choices should fit readable lines');
  await page.screenshot({ path: path.join(source, 'artifacts/tree-svg-export-options.png') });
  const downloaded = page.waitForEvent('download');
  await dialog.locator('[data-export-confirm]').click();
  const download = await downloaded;
  const svg = await readFile(await download.path(), 'utf8');
  assert.equal(await page.evaluate(xml => new DOMParser().parseFromString(xml, 'image/svg+xml').querySelector('parsererror')?.textContent || '', svg), '', 'download must be well-formed XML');
  assert.ok(svg.includes('思路完整结尾'));
  for (const content of ['输入资料完整内容', '输出结果完整内容', '案例完整内容', '嵌套输出完整内容']) assert.ok(svg.includes(content), content);
  assert.ok(!svg.includes('不要导出'));
  assert.ok(!svg.includes('未选择乙的孩子'));
  assert.deepEqual(reads, ['subtrees/export-A.md', 'subtrees/export-A1.md']);
  const after = await page.evaluate(() => ({ nodes: structuredClone(nodes), edges: structuredClone(edges), dirty, selectedId, transform: document.querySelector('#graphCanvas')?.style.transform }));
  assert.deepEqual(after, original, 'export must not change live tree, edges, dirty flag, selection or viewport');
  assert.equal(writes.length, writeCount, 'export must never persist/unfold/delete subtrees');

  const svgPage = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  await svgPage.setContent(svg);
  const bounds = await svgPage.evaluate(() => {
    const failures = [];
    for (const group of document.querySelectorAll('g[data-node-id]')) {
      const rect = group.querySelector('rect');
      const width = +rect.getAttribute('width'), height = +rect.getAttribute('height');
      for (const text of group.querySelectorAll('text')) {
        const b = text.getBBox();
        if (b.x < -1 || b.y < -1 || b.x + b.width > width + 1 || b.y + b.height > height + 1) failures.push({ id: group.dataset.nodeId, text: text.textContent, width, height, box: { x: b.x, y: b.y, width: b.width, height: b.height } });
      }
    }
    return failures;
  });
  assert.deepEqual(bounds, [], 'all text must fit within the exported node');
  await svgPage.screenshot({ path: path.join(source, 'artifacts/tree-svg-export-rendered.png'), fullPage: true });
  await svgPage.close();
  await download.saveAs(path.join(source, 'artifacts/tree-svg-export-example.svg'));

  // Collapsing an expanded parent removes descendants only in the snapshot;
  // retry, Escape and a narrow viewport remain usable.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#exportTreeSvgBtn').click();
  failSubtree = true;
  await dialog.locator('[data-subtree-file="subtrees/export-A.md"]').check();
  await page.waitForFunction(() => document.querySelector('.treeSvgExportStatus').textContent.includes('读取子树失败'));
  assert.equal(await dialog.locator('[data-subtree-file="subtrees/export-A.md"]').isChecked(), false);
  failSubtree = false;
  await dialog.locator('[data-subtree-file="subtrees/export-A.md"]').check();
  await dialog.locator('[data-subtree-file="subtrees/export-A1.md"]').waitFor();
  await dialog.locator('[data-subtree-file="subtrees/export-A.md"]').uncheck();
  await page.waitForFunction(() => document.querySelector('.treeSvgExportStatus').textContent.includes('3 个节点'));
  assert.equal(await dialog.locator('input').count(), 2);
  assert.ok(await dialog.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  await page.screenshot({ path: path.join(source, 'artifacts/tree-svg-export-mobile.png') });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.treeSvgExportDialog').count(), 0);
  assert.equal(await page.locator('#exportTreeSvgBtn').isDisabled(), false);
  const moduleSource = await readFile(path.join(source, 'public/graph-export.js'), 'utf8');
  assert.equal(await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    try { return (await import(url)).buildTreeGraphSvg({ nodes: [{ id: 'WIDGET', title: '内嵌导出' }], edges: [] }).includes('内嵌导出'); }
    finally { URL.revokeObjectURL(url); }
  }, moduleSource), true, 'export module must also work from a blob in the embedded widget');
  assert.deepEqual(errors, []);
  console.log('PASS: toolbar download, complete fields, nested selection, no mutations, SVG text bounds, retries/cancel, mobile');
} finally { await browser.close(); }
