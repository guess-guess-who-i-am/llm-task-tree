import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const c=vm.createContext({});
vm.runInContext(app.slice(app.indexOf('function directRunStatusLabel('),app.indexOf('\nfunction directRunDurationLabel(')),c);
const linked=(overrides={})=>({status:'stopped',parallel:{id:'',status:'preparing'},agentActivity:{links:[
  {runId:'p',taskId:'delivered',relationship:'guided',status:'completed',runStatus:'running'},
  {runId:'p',taskId:'observed',relationship:'observed',status:'completed',runStatus:'running'}
]},...overrides});

test('stopped main conversation does not hide a related parallel run still doing work',()=>{
  const label=c.directRunDialogStatusLabel(linked());
  assert.match(label,/主会话已停止/);
  assert.match(label,/关联分工进行中/);
  assert.doesNotMatch(label,/可继续对话|模型正在生成/);
});
test('merely reading a historical execution never makes it this conversation\'s live work',()=>{
  const run=linked();run.agentActivity.links[0].relationship='observed';
  assert.doesNotMatch(c.directRunDialogStatusLabel(run),/分工进行中/);
});
test('owner run status dominates a stale running job when the parallel owner stops',()=>{
  const run=linked();
  for(const link of run.agentActivity.links)Object.assign(link,{status:'running',runStatus:'stopped'});
  assert.doesNotMatch(c.directRunDialogStatusLabel(run),/分工进行中/);
});
test('a saved plan snapshot cannot override a stopped owner; completed main can show live linked review',()=>{
  assert.doesNotMatch(c.directRunDialogStatusLabel(linked({agentActivity:{links:[]},parallel:{id:'owned',status:'running'}})),/分工进行中/);
  const run=linked({status:'completed'});run.agentActivity.links[0].runStatus='checking';
  assert.match(c.directRunDialogStatusLabel(run),/主会话已结束.*分工验收中/);
  assert.doesNotMatch(c.directRunDialogStatusLabel(linked({agentActivity:{links:[]}})),/分工进行中/,'an empty plan placeholder is not an execution');
});
test('parallel queue and pause remain distinct from model generation',()=>{
  const run=linked();
  for(const [status,label] of [['queued','分工排队中'],['paused','分工已暂停'],['preparing','分工准备中'],['applying','分工整合中']]){
    run.agentActivity.links[0].runStatus=status;
    assert.match(c.directRunDialogStatusLabel(run),new RegExp(label));
  }
});
test('own running state and existing all-delivery-waiting explanation keep their meaning',()=>{
  assert.equal(c.directRunDialogStatusLabel(linked({status:'running'})),'执行中 · 尚未结束');
  assert.match(c.directRunDialogStatusLabel({status:'running',parallel:{jobs:[{status:'waiting'}]}}),/等待交付条件变化/);
});
