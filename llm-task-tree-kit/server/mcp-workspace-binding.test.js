import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm, realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {createGlobalMcp} from './global-mcp.js';
import {createTaskTreeAgentTools} from './task-tree-agent-tools.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import vm from 'node:vm';
import {embedApiShim} from './widget-bundle.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readRequestText} from './test-request-body.js';

const entry=path.resolve(import.meta.dirname,'../scripts/mcp-server.mjs');
const markdown=name=>`# LLM Task Graph\n\n## ROOT - ${name}\n- Problem: ${name}\n- CurrentResult: 待完成\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n`;
async function fixture(t){
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'mcp-workspace-binding-')));
  const outer=path.join(root,'outer'),inner=path.join(outer,'inner');
  await mkdir(inner,{recursive:true});
  await writeFile(path.join(outer,'task-tree.md'),markdown('外层'));
  await writeFile(path.join(inner,'task-tree.md'),markdown('内层'));
  const mcp=createGlobalMcp({cwd:outer,environment:{...process.env,TASK_TREE_PROJECT_ROOT:outer},
    loadServers:async()=>[{name:'fixture',enabled:true,transport:{type:'stdio',command:process.execPath,args:[entry],cwd:outer,
      env:{TASK_TREE_EXECUTION_SCOPE:'',TASK_TREE_CONTEXT_TREE_FILE:''}}}]});
  t.after(async()=>{await mcp.close();await rm(root,{recursive:true,force:true});});
  const call=async(name,args={})=>{
    const result=await mcp.call('mcp_call_tool',{server:'fixture',name,arguments:args});
    const text=result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
    assert.equal(result.isError,false,text);
    return JSON.parse(text);
  };
  return {root,outer,inner,mcp,call};
}

test('one global MCP routes overlapping calls to exact nested and sibling projects without changing its default',async t=>{
  const {root,outer,inner,call,mcp}=await fixture(t);
  const sibling=path.join(root,'sibling');await mkdir(sibling);await writeFile(path.join(sibling,'task-tree.md'),markdown('旁支'));
  const roots=[inner,sibling,outer,inner,sibling,outer];
  const values=await Promise.all(roots.map(projectRoot=>call('task_tree_focus',{projectRoot})));
  values.forEach((v,i)=>assert.equal(v.projectRoot,roots[i]));
  assert.equal(values[0].currentNode.title,'内层');assert.equal(values[1].currentNode.title,'旁支');
  assert.equal((await call('task_tree_focus',{projectRoot:outer})).projectRoot,outer,'a request must never switch another request workspace');
  await assert.rejects(mcp.call('mcp_call_tool',{server:'fixture',name:'task_tree_focus',arguments:{}}),/projectRoot|required/,'an unbound call must not guess the launch project');
  const node=await call('task_tree_node',{projectRoot:inner,nodeId:'ROOT'});
  assert.equal(node.title,'内层');assert.equal(node.projectRoot,inner);
});

