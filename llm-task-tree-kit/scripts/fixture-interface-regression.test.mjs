import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {verifyFixture} from './benchmark-node-granularity.mjs';
test('a synchronous one-input default parameter is a valid calling interface',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fixture-interface-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'lib'));
 await writeFile(path.join(root,'lib/part0.mjs'),'export default function trim(s=""){return s.trim();}');
 const result=await verifyFixture(root,'small');
 assert.equal(result.results[0].ok,true,result.results[0].error);
});
