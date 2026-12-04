import test from 'node:test';
import assert from 'node:assert/strict';
import {inferParallelDependencies,auditPlannerDependencies,validateParallelJobs} from './codex-coordinator.js';

const producer={taskId:'final-delivery',nodeId:'ROOT',title:'整合最终交付',instruction:'完成最终报告',deliverables:[{path:'docs/final.md',mode:'update'}],dependsOn:[]};

const job=(taskId,inputPaths,outputs,dependsOn=[])=>({taskId,nodeId:'ROOT',instruction:`完成${taskId}`,inputPaths,
  deliverables:outputs.map(path=>({path,mode:'update'})),dependsOn});

test('shared read/write contracts do not manufacture mutual prerequisite edges',()=>{
  const input=[job('a',['contract.md'],['contract.md','a.py']),job('b',['contract.md'],['contract.md','b.py'])];
  assert.deepEqual(inferParallelDependencies(input).jobs.map(j=>j.dependsOn),[[],[]]);
  assert.equal(validateParallelJobs(input).length,2);
  assert.deepEqual(inferParallelDependencies([{...input[1],dependsOn:['a']}],{existingJobs:[input[0]]}).jobs[0].dependsOn,['a'],
    'an explicitly requested new version is still a prerequisite');
});

test('aggregate successor directories cannot become producers of their own upstream fragments',()=>{
  const input=[job('fragment',['inputs'],['inputs/a.json']),job('other',[],['inputs/b.json']),
    job('final',['inputs/a.json','inputs/b.json'],['inputs'],['fragment','other'])];
  for(const ordered of [input,[...input].reverse()]){
    const jobs=inferParallelDependencies(ordered).jobs;
    assert.deepEqual(jobs.find(j=>j.taskId==='fragment').dependsOn,['other']);
    assert.deepEqual(jobs.find(j=>j.taskId==='other').dependsOn,[]);
    assert.equal(validateParallelJobs(ordered).length,3);
  }
});

test('same scheduling identity in existing snapshots never creates a self edge',()=>{
  const original=job('final',['inputs/a.json'],['final.md']);
  assert.deepEqual(inferParallelDependencies([original],{existingJobs:[job('final',[],['inputs'])]}).jobs[0].dependsOn,[]);
});

test('directory reads still wait for every distinct missing child producer',()=>{
  const input=[job('a',[],['inputs/a.json']),job('b',[],['inputs/b.json']),job('reader',['inputs'],['report.md'])];
  assert.deepEqual(inferParallelDependencies(input).jobs[2].dependsOn,['a','b']);
  assert.throws(()=>validateParallelJobs([
    job('a',['b.txt'],['a.txt']),job('b',['a.txt'],['b.txt'],['a'])
  ]),/循环/,'a declared successor with an exact contradictory input remains a real cycle');
});

test('sending a result to its consumer does not make that consumer a prerequisite',()=>{
  const maintenance={taskId:'postflight-maintenance-repair',nodeId:'ROOT',instruction:'不要等待实施两支完工。把结果及真实证据路径直接发消费者final-delivery供其继续，不要求协调者轮询。',dependsOn:[]};
  const inferred=inferParallelDependencies([maintenance],{existingJobs:[producer]});
  assert.deepEqual(inferred.jobs[0].dependsOn,[]);
  assert.deepEqual(inferred.repairs,[]);
});

test('dependency removal instructions and reports to consumers do not create prerequisite edges',()=>{
  const maintenance={taskId:'postflight-maintenance-repair',nodeId:'ROOT',instruction:'处理当前维护',dependsOn:[]};
  const unblock={taskId:'maintenance-scheduling-unblock',nodeId:'ROOT',instruction:'将原postflight-maintenance-repair依赖final-delivery移除。把精确限制及所需最小宿主改动直接报告消费者final-delivery和原维护任务。',dependsOn:[]};
  assert.deepEqual(inferParallelDependencies([unblock],{existingJobs:[producer,maintenance]}).jobs[0].dependsOn,[]);
});

test('task names, ordinals and consuming words alone cannot infer or justify dependency direction',()=>{
  const consumer={taskId:'report',nodeId:'ROOT',instruction:'基于任务1和final-delivery的发现写报告',dependsOn:[]};
  assert.deepEqual(inferParallelDependencies([producer,consumer]).jobs[1].dependsOn,[]);
  const audited=auditPlannerDependencies([producer,{...consumer,dependsOn:['final-delivery']}]);
  assert.deepEqual(audited.jobs[1].dependsOn,[]);
  assert.deepEqual(audited.removed.map(item=>[item.taskId,item.dependencyId]),[['report','final-delivery']]);
});

