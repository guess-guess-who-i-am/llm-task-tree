import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectStateStorage} from './direct-state-storage.js';

test('progress bursts retain only the latest pending state and explicit saves wait for durable files',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'direct-state-burst-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let serializations=0,value=0,release;const gate=new Promise(r=>release=r);
 const stateFile=path.join(root,'state.json'),timingFile=path.join(root,'timing.json');
 const store=createDirectStateStorage({stateFile,timingFile,
  snapshot:()=>{serializations++;return {value};},timing:()=>({value}),
  write:async(...args)=>{if(serializations===1)await gate;return writeFile(...args);}});
 const first=store.save();await new Promise(r=>setImmediate(r));
 const pending=[];for(value=1;value<=100;value++)pending.push(store.save());value=100;
 assert.equal(serializations,1,'queued callers must not allocate serialized histories');
 let saved=false;pending.at(-1).then(()=>saved=true);assert.equal(saved,false);
 release();await Promise.all([first,...pending]);await store.drain();
 assert.equal(serializations,2);assert.equal(saved,true);
 assert.deepEqual(JSON.parse(await readFile(stateFile)),{value:100});
 assert.deepEqual(JSON.parse(await readFile(timingFile)),{value:100});
});
