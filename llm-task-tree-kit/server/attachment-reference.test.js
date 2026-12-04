import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {saveAttachment,loadAttachment,materializeAttachments} from './chat-attachments.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {readRequestText} from './test-request-body.js';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
async function fixture(t){const projectRoot=await mkdtemp(path.join(os.tmpdir(),'attachment-ref-'));t.after(()=>rm(projectRoot,{recursive:true,force:true}));return{projectRoot,treeId:'method',nodeId:'ROOT'};}
test('attachments are references on initial and resumed requests, originals and dialogue remain exact',async t=>{
 const scope=await fixture(t),text='PRIVATE_BODY_NOT_INLINE';
 const image=await saveAttachment({...scope,name:'原图.png',bytes:png});
 const doc=await saveAttachment({...scope,name:'小文档.md',bytes:Buffer.from(text)});
 const duplicate=await saveAttachment({...scope,name:'图片副本.png',bytes:png});
 const input=[{role:'user',content:'使用这两份资料',attachments:[image,doc]},{role:'assistant',content:'继续调查'},{role:'user',content:'继续',attachments:[duplicate]}],snapshot=structuredClone(input);
 for(let attempt=0;attempt<2;attempt++){
  const model=await materializeAttachments(input,scope),body=JSON.stringify(model);
  assert.doesNotMatch(body,/data:image|image_url|PRIVATE_BODY_NOT_INLINE/);
  assert.equal((body.match(/原件：/g)||[]).length,2,'identical images keep one source entry');
  assert.match(body,/view_image/);assert.match(body,/offset\/limit/);
 }
 assert.deepEqual(input,snapshot);
 for(const [ref,expected] of [[image,png],[duplicate,png],[doc,Buffer.from(text)]])assert.deepEqual(await readFile((await loadAttachment({...scope,id:ref.id})).file),expected);
});
test('actual provider sees an image only after explicit read, drops it after consumption and can recall exact bytes',async t=>{
 const scope=await fixture(t),ref=await saveAttachment({...scope,name:'截图.png',bytes:png});
 const {file}=await loadAttachment({...scope,id:ref.id}),durable=[{role:'user',content:'看图后继续工作，需要时重新看原图',attachments:[ref]}];
 const requests=[],failures=[];let saved,reference;
 const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
 const images=request=>request.messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url'):[]);
 const gateway=http.createServer(async(req,res)=>{try{
  const body=await readRequestText(req);const request=JSON.parse(body);requests.push(request);let message;
  switch(requests.length){
   case 1:assert.equal(images(request).length,0);assert.ok(body.includes(file));message={tool_calls:[call('view','view_image',{path:file})]};break;
   case 2:assert.equal(images(request).length,1);assert.equal(images(request)[0].image_url.url,'data:image/png;base64,'+png.toString('base64'));reference=JSON.parse(request.messages.find(m=>m.tool_call_id==='view').content).image.reference;message={tool_calls:[call('read','read_file',{path:'work.txt'})]};break;
   case 3:assert.equal(images(request).length,0);assert.ok(body.includes(reference));message={tool_calls:[call('recall','tool_image_recall',{reference})]};break;
   case 4:assert.equal(images(request).length,1);assert.equal(images(request)[0].image_url.url,'data:image/png;base64,'+png.toString('base64'));message={content:'已查看并按引用重看原图，完成。'};break;
   default:throw Error('unexpected additional request');
  }
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
 }catch(e){failures.push(e);res.writeHead(400);res.end(JSON.stringify({error:{message:e.message}}));}});
 await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>gateway.close(resolve)));
 const result=await startDeepSeekTurn({cwd:scope.projectRoot,messages:await materializeAttachments(durable,scope),dialogueContext:durable,waitForCompletion:true,historyPolicy:'full',
 environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${gateway.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
 runtimeFactory:async()=>({systemPrompt:'按需读取附件，然后执行任务。',tools:['view_image','read_file'].map(name=>({type:'function',function:{name,parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}})),hookSources:[],hooks:async()=>({}),call:async name=>name==='view_image'?{path:file,image:{mimeType:'image/png',data:png.toString('base64')}}:{content:'实际工作结果'},saveDialogue:async(_,messages)=>{saved=messages;}})});
 assert.deepEqual(failures,[]);assert.equal(result.status,'completed',result.error?.message);assert.equal(requests.length,4);assert.deepEqual(saved[0],durable[0]);assert.doesNotMatch(JSON.stringify(saved),/data:image/);
});