test('auditing rejects prose-only edges against existing tasks as well as same-plan producers',()=>{
  const consumer={taskId:'repair',nodeId:'ROOT',instruction:'把结果直接发消费者final-delivery供其继续',dependsOn:['final-delivery']};
  assert.deepEqual(auditPlannerDependencies([producer,consumer]).jobs[1].dependsOn,[]);
  assert.deepEqual(auditPlannerDependencies([consumer],{existingJobs:[producer]}).jobs[0].dependsOn,[]);
  const structured={...consumer,inputPaths:['docs/final.md']};
  assert.deepEqual(auditPlannerDependencies([structured],{existingJobs:[producer]}).jobs[0].dependsOn,['final-delivery']);
});

test('declared missing artifact consumption infers the producer and survives auditing',()=>{
  const consumer={taskId:'report',nodeId:'ROOT',instruction:'生成用户入口',inputPaths:['docs/final.md'],dependsOn:[]};
  const inferred=inferParallelDependencies([producer,consumer]);
  assert.deepEqual(inferred.jobs[1].dependsOn,['final-delivery']);
  assert.deepEqual(auditPlannerDependencies(inferred.jobs).jobs[1].dependsOn,['final-delivery']);
});

test('an available consumed artifact does not create a dependency on its future update',()=>{
  const consumer={taskId:'report',nodeId:'ROOT',instruction:'读取现有最终报告',inputPaths:['docs/final.md'],dependsOn:[]};
  assert.deepEqual(inferParallelDependencies([producer,consumer],{availableInputPaths:['docs/final.md']}).jobs[1].dependsOn,[]);
  const directoryProducer={...producer,deliverables:[{path:'docs',mode:'update'}]};
  assert.deepEqual(inferParallelDependencies([directoryProducer,consumer],{availableInputPaths:['docs']}).jobs[1].dependsOn,['final-delivery'],'an existing parent directory does not prove the newly consumed file exists');
});

test('non-file dependencies require an explicit reason, and deleted outputs are not inputs',()=>{
  const consumer={taskId:'report',nodeId:'ROOT',instruction:'核对真实服务响应',dependsOn:['final-delivery'],dependencyReason:'需要上游启动的真实服务进行端到端请求'};
  assert.deepEqual(auditPlannerDependencies([producer,consumer]).jobs[1].dependsOn,['final-delivery']);
  const deleted={...producer,deliverables:[{path:'docs/final.md',mode:'delete'}]};
  assert.deepEqual(inferParallelDependencies([deleted,{...consumer,dependsOn:[],inputPaths:['docs/final.md']}]).jobs[1].dependsOn,[]);
});

test('structured paths normalize separators and preserve validation of genuine dependency cycles',()=>{
  const consumer={taskId:'report',nodeId:'ROOT',instruction:'读取规范化路径',inputPaths:['./docs\\final.md'],dependsOn:[]};
  assert.deepEqual(inferParallelDependencies([producer,consumer]).jobs[1].dependsOn,['final-delivery']);
  assert.throws(()=>validateParallelJobs([
    {taskId:'a',nodeId:'ROOT',instruction:'生成A',inputPaths:['b.txt'],deliverables:[{path:'a.txt',mode:'update'}]},
    {taskId:'b',nodeId:'ROOT',instruction:'生成B',inputPaths:['a.txt'],deliverables:[{path:'b.txt',mode:'update'}]}
  ]),/环|cycle|循环/i);
});


test('an existing broad source directory does not consume unrelated future children',()=>{
  const input=[job('reader',['src'],['report.md']),job('future',[],['src/future-ui.js'])];
  assert.deepEqual(inferParallelDependencies(input,{availableInputPaths:['src','src/current.js']}).jobs[0].dependsOn,[]);
  assert.deepEqual(inferParallelDependencies([{...input[0],dependsOn:['future']},input[1]],{availableInputPaths:['src']}).jobs[0].dependsOn,['future'],'declared new-version dependencies remain authoritative');
  assert.deepEqual(inferParallelDependencies([{...input[0],inputPaths:['src/future-ui.js']},input[1]],{availableInputPaths:['src']}).jobs[0].dependsOn,['future'],'a specific missing new file still requires its producer');
});

