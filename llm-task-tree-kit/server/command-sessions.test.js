import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import { createCommandSessions } from './command-sessions.js';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const nodeCommand = source => `${quote(process.execPath)} -e ${quote(source)}`;

function sessions(t, options) {
  const commands = createCommandSessions(options);
  t.after(() => commands.close());
  return commands;
}

function simulatedSession(t) {
  const child=new EventEmitter();
  child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
  const commands=sessions(t,{spawnCommand:()=>child});
  return {commands,child};
}

test('a standalone ripgrep no-match is a query result, while composite commands and real errors still fail',async t=>{
 for(const [command,stderr,expected] of [
  ["rg 'missing fact' source.txt",'',true],
  ["rg 'one|two' source.txt",'',true],
  ['rg missing source.txt; false','',false],
  ['rg missing source.txt | false','',false],
  ['rg missing source.txt','permission denied',false],
  ['node --test test.js','',false]
 ]){
  const {commands,child}=simulatedSession(t);
  const first=await commands.start(command,{yieldMs:0});
  if(stderr)child.stderr.write(stderr);
  // An earlier poll must not erase error classification at final readback.
  await commands.control({sessionId:first.sessionId,action:'poll',waitMs:0});
  child.emit('close',1,null);
  const final=await commands.control({sessionId:first.sessionId,action:'wait'});
  assert.equal(final.ok,expected,command);
  assert.equal(final.exitCode,1,'preserve the actual process exit code');
  assert.equal(final.outcome,expected?'no-matches':undefined);
 }
});

test('event wait stays pending beyond the poll ceiling and returns only on command exit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('simulated quiet long test',{yieldMs:0});
  let settled=false;
  const pending=commands.control({sessionId:first.sessionId,action:'wait'}).then(value=>(settled=true,value),error=>(settled=true,Promise.reject(error)));
  void pending.catch(()=>{});
  await Promise.resolve();t.mock.timers.tick(30_001);await Promise.resolve();
  assert.equal(settled,false,'quiet execution is not new business evidence after thirty seconds');
  child.emit('close',0,null);
  const final=await pending;
  assert.equal(final.running,false);assert.equal(final.exitCode,0);assert.equal(final.wakeReason,'exit');
});

test('brief noninteractive progress is coalesced into the final exit receipt',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('short test progress',{yieldMs:0});
  let settled=false;
  const pending=commands.control({sessionId:first.sessionId,action:'wait'}).then(receipt=>(settled=true,receipt));
  child.stdout.write('starting\n');await Promise.resolve();t.mock.timers.tick(100);await Promise.resolve();
  assert.equal(settled,false,'a progress line alone does not require another model inference');
  child.stdout.write('passed\n');child.emit('close',0,null);
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'exit');assert.equal(receipt.stdout,'starting\npassed\n');assert.equal(receipt.running,false);
});

test('continuous progress has a bounded first-output window and guidance bypasses it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('continuous progress',{yieldMs:0});
  let settled=false;
  const pending=commands.control({sessionId:first.sessionId,action:'wait'}).then(receipt=>(settled=true,receipt));
  child.stdout.write('a');t.mock.timers.tick(250);child.stdout.write('b');t.mock.timers.tick(250);
  const receipt=await pending;
  assert.equal(settled,true);assert.equal(receipt.wakeReason,'output');assert.equal(receipt.stdout,'ab');assert.equal(receipt.running,true);
  const next=commands.control({sessionId:first.sessionId,action:'wait'});
  child.stderr.write('more');assert.equal(commands.interruptWaits(),1);
  assert.equal((await next).wakeReason,'guidance');child.emit('close',0,null);
});

test('interactive prompts bypass progress aggregation',async t=>{
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('interactive prompt',{yieldMs:0,keepStdinOpen:true});
  const pending=commands.control({sessionId:first.sessionId,action:'wait'});
  child.stdout.write('input?');
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'output');assert.equal(receipt.stdout,'input?');
  child.emit('close',0,null);
});

