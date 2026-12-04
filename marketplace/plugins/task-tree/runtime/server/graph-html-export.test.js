import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {collectExportBook,buildTreeGraphHtml} from '../public/graph-html-export.js';
import {buildTreeGraphSvg,measureExportNode} from '../public/graph-export.js';
import '../public/tree-layout.js';
import {offlineUiAssets} from './widget-bundle.js';
import {fileURLToPath} from 'node:url';
const graph=(nodes,edges=[])=>({nodes,edges});
const root=graph([{id:'ROOT',title:'主树'},{id:'A',title:'第一层',subtreeFile:'subtrees/A.md'}],[{id:'e',endpoints:['ROOT','A']}]);

test('offline book recursively embeds nested subtrees, shares files, and never mutates live input',async()=>{
  const input=structuredClone(root),before=JSON.stringify(input),reads=[];
  const book=await collectExportBook(input,async node=>{
    reads.push(node.subtreeFile);
    return node.id==='A'?graph([{id:'A',subtreeFile:'subtrees/A.md'},{id:'B',subtreeFile:'subtrees/B.md'}],[{id:'ab',endpoints:['A','B']}])
      :graph([{id:'B',title:'最深处',currentResult:'全文结尾保留'}]);
  });
  assert.equal(JSON.stringify(input),before);assert.equal(reads.length,2);assert.equal(book.pages.length,3);
  assert.equal(book.pages[0].links.A,book.pages[1].key);assert.equal(book.pages[1].links.B,book.pages[2].key);
  assert.equal(book.pages[1].links.A,undefined);assert.equal(book.pages[2].graph.nodes[0].currentResult,'全文结尾保留');
});

test('missing subtree, bad root, duplicate nodes, dangling edges and cycles fail before a misleading export',async()=>{
  await assert.rejects(collectExportBook(root,()=>{throw Error('missing file');}),/missing file/);
  await assert.rejects(collectExportBook(root,()=>graph([{id:'wrong'}])),/缺少根节点/);
  await assert.rejects(collectExportBook(graph([{id:'x'},{id:'x'}]),()=>{}),/重复/);
  await assert.rejects(collectExportBook(graph([{id:'x'}],[{endpoints:['x','lost']}]),()=>{}),/不存在/);
  await assert.rejects(collectExportBook(root,async node=>node.id==='A'?graph([{id:'A'},{id:'B',subtreeFile:'b.md'}]):graph([{id:'B'},{id:'A',subtreeFile:'subtrees/A.md'}])),/循环/);
});

test('export starting in a subtree treats its own file as the page, not a recursive child',async()=>{
  const book=await collectExportBook(graph([{id:'A',subtreeFile:'subtrees/A.md'}]),()=>{throw Error('self load');},{rootPath:'subtrees/A.md'});
  assert.equal(book.pages.length,1);assert.deepEqual(book.pages[0].links,{});
});

test('script-looking node content stays inert in a self-contained HTML snapshot',async()=>{
  const hostile='</script><script>globalThis.exportInjected=true</script><img src=x onerror=alert(1)>';
  const book=await collectExportBook(graph([{id:'ROOT',title:hostile,problem:hostile}]),()=>{},{title:hostile});
  for(const page of book.pages)page.markdown=hostile;
  const assets=await offlineUiAssets(fileURLToPath(new URL('../public/',import.meta.url)));
  const html=buildTreeGraphHtml(book,{assets});
  assert.ok(!html.includes('<script>globalThis.exportInjected'));assert.match(html,/\\u003c\/script/);
  assert.doesNotMatch(html,/<script[^>]+src=/);assert.doesNotMatch(html,/<link[^>]+href=/);
  assert.match(html,/id="focusLens"/);assert.match(html,/function renderFocusLens\(/);
  assert.doesNotMatch(html,/function distort\(/);
  assert.ok(html.includes(assets['app.js'].replace(/<\/script/gi,'<\\/script')));
  assert.throws(()=>buildTreeGraphHtml(book,{assets:{}}),/IDE 导出资源/);
});

test('SVG uses larger readable type, wraps all content and preserves compact canvas measurement',()=>{
  const text='完整内容不可裁切，中英文混排'.repeat(40)+'结束标记';
  const node={id:'ROOT',title:'长标题测试'.repeat(20),problem:text};
  const measured=measureExportNode(node,520,false);
  const svg=buildTreeGraphSvg(graph([node]));
  assert.match(svg,/font-size="18"/);assert.match(svg,/结束标记/);
  assert.ok(Number(svg.match(/height="([\d.]+)"/)[1])>measured.height);
});
