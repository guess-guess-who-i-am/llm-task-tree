import test from 'node:test';
import assert from 'node:assert/strict';
import {integratedDeliveryView} from './delivery-presentation.js';
import {dialogueSnapshot} from './dialogue-actions.js';

const candidate='/project/备用/worker';
const answer=`已有40次实测：[对比总览](<${candidate}/reports/对比 总览.md>)。下游37/48，未验证完整系统。`;
const run=()=>({id:'r',status:'completed',review:{verdict:'pass'},projectRoot:'/project',
  checkpoint:{workerPath:candidate},appliedFiles:['reports/对比 总览.md'],output:'检查原响应。\n'+answer,
  presentation:{process:'检查原响应。',answer},messages:[{role:'user',content:'对比实验'},
    {role:'assistant',content:'旧回答，不应被重写。'},
    {role:'user',content:'继续'},
    {role:'assistant',content:answer+'\n\n【实际交付回执】\n已合入',presentation:{process:'检查原响应。',answer}}]});

test('accepted single delivery resolves exact applied worker links in answer, snapshot and export without mutating history',()=>{
  const r=run(),before=JSON.stringify(r),view=integratedDeliveryView(r);
  assert.match(view.presentation.answer,/\[对比总览\]\(<reports\/对比 总览.md>\)/);
  assert.match(view.output,/\[对比总览\]\(<reports\/对比 总览.md>\)/);
  assert.match(view.messages.at(-1).content,/【实际交付回执】/);
  assert.match(view.presentation.answer,/下游37\/48，未验证完整系统/);
  assert.equal(view.messages[1].content,r.messages[1].content);
  assert.deepEqual(integratedDeliveryView({...r,...view}),view,'projection is idempotent');
  const exported=dialogueSnapshot({messages:r.messages},r);
  assert.match(exported.at(-1).presentation.answer,/\(<reports\/对比 总览.md>\)/);
  assert.equal(JSON.stringify(r),before);
});

test('pending, failed, stopped, unreviewed and answer-only results never project unmerged candidates as main-project delivery',()=>{
  for(const patch of [{status:'running'},{status:'failed'},{status:'stopped'},{review:null},{executionMode:'answer_only'}]){
    const r={...run(),...patch};
    assert.equal(integratedDeliveryView(r).presentation.answer,answer);
  }
});

test('only exact authorized roots and applied files resolve; same suffixes and code remain untouched',()=>{
  const r=run();
  const unchanged=[`[未合入](<${candidate}/secret.md>)`,`[别处](</elsewhere/reports/对比 总览.md>)`,
    `[嵌套](<${candidate}/other/reports/对比 总览.md>)`,`[越界](<${candidate}/../reports/对比 总览.md>)`,
    '[网页](https://example.org/reports/a.md)',`\`[示例](<${candidate}/reports/对比 总览.md>)\``,
    '```md\n'+answer+'\n```'];
  r.presentation.answer=[answer,...unchanged].join('\n');
  const actual=integratedDeliveryView(r).presentation.answer;
  assert.ok(actual.startsWith('已有40次实测：[对比总览](<reports/对比 总览.md>)'));
  for(const text of unchanged)assert.ok(actual.includes(text),text);
});

test('a later assistant answer is not rewritten with the old run receipt',()=>{
  const r=run(),newAnswer={role:'assistant',content:`之后另一个任务：[文件](<${candidate}/reports/对比 总览.md>)`};
  const messages=dialogueSnapshot({messages:[...r.messages,{role:'user',content:'另一件事'},newAnswer]},r);
  assert.equal(messages.at(-1).content,newAnswer.content);
});

test('exact main-project and retained repair workspaces are supported without guessing directory suffixes',()=>{
  const r=run();r.retainedWorkspaces=[{workspacePath:'/repair'}];
  r.presentation.answer='[修复](/repair/reports/a.md) [项目](/project/reports/a.md)';
  r.appliedFiles.push('reports/a.md');
  assert.equal(integratedDeliveryView(r).presentation.answer,'[修复](<reports/a.md>) [项目](<reports/a.md>)');
});
