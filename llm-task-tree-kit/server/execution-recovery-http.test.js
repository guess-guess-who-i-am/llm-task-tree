import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,rename} from 'node:fs/promises';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {gitCommand,createGitWorkspaceManager} from './parallel-worktree.js';
import {readRequestText} from './test-request-body.js';

// Legacy archives remain recoverable, but ordinary cleanup no longer creates them.
async function legacyArchive(root,sourcePath) {
  const entry=path.join(root,'备用/IDE分支/归档',path.basename(path.dirname(sourcePath))+'-'+path.basename(sourcePath));
  await mkdir(entry,{recursive:true});
  const workspacePath=path.join(entry,'内容');
  await gitCommand(root,['worktree','move',sourcePath,workspacePath]);
  await gitCommand(root,['worktree','lock','--reason','legacy fixture',workspacePath]);
  await writeFile(path.join(entry,'记录.json'),JSON.stringify({schema:'branch-reserve/v1',kind:'worktree',status:'retained',createdAt:new Date().toISOString(),sourcePath,workspacePath}));
  return workspacePath;
}

test('user-stopped IDE startup stays idle; explicit resume reuses the dirty workspace and completes final review',{timeout:60000},t=>exercise(t,false));
test('after restart an explicit resume runs final checking only, never the completed worker',{timeout:60000},t=>exercise(t,true));
test('failed final checking can resume the saved completed worker through the public route',{timeout:60000},t=>exercise(t,true,true));
test('explicit fresh resume keeps the stopped workspace and reads its full checkpoint through the public route',{timeout:60000},t=>exercise(t,false,false,true));
test('direct final-check recovery accepts and persists a host-declared dependency scope',{timeout:60000},t=>exercise(t,true,true,false,true));
test('manual post-restart final-check recovery retains the persisted dependency scope',{timeout:60000},t=>exercise(t,true,false,false,true));
test('typed continuation of a failed node reuses its dirty workspace instead of starting empty',{timeout:60000},t=>exercise(t,false,true,false,false,'failed'));
test('typed new requirements after a completed worker reuse its files and still execute the new request',{timeout:60000},t=>exercise(t,true,true,false,false,'failed'));
test('restart restores a validated pending delegation plan to the first resumed model request',{timeout:60000},t=>exercise(t,false,true,false,false,'pending-delegation'));
test('ordinary continuation of a stopped node reuses its dirty workspace',{timeout:60000},t=>exercise(t,false,false,false,false,'stopped'));
test('a typed message after project relocation resumes cold files and delivers through HTTP',{timeout:60000},t=>exercise(t,false,false,false,false,'moved'));
test('a missing previous workspace blocks continuation before a new worker or model request is created',{timeout:60000},t=>exercise(t,false,true,false,false,'missing'));
test('legacy artifacts replaced by an empty later run are discovered from node backups and reused through HTTP',{timeout:60000},t=>exercise(t,false,true,false,false,'legacy'));
test('archived legacy artifacts are found by their saved source receipt instead of being downloaded again',{timeout:60000},t=>exercise(t,false,true,false,false,'archive'));
test('stopped checking resumes its newer retained review candidate, reads worker and checker artifacts and never re-extracts',{timeout:60000},t=>exercise(t,true,false,false,false,'candidate'));
test('a typed continuation ignores retired apply candidates and publishes the real retained repairs through HTTP',{timeout:60000},t=>exercise(t,true,false,false,false,'candidate-invalidated'));
test('explicit resumeWorkspacePath accepts a same-repository managed archive candidate and preserves both stages',{timeout:60000},t=>exercise(t,true,false,false,false,'candidate-archive'));
test('explicit final-review-only resume bypasses a stale integration and never reruns execution',{timeout:60000},t=>exercise(t,true,false,false,false,'candidate-final-only'));
for(const kind of ['outside','missing','foreign','symlink'])
  test(`explicit resumeWorkspacePath rejects an unsafe ${kind} candidate before starting model work`,{timeout:60000},t=>exercise(t,true,false,false,false,'candidate-unsafe-'+kind));
