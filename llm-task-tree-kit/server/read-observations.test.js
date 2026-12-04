import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadObservations} from './read-observations.js';

const read=(tracker,round,args={path:'x'},result={ok:true,content:'source'})=>tracker.record({name:'read_file',args,result,round,ok:true,invoked:true});

test('same-wave duplicates do not imply a model repeated an observation',()=>{
 const tracker=createReadObservations();read(tracker,1);read(tracker,1);
 assert.equal(tracker.feedback(),undefined);
 assert.ok(read(tracker,2));assert.ok(tracker.feedback());assert.equal(tracker.feedback(),undefined);
});

test('ranges and content are actual observation identity, while object key order and Hook prose are not',()=>{
 const tracker=createReadObservations();
 read(tracker,1,{path:'x',offset:0,limit:20},{ok:true,content:'source',hookContext:'first'});
 assert.ok(read(tracker,2,{limit:20,offset:0,path:'x'},{content:'source',ok:true,hookContext:'second'}));
 tracker.feedback();
 assert.equal(read(tracker,3,{path:'x',offset:20,limit:20}),undefined);
 assert.equal(read(tracker,4,{path:'x',offset:20,limit:20},{ok:true,content:'changed'}),undefined);
});

test('unrelated successful actions do not erase unchanged read evidence',()=>{
 const tracker=createReadObservations();read(tracker,1);
 tracker.record({name:'exec_command',args:{command:'pwd'},result:{exitCode:0},round:2,ok:true,invoked:true});
 assert.ok(read(tracker,3));
 assert.match(tracker.feedback().content,/相同内容/);
});
test('a verification reread is advisory and changed content is new evidence',()=>{
 const tracker=createReadObservations();read(tracker,1);
 tracker.record({name:'apply_patch',args:{},result:{ok:true},round:2,ok:true,invoked:true});
 assert.ok(read(tracker,3));assert.match(tracker.feedback().content,/核对.*修改|验证.*读取/);
 assert.equal(read(tracker,4,{path:'x'},{ok:true,content:'actual change'}),undefined);
});
test('a denied action is not executed progress, and a failed read does not count as an observation',()=>{
 const tracker=createReadObservations();read(tracker,1);
 tracker.record({name:'exec_command',args:{},result:{ok:false},round:2,ok:false,invoked:false});
 assert.ok(read(tracker,3));tracker.feedback();
 tracker.record({name:'read_file',args:{path:'x'},result:{ok:false},round:4,ok:false,invoked:true});
 assert.equal(read(tracker,5),undefined);
});

test('a shell observation never claims unchanged business progress',()=>{
 const tracker=createReadObservations();
 for(let round=1;round<8;round++)tracker.record({name:'exec_command',args:{command:'read or write'},result:{stdout:'same'},round,ok:true,invoked:true});
 assert.equal(tracker.feedback(),undefined);
});

test('one unchanged observation episode emits one advisory, retaining actual call references',()=>{
 const tracker=createReadObservations();
 const observe=(round)=>tracker.record({name:'read_file',args:{path:'entry.js'},result:{ok:true,content:'unchanged'},round,callId:`call-${round}`,ok:true,invoked:true});
 observe(1);const repeated=observe(2);
 assert.equal(repeated.previousToolCallId,'call-1');assert.equal(repeated.toolCallId,'call-2');
 assert.equal(repeated.previousRound,1);assert.equal(repeated.feedbackQueued,true);
 const feedback=tracker.feedback();
 assert.match(feedback.content,/call-1/);assert.match(feedback.content,/call-2/);
 for(let round=3;round<=20;round++){
  assert.equal(observe(round).feedbackQueued,false,'retain telemetry without repeating the same advice');
  assert.equal(tracker.feedback(),undefined);
 }
});

test('new content or a failed reread removes an obsolete pending advisory',()=>{
 for(const fail of [false,true]){
  const tracker=createReadObservations();read(tracker,1);read(tracker,2);
  tracker.record({name:'read_file',args:{path:'x'},result:fail?{ok:false,error:'ENOENT'}:{ok:true,content:'new evidence'},round:2,ok:!fail,invoked:true});
  assert.equal(tracker.feedback(),undefined,'latest actual observation wins before the next model request');
 }
});

test('a changed observation starts a fresh advisory episode with its own provenance',()=>{
 const tracker=createReadObservations();read(tracker,1);read(tracker,2);tracker.feedback();
 read(tracker,3,{path:'x'},{ok:true,content:'new evidence'});
 assert.equal(tracker.feedback(),undefined);
 assert.ok(read(tracker,4,{path:'x'},{ok:true,content:'new evidence'}));
 assert.ok(tracker.feedback());
 assert.ok(read(tracker,5,{path:'x'},{ok:true,content:'new evidence'}));
 assert.equal(tracker.feedback(),undefined);
});
