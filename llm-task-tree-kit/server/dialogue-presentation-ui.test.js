import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {load} from 'cheerio';
import { dialogueMarkdown } from './dialogue-actions.js';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const markup=load(await readFile(new URL('../public/index.html',import.meta.url),'utf8'));
function fn(name){const ds=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)],i=ds.findIndex(d=>d[1]===name);assert.ok(i>=0,name);return source.slice(ds[i].index,ds[i+1]?.index??source.length);}
const ui=vm.createContext({URL,window:{location:{href:'http://localhost/?tree=reference&subtree=subtrees/old.md&node=OLD'}},treeRegistry:{trees:[{id:'method',path:'task-tree.md'},{id:'reference',path:'trees/reference.md'}]},escapeHtml:s=>String(s).replaceAll('<','&lt;'),attr:String,renderMarkdownLite:s=>String(s).replaceAll('<','&lt;')});
for(const name of ['directRunBrief','directRunSourceUrl','directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml','directRunLiveParts','directRunEventsHtml','directRunParallelHtml','directRunAgentActivityHtml','directRunReviewPending','directRunCompletionNotice','directRunAcceptanceResult','directRunAcceptanceHtml','directRunTypingLabel','directRunStreamValue','directRunTranscriptHtml'])vm.runInContext(fn(name),ui);

test('composer groups materials on the left, actions on the right, and exposes a native error disclosure',()=>{
  const dialog=markup('#directRunDialog');
  const details=dialog.find('details#directRunErrorDetails[hidden]');
  assert.equal(details.length,1);
  assert.equal(details.attr('open'),undefined);
  assert.equal(details.children('summary#directRunErrorSummary').length,1);
  assert.equal(details.find('#directRunError').length,1);
  assert.equal(dialog.find('.directRunComposerTools #directRunAttachBtn').length,1);
  assert.equal(dialog.find('.directRunComposerTools #directRunMaterialsBtn').length,1);
  assert.equal(dialog.find('.directRunComposerTools #directRunUseMaterials').length,1);
  assert.equal(dialog.find('.directRunComposerActions #directRunStopBtn').length,1);
  assert.equal(dialog.find('.directRunComposerActions #directRunSendBtn[type="submit"]').length,1);
  assert.equal(dialog.find('#directRunMessageInput.directRunMessageInput').length,1);
  assert.equal(dialog.find('#directRunConversationMeta,.directRunAttachmentHelp').length,0);
});

test('error details fold by default, retain full text and preserve the user choice across progress updates',()=>{
  const els={directRunError:{textContent:''},directRunErrorDetails:{dataset:{},open:true,hidden:true},directRunErrorSummary:{textContent:''}};
  const ctx=vm.createContext({els});
  for(const name of ['directRunVisibleError','renderDirectRunError'])vm.runInContext(fn(name),ctx);
  const error='git cherry-pick 失败：\n'+('完整错误详情，不截断\n'.repeat(2000))+'END_OF_ERROR';
  const run={id:'failed-a',status:'failed',error};
  const saved=JSON.stringify(run);
  ctx.renderDirectRunError(run);
  assert.equal(els.directRunErrorDetails.hidden,false);
  assert.equal(els.directRunErrorDetails.open,false);
  assert.equal(els.directRunError.textContent,'本轮执行失败：'+error);
  els.directRunErrorDetails.open=true;
  ctx.renderDirectRunError({...run,progress:{elapsedMs:12345}});
  assert.equal(els.directRunErrorDetails.open,true,'polling cannot close manually expanded details');
  ctx.renderDirectRunError({...run,id:'failed-b'});
  assert.equal(els.directRunErrorDetails.open,false,'another conversation starts collapsed');
  ctx.renderDirectRunError({id:'running',status:'running',progressReadError:'HTTP 503'});
  assert.equal(els.directRunErrorSummary.textContent,'查看连接详情');
  assert.match(els.directRunError.textContent,/不代表任务已结束/);
  ctx.renderDirectRunError({id:'running',status:'running'});
  assert.equal(els.directRunErrorDetails.hidden,true);
  assert.equal(els.directRunError.textContent,'');
  ctx.renderDirectRunError({id:'blocked',status:'blocked',error:'等待真人记录'});
  assert.equal(els.directRunErrorSummary.textContent,'查看待补充或协调条件');
  assert.doesNotMatch(els.directRunError.textContent,/执行失败/);
  assert.equal(JSON.stringify(run),saved,'presentation changes cannot mutate saved results');
});

