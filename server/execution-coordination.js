import {normalizeVerificationCommands,verifyWorkerBeforeDelivery} from './worker-verification.js';
import {createHash} from 'node:crypto';
import {mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {parseTreeNodeFields} from './tree-quality.js';
import {BLOCKER_GUIDANCE} from './delivery-guidance.js';

// Shared by the independent Planner and the in-turn delegation tool. Old saved
// plans without these optional fields keep working; writeSet remains advisory.
// Simulate dependency completion, not task durations. A shared-input producer
// may unlock a later parallel wave; a pure chain does not justify delegation.
export function hasParallelFrontier(jobs, completedTaskIds = new Set(), {existingJobs=[]}={}) {
  const done = new Set(completedTaskIds), proposed = new Set(jobs.map(job=>job.taskId));
  const known = new Map([...existingJobs,...jobs].map(job=>[job.taskId,job]));
  const pending = new Map();
  const include = id => {
    if(done.has(id)||pending.has(id)||!known.has(id))return;
    const job=known.get(id);pending.set(id,job);
    for(const dependency of job.dependsOn||[])include(dependency);
  };
  for(const job of jobs)include(job.taskId);
  while (pending.size) {
    const ready = [...pending.values()].filter(job => (job.dependsOn || []).every(id => done.has(id)));
    // Count only a frontier involving new work, not unrelated existing siblings.
    if (ready.length > 1 && ready.some(job=>proposed.has(job.taskId))) return true;
    if (!ready.length) return false;
    for(const job of ready){done.add(job.taskId);pending.delete(job.taskId);}
  }
  return false;
}

export const GOAL_COVERAGE_PROPERTY={type:'array',description:'把用户实际目标映射到交付该能力的taskId；是责任分配，不是已完成证据。',items:{type:'object',additionalProperties:false,required:['goal','taskIds'],properties:{goal:{type:'string',minLength:1},taskIds:{type:'array',minItems:1,items:{type:'string',minLength:1}}}}};
export function normalizeGoalCoverage(coverage,jobs){
 if(coverage===undefined)return [];
 const ids=new Set(jobs.map(job=>job.taskId));
 if(!Array.isArray(coverage))throw new Error('coverage 必须是目标与taskIds的数组');
 return coverage.map(item=>{
  if(typeof item?.goal!=='string'||!item.goal.trim()||!Array.isArray(item.taskIds)||!item.taskIds.length||item.taskIds.some(id=>!ids.has(id)))throw new Error('coverage 必须映射到本次实际交付任务taskId，不能指向未分配任务');
  return {goal:item.goal.trim(),taskIds:[...new Set(item.taskIds)]};
 });
}

export const JOB_DELIVERY_PROPERTIES = {
  behaviorContract:{type:'object',additionalProperties:false,description:'区分用户需要保留的业务行为与本轮明确替换的旧实现；不把旧选择器、类名或内部结构自动升级成用户需求。',properties:{
    preserve:{type:'array',items:{type:'string',minLength:1},description:'本轮仍须成立的用户可观察行为'},
    replace:{type:'array',items:{type:'string',minLength:1},description:'本轮明确替换的旧结构或做法；相应旧测试应验证新行为，不修回旧实现'}
  }},
  inputPaths:{type:'array',items:{type:'string',minLength:1},description:'执行必需的项目内输入文件或目录；宿主自动交接来源项目中已存在的明确路径（包括Git忽略资料），无需另行登记。只有当前分支、已有快照和明确来源均缺失才阻塞；需生成的新输入由生产任务负责。不要填写凭据或整个项目。'},
  deliverables: {type:'array',description:'可选的成果位置：文件、目录或树节点，宿主自动识别类型；不是写权限限制，不要求为了清单重排已有成果。只读论证可省略；最终仍按任务目标和验收条件检查真实成果。',items:{
    type:'object',additionalProperties:false,required:['path','mode'],properties:{
      path:{type:'string',minLength:1,description:'实际文件或目录路径，不用通配符；树节点必须给实际所属树文件。目录按其中的真实内容检查，无需逐个列出文件'},
      mode:{type:'string',enum:['update','present','delete'],description:'update要求内容真实变化（目录包含新增、修改、删除或改名）；present只要求存在，允许本来已满足；delete要求路径已删除。不要给本已满足的成果强加更新要求'},
      nodeIds:{type:'array',items:{type:'string',minLength:1},description:'仅实际Markdown任务树文件可给节点ID；代码/测试/普通资料文件不要带nodeIds，树维护另列真实树路径；不要写宿主生成的执行节点ID'}
    }
  }},
  acceptanceCriteria:{type:'array',items:{type:'string',minLength:1},description:'完成依据，写可观察的行为和质量要求；最后检查逐项核对，不等同文件存在'}
};

export const normalizedTaskScope=value=>String(value||'').normalize('NFKC').replace(/\s+/g,'').toLowerCase();
const placeholder=value=>/^(?:none|null|undefined|n\/?a|noop|no-op|无|无任务|无需执行|待填写|占位|tbd|todo|<[^>]*填写[^>]*>)?[.!。！]*$/i.test(String(value||'').trim());
export function assertMeaningfulTask(job){
  if(placeholder(job.instruction)||job.acceptanceCriteria?.some(placeholder))throw Object.assign(
    new Error('不能创建空任务或占位验收条件；请给出真实剩余成果与可观察验收，不需要执行则不要分工'),{code:'SPLIT_EMPTY_TASK'});
}
export function assertDistinctTaskScopes(jobs,parentInstructions=[]){
  const seen=new Set(),parents=new Set(parentInstructions.filter(Boolean).map(normalizedTaskScope));
  for(const job of jobs){
    assertMeaningfulTask(job);
    const instruction=normalizedTaskScope(job.instruction);
    const scope=JSON.stringify([instruction,job.nodeId||'',(job.writeSet||[]).slice().sort()]);
    if(seen.has(scope)||parents.has(instruction))throw Object.assign(
      new Error('不能重复分配相同范围或原样转派祖先任务；请明确不同的剩余交付物'),{code:'SPLIT_DUPLICATE_SCOPE'});
    seen.add(scope);
  }
}

export function normalizeDeliveryContract(job) {
  let behaviorContract;
  if(job.behaviorContract!==undefined){
    if(!job.behaviorContract||typeof job.behaviorContract!=='object'||Array.isArray(job.behaviorContract))throw new Error('behaviorContract 必须是业务行为与替换实现对象');
    behaviorContract={};
    for(const key of ['preserve','replace'])if(job.behaviorContract[key]!==undefined){
      const values=job.behaviorContract[key];
      if(!Array.isArray(values)||values.some(value=>typeof value!=='string'||!value.trim()))throw new Error(`behaviorContract.${key} 必须是非空说明字符串数组`);
      behaviorContract[key]=[...new Set(values.map(value=>value.trim()))];
    }
  }
  if(job.inputPaths!==undefined&&(!Array.isArray(job.inputPaths)||job.inputPaths.some(item=>typeof item!=='string'||!item.trim())))throw new Error('inputPaths 必须是非空路径字符串数组');
  if(job.deliverables!==undefined&&!Array.isArray(job.deliverables))throw new Error('deliverables 必须是数组');
  if(job.acceptanceCriteria!==undefined&&!Array.isArray(job.acceptanceCriteria))throw new Error('acceptanceCriteria 必须是数组');
  const deliverables=(job.deliverables||[]).map(item=>{
    if(!item||typeof item.path!=='string'||!item.path.trim()||!['update','present','delete'].includes(item.mode))throw new Error('交付物需要实际 path 和 update/present/delete mode');
    if(item.nodeIds!==undefined&&(!Array.isArray(item.nodeIds)||item.nodeIds.some(id=>typeof id!=='string'||!id.trim())))throw new Error('交付物 nodeIds 必须是非空字符串数组');
    if(item.nodeIds?.length&&!isTreePath(item.path.trim()))throw Object.assign(
      new Error(`交付条件错误：${item.path}不是Markdown任务树，不能附带nodeIds。请把文件交付与树节点交付分开，节点条件填写实际所属树文件；保留两项要求，不要删除验收条件。`),
      {code:'DELIVERY_CONTRACT_INVALID',stage:'delivery-contract'});
    return {path:item.path.trim(),mode:item.mode,...(item.nodeIds?.length?{nodeIds:[...new Set(item.nodeIds.map(id=>id.trim()))]}:{})};
  });
  const acceptanceCriteria=(job.acceptanceCriteria||[]).map(item=>{
    if(typeof item!=='string'||!item.trim())throw new Error('验收条件必须是非空字符串');
    if(placeholder(item))throw Object.assign(new Error('验收条件不能是空任务或占位内容'),{code:'SPLIT_EMPTY_TASK'});
    return item.trim();
  });
  return {deliverables,acceptanceCriteria,...(behaviorContract?{behaviorContract}:{}),...(job.inputPaths?{inputPaths:[...new Set(job.inputPaths.map(item=>item.trim()))]}:{})};
}

const digest=value=>createHash('sha256').update(value).digest('hex');
const isTreePath=file=>/\.(md|markdown)$/i.test(file);
const isTaskTreeDocument=(file,markdown)=>isTreePath(file)
  &&/^# GraphState\s*$/m.test(String(markdown||''))
  &&/^# Edges\s*$/m.test(String(markdown||''))
  &&parseTreeNodeFields(markdown).length>0;
// Tree obligations can be misplaced on any file, including ordinary Markdown
// reports. Expose the validated repair tool wherever node IDs are declared;
// the handler alone decides whether a move is valid.
export const needsDeliveryContractRepair=job=>(job.deliverables||[]).some(item=>item.nodeIds?.length);
const execute=promisify(execFile);
function deliveryFile(root,file,projectRoot=root){
  const declared=path.resolve(root,file),relative=path.relative(path.resolve(projectRoot),declared);
  const internal=path.isAbsolute(file)&&relative!==''&&!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative);
  return internal?path.resolve(root,relative):declared;
}