test('exit-only wait keeps progress and errors in one final receipt and never hides interactive prompts',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('simulated test with intermediate progress',{yieldMs:0});
  const pending=commands.control({sessionId:first.sessionId,action:'wait',untilExit:true});
  let settled=false;void pending.then(()=>{settled=true;},()=>{settled=true;});
  child.stdout.write('starting\n');t.mock.timers.tick(1600);await Promise.resolve();
  assert.equal(settled,false,'status output does not wake a final-result wait');
  child.stdout.write('almost done\n');t.mock.timers.tick(2300);await Promise.resolve();
  assert.equal(settled,false);
  child.stderr.write('assertion failure\n');child.emit('close',1,null);
  const final=await pending;
  assert.equal(final.wakeReason,'exit');assert.equal(final.running,false);assert.equal(final.exitCode,1);
  assert.equal(final.stdout,'starting\nalmost done\n');assert.equal(final.stderr,'assertion failure\n');
  assert.deepEqual(commands.pending(),[]);
  const interactive=simulatedSession(t);
  const prompt=await interactive.commands.start('interactive prompt',{yieldMs:0,keepStdinOpen:true});
  await assert.rejects(interactive.commands.control({sessionId:prompt.sessionId,action:'wait',untilExit:true}),{code:'COMMAND_EXIT_WAIT_INTERACTIVE'});
  await assert.rejects(interactive.commands.control({sessionId:prompt.sessionId,action:'poll',untilExit:'true'}),{code:'INVALID_COMMAND_EXIT_WAIT'});
  const next=interactive.commands.control({sessionId:prompt.sessionId,action:'wait'});
  interactive.child.stdout.write('input?');
  assert.equal((await next).stdout,'input?');
  interactive.child.emit('close',0,null);
});

test('poll and stop still work when the model keeps the previous wait option', {skip:process.platform==='win32',timeout:5000},async t=>{
  const commands=sessions(t),other=sessions(t);
  const script=nodeCommand('setInterval(()=>{},1000)');
  const target=await commands.start(script,{yieldMs:0});
  const independent=await other.start(script,{yieldMs:0});
  for(const untilExit of [true,false]){
    const status=await commands.control({sessionId:target.sessionId,action:'poll',waitMs:0,untilExit});
    assert.equal(status.running,true);
    assert.equal(status.cancelled,false);
    assert.equal(status.wakeReason,undefined);
  }
  const stopped=await commands.control({sessionId:target.sessionId,action:'stop',untilExit:true});
  assert.equal(stopped.running,false);assert.equal(stopped.cancelled,true);
  await assert.rejects(commands.control({sessionId:independent.sessionId,action:'stop',untilExit:true}),/不可操作其他 Agent/);
  assert.equal((await other.control({sessionId:independent.sessionId,action:'poll',waitMs:0})).running,true);
});

test('exit-only waits still wake for guidance and bounded diagnostics even with continual stdout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('ongoing test',{yieldMs:0});
  const input={sessionId:first.sessionId,action:'wait',untilExit:true};
  const guidance=commands.control(input);
  child.stdout.write('first burst\n');t.mock.timers.tick(850);
  assert.equal(commands.interruptWaits(),1);
  assert.equal((await guidance).wakeReason,'guidance');
  const pending=commands.control(input);
  for(let i=0;i<4;i++){child.stdout.write('progress\n');t.mock.timers.tick(15000);}
  const check=await pending;
  assert.equal(check.wakeReason,'diagnostic');assert.equal(check.running,true);assert.equal(check.timedOut,false);
  assert.equal(check.stdout,'progress\n'.repeat(4));
  child.emit('close',0,null);
  assert.equal((await commands.control(input)).exitCode,0);
});

test('event wait returns buffered or newly arriving output exactly once without waiting for exit',async t=>{
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('simulated streaming test',{yieldMs:0});
  child.stdout.write('buffered before wait');
  const buffered=await commands.control({sessionId:first.sessionId,action:'wait'});
  assert.equal(buffered.stdout,'buffered before wait');assert.equal(buffered.running,true);
  const pending=commands.control({sessionId:first.sessionId,action:'wait'});
  child.stderr.write('new diagnostic');
  const next=await pending;
  assert.equal(next.stdout,'');assert.equal(next.stderr,'new diagnostic');assert.equal(next.wakeReason,'output');
  child.emit('close',0,null);
  assert.equal((await commands.control({sessionId:first.sessionId,action:'wait'})).stdout,'');
});

test('host guidance interrupts event waits promptly without cancelling commands or stealing output',async t=>{
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('simulated user-directed test',{yieldMs:0});
  const pending=commands.control({sessionId:first.sessionId,action:'wait'});
  assert.equal(commands.interruptWaits('guidance'),1);
  const receipt=await pending;
  assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);assert.equal(receipt.wakeReason,'guidance');
  child.stdout.write('still producing');
  const next=await commands.control({sessionId:first.sessionId,action:'wait'});
  assert.equal(next.stdout,'still producing');assert.equal(next.running,true);
  child.emit('close',0,null);
});

