import test from 'node:test';import assert from 'node:assert/strict';import {resolveArtifactPath} from './experiment-assistant-recall-v28.mjs';
test('write allowlist compares canonical relative identity, not spelling of a legitimate path',()=>{
 const root='/tmp/recall-worker';
 for(const input of ['config.json','./config.json','/tmp/recall-worker/config.json'])assert.equal(resolveArtifactPath(root,input).relative,'config.json');
 assert.throws(()=>resolveArtifactPath(root,'../config.json'),/OUTSIDE_FIXTURE/);
 assert.throws(()=>resolveArtifactPath(root,'/tmp/recall-worker-other/config.json'),/OUTSIDE_FIXTURE/);
});