// Failure-only reporting: ordinary completion has no extra model submission.
export const DELIVERY_BLOCKER_TOOL={type:'function',function:{
  name:'task_tree_delivery_blocked',
  description:'仅在实际调查后证实无法完成本分支时提交阻碍。局部分工冻结/禁止改动首个失败处等限制选择 delegation-constraint，填写constraint及requestedChange，交回制定分工的上层协调，不把局部限制当用户缺授权。用户明确禁止或真实外部输入/服务缺失选择external-dependency。工具不可用选择runtime-capability并列blockedTools；阶段临时隐藏不是权限故障。缺产物、尚未测试或普通未完成应继续补齐。'+BLOCKER_GUIDANCE,
  parameters:{type:'object',additionalProperties:false,required:['kind','reason','evidence'],properties:{
    kind:{type:'string',enum:['external-dependency','runtime-capability','delegation-constraint']},
    constraint:{type:'string',minLength:1,description:'delegation-constraint必填：导致无法修复的具体分工限制及来源；不能把用户明确约束归为可取消的局部限制'},
    requestedChange:{type:'string',minLength:1,description:'delegation-constraint必填：请求上层核对并调整的范围以及下一项可验证修复；保持用户目标、预算和真实验收'},
    recovery:{type:'object',additionalProperties:false,required:['condition','action'],description:'external-dependency必填：把真实缺失条件交接为可执行的恢复动作；代码能自行修复的继续修，不请求用户提供内部技术术语，不扩大权限或伪造输入。',properties:{
      condition:{type:'string',minLength:1,description:'恢复时要实际核对的外部条件；条件未变化不能宣称恢复成功'},
      action:{type:'string',minLength:1,description:'谁能做什么来补齐条件，用大白话说明最小动作；确实无已知恢复途径时明确说明，不编造可行步骤'}
    }},
    blockedTools:{type:'array',minItems:1,items:{type:'string',enum:['exec_command','command_session','web_search','web_search_batch','fetch_url','download_file','read_file','read_document','task_tree_node','task_tree_write']},description:'runtime-capability 必填，列宿主执行能力的准确工具名；已注册工具必须有实际失败回执，不能用不存在的 write_file 等别名证明无法落盘'},
    reason:{type:'string',minLength:1,description:'确实不能完成的具体原因，不是当前还没完成的描述'},
    evidence:{type:'array',minItems:1,items:{type:'string',minLength:1},description:'已实际调查、尝试及其结果，引用真实回执或证据文件；不要编造'}
  }}
}};

