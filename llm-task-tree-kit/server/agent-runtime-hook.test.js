import test from 'node:test';
import assert from 'node:assert/strict';
import {command} from './agent-runtime.js';

test('a hook that never ends is killed at its deadline instead of holding the turn forever',async()=>{
 const startedAt=Date.now();
 const result=await command('sleep 30',{cwd:process.cwd(),env:process.env,timeoutMs:150});
 assert.equal(result.timedOut,true);
 assert.equal(result.ok,false);
 assert.ok(Date.now()-startedAt<5000);
});

test('a normal hook keeps its stdout and exit status',async()=>{
 const result=await command('printf hello',{cwd:process.cwd(),env:process.env,timeoutMs:5000});
 assert.equal(result.ok,true);
 assert.equal(result.timedOut,false);
 assert.equal(result.stdout,'hello');
});

test('a failing hook reports its exit code without a timeout',async()=>{
 const result=await command('exit 3',{cwd:process.cwd(),env:process.env,timeoutMs:5000});
 assert.equal(result.ok,false);
 assert.equal(result.exitCode,3);
 assert.equal(result.timedOut,false);
});

test('an abort still terminates a running hook before its deadline',async()=>{
 const controller=new AbortController();
 setTimeout(()=>controller.abort(),50);
 const startedAt=Date.now();
 const result=await command('sleep 30',{cwd:process.cwd(),env:process.env,signal:controller.signal,timeoutMs:30_000});
 assert.equal(result.ok,false);
 assert.ok(Date.now()-startedAt<5000);
});
