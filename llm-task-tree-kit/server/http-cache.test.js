import test from 'node:test';
import assert from 'node:assert/strict';
import {contentEtag,isNotModified} from './http-cache.js';

test('the same content yields the same validator and different content does not',()=>{
 const a=contentEtag(['markdown','method',true]);
 assert.equal(a,contentEtag(['markdown','method',true]));
 assert.notEqual(a,contentEtag(['markdown2','method',true]));
 assert.notEqual(a,contentEtag(['markdown','other',true]));
 assert.notEqual(a,contentEtag(['markdown','method',false]));
});

test('part boundaries cannot be shifted to forge an identical validator',()=>{
 assert.notEqual(contentEtag(['ab','c']),contentEtag(['a','bc']));
});

test('a matching If-None-Match is recognised, including weak and list forms',()=>{
 const etag=contentEtag(['x']);
 assert.equal(isNotModified({headers:{'if-none-match':etag}},etag),true);
 assert.equal(isNotModified({headers:{'if-none-match':etag.replace('W/','')}},etag),true);
 assert.equal(isNotModified({headers:{'if-none-match':`"other", ${etag}`}},etag),true);
});

test('a stale or absent validator is a miss',()=>{
 const etag=contentEtag(['x']);
 assert.equal(isNotModified({headers:{}},etag),false);
 assert.equal(isNotModified({},etag),false);
 assert.equal(isNotModified({headers:{'if-none-match':'"stale"'}},etag),false);
 assert.equal(isNotModified({headers:{'if-none-match':''}},etag),false);
});