export const DELIVERY_REPAIR_TOOL={type:'function',function:{
  name:'task_tree_repair_delivery_contract',
  description:'仅修复交付清单中误附在代码或普通Markdown报告上的nodeIds：先确认节点实际所在任务树，再提交两个路径。宿主验证任务树、节点与Git基线，保留文件和树更新要求；存在唯一尚未启动且依赖本支的指定来源树汇总者时，树更新交给它负责，避免上游等待下游。不能删除验收条件或伪造节点；正常缺文件、缺测试不使用。',
  parameters:{type:'object',additionalProperties:false,required:['sourcePath','treePath'],properties:{
    sourcePath:{type:'string',minLength:1,description:'交付清单中被错误附加nodeIds的代码或普通Markdown报告路径'},
    treePath:{type:'string',minLength:1,description:'已读取确认包含这些节点的实际Markdown任务树路径'}
  }}
}};

// The downstream source summary owns tree publication. A producer must not
// wait for its consumer's output as a condition of publishing its own report.
function delegateRepairedTreeDelivery(job,repair,jobs){
  if(repair.delegatedTo)return {delegatedTo:repair.delegatedTo};
  const requirement=repair.changes.find(change=>change.after?.path===repair.treePath&&change.after.nodeIds?.length)?.after;
  if(!requirement||!job.taskId||!jobs.includes(job))return {};
  const byId=new Map(jobs.map(peer=>[peer.taskId,peer]));
  const consumes=(peer,seen=new Set())=>{
    if(seen.has(peer.taskId))return false;
    seen.add(peer.taskId);
    return (peer.dependsOn||[]).some(id=>id===job.taskId||byId.has(id)&&consumes(byId.get(id),seen));
  };
  const candidates=jobs.filter(peer=>peer!==job&&peer.deliveryRole==='source-tree-summary'
    &&(!peer.status||['queued','planned','blocked'].includes(peer.status))
    &&!peer.startedAt&&!peer.threadId&&!peer.turnId&&!peer.splitChildren?.length
    &&peer.deliverables?.some(item=>item.path===repair.treePath&&item.mode==='update')&&consumes(peer));
  if(candidates.length!==1)return {};
  const owner=candidates[0],ids=new Set(requirement.nodeIds);
  const index=job.deliverables.findIndex(item=>item.path===requirement.path&&item.mode==='update'&&item.nodeIds?.some(id=>ids.has(id)));
  if(index<0)return {};
  const item=job.deliverables[index],baseline=job.deliveryBaseline?.[index];
  if(!baseline)return {}; // Never reset an obligation's original comparison point.
  const ownerIndex=owner.deliverables.findIndex(item=>item.path===requirement.path&&item.mode==='update');
  const owned=owner.deliverables[ownerIndex];
  owner.deliverables[ownerIndex]={...owned,nodeIds:[...new Set([...(owned.nodeIds||[]),...requirement.nodeIds])]};
  const overrides=owner.deliveryBaselineOverrides||=[];
  const prior=overrides.find(entry=>entry.path===requirement.path);
  if(prior)prior.nodes={...baseline.nodes,...prior.nodes};
  else overrides.push({...baseline,nodes:{...baseline.nodes}});
  if(owner.deliveryBaseline?.[ownerIndex]){
    const before=owner.deliveryBaseline[ownerIndex];
    owner.deliveryBaseline[ownerIndex]={...before,nodes:{...baseline.nodes,...before.nodes}};
  }
  const remaining=item.nodeIds.filter(id=>!ids.has(id));
  if(remaining.length)job.deliverables[index]={...item,nodeIds:remaining};
  else {job.deliverables.splice(index,1);job.deliveryBaseline?.splice(index,1);}
  const transfer={fromTaskId:job.taskId,toTaskId:owner.taskId,path:requirement.path,nodeIds:[...requirement.nodeIds]};
  (owner.deliveryAssignments||=[]).push(transfer);
  repair.delegatedTo=owner.taskId;
  return {delegatedTo:owner.taskId,transfer};
}

