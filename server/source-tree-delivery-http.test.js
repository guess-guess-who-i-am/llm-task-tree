import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const graph=(id,result)=>`# LLM Task Graph\n## ${id} - 交付\n- Problem: 交付甲乙模块并更新来源状态\n- Completion: 进行中\n- CurrentResult: ${result}\n- NextIdea: 完成甲乙\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";

test('HTTP delegation and idempotent follow-up write folded source through real tools before acceptance', {timeout:120000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-delivery-http-'));
 const project=path.join(root,'project'),home=path.join(root,'codex');
 await mkdir(project);await mkdir(home);await mkdir(path.join(project,'subtrees'));
 const main=graph('ROOT','另一棵树原样保留');
 const stub=graph('TARGET','来源占位').replace('- NextIdea: 完成甲乙','- NextIdea: 完成甲乙\n- SubtreeFile: subtrees/target.md\n- Folded: true');
 await writeFile(path.join(project,'task-tree.md'),main);
 await writeFile(path.join(project,'selected.md'),stub);
 await writeFile(path.join(project,'subtrees/target.md'),graph('TARGET','未交付'));
 await writeFile(path.join(project,'facts.txt'),'甲乙分别保存a.txt、b.txt，两者可独立完成。');
 await writeFile(path.join(project,'task-trees.json'),JSON.stringify({version:1,activeMethod:'method',trees:[{id:'method',path:'task-tree.md',title:'主树',role:'method'},{id:'selected',path:'selected.md',title:'所选树',role:'reference'}]}));
 const errors=[],requests=[],stages=new Map();let checks=0,child,following=false;
 const provider=http.createServer(async(req,res)=>{
  try{
   let raw='';for await(const c of req)raw+=c;
   const body=JSON.parse(raw);requests.push(body);
   const text=body.messages.map(m=>typeof m.content==='string'?m.content:'').join('\n');
   const names=new Set(body.tools?.map(tool=>tool.function.name));
   const call=(name,args,id='call-'+requests.length)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
   let message;
   if(names.has('completion_review_submit')){
    const reads=body.messages.filter(m=>m.role==='tool'&&m.name==='read_file');
    if(!reads.length)message={tool_calls:['a.txt','b.txt','subtrees/target.md',...(following?['followup.txt']:[])].map((file,i)=>call('read_file',{path:file},`read-${requests.length}-${i}`))};
    else{
     assert.match(JSON.stringify(reads),/甲乙模块均已完成，文件核对通过/);
     assert.match(JSON.stringify(reads),/MODULE_A/);assert.match(JSON.stringify(reads),/MODULE_B/);
     if(following){assert.match(JSON.stringify(reads),/FOLLOWUP/);assert.match(JSON.stringify(reads),/续接已新增followup/);}
     checks++;message={tool_calls:[call('completion_review_submit',{verdict:'pass',reason:'甲乙实际产物和正确来源子树均已核对',evidence:['MODULE_A','MODULE_B','TARGET来源状态已实际更新'],dependencyScope:{complete:false,files:[]}})]};
    }
   }else{
    const task=[...text.matchAll(/^Task id: (.+)$/gm)].at(-1)?.[1]||'parent';
    const stage=stages.get(task)||0;
    if(task==='parent'){
     if(stage===0)message={tool_calls:[call('read_file',{path:'facts.txt'})]};
     else if(stage===1)message={tool_calls:[call('task_tree_plan_execute',{reason:'输入已明确，两份独立文件可并发交付',sharedContract:'甲模块a.txt内容MODULE_A；乙模块b.txt内容MODULE_B。',jobs:['a','b'].map(id=>({taskId:id,title:id+'模块',instruction:`直接保存${id}.txt，内容MODULE_${id.toUpperCase()}`,deliverables:[{path:`${id}.txt`,mode:'update'}]}))})]};
     else throw Error('父会话在hostCompletion后不应再请求模型');
    }else if(task.startsWith('followup-')){
     if(stage===0){
      const program="require('node:fs').writeFileSync('followup.txt','FOLLOWUP')";
      message={tool_calls:[call('exec_command',{command:`${quote(process.execPath)} -e ${quote(program)}`})]};
     }else if(stage===1)message={tool_calls:[call('task_tree_write',{nodeId:'TARGET',fields:{CurrentResult:'甲乙模块均已完成，文件核对通过；续接已新增followup.txt。'},reason:'根据用户新指导更新当前来源节点'})]};
     else message={content:'续接产物与来源状态已保存。'};
    }else if(task==='source-tree-delivery'){
     if(stage===0)message={tool_calls:[call('task_tree_write',{nodeId:'TARGET',fields:{CurrentResult:'甲乙模块均已完成，文件核对通过。',NextIdea:'本轮成果已保存，按最终验收结果推进。'},reason:'汇总已合入的甲乙真实产物'})]};
     else{
      const receipt=body.messages.findLast(m=>m.role==='tool'&&m.name==='task_tree_write');
      assert.ok(receipt);assert.equal(JSON.parse(receipt.content).ok,true,receipt.content);
      message={content:'来源子树TARGET已实际回写。'};
     }
    }else{
     assert.ok(['a','b'].includes(task),'unknown task '+task);
     if(stage===0){
      const program=`require('node:fs').writeFileSync('${task}.txt','MODULE_${task.toUpperCase()}')`;
      message={tool_calls:[call('exec_command',{command:`${quote(process.execPath)} -e ${quote(program)}`})]};
     }else message={content:task+'模块已保存。'};
    }
    stages.set(task,stage+1);
   }
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}]}));
  }catch(error){errors.push(error.stack);res.writeHead(400);res.end(error.message);}
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{if(child&&!child.killed){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await new Promise(resolve=>provider.close(resolve));await rm(root,{recursive:true,force:true});});
 child=spawn(process.execPath,[path.resolve('server.js')],{cwd:path.resolve('.'),env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:project,CODEX_HOME:home,TASK_TREE_NO_OPEN:'1',TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},stdio:['ignore','pipe','pipe']});
 const url=await new Promise((resolve,reject)=>{let log='',err='';const timer=setTimeout(()=>reject(Error('startup: '+err)),10000);child.stderr.on('data',c=>err+=c);child.stdout.on('data',c=>{log+=c;const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);});
 const started=await(await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'selected',nodeId:'TARGET',prompt:'按facts.txt完成甲乙模块，并实际回写当前节点。'})})).json();
 let run;
 for(let i=0;i<2000;i++){
  run=(await(await fetch(url+'/api/codex/run/'+started.id)).json()).run;
  if(!['starting','running'].includes(run.status))break;
  await new Promise(resolve=>setTimeout(resolve,20));
 }
 assert.deepEqual(errors,[]);assert.equal(run.status,'completed',run.error);assert.equal(checks,1);
 assert.equal(stages.get('parent'),2,'no parent continuation after final delegation');
 assert.match(await readFile(path.join(project,'subtrees/target.md'),'utf8'),/甲乙模块均已完成/);
 assert.equal(await readFile(path.join(project,'task-tree.md'),'utf8'),main);
 assert.equal(await readFile(path.join(project,'selected.md'),'utf8'),stub);
 assert.ok(run.treeChanges.some(receipt=>receipt.treePath==='subtrees/target.md'&&receipt.changes.some(change=>change.nodeId==='TARGET'&&change.field==='CurrentResult')));
 const records=await Promise.all((await readdir(path.join(project,'.task-tree-runs'))).filter(name=>name.endsWith('.json')).map(async name=>{
  try{return JSON.parse(await readFile(path.join(project,'.task-tree-runs',name),'utf8'));}catch{return null;}
 }));
 const original=records.find(record=>record?.ensureSourceTreeDelivery&&record.jobs?.some(job=>job.taskId==='a'));
 assert.ok(original);following=true;
 const message={taskId:'a',mode:'followup',clientMessageId:'http-source-followup',content:'增加followup.txt并将新成果回写当前节点'};
 const post=async()=>{
  const response=await fetch(`${url}/api/codex/parallel/${original.id}/messages`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(message)});
  const receipt=await response.json();assert.equal(response.status,202,JSON.stringify(receipt));return receipt;
 };
 const receipt=await post(),repeated=await post();assert.equal(receipt.followupRunId,repeated.followupRunId);
 let continued;
 for(let i=0;i<2000;i++){
  continued=(await(await fetch(`${url}/api/codex/parallel/${receipt.followupRunId}`)).json()).run;
  if(['accepted','failed','stopped'].includes(continued.status))break;
  await new Promise(resolve=>setTimeout(resolve,20));
 }
 if(continued.status!=='accepted')console.log(JSON.stringify({stages:[...stages],toolFailures:requests.slice(-4).flatMap(body=>body.messages.filter(m=>m.role==='tool'&&m.content?.includes('\"ok\":false')).map(m=>({name:m.name,content:m.content}))),status:continued.status,jobs:continued.jobs.map(j=>({taskId:j.taskId,status:j.status,error:j.error}))}));
 assert.deepEqual(errors,[]);assert.equal(continued.status,'accepted',continued.error);assert.equal(checks,2);
 assert.equal(continued.jobs.length,1,'a single continuation reuses its worker for source delivery');
 assert.equal(continued.deliveryTarget.status,'applied');assert.equal(continued.deliveryTarget.path,'subtrees/target.md');
 assert.match(await readFile(path.join(project,'subtrees/target.md'),'utf8'),/续接已新增followup/);
 assert.equal(await readFile(path.join(project,'followup.txt'),'utf8'),'FOLLOWUP');
 assert.equal(await readFile(path.join(project,'task-tree.md'),'utf8'),main);
 assert.equal(await readFile(path.join(project,'selected.md'),'utf8'),stub);
 console.log(JSON.stringify({case:'HTTP-delegation-folded-source',requests:requests.length,finalReviews:checks,parentRounds:stages.get('parent'),source:'subtrees/target.md',status:run.status,followupStatus:continued.status,followupWorkers:continued.jobs.length}));
});
