import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir}from'node:fs/promises';
import path from 'node:path';
import {captureArtifactSeeds}from'./continuation-artifact-snapshot-v19.mjs';
test('all real baseline flat evidence files survive seed handoff, not just test code',async()=>{
  const study=JSON.parse(await readFile(new URL('../docs/agent-context-research/tree-dialogue-v16-paired.json',import.meta.url)));
  const seed=(await captureArtifactSeeds(study,['event-idempotency']))['event-idempotency'];
  for(const e of await readdir(seed.sourceWorkspace,{withFileTypes:true})){
    if(!e.isFile()||e.name==='AGENTS.md'||e.name.startsWith('.'))continue;
    assert.equal(seed.files[e.name],await readFile(path.join(seed.sourceWorkspace,e.name),'utf8'));
    assert.ok(seed.artifactManifest[e.name]);
  }
});