export async function repairDeliveryContract(job,{sourcePath,treePath},{projectRoot=job.workerPath,jobs=[]}={}){
  const source=String(sourcePath||'').trim(),target=String(treePath||'').trim();
  const previous=job.deliveryRepairHistory?.find(item=>item.sourcePath===source&&item.treePath===target);
  if(previous)return {ok:true,alreadyRepaired:true,changes:previous.changes,...delegateRepairedTreeDelivery(job,previous,jobs)};
  const index=(job.deliverables||[]).findIndex(item=>item.path===source&&item.nodeIds?.length);
  if(index<0||!isTreePath(target)||source===target)throw new Error('只能把错放在非任务树成果上的节点要求迁移到不同的实际任务树文件；不能修改其它交付或验收条件');
  const item=job.deliverables[index];
  if(item.mode==='delete')throw new Error('删除交付的节点归属不明确，不能自动迁移；需先修正分工说明');
  const root=await realpath(job.workerPath),sourceFile=await realpath(deliveryFile(job.workerPath,source,projectRoot));
  const sourceRelative=path.relative(root,sourceFile);
  if(sourceRelative==='..'||sourceRelative.startsWith(`..${path.sep}`)||path.isAbsolute(sourceRelative))throw new Error('原交付成果必须位于当前隔离工作区内');
  const sourceMarkdown=await readFile(sourceFile,'utf8');
  if(isTaskTreeDocument(source,sourceMarkdown))throw new Error('原路径本身是真实任务树；不能迁移其节点要求，请核对真正错误的交付项');
  const file=await realpath(deliveryFile(job.workerPath,target,projectRoot));
  const relative=path.relative(root,file);
  if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative)||!isTreePath(file))throw new Error('目标必须是当前隔离工作区内的任务树文件');
  const targetPath=relative.replaceAll(path.sep,'/');
  const body=await readFile(file,'utf8'),nodes=parseTreeNodeFields(body);
  if(!isTaskTreeDocument(targetPath,body))throw new Error('目标Markdown没有任务树结构，不能迁移节点要求');
  if(item.nodeIds.some(id=>!nodes.some(node=>node.id===id)))throw new Error('目标树不含全部指定节点，不能迁移交付条件');
  // Compare against the original Git snapshot, not an already edited tree.
  if(!/^[a-f0-9]{40,64}$/i.test(job.sourceCommit||''))throw new Error('缺少原始Git基线，无法证明树节点更新；交付条件未修改');
  const {stdout:listed}=await execute('git',['ls-tree','--name-only',job.sourceCommit,'--',targetPath],{cwd:root});
  let baseline={path:targetPath,exists:false};
  if(listed.trim()){
    const {stdout:before}=await execute('git',['show',`${job.sourceCommit}:${targetPath}`],{cwd:root,maxBuffer:Infinity});
    baseline={path:targetPath,exists:true,fingerprint:digest(before),nodes:Object.fromEntries(parseTreeNodeFields(before)
      .map(node=>[node.id,digest(JSON.stringify(node))]))};
  }
  const corrected={path:item.path,mode:item.mode},treeItem={path:targetPath,mode:item.mode,nodeIds:[...item.nodeIds]};
  const deliverables=job.deliverables.map((entry,i)=>i===index?corrected:entry);
  deliverables.push(treeItem);
  // Other legacy misplaced entries remain explicit blockers until repaired;
  // validating them here would prevent correcting even the first entry.
  normalizeDeliveryContract({deliverables:[corrected,treeItem],acceptanceCriteria:job.acceptanceCriteria});
  const baselines=[...(job.deliveryBaseline||[])];
  if(baselines[index]){const {nodes:omitted,...fileBaseline}=baselines[index];baselines[index]=fileBaseline;}
  while(baselines.length<deliverables.length-1)baselines.push(undefined);
  baselines.push(baseline);
  const changes=[{before:item,after:corrected},{before:null,after:treeItem}];
  job.deliverables=deliverables;job.deliveryBaseline=baselines;
  const repair={at:new Date().toISOString(),sourcePath:source,treePath:targetPath,changes};
  (job.deliveryRepairHistory||=[]).push(repair);
  const delegated=delegateRepairedTreeDelivery(job,repair,jobs);
  return {ok:true,changes,...delegated,message:delegated.delegatedTo
    ?'文件更新仍由原分支交付；树更新已交给依赖本分支的指定来源树汇总者，保留原始基线，整体仍需真实验收'
    :'只修正交付条件归属，未修改业务文件或放宽验收；仍需真实通过交付检查'};
}

