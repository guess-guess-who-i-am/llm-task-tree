import test from 'node:test';
import assert from 'node:assert/strict';
import {command} from './agent-runtime.js';

test('plain and quoted configured Hook commands report their exact output',async()=>{
  const result=await command(`"${process.execPath}" -e "process.stdout.write('ok')"`,{cwd:process.cwd(),env:process.env,timeoutMs:20000});
  assert.equal(result.ok,true);
  assert.equal(result.stdout,'ok');
  const plain=await command(`${process.execPath} -v`,{cwd:process.cwd(),env:process.env,timeoutMs:20000});
  assert.equal(plain.ok,true);
  assert.match(plain.stdout,/^v\d+\./);
});

test('configured Hook commands honour their deadline and cancellation',async()=>{
  const timed=await command(`${process.execPath} -e "setTimeout(()=>{},30000)"`,{cwd:process.cwd(),env:process.env,timeoutMs:300});
  assert.equal(timed.timedOut,true);
  const controller=new AbortController();
  setTimeout(()=>controller.abort(),120);
  const startedAt=Date.now();
  const aborted=await command(`${process.execPath} -e "setTimeout(()=>{},30000)"`,{cwd:process.cwd(),env:process.env,signal:controller.signal,timeoutMs:30000});
  assert.equal(aborted.ok,false);
  assert.ok(Date.now()-startedAt<20000);
});
