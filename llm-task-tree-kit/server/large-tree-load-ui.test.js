import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import '../public/tree-layout.js';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
function load(context,name){const match=source.match(new RegExp(`^function ${name}\\([^]*?^}`,'m'));assert.ok(match,name);vm.runInContext(match[0],context);}
function positionHarness(count=465){
 const nodes=[{id:'ROOT',x:98561,y:70},...Array.from({length:count},(_,i)=>({id:'N'+i,x:70+i*431,y:1190}))];
 const edges=nodes.slice(1).map(n=>({endpoints:['ROOT',n.id]}));
 const context=vm.createContext({nodes,edges,TaskTreeLayout:globalThis.TaskTreeLayout,card:{width:420,height:188},els:{graphViewport:{clientWidth:1254,clientHeight:554}},
 hasPosition:n=>Number.isFinite(n.x)&&Number.isFinite(n.y),ensureNodeSize:()=>{},repelOverlappingNodes:()=>{},getTreeRootId:()=> 'ROOT',
 nodeWidthById:()=>420,nodeHeightById:()=>188,layoutNodeHeightById:()=>188,
 buildSpanningTreeAdjacency:rootId=>globalThis.TaskTreeLayout.buildSpanningTreeAdjacency({nodeIds:nodes.map(n=>n.id),nodes,edges,rootId})});
 load(context,'ensureNodePositions');return {context,nodes,run:()=>context.ensureNodePositions({repairWideRow:true})};
}
test('loading fully saved high-fanout coordinates repairs the unreadable single row',()=>{
 const h=positionHarness();const relations=JSON.stringify(h.context.edges);
 assert.equal(h.run(),true);
 const width=Math.max(...h.nodes.map(n=>n.x+420))-Math.min(...h.nodes.map(n=>n.x));
 assert.ok(width<20000,`saved graph remained ${width}px wide`);
 assert.ok(new Set(h.nodes.slice(1).map(n=>n.y)).size>1);
 assert.equal(JSON.stringify(h.context.edges),relations);
 assert.equal(h.run(),false,'wrapped result must not cause perpetual relayout');
});
test('normal manually placed small graphs remain untouched',()=>{
 const h=positionHarness(3),before=JSON.stringify(h.nodes);assert.equal(h.run(),false);assert.equal(JSON.stringify(h.nodes),before);
});
function fitHarness(){
 const graphView={},calls=[];
 const context=vm.createContext({graphView,selectedId:'ROOT',nodes:[{id:'ROOT'}],els:{graphViewport:{clientWidth:1200,clientHeight:600}},
 getNodesBounds:()=>({minX:0,minY:0,width:14000,height:12000}),clamp:(v,min,max)=>Math.min(max,Math.max(min,v)),
 applyGraphTransform:()=>{},measureRenderedCompactNodes:()=>false,nodeWidth:()=>420,displayNodeHeight:()=>188,
 focusNodeInView:id=>calls.push({id,scale:graphView.scale})});
 load(context,'fitGraphToViewport');return {context,graphView,calls};
}
test('automatic load opens a readable node when fitting all nodes makes cards unreadable',()=>{
 const h=fitHarness();h.context.fitGraphToViewport(48,{focusIfUnreadable:true});
 assert.equal(h.calls.length,1);assert.equal(h.calls[0].id,'ROOT');assert.ok(h.calls[0].scale>=0.72);
});
test('explicit fit retains whole-graph overview',()=>{
 const h=fitHarness();h.context.fitGraphToViewport();assert.equal(h.calls.length,0);assert.ok(h.graphView.scale<0.1);
});
test('load path opts into readable framing, explicit fit is unchanged',()=>{
 const match=source.match(/^function loadFromMarkdown\([^]*?^}/m);assert.match(match[0],/scheduleFitGraphToViewport\([^;]*focusIfUnreadable:\s*!offlineMode/);
});

test('ordinary redraw preserves a manually arranged wide row',()=>{const h=positionHarness(),before=JSON.stringify(h.nodes);assert.equal(h.context.ensureNodePositions(),false);assert.equal(JSON.stringify(h.nodes),before);});