// Completion itself performs no artifact scan or implicit test run. An Agent
// may explicitly submit a local check; ordinary tool execution owns its tests.
export function createWorkerDeliveryGuard(job,{projectRoot,signal,onInspection=()=>{}}={}) {
  return async({passive=false,structuredOutput}={})=>{
    if(passive||job.splitChildren?.length||job.checkpointingSplit||!structuredOutput)return;
    try{
      const submitted=JSON.parse(structuredOutput);
      if(submitted.event==='blocked'||submitted.verificationCommands===undefined)return;
      job.verificationCommands=normalizeVerificationCommands(submitted.verificationCommands);
    }catch(error){return {status:'verification-invalid',signature:digest(String(structuredOutput)),issues:[{path:'verificationCommands',code:'VERIFICATION_CONTRACT_INVALID',reason:error.message}],message:`验证命令声明有误，尚未执行：${error.message}`};}
    return verifyWorkerBeforeDelivery(job,{projectRoot,signal,onInspection});
  };
}

function errorCodes(error) {
  const codes=new Set(),seen=new Set();
  for(let item=error;item&&typeof item==='object'&&!seen.has(item);item=item.cause){
    seen.add(item);for(const key of ['code','causeCode'])if(item[key])codes.add(String(item[key]));
  }
  return codes;
}

