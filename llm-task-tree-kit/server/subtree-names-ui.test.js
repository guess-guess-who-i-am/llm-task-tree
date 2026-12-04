import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const declarations=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)];
function fn(name){const i=declarations.findIndex(x=>x[1]===name);assert.ok(i>=0,name);return source.slice(declarations[i].index,declarations[i+1]?.index??source.length);}
test('subtree navigation names the actual topic and returning destination instead of generic subtree or a path',()=>{
 const els=Object.fromEntries(['workspaceBanner','workspaceBannerEnterBtn','workspaceBannerExitBtn','subtitle','versionState','workspaceBannerOpenBtn','activeMethodBadge','saveBtn'].map(key=>[key,{setAttribute(){}}]));
 const context=vm.createContext({els,workspaceMode:'subtree',activeSubtreePath:'subtrees/N1.md',activeSubtreeFoldRoot:'N1',nodes:[{id:'N1',title:'预约系统'}],workspaceSnapshots:[{activeSubtreePath:'subtrees/LIFE.md',nodes:[{id:'LIFE',title:'工作与生活'}],activeSubtreeFoldRoot:'LIFE'}],workspaceSwitchInFlight:false,versions:[],window:{location:{href:'http://localhost/'}},currentTreeEntry:()=>({title:'主目标'}),workspaceEntryNode:()=>null});
 vm.runInContext(fn('workspaceTopicTitle'),context);vm.runInContext(fn('renderWorkspaceBanner'),context);vm.runInContext('renderWorkspaceBanner()',context);
 assert.match(els.activeMethodBadge.textContent,/预约系统/);
 assert.match(els.subtitle.textContent,/预约系统/);
 assert.match(els.workspaceBannerExitBtn.title,/工作与生活/);
 assert.doesNotMatch(els.activeMethodBadge.textContent,/独立编辑|subtrees\//);
});
