import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator,splitDependencyProducers} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function signalled(promise){let timer;try{return await Promise.race([promise.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),5000);})]);}finally{clearTimeout(timer);}}

const product=file=>({path:file,mode:'update'});
test('split narrowing uses exact ownership and keeps ambiguous or whole-result contracts joined',()=>{
  const parent={deliverables:[product('alpha.txt'),product('beta.txt')]};
  const children=[{taskId:'a',deliverables:[product('alpha.txt')]},{taskId:'b',deliverables:[product('beta.txt')]}];
  const consumer={inputPaths:['alpha.txt','upstream.txt','public-data/']};
  assert.deepEqual(splitDependencyProducers(consumer,parent,children),['a'],'other upstream and public snapshot inputs do not widen the parent edge');
  assert.deepEqual(splitDependencyProducers({...consumer,dependencyReason:'只消费a接口'},parent,children),['a'],'a reason cannot override precise ownership');
  const all=['a','b'];
  for(const override of [{dependencyReason:'必须消费完整结果',inputPaths:[]},{deliveryRole:'source-tree-summary'},{inputPaths:[]},{inputPaths:['alpha.txt','beta.txt']},{inputPaths:['.']},{inputPaths:['alpha.txt/']}])
    assert.deepEqual(splitDependencyProducers({...consumer,...override},parent,children),all,JSON.stringify(override));
  for(const second of [{taskId:'b'}, {taskId:'b',deliverables:[product('alpha.txt')]}, {taskId:'b',deliverables:[product('alpha.txt/child')]}, {taskId:'b',deliverables:[product('beta/*')]}, {taskId:'b',deliverables:[{...product('beta.txt'),nodeIds:['N2']}]}, {taskId:'b',deliverables:[{path:'beta.txt',mode:'delete'}]}])
    assert.deepEqual(splitDependencyProducers(consumer,parent,[children[0],second]),all,JSON.stringify(second));
  assert.deepEqual(splitDependencyProducers(consumer,{},children),all);
  assert.deepEqual(splitDependencyProducers(consumer,{deliverables:[...parent.deliverables,product('alpha.txt/nested')]},children),all,'ambiguous parent prefix is not exact ownership');
  assert.deepEqual(splitDependencyProducers(consumer,parent,[{...children[0],deliverables:[product('alpha.txt'),product('alpha.txt/nested')]},children[1]]),all,'one child may still have directory coverage ambiguity');
  assert.deepEqual(splitDependencyProducers({inputPaths:['missing.txt']},parent,children),all);
  assert.deepEqual(splitDependencyProducers({inputPaths:['results/a.txt']},{deliverables:[product('results')]},children),all,'directory coverage is not exact file ownership');
  assert.deepEqual(splitDependencyProducers(consumer,{...parent,deliveryBaseline:[{kind:'directory'}]},children),all,'actual directory type stays conservative');
  assert.deepEqual(splitDependencyProducers({inputPaths:['Dockerfile']},{deliverables:[product('Dockerfile')]},[{taskId:'a',deliverables:[product('Dockerfile')]},children[1]]),['a'],'file extensions do not define ownership');
});