test('cancellation releases a real quiet process waiting for an event', {timeout:5000},async t=>{
  const controller=new AbortController(),commands=sessions(t,{signal:controller.signal});
  const first=await commands.start(nodeCommand('setInterval(()=>{},1000)'),{yieldMs:0});
  const pending=commands.control({sessionId:first.sessionId,action:'wait'});
  const started=performance.now();controller.abort();
  const receipt=await pending;
  assert.equal(receipt.cancelled,true);assert.equal(receipt.running,false);
  assert.ok(performance.now()-started<1000,'cancellation must not wait for a polling deadline');
});

test('ordinary event wait never buys a model round merely because waitMs elapsed',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('quiet task',{yieldMs:0});
  const pending=commands.control({sessionId:first.sessionId,action:'wait',waitMs:1000});
  let settled=false;void pending.then(()=>{settled=true;});
  t.mock.timers.tick(30_001);await Promise.resolve();
  assert.equal(settled,false,'wait stays event driven; timed inspection uses poll');
  child.stdout.write('later evidence');
  t.mock.timers.tick(500);
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'output');assert.equal(receipt.running,true);
  assert.equal(receipt.timedOut,false);assert.equal(receipt.cancelled,false);
  assert.equal(receipt.stdout,'later evidence');
  child.emit('close',0,null);
  assert.equal((await commands.control({sessionId:first.sessionId,action:'wait',waitMs:0})).wakeReason,'exit');
});

test('new output leaves no stale event waiter',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {commands,child}=simulatedSession(t);
  const first=await commands.start('streaming task',{yieldMs:0});
  const pending=commands.control({sessionId:first.sessionId,action:'wait',waitMs:1000});
  child.stdout.write('first');
  t.mock.timers.tick(500);
  assert.equal((await pending).wakeReason,'output');
  t.mock.timers.tick(1001);
  assert.equal(commands.interruptWaits('guidance'),0,'completed output wait has no stale listener');
  const guidance=await commands.control({sessionId:first.sessionId,action:'wait',waitMs:0});
  assert.equal(guidance.wakeReason,'guidance');
  child.emit('close',0,null);
});

test('the default tool wait returns control for an infinite command without requiring model opt-in', { timeout: 20000 }, async t => {
  const commands = sessions(t);
  const started = performance.now();
  const receipt = await commands.start(nodeCommand('console.log("default-yield");for(;;){}'));
  assert.equal(receipt.running, true);
  assert.equal(receipt.cancelled, false);
  assert.equal(receipt.timedOut, false);
  assert.match(receipt.stdout, /default-yield/);
  assert.ok(performance.now() - started < 15000, 'default yield must not depend on the command exiting');
  const stopped = await commands.control({ sessionId: receipt.sessionId, action: 'stop', waitMs: 2000 });
  assert.equal(stopped.running, false);
});

test('yielding is not a lifetime limit: a quiet valid command survives repeated polls', { timeout: 5000 }, async t => {
  const commands = sessions(t);
  const first = await commands.start(nodeCommand('setTimeout(()=>console.log("valid-result"),350)'), { yieldMs: 0 });
  assert.equal(first.running, true);
  for (let i = 0; i < 3; i++) {
    const polled = await commands.control({ sessionId: first.sessionId, waitMs: 20 });
    assert.equal(polled.running, true);
    assert.equal(polled.cancelled, false);
    assert.equal(polled.timedOut, false);
  }
  const final = await commands.control({ sessionId: first.sessionId, waitMs: 2000 });
  assert.equal(final.ok, true);
  assert.equal(final.exitCode, 0);
  assert.equal(final.stdout, 'valid-result\n');
  assert.deepEqual(commands.pending(), []);
});

test('a stuck command does not serialize a sibling command, and stopping it preserves the sibling', { timeout: 5000 }, async t => {
  const commands = sessions(t);
  const stuck = await commands.start(nodeCommand('for(;;){}'), { yieldMs: 0 });
  const healthy = await commands.start(nodeCommand('setTimeout(()=>console.log("sibling-ok"),300)'), { yieldMs: 0 });
  const [waiting, stopped] = await Promise.all([
    commands.control({ sessionId: healthy.sessionId, waitMs: 2000 }),
    commands.control({ sessionId: stuck.sessionId, action: 'stop', waitMs: 2000 })
  ]);
  assert.equal(stopped.running, false);
  assert.equal(stopped.cancelled, true);
  assert.equal(waiting.ok, true);
  assert.equal(waiting.cancelled, false);
  assert.equal(waiting.stdout, 'sibling-ok\n');
  assert.equal((await commands.start(nodeCommand('console.log("continue")'))).ok, true);
});