function errorHasStage(error,stage) {
  const seen=new Set();
  for(let item=error;item&&typeof item==='object'&&!seen.has(item);item=item.cause){
    seen.add(item);if(item.stage===stage)return true;
  }
  return false;
}

// No task deadline, tool-count cap or per-success model call. A specific failed
// context remedy may run once automatically. Missing deliverables instead stay
// with the executing Agent until supplied, explicitly blocked, or cancelled.
export function recoveryDecision(job,error,{aborted=false}={}) {
  const codes=errorCodes(error);
  if(aborted||codes.has('20')||codes.has('ABORT_ERR')||codes.has('COMPLETION_REVIEW_FAILED')||error.name==='AbortError')return null;
  let action;
  if(codes.has('DELIVERY_CONTRACT_UNSATISFIED'))action='complete-delivery';
  else if([...codes].some(code=>['CONTEXT_SUMMARY_NO_PROGRESS','CONTEXT_SUMMARY_IRREDUCIBLE','CONTEXT_SUMMARY_FAILED','MODEL_CONTEXT_CAPACITY','SUMMARY_RETRY_EXHAUSTED'].includes(code))
    || (errorHasStage(error,'context-summary')&&[...codes].some(code=>['MODEL_HEADERS_TIMEOUT','MODEL_IDLE_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','ETIMEDOUT'].includes(code))))action='fresh-context';
  else if(job.workerCompleted&&(errorHasStage(error,'git-object-transfer')
    ||[...codes].some(code=>['EBUSY','EAGAIN','EINTR','GIT_INDEX_LOCKED'].includes(code))))action='integrate-only';
  if(!action)return null;
  const signature=digest(JSON.stringify({action,codes:[...codes].sort(),
    ...(action==='complete-delivery'?{missing:(job.deliveryReceipt||[]).filter(item=>item.status!=='satisfied').map(item=>({path:item.path,reason:item.reason}))}:{})}));
  if(action!=='complete-delivery'&&job.recoveryHistory?.some(item=>item.signature===signature))return null;
  return {action,signature,codes:[...codes],reason:String(error.message||error),at:new Date().toISOString()};
}

