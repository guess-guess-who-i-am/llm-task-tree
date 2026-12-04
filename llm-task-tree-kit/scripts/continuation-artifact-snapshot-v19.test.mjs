import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {readFile,readdir}from'node:fs/promises';
import path from 'node:path';
import {captureArtifactSeeds}from'./continuation-artifact-snapshot-v19.mjs';
import {studyFixture} from './study-fixture.mjs';

// The invariant is that the seed hands over every flat artifact of the real
// baseline, not merely its test code. The baseline workspace itself is
// throwaway: once it is cleaned up, only the live half of the check can run.
// The record half must still hold, so it is asserted unconditionally.
test('all real baseline flat evidence files survive seed handoff, not just test code',async()=>{
  const study=JSON.parse(await readFile(studyFixture(path.resolve(import.meta.dirname,'..'),'tree-dialogue-v18-paired.json'),'utf8'));
  const seed=(await captureArtifactSeeds(study,['event-idempotency']))['event-idempotency'];
  assert.ok(Object.keys(seed.files).length>0,'种子必须带有真实产物');
  assert.ok(seed.files['event-idempotency.mjs'],'模块产物必须在种子里');
  assert.ok(seed.files['event-idempotency.test.mjs'],'测试产物必须在种子里');
  for(const file of Object.keys(seed.files))
    assert.ok(seed.artifactManifest?.[file],`${file} 必须有清单哈希`);
  if(!seed.sourceWorkspace||!existsSync(seed.sourceWorkspace))return;
  for(const e of await readdir(seed.sourceWorkspace,{withFileTypes:true})){
    if(!e.isFile()||e.name==='AGENTS.md'||e.name.startsWith('.'))continue;
    assert.equal(seed.files[e.name],await readFile(path.join(seed.sourceWorkspace,e.name),'utf8'));
    assert.ok(seed.artifactManifest[e.name]);
  }
});
