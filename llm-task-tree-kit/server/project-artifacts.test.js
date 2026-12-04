import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,symlink,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {serveProjectArtifact} from './project-artifacts.js';
import {modelOutputContent} from './model-output-content.js';
import {completeModelText} from './deepseek-run.js';

test('HTTP previews preserve binary bytes, relative assets and deny symlinks outside the project',async t=>{
 const base=await mkdtemp(path.join(os.tmpdir(),'ide-artifacts-')),root=path.join(base,'project');await mkdir(path.join(root,'reports'),{recursive:true});
 const png=Buffer.from([137,80,78,71,13,10,26,10,0,255]);
 await writeFile(path.join(root,'reports','图.png'),png);
 await writeFile(path.join(root,'reports','result.html'),'<img src="图.png"><script>document.body.dataset.ok=1</script>');
 await writeFile(path.join(base,'private.html'),'outside');await symlink(path.join(base,'private.html'),path.join(root,'escape.html'));
 const server=createServer((req,res)=>serveProjectArtifact(req,res,root));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await new Promise(r=>server.close(r));await rm(base,{recursive:true,force:true});});
 const baseUrl=`http://127.0.0.1:${server.address().port}/api/artifact/`;
 const html=await fetch(baseUrl+'reports/result.html');assert.equal(html.status,200);assert.match(html.headers.get('content-type'),/text\/html/);
 assert.match(html.headers.get('content-security-policy'),/sandbox allow-scripts/);assert.doesNotMatch(html.headers.get('content-security-policy'),/allow-same-origin/);
 const image=await fetch(new URL('图.png',html.url));assert.equal(image.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await image.arrayBuffer()),png);
 const absolute=await fetch(baseUrl+path.join(root,'reports','图.png').split('/').map(encodeURIComponent).join('/'));assert.equal(absolute.status,200);
 assert.equal((await fetch(baseUrl+'escape.html')).status,403);
 assert.equal((await fetch(baseUrl+'missing.png')).status,404);
 assert.equal((await fetch(baseUrl+'%00')).status,400);
 const head=await fetch(baseUrl+'reports/result.html',{method:'HEAD'});assert.equal((await head.arrayBuffer()).byteLength,0);
});

test('mixed API content and separate image fields retain text and displayable image references',()=>{
 assert.equal(modelOutputContent('plain'),'plain');
 const text=modelOutputContent([{type:'text',text:'结果'},{type:'image_url',image_url:{url:'https://example.org/a.png'}}],[{image_url:{url:'data:image/png;base64,AAAA'}}]);
 assert.match(text,/结果/);assert.match(text,/!\[生成的图片\]\(<https:\/\/example.org\/a.png>\)/);assert.match(text,/data:image\/png;base64,AAAA/);assert.doesNotMatch(text,/object Object/);
});

test('JSON and SSE API image blocks reach final model output without being discarded',async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-image-transport-'));let streaming=false;
 const server=createServer(async(req,res)=>{
  for await(const chunk of req){};
  const content=[{type:'text',text:'图像结果'},{type:'image_url',image_url:{url:'https://example.org/result.png'}}];
  if(streaming){res.writeHead(200,{'content-type':'text/event-stream'});res.end(`data: ${JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);}
  else {res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}));}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{await new Promise(r=>server.close(r));await rm(cwd,{recursive:true,force:true});});
 const options={cwd,messages:[{role:'user',content:'显示图片'}],environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(cwd,'no-env'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''}};
 for(const mode of [false,true]){streaming=mode;const result=await completeModelText(options);assert.match(result.text,/图像结果/);assert.match(result.text,/!\[生成的图片\]/);assert.doesNotMatch(result.text,/object Object/);}
});