test('legacy receipts including receipt-only replies are folded without shortening original text',()=>{
  const content='简明正式回答\n\n【实际交付回执】\n'+('N1 字段：旧值 → 新值\n'.repeat(165));
  const run={status:'completed',messages:[{role:'assistant',content}],output:'简明正式回答'};
  const html=ui.directRunTranscriptHtml(run);
  assert.match(html,/<details[^>]*class="directRunDisclosure directRunReceipt"/);
  assert.doesNotMatch(html,/<details[^>]*\bopen\b/);
  assert.match(html,/<article[^>]*>[\s\S]*简明正式回答[\s\S]*<\/article>/);
  assert.ok(!html.match(/<article[\s\S]*?<\/article>/)?.[0].includes('N1 字段'));
  assert.equal(content.length,run.messages[0].content.length);
  const only=ui.directRunTranscriptHtml({status:'completed',messages:[{role:'assistant',content:'【实际交付回执】\n文件清单'}]});
  assert.ok(!only.includes('<article'));
});
test('streaming narration is folded, formal answer and reasoning have separate owners',()=>{
  const history=[{role:'user',content:'执行'},{role:'assistant',content:'完成\n\n【实际交付回执】\n文件完整清单',presentation:{process:'读文件\n写文件',answer:'完成'}}];
  const html=ui.directRunTranscriptHtml({status:'completed',messages:history,output:'读文件\n写文件完成',reasoning:'独立推理'});
  assert.equal((html.match(/>完成<\/div>/g)||[]).length,1,'answer not duplicated by run.output');
  assert.match(html,/directRunProcess/);assert.match(html,/directRunReasoning/);assert.match(html,/directRunReceipt/);
  const live=ui.directRunTranscriptHtml({status:'running',messages:[history[0]],output:'先检查文件。'});
  assert.match(live,/directRunProcess/);assert.ok(!live.includes('directRunMessage--assistant'));
  const exported=dialogueMarkdown({messages:history});
  assert.match(exported,/读文件\n写文件/);assert.match(exported,/文件完整清单/);
});

test('long formal reports render once in the white message in saved and unsaved terminal rounds',()=>{
  const report='**目前能辅助识别部分问题步骤，但还不能可靠地给每一步标注奖励。**\n\n'+
    '根据上一轮保存的实验回执，结果如下。当前候选未找到对应实验报告，以下已保存结果尚未重新核对原始数据。\n\n'+
    '| 评价方式 | 已有结果 | 能说明什么 |\n| --- | --- | --- |\n| 完整轨迹 | 准确率71.2% | 事后诊断 |\n\n'+
    '独立留出受服务空响应和用量缺失影响，尚未完成，不能确定哪个方法最好。';
  for(const status of ['completed','failed','blocked','stopped'])for(const saved of [false,true]){
    const run={status,output:report,messages:saved?[{role:'assistant',content:report}]:[]};
    const $=load(ui.directRunTranscriptHtml(run));
    assert.equal($('.directRunMessage--assistant .directRunMarkdown').text(),report,status+' saved='+saved);
    assert.equal($('.directRunMessage--assistant').length,1);
    assert.equal($('.directRunReportDetails').length,0);
    assert.equal($.text().split('准确率71.2%').length-1,1);
  }
});

