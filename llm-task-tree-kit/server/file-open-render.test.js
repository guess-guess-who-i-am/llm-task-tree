import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile,stat,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {serveProjectArtifact} from './project-artifacts.js';

const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
const start=source.indexOf('    if (reqPath === "/api/file"');
const end=source.indexOf('    await serveStatic(req, res);',start);
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;

test('the actual file-open route navigates HTML and images to rendered URLs while source reads stay explicit',async t=>{
 const projectRoot=await mkdtemp(path.join(os.tmpdir(),'file-open-render-'));
 await mkdir(path.join(projectRoot,'reports'));
 await writeFile(path.join(projectRoot,'reports/index.html'),'<!doctype html><link rel="stylesheet" href="a.css"><h1>可见页面</h1><img src="a.png"><script src="a.js"></script>');
 await writeFile(path.join(projectRoot,'reports/a.css'),'h1{color:red}');await writeFile(path.join(projectRoot,'reports/a.js'),'document.body.dataset.ready=1');
 const png=Buffer.from([137,80,78,71,0,255]);await writeFile(path.join(projectRoot,'reports/a.png'),png);
 const send=(res,status,body,type='text/plain; charset=utf-8',headers={})=>{res.writeHead(status,{'content-type':type,...headers});res.end(body);};
 const safeWorkspaceFilePath=value=>{const file=path.resolve(projectRoot,value||'');return file.startsWith(projectRoot+path.sep)?file:null;};
 const route=new AsyncFunction('req','res','reqPath','safeWorkspaceFilePath','existsSync','readTextFilePreview','send','path','projectRoot','stat','readFile',source.slice(start,end));
 const server=createServer((req,res)=>{
  if(req.url.startsWith('/api/artifact/'))return void serveProjectArtifact(req,res,projectRoot);
  void route(req,res,new URL(req.url,'http://localhost').pathname,safeWorkspaceFilePath,existsSync,async()=>({content:'源码摘要'}),send,path,projectRoot,stat,readFile).catch(error=>{res.writeHead(500);res.end(error.stack);});
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{await new Promise(r=>server.close(r));await rm(projectRoot,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${server.address().port}/api/file?path=reports%2Findex.html`;
 const redirect=await fetch(url,{redirect:'manual'});assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),'/api/artifact/reports/index.html');
 const page=await fetch(url);assert.match(page.headers.get('content-type'),/^text\/html/);assert.match(await page.text(),/<h1>可见页面<\/h1>/);
 for(const [asset,type] of [['a.css','text/css'],['a.js','text/javascript'],['a.png','image/png']]){
  const response=await fetch(new URL(asset,page.url));assert.equal(response.status,200);assert.ok(response.headers.get('content-type').startsWith(type));
  if(asset==='a.png')assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
 }
 const image=await fetch(url.replace('index.html','a.png'));assert.equal(image.headers.get('content-type'),'image/png');
 const raw=await fetch(url+'&raw=1');assert.match(raw.headers.get('content-type'),/^text\/plain/);assert.doesNotMatch(await raw.text(),/task-tree\/artifact-size/);
 const preview=await fetch(url+'&preview=1');assert.equal((await preview.json()).content,'源码摘要');
});