test('auditing requires evidence for each edge instead of a broad directory or shared reason',()=>{
  const a=job('a',[],['src/a.js']),b=job('b',[],['src/b.js']);
  const reader={...job('reader',['src/a.js'],['report.md'],['a','b']),dependencyReason:'只消费a接口'};
  assert.deepEqual(auditPlannerDependencies([a,b,reader]).jobs[2].dependsOn,['a']);
  const broad={...reader,inputPaths:['src'],dependencyReason:'读取已有源码，不消费任何新版'};
  assert.deepEqual(auditPlannerDependencies([a,b,broad],{availableInputPaths:['src']}).jobs[2].dependsOn,[]);
  const missing={...broad,dependencyReason:''};
  assert.deepEqual(auditPlannerDependencies([a,b,missing]).jobs[2].dependsOn,['a','b'],'a missing complete directory can still consume every child');
  const service={...reader,inputPaths:[],dependencyReason:'需要真实服务才能请求'};
  assert.deepEqual(auditPlannerDependencies([a,b,service]).jobs[2].dependsOn,[],'a generic reason cannot establish multiple non-file edges');
  assert.deepEqual(auditPlannerDependencies([a,b,{...service,dependencyReason:'需要 a 的服务'}]).jobs[2].dependsOn,['a']);
});


test('auditing preserves a named new artifact version even inside an available broad source directory',()=>{
  const source=job('source',[],['src/interface.js']);
  const consumer={...job('consumer',['src'],['report.md'],['source']),dependencyReason:'必须消费 source 交付的 src/interface.js 新版接口'};
  assert.deepEqual(auditPlannerDependencies([source,consumer],{availableInputPaths:['src']}).jobs[1].dependsOn,['source']);
});

test('a per-task service or version reason remains valid alongside unrelated snapshot inputs',()=>{
  const service=job('service',[],['src/interface.js']);
  for(const [inputPaths,dependencyReason] of [
    [['fixtures/request.json'],'必须等待 service 启动真实服务，再执行端到端请求'],
    [['fixtures/request.json'],'必须等待service启动真实服务，再执行端到端请求'],
    [['src'],'必须等待 service 完成本轮新版接口，旧接口不能用于此验收']
  ]){
    const consumer={...job('consumer',inputPaths,['report.md'],['service']),dependencyReason};
    assert.deepEqual(auditPlannerDependencies([service,consumer],{availableInputPaths:['src','fixtures/request.json']}).jobs[1].dependsOn,['service']);
  }
});

test('declared directory consumers retain uniquely named upstream results in the actual instructions',()=>{
  const a=job('interior-delivery.production-corpus-gallery',[],['collected/inner-pages/logic/corpus.json']);
  const b=job('interior-delivery.logic-recommendation-handoff',[],['collected/advisor/engine.mjs']);
  const reader={...job('final',['collected/inner-pages','collected/advisor'],['entry.html'],[a.taskId,b.taskId]),
    instruction:'消费production-corpus-gallery与logic-recommendation-handoff实际成果，完成跨包接线。',
    dependencyReason:'需要上游本轮实际输出才能接线'};
  const options={availableInputPaths:['collected/inner-pages','collected/advisor']};
  assert.deepEqual(auditPlannerDependencies([a,b,reader],options).jobs[2].dependsOn,[a.taskId,b.taskId]);
  assert.deepEqual(auditPlannerDependencies([reader],{...options,existingJobs:[a,b]}).jobs[0].dependsOn,[a.taskId,b.taskId]);
});

test('short task references must be unique and path-supported to preserve a broad-directory edge',()=>{
  const a=job('first.build',[],['src/a.js']),b=job('second.build',[],['src/b.js']);
  const reader={...job('reader',['src'],['report.md'],[a.taskId,b.taskId]),instruction:'消费build实际成果'};
  const options={availableInputPaths:['src']};
  assert.deepEqual(auditPlannerDependencies([a,b,reader],options).jobs[2].dependsOn,[]);
  assert.deepEqual(auditPlannerDependencies([a,b,{...reader,instruction:'消费first.build实际成果'}],options).jobs[2].dependsOn,[a.taskId]);
  assert.deepEqual(auditPlannerDependencies([a,{...reader,dependsOn:[a.taskId],inputPaths:['other'],instruction:'向first.build报告结果'}],options).jobs[1].dependsOn,[]);
  assert.deepEqual(auditPlannerDependencies([a,{...reader,dependsOn:[a.taskId],instruction:'消费rebuild实际成果'}],options).jobs[1].dependsOn,[]);
});
