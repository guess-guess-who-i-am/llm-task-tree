import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const start=source.indexOf('function measureRenderedCompactNodes()');
const end=source.indexOf('\nfunction ',start+1);
function harness(count=466,{fixed=false}={}) {
  const events=[];
  const nodes=Array.from({length:count},(_,i)=>({id:String(i),title:'title',height:240}));
  const makeCard=node=>({dataset:{nodeId:node.id},style:{set height(value){events.push({type:'write',id:node.id,value});}},
    get scrollHeight(){events.push({type:'read',id:node.id});return node.height;}});
  const cards=nodes.map(makeCard);
  const context=vm.createContext({nodes,nodeCardCompact:true,graphExportSession:false,
    els:{nodesLayer:{querySelectorAll:()=>cards}},renderedCompactNodeSizes:new Map(),renderedCompactNodeKeys:new WeakMap(),
    usesContentSizedCard:()=>true,nodeWidth:()=>380,compactNodeMeasureKey:n=>n.title,
    compactNodeHeightBounds:()=>fixed?{min:188,max:188}:{min:100,max:600},
    clamp:(v,min,max)=>Math.min(max,Math.max(min,v))});
  vm.runInContext(source.slice(start,end),context);
  return {context,nodes,cards,events,makeCard,measure:()=>context.measureRenderedCompactNodes()};
}

test('fixed-height overview never reads layout, even with a large tree',()=>{
  const h=harness(2000,{fixed:true});
  assert.equal(h.measure(),true);
  assert.equal(h.events.filter(e=>e.type==='read').length,0);
  assert.equal(h.context.renderedCompactNodeSizes.get('1999').height,188);
});
test('large detail tree batches writes, reads, then final writes into one layout pass',()=>{
  const h=harness();h.measure();
  const reads=h.events.map((e,i)=>e.type==='read'?i:-1).filter(i=>i>=0);
  assert.equal(reads.length,466);
  assert.equal(reads.at(-1)-reads[0]+1,466,'style writes must never interleave layout reads');
  assert.ok(h.events.slice(0,reads[0]).every(e=>e.type==='write'&&e.value==='auto'));
});
test('panning or an unchanged repeat does no layout reads or height writes',()=>{
  const h=harness();h.measure();h.events.length=0;
  assert.equal(h.measure(),false);
  assert.equal(h.events.length,0);
});
test('only a changed card is remeasured, and unchanged geometry needs no relayout',()=>{
  const h=harness();h.measure();h.events.length=0;
  h.nodes[3].title='new title';
  assert.equal(h.measure(),false);
  assert.deepEqual(h.events.filter(e=>e.type==='read').map(e=>e.id),['3']);
  h.nodes[3].title='larger title';h.nodes[3].height=310;h.events.length=0;
  assert.equal(h.measure(),true);
  assert.equal(h.context.renderedCompactNodeSizes.get('3').height,312);
});
test('rebuilt DOM is remeasured even when node content is unchanged',()=>{
  const h=harness(1);h.measure();h.events.length=0;
  h.nodes[0].height=320;h.cards[0]=h.makeCard(h.nodes[0]);
  assert.equal(h.measure(),true);
  assert.equal(h.context.renderedCompactNodeSizes.get('0').height,322);
});
test('export and noncompact modes do not alter measurements',()=>{
  const h=harness();h.context.graphExportSession={};assert.equal(h.measure(),false);
  h.context.graphExportSession=false;h.context.nodeCardCompact=false;assert.equal(h.measure(),false);
  assert.equal(h.events.length,0);
});
