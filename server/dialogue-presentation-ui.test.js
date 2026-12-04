import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {load} from 'cheerio';
import { dialogueMarkdown } from './dialogue-actions.js';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const markup=load(await readFile(new URL('../public/index.html',import.meta.url),'utf8'));
function fn(name){const ds=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)],i=ds.findIndex(d=>d[1]===name);assert.ok(i>=0,name);return source.slice(ds[i].index,ds[i+1]?.index??source.length);}
const ui=vm.createContext({escapeHtml:s=>String(s).replaceAll('<','&lt;'),attr:String,renderMarkdownLite:s=>String(s).replaceAll('<','&lt;')});
for(const name of ['directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml','directRunLiveParts','directRunEventsHtml','directRunParallelHtml','directRunReviewPending','directRunCompletionNotice','directRunAcceptanceResult','directRunAcceptanceHtml','directRunTypingLabel','directRunStreamValue','directRunTranscriptHtml'])vm.runInContext(fn(name),ui);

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

test('running branch cards belong below the latest user request, never above old dialogue',()=>{
  const html=ui.directRunTranscriptHtml({status:'running',messages:[{role:'user',content:'旧问题'},{role:'assistant',content:'旧回答'},{role:'user',content:'本轮要求'}],parallel:{id:'r',ownerMessageIndex:2,jobs:[{taskId:'a',title:'当前子任务',status:'running'}]}});
  assert.ok(html.indexOf('旧回答')<html.indexOf('本轮要求'));
  assert.ok(html.indexOf('本轮要求')<html.indexOf('data-direct-run-parallel'),'branch cards must follow their owning request');
  assert.ok(html.indexOf('data-direct-run-parallel')<html.indexOf('data-direct-run-typing'));
  assert.equal((html.match(/data-direct-run-parallel/g)||[]).length,1);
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
