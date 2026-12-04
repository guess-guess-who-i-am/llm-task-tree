import test from 'node:test';
import assert from 'node:assert/strict';
import {ALLOCATION_GUIDANCE} from './execution-allocation.js';
import {NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';

test('dispatch policy makes latency the objective without a speculative single-worker admission test',()=>{
  assert.match(ALLOCATION_GUIDANCE,/优先缩短.*等待/);
  assert.match(ALLOCATION_GUIDANCE,/独立来源|独立平台/);
  assert.match(ALLOCATION_GUIDANCE,/公共.*唯一.*负责人/);
  assert.doesNotMatch(ALLOCATION_GUIDANCE,/不能由单人以相近轮次|若拆分后每支仍要走与单人相近/);
  for(const tool of [NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL]){
    assert.match(tool.function.description,/独立.*(?:启动|派发)/);
    assert.doesNotMatch(tool.function.description,/不能由单人以相近轮次/);
  }
});
