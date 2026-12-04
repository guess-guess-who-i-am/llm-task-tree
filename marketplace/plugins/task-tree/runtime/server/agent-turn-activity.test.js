import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {recordAgentActivity,agentActivityView} from './agent-turn-activity.js';
import {serializeDialogueState,restoreDialogueState} from './dialogue-state.js';

const state=()=>({id:'turn',agentTracking:true,createdAt:'2026-11-11T10:43:25Z'});
const old={agentId:'agent-old',runId:'earlier-run',taskId:'a',title:'资料分析',status:'completed'};
test('listing and reading history do not imply a new or continued executor',()=>{
  const run=state();recordAgentActivity(run,'agent_list',{}, {agents:[old]});
  assert.equal(agentActivityView(run).counts.observed,0);
  recordAgentActivity(run,'agent_read',{agentId:old.agentId},{...old,report:'private report',turns:[]});
  recordAgentActivity(run,'agent_wait',{targets:[{agentId:old.agentId}]},{agents:[old]});
  const view=agentActivityView(run);
  assert.equal(view.counts.created,0);assert.equal(view.counts.continued,0);assert.equal(view.counts.observed,1);
  assert.equal(view.links.length,1);assert.equal(view.links[0].relationship,'observed');
  assert.ok(!JSON.stringify(view).includes('private report'));
});
test('followup, recovery and guidance keep their real execution identities and are not counted as new agents',()=>{
  for(const [execution,relationship] of [['followup','continued'],['resume','resumed'],['guidance','guided']]){
    const run=state();recordAgentActivity(run,'agent_read',{},old);
    const reply={...old,runId:execution==='followup'?'new-execution':old.runId,execution,status:'accepted'};
    recordAgentActivity(run,'agent_message',{},reply);recordAgentActivity(run,'agent_message',{},reply);
    const view=agentActivityView(run);
    assert.equal(view.counts.created,0);assert.equal(view.counts[relationship],1);assert.equal(view.counts.observed,0);
    assert.equal(view.links.filter(x=>x.relationship===relationship).length,1);
    assert.equal(view.links.find(x=>x.relationship===relationship).runId,reply.runId);
  }
});
test('actual new plan, resumed plan and missing old provenance remain distinct',()=>{
  const run=state();run.parallel={id:'plan',origin:'created',jobs:[{taskId:'a',startedAt:'now'},{taskId:'b',startedAt:'now'}]};
  assert.equal(agentActivityView(run).counts.created,2);
  run.parallel.origin='resumed';assert.equal(agentActivityView(run).counts.created,0);
  assert.equal(agentActivityView(run).counts.restoredBranches,2);
  assert.equal(agentActivityView({id:'old'}).tracking,'unrecorded');
  run.parallel.origin='created';run.parallel.jobs[1].startedAt='';
  assert.equal(agentActivityView(run).counts.created,1,'a planned but unstarted job is not a newly running Agent');
});
test('repeated accepted requests do not claim to start another execution',()=>{
  const run=state();recordAgentActivity(run,'agent_message',{}, {...old,status:'accepted',execution:'existing'});
  const view=agentActivityView(run);assert.equal(view.counts.created,0);assert.equal(view.counts.continued,0);
  assert.equal(view.counts.reused,1);assert.equal(view.links[0].relationship,'reused');
});
test('durable per-turn links survive restart without persisting tool payloads or historical ownership',()=>{
  const run=state();recordAgentActivity(run,'agent_message',{}, {...old,status:'accepted',execution:'followup',report:'secret marker'});
  run.agentLinks[0].report='secret marker';run.agentLinks[0].arguments={content:'secret marker'};
  const saved=serializeDialogueState({runs:[run]});assert.ok(!JSON.stringify(saved).includes('secret marker'));
  const restored=restoreDialogueState(saved).runs[0];assert.equal(restored.agentTracking,true);
  assert.equal(agentActivityView(restored).counts.continued,1);
  assert.equal(agentActivityView(state()).links.length,0,'the next user turn cannot inherit the previous turn\'s participants');
});
test('dialogue shows zero new agents and historical references separately, with a real navigation target',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunParallelHtml('),source.indexOf('\nfunction directRunCompletionNotice('));
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const c=vm.createContext({escapeHtml:escape,attr:escape});vm.runInContext(fn,c);
  const run=state();recordAgentActivity(run,'agent_read',{}, {...old,title:'<历史资料>'});
  const html=c.directRunParallelHtml({...run,agentActivity:agentActivityView(run)});
  assert.match(html,/本轮新建 0/);assert.match(html,/仅查看历史/);assert.match(html,/&lt;历史资料&gt;/);
  assert.match(html,/data-agent-run="earlier-run"/);assert.match(html,/data-agent-task="a"/);
  assert.doesNotMatch(html,/已按需拆分/);
  assert.match(c.directRunParallelHtml({id:'legacy',agentActivity:{tracking:'unrecorded',links:[],counts:{}}}),/关联未记录/);
});