test('running branch cards belong below the latest user request, never above old dialogue',()=>{
  const html=ui.directRunTranscriptHtml({status:'running',messages:[{role:'user',content:'旧问题'},{role:'assistant',content:'旧回答'},{role:'user',content:'本轮要求'}],parallel:{id:'r',ownerMessageIndex:2,jobs:[{taskId:'a',title:'当前子任务',status:'running'}]}});
  assert.ok(html.indexOf('旧回答')<html.indexOf('本轮要求'));
  assert.ok(html.indexOf('本轮要求')<html.indexOf('data-direct-run-parallel'),'branch cards must follow their owning request');
  assert.ok(html.indexOf('data-direct-run-parallel')<html.indexOf('data-direct-run-typing'));
  assert.equal((html.match(/data-direct-run-parallel/g)||[]).length,1);
});

test('single-node delivery and host status are visible before the final worker answer',()=>{
  const run={id:'r',status:'completed',review:{verdict:'pass',reason:'已核对'},appliedFiles:['reports/result.md'],
    messages:[{role:'user',content:'旧请求'},{role:'assistant',content:'旧答复'},
      {role:'user',content:'本次实验'},
      {role:'assistant',content:'实验37/48。执行者工作已结束，结果待宿主整合验收。'}]};
  const html=ui.directRunTranscriptHtml(run);
  assert.ok(html.indexOf('旧答复')<html.indexOf('data-direct-run-parallel'));
  assert.ok(html.indexOf('本次实验')<html.indexOf('data-direct-run-parallel'));
  assert.ok(html.indexOf('data-direct-run-parallel')<html.indexOf('实验37/48'));
  assert.match(ui.directRunCompletionNotice(run),/已合入主项目.*提交时/);
  assert.equal(ui.directRunCompletionNotice({...run,status:'failed'}).includes('已合入主项目并通过'),false);
});

test('historical child cards keep explicit ownership and missing ownership falls back before live output',()=>{
  const messages=[{role:'user',content:'原所属请求'},{role:'assistant',content:'原回答'},{role:'user',content:'新要求'}];
  const parallel={id:'old',ownerMessageIndex:0,jobs:[{taskId:'a',status:'completed'}]};
  const owned=ui.directRunTranscriptHtml({status:'running',messages,parallel});
  assert.ok(owned.indexOf('原所属请求')<owned.indexOf('data-direct-run-parallel'));
  assert.ok(owned.indexOf('data-direct-run-parallel')<owned.indexOf('原回答'));
  const fallback=ui.directRunTranscriptHtml({status:'running',messages,parallel:{...parallel,ownerMessageIndex:undefined}});
  assert.ok(fallback.indexOf('新要求')<fallback.indexOf('data-direct-run-parallel'));
  assert.ok(fallback.indexOf('data-direct-run-parallel')<fallback.indexOf('data-direct-run-typing'));
});

test('late child ownership forces transcript reposition and paused branches have a clear label',()=>{
  vm.runInContext(fn('directRunMessageSignature'),ui);
  const run={messages:[{role:'user',content:'请求'}],parallel:{id:'r',jobs:[{taskId:'a',status:'paused'}]}};
  const before=ui.directRunMessageSignature(run);
  run.parallel.ownerMessageIndex=0;
  assert.notEqual(ui.directRunMessageSignature(run),before,'late persisted ownership must reposition existing cards');
  assert.match(ui.directRunParallelHtml(run),/已暂停/);
});

test('terminal conversation publishes the independent acceptance verdict and evidence',()=>{
  const run={status:'completed',review:{status:'passed',verdict:'pass',reason:'合成数据下采集、提取与应用已联通；真实模型和SSH尚未验证。',evidence:['采集测试5/5通过','提取测试8/8通过']},messages:[{role:'user',content:'完成任务'}]};
  const result=ui.directRunAcceptanceResult(run),html=ui.directRunTranscriptHtml(run);
  assert.equal(result.kind,'passed');assert.match(html,/最终验收：通过/);assert.match(html,/合成数据下采集、提取与应用已联通/);
  assert.match(html,/查看验收证据（2项）/);assert.match(html,/采集测试5\/5通过/);
  assert.doesNotMatch(html,/真实模型和SSH尚未验证[\s\S]*本轮已结束/);
});

