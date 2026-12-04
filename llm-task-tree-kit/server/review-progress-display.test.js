import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import vm from 'node:vm';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');const functions=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)];const i=functions.findIndex(x=>x[1]==='directRunProgressText');const ui=vm.createContext({Date,directRunDurationLabel:ms=>`${Math.round(ms/1000)}秒`});vm.runInContext(source.slice(functions[i].index,functions[i+1].index),ui);
test('checking shows its own measured duration without applying task-history estimates to one tool',()=>{
 const text=ui.directRunProgressText({status:'running',progress:{phase:'checking',label:'验收调用 completion_review_verify',elapsedMs:86*60000,activityElapsedMs:3000,activityRunning:false,sampleCount:7,overEstimate:true}});
 assert.match(text,/本步用时 3秒/);assert.match(text,/本轮累计 5160秒/);assert.doesNotMatch(text,/超过历史|已用时 5160秒/);
});
