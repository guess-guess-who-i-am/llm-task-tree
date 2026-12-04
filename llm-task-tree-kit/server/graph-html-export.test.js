import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {collectExportBook,buildTreeGraphHtml,collectExportReading} from '../public/graph-html-export.js';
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


test('export includes only the selected tree discussion and reading content, including unsaved local replies',()=>{
  const turn=(id,treeId,answer)=>({id,createdAt:'2026-11-18',question:'为什么？',selection:{treeId,path:'讲解/problem',nodeId:'ROOT',field:'讲解正文',quote:'原文',threadId:'annotation-one',sectionId:'problem',prefix:'前文',suffix:'后文',start:'2',end:'4',sourceHash:'source'},collapsed:true,models:{m:{name:'模型',answer,ok:true,apiKey:'secret'}},pendingSave:true,rawPrompt:'private prompt'});
  const reading={treeId:'people',title:'整体设计',revision:3,sections:[{id:'problem',title:'问题定义',markdown:'讲解正文',sourceRefs:['task-tree.md#ROOT'],stale:false,sourceHashes:{private:'omit'}}],sources:[{key:'task-tree.md#ROOT',file:'task-tree.md',nodeId:'ROOT',title:'主问题',fields:{Problem:'duplicate'}}],warnings:[],uncoveredSources:[],needsFrameworkUpdate:false};
  const saved={'people::讲解/problem::ROOT':[turn('one','people','已保存回答')],'other::::ROOT':[turn('other','other','别的树的秘密')]};
  const local={'people::讲解/problem::ROOT':[turn('one','people','已保存回答'),turn('two','people','本机未同步回答')],'people::::ROOT':[turn('wrong','other','归属冲突')],ROOT:[turn('unscoped',undefined,'无法确认归属')]};
  const before=JSON.stringify({reading,saved,local});
  const result=collectExportReading({treeId:'people',document:reading,discussions:saved,localDiscussions:local});
  assert.equal(result.treeId,'people');assert.equal(result.reading.sections[0].markdown,'讲解正文');
  assert.equal(result.discussions['people::讲解/problem::ROOT'][0].selection.threadId,'annotation-one');
  assert.equal(result.discussions['people::讲解/problem::ROOT'][0].collapsed,true);
  assert.deepEqual(Object.keys(result.discussions),['people::讲解/problem::ROOT']);
  assert.deepEqual(result.discussions['people::讲解/problem::ROOT'].map(t=>t.id),['one','two']);
  const json=JSON.stringify(result);for(const text of ['apiKey','secret','private prompt','别的树的秘密','归属冲突','无法确认归属','pendingSave','sourceHashes','duplicate'])assert.ok(!json.includes(text),text);
  assert.equal(JSON.stringify({reading,saved,local}),before);
  assert.throws(()=>collectExportReading({treeId:'people',document:{...reading,treeId:'other'},discussions:{}}),/归属/);
});
test('export retains separate reading reports and report annotation identity, rejects foreign reports',()=>{
 const main={treeId:'method',reportId:'main',title:'全篇',revision:1,sections:[],sources:[]};
 const report={...main,reportId:'report-a',title:'专题',focus:'方法比较',sourceScope:['task-tree.md#ROOT']};
 const result=collectExportReading({treeId:'method',document:main,documents:[main,report],discussions:{'method::讲解/report-a/problem::ROOT':[{id:'a',selection:{treeId:'method',reportId:'report-a',sectionId:'problem'},models:{}}]}});
 assert.deepEqual(result.readingDocuments.map(d=>d.title),['全篇','专题']);assert.equal(result.reading.reports.length,2);
 assert.equal(result.discussions['method::讲解/report-a/problem::ROOT'][0].selection.reportId,'report-a');
 assert.throws(()=>collectExportReading({treeId:'method',document:main,documents:[main,{...report,treeId:'foreign'}],discussions:{}}),/归属/);
});
