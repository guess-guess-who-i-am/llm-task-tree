import test from 'node:test';
import assert from 'node:assert/strict';
import {finishProjectShutdown} from './project-shutdown.js';

const stubServer=()=>({closed:false,close(){this.closed=true;},closeAllConnections(){}});

test('closes listeners and reports success to the supervisor before exiting',async()=>{
 const server=stubServer(),notified=[],exits=[];
 await finishProjectShutdown({servers:[server],saved:true,send:(message,callback)=>{notified.push(message);callback();},exit:code=>exits.push(code)});
 assert.equal(server.closed,true);
 assert.deepEqual(notified,[{type:'task-tree/shutdown-ready'}]);
 assert.deepEqual(exits,[0]);
});

test('a half-open IPC channel cannot block process exit forever',async()=>{
 const exits=[],startedAt=Date.now();
 await finishProjectShutdown({servers:[],saved:true,send:()=>{},exit:code=>exits.push(code),notifyTimeoutMs:60});
 assert.deepEqual(exits,[0]);
 assert.ok(Date.now()-startedAt<1000);
});

test('an unsaved shutdown exits with failure and skips the acknowledgement',async()=>{
 const notified=[],exits=[];
 await finishProjectShutdown({servers:[],saved:false,send:message=>notified.push(message),exit:code=>exits.push(code)});
 assert.deepEqual(notified,[]);
 assert.deepEqual(exits,[1]);
});

test('a throwing send still exits',async()=>{
 const exits=[];
 await finishProjectShutdown({servers:[],saved:true,send:()=>{throw new Error('channel closed');},exit:code=>exits.push(code)});
 assert.deepEqual(exits,[0]);
});