export function coordinationEvidence(run) {
  return {schema:'task-tree-coordination/v1',runId:run.id,projectRoot:run.projectRoot,objective:run.objective||run.goal?.immediate||'',
    sourceTree:run.sourceTree,sourceSelection:run.sourceSelection,sharedContract:run.sharedContract||'',coverage:run.coverage||[],
    acceptanceCriteria:run.acceptanceCriteria||[],userGuidance:run.userMessages||[],initialReceipt:run.initialReceipt||null,
    jobs:(run.jobs||[]).map(job=>({taskId:job.taskId,parentTaskId:job.parentTaskId||'',nodeId:job.nodeId,executionNodeId:job.executionNodeId,
      instruction:job.instruction,workEstimate:job.workEstimate||'',behaviorContract:job.behaviorContract,delegationOriginal:job.delegationOriginal,delegatedChildren:job.delegatedChildren,
      dependsOn:job.dependsOn||[],inputPaths:job.inputPaths||[],startedAt:job.startedAt||'',
      status:job.status,deliverables:job.deliverables||[],acceptanceCriteria:job.acceptanceCriteria||[],
      ...(job.status==='blocked'&&job.deliveryBlocker?{deliveryBlocker:job.deliveryBlocker}:{}),
      deliveryReceipt:job.deliveryReceipt||[],verificationReceipt:job.verificationReceipt||[],verificationBasis:job.verificationBasis,evidence:job.evidence||'',output:job.output||'',error:job.error||'',
      preMaintenanceReports:job.preMaintenanceReports||[],
      changedFiles:job.changedFiles||[],appliedFiles:job.appliedFiles||[],treeChanges:job.treeChanges||[],taskFile:job.taskFile,subtreeFile:job.subtreeFile,
      recoveryHistory:job.recoveryHistory||[]}))};
}