test('service interruption automatically resumes the dirty worker and reaches final review',{timeout:60000},t=>exercise(t,false,false,false,false,'','running'));
test('service interruption automatically resumes final review without rerunning the completed worker',{timeout:60000},t=>exercise(t,true,false,false,false,'','running'));
test('restart completes an explicit stopping intent without issuing model requests',{timeout:60000},t=>exercise(t,false,false,false,false,'','stopping'));
test('interrupted task with missing checkpoint reports the gap without restarting from an empty project',{timeout:60000},t=>exercise(t,false,false,false,false,'missing','running'));
test('actual process loss resumes the same checkpoint and reaches review without a synthetic user turn',{timeout:60000},t=>exercise(t,false,false,false,false,'','crash'));
async function exercise(t,workerCompleted,failedReview=false,explicitFresh=false,explicitScope=false,followup='',automatic='') {
  const source=path.resolve(import.meta.dirname,'..');
  let root=await mkdtemp(path.join(os.tmpdir(),'ide-recovery-http-'));
  // Keep live CLI/plugin scratch files outside the project snapshot, as in the
  // real IDE. The relocation case intentionally moves its whole local fixture.
  const externalCodexHome=followup==='moved'?null:await mkdtemp(path.join(os.tmpdir(),'ide-recovery-codex-'));
  let codexHome=externalCodexHome||path.join(root,'codex');
  if(!externalCodexHome)await mkdir(codexHome);
  let child,workerPid,historicalArtifactPath,retainedCandidatePath,explicitCandidatePath;const bodies=[],providerErrors=[];
  let investigationReads=0,singleChoices=0,crashed=false;
  const firstRequest=Promise.withResolvers();
  const candidateCase=followup.startsWith('candidate'),unsafeCandidate=followup.startsWith('candidate-unsafe-');
  const provider=http.createServer(async(req,res)=>{
    try {
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);
      if(automatic==='crash'&&!crashed){firstRequest.resolve();return;}
      bodies.push(body);
      const checking=body.tools?.some(t=>t.function.name==='completion_review_submit');
      const choosing=body.tool_choice==='required'&&body.tools?.some(t=>t.function.name==='task_tree_continue_single');
      const investigating=body.tools?.some(t=>t.function.name==='task_tree_inspect_first')&&!body.tools?.some(t=>t.function.name==='exec_command');
      let message;
      if(investigating){
        investigationReads++;
        message={tool_calls:[{id:'resume-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:historicalArtifactPath?path.join(historicalArtifactPath,'partial.txt'):'partial.txt'})}}]};
      }
      else if(checking&&candidateCase&&!body.messages.some(m=>m.role==='tool'&&m.name==='completion_review_verify')) {
        assert.ok(!body.tools.some(t=>t.function.name==='exec_command'),'checker cannot repair retained artifacts');
        const program="import{readFile}from'node:fs/promises';if(await readFile('partial.txt','utf8')!=='已完成前半段'||await readFile('checker-extra.txt','utf8')!=='验收阶段额外保留成果'||await readFile('final.txt','utf8')!=='完成后半段')throw Error('lost stage artifact');console.log('both-stages-independently-verified');";
        message={tool_calls:[{id:'review-verify',type:'function',function:{name:'completion_review_verify',arguments:JSON.stringify({command:`${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(program)}`,testWorkspace:false,yieldMs:30000})}}]};
      }
      else if(checking){
        if(candidateCase){const receipt=JSON.parse(body.messages.findLast(m=>m.name==='completion_review_verify').content);assert.equal(receipt.exitCode,0,JSON.stringify(receipt));assert.match(receipt.stdout,/both-stages-independently-verified/);}
        message={tool_calls:[{id:'review-final',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify({verdict:'pass',reason:'真实文件保留前半段并完成后半段',evidence:['partial.txt与final.txt存在'],dependencyScope:{complete:false,files:[]}})}}]};
      }
      else if(choosing){
        singleChoices++;
        message={tool_calls:[{id:'resume-single',type:'function',function:{name:'task_tree_continue_single',arguments:JSON.stringify({category:'tiny_mechanical',scope:'已有partial.txt只补final.txt固定文本',evidence:['续接候选已保存前半段，本夹具只需写入一行固定后半段'],reason:'前半段已完成，只需续写一个文件',nextCheckpoint:'保留partial.txt并写入final.txt'})}}]};
      }
      else if(!body.messages.some(m=>m.role==='tool'&&m.name==='exec_command')) {
        if(followup){
          const serialized=JSON.stringify(body.messages);
          assert.ok(serialized.includes('保留已有产物，只补剩余内容'),'latest user requirement must reach the worker');
          assert.ok(serialized.includes('继续上一轮未合入工作区'),'host must disclose the reused checkpoint');
          if(followup==='pending-delegation'){
            assert.ok(serialized.includes('已保存但未完成的分工计划'),'saved delegation plan must reach the resumed model');
            assert.ok(serialized.includes('job-a')&&serialized.includes('job-b'),'durable jobs must reach the resumed model');
            assert.ok(serialized.includes('intake/required-source-a')&&serialized.includes('intake/required-source-b'),'input paths must survive the checkpoint-to-model handoff');
            assert.ok(serialized.includes(checkpoint.workerPath),'the plan must retain the original worker path');
            assert.doesNotMatch(serialized,/secret-private-prompt|tool-result-secret|reasoning-secret/,'transient model payloads must stay out of the resume context');
          }
          if(historicalArtifactPath){
            assert.ok(JSON.stringify(body.messages).includes('历史未合入候选'),'older artifacts must not disappear when a new run replaced the latest record');
            assert.ok(JSON.stringify(body.messages).includes(historicalArtifactPath),'the current source or archive path must reach the worker');
          }
        }else if(explicitFresh){
          assert.ok(JSON.stringify(body.messages).includes('从检查点继续'));
          assert.ok(!body.messages.some(m=>m.role==='assistant'&&m.content==='部分输出已保存'),'old assistant history stays on demand, not replayed');
        }else{
          assert.ok(JSON.stringify(body.messages).includes(automatic?'完成前后两部分':'继续验收已完成成果'));
          assert.ok(JSON.stringify(body.messages).includes('部分输出已保存'));
        }
        if(candidateCase)assert.ok(JSON.stringify(body.messages).includes(explicitCandidatePath||retainedCandidatePath),'host must disclose the newer candidate, not silently reuse stale worker');
        const check=candidateCase?"if(await readFile('checker-extra.txt','utf8')!=='验收阶段额外保留成果')throw Error('lost checking candidate');":historicalArtifactPath?`await writeFile('partial.txt',await readFile(${JSON.stringify(path.join(historicalArtifactPath,'partial.txt'))}));`:explicitFresh?"const c=JSON.parse(await readFile('.task-tree-runs/original-run.coordination-checkpoint.json','utf8'));if(c.previousThreadId!=='old-persisted-thread'||c.output!=='部分输出已保存')throw Error('lost recovery source');":'';
        message={tool_calls:[{id:'resume-write',type:'function',function:{name:'exec_command',arguments:JSON.stringify({command:`${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify("import{readFile,writeFile}from'node:fs/promises';"+check+"if(await readFile('partial.txt','utf8')!=='已完成前半段')throw Error('lost checkpoint');await writeFile('final.txt','完成后半段');console.log('resume-verified');")}`})}}]};
      }else message={content:'已保留前半段并接续完成'};
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
    }catch(error){if(!providerErrors.includes(error.message))providerErrors.push(error.message);res.writeHead(400);res.end(error.message);}
  });
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}
    if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
    await new Promise(r=>{provider.close(r);provider.closeAllConnections();});
    await rm(root,{recursive:true,force:true});
    if(externalCodexHome)await rm(externalCodexHome,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复验证\n- Problem: 完成前后两部分\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace=createDirectNodeWorkspace({projectRoot:root});
  const checkpoint=await workspace.prepare('original-run');
  if(followup==='pending-delegation') checkpoint.pendingDelegation={
    reason:'两个独立成果可并发处理', sharedContract:'共享接口：固定输出格式；失败只保留候选',
    acceptanceCriteria:['两个任务都写入各自结果并通过检查'], status:'failed', stage:'delegation-start', runId:'parallel-old',
    workspacePath:checkpoint.workerPath, retainedWorkspaces:[{workspacePath:checkpoint.workerPath,sourcePath:checkpoint.workerPath,role:'execution-worker'}],
    jobs:[
      {taskId:'job-a',nodeId:'ROOT',title:'独立成果 A',instruction:'完成成果 A 并写入 a.txt',inputPaths:['intake/required-source-a'],workEstimate:'约 10 分钟',writeSet:['a.txt'],dependsOn:[],deliverables:[{path:'a.txt',mode:'update',nodeIds:['ROOT']}],acceptanceCriteria:['a.txt 存在'],privatePrompt:'secret-private-prompt'},
      {taskId:'job-b',nodeId:'ROOT',title:'独立成果 B',instruction:'完成成果 B 并写入 b.txt',inputPaths:['intake/required-source-b'],workEstimate:'约 10 分钟',writeSet:['b.txt'],dependsOn:[],deliverables:[{path:'b.txt',mode:'update',nodeIds:['ROOT']}],acceptanceCriteria:['b.txt 存在']}
    ],
    error:{code:'DELEGATION_PREPARATION_FAILED',message:'上次准备失败',privateToolResult:'tool-result-secret',privateReasoning:'reasoning-secret'}
  };
  await writeFile(path.join(checkpoint.workerPath,'partial.txt'),'已完成前半段');
  if(workerCompleted)await writeFile(path.join(checkpoint.workerPath,'final.txt'),'完成后半段');
  if(candidateCase){
    const newer=await workspace.prepare('newer-checking-candidate');
    await writeFile(path.join(newer.workerPath,'partial.txt'),'已完成前半段');
    await writeFile(path.join(newer.workerPath,'checker-extra.txt'),'验收阶段额外保留成果');
    retainedCandidatePath=newer.workerPath;
    if(followup==='candidate-final-only'){
      await writeFile(path.join(newer.workerPath,'final.txt'),'完成后半段');
      await mkdir(checkpoint.integrationPath,{recursive:true});
      await writeFile(path.join(checkpoint.integrationPath,'partial.txt'),'旧整合工作区内容，不得覆盖');
    }
    if(followup==='candidate-archive'){
      explicitCandidatePath=await legacyArchive(root,newer.workerPath);
      assert.ok(explicitCandidatePath);assert.notEqual(explicitCandidatePath,newer.workerPath);
    }else if(unsafeCandidate){
      explicitCandidatePath=path.join(root,'备用/IDE分支/工作区','unsafe-candidate');
      if(followup.endsWith('outside')){explicitCandidatePath=path.join(root,'outside-candidate');await mkdir(explicitCandidatePath);}
      if(followup.endsWith('foreign')){await mkdir(explicitCandidatePath);await promisify(execFile)('git',['init','--quiet',explicitCandidatePath]);}
      if(followup.endsWith('symlink'))await symlink(newer.workerPath,explicitCandidatePath);
    }
  }
  if(followup==='missing')await rm(checkpoint.workerPath,{recursive:true,force:true});
  if(['legacy','archive'].includes(followup)){
    const previous=await workspace.prepare('older-artifacts');
    await writeFile(path.join(previous.workerPath,'partial.txt'),'已完成前半段');
    await rm(path.join(checkpoint.workerPath,'partial.txt'));
    historicalArtifactPath=previous.workerPath;
    if(followup==='archive'){
      historicalArtifactPath=await legacyArchive(root,previous.workerPath);
      assert.notEqual(historicalArtifactPath,previous.workerPath);
    }
    await mkdir(path.join(root,'.task-tree-dialogue-backups'),{recursive:true});
    await writeFile(path.join(root,'.task-tree-dialogue-backups','1000000000000-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-before-next-turn.json'),JSON.stringify({runs:[{
      id:'older-artifacts',treeId:'method',nodeId:'ROOT',status:'failed',checkpoint:previous
    }],conversations:[]}));
  }
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-direct-state/v2',runs:[{
    id:'original-run',projectRoot:root,treeId:'method',nodeId:'ROOT',conversationId:'original-conversation',status:(automatic==='crash'?'running':automatic)||(failedReview?'failed':'stopped'),threadId:explicitFresh?'old-persisted-thread':'',
    prompt:'完成前后两部分',messages:[{role:'user',content:'完成前后两部分'}],output:'部分输出已保存',checkpoint,workerCompleted,
    ...(candidateCase?{retainedWorkspaces:[{workspacePath:retainedCandidatePath,sourcePath:retainedCandidatePath,role:'review-candidate'},
      ...(followup==='candidate-invalidated'?[{workspacePath:path.join(root,'备用/IDE分支/工作区/apply-cancelled-input/integration'),role:'review-candidate'}]:[])],
      ...(followup==='candidate-invalidated'?{integrationTimings:[{role:'review-invalidated',candidateId:'apply-cancelled-input',phase:'during-review'}]}:{})}:{}),
    ...(!failedReview&&explicitScope?{reviewScopeFiles:['partial.txt','final.txt']}:{}),
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
  }],conversations:[]}));
  if(followup==='moved'){
    await createGitWorkspaceManager({projectRoot:root}).compactWorkspace(checkpoint.workerPath);
    const moved=root+'-moved';await rename(root,moved);root=moved;codexHome=path.join(root,'codex');
  }
  const launch=()=>spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
    PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),
    CODEX_HOME:codexHome,TASK_TREE_NO_OPEN:'1',MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,
    MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''
  },stdio:['ignore','pipe','pipe']});
  const ready=()=>new Promise((resolve,reject)=>{
    let log='',errors='';const timer=setTimeout(()=>reject(new Error('startup timeout '+errors)),10000);
    child.stderr.on('data',c=>errors+=c);child.stdout.on('data',c=>{log+=c;const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});
    child.once('error',reject);
  });
  child=launch();let base=await ready();
  if(automatic==='crash'){
    await firstRequest.promise;crashed=true;
    const lost=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await lost;
    child=launch();base=await ready();
  }
  if(automatic&&followup==='missing'){
    let failed;
    for(let i=0;i<300;i++){
      failed=(await fetch(base+'/api/codex/run/original-run').then(r=>r.json())).run;
      if(['failed','blocked'].includes(failed.status))break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(['failed','blocked'].includes(failed.status));assert.match(failed.error,/候选|工作区/);
    assert.equal(bodies.length,0);return;
  }
  if(automatic==='stopping'){
    await new Promise(resolve=>setTimeout(resolve,200));
    const stopped=await fetch(base+'/api/codex/run/original-run').then(r=>r.json());
    assert.equal(stopped.run.status,'stopped');assert.equal(bodies.length,0);return;
  }
  if(!automatic){
    await new Promise(resolve=>setTimeout(resolve,200));
    const original=await fetch(base+'/api/codex/run/original-run').then(r=>r.json());
    if(!failedReview&&!explicitFresh&&!followup)assert.equal(original.run.status,'stopped','restart retains checkpoints without automatic execution');
    assert.equal(bodies.length,0,'no task restarts without a user request');
    if(followup==='candidate-archive'){
      for(const invalidPath of [42,[], '   ']){
        const invalid=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
          progress:true,treeId:'method',nodeId:'ROOT',resumeRunId:'original-run',prompt:'保留已有产物，只补剩余内容',resumeWorkspacePath:invalidPath
        })});
        assert.equal(invalid.status,400,await invalid.text());
        assert.equal(bodies.length,0,'invalid candidate input must not create redundant model work');
      }
    }
    if(explicitScope){
      const invalid=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
        progress:true,treeId:'method',nodeId:'ROOT',resumeRunId:'original-run',prompt:'继续验收已完成成果',reviewScopeFiles:'invalid'
      })});
      assert.equal(invalid.status,400,await invalid.text());
    }
    // Invalid resume guidance must fail before replacing the original owner or spending a model turn.
    if(!followup){
      const invalid=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
        progress:true,treeId:'method',nodeId:'ROOT',resumeRunId:'original-run',prompt:'继续',resumeGuidance:[{taskId:'missing',clientMessageId:'bad',content:'指导'}]
      })});
      assert.equal(invalid.status,400,await invalid.text());assert.equal(bodies.length,0);
      const retained=await fetch(base+'/api/codex/run/original-run').then(r=>r.json());
      assert.equal(retained.run.id,'original-run');
    }
    const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
      progress:true,treeId:'method',nodeId:'ROOT',...(!followup||followup==='candidate-final-only'?{resumeRunId:'original-run'}:{}),prompt:followup?'保留已有产物，只补剩余内容':'继续验收已完成成果',...(explicitFresh?{fresh:true}:{}),
      ...(explicitScope?{reviewScopeFiles:['partial.txt','final.txt']}:{}),
      ...(explicitCandidatePath?{resumeWorkspacePath:explicitCandidatePath}:{})
    })});
    if(followup==='missing'||unsafeCandidate){
      assert.equal(response.status,202,await response.text());
      let rejected;
      for(let i=0;i<300;i++){
        const snapshot=await(await fetch(base+'/api/codex/run/original-run')).json();
        if(['failed','blocked'].includes(snapshot.run?.status)){rejected=snapshot.run;break;}
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.ok(rejected,'accepted preparation must report its precise failure instead of hanging');
      assert.match(rejected.error,/候选|工作区/);
      assert.equal(bodies.length,0,'missing checkpoint must not launch redundant model work');
      const saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
      assert.equal(saved.runs[0].id,'original-run');
      assert.equal(saved.runs[0].checkpoint.workerPath,checkpoint.workerPath);
      return;
    }
    const accepted=await response.json();
    assert.equal(response.status,202,JSON.stringify(accepted));
    if(workerCompleted&&!followup)assert.equal(accepted.workerCompleted,true,'durable acceptance must retain completed-worker state even before review starts');
  }
  let run;
  for(let i=0;i<1200;i++) {
    const response=await fetch(base+'/api/codex/run/original-run');const body=await response.json();run=body.run;
    workerPid=run?.timing?.workerPid||workerPid;
    if(providerErrors.length)break;
    if(run&&['completed','failed','stopped'].includes(run.status))break;
    await new Promise(r=>setTimeout(r,25));
  }
  assert.equal(run?.status,'completed',JSON.stringify({error:run?.error,phase:run?.phase,activity:run?.activity,output:run?.output?.slice(-1600),requests:bodies.length,providerErrors}));
  assert.equal(run.id,'original-run');assert.equal(run.review.verdict,'pass');
  assert.equal(await readFile(path.join(root,'partial.txt'),'utf8'),'已完成前半段');
  assert.equal(await readFile(path.join(root,'final.txt'),'utf8'),'完成后半段');
  assert.equal(bodies.filter(b=>b.tools?.some(t=>t.function.name==='completion_review_submit')).length,candidateCase?2:1);
  // Model fixtures honor the current investigation/selection gates. Count
  // those separately while keeping execution and final-review counts strict.
  assert.ok(investigationReads<=1,'continuation must not repeat its business read');
  assert.ok(singleChoices<=1,'continuation must not repeat execution selection');
  assert.equal(bodies.length,(followup==='candidate-final-only'?2:candidateCase?4:workerCompleted&&!followup?1:3)+investigationReads+singleChoices);
  if(!workerCompleted&&!candidateCase) {
    assert.equal(bodies.filter(b=>b.messages.some(m=>m.name==='exec_command')).length,1,
      'the resumed worker must still receive exactly one command receipt before final review');
  }
  if(candidateCase){
    assert.equal(await readFile(path.join(root,'checker-extra.txt'),'utf8'),'验收阶段额外保留成果');
    // Both stages have been verified in the accepted project above. Successful
    // continuation may now delete its obsolete worker rather than archive it.
    assert.equal(bodies.filter(b=>b.messages.some(m=>m.name==='exec_command')).length,followup==='candidate-final-only'?0:1,'final-review-only must never rerun execution');
    if(followup==='candidate-final-only')assert.equal(await readFile(path.join(checkpoint.integrationPath,'partial.txt'),'utf8'),'旧整合工作区内容，不得覆盖');
  }
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
  if(followup==='candidate-invalidated')assert.ok(!saved.runs[0].retainedWorkspaces.some(entry=>entry.workspacePath.includes('apply-cancelled-input')),
    'the retired receipt must not be advertised again after a successful resume');
  if(explicitScope){
    assert.deepEqual(saved.runs[0].reviewScopeFiles,['partial.txt','final.txt']);
    assert.deepEqual(run.reviewScopeFiles,['partial.txt','final.txt']);
    const checking=bodies.find(b=>b.tools?.some(t=>t.function.name==='completion_review_submit'));
    assert.ok(!checking.tools.find(t=>t.function.name==='completion_review_submit').function.parameters.required.includes('dependencyScope'));
  }
  assert.equal(saved.runs[0].recoveryPending,false);
  if(automatic)assert.deepEqual(saved.conversations[0].messages.filter(m=>m.role==='user').map(m=>m.content),['完成前后两部分'],'automatic recovery must not invent another user message');
  assert.ok(saved.conversations[0].messages.some(m=>m.content.startsWith('部分输出已保存')));
  assert.ok(!JSON.stringify(saved).includes('resume-write'));
}
