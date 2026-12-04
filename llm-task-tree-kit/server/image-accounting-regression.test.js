import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeepSeekContext,estimateContextTokens} from './deepseek-context.js';
import {createToolImageContext} from './tool-image-context.js';

test('releasing a successfully consumed image retains measured input instead of buying a false handoff',async()=>{
 const images=createToolImageContext();
 const source=[{role:'system',content:'规则'},...Array.from({length:10},()=>({role:'assistant',content:'old text '.repeat(6500)})),
  {role:'user',content:[{type:'text',text:'已授权图片'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]},
  {role:'user',content:'继续实现'}];
 images.project(source);images.consumed(source);
 const projected=images.project(source);let summaries=0;
 const context=createDeepSeekContext({windowTokens:270000,compactionThresholdTokens:200000,summarize:async()=>{summaries++;return '已读资料，继续实现';}});
 assert.ok(estimateContextTokens(projected)>200000);
 context.observeUsage(source,[],{inputTokens:129533},{conversationMessages:source,projectedMessages:projected});
 const next=[...projected,{role:'assistant',content:'继续'},{role:'tool',tool_call_id:'poll',content:'已完成'}];
 await context.prepare(next);
 assert.equal(summaries,0,'a smaller image projection must not discard the measured input baseline');
 assert.ok(context.measure(next).estimatedInputTokens>=129533,'removed image cost is not guessed or subtracted');
 assert.ok(context.measure(next).estimatedInputTokens<140000);
 assert.equal(context.measure(next).basis,'accepted-usage-plus-estimated-delta');
 assert.ok(images.recall(images.extract({image:{mimeType:'image/png',data:'aGVsbG8='}}).images[0].reference));
});

test('projection accounting cannot credit edited rules, replaced text or changed model identity',()=>{
 const source=[{role:'system',content:'rules '.repeat(3000)},{role:'user',content:[{type:'text',text:'original caption'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]},{role:'user',content:'original'}];
 for(const variant of ['rules','request','model','image-caption']){
  let model='a';const images=createToolImageContext();images.project(source);images.consumed(source);
  const projected=images.project(source).map(m=>({...m}));
  if(variant==='rules')projected[0].content='replaced rules';
  if(variant==='request')projected[2].content='changed task';
  if(variant==='image-caption')projected[1].content=projected[1].content.replace('original caption','changed caption');
  const context=createDeepSeekContext({getAccountingKey:()=>model});
  context.observeUsage(source,[],{inputTokens:1000},{conversationMessages:source,projectedMessages:projected});
  if(variant==='model')model='b';
  assert.equal(context.measure(projected).basis,'local-estimate',variant);
 }
});
