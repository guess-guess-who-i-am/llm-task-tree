import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewEvidence} from './review-evidence.js';

test('review indexes large deferred inventories by location while retaining the exact Git retrieval boundary',()=>{
 const files=['docs/conclusion.md',...Array.from({length:5000},(_,i)=>`research/results/subject-${i}/prediction.json`)];
 const prompt=reviewEvidence({patchPreview:'verified code diff',deferredEvidence:{baseCommit:'base-version',candidateCommit:'candidate-version',files}});
 assert.ok(Buffer.byteLength(prompt)<4000,`review inventory expanded to ${Buffer.byteLength(prompt)} bytes`);
 assert.match(prompt,/base-version/);assert.match(prompt,/candidate-version/);assert.match(prompt,/docs\/conclusion.md/);
 assert.match(prompt,/research\//);assert.match(prompt,/5001/);assert.doesNotMatch(prompt,/subject-4999/);
 assert.match(prompt,/git diff/);assert.match(prompt,/verified code diff/);
});
