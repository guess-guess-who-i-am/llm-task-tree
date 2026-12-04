import test from 'node:test';
import assert from 'node:assert/strict';
import {blindInput} from './replay-historical-grading.mjs';

test('initial analyst receives actual request and initial source, never future labels or prescribed staffing',()=>{
 const packet={packetId:'opaque',request:'修复空名称并保持非空名称行为',preExecutionMaterials:[{path:'x.py',content:'initial source'}],materialStatus:'initial',
  wallMs:1,actualWorkers:8,status:'completed',qualityPassed:true,finalOutput:'future implementation',modelRounds:25};
 assert.deepEqual(blindInput(packet),{request:packet.request,preExecutionMaterials:packet.preExecutionMaterials,materialStatus:'initial'});
 const a=JSON.stringify(blindInput(packet));packet.wallMs=999999;packet.qualityPassed=false;packet.actualWorkers=1;packet.finalOutput='wrong';
 assert.equal(JSON.stringify(blindInput(packet)),a);
});
