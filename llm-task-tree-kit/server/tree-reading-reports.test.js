import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTreeReadingStore,TREE_READING_OUTLINE} from './tree-reading.js';
const tree={id:'method',path:'task-tree.md',title:'预约设计'};
const refs=['task-tree.md#ROOT','task-tree.md#SLOT','task-tree.md#RETRY'];
const result=keys=>({sections:TREE_READING_OUTLINE.map(({id,title})=>({id,title,markdown:'说明：'+keys.join('；'),sourceRefs:keys,dependsOn:[]}))});
async function setup(t,complete){const root=await mkdtemp(path.join(os.tmpdir(),'reading-reports-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,tree.path),'# LLM Task Graph\n## ROOT - 预约问题\n- Problem: 避免重复预约\n## SLOT - 原子占用\n- Approach: 唯一约束\n## RETRY - 重试\n- Approach: 幂等键\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');return {root,store:createTreeReadingStore({projectRoot:root,complete})};}
test('report creation, switching and configuration are model-free and survive restart',async t=>{
 let calls=0;const {root,store}=await setup(t,async()=>{calls++;return {text:JSON.stringify(result([refs[0]]))};});
 await store.generate(tree,{revision:0});const old=await store.get(tree);
 const created=await store.createReport(tree,{title:'失败与重试',focus:'解释幂等设计',sourceKeys:[refs[2]]});const named={...tree,reportId:created.reportId};
 assert.notEqual(created.reportId,'main');assert.equal(created.sections.length,0);assert.equal(calls,1);assert.equal(created.reports.length,2);
 const restarted=createTreeReadingStore({projectRoot:root,complete:()=>assert.fail('no model on read')});assert.equal((await restarted.get(named)).title,'失败与重试');assert.deepEqual((await restarted.get(tree)).sections,old.sections);
 await assert.rejects(store.get({...tree,reportId:'../escape'}),/编号/);await assert.rejects(store.get({...tree,reportId:'report-00000000-0000-0000-0000-000000000000'}),{status:404});
});
test('changing an existing report sources requests missing nodes, preserves prose until click and uses report focus',async t=>{
 let calls=0;const {store}=await setup(t,async messages=>{calls++;const p=JSON.parse(messages[1].content);if(calls===1)return {text:JSON.stringify(result([refs[0]]))};assert.equal(p.report.focus,'说明网络重试');assert.ok(p.preferredSourceKeys.includes(refs[2]));assert.deepEqual(p.sourceIndex.map(s=>s.key).sort(),[refs[0],refs[2]].sort());return {text:JSON.stringify(result([refs[0],refs[2]]))};});
 const old=await store.generate(tree,{revision:0});const configured=await store.configure(tree,{revision:1,title:'预约与重试',focus:'说明网络重试',sourceKeys:[refs[0],refs[2]]});assert.equal(calls,1);assert.equal(configured.needsScopeUpdate,true);assert.deepEqual(configured.sections.map(s=>s.markdown),old.sections.map(s=>s.markdown));
 const next=await store.generate(tree,{revision:2});assert.equal(next.needsScopeUpdate,false);assert.ok(next.sections.some(s=>s.sourceRefs.includes(refs[2])));assert.equal(next.title,'预约与重试');assert.equal(calls,2);
 await assert.rejects(store.configure(tree,{revision:1,title:'stale',sourceKeys:[refs[0]]}),{status:409});
});
test('named report generation and discussion cannot consume another report or unselected nodes',async t=>{
 let payload;const {store}=await setup(t,async messages=>{payload=JSON.parse(messages[1].content);return {text:JSON.stringify(result(payload.report?.focus==='重试'? [refs[2]]:[refs[0]]))};});await store.generate(tree,{revision:0});
 const c=await store.createReport(tree,{title:'重试专项',focus:'重试',sourceKeys:[refs[2]]}),named={...tree,reportId:c.reportId};await store.generate(named,{revision:0});assert.deepEqual(payload.sourceIndex.map(s=>s.key),[refs[2]]);assert.equal((await store.get(tree)).sections[0].sourceRefs[0],refs[0]);
 const context=await store.discussionContext(named,'method');assert.deepEqual(context.sourceIndex.map(s=>s.key),[refs[2]]);assert.equal(context.report.id,c.reportId);
 await store.edit(named,{revision:1,sectionId:'method',title:'重试',markdown:'只改此报告',sourceRefs:[refs[2]]});assert.notEqual((await store.get(tree)).sections[3].markdown,'只改此报告');
 await store.removeReport(named,{revision:2});await assert.rejects(store.get(named),{status:404});assert.equal((await store.get(tree)).sections.length,6);
});
test('selected node omission or invented source is not certified as included',async t=>{
 let bad=false;const {store}=await setup(t,async()=>({text:JSON.stringify(result([bad?refs[0]:refs[2]]))}));const c=await store.createReport(tree,{title:'重试',sourceKeys:[refs[2]]}),named={...tree,reportId:c.reportId};await store.generate(named,{revision:0});bad=true;const old=await store.get(named);await assert.rejects(store.generate(named,{revision:1,sectionId:'method'}));assert.equal((await store.get(named)).revision,old.revision);
});
test('saving an unchanged full range with uncited nodes still enables explicit supplementation',async t=>{
 let n=0;const {store}=await setup(t,async()=>({text:JSON.stringify(result(++n===1?[refs[0]]:refs))}));await store.generate(tree,{revision:0});
 const configured=await store.configure(tree,{revision:1,title:tree.title,focus:'',sourceKeys:refs});assert.equal(configured.needsScopeUpdate,true);
 const next=await store.generate(tree,{revision:2});assert.equal(n,2);assert.equal(next.uncoveredSources.length,0);
});
test('report revisions and generation ownership are independent; deletion cannot race generation',async t=>{
 let hold=false,release,entered;const {store}=await setup(t,async()=>{if(hold){entered();await new Promise(r=>release=r);}return {text:JSON.stringify(result([refs[2]]))};});
 const a=await store.createReport(tree,{title:'A',sourceKeys:[refs[2]]}),b=await store.createReport(tree,{title:'B',sourceKeys:[refs[2]]});
 const at={...tree,reportId:a.reportId},bt={...tree,reportId:b.reportId};hold=true;const gate=new Promise(r=>entered=r),work=store.generate(at,{revision:0});await gate;
 await assert.rejects(store.removeReport(at,{revision:0}),{status:409});
 const configured=await store.configure(bt,{revision:0,title:'B2',sourceKeys:[refs[2]]});assert.equal(configured.revision,1);release();await work;
 await assert.rejects(store.edit(at,{revision:1,sectionId:'method',title:'out of range',markdown:'x',sourceRefs:[refs[0]]}),/来源/);
 assert.equal((await store.get(at)).revision,1);assert.equal((await store.get(bt)).title,'B2');
});
