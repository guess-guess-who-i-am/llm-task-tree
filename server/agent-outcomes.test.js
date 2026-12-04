import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryCounts,presentedJobState} from './agent-outcomes.js';

test('delivery-waiting branches are presented as waiting, not executing',()=>{
  const jobs=[
    {taskId:'a',status:'running',deliveryActivity:{status:'waiting'}},
    {taskId:'b',status:'running',deliveryActivity:{status:'waiting'}},
    {taskId:'c',status:'running'}
  ];
  assert.deepEqual(presentedJobState(jobs[0],jobs),{
    status:'waiting',executionStatus:'running',deliveryStatus:'waiting'
  });
  assert.deepEqual(deliveryCounts(jobs),{
    total:3,completed:0,running:1,waiting:2,delegated:0
  });
});