test('completed branch results are readable while siblings run and remain separate from final acceptance',()=>{
  const run={id:'r',status:'running',parallel:{id:'p',jobs:[
    {taskId:'early',status:'completed',output:'已实测40次；目录精确18/20，预算不等。'},
    {taskId:'late',status:'running',output:'尚在调查的过程旁白'}]}};
  const $=load(ui.directRunParallelHtml(run));
  assert.equal($('.directRunBranchResult').length,1);
  assert.match($('.directRunBranchResult').text(),/已实测40次/);
  assert.equal($('.directRunBranchResult').attr('open'),undefined);
  assert.doesNotMatch($.text(),/尚在调查的过程旁白|已整合并通过验收/);
});

test('merged results expose project reports and the actual source tree even when the viewer is in another subtree',()=>{
  const run={id:'run',status:'completed',treeId:'method',treePath:'task-tree.md',nodeId:'ROOT',review:{verdict:'pass'},
    appliedFiles:['a5-analysis/letta-comparison/EXPERIMENTS.zh.md','src/selection.mjs','../escape.md'],
    parallel:{id:'parallel',status:'accepted',jobs:[{taskId:'experiment',status:'completed',appliedFiles:['report.md']}]}};
  const $=load(ui.directRunParallelHtml(run));
  const report=$('.directRunArtifacts > ul a').filter((_,e)=>$(e).text().includes('EXPERIMENTS.zh.md'));
  assert.equal(report.length,1);
  assert.equal(report.attr('href'),'/api/file?path=a5-analysis%2Fletta-comparison%2FEXPERIMENTS.zh.md');
  const tree=$('a').filter((_,e)=>$(e).text().includes('查看来源树'));
  assert.equal(tree.attr('href'),'/?tree=method&node=ROOT');
  assert.equal(tree.hasClass('directRunResultAction'),true);
  assert.equal($('.directRunResultActions [data-delivery-run=run]').length,1);
  assert.equal($('a[href*="escape"]').length,0);
  assert.doesNotMatch($.text(),/整体尚待验收/);
});

test('source navigation distinguishes registered roots from subtrees and preserves SSH connection parameters',()=>{
  ui.window.location.href='http://localhost/?sshLauncher=http%3A%2F%2F127.0.0.1%3A5380&sshProfile=profile&tree=method&subtree=subtrees/old.md&node=OLD';
  try {
    for(const [treeId,treePath,nodeId,subtree] of [
      ['reference','trees/reference.md','N2',null],
      ['method','subtrees/深层.md','N1_B','subtrees/深层.md']
    ]){
      const $=load(ui.directRunParallelHtml({id:'r',status:'completed',treeId,treePath,nodeId}));
      const url=new URL($('a').filter((_,e)=>$(e).text().includes('查看来源树')).attr('href'),'http://localhost');
      assert.equal(url.searchParams.get('tree'),treeId);
      assert.equal(url.searchParams.get('node'),nodeId);
      assert.equal(url.searchParams.get('subtree'),subtree);
      assert.equal(url.searchParams.get('sshLauncher'),'http://127.0.0.1:5380');
      assert.equal(url.searchParams.get('sshProfile'),'profile');
    }
  } finally {ui.window.location.href='http://localhost/?tree=reference&subtree=subtrees/old.md&node=OLD';}
});

test('partial merged reports stay available without claiming final acceptance or exposing unmerged files',()=>{
  const run={id:'r',status:'running',treeId:'method',treePath:'trees/research.md',nodeId:'R',parallel:{id:'p',
    result:{partialIntegration:{appliedFiles:['reports/已完成.md']}},jobs:[{taskId:'a',status:'running',changedFiles:['not-merged.md']}]}};
  const $=load(ui.directRunParallelHtml(run));
  assert.equal($('details a[href*="api/file"]').length,1);
  assert.match($.text(),/已合入成果/);
  assert.doesNotMatch($.text(),/已整合并通过验收|not-merged/);
});

