import test from 'node:test';
import assert from 'node:assert/strict';
import {recordExecutionFailure,consumeExecutionFailures} from './execution-failure-memory.js';
const fail=(state,id,command,result={ok:false,exitCode:1,stderr:'missing required input'},cwd='/project')=>recordExecutionFailure(state,{name:'exec_command',args:{command,cwd},callId:id,result});

test('stable stderr is not hidden by changing ordinary stdout',()=>{
 const state={};fail(state,'one','check',{ok:false,exitCode:1,stderr:'missing input',stdout:'progress 1'});consumeExecutionFailures(state);
 const result=fail(state,'two','check ',{ok:false,exitCode:1,stderr:'missing input',stdout:'progress 2'});
 assert.equal(result.repeatReason,'same-failure-evidence');
});
test('parallel failures are one attempt until an actual model request consumes them',()=>{
 const state={};assert.equal(fail(state,'one','A').repeatReason,undefined);assert.equal(fail(state,'two','B').repeatReason,undefined);
 assert.equal(state.supervisionToolFailure,undefined);consumeExecutionFailures(state);
 assert.equal(fail(state,'three','C').repeatReason,'same-failure-evidence');
});
test('unrelated success and running receipts cannot clear failure, but exact successful recovery can',()=>{
 const state={};fail(state,'one','A');consumeExecutionFailures(state);
 fail(state,'pwd','pwd',{ok:true,exitCode:0});fail(state,'running','A',{ok:true,running:true});
 assert.equal(fail(state,'two','A').repeatReason,'same-failure-evidence');
 fail(state,'fixed','A',{ok:true,exitCode:0});assert.equal(state.localToolFailures,undefined);assert.equal(state.supervisionToolFailure,undefined);
 assert.equal(fail(state,'new','A').repeatReason,undefined);
});
test('different cwd and different diagnostics are separate evidence even with the same exit code',()=>{
 const state={};fail(state,'one','A');consumeExecutionFailures(state);
 assert.equal(fail(state,'two','B',undefined,'/other').repeatReason,undefined);
 assert.equal(fail(state,'three','C',{ok:false,exitCode:1,stderr:'permission denied'}).repeatReason,undefined);
});
test('successful action only resolves itself, not another failed operation sharing a symptom',()=>{
 const state={};fail(state,'one','A');fail(state,'two','B');consumeExecutionFailures(state);
 fail(state,'fixed','A',{ok:true,exitCode:0});assert.ok(state.localToolFailures);
 assert.equal(fail(state,'again','B').repeatReason,'same-failure-evidence');
});
test('command batch envelopes do not duplicate the child failures already tracked by their execution path',()=>{
 const state={};const batch=(id,childError)=>recordExecutionFailure(state,{name:'exec_commands',args:{commands:[{id:'x',command:'A'},{id:'y',command:'B'}]},callId:id,result:{ok:false,results:[{id:'x',toolCallId:`${id}:x`,exitCode:1,stderr:childError},{id:'y',toolCallId:`${id}:y`,exitCode:0}]}});
 batch('one','missing A');consumeExecutionFailures(state);batch('two','missing B');
 assert.equal(state.localToolFailures,undefined);assert.equal(state.supervisionToolFailure,undefined);
});

test('escalated tool failures retain safe mechanism details while discarding credential values',()=>{
 const state={},result={ok:false,error:{message:'temporary failure: missing input; password=SYNTHETIC_PASSWORD; Authorization: Bearer SYNTHETIC_BEARER',code:'INPUT_UNAVAILABLE'},request:{secret:'SYNTHETIC_REQUEST'}};
 fail(state,'one','private arguments',result);consumeExecutionFailures(state);fail(state,'two','private arguments',result);
 assert.match(state.supervisionToolFailure,/temporary failure: missing input/);
 assert.match(state.supervisionToolFailure,/INPUT_UNAVAILABLE/);
 assert.doesNotMatch(JSON.stringify(state),/SYNTHETIC_|private arguments/);
});
for(const [result,label] of [[{timedOut:true},/超时/],[{hookBlocked:true},/Hook/]])test(`escalation preserves the ${JSON.stringify(result)} mechanism`,()=>{
 const state={};fail(state,'one','A',result);consumeExecutionFailures(state);fail(state,'two','A',result);
 assert.match(state.supervisionToolFailure,label);
});
