import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {snapshotResults} from './snapshot-handoff-results.mjs';
test('result snapshots are content-addressed, exact, reusable and never replace live records',async()=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-result-snapshot-')),file=path.join(cwd,'live.json');
 const first=JSON.stringify({rows:[{status:'running'}]})+'\n';await writeFile(file,first);
 const a=await snapshotResults(file),b=await snapshotResults(file);assert.deepEqual(a,b);
 const second=JSON.stringify({rows:[{status:'completed'}]})+'\n';await writeFile(file,second);
 const c=await snapshotResults(file);assert.notEqual(c.snapshot,a.snapshot);
 assert.equal(await readFile(a.snapshot,'utf8'),first);assert.equal(await readFile(c.snapshot,'utf8'),second);assert.equal(await readFile(file,'utf8'),second);
});
