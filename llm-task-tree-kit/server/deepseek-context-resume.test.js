import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeepSeekContext} from './deepseek-context.js';

const source = () => [{role:'assistant',content:'前段事实。'+'x'.repeat(130000)+'末尾更正：不重放已保存操作。'},
  {role:'user',content:'继续验收'}];

test('rolling handoff resumes successful prefix after a later piece exhausts recovery',async()=>{
  const messages=source(),original=JSON.stringify(messages),calls=[];
  let fail=true;
  const context=createDeepSeekContext({windowTokens:64000,summarize:async(batch,previous)=>{
    calls.push({batch,previous});
    if(previous&&fail)throw Error('invalid summary parameter');
    return previous?'前段事实；末尾更正：不重放已保存操作。':'前段事实：已保存。';
  }});
  await assert.rejects(context.prepare(messages,{force:true,handoff:true}),/invalid summary parameter/);
  assert.equal(context.cache,null,'a successful prefix is not a complete durable checkpoint');
  const first=calls[0],failed=calls.at(-1);fail=false;
  const result=await context.prepare(messages,{force:true,handoff:true});
  assert.equal(calls.filter(call=>call.batch===first.batch&&call.previous===first.previous).length,1,
    'completed prefix must not buy another summary request after prepare resumes');
  assert.equal(calls.at(-1).batch,failed.batch);
  assert.equal(calls.at(-1).previous,failed.previous,'rolling dependency remains exact');
  assert.equal(first.batch+calls.at(-1).batch,JSON.stringify(messages[0]));
  assert.ok(result.includes(messages[1]));assert.match(context.cache.summary,/末尾更正/);
  assert.equal(context.cache.sourceCount,1);assert.equal(JSON.stringify(messages),original);
});

for(const change of ['source','model','budget'])test(`rolling resume invalidates completed pieces when ${change} changes`,async()=>{
  let messages=source(),account='model-a',fail=true;const calls=[];
  const context=createDeepSeekContext({windowTokens:64000,getAccountingKey:()=>account,getArchive:()=>messages,
    summarize:async(batch,previous)=>{
      calls.push({batch,previous,account});
      if(previous&&fail)throw Error('invalid summary parameter');
      return '已保存前段事实；末尾不重放。';
    }});
  await assert.rejects(context.prepare(messages,{force:true,handoff:true}));
  const before=calls.length;
  if(change==='source')messages=[{...messages[0],content:messages[0].content+'新增末尾要求'},messages[1]];
  if(change==='model')account='model-b';
  fail=false;
  await context.prepare(messages,{force:change!=='budget',handoff:true});
  assert.equal(calls[before].previous,'','changed contract must recompute the prefix');
  assert.equal(context.cache.sourceCount,1);
});

test('rolling resume restores a provider-learned transport cap with its completed prefix',async()=>{
  const messages=source(),calls=[];let fail=true;
  const context=createDeepSeekContext({windowTokens:64000,summarize:async(batch,previous)=>{
    calls.push({batch,previous});
    if(Buffer.byteLength(batch)>60000)throw Object.assign(Error('context length exceeded'),{code:'MODEL_CONTEXT_REJECTED'});
    if(previous==='前段二片已保存。'&&fail)throw Error('invalid summary parameter');
    return previous?'前段二片已保存。':'前段一片已保存。';
  }});
  await assert.rejects(context.prepare(messages,{force:true,handoff:true}));
  assert.equal(context.cache,null);const before=calls.length,failed=calls.at(-1);
  fail=false;await context.prepare(messages,{force:true,handoff:true});
  assert.equal(calls.length,before+1,'reuse must include accepted split prefix and its lowered transport budget');
  assert.deepEqual(calls.at(-1),failed);assert.equal(context.cache.sourceCount,1);
});