for(const {partial,append=false,nested=false} of [{partial:true},{partial:false},{partial:true,append:true},{partial:true,append:true,nested:true}])test(`a ${append?'newly appended':'planned'} consumer of ${partial?'one declared product':'the whole parent result'} waits only for its actual ${nested?'nested ':''}split producers`,{timeout:45000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'recursive-dependencies-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'recursive-dependencies-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 实际产物依赖决定递归前沿\n- Problem: 不让无关子分支阻挡真实消费者\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'public.txt'),'public snapshot');
  const aFinished=deferred(),bStarted=deferred(),releaseB=deferred(),releaseA=deferred(),consumerStarted=deferred(),upstreamMarked=deferred(),nestedStarted=deferred();
  let unrelatedTaskFile,unrelatedTaskContents;
  if(!append)releaseA.resolve();
  t.after(()=>{releaseB.resolve();releaseA.resolve();});const order=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];order.push(id);
      if(id==='parent'){
        await upstreamMarked.promise;
        const split=await options.toolHandler('task_tree_split_work',{reason:'两个实际最终文件可独立交付',jobs:[
          {taskId:'alpha',title:'交付A',instruction:'独立生成alpha.txt最终产品',writeSet:['alpha.txt'],deliverables:[{path:'alpha.txt',mode:'update'}],dependsOn:[]},
          {taskId:'beta',title:'交付B',instruction:'独立生成beta.txt最终产品',writeSet:['beta.txt'],deliverables:[{path:'beta.txt',mode:'update'}],dependsOn:[]}
        ]});assert.equal(split.hostCompletion.status,'completed');
      }else if(id==='parent.alpha'&&nested){
        await options.toolHandler('task_tree_split_work',{reason:'精确结果与独立元信息继续拆分',jobs:[
          {taskId:'product',title:'实际A产品',instruction:'实际写入alpha.txt产品',writeSet:['alpha.txt'],deliverables:[product('alpha.txt')],dependsOn:[]},
          {taskId:'metadata',title:'独立元信息',instruction:'独立写入meta.txt元信息',writeSet:['meta.txt'],deliverables:[product('meta.txt')],dependsOn:[]}
        ]});
      }else if(id==='parent.alpha'||id==='parent.alpha.product'){
        await bStarted.promise;await releaseA.promise;await writeFile(path.join(options.cwd,'alpha.txt'),'verified alpha');aFinished.resolve();
      }else if(id==='parent.beta'){
        bStarted.resolve();await releaseB.promise;await writeFile(path.join(options.cwd,'beta.txt'),'verified beta');
      }else if(id==='parent.alpha.metadata'){
        nestedStarted.resolve();
        await releaseB.promise;await writeFile(path.join(options.cwd,'meta.txt'),'verified metadata');
      }else if(id==='upstream'){
        for(const name of await readdir(path.join(root,'subtrees'))){
          if(!name.endsWith('.task.json'))continue;
          const file=path.join(root,'subtrees',name),task=JSON.parse(await readFile(file,'utf8'));
          if(task.taskId!=='upstream')continue;
          unrelatedTaskFile=file;unrelatedTaskContents=JSON.stringify({...task,unrelatedMarker:'preserve generated task customization'})+'\n';
          await writeFile(file,unrelatedTaskContents);
        }
        assert.ok(unrelatedTaskFile);upstreamMarked.resolve();
        await writeFile(path.join(options.cwd,'upstream.txt'),'verified upstream');
      }else if(id==='consumer'){
        assert.equal(await readFile(path.join(options.cwd,'alpha.txt'),'utf8'),'verified alpha');
        assert.equal(await readFile(path.join(options.cwd,'public.txt'),'utf8'),'public snapshot');
        assert.equal(await readFile(path.join(options.cwd,'upstream.txt'),'utf8'),'verified upstream');
        if(!partial)assert.equal(await readFile(path.join(options.cwd,'beta.txt'),'utf8'),'verified beta');
        consumerStarted.resolve();await writeFile(path.join(options.cwd,'consumer.txt'),'consumed verified products');
      }else assert.fail(`unexpected worker ${id}`);
      return {status:'completed',output:`${id}实际成果已保存`};
    },
    reviewTurn:async options=>{
      for(const [file,expected] of Object.entries({'alpha.txt':'verified alpha','beta.txt':'verified beta','consumer.txt':'consumed verified products'}))assert.equal(await readFile(path.join(options.cwd,file),'utf8'),expected);
      return {status:'completed',output:'{"verdict":"pass","reason":"全部真实产物与消费者结果已验证"}'};
    }
  });
  const consumer={taskId:'consumer',nodeId:'ROOT',instruction:partial?'读取alpha.txt生成自己的最终结果':'消费parent整体结果alpha.txt和beta.txt生成最终结果',
    ...(partial?{inputPaths:['alpha.txt','upstream.txt','public.txt']}:{dependencyReason:'需要完整父结果，不能在某个子结果缺失时消费'}),writeSet:['consumer.txt'],deliverables:[product('consumer.txt')],acceptanceCriteria:['使用真实上游文件保存消费者结果'],dependsOn:['parent','upstream']};
  const run=await coordinator.start([
    {taskId:'parent',nodeId:'ROOT',instruction:'生成两个独立最终产品alpha.txt和beta.txt',writeSet:['alpha.txt','beta.txt'],deliverables:[{path:'alpha.txt',mode:'update'},{path:'beta.txt',mode:'update'}],dependsOn:[]},
    {taskId:'upstream',nodeId:'ROOT',instruction:'独立生产其他上游输入upstream.txt',writeSet:['upstream.txt'],deliverables:[product('upstream.txt')],dependsOn:[]},
    ...(!append?[consumer]:[])
  ],{incremental:true,finalReviewOnly:true});
  const finish=coordinator.wait(run.id);
  if(append){await bStarted.promise;if(nested)await nestedStarted.promise;await coordinator.append(run.id,{jobs:[consumer],auditDependencies:true});
    assert.equal(order.includes('consumer'),false,'missing alpha must still prevent model admission');releaseA.resolve();}
  await aFinished.promise;
  const admitted=await signalled(consumerStarted.promise);
  const frontier=await coordinator.snapshot(run.id);const liveConsumer=frontier.jobs.find(job=>job.taskId==='consumer');const dependencies=liveConsumer.dependsOn;
  const task=JSON.parse(await readFile(path.join(root,liveConsumer.taskFile),'utf8'));const taskDependencies=task.dependsOn;
  const unrelatedContents=await readFile(unrelatedTaskFile,'utf8');
  releaseB.resolve();const done=await finish;await coordinator.drain();
  console.log(JSON.stringify({kind:'recursive-consumer-dependency',partial,append,nested,consumerBeforeUnrelatedBeta:admitted,dependsOn:dependencies,order}));
  assert.equal(admitted,partial,partial?'alpha-only consumer must not wait for unrelated beta sibling':'whole-parent consumer must still wait for every required child');
  assert.deepEqual(taskDependencies,dependencies,'persisted worker task must match the actual dependency frontier');
  assert.deepEqual(task.inputPaths,liveConsumer.inputPaths||[],'input contracts survive selective refresh');
  assert.deepEqual(task.acceptanceCriteria,liveConsumer.acceptanceCriteria,'acceptance contracts survive selective refresh');
  assert.equal(unrelatedContents,unrelatedTaskContents,'split staging does not rewrite unrelated task files');
  assert.equal(done.status,'accepted',done.error);
});
