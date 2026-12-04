import test from 'node:test';import assert from 'node:assert/strict';import {agentControls} from './agent-controls.js';
test('an integrating worker can pause even when it no longer accepts business guidance',()=>{
 const control=agentControls({status:'running'},{status:'preparing',acceptingGuidance:false,workerCompleted:true});
 assert.equal(control.canPause,true);assert.equal(control.messageMode,'continue');
 assert.equal(agentControls({status:'accepted'},{status:'completed',acceptingGuidance:false}).canPause,false);
});
