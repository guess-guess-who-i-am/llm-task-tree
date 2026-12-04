import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {load} from 'cheerio';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
function fn(name){const list=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)],i=list.findIndex(x=>x[1]===name);assert.ok(i>=0,name);return source.slice(list[i].index,list[i+1]?.index??source.length);}
function context(){const ui=vm.createContext({escapeHtml:String,attr:String,renderMarkdownLite:String});for(const name of ['directRunBrief','directRunReviewPending','directRunAcceptanceResult','directRunAcceptanceHtml','directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml'])vm.runInContext(fn(name),ui);return ui;}
const technical=('prerequisite-recovery 日志：退出码0，PID54789，/tmp/workspace/log.json；完成248次采样，无变化。').repeat(40);
const reason=technical+'恢复条件是提供带接收时间的新聊天及新语音，之后继续验证。';
test('blocked report has at most 150 visible characters and retains the real continuation condition',()=>{
 const ui=context(),run={status:'blocked',review:{verdict:'blocked',reason,solution:'已有成果保留，无需重新授权。',evidence:['raw evidence']}};
 const original=JSON.stringify(run),html=load(ui.directRunAcceptanceHtml(run));
 const brief=html('.directRunAcceptance > p').text();
 assert.ok([...brief].length<=150,brief);assert.match(brief,/接收时间.*新聊天.*新语音/);
 assert.doesNotMatch(brief,/PID|prerequisite|\/tmp|退出码/);
 assert.equal(html('details[open]').length,0);assert.match(html('details').text(),/PID54789/);
 assert.equal(JSON.stringify(run),original);
});
test('formal assistant reports stay intact in one message; user requests and qualified answers stay intact',()=>{
 const ui=context();
 const long=technical+'尚未完成，需要补充真实输入。';
 const html=load(ui.directRunMessageHtml({role:'assistant',content:long},1));
 assert.equal(html('article .directRunMarkdown').first().text(),long);
 assert.equal(html('.directRunReportDetails').length,0,'no extracted duplicate or folded formal report');
 const user=load(ui.directRunMessageHtml({role:'user',content:long},0));assert.equal(user('article .directRunMarkdown').text(),long);
 const concise='功能已修复，合成测试通过；真实数据尚未验证。';
 assert.match(ui.directRunMessageHtml({role:'assistant',content:concise},1),/真实数据尚未验证/);
});
test('technical-only failures never imply success and preserve exact raw diagnostics',()=>{
 const ui=context(),raw='git diff ENOENT /tmp/missing';
 const html=load(ui.directRunAcceptanceHtml({status:'failed',error:raw}));
 assert.match(html('strong').text(),/失败/);assert.match(html('details').text(),/git diff ENOENT/);
});
