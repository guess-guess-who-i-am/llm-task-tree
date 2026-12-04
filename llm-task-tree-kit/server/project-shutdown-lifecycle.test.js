import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Run the actual server lifecycle with execution owners injected, without
// starting real project/model services or sending signals to the user's IDE.
async function lifecycle(overrides={}){
 const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
 const start=source.indexOf('let projectShutdownPromise;');
 const end=source.indexOf("for (const signal of ['SIGTERM','SIGINT'])",start);
 assert.ok(start>=0&&end>start,'server must have one shared shutdown lifecycle');
 const events=[];
 const dependencies={
  candidateOwner:{close:()=>events.push('owner-watch-close')},
  messageQueue:{close:()=>Promise.resolve()},
  runtimeReload:{active:false},
  workspaceMaintenanceTimer:undefined,mainContextWatcherTimer:undefined,
  workspaceMaintenance:{wait:async options=>assert.equal(options.abort,true)},directStateFlushTimer:undefined,
  browserSessions:{stop:()=>events.push('browser-stop')},
  stopProjectExecution:async()=>events.push('abort'),
  drainProjectExecution:async()=>events.push('drain'),
  persistDirectState:async()=>events.push('persist'),
  shutdownBackgroundServices:async()=>events.push('background'),
  finishProjectShutdown:async options=>events.push(['finish',options.saved]),
  server:{},tlsListener:null,console:{warn:()=>events.push('save-failed')},
  ...overrides
 };
 const shutdown=new Function(...Object.keys(dependencies),source.slice(start,end)+';return shutdownProject;')(...Object.values(dependencies));
 return {shutdown,events};
}

test('shutdown cannot acknowledge persistence until all execution owners release',async()=>{
 let release;const owner=new Promise(resolve=>{release=resolve;});
 const {shutdown,events}=await lifecycle({drainProjectExecution:()=>owner});
 const pending=shutdown();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(events,['owner-watch-close','browser-stop','abort']);
 assert.equal(shutdown(),pending,'repeated shutdown shares the same save');
 release();await pending;
 assert.deepEqual(events,['owner-watch-close','browser-stop','abort','persist',['finish',true]]);
});

test('failed save cannot authorize safe exit; explicit shutdown also stops background services',async()=>{
 const {shutdown,events}=await lifecycle({persistDirectState:async()=>{throw Error('disk unavailable');}});
 await shutdown({background:true});
 assert.deepEqual(events,['owner-watch-close','browser-stop','abort','drain','save-failed','background',['finish',false]]);
});