test('completed branches do not show stale summarizing and merging activities as live progress',()=>{
  const html=ui.directRunParallelHtml({id:'r',status:'completed',review:{verdict:'pass'},parallel:{id:'p',status:'accepted',jobs:[{
    taskId:'a',status:'completed',activity:{label:'正在整合分支成果'},contextActivity:{message:'正在整理长上下文'},appliedFiles:['report.md']}]}});
  assert.doesNotMatch(html,/正在整理长上下文|正在整合分支成果/);
  assert.match(html,/整体验收已通过/);
});

test('hundreds of raw receipts stay folded while reported merged documents are immediately readable',()=>{
  const run={id:'r',status:'completed',review:{verdict:'pass'},output:'结果见[实验报告](</tmp/worker/reports/experiment.md>)。',
    appliedFiles:[...Array.from({length:410},(_,i)=>`evidence/call-${i}.json`),'reports/experiment.md']};
  const $=load(ui.directRunParallelHtml(run));
  assert.equal($('details[open]').length,0,'do not expand hundreds of raw receipts');
  assert.equal($('a').filter((_,e)=>$(e).text()==='实验报告').length,1);
  assert.equal($('details a').length,411,'raw evidence remains available on demand');
});

test('partial acceptance states its delivery scope and keeps reviewer advisories visible',()=>{
  const run={status:'completed',review:{status:'passed',verdict:'pass',reason:'本轮交付已通过检查。',dependencyScope:{complete:false},advisories:[{problem:'真实环境验证仍待补充'}]},messages:[]};
  const html=ui.directRunTranscriptHtml(run);
  assert.match(html,/最终验收：通过（当前交付范围）/);
  assert.match(html,/验收Agent提示（1项）/);
  assert.match(html,/真实环境验证仍待补充/);
});

test('execution completion without a reviewer is clearly distinct from accepted delivery',()=>{
  const run={status:'completed',messages:[{role:'assistant',content:'已完成'}]};
  const html=ui.directRunTranscriptHtml(run);
  assert.match(html,/本轮执行完成：未生成最终验收结论/);
  assert.match(html,/不能把本轮当作完整交付/);
  assert.doesNotMatch(html,/最终验收：通过/);
});

test('an interrupted review does not label already integrated results as rejected or unmerged',()=>{
  const run={status:'failed',workspacePath:'/retained/review',appliedFiles:['one.txt','two.txt'],
    review:{verdict:'failed',failureCategory:'model-quota',reason:'账户额度不足，检查中断'}};
  const result=ui.directRunAcceptanceResult(run);
  assert.equal(result.kind,'incomplete');
  assert.match(result.title,/验收.*中断/);assert.doesNotMatch(result.title,/未通过/);
  const notice=ui.directRunCompletionNotice(run);
  assert.match(notice,/2 个文件.*合入回执/);
  assert.doesNotMatch(notice,/没有文件合入|不代表主树已更新/);
});

 test('blocked review is unfinished awaiting input, never a product failure or active stream',()=>{
  const run={status:'blocked',workspacePath:'/retained',error:'需要真人数据',review:{verdict:'blocked',reason:'需要真人数据',solution:'收到同期数据后继续',evidence:['无真人记录']}};
  const result=ui.directRunAcceptanceResult(run);
  assert.equal(result.kind,'incomplete');assert.match(result.title,/待补充/);
  assert.doesNotMatch(ui.directRunAcceptanceHtml(run),/未通过|执行失败/);
  assert.match(ui.directRunCompletionNotice(run),/待补充/);
  assert.doesNotMatch(ui.directRunTranscriptHtml({...run,messages:[{role:'assistant',content:'已有成果保留'}]}),/data-direct-run-typing/);
});
