import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {load} from 'cheerio';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const declarations=[...source.matchAll(/^function (\w+)\(/gm)];
const ui=vm.createContext({renderKatexExpression:(tex)=>`MATH:${tex}`});
for(const name of ['escapeHtml','modelArtifactUrl','renderModelImage','renderModelHtml','renderInlineMarkdown']){
  const i=declarations.findIndex(item=>item[1]===name);
  vm.runInContext(source.slice(declarations[i].index,declarations[i+1].index),ui);
}
test('results render usable public and project report links with spaces while preserving code and math',()=>{
  const $=load(ui.renderInlineMarkdown('[论文](https://arxiv.org/abs/2503.13657) [实验](<reports/对比 结果.md>) `[示例](x.md)` $x$'));
  assert.equal($('a').length,2);
  assert.equal($('a').first().attr('href'),'https://arxiv.org/abs/2503.13657');
  assert.equal($('a').last().attr('href'),'/api/file?path=reports%2F%E5%AF%B9%E6%AF%94%20%E7%BB%93%E6%9E%9C.md');
  assert.equal($('code').text(),'[示例](x.md)');
  assert.match($.text(),/MATH:x/);
});
test('result links never execute scripts or treat candidate absolute paths as merged reports',()=>{
  const $=load(ui.renderInlineMarkdown('[x](javascript:alert) [y](data:text/html,x) [z](//external.invalid) [old](/tmp/worker/report.md) [escape](../outside.md) <img src=x onerror=alert(1)>'));
  assert.equal($('a,img,script').length,0);
  assert.match($.text(),/worker\/report.md/);
});
