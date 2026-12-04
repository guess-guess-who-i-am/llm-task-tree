import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createTaskTreeAgentTools} from './task-tree-agent-tools.js';

test('task tree MCP writes can outlive obsolete per-tool timeout without closing the transport',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'long-tree-tool-'));
  const markdown='# LLM Task Graph\n\n## ROOT - 测试\n- CurrentResult: 待完成\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';
  await writeFile(path.join(cwd,'task-tree.md'),markdown);
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/project'){res.end(JSON.stringify({root:cwd}));return;}
    if(req.url==='/api/tree/node-patch'){
      for await(const chunk of req){};
      await new Promise(r=>setTimeout(r,1200));
      await writeFile(path.join(cwd,'task-tree.md'),markdown.replace('待完成','验证完成'));
      res.end(JSON.stringify({ok:true,changes:[{nodeId:'ROOT',field:'CurrentResult',before:'待完成',after:'验证完成'}]}));return;
    }
    res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  await writeFile(path.join(cwd,'.task-tree-port'),String(server.address().port));
  const bridge=await createTaskTreeAgentTools({cwd,timeoutMs:1000});
  t.after(async()=>{await bridge.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const result=await bridge.call('task_tree_write',{nodeId:'ROOT',fields:{CurrentResult:'验证完成'},reason:'长工具验证'});
  assert.equal(result.ok,true);assert.equal(result.changes[0].after,'验证完成');
  const focus=await bridge.call('task_tree_focus',{});assert.equal(focus.projectRoot,cwd);
});


test('workspace tool yields, remains pending and delivers the actual write receipt once',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'yield-tree-tool-'));
  const {rm}=await import('node:fs/promises');
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await writeFile(path.join(cwd,'task-tree.md'),'## ROOT - 测试\n- CurrentResult: 待完成\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let writes=0;
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/project'){res.end(JSON.stringify({root:cwd}));return;}
    if(req.url==='/api/tree/node-patch'){
      for await(const chunk of req){};writes++;
      await new Promise(r=>setTimeout(r,250));
      res.end(JSON.stringify({ok:true,changes:[{nodeId:'ROOT',field:'CurrentResult',before:'待完成',after:'完成'}]}));return;
    }res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  await writeFile(path.join(cwd,'.task-tree-port'),String(server.address().port));
  const bridge=await createTaskTreeAgentTools({cwd,yieldMs:10});t.after(()=>bridge.close());
  const started=Date.now();
  const running=await bridge.call('task_tree_write',{nodeId:'ROOT',fields:{CurrentResult:'完成'},reason:'验证'});
  assert.equal(running.running,true,'a slow tool must yield rather than monopolize the model');
  assert.ok(Date.now()-started<250,'yield precedes completion');
  assert.equal(bridge.pending()[0].tool,'task_tree_session');
  assert.equal(bridge.tools.some(t=>t.function.name==='task_tree_session'),true);
  const final=await bridge.call('task_tree_session',{sessionId:running.sessionId,action:'poll',waitMs:2000});
  assert.equal(final.ok,true);assert.equal(final.changes[0].after,'完成');assert.equal(final.running,false);
  assert.equal(writes,1,'polling must never rerun writes');
  assert.deepEqual(bridge.pending(),[]);
  assert.equal((await bridge.call('task_tree_session',{sessionId:running.sessionId,action:'poll',waitMs:0})).alreadyDelivered,true);
});

test('yielded render preserves images; cancelling a hung render cleans its browser and leaves sibling tools usable',async t=>{
 const {readFile,rm}=await import('node:fs/promises');
 const {encodePng}=await import('./png.js');
 const cwd=await mkdtemp(path.join(os.tmpdir(),'tree-render-session-'));
 const browser=path.join(cwd,'browser'),marker=path.join(cwd,'browser.json');
 const png=encodePng(Buffer.from([1,2,3,255]),1,1).toString('base64');
 await writeFile(browser,`#!${process.execPath}\nconst fs=require('node:fs');const output=process.argv.find(a=>a.startsWith('--screenshot=')).slice(13);fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,output}));if(process.argv.at(-1).includes('tree=finish'))setTimeout(()=>{fs.writeFileSync(output,Buffer.from('${png}','base64'));console.error('100 bytes written to file '+output);},150);setInterval(()=>{},1000);`,{mode:0o755});
 await writeFile(path.join(cwd,'task-tree.md'),'## ROOT - 测试\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url==='/api/project'?{root:cwd}:{}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await writeFile(path.join(cwd,'.task-tree-port'),String(server.address().port));
 const bridge=await createTaskTreeAgentTools({cwd,environment:{TASK_TREE_CHROME:browser},yieldMs:10});
 t.after(async()=>{await bridge.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(cwd,{recursive:true,force:true});});
 const first=await bridge.call('task_tree_render',{tree:'finish'});
 assert.equal(first.running,true);
 const image=await bridge.call('task_tree_session',{sessionId:first.sessionId,action:'poll',waitMs:3000});
 assert.equal(image.running,false);
 assert.equal(image.content[0].type,'image');assert.equal(image.content[0].mimeType,'image/png');
 assert.deepEqual(image.content[0].annotations.audience,['user']);
 assert.ok(image.content.some(c=>c.type==='text'&&c.text.includes('任务图')));
 await rm(marker);
 const hung=await bridge.call('task_tree_render',{tree:'hang'});
 assert.equal(hung.running,true);
 let info;
 for(let i=0;i<150;i++){try{info=JSON.parse(await readFile(marker,'utf8'));break;}catch{}await new Promise(r=>setTimeout(r,10));}
 assert.ok(info,'the actual screenshot subprocess must start');
 const healthy=await bridge.call('task_tree_focus');
 const focus=healthy.running?await bridge.call('task_tree_session',{sessionId:healthy.sessionId,action:'poll',waitMs:2000}):healthy;
 assert.equal(focus.projectRoot,cwd);
 await assert.rejects(bridge.call('task_tree_session',{sessionId:hung.sessionId,action:'stop',waitMs:1000}),/取消|abort/i);
 for(let i=0;i<150;i++){try{process.kill(info.pid,0);}catch(e){if(e.code==='ESRCH')break;throw e;}await new Promise(r=>setTimeout(r,10));}
 assert.throws(()=>process.kill(info.pid,0),{code:'ESRCH'});
 assert.deepEqual(bridge.pending(),[]);
 const next=await bridge.call('task_tree_node',{nodeId:'ROOT'});
 assert.equal(next.running===true? (await bridge.call('task_tree_session',{sessionId:next.sessionId,action:'poll',waitMs:2000})).id:next.id,'ROOT');
});