test('inherited stdout cannot trap the caller after the original command process exits', {
  timeout: 5000, skip: process.platform === 'win32'
}, async t => {
  const commands = sessions(t);
  const source = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','console.log("descendant-started");setInterval(()=>{},1000)'],{stdio:['ignore',1,2]});
    child.unref(); console.log('parent-exiting');`;
  const first = await commands.start(nodeCommand(source), { yieldMs: 200 });
  const next = await commands.control({ sessionId: first.sessionId, waitMs: 200 });
  assert.match(first.stdout + next.stdout, /parent-exiting/);
  assert.match(first.stdout + next.stdout, /descendant-started/);
  assert.equal(next.running, true, 'an inherited pipe is still open, not a completed command');
  const stopped = await commands.control({ sessionId: first.sessionId, action: 'stop', waitMs: 2000 });
  assert.equal(stopped.running, false, 'stop closes the descendant pipe too');
  assert.equal(stopped.cancelled, true);
});

test('runtime cancellation releases a pending poll and disallows new subprocesses', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const commands = sessions(t, { signal: controller.signal });
  const first = await commands.start(nodeCommand('setInterval(()=>{},1000)'), { yieldMs: 0 });
  const pending = commands.control({ sessionId: first.sessionId, waitMs: 3000 });
  controller.abort();
  const result = await pending;
  assert.equal(result.running, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  await assert.rejects(commands.start(nodeCommand('console.log("must-not-start")')), /closed/);
});

test('an already cancelled runtime never launches a command', async t => {
  const controller = new AbortController();
  controller.abort();
  const commands = sessions(t, { signal: controller.signal });
  await assert.rejects(commands.start(nodeCommand('for(;;){}')), /closed/);
  assert.deepEqual(commands.pending(), []);
});

for (const ending of ['close', 'abort', 'stop']) test(`a completed shell's background child is reclaimed on ${ending}`, {
  timeout: 5000, skip: process.platform === 'win32'
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-background-'));
  const pidFile = path.join(root, 'child.pid');
  const controller = new AbortController();
  const commands = sessions(t, { signal: controller.signal });
  let backgroundPid;
  t.after(async () => {
    if (backgroundPid) try { process.kill(backgroundPid, 'SIGKILL'); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  const source = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(child.pid));
    child.unref();`;
  const result = await commands.start(nodeCommand(source));
  backgroundPid = Number(await readFile(pidFile, 'utf8'));
  assert.equal(result.running, false);
  assert.equal(result.ok, true);
  process.kill(backgroundPid, 0); // Background commands remain available during the Agent's task.
  if (ending === 'abort') controller.abort();
  else if (ending === 'stop') await commands.control({ sessionId: result.sessionId, action: 'stop', waitMs: 0 });
  else commands.close();
  let alive = true;
  for (let i = 0; i < 60 && alive; i++) {
    try { process.kill(backgroundPid, 0); }
    catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(alive, false, 'finished shell must not exempt its surviving process group from cleanup');
  const final = await commands.control({ sessionId: result.sessionId, waitMs: 0 });
  assert.equal(final.ok, true, 'cleanup must preserve the successfully completed shell receipt');
  assert.equal(final.cancelled, false);
});

test('an authorized command accepts initial and subsequent stdin without being restarted',async t=>{
 const commands=sessions(t);
 const first=await commands.start(nodeCommand('let text="";process.stdin.on("data",chunk=>{text+=chunk;console.log("received:"+chunk)});process.stdin.on("end",()=>console.log("all:"+text))'),{yieldMs:20,input:'first\n',keepStdinOpen:true});
 assert.equal(first.running,true,'stdin must remain available after the first RPC');
 const final=await commands.control({sessionId:first.sessionId,action:'write',input:'second\n',endStdin:true,waitMs:2000});
 assert.equal(final.exitCode,0);assert.match(first.stdout+final.stdout,/all:first\nsecond\n/);
 await assert.rejects(commands.control({sessionId:first.sessionId,action:'write',input:'late'}),/输入|结束|stdin/);
});

test('stdin backpressure yields a receipt and leaves stop available instead of trapping the Agent',async t=>{
 const commands=sessions(t);
 const first=await commands.start(nodeCommand('setInterval(()=>{},1000)'),{keepStdinOpen:true,yieldMs:0});
 const started=performance.now();
 const written=await commands.control({sessionId:first.sessionId,action:'write',input:'x'.repeat(2*1024*1024),waitMs:0});
 assert.equal(written.running,true);assert.ok(performance.now()-started<1000);
 assert.ok(written.inputPendingBytes>0);
 const stopped=await commands.control({sessionId:first.sessionId,action:'stop',waitMs:2000});
 assert.equal(stopped.running,false);
});
