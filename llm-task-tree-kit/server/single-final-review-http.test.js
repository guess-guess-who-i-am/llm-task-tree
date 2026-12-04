import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {readRequestText} from './test-request-body.js';

for(const mode of ['pass','failed','peer','expand','late','replan','partial']) test(`real IDE endpoint delegates workers with one final checker (${mode})`, {timeout:60000},async t=>{
  const verdict=mode==='failed'?'failed':'pass';
  const root=await mkdtemp(path.join(os.tmpdir(),'single-final-http-'));
  let child,provider,releaseQuestion,releaseAnswer,externalCodexHome;
  // One owner and explicit order: the server still persists background state
  // after returning the final HTTP status. Never remove its directory first.
  t.after(async()=>{
    releaseQuestion?.();releaseAnswer?.();
    try {
      if(child&&child.exitCode===null&&child.signalCode===null){
        await new Promise(resolve=>{
          const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
          child.once('exit',()=>{clearTimeout(timer);resolve();});
          child.once('error',()=>{clearTimeout(timer);resolve();});
          child.kill('SIGTERM');
        });
      }
    } finally {
      try {
        if(provider){
          await new Promise(resolve=>{
            provider.close(()=>resolve());
            provider.closeAllConnections();
          });
        }
      } finally {
        await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
        if(externalCodexHome)await rm(externalCodexHome,{recursive:true,force:true,maxRetries:3,retryDelay:50});
      }
    }
  });
  const codexHome=mode==='replan'?(externalCodexHome=await mkdtemp(path.join(os.tmpdir(),'replan-codex-'))):path.join(root,'codex');
  if(mode!=='replan')await mkdir(codexHome);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完整目标\n- Problem: 并行交付A与B\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  if(mode==='replan'){
    const checkpoint=await createDirectNodeWorkspace({projectRoot:root}).prepare('previous-direct');
    await writeFile(path.join(checkpoint.workerPath,'retained.txt'),'previous completed evidence');
    const now=new Date().toISOString();
    await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
    await writeFile(path.join(root,'.task-tree-runs/previous-parallel.json'),JSON.stringify({
      id:'previous-parallel',status:'failed',objective:'旧研究',sharedContract:'old-plan-marker',
      sourceTree:{id:'method',path:'task-tree.md'},sourceSelection:{treeId:'method',nodeId:'ROOT'},
      incremental:true,finalReviewOnly:true,createdAt:now,updatedAt:now,events:[],
      jobs:['old-A','old-B'].map(taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:'旧研究已完成',status:'completed',dependsOn:[],changedFiles:[]})),
      workspace:{...checkpoint},reviewCandidatePath:checkpoint.workerPath,reviewCandidateBaseCommit:checkpoint.snapshotCommit
    }));
    await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-direct-state/v2',conversations:[],runs:[{
      id:'previous-direct',projectRoot:root,treeId:'method',treePath:'task-tree.md',nodeId:'ROOT',status:'failed',workerCompleted:false,
      prompt:'旧研究',messages:[{role:'user',content:'旧研究'}],checkpoint,parallel:{id:'previous-parallel',status:'failed'},createdAt:now,updatedAt:now
    }]}));
  }
  const providerErrors=[];
  const calls=[],counts={parent:0,worker:0,review:0,strategy:0,repair:0,source:0,supervision:0};
  let receivedQuestion=false,receivedAnswer=false;
  const questionStored=new Promise(resolve=>releaseQuestion=resolve),answerStored=new Promise(resolve=>releaseAnswer=resolve);
  const replyTool=(name,args)=>({content:null,tool_calls:[{id:`c-${calls.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  provider=http.createServer(async(req,res)=>{
    try {
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);calls.push(body);
      const names=body.tools?.map(t=>t.function.name)||[];
      if(mode==='pass'&&!names.includes('task_tree_supervision_inspect'))assert.match(JSON.stringify(body.messages),/开工前源码基线/,'real parent, workers and checker receive the same baseline boundary');
      let message;
      if(names.includes('task_tree_supervision_inspect')){
        counts.supervision++;
        message=replyTool('structured_result_submit',{summary:'分支按合同推进，无需干预。'});
      }else if(names.includes('task_tree_inspect_first')&&body.tool_choice==='required'&&['expand','late'].includes(mode)){
        counts.strategy++;
        message=replyTool('task_tree_inspect_first',{reason:'先核对当前已有接口，再委派剩余工作',nextCheckpoint:'一批接口回执后立即发布分工'});
      }else if(names.includes('task_tree_plan_execute')){
        counts.parent++;
        assert.ok(counts.parent<=(['late','expand'].includes(mode)?2:1),'only the scoped continuation may call the parent again');
        if(mode==='late'&&counts.parent===1){
          assert.equal(body.tool_choice,'auto');
          message=replyTool('read_file',{path:'task-tree.md'});
        }else {
        if(mode==='late'){
          assert.equal(body.tool_choice,'auto');
          assert.ok(names.includes('task_tree_plan_execute')&&names.includes('exec_command'),'business tools must remain available after a rule read');
        }
        message=mode==='expand'&&counts.parent===1
          ?replyTool('exec_command',{command:`${JSON.stringify(process.execPath)} --input-type=module -e "import {writeFile} from 'node:fs/promises';await writeFile('interface.txt','parent-ready');"`})
          :replyTool('task_tree_plan_execute',{reason:'两个独立成果',sharedContract:'两文件均为UTF-8文本',jobs:['A','B'].map(taskId=>({taskId,title:taskId,instruction:`保存${taskId}.txt，内容为${taskId}`}))});
        }
      }else if(names.includes('task_tree_continue_single')&&!names.includes('exec_command')){
        counts.strategy++;
        message=replyTool('task_tree_continue_single',{category:'tiny_mechanical',scope:'写入本分支的一行固定文本',evidence:['分支合同只要求一个标识符固定文本文件'],reason:'本分支只交付一个短文件，不再拆微任务',nextCheckpoint:'文件保存且收到批量接口答复后'});
      }else if(names.includes('completion_review_submit')){
        if(mode==='replan'&&JSON.stringify(body.messages).includes('old-plan-marker')){
          message=replyTool('completion_review_submit',{verdict:'blocked',reason:'旧研究未变化，新方案没有启动',evidence:['旧任务仍为old-A与old-B'],dependencyScope:{complete:false,files:[]}});
        }else{
        if(!body.messages.some(m=>m.role==='tool'&&m.name==='read_file'&&/task-tree-coordination\/v[12]/.test(m.content))){
          message=replyTool('read_file',{path:'.task-tree-runs/coordination-evidence.json'});
        }else{
        counts.review++;
        const text=body.messages.filter(m=>typeof m.content==='string').map(m=>m.content).join('\n');
        assert.match(text,mode==='expand'?/interface\.txt/:/A\.txt/);assert.match(text,/B\.txt/);assert.match(text,/两文件均为UTF-8/);
        if(mode==='expand'){
          assert.equal(await readFile(path.join(root,'interface.txt'),'utf8'),'parent-ready');
          for(const id of ['A.one','A.two'])assert.equal(await readFile(path.join(root,`${id}.txt`),'utf8'),id);
        }else assert.equal(await readFile(path.join(root,'A.txt'),'utf8'),'A');
        assert.equal(await readFile(path.join(root,'B.txt'),'utf8'),'B');
        message=replyTool('completion_review_submit',verdict==='pass'
          ?{verdict:'pass',reason:'A与B均实际交付，接口一致',evidence:['实际文件A.txt内容A','实际文件B.txt内容B'],dependencyScope:{complete:false,files:[]}}
          :{verdict:'failed',reason:'任务还缺少联合入口',evidence:['A和B存在但目标联合入口未交付'],dependencyScope:{complete:false,files:[]},issues:[{id:'joint-entry',problem:'缺少联合入口',files:['entry.txt'],acceptanceCriteria:'交付联合入口'}],rootCause:'Planner分工遗漏联合入口',caseStudy:'从原目标到分工再到整合文件，首次遗漏在分工阶段',solution:'补齐联合入口的独立任务再执行'});
        }
        }
      }else if(mode==='failed'&&JSON.stringify(body.messages).includes('【执行阶段修复回交】')){
        counts.repair++;
        assert.ok(!names.includes('completion_review_submit'),'original execution owns the repair');
        message=replyTool('structured_result_submit',{event:'completed',evidence:'夹具保留A与B，但没有补齐联合入口，交回未解决问题。'});
      }else{
        const prompt=body.messages.findLast(m=>typeof m.content==='string'&&m.content.includes('Task id:'))?.content;
        assert.ok(prompt,JSON.stringify({unexpectedFixtureRequest:true,tools:names,toolChoice:body.tool_choice,userPrefixes:body.messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content.slice(0,180):'[media]')}));
        const taskId=prompt.match(/^Task id: (.+)$/m)[1];
        if(taskId==='source-tree-delivery'){
          counts.source++;
          message=body.messages.some(m=>m.role==='tool'&&m.name==='task_tree_write')?{content:'来源树已记录A与B实际交付'}:
            replyTool('task_tree_write',{nodeId:'ROOT',fields:{CurrentResult:'A与B实际文件已交付，原候选成果保留。'},reason:'写回本轮实际成果'});
          res.writeHead(200,{'content-type':'application/json'});
          res.end(JSON.stringify({choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}]}));return;
        }
        counts.worker++;
        assert.ok(names.includes('task_tree_peer_exchange'));
        assert.ok(!names.includes('structured_result_submit'),'ordinary worker report needs no terminal format');
        const peerReceipt=body.messages.some(m=>m.role==='tool'&&m.name==='task_tree_peer_exchange');
        const peerMessage=body.messages.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('【同轮分支消息'));
        if(mode==='partial'&&taskId==='B'){
          assert.ok(names.includes('task_tree_delivery_blocked'));
          const source=body.messages.find(m=>m.role==='tool'&&m.name==='read_file'&&m.content.includes('required-input.json'));
          message=source?replyTool('task_tree_delivery_blocked',{kind:'external-dependency',recovery:{condition:'原始配置可读取',action:'请补充原任务所需的原始配置，然后继续原分支'},reason:'必要原始配置缺失',
            evidence:['读取 required-input.json 失败，输入不在工作区']}):replyTool('read_file',{path:'required-input.json'});
        }else if(mode==='expand'&&taskId==='A'){
          assert.ok(names.includes('task_tree_split_work'));
          message=body.messages.some(m=>m.role==='tool'&&m.name==='read_file'&&m.content.includes('parent-ready'))
            ?replyTool('task_tree_split_work',{reason:'已核对接口，两项剩余交付独立',jobs:['one','two'].map(taskId=>({taskId,title:taskId,instruction:`保存A.${taskId}.txt，内容为A.${taskId}`}))})
            :replyTool('read_file',{path:'interface.txt'});
        }else if(mode==='peer'&&taskId==='A'&&!peerReceipt){
          message=replyTool('task_tree_peer_exchange',{resume:'A负责A文件，下一步保存A；不接管B',questions:[{toTaskId:'B',key:'text',question:'UTF-8接口的内容是什么？错误依据是什么？'}]});
        }else if(mode==='peer'&&taskId==='B'&&peerMessage&&!peerReceipt){
          const items=JSON.parse(peerMessage.content.split('\n')[1]);
          assert.match(peerMessage.content,/保存B|保存B\.txt/);
          receivedQuestion=true;
          message=replyTool('task_tree_peer_exchange',{resume:'B已保存，下一步提交真实成果',answers:[{requestId:items[0].requestId,answer:'B的内容为B，错误依据是命令退出码'}]});
        }else if(!body.messages.some(m=>m.role==='tool'&&m.name==='exec_command')){
          if(mode==='peer'&&taskId==='A')releaseQuestion();
          if(mode==='peer'&&taskId==='B')await questionStored;
          const program=`import {writeFile} from 'node:fs/promises';await writeFile('${taskId}.txt','${taskId}');console.log('已保存${taskId}');`;
          message=replyTool('exec_command',{command:`${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(program)}`});
        }else {
          if(mode==='peer'&&taskId==='B'&&peerReceipt)releaseAnswer();
          if(mode==='peer'&&taskId==='A'){
            await answerStored;
            if(peerMessage){assert.match(peerMessage.content,/A负责A文件/);assert.match(peerMessage.content,/B的内容为B/);receivedAnswer=true;}
          }
          message={content:`${taskId}.txt实际保存，命令退出成功。`};
        }
      }
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}]}));
    }catch(error){providerErrors.push(error.message);if(process.env.REVIEW_HTTP_TRACE)console.error(error);res.writeHead(400);res.end(error.stack);}
  });
  await new Promise((resolve,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',resolve);});
  const source=path.resolve(import.meta.dirname,'..');
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
    CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',
    MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',
    ...(mode==='partial'?{MODEL_AGENT_MAIN_CONTEXT_WINDOW:'1000000',MODEL_AGENT_MAIN_COMPACTION_THRESHOLD_TOKENS:'900000'}:{})},stdio:['ignore','pipe','pipe']});
  const url=await new Promise((resolve,reject)=>{
    let log='',err='';child.stderr.on('data',c=>err+=c);
    const fail=error=>{clearTimeout(timer);reject(error);};
    const timer=setTimeout(()=>fail(new Error(err||'启动超时')),15000);
    child.stdout.on('data',c=>{log+=c;const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);child.off('exit',exited);child.off('error',fail);resolve(m[1]);}});
    const exited=(code,signal)=>fail(new Error(`测试服务启动前退出：${code??signal} ${err}`));
    child.once('error',fail);child.once('exit',exited);
  });
  if(mode==='replan'){
    const previous=await fetch(url+'/api/codex/run/previous-direct').then(r=>r.json());
    assert.equal(previous.run.parallel?.id,'previous-parallel','fixture must restore the original graph identity');
  }
  const accepted=await(await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'method',nodeId:'ROOT',prompt:'并行交付A.txt和B.txt'})})).json();
  let result,stopRequested=false;
  for(let i=0;i<1500;i++){
    const state=await(await fetch(url+'/api/codex/runs')).json();
    result=state.runs?.find(r=>r.id===accepted.id);
    if(mode==='failed'&&counts.repair>=3&&!stopRequested){
      stopRequested=true;
      await fetch(url+`/api/codex/run/${accepted.id}/stop`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'ROOT'})});
    }
    if(result&&['completed','failed','stopped','blocked'].includes(result.status))break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.deepEqual(providerErrors,[],'mock provider must satisfy the current protocol');
  if(mode==='partial'){
    assert.equal(result?.status,'blocked',JSON.stringify({error:result?.error,counts,events:result?.events?.slice(-4).map(event=>event.type)}));
    assert.equal(result.parallel.status,'blocked');
    assert.ok(result.appliedFiles.includes('A.txt'));
    assert.equal(await readFile(path.join(root,'A.txt'),'utf8'),'A');
    assert.equal(counts.parent,1,'the host owns the blocked outcome; no second parent call');
    assert.equal(counts.review,0);
    return;
  }
  assert.equal(result?.status,verdict==='pass'?'completed':'stopped',JSON.stringify({status:result?.status,error:result?.error,events:result?.events?.slice(-5)}));
  if(mode==='replan'){
    assert.notEqual(result.parallel.id,'previous-parallel','new submitted jobs must not silently resume the old graph');
    assert.equal(await readFile(path.join(root,'retained.txt'),'utf8'),'previous completed evidence','new planning must preserve the prior candidate');
    assert.deepEqual(result.parallel.jobs.filter(job=>job.taskId!=='source-tree-delivery').map(job=>job.taskId),['A','B']);
    const old=JSON.parse(await readFile(path.join(root,'.task-tree-runs/previous-parallel.json'),'utf8'));
    assert.equal(old.status,'failed','new planning must not retry or rewrite the old run');
    assert.deepEqual(old.jobs.map(job=>job.taskId),['old-A','old-B']);
  }
  assert.equal(counts.parent,['late','expand'].includes(mode)?2:1);
  // No product changes: reuse the failed review while execution keeps trying.
  // The test user explicitly cancels; production has no repair-count limit.
  assert.equal(counts.review,1);
  if(mode==='peer'){assert.ok(receivedQuestion&&receivedAnswer);assert.ok(counts.worker>=6&&counts.worker<=7);}
  else if(mode==='expand'){assert.equal(counts.worker,8);assert.equal(calls.length-counts.strategy-counts.source-counts.supervision,12);}
  else if(mode==='replan'){assert.equal(counts.review,1);assert.equal(counts.worker,4);}
  else {assert.equal(counts.worker,4);if(mode==='failed'){assert.ok(counts.repair>=3);assert.ok(stopRequested);}else{assert.equal(counts.repair,0);assert.equal(calls.length-counts.strategy-counts.source-counts.supervision,mode==='late'?8:7);}}
  assert.equal(result.review.verdict,verdict);
  if(mode==='expand'){
    for(const id of ['A.one','A.two'])assert.equal(await readFile(path.join(root,`${id}.txt`),'utf8'),id);
    assert.ok(result.events.some(event=>event.type==='worker/status'&&event.text.includes('继续拆分为 2 个任务')));
    assert.ok(result.parallel.jobs.some(job=>job.parentTaskId==='A'));
  }else assert.equal(await readFile(path.join(root,'A.txt'),'utf8'),'A');
  assert.equal(await readFile(path.join(root,'B.txt'),'utf8'),'B');
  if(verdict==='pass'){
    assert.ok(result.changedFiles.includes(mode==='expand'?'interface.txt':'A.txt'));assert.ok(result.changedFiles.includes('B.txt'));
  }else {assert.equal(result.status,'stopped');assert.equal(result.review.failureCategory,'review-interrupted');}
});
