import test from 'node:test';
import assert from 'node:assert/strict';
import {annotationFingerprint,locateAnnotation} from '../public/reading-annotations.js';
const anchor=(text,start,end)=>({quote:text.slice(start,end),start,end,sourceHash:annotationFingerprint(text),prefix:text.slice(Math.max(0,start-48),start),suffix:text.slice(end,end+48)});
test('anchors select the exact repeated occurrence before edits and relocate unique unchanged quotes after edits',()=>{
 const text='甲段相同句。\n\n乙段相同句。';const start=text.lastIndexOf('相同句');const s=anchor(text,start,start+3);
 assert.deepEqual(locateAnnotation(text,s),{start,end:start+3});
 const changed='新增内容。'+text;assert.deepEqual(locateAnnotation(changed,s),{start:start+5,end:start+8});
 assert.equal(locateAnnotation('完全替换正文。',s),null);
});
test('ambiguous identical contexts after an edit remain unattached instead of guessing another occurrence',()=>{
 const text='相同句。'.repeat(60);const s=anchor(text,120,123);
 assert.deepEqual(locateAnnotation(text,s),{start:120,end:123});
 assert.equal(locateAnnotation('新增段落。'+text,s),null);
 assert.equal(locateAnnotation('正文',{quote:''}),null);
});
