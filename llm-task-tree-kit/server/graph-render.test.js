import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {renderGraphPng} from './graph-render.js';

const waitFor=async file=>{for(let i=0;i<150;i++){try{return await readFile(file,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}await new Promise(r=>setTimeout(r,10));}throw Error('fixture did not start');};

test('aborting a hung screenshot stops its owned browser and removes the profile',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'graph-cancel-'));
 const browser=path.join(root,'browser'),started=path.join(root,'started.json');
 await writeFile(browser,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(started)},JSON.stringify({pid:process.pid,profile:process.argv.find(a=>a.startsWith('--user-data-dir=')).split('=')[1]}));setInterval(()=>{},1000);`,{mode:0o755});
 const previous=process.env.TASK_TREE_CHROME;process.env.TASK_TREE_CHROME=browser;
 const controller=new AbortController();let info;
 t.after(async()=>{if(previous===undefined)delete process.env.TASK_TREE_CHROME;else process.env.TASK_TREE_CHROME=previous;try{process.kill(info?.pid,'SIGKILL');}catch{}await rm(root,{recursive:true,force:true});});
 const capture=renderGraphPng({url:'http://127.0.0.1:1/',signal:controller.signal});
 const assertion=assert.rejects(capture,/cancel screenshot/);
 info=JSON.parse(await waitFor(started));
 controller.abort(new Error('cancel screenshot'));
 await assertion;
 assert.throws(()=>process.kill(info.pid,0),{code:'ESRCH'});
 await assert.rejects(access(info.profile),{code:'ENOENT'});
});

test('a complete screenshot is delivered even if Chrome emits no completion log and stays alive',async t=>{
 const {encodePng}=await import('./png.js');
 const root=await mkdtemp(path.join(os.tmpdir(),'graph-file-complete-'));
 const png=encodePng(Buffer.from([1,2,3,255]),1,1).toString('base64'),browser=path.join(root,'browser');
 await writeFile(browser,`#!${process.execPath}\nconst fs=require('node:fs');setTimeout(()=>fs.writeFileSync(process.argv.find(a=>a.startsWith('--screenshot=')).slice(13),Buffer.from('${png}','base64')),30);setInterval(()=>{},1000);`,{mode:0o755});
 const previous=process.env.TASK_TREE_CHROME;process.env.TASK_TREE_CHROME=browser;
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(new Error('complete image still blocked by browser lifecycle')),1500);
 t.after(async()=>{clearTimeout(timer);if(previous===undefined)delete process.env.TASK_TREE_CHROME;else process.env.TASK_TREE_CHROME=previous;await rm(root,{recursive:true,force:true});});
 const result=await renderGraphPng({url:'http://127.0.0.1:1/',signal:controller.signal});
 assert.ok(result.png.length>0);assert.ok(result.width>0);
});
