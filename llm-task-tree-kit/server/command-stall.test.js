import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createCommandSessions} from './command-sessions.js';

function quietCommand(t){
  const child=new EventEmitter();
  child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
  const commands=createCommandSessions({spawnCommand:()=>child});
  t.after(()=>{child.emit('close',0,null);commands.close();});
  return {child,commands};
}

test('silent command wait returns a diagnostic checkpoint without killing or completing the command',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {commands,child}=quietCommand(t),first=await commands.start('quiet',{yieldMs:0});
  let value;
  const waiting=commands.control({sessionId:first.sessionId,action:'wait',waitMs:1000}).then(r=>value=r);
  t.mock.timers.tick(30_001);await Promise.resolve();
  assert.equal(value,undefined,'one-second polling must not buy empty model rounds');
  t.mock.timers.tick(29_999);await waiting;
  assert.equal(value.wakeReason,'diagnostic');assert.equal(value.running,true);
  assert.equal(value.cancelled,false);assert.equal(value.timedOut,false);
  assert.ok(value.silenceMs>=60_000);assert.match(value.next,/诊断/);
  child.stdout.write('late result');child.emit('close',0,null);
  const final=await commands.control({sessionId:first.sessionId,action:'wait'});
  assert.equal(final.stdout,'late result');assert.equal(final.running,false);assert.equal(final.exitCode,0);
});

test('leader exit with an inherited open pipe is diagnostic evidence, never premature completion',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {commands,child}=quietCommand(t),first=await commands.start('parent exits but child keeps stdout',{yieldMs:0});
  let value;
  const waiting=commands.control({sessionId:first.sessionId,action:'wait'}).then(r=>value=r);
  child.emit('exit',0,null);
  t.mock.timers.tick(60_000);await waiting;
  assert.equal(value.wakeReason,'diagnostic');assert.equal(value.running,true);
  assert.equal(value.processExited,true);assert.equal(value.processExitCode,0);
  assert.match(value.next,/管道|子进程/);
  child.emit('close',0,null);
  assert.equal((await commands.control({sessionId:first.sessionId,action:'wait'})).running,false);
});

test('output and guidance clear diagnostic timers and leave no stale waiter',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {commands,child}=quietCommand(t),first=await commands.start('progress',{yieldMs:0});
  const waiting=commands.control({sessionId:first.sessionId,action:'wait'});
  t.mock.timers.tick(59_800);child.stdout.write('still progressing');t.mock.timers.tick(500);
  assert.equal((await waiting).wakeReason,'output');
  assert.equal(commands.interruptWaits(),0);
  assert.equal((await commands.control({sessionId:first.sessionId,action:'wait'})).wakeReason,'guidance');
  t.mock.timers.tick(120_000);
  assert.equal(commands.interruptWaits(),0,'no completed wait remains subscribed');
});