export async function stageCoordinationEvidence(candidatePath,receipt,{previousReview}={}) {
  if(!receipt?.jobs?.length)return '';
  // Deterministic host metadata, excluded from Git delivery. Never substitute
  // self-reports for actual verification, or inline all branch conversations.
  const relative='.task-tree-runs/coordination-evidence.json';
  await mkdir(path.join(candidatePath,'.task-tree-runs'),{recursive:true});
  const executionArchive='.task-tree-runs/coordination-execution-archive.json';
  if(!previousReview)await writeFile(path.join(candidatePath,executionArchive),JSON.stringify(receipt,null,2)+'\n');
  // Keep requirements and actual command receipts; branch narration, obsolete
  // pre-maintenance reports and recovery history are available only on demand.
  const overview={schema:'task-tree-coordination/v2',coverage:receipt.coverage,acceptanceCriteria:receipt.acceptanceCriteria,
    ...(receipt.initialReceipt?{initialReceipt:{appliedFiles:receipt.initialReceipt.appliedFiles,changedFiles:receipt.initialReceipt.changedFiles,verificationReceipt:receipt.initialReceipt.verificationReceipt}}:{}),
    executionArchive,jobs:receipt.jobs.map(job=>({
    taskId:job.taskId,parentTaskId:job.parentTaskId,nodeId:job.nodeId,instruction:job.instruction,
    status:job.status,dependsOn:job.dependsOn,inputPaths:job.inputPaths,
    ...(job.deliveryBlocker?{deliveryBlocker:job.deliveryBlocker}:{}),
    deliverables:job.deliverables,acceptanceCriteria:job.acceptanceCriteria,behaviorContract:job.behaviorContract,delegationOriginal:job.delegationOriginal,delegatedChildren:job.delegatedChildren,
    deliveryReceipt:job.deliveryReceipt,verificationReceipt:job.verificationReceipt,verificationBasis:job.verificationBasis,
    changedFiles:job.changedFiles,appliedFiles:job.appliedFiles,subtreeFile:job.subtreeFile,
    ...(job.error?{error:job.error}:{})
  }))};
  await writeFile(path.join(candidatePath,relative),JSON.stringify(overview,null,2)+'\n');
  return previousReview
    ?`修复复验清单已更新：${relative}。按原问题定位本次实际回执及受影响分支；原执行归档保留在executionArchive，不重审已验证分支。`
    :`整合验收精简清单：${relative}。先核对目标覆盖、跨分支衔接与真实产物，复用仍适用的verificationReceipt；只补缺口，不重新逐支检查。完整执行过程另存executionArchive，证据矛盾时再读。`;

}

// Direct nodes use the same recovery policy as fan-out workers. Intercept only
// execution failure, never a final review rejection. The provider has already
// saved its dialogue and closed tools before publishing onCompleted.
export function startCoordinatedNodeTurn(startTurn,options,{state,runId,onRecovery=async()=>{},resumeFromCheckpoint=false,resumeState=state}) {
  const completed=options.onCompleted;
  const fresh=async(result,recovery)=>{
      options.signal?.throwIfAborted();
      const previousThreadId=result.threadId||state.threadId||options.threadId||'';
      const checkpointPath=`.task-tree-runs/${runId}.coordination-checkpoint.json`;
      await mkdir(path.join(options.cwd,'.task-tree-runs'),{recursive:true});
      await writeFile(path.join(options.cwd,checkpointPath),JSON.stringify({schema:'node-recovery/v1',
        objective:options.prompt,previousThreadId,output:result.output||'',messages:options.dialogueContext||options.messages||[],failure:recovery},null,2)+'\n');
      state.recoveryHistory=[...(state.recoveryHistory||[]),recovery];
      await onRecovery({...recovery,checkpointPath,previousThreadId});
      const prompt=`【协调器：从检查点继续】上一会话的上下文整理没有完成。复用当前隔离工作区及任务树，只继续未完成工作；不重放已成功写入。旧会话${previousThreadId}和完整交接内容保存在${checkpointPath}，缺少决定或证据时按需读取，勿重新载入整段失败历史。\n原始任务：\n${options.prompt}`;
      return startTurn({...options,threadId:'',forkThreadId:'',forceNewThread:true,
        messages:[...(options.messages||[]).filter(message=>message.role==='user'&&message.content!==options.prompt),{role:'user',content:prompt}],
        prompt,onCompleted:finish});
  };
  const finish=async result=>{
    const recovery=result?.status==='failed'?recoveryDecision(state,result.error||{}, {aborted:options.signal?.aborted}):null;
    if(recovery?.action==='fresh-context')return fresh(result,recovery);
    return completed?.(result);
  };
  if(resumeFromCheckpoint)return fresh({threadId:resumeState.threadId,output:resumeState.output},{action:'fresh-context',signature:'explicit-checkpoint-resume',
    reason:'用户明确要求保留检查点后换新上下文续跑',codes:[],at:new Date().toISOString()});
  return startTurn({...options,onCompleted:finish});
}