test('a scoped write uses the selected project HTTP endpoint, not the launch project',async t=>{
  const {outer,inner,call}=await fixture(t);const requests=[];
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/project'){res.end(JSON.stringify({root:inner}));return;}
    const body=await readRequestText(req);
    const input=JSON.parse(body);requests.push({url:req.url,input});
    await new Promise(r=>setTimeout(r,30));
    await writeFile(path.join(inner,'task-tree.md'),markdown('内层').replace('待完成',input.fields.CurrentResult));
    res.end(JSON.stringify({ok:true,changes:[{nodeId:'ROOT',field:'CurrentResult',before:'待完成',after:input.fields.CurrentResult}]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  await writeFile(path.join(inner,'.task-tree-port'),String(server.address().port));
  const [written,focus]=await Promise.all([
    call('task_tree_write',{projectRoot:inner,nodeId:'ROOT',fields:{CurrentResult:'已验证'},reason:'工作区隔离回归'}),
    call('task_tree_focus',{projectRoot:outer})
  ]);
  assert.equal(written.ok,true);assert.equal(written.projectRoot,inner);assert.equal(focus.projectRoot,outer);
  assert.equal(requests.length,1);assert.equal(requests[0].url,'/api/tree/node-patch');
  assert.match(await readFile(path.join(inner,'task-tree.md'),'utf8'),/已验证/);
  assert.match(await readFile(path.join(outer,'task-tree.md'),'utf8'),/待完成/);
});

test('explicit missing or relative workspaces fail visibly without falling back to a parent tree',async t=>{
  const {inner,mcp}=await fixture(t);
  for(const projectRoot of ['inner',path.join(inner,'missing')]){
    const result=await mcp.call('mcp_call_tool',{server:'fixture',name:'task_tree_focus',arguments:{projectRoot}});
    assert.equal(result.isError,true);
    assert.match(result.content.map(c=>c.text||'').join('\n'),/绝对|不存在|ENOENT/);
  }
});

test('an IDE worker is pinned to its assigned workspace despite inherited owner and caller overrides',async t=>{
  const {outer,inner}=await fixture(t);
  const bridge=await createTaskTreeAgentTools({cwd:inner,environment:{TASK_TREE_PROJECT_ROOT:inner,TASK_TREE_OWNER_PROJECT_ROOT:outer,TASK_TREE_EXECUTION_SCOPE:''}});
  t.after(()=>bridge.close());
  assert.equal((await bridge.call('task_tree_focus')).projectRoot,inner);
  assert.equal(bridge.tools.find(t=>t.function.name==='task_tree_focus').function.parameters.properties.projectRoot,undefined);
  await assert.rejects(bridge.call('task_tree_focus',{projectRoot:outer}),/工作区|projectRoot|additional/i);
});

test('a nested Git workspace without a tree never reads the enclosing project tree',async t=>{
  const {inner,outer}=await fixture(t);const candidate=path.join(inner,'candidate');
  await mkdir(candidate);await writeFile(path.join(candidate,'.git'),'gitdir: /not-needed-for-root-discovery\n');
  const mcp=createGlobalMcp({cwd:candidate,environment:{...process.env},loadServers:async()=>[
    {name:'candidate',enabled:true,transport:{type:'stdio',command:process.execPath,args:[entry],cwd:candidate,
      env:{TASK_TREE_PROJECT_ROOT:outer,TASK_TREE_EXECUTION_SCOPE:'',TASK_TREE_CONTEXT_TREE_FILE:''}}}]});
  t.after(()=>mcp.close());
  const listed=await mcp.call('mcp_list_tools',{server:'candidate'});
  assert.ok(listed.instructions.includes(`任务树启动工作区：${candidate}。`),'root discovery stops at the nested Git boundary');
  const result=await mcp.call('mcp_call_tool',{server:'candidate',name:'task_tree_focus',arguments:{projectRoot:candidate}});
  assert.equal(result.isError,true,'a missing candidate tree must not become a successful parent read');
  assert.match(result.content.map(c=>c.text||'').join('\n'),/没有找到任务树/);
});

test('an embedded view retains its selected project for later API calls',async t=>{
  const {outer,inner}=await fixture(t);
  const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({root:inner}));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  await writeFile(path.join(inner,'.task-tree-port'),String(server.address().port));
  const client=new Client({name:'workspace-widget-test',version:'1.0.0'},{capabilities:{}});
  const transport=new StdioClientTransport({command:process.execPath,args:[entry],cwd:outer,
    env:{PATH:process.env.PATH,HOME:process.env.HOME,TASK_TREE_CONTEXT_TREE_FILE:'',TASK_TREE_EXECUTION_SCOPE:''}});
  t.after(()=>client.close());await client.connect(transport);
  const uri=new URL('ui://task-tree/graph.html');uri.searchParams.set('projectRoot',inner);
  const resource=await client.readResource({uri:uri.href});
  assert.ok(resource.contents[0].text.includes(`projectRoot: ${JSON.stringify(inner)}`));
  const calls=[];
  const window={fetch:()=>assert.fail('must use the selected MCP project'),openai:{callTool:async(name,args)=>{
    calls.push({name,args});return {content:[{type:'text',text:JSON.stringify({body:'{}',status:200})}]};
  }}};
  vm.runInNewContext(embedApiShim(inner),{window,Response,URL,location:{href:'https://sandbox.invalid/'}});
  await window.fetch('/api/project');await window.fetch('/api/tree',{method:'PUT',body:'payload'});
  assert.ok(calls.every(call=>call.name==='task_tree_api'&&call.args.projectRoot===inner));
});

test('the shared MCP command helper operates on the caller directory even without project-local runtime files',async t=>{
  const {outer,inner}=await fixture(t),helper=path.resolve(import.meta.dirname,'../scripts/mcp-call.mjs');
  const run=promisify(execFile);
  for(const [args,expected] of [[['task_tree_focus'],inner],[['--project-root',outer,'task_tree_focus'],outer]]){
    const result=await run(process.execPath,[helper,...args],{cwd:inner});
    assert.equal(JSON.parse(result.stdout).projectRoot,expected);
  }
});
