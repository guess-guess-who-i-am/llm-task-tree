import test from 'node:test';
import assert from 'node:assert/strict';
import {createLineReceiver} from './line-receiver.js';

test('line receiver handles fragmented lines, empty lines and coalesced frames',()=>{
  const lines=[],receiver=createLineReceiver(line=>lines.push(line));
  for(const chunk of ['', '中', '文', '\n\nfirst\nsecond', '\nthird', '\nunfinished'])receiver.write(chunk);
  assert.deepEqual(lines,['中文','','first','second','third']);
  receiver.clear();receiver.write('fresh\n');
  assert.equal(lines.at(-1),'fresh');
});

test('completed fragments are released before delivering a line that throws',()=>{
  const lines=[],receiver=createLineReceiver(line=>{lines.push(line);if(line==='bad')throw Error('callback');});
  receiver.write('ba');assert.throws(()=>receiver.write('d\n'),/callback/);
  receiver.write('good\n');assert.deepEqual(lines,['bad','good']);
});

test('fragmented multi-megabyte lines remain complete without rescanning prefixes',()=>{
  const value='中文🩺'.repeat(400000),lines=[],receiver=createLineReceiver(line=>lines.push(line));
  const original=String.prototype.indexOf;let searched=0;
  String.prototype.indexOf=function(needle,start=0){if(needle==='\n')searched+=this.length-start;return original.call(this,needle,start);};
  try{for(let i=0;i<value.length;i+=4093)receiver.write(value.slice(i,i+4093));receiver.write('\n');}
  finally{String.prototype.indexOf=original;}
  assert.deepEqual(lines,[value]);assert.equal(searched,value.length+1);
});
