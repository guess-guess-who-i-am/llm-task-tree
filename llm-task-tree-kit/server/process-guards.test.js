import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {installProcessGuards,guardServerListen} from './process-guards.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('a rejected fire-and-forget promise is reported once but never terminates the owner',async()=>{
 const target=new EventEmitter(),lines=[];
 const guards=installProcessGuards({target,log:line=>lines.push(line),onFatal:()=>assert.fail('rejection must not be fatal')});
 const error=Object.assign(new Error('git worktree 失败'),{code:'ENOEXEC'});
 assert.equal(target.listenerCount('unhandledRejection'),1);
 target.emit('unhandledRejection',error);
 // A repeating timer rejects with the same call-site stack; that must not
 // flood the log once per tick.
 target.emit('unhandledRejection',error);
 await tick();
 assert.equal(lines.length,1);
 assert.match(lines[0],/unhandledRejection/);
 assert.match(lines[0],/git worktree 失败/);
 guards.uninstall();
 assert.equal(target.listenerCount('unhandledRejection'),0);
});

test('distinct rejections inside the window are each reported',async()=>{
 const target=new EventEmitter(),lines=[];
 const guards=installProcessGuards({target,log:line=>lines.push(line),onFatal:()=>{}});
 target.emit('unhandledRejection',new Error('first'));
 target.emit('unhandledRejection',new Error('second'));
 assert.equal(lines.length,2);
 guards.uninstall();
});

test('an uncaught exception asks for one graceful shutdown and never loops',async()=>{
 const target=new EventEmitter(),lines=[];
 let fatal=0;
 const guards=installProcessGuards({target,log:line=>lines.push(line),onFatal:()=>{fatal+=1;}});
 target.emit('uncaughtException',new Error('boom'));
 target.emit('uncaughtException',new Error('boom again'));
 assert.equal(fatal,1);
 guards.uninstall();
});

test('a failing graceful shutdown cannot escape the guard',async()=>{
 const target=new EventEmitter(),lines=[];
 const guards=installProcessGuards({target,log:line=>lines.push(line),onFatal:()=>{throw new Error('drain failed');}});
 target.emit('uncaughtException',new Error('boom'));
 await tick();
 assert.ok(lines.some(line=>/优雅退出失败/.test(line)));
 guards.uninstall();
});

test('EADDRINUSE for a port already serving this app exits successfully instead of crashing',async()=>{
 const server=new EventEmitter(),codes=[],lines=[];
 guardServerListen({server,log:line=>lines.push(line),probe:async()=>true,exit:code=>codes.push(code)});
 server.emit('error',Object.assign(new Error('listen EADDRINUSE'),{code:'EADDRINUSE'}));
 await tick();
 assert.deepEqual(codes,[0]);
 assert.ok(lines.some(line=>/正常退出/.test(line)));
});

test('EADDRINUSE held by an unrelated process reports and exits with failure',async()=>{
 const server=new EventEmitter(),codes=[];
 guardServerListen({server,probe:async()=>false,log:()=>{},exit:code=>codes.push(code)});
 server.emit('error',Object.assign(new Error('listen EADDRINUSE'),{code:'EADDRINUSE'}));
 await tick();
 assert.deepEqual(codes,[1]);
});

test('a probe that throws is treated as not served',async()=>{
 const server=new EventEmitter(),codes=[];
 guardServerListen({server,probe:async()=>{throw new Error('probe timed out');},log:()=>{},exit:code=>codes.push(code)});
 server.emit('error',Object.assign(new Error('listen EADDRINUSE'),{code:'EADDRINUSE'}));
 await tick();
 assert.deepEqual(codes,[1]);
});

test('a non-address listen failure exits with failure and a code in the message',async()=>{
 const server=new EventEmitter(),codes=[],lines=[];
 guardServerListen({server,log:line=>lines.push(line),probe:async()=>true,exit:code=>codes.push(code)});
 server.emit('error',Object.assign(new Error('permission denied'),{code:'EACCES'}));
 await tick();
 assert.deepEqual(codes,[1]);
 assert.ok(lines.some(line=>/EACCES/.test(line)));
});
