import test from 'node:test';
import assert from 'node:assert/strict';
import {branchActivity,deliveryCounts,hasActiveWork,presentedJobState} from './agent-outcomes.js';

test('capacity waits and dependencies do not inflate the count of executing branches',()=>{
 const jobs=[{taskId:'a',status:'running',capacityActivity:{status:'waiting'}},{taskId:'b',status:'queued',dependsOn:['c']},{taskId:'c',status:'running'}];
 assert.equal(presentedJobState(jobs[0],jobs).status,'waiting');
 assert.deepEqual(deliveryCounts(jobs),{total:3,completed:0,running:1,waiting:2,delegated:0});
});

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

test('a branch with an in-flight request is executing even when its delivery gate waits',()=>{
 const jobs=[
  {taskId:'a',status:'running',deliveryActivity:{status:'waiting'},requestActivity:{status:'generating'},activeModelRequests:1},
  {taskId:'b',status:'running',deliveryActivity:{status:'waiting'},requestActivity:{status:'waiting'}},
  {taskId:'c',status:'running',deliveryActivity:{status:'waiting'},activeTools:{read:{}}}
 ];
 for(const job of jobs)assert.equal(presentedJobState(job,jobs).status,'running',job.taskId);
 assert.equal(hasActiveWork(jobs[0]),true);
 assert.deepEqual(deliveryCounts(jobs),{total:3,completed:0,running:3,waiting:0,delegated:0});
 const activity=branchActivity(jobs);
 assert.equal(activity.requests,1);
 assert.equal(activity.modelBranches,1);
 assert.equal(activity.executing,2);
 assert.equal(activity.tools,1);
});

test('a delivery-waiting branch with finished work is still presented as waiting',()=>{
 const jobs=[
  {taskId:'a',status:'running',deliveryActivity:{status:'waiting'},requestActivity:{status:'completed'}},
  {taskId:'b',status:'running'}
 ];
 assert.equal(presentedJobState(jobs[0],jobs).status,'waiting');
 assert.deepEqual(deliveryCounts(jobs),{total:2,completed:0,running:1,waiting:1,delegated:0});
});
