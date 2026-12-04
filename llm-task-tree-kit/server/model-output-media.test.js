import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {load} from 'cheerio';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const declarations=[...source.matchAll(/^function (\w+)\(/gm)];
const ui=vm.createContext({URL,window:{location:{origin:'http://localhost'},addEventListener(){}},renderKatexExpression:s=>s});
for(const name of ['escapeHtml','modelArtifactUrl','renderModelImage','resizeModelPreview','renderModelHtml','renderInlineMarkdown','isMarkdownTableRow','isMarkdownTableSeparator','splitMarkdownTableRow','renderMarkdownTableBlock','renderMarkdownLite']){
 const i=declarations.findIndex(x=>x[1]===name);
 if(i>=0)vm.runInContext(source.slice(declarations[i].index,declarations[i+1]?.index??source.length),ui);
}
test('model markdown renders remote, project and inline images rather than exclamation links',()=>{
 const $=load(ui.renderMarkdownLite('![图](reports/chart.png) ![远端](https://example.org/a.png) ![内嵌](data:image/png;base64,iVBORw0KGgo=)'));
 assert.equal($('img').length,3);assert.equal($('img').first().attr('src'),'/api/artifact/reports/chart.png');
 assert.equal($('img').last().attr('src'),'data:image/png;base64,iVBORw0KGgo=');
 assert.equal($('img').first().attr('referrerpolicy'),'no-referrer');
});
test('html fences, whole html documents and local html links become isolated visible previews',()=>{
 for(const content of ['```html\n<h1>结果</h1><script>document.body.dataset.ok=1</script>\n```','<!doctype html><html><body>结果</body></html>','<div><h1>片段</h1></div>','[报告](<reports/结果 页面.html>)']){
  const $=load(ui.renderMarkdownLite(content));assert.equal($('iframe').length,1,content);
  assert.equal($('iframe').attr('sandbox'),'allow-scripts');assert.equal($('details').length,0);
  assert.equal($('script').length,0,'output cannot run in the IDE document');
 }
});
test('unsafe URLs stay text, ordinary code stays code and incomplete html fences stay source',()=>{
 const $=load(ui.renderMarkdownLite('![x](javascript:alert)\n```js\n<img src=x onerror=alert(1)>\n```\n```html\n<div>unfinished'));
 assert.equal($('img,iframe,script').length,0);assert.match($.text(),/unfinished/);
});
