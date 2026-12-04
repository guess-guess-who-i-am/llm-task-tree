import {validateResumeGuidance} from './server/resume-guidance.js';
import {serveProjectArtifact} from './server/project-artifacts.js';
import {createChatQueue,agentChatQueueState} from './server/chat-queue.js';
import {finishProjectShutdown} from './server/project-shutdown.js';
import {queueTreeWrite} from './server/tree-write-queue.js';
import {createRuntimeReload} from './server/runtime-reload.js';
import {createDirectStateStorage} from './server/direct-state-storage.js';
import {isExecutionBlocked} from './server/execution-error.js';
import {recordTreeHistory,observeTreeHistory,listTreeHistory,readTreeHistory} from './server/tree-history.js';
import {createWorkspaceMaintenance,requiresWorkspaceMaintenance} from './server/workspace-maintenance.js';
import {watchCandidateOwner} from './server/candidate-service-lifetime.js';
import {recordAgentActivity,agentActivityView,refreshAgentActivity} from './server/agent-turn-activity.js';
import {createBrowserSessions} from './server/browser-session.js';
import {createProgressSummaryStore} from './server/agent-progress-summary.js';
import {completeModelText} from './server/deepseek-run.js';
import {createTreeReadingStore,READING_EVIDENCE_RULE,readingSources} from './server/tree-reading.js';
import {completeWithReading,parseReadingRequest,createReadingLibrary} from './server/reading-library.js';
import {runReadOnlyDiscussion,isDiscussionToolRequest} from './server/discussion-tools.js';
import http from "node:http";
import os from 'node:os';
import { createRemoteSshManager } from './server/remote-ssh.js';
import { createSearchMemo, searchQuality, searchWebBatch } from './server/web-research-batch.js';
import { apiConnectionsFile, apiTreeContext, apiTreeEnvironment, treeApiConnectionsFile, treeApiMode, createApiConnectionsStore, connectionDefaults, configuredConnection, resolveGlobalEnvFile } from './server/api-connections.js';
import https from "node:https";
import { httpsPortFor, loadLocalTls } from "./server/local-tls.js";
import {
  buildExecutionCatalog,
  computeFlowDrift,
  getFlowScript,
  putFlowScript,
  restoreFlowScript,
  syncFlowBlockStatuses,
  autoBuildFlowScript,
  collectFlowNodeIds,
  resolveRebuiltFlowFocus
} from "./server/flow-script.js";
import { getFlowStep, listStepPackIndex, putFlowStep } from "./server/flow-step.js";
import { addTree, findTree, loadTreeRegistry, resolveTreeFile, setActiveMethod, starterTreeMarkdown } from "./server/tree-registry.js";
import { auditTurnMaintenance, maskAdvisoryNextPlan } from "./server/maintenance.js";
import {
  archiveCodexThread,
  listProjectThreads,
  spawnCodexReadOnlyServer,
  openInCodex,
  readCodexThread,
  readCodexRolloutContextSnapshot,
  readCodexThreadRolloutPath,
  readPinnedThread,
  isTaskTreeSystemThread,
  startCodexTurn,
  taskTreeSystemThreadKind,
  threadDeepLink,
  writePinnedThread
} from "./server/codex-run.js";
import {
  buildContextCheckpointPrompt,
  buildContextResumePrompt,
  extractRecentConversation
} from "./server/context-handoff.js";
import {
  canReuseCheckpoint,
  compileCheckpointState,
  contextTreeFingerprint,
  renderCheckpointMarkdown,
  validateCheckpointState
} from "./server/context-checkpoint.js";
import { applyCodexRolloutSnapshot, createMainContextLifecycle } from "./server/main-context-lifecycle.js";
import {
  buildPresetPrompt,
  describePresets,
  CONTENT_TREE_OWNERSHIP
} from "./server/codex-prompts.js";
import { createParallelCodexCoordinator, parallelSupervisionProgress } from "./server/codex-coordinator.js";
import { syncParallelRecoveryOwner } from './server/parallel-recovery-owner.js';
import {AGENT_DIRECTORY_TOOLS} from './server/agent-directory.js';
import { createDirectNodeWorkspace } from "./server/direct-node-workspace.js";
import {createCandidateDelivery} from './server/candidate-delivery.js';
import {retainedNodeWorkspaces,resolveContinuationWorkspace,continuationWorkspaceReceipts} from './server/retained-node-workspaces.js';
import { createExecutionScopeStore } from "./server/execution-scope.js";
import {replaceNodeSelection} from './server/selection-replacement.js';
import { patchNodeFields } from "./server/tree-node-patch.js";
import {findLinkedTreeNode,readLinkedTreeFiles} from './server/tree-node-location.js';
import {buildSubtreeBranches,SUBTREE_CHILDREN_SCHEMA} from './server/subtree-branches.js';
import {validateReviewScopeFiles} from './server/review-input-watch.js';
import { validateToolArguments } from './server/tool-arguments.js';
import { assertMainTreeWrite, assertRenderableTree, TREE_RESTRUCTURE_PROPERTIES } from './server/tree-write-safety.js';
import { dialogueMessages, dialogueWithCompletionReceipt, serializeDialogueState, normalizeNodeDialogues, nodeConversationId, latestNodeRuns, pendingDelegationState } from './server/dialogue-state.js';
import {integratedDeliveryView} from './server/delivery-presentation.js';
import { createDialogueDraftStore } from './server/dialogue-drafts.js';
import { reviseUserMessage, dialogueSnapshot, exportDialogueToDesktop } from './server/dialogue-actions.js';
import { archiveThreadDialogue } from './server/thread-dialogue-store.js';
import { saveDialogueRecoveryReceipt } from './server/dialogue-recovery.js';
import { saveAttachment, importLocalAttachment, loadAttachment, materializeAttachments, attachmentReference, attachPromptImages, MAX_ATTACHMENT_BYTES } from './server/chat-attachments.js';
import { listNodeMaterials, updateNodeMaterial, filterMaterialHistory } from './server/node-materials.js';
import { executionProgress, recordRunDuration, readableExecutionError, recordCompactionProgress, recordIntegrationProgress, recordParallelExecutionPhase } from './server/execution-progress.js';
import { planSubtreeFold } from './server/subtree-fold.js';
import {readSubtreeMembership,planSubtreeMembership,membershipRevision} from './server/subtree-membership.js';
import {syncSubtreeSummary} from './server/subtree-summary.js';
import { readTreeSummary } from './server/tree-context.js';
import { ADAPTIVE_NODE_INSTRUCTIONS, NODE_EXECUTION_TOOL, createAdaptiveNodeExecution } from './server/adaptive-node-execution.js';
import { startCoordinatedNodeTurn } from './server/execution-coordination.js';
import { ACTIVE_METHOD_TREE_MAX_BYTES, inspectTreeMarkdown, parseTreeNodeFields } from "./server/tree-quality.js";
import { buildTaskTreeCheckpointContext, extractTaskTreeTurnFocus } from "./server/turn-context.js";
import { changedNodeIds, diffTreeMarkdown } from "./server/tree-diff.js";
import { describeProjects, ensureProjectServer, registerProject } from "./server/projects.js";
import { TREE_CATALOG_TOOL } from './server/tree-catalog-tool.js';
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, copyFile, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveSearchInstallation, searchDaemonEnvironment } from './server/open-websearch-installation.js';
import { localNetworkEnvironment } from './server/network-environment.js';
import { resolveWebSearchConfig, normalizeWebSearchProvider } from './server/web-search-config.js';
import { runtimeRevision } from './server/runtime-revision.js';
import { refreshProjectSharedContext } from './server/shared-project-context.js';
import { serveOfflineUiAssets } from './server/widget-bundle.js';
import { installProcessGuards, guardServerListen } from './server/process-guards.js';
import { waitForOwnersToRelease } from './server/execution-drain.js';
import { contentEtag, isNotModified } from './server/http-cache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const kitDir = __dirname;
const serverStartedAt = new Date().toISOString();
// Real client use, distinct from health probes and from "a run is active".
// Idle shutdown reads this so an open page is never reclaimed underneath it.
let lastClientActivityAt = Date.now();
let probeOnly = false;
const serverInstanceId = process.env.TASK_TREE_INSTANCE_ID || `${process.pid}-${Date.now().toString(36)}`;
const serverRuntimeRevision = await runtimeRevision(kitDir).catch(() => '');
const remoteSsh = createRemoteSshManager({ kitDir });
const executionHost = { mode: process.env.TASK_TREE_REMOTE_HOST ? 'ssh' : 'local', hostname: os.hostname(), platform: process.platform };
const stubDir = process.env.TASK_TREE_STUB_DIR
  ? path.resolve(process.env.TASK_TREE_STUB_DIR)
  : kitDir;

function loadTaskTreeConfig(baseDir) {
  const configFile = path.join(baseDir, "task-tree.config.json");
  const defaults = { projectRoot: ".", kitDir: "." };
  if (!existsSync(configFile)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(readFileSync(configFile, "utf8")) };
  } catch {
    return defaults;
  }
}

function resolveProjectRoot(baseDir, config) {
  const raw = String(config.projectRoot || ".").trim() || ".";
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
}

const taskTreeConfig = loadTaskTreeConfig(stubDir);
const projectRoot = process.env.TASK_TREE_PROJECT_ROOT
  ? path.resolve(process.env.TASK_TREE_PROJECT_ROOT)
  : resolveProjectRoot(stubDir, taskTreeConfig);
await refreshProjectSharedContext({projectRoot,kitDir,stubDir:path.join(projectRoot,'llm-task-tree')});
const publicDir = path.join(kitDir, "public");
const treeRegistryFile = path.join(projectRoot, "task-trees.json");
let treeRegistry = await loadTreeRegistry({ projectRoot, registryFile: treeRegistryFile });
let activeTreeEntry = findTree(treeRegistry, treeRegistry.activeMethod);
let treeFile = resolveTreeFile(projectRoot, activeTreeEntry);
try { registerProject(projectRoot); } catch(error) { console.warn(`项目使用记录未保存：${error.message}`); }
const subtreesDir = path.join(projectRoot, "subtrees");
const scriptsDir = path.join(projectRoot, "scripts");
const versionsDir = path.join(projectRoot, "versions");
const modelAgentsFile = path.join(projectRoot, "model-agents.json");
const modelHistoryFile = path.join(projectRoot, "model-agent-history.json");
const modelAgentsDir = path.join(projectRoot, "model-agents");
const knowledgeConfigFile = path.join(projectRoot, "knowledge-config.json");
const knowledgeIndexFile = path.join(projectRoot, "knowledge-index.json");
const knowledgeIndicesDir = path.join(projectRoot, "knowledge-indices");
const knowledgeHistoryFile = path.join(projectRoot, "knowledge-chat-history.json");
const modelNodeConversationsFile = path.join(projectRoot, "model-node-conversations.json");
const webSearchConfigFile = path.join(projectRoot, "web-search-config.json");
const envFile = path.join(projectRoot, ".env");
// One shared provider configuration serves every project created by this kit. A project `.env`
// may override non-empty values, but newly created directories do not need to copy API keys.
const globalEnvFile = resolveGlobalEnvFile(kitDir);
const port = Number(process.env.PORT || 5177);
const host = process.env.HOST || "127.0.0.1";
const execFileAsync = promisify(execFile);
let gitBootstrapPromise = null;

async function ensureProjectGitRepository() {
  if (gitBootstrapPromise) return gitBootstrapPromise;
  gitBootstrapPromise = (async () => {
    try {
      await execFileAsync("git", ["rev-parse", "--git-dir"], { cwd: projectRoot });
      return { initialized: false };
    } catch {
      await execFileAsync("git", ["init", "-q"], { cwd: projectRoot });
      await execFileAsync("git", ["add", "-A"], { cwd: projectRoot });
      await execFileAsync("git", ["-c", "user.name=Task Tree", "-c", "user.email=task-tree@local", "commit", "--allow-empty", "-m", "Initialize task-tree project"], {
        cwd: projectRoot,
        env: { ...process.env, GIT_AUTHOR_NAME: "Task Tree", GIT_AUTHOR_EMAIL: "task-tree@local", GIT_COMMITTER_NAME: "Task Tree", GIT_COMMITTER_EMAIL: "task-tree@local" }
      });
      return { initialized: true };
    }
  })().catch((error) => {
    gitBootstrapPromise = null;
    throw error;
  });
  return gitBootstrapPromise;
}
const executionScopes = createExecutionScopeStore({ projectRoot });
const browserSessions=createBrowserSessions();
const executionSignal=()=>apiTreeContext.getStore()?.executionSignal || browserSessions.signal;
const parallelCodex = createParallelCodexCoordinator({ projectRoot, getExecutionSignal:executionSignal, canRecover:()=>!browserSessions.signal.aborted });
const directNodeWorkspace = createDirectNodeWorkspace({ projectRoot });
const directRuns = new Map();
const candidateDelivery=createCandidateDelivery({projectRoot,readRun:async(kind,id)=>{
  if(kind==='parallel')return parallelCodex.deliverySnapshot(id);
  const run=directRuns.get(id);if(!run)return null;
  if(run.parallel?.id)return parallelCodex.deliverySnapshot(run.parallel.id);
  return run;
}});
await candidateDelivery.initialize();
const directRunControllers = new Map();
let activeWorkspaceRequests=0;
const workspaceMaintenance=createWorkspaceMaintenance({projectRoot,isIdle:()=>!activeWorkspaceRequests&&directRunControllers.size===0&&!parallelCodex.busy()});
const workspaceMaintenanceTimer=setInterval(()=>workspaceMaintenance.sweep().catch(error=>{
  // A Git failure carries a numeric exit code; printing only the code hid the
  // actual stderr for thousands of consecutive sweeps.
  const detail=String(error?.stderr||error?.message||error).trim().split('\n').slice(0,3).join(' | ');
  console.warn(`工作区存储整理未完成：${error?.code??'error'} ${detail}`);
}),60_000);
workspaceMaintenanceTimer.unref();
const directConversations = new Map();
async function stopProjectExecution(reason =new DOMException('IDE服务正在关闭；执行已停止，已有成果保留','AbortError'),{pauseQueue=true}={}) {
  // Abort every current owner synchronously before persistence or other async work.
  for(const controller of directRunControllers.values())controller.abort(reason);
  const queuePause=pauseQueue?messageQueue.pauseAll():Promise.resolve();
  const parallelStop=parallelCodex.stopActive(reason);
  for(const run of directRuns.values())if(run.recoveryPending||['starting','running','stopping'].includes(run.status)){
    run.recoveryPending=false;
    if(!directRunControllers.has(run.id)){
      run.status='stopped';run.finishedAt=new Date().toISOString();
      const conversation=directConversations.get(run.conversationId);if(conversation)conversation.activeRunId='';
    }
    directRunEvent(run,'stopping',reason.message);
  }
  await Promise.all([parallelStop,queuePause]);
  await persistDirectState();
}

const messageQueue=await createChatQueue({projectRoot,
 inspect:async(target,item)=>{
  if(target.kind==='node'){
   const conversationId=nodeConversationId(target.treeId,target.nodeId);
   const run=item.receipt?.runId?directRuns.get(item.receipt.runId):latestNodeRuns(directRuns).find(r=>r.treeId===target.treeId&&r.nodeId===target.nodeId);
   return {busy:startingDirectConversations.has(conversationId)||deletingDirectConversations.has(conversationId)||!!run&&(directRunControllers.has(run.id)||['starting','running','stopping'].includes(run.status)||run.recoveryPending),
    stopped:run?.status==='stopped'};
  }
  const detail=await parallelCodex.getJob(target.runId,target.taskId);
  if(!detail)throw new Error('原子 Agent 不存在，消息已保留，请核对目标。');
  const job=detail.job,parent=await parallelCodex.snapshot(target.runId);
  // Wait for descendants and integration too: workerCompleted is not delivery.
  return agentChatQueueState(parent,job);
 },
 dispatch:async(target,item,origin,queueSignal)=>{
  if(target.kind==='node'){
   const existing=[...directRuns.values()].find(run=>run.queueMessageId===item.id&&run.treeId===target.treeId&&run.nodeId===target.nodeId);
   if(existing)return {runId:existing.id,target};
   const address=server.address();if(!address)throw new Error('服务尚未就绪');
   const response=await fetch(`http://127.0.0.1:${address.port}/api/codex/run`,{method:'POST',signal:AbortSignal.any([queueSignal,browserSessions.signal]),headers:{'content-type':'application/json'},body:JSON.stringify({
    progress:true,open:false,treeId:target.treeId,nodeId:target.nodeId,prompt:item.content||'请分析我上传的附件。',attachments:item.attachments,useNodeMaterials:item.useNodeMaterials,queueMessageId:item.id})});
   const result=await response.json();if(!response.ok)throw Object.assign(new Error(result.error||`HTTP ${response.status}`),{code:response.status===503?'CHAT_QUEUE_BUSY':result.code,rejected:response.status!==503});
   return {runId:result.id||result.runId,target};
  }
  const detail=await parallelCodex.getJob(target.runId,target.taskId);
  let result;try{result=await parallelCodex.sendAgentMessage(target.runId,{taskId:target.taskId,content:item.content,attachments:item.attachments,intent:item.intent,
   clientMessageId:item.id,mode:detail.job.controls?.messageMode==='recover'?'resume':'followup'});}catch(error){if(error.statusCode>=400&&error.statusCode<500)error.rejected=true;throw error;}
  if(result.execution==='resume')await markParallelRecovery(result.run);
  return {runId:result.followupRunId||target.runId,taskId:result.followupTaskId||target.taskId,
   target:{kind:'agent',runId:result.followupRunId||target.runId,taskId:result.followupTaskId||target.taskId}};
 }
});
const dialogueDrafts = createDialogueDraftStore(projectRoot);
const deletingDirectConversations = new Set();
const startingDirectConversations = new Map();
const directStateFile = path.join(projectRoot, '.task-tree-direct-state.json');
async function markParallelRecovery(parallel) {
  let changed=false;
  for(const owner of directRuns.values())if(owner.parallel?.id===parallel.id&&!directRunControllers.has(owner.id)){
    owner.parallel.recoveryRequestedAt ||= new Date().toISOString();
    changed=syncParallelRecoveryOwner(owner,parallel)||changed;
  }
  if(changed)await persistDirectState();
}
const directTimingFile = path.join(projectRoot, '.task-tree-direct-timing.json');
let directTimingSamples=[];
try { directTimingSamples=JSON.parse(await readFile(directTimingFile,'utf8')).samples || []; } catch(error) { if(error.code!=='ENOENT') console.warn('节点计时记录读取失败'); }
try {
  const original = JSON.parse(await readFile(directStateFile, 'utf8'));
  const state = normalizeNodeDialogues(original, { defaultTreeId: activeTreeEntry.id });
  // Recoverable text-only snapshot before replacing the old per-turn index.
  if (JSON.stringify(serializeDialogueState(original)) !== JSON.stringify(serializeDialogueState(state))) {
    await backupDirectDialogues(original, 'node-index');
  }
  for (const run of state.runs) {
    run.events = []; run.streams = {};
    directRuns.set(run.id, run);
  }
  for (const conversation of state.conversations) directConversations.set(conversation.id, conversation);
  for (const run of state.runs) recordRunDuration(directTimingSamples,run);
} catch (error) { if (error.code !== 'ENOENT') console.warn(`读取节点会话失败：${error.message}`); }
async function backupDirectDialogues(state, reason) {
  await saveDialogueRecoveryReceipt(projectRoot,state,reason);
}
const directStateStorage=createDirectStateStorage({stateFile:directStateFile,timingFile:directTimingFile,
  snapshot:()=>serializeDialogueState({runs:latestNodeRuns(directRuns),conversations:directConversations}),
  timing:()=>({schema:'task-tree-direct-timing/v1',samples:directTimingSamples})});
function persistDirectState() {return directStateStorage.save();}
let directStateFlushTimer;
function scheduleDirectStateFlush() {
  if (directStateFlushTimer) return;
  directStateFlushTimer = setTimeout(() => {
    directStateFlushTimer = null;
    void persistDirectState().catch(error => console.warn(`保存节点会话失败：${error.message}`));
  }, 500);
  directStateFlushTimer.unref();
}
// Rewrite existing state to the text-only format; never keep old tool results on disk.
if (directRuns.size || directConversations.size) await persistDirectState();

function directRunEvent(run, type, text = "", detail = {}) {
  run.events.push({ at: new Date().toISOString(), type, text: String(text || "").trim(), ...detail });
  run.updatedAt = new Date().toISOString();
}

function directRunNotification(run, message) {
  if(message?.method==='assistant/presentation') {
    run.presentation=message.params.presentation;
    scheduleDirectStateFlush();
    return;
  }
  const params = message?.params || {};
  if (['model/request-sent', 'model/request-accepted'].includes(message?.method)) {
    run.modelRequest = { model: params.model, reasoningEffort: params.reasoningEffort, round: params.round, attempt: params.attempt };
  }
  if(message?.method==='context/input-prepared'){
    run.timing ||= {provider:'deepseek',rounds:[],tools:[]};
    run.timing.inputPrepared=params;
    directRunEvent(run,message.method,'模型输入分项大小已记录',{inputPrepared:params});
    return;
  }
  if(message?.method==='execution/finalizing')run.phase='finalizing';
  if(message?.method==='execution/continuing'){run.phase='repairing';run.continuationMessage=params.message;}
  if(message?.method==='execution/saving')run.phase='saving';
  if(message?.method==='runtime/loading')run.phase='loading';
  if(message?.method==='execution/capacity-waiting')run.phase='capacity';
  if(message?.method==='execution/capacity-acquired')run.phase='loading';
  if(message?.method==='execution/reassessing')run.phase='planning';
  recordCompactionProgress(run, message?.method);
  if(['runtime/ready','model/request-started','model/round-completed'].includes(message?.method))run.phase='model';
  if(message?.method==='model/request-retrying'){
    run.phase='retrying';
    run.retryAt=Date.now()+(Number(params.delayMs)||0);
  }
  if(message?.method==='model/continuing') { run.phase='retrying';delete run.retryAt; }
  if(message?.method==='context/compaction-retrying')run.phase='summarizing';
  if(message?.method==='dialogue/save-retrying')run.phase='saving';
  if(message?.method==='model/request-started')delete run.retryAt;
  if(message?.method==='tool/started')run.phase='tool';
  if(message?.method==='tool/completed')run.phase='model';
  if(message?.method==='model/round-completed'){
    run.timing ||= {provider:'deepseek',rounds:[],tools:[]};
    const timing={round:params.round,requestMs:params.requestMs,streamMs:params.streamMs,firstDeltaMs:params.firstDeltaMs,totalMs:params.totalMs,toolCalls:params.toolCalls,attempts:params.attempts,requestBytes:params.requestBytes,model:params.model,reasoningEffort:params.reasoningEffort,failedStage:params.failedStage,errorCode:params.errorCode,contextInput:params.contextInput,tokenUsage:params.tokenUsage,
      streamWaitPhase:params.streamWaitPhase,streamTimeoutMs:params.streamTimeoutMs,streamIdleMs:params.streamIdleMs,streamChunks:params.streamChunks,streamProgress:params.streamProgress};
    run.timing.rounds.push(timing);
    directRunEvent(run,message.method,`模型第 ${timing.round} 轮返回（${((timing.totalMs || 0)/1000).toFixed(1)} 秒）`,{timing});
    return;
  }
  const item = params.item || {};
  const itemType = String(item.type || "");
  const delta = String(item.delta || "");
  if (delta && (itemType === "agentMessage" || itemType === "reasoning")) {
    run.phase='streaming';
    run.streams ||= {};
    const stream = run.streams[itemType] || { type: itemType, text: "", startedAt: new Date().toISOString() };
    stream.text += delta;
    stream.updatedAt = new Date().toISOString();
    run.streams[itemType] = stream;
    run.updatedAt = new Date().toISOString();
    if (itemType === 'agentMessage') scheduleDirectStateFlush();
    return;
  }
  if (message?.method === "tool/started" || message?.method === "tool/completed") {
    const toolName = String(params.toolName || "任务树工具");
    const failed = params.result?.ok === false;
    const label=message.method==='tool/completed'&&params.result?.running===true
      ? `命令仍在运行（${Math.round((params.result.elapsedMs||0)/1000)} 秒），执行者已收回控制权`
      : message.method==='tool/completed'&&params.result?.cancelled ? '已停止此命令，继续修复任务'
      : `${message.method === 'tool/started' ? '调用' : failed ? '失败' : '完成'} ${toolName}`;
    directRunEvent(run, message.method, label, { toolName, ...(message.method === 'tool/completed' ? { result: params.result, durationMs: params.durationMs, timing: params.timing } : {}) });
    return;
  }
  const text = item.text || item.delta || params.delta || params.message || params.error?.message || "";
  const type = message?.method || item.type || "notification";
  if (text || type) directRunEvent(run, type, text, { itemType: item.type || "", ...(type.startsWith('hook/') ? { hookEvent: params.event, reports: params.reports || [], blocked: params.blocked } : {}), ...(type.startsWith('context/compaction-') ? {compaction:{phase:params.phase,error:params.error,errorCode:params.errorCode,durationMs:params.durationMs,beforeTokens:params.beforeTokens,afterTokens:params.afterTokens,beforeEstimateTokens:params.beforeEstimateTokens,afterEstimateTokens:params.afterEstimateTokens,components:params.components}} : {}), ...(type === 'execution/strategy' ? {mode:params.mode} : {}), ...(type === 'runtime/ready' ? { instructionSources: params.instructionSources || [], indexFile: params.indexFile, toolCount: params.toolCount, worker: params.worker, runtimeMs: params.runtimeMs } : {}) });
}

function publicDirectRun(run,{progressOnly=false}={}) {
  // History is immutable during a running turn and already loaded by the UI.
  // Never project and serialize megabytes of it for every progress poll.
  const delivery=integratedDeliveryView({...run,...(progressOnly?{messages:[]}:{}),projectRoot:run.projectRoot||projectRoot});
  return {
    id: run.id,
    treeId: run.treeId || '',
    projectRoot: run.projectRoot || projectRoot,
    treePath: run.treePath || '',
    nodeId: run.nodeId,
    conversationId: run.conversationId || "",
    prompt: run.prompt || "",
    ...(progressOnly?{messageCount:run.messages?.length||0}:{messages: delivery.messages}),
    output: delivery.output,
    ...(delivery.presentation ? {presentation:delivery.presentation} : {}),
    reasoning: run.reasoning || "",
    streams: run.streams || {},
    status: run.status,
    workerCompleted: run.workerCompleted === true,
    reviewActivity: run.reviewActivity || null,
    continuationMessage: run.continuationMessage || '',
    threadId: run.threadId || "",
    turnId: run.turnId || "",
    events: run.events,
    error: run.error || "",
    ...(run.cleanupWarnings?.length?{cleanupWarnings:run.cleanupWarnings}:{}),
    workspacePath: run.workspacePath || (run.status !== 'completed' ? run.checkpoint?.workerPath : '') || "",
    retainedWorkspaces:run.retainedWorkspaces || [],
    manualDeliveries:candidateDelivery.receipts(run.parallel?.id?'parallel':'run',run.parallel?.id||run.id),
    changedFiles: run.changedFiles || [],
    appliedFiles: run.appliedFiles || [],
    treeChanges: run.treeChanges || [],
    integrationTimings: run.integrationTimings || [],
    persistenceWarning: run.persistenceWarning || '',
    review: run.review || null,
    executionMode: run.executionMode || 'auto',
    ...(run.reviewScopeFiles === undefined ? {} : {reviewScopeFiles:run.reviewScopeFiles}),
    parallel: run.parallel ? {...run.parallel,supervision:parallelSupervisionProgress(run.parallel.supervision),
      jobs:(run.parallel.jobs||[]).map(({treeChanges,changedFiles,appliedFiles,...job})=>({
        ...job,appliedFileCount:job.appliedFileCount??appliedFiles?.length??0
      }))} : null,
    agentActivity:agentActivityView(run),
    progress: executionProgress(run,directTimingSamples),
    errorSummary: readableExecutionError(run.error),
    timing: run.timing || null,
    modelRequest: run.modelRequest || null,
    createdAt: run.createdAt || "",
    updatedAt: run.updatedAt
  };
}
let skillIndexCache = null;
let openWebSearchDaemonPromise = null;
const CODEX_THREAD_CACHE_TTL_MS = 3 * 1000;
const codexThreadCacheFile = path.join(projectRoot, ".task-tree-threads.json");
const contextCheckpointJsonFile = path.join(projectRoot, ".task-tree-maintenance", "context-checkpoint.json");
const contextCheckpointViewFile = path.join(projectRoot, ".task-tree-maintenance", "context-checkpoint.md");

async function readStoredContextCheckpoint() {
  try {
    return JSON.parse(await readFile(contextCheckpointJsonFile, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

async function writeStoredContextCheckpoint(state) {
  await mkdir(path.dirname(contextCheckpointJsonFile), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.tmp`;
  const jsonTemp = `${contextCheckpointJsonFile}.${suffix}`;
  const viewTemp = `${contextCheckpointViewFile}.${suffix}`;
  const view = [
    "<!-- task-tree context checkpoint: generated view; JSON is the canonical derived checkpoint -->",
    `<!-- source-thread: ${String(state?.sourceThreadId || "unknown").replace(/--/g, "")} -->`,
    "",
    renderCheckpointMarkdown(state),
    ""
  ].join("\n");
  await Promise.all([
    writeFile(jsonTemp, `${JSON.stringify(state, null, 2)}\n`, "utf8"),
    writeFile(viewTemp, view, "utf8")
  ]);
  await rename(jsonTemp, contextCheckpointJsonFile);
  await rename(viewTemp, contextCheckpointViewFile);
  return { json: contextCheckpointJsonFile, view: contextCheckpointViewFile };
}

async function rotateMainCodexContext({
  sourceThreadId,
  dryRun = false,
  openSuccessor = true,
  archiveOld = true,
  automatic = false,
  reason = "manual"
} = {}) {
  const sourceId = String(sourceThreadId || "").trim();
  if (!sourceId) {
    const error = new Error("请先选择一条要换代的 Codex 会话");
    error.status = 400;
    throw error;
  }

  const [sourceThread, state, anchors, previousState] = await Promise.all([
    readCodexThread(sourceId),
    readCodexPromptState(),
    readContextRoleAnchors(),
    readStoredContextCheckpoint()
  ]);
  const recent = extractRecentConversation(sourceThread);
  const treeFingerprint = contextTreeFingerprint({ focus: state.focus, anchors });
  if (sourceThread.path) mainContextRolloutPaths?.set?.(sourceId, sourceThread.path);
  const checkpointPrompt = buildContextCheckpointPrompt({ focus: state.focus, anchors, recent, previousState });
  const reuse = canReuseCheckpoint(previousState, { recent, treeFingerprint, focus: state.focus });
  if (dryRun) {
    return {
      dryRun: true,
      sourceThreadId: sourceId,
      recentTurns: recent.length,
      previousCheckpointFacts: previousState?.facts?.length || 0,
      treeFingerprint,
      reuse,
      checkpointPrompt
    };
  }

  let checkpointState = null;
  let checkpointWarning = "";
  let checkpointMode = "compiled";
  const previousInspection = previousState
    ? validateCheckpointState(previousState, { previousState, focus: state.focus })
    : { ok: false, errors: ["missing_state"] };
  if (reuse.ok) {
    checkpointState = previousState;
    checkpointMode = "reused";
  } else try {
    const checkpointTurn = await startCodexTurn({
      cwd: projectRoot,
      threadId: sourceId,
      prompt: checkpointPrompt,
      sandbox: "read-only",
      approvalPolicy: "never",
      waitForCompletion: true, signal:executionSignal()
    });
    checkpointState = compileCheckpointState(checkpointTurn.output, {
      previousState,
      sourceThreadId: sourceId,
      treeFingerprint
    });
  } catch (error) {
    if (!previousInspection.ok || previousState?.sourceTreeFingerprint !== treeFingerprint) throw error;
    checkpointState = previousState;
    checkpointMode = "fallback";
    checkpointWarning = `本轮结构化编译失败；树锚点未变化，已沿用上一代 checkpoint 并附加最新用户原话：${error.message}`;
  }
  const inspection = validateCheckpointState(checkpointState, { recent, previousState, focus: state.focus });
  if (!inspection.ok) {
    const error = new Error(`旧会话生成的 checkpoint 未通过事实门禁：${inspection.errors.join("、") || "无有效事实"}`);
    error.status = 422;
    error.inspection = inspection;
    throw error;
  }

  if (checkpointMode === "compiled") await writeStoredContextCheckpoint(checkpointState);
  const checkpoint = renderCheckpointMarkdown(checkpointState);
  const resumePrompt = buildContextResumePrompt({ checkpointState, checkpoint, focus: state.focus, anchors, recent, sourceThreadId: sourceId });
  const successor = await startCodexTurn({
    cwd: projectRoot,
    forceNewThread: true, signal:executionSignal(),
    prompt: resumePrompt,
    threadName: automatic ? "任务图工作台 · 自动短上下文" : "任务图工作台 · 短上下文换代"
  });

  // An automatic rotation must not steal focus if the user selected another conversation while
  // the checkpoint was being compiled. The successor remains available for inspection either way.
  const bound = !automatic || readPinnedThread(projectRoot) === sourceId;
  if (bound) writePinnedThread(projectRoot, successor.threadId);
  if (bound && openSuccessor) openInCodex(successor.threadId);

  let archived = false;
  let archiveWarning = "";
  if (archiveOld) {
    try {
      archived = await archiveCodexThread(sourceId);
    } catch (error) {
      archiveWarning = error.message;
    }
  }
  return {
    sourceThreadId: sourceId,
    threadId: successor.threadId,
    turnId: successor.turnId,
    recentTurns: recent.length,
    checkpointChars: checkpoint.length,
    resumePromptChars: resumePrompt.length,
    archived,
    archiveWarning,
    inspection,
    checkpointMode,
    checkpointWarning,
    checkpointFile: path.relative(projectRoot, contextCheckpointJsonFile).replace(/\\/g, "/"),
    checkpointViewFile: path.relative(projectRoot, contextCheckpointViewFile).replace(/\\/g, "/"),
    deepLink: threadDeepLink(successor.threadId),
    automatic,
    reason,
    bound
  };
}

const mainContextLifecycle = createMainContextLifecycle({
  projectRoot,
  readPinnedThread: () => readPinnedThread(projectRoot),
  rotateContext: ({ sourceThreadId, reason, automatic }) => rotateMainCodexContext({
    sourceThreadId,
    reason,
    automatic,
    openSuccessor: false,
    archiveOld: true
  })
});

const mainContextRolloutPaths = new Map();
let mainContextWatcherPromise = null;
let mainContextWatcherLastAt = 0;

async function refreshMainContextFromCodexRollout({ force = false } = {}) {
  if (mainContextWatcherPromise) return mainContextWatcherPromise;
  if (!force && Date.now() - mainContextWatcherLastAt < 5000) return mainContextLifecycle.status();
  mainContextWatcherLastAt = Date.now();
  mainContextWatcherPromise = (async () => {
    const threadId = readPinnedThread(projectRoot);
    if (!threadId) return mainContextLifecycle.status();
    let state = await mainContextLifecycle.status();
    if (state.threadId !== threadId) state = await mainContextLifecycle.observeAccepted({ threadId });
    let rolloutPath = mainContextRolloutPaths.get(threadId) || "";
    if (!rolloutPath) {
      rolloutPath = await readCodexThreadRolloutPath(threadId);
      mainContextRolloutPaths.set(threadId, rolloutPath);
    }
    const snapshot = await readCodexRolloutContextSnapshot(rolloutPath);
    await applyCodexRolloutSnapshot({ lifecycle: mainContextLifecycle, threadId, snapshot });
    return mainContextLifecycle.status();
  })().catch(async (error) => ({ ...(await mainContextLifecycle.status()), watcherWarning: error.message })).finally(() => {
    mainContextWatcherPromise = null;
  });
  return mainContextWatcherPromise;
}

const mainContextWatcherTimer = setInterval(() => {
  if(!browserSessions.size)return;
  refreshMainContextFromCodexRollout().catch(() => {});
}, 10_000);
mainContextWatcherTimer.unref?.();

function loadCodexThreadCache() {
  try {
    const saved = JSON.parse(readFileSync(codexThreadCacheFile, "utf8"));
    return {
      threads: Array.isArray(saved.threads) ? saved.threads : [],
      fetchedAt: Number(saved.fetchedAt) || 0,
      refresh: null
    };
  } catch {
    return { threads: [], fetchedAt: 0, refresh: null };
  }
}

let codexThreadCache = loadCodexThreadCache();

function saveCodexThreadCache(threads) {
  const payload = { fetchedAt: Date.now(), threads };
  return writeFile(codexThreadCacheFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8").catch(() => {});
}

function refreshCodexThreadCache() {
  if (codexThreadCache.refresh) return codexThreadCache.refresh;
  codexThreadCache.refresh = listProjectThreads({ cwd: projectRoot, pageSize: 100, allProjects: true, spawnCodex: spawnCodexReadOnlyServer })
    .then(async (threads) => {
      codexThreadCache = { threads, fetchedAt: Date.now(), refresh: null };
      await saveCodexThreadCache(threads);
      return threads;
    })
    .catch((error) => {
      codexThreadCache.refresh = null;
      throw error;
    });
  return codexThreadCache.refresh;
}

async function readCodexThreadsFast({ refresh = false } = {}) {
  if (refresh) refreshCodexThreadCache().catch(() => {});
  const age = Date.now() - codexThreadCache.fetchedAt;
  if (codexThreadCache.fetchedAt && age <= CODEX_THREAD_CACHE_TTL_MS) {
    return { threads: codexThreadCache.threads, cache: codexThreadCache.refresh ? "refreshing" : "fresh" };
  }
  if (codexThreadCache.fetchedAt) {
    return { threads: codexThreadCache.threads, cache: codexThreadCache.refresh ? "refreshing" : "cached" };
  }
  refreshCodexThreadCache().catch(() => {});
  return { threads: [], cache: "warming" };
}

async function refreshTreeRegistry() {
  treeRegistry = await loadTreeRegistry({ projectRoot, registryFile: treeRegistryFile });
  activeTreeEntry = findTree(treeRegistry, treeRegistry.activeMethod);
  treeFile = resolveTreeFile(projectRoot, activeTreeEntry);
  return treeRegistry;
}

async function resolveRequestedTree(reqUrl, body = {}) {
  const registry = await refreshTreeRegistry();
  const url = new URL(reqUrl, "http://127.0.0.1");
  const treeId = String(body.treeId || body.tree || url.searchParams.get("tree") || registry.activeMethod);
  const tree = findTree(registry, treeId);
  if (!tree) return null;
  return { registry, tree, filePath: resolveTreeFile(projectRoot, tree), active: tree.id === registry.activeMethod };
}

async function persistTreeMarkdown(scope, markdown, body = {}) {
  const current = existsSync(scope.filePath) ? await readFile(scope.filePath, "utf8") : "";
  const allowGraphStateFocusChange = body.source === "ui" || body.allowGraphStateFocusChange === true;
  let persisted = mergePreservedNodeFields(markdown, current);
  persisted = mergePreservedGraphStateFocus(persisted, current, { allowChange: allowGraphStateFocusChange });
  const changes = diffTreeMarkdown(current, persisted);
  if (current !== persisted) {
    await backupTree(body.reason || "将自动保存图谱修改", scope.tree, scope.filePath, current);
  }
  await mkdir(path.dirname(scope.filePath), { recursive: true });
  await writeFile(scope.filePath, persisted, "utf8");
  if (await readFile(scope.filePath, 'utf8') !== persisted) throw new Error('任务树落盘回读不一致，不能报告成功');
  await writeCurrentVersion(persisted, scope.tree);
  return { persisted, changes, receiptVerification: { readBack: true, sha256: crypto.createHash('sha256').update(persisted).digest('hex') } };
}

const DEEPSEEK_TASK_TREE_TOOLS = Object.freeze([
  {type:'function',function:TREE_CATALOG_TOOL},
  {
    type: 'function', function: {
      name: 'task_tree_summary', description: '读取当前主树地图摘要及折叠根最新状态，不自动展开子树后代；需要细节再读完整主树或指定子树。',
      parameters: { type: 'object', properties: { treeId: { type: 'string' } }, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "task_tree_focus",
      description: "读取当前任务树的 Current、Next、NextIdea、根目标和指定节点摘要。开始或恢复任务前必须调用。",
      parameters: { type: "object", properties: { treeId: { type: "string" }, nodeId: { type: "string" } }, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "task_tree_read",
      description: "读取当前任务树的完整 Markdown。需要理解节点关系或确认现状时调用。",
      parameters: { type: "object", properties: { treeId: { type: "string" } }, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "task_tree_write",
      description: "把已验证的节点字段实际写入任务树。不要只在回答中描述修改；必须调用此工具才能落盘。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["reason"],
        properties: {
          treeId: { type: "string" },
          nodeId: { type: "string", minLength: 1 },
          fields: { type: "object", minProperties: 1, additionalProperties: { type: "string" } },
          markdown: { type: 'string', description: '完整任务树 Markdown，用于新增节点/边；与 nodeId+fields 二选一。先读取最新树，保留原节点和 GraphState。' },
          ...TREE_RESTRUCTURE_PROPERTIES,
          reason: { type: "string", minLength: 1 }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "task_tree_subtree",
      description: '为独立子问题分枝：write 传 foldRoot、path、children:[{id,title,fields}] 即可，自动连接并保留旧节点、成果；支持多层子树。每个title必须是具体主题。复杂关系也可传完整markdown代替children，此时 mode=attach 保留父画布，mode=fold折叠已有后代。write同时保存子树和父节点索引，返回parentPath、title、changes；read/context读取现有子树。节点ID只用ASCII字母、数字、下划线、横线，中文用于标题和字段。',
      parameters: {type:'object',additionalProperties:false,required:['action','path'],properties:{
        treeId:{type:'string'},action:{type:'string',enum:['read','context','write','sync_stub']},
        path:{type:'string',description:'例如 subtrees/N9-subtree.md'},foldRoot:{type:'string'},
        markdown:{type:'string'},children:SUBTREE_CHILDREN_SCHEMA,title:{type:'string',description:'使用children时可同时指定父主题题目，自动同步父入口与子树根。'},reason:{type:'string'},mode:{type:'string',enum:['attach','fold']}
      }}
    }
  },
  {
    type: "function",
    function: {
      name: "task_tree_check_compact",
      description: "可选的篇幅与格式提示，仅供参考，不阻塞写入或完成。不要为了提示重写其它分支。",
      parameters: { type: "object", properties: { treeId: { type: "string" }, files: {type:'array',items:{type:'string'}} }, additionalProperties: false }
    }
  }
]);

function deepSeekTaskTreeTools() {
  return DEEPSEEK_TASK_TREE_TOOLS.map((tool) => ({ ...tool, function: { ...tool.function, parameters: { ...tool.function.parameters, properties: { ...(tool.function.parameters?.properties || {}) } } } }));
}

async function readDeepSeekTreeScope(body = {}) {
  const scope = await resolveRequestedTree("http://127.0.0.1", body);
  if (!scope) throw new Error(`任务树不存在（treeId=${String(body.treeId || body.tree || "(active)")}）`);
  const markdown = existsSync(scope.filePath) ? await readFile(scope.filePath, "utf8") : starterTreeMarkdown(scope.tree);
  return { ...scope, markdown };
}

async function findDeepSeekNode(scope, nodeId, markdown=scope.markdown) {
  return findLinkedTreeNode({projectRoot,treeFile:scope.tree.path,markdown},nodeId);
}

async function buildDeepSeekTaskTreeSystemPrompt({ nodeId = "", treeScope = null } = {}) {
  const scope = treeScope || await readDeepSeekTreeScope({});
  const checkpoint = buildTaskTreeCheckpointContext({ activeTree: scope.tree, markdown: scope.markdown });
  const node = (await findDeepSeekNode(scope,nodeId))?.node;
  const rules = [
    CONTENT_TREE_OWNERSHIP,
    "你正在通过任务图 IDE 的 DeepSeek 工具桥接工作，不是只生成代码树的聊天问答。",
    '中间进度和最终答复以中文为主；说明已取得的实际结果。最终答复直接回答用户问题，交代结论、依据、未解决问题，文件使用项目相对路径。主项目合入与验收状态由宿主另行显示，不在业务答复中添加“待宿主整合”模板。不得把收到请求、读完上下文或打印树形文本当成任务完成。',
    'IDE 的篇幅、格式、12 KiB 精炼检查只作提示，不阻塞本节点工作。不要为解决这类提示反复读文件、压缩整棵树、改变其它分支；保存当前节点实际成果即可。工具参数或误覆盖保护失败时仅修正该问题。需要折叠已有分支时保留原子节点 ID，宿主会迁移真实后代，而不是要求换一批新 ID。不要为了 gate 增加用户未要求的步骤。',
    "任务树修改必须落盘，回答中的代码树不算修改。已有节点字段用 task_tree_write(nodeId,fields,reason)。新增主树节点使用完整 markdown；用户要求重构删除时，传 deleteNodeIds 精确声明删除节点、expectedSha256 使用 task_tree_read 的 sha256，保留 GraphState 焦点和有效边，版本冲突重新读取并合并。展开分支用 task_tree_subtree(action=write,path,foldRoot,markdown,reason)：一次保存独立子树并链接主树索引，不能把子树正文传给 task_tree_write，也不能给 task_tree_write 传 path。",
    '示例：展开 N9 身体底盘，调用 task_tree_subtree，action="write"，path="subtrees/N9-subtree.md"，foldRoot="N9"，markdown 为含 N9、睡眠/习惯/时间子节点、GraphState 和二元 Edges 的完整子树；标题后注明 > Fold root: N9。原 ROOT 和收入分支不能消失。多个独立分支可以同轮提出工具调用。',
    '节点 ID 仅含 ASCII 英文字母、数字、下划线、横线，例如 N9_1、N9_SLEEP；不要生成中文 ID 或 N9.1。边 ID 以 E 开头且仅含同一字符集；中文用于标题和正文。子树根节点的现有字段由宿主从最新主树保留，不必重复生成其原文；只生成本次变化和新子节点的必要内容（问题、当前方法、可判定标准、下一步）。不要为了占位输出大量空字段、位置/尺寸或重复背景；这不是截断内容。先展开用户要求的分支，不为篇幅提示修改其它分支。',
    '完整调用示例（同样适用于每个分支，不是只生成子节点之间的边）：\n'+JSON.stringify({tool:'task_tree_subtree',arguments:{action:'write',path:'subtrees/N9-subtree.md',foldRoot:'N9',reason:'展开睡眠行动',markdown:'# LLM Task Graph Subtree\n\n> Fold root: N9\n\n## N9 - 身体底盘\n\n## N9_1 - 睡眠基线\n- Problem: 如何了解当前睡眠与精力？\n- Approach: 先记录实际作息，不编造健康信息。\n- Metrics: 三天记录含入睡、起床与精力。\n- NextIdea: 记录今天的作息与白天精力。\n\n# GraphState\n- Current: N9\n- Next: N9_1\n\n# Edges\n## E9_1 - 基线\n- Endpoints: N9, N9_1\n- Label: 先了解底盘\n'}})+'\n每个子节点必须通过二元边与折叠根直接或间接连接；边不能只连子节点而把根悬空。计数使用工具返回的 childCount、addedNodeIds，不能重复计算主树索引根。',
    '按当前任务类型选技能。生活规划/改树不是 IDE 工程任务：不要研究 server.js、启动器、运行元数据或当前会话工具日志来推断子树协议。先用树工具理解目标，按路由读必要完整协议，再写树；read_file 和只读树工具可同一轮批量调用。协议或接口错误只修正提示的参数，不重试相同失败调用。无执行流程脚本是正常状态，无需为此创建流程或研究代码。',
    "宿主已在首轮前通过 task_tree_focus、task_tree_summary 提供目标节点及新鲜主树地图摘要；折叠分支只含根摘要，不自动展开其后代。你自行决定是否需要 task_tree_read（完整主树）或 task_tree_subtree(action=read,path)（指定子树全文）。修改整树或子树全文前必须读取相应最新原文；只改节点字段无需读完整树。写入后按已回读核验的 changes 报告实际变化；任务已达成且无错误时结束，不为重复核查再开回合。",
    "只写已经从用户要求或项目证据确认的事实；节点字段使用简洁中文。不要把 Markdown 代码块、命令、原始日志塞进语义字段。",
    "不要修改 GraphState.Current、Next、NextPlan，除非用户明确要求改变焦点；NextPlan 只是备忘。",
    `当前执行节点：${node ? `${node.id} - ${node.title}` : nodeId || "由用户在对话中指定"}`,
    `任务树文件：${scope.tree.path}`,
    `任务树 ID（不是文件名）：${scope.tree.id}。工具省略 treeId 自动使用此树。`,
    checkpoint,
    "宿主会加载全局/项目 AGENTS 并运行已配置 Hook；用 skills_read 读取路由命中的完整 Skill，遵守其适用条件。当前用户选择的节点高于全局 Next；不得转而执行旧 NextIdea。"
  ];
  return rules.filter(Boolean).join("\n\n");
}

function buildIsolatedNodeSystemPrompt({ nodeId, treeScope }) {
  // Shared runtime owns global rules/Hook and the fresh tree summary. This
  // layer supplies only the selected-node scope and its execution mechanics.
  return [
    `执行节点：${nodeId}。用户本轮要求与所选节点优先；摘要中的全局 Current/Next 仅作背景，不是本轮任务。`,
    ADAPTIVE_NODE_INSTRUCTIONS,
    CONTENT_TREE_OWNERSHIP,
    `当前树：${treeScope.tree.id}（${treeScope.tree.path}）。本轮位于独立 Git 工作区；代码与任务树修改先在此落盘，完成后由宿主合并到主项目。`,
    '最终答复直接交付业务结果，报告链接使用项目相对路径；合入与验收状态由宿主显示，不添加“待宿主整合”模板。实验对比写出已测结果、比较口径、时间/token（有记录才写）和建议，缺少的明确说明，不把计划或旧实验冒充新实验。已有证据可复用，先核对是否能回答当前问题，再补缺口；保存且核对成功的同一成果不为改写措辞重复生成或复验。',
    '主树摘要与所选节点已由宿主预读；仅在缺少细节或状态已变化时补读。围绕本轮交付实施；当前任务中可分别追踪的实质子问题及时分枝，具体命名，不为预先写满树延迟执行。',
    '现有子树先用 task_tree_subtree(action=read,path) 读取；action=write 同时保存并链接父节点，无需重复 sync_stub。先复用来源树中同一主题的已有节点；确有独立新主题才新增节点或链接子树。用户明确要求独立新树才用 task_tree_registry(create/register)；changes 是实际落盘差异。',
    '当前工作区可能基于稍早快照；不要猜测其他 Agent 的未合并结果。需要它们的真实结果时说明依赖，宿主合并后再继续。'
  ].join('\n\n');
}

async function executeDeepSeekTaskTreeTool(name, args = {}) {
  const definition = DEEPSEEK_TASK_TREE_TOOLS.find(t=>t.function.name===name);
  if (!definition) throw new Error(`未知任务树工具：${name}`);
  validateToolArguments(definition.function.parameters,args);
  if (name === TREE_CATALOG_TOOL.name) {
    if (args.action === 'list') return {ok:true,...await refreshTreeRegistry()};
    if (!args.id || !args.title) throw new Error('新建/接入独立树需要 id 和 title');
    if (args.action === 'register' && (!args.path || args.markdown !== undefined)) throw new Error('register 需要已有 path，不传 markdown');
    const {action,...input} = args;
    const added = await addTree({projectRoot,registryFile:treeRegistryFile,input:{...input,createFile:true,registerExisting:action==='register'}});
    treeRegistry = added.registry;
    return {ok:true,...added,treeId:added.tree.id,path:added.tree.path,url:`/?tree=${encodeURIComponent(added.tree.id)}`};
  }
  const scope = await readDeepSeekTreeScope(args);
  if (name === 'task_tree_summary') return { ok: true, ...await readTreeSummary({ projectRoot, tree: scope.tree, markdown: scope.markdown, persist: true }) };
  if (name === "task_tree_focus") {
    const focus = extractTaskTreeTurnFocus({ activeTree: scope.tree, markdown: scope.markdown });
    const wanted = String(args.nodeId || focus.nextId);
    const found=await findDeepSeekNode(scope,wanted);
    return { ok: true, treeId: scope.tree.id, treePath: scope.tree.path, focus, node: found?.node || null, nodePath:found?.path || scope.tree.path };
  }
  if (name === "task_tree_read") return { ok: true, treeId: scope.tree.id, treePath: scope.tree.path, markdown: scope.markdown,sha256:crypto.createHash('sha256').update(scope.markdown).digest('hex') };
  if (name === 'task_tree_subtree') {
    const file = resolveSubtreeFilePath(args.path);
    if (!file) throw new Error('子树 path 必须为 subtrees/ 下的 .md 文件');
    if (args.action === 'read' || args.action === 'context') {
      if (!existsSync(file)) throw new Error('子树尚不存在；创建时使用 action=write、foldRoot、markdown、reason');
      const markdown = await readFile(file,'utf8');
      return {ok:true,path:args.path,markdown,...(args.action==='context'?buildSubtreeAgentContext(scope.markdown,markdown,args.path):{})};
    }
    if(scope.tree.editable===false) throw new Error('任务树是只读的');
    if (!String(args.reason || '').trim()) throw new Error('保存子树需要 reason');
    return queueTreeWrite(scope.filePath,async()=>{
      const source = await readFile(scope.filePath,'utf8');
      const previous = existsSync(file) ? await readFile(file,'utf8') : '';
      if(args.children!==undefined&&args.markdown!==undefined)throw new Error('children 与 markdown 二选一');
      const rootId = args.foldRoot || parseSubtreeFoldRoot(args.markdown||previous);
      const linked=await readLinkedTreeFiles({projectRoot,treeFile:scope.tree.path,markdown:source});
      const candidates=linked.filter(entry=>entry.file!==file&&entry.nodes.some(node=>node.id===rootId));
      const owner=candidates.find(entry=>entry.nodes.some(node=>node.id===rootId&&node.fields.SubtreeFile?.trim()===args.path))||candidates.at(-1);
      if(!owner)throw new Error(`当前树中没有折叠根节点 ${rootId||'(empty)'}`);
      const current=owner.markdown;
      let markdown = args.action === 'sync_stub' ? previous : args.markdown;
      if(args.title!==undefined&&args.children===undefined)throw new Error('title 与 children 一起使用；完整markdown请直接修改根标题');
      if(args.children!==undefined)markdown=buildSubtreeBranches(current,{rootId,previous,children:args.children,title:args.title});
      if (typeof markdown !== 'string' || !markdown) throw new Error('write 需要完整 markdown；sync_stub 需要已有子树');
      assertRenderableTree(markdown);
      if (!rootId || (parseSubtreeFoldRoot(markdown) && parseSubtreeFoldRoot(markdown)!==rootId)) throw new Error('foldRoot 必须与正文 > Fold root: 一致');
      const parent = parseTreeNodeFields(current).find(n=>n.id===rootId);
      if (!parent) throw new Error(`主树中没有折叠根节点 ${rootId}`);
      if (parent.fields.SubtreeFile?.trim() && parent.fields.SubtreeFile.trim()!==args.path) throw new Error(`此节点已有子树 ${parent.fields.SubtreeFile}，请读该文件并更新，勿替换路径`);
      const previousRoot=previous && parseSubtreeFoldRoot(previous);
      if(previous && previousRoot!==rootId && !(args.mode==='attach' && !previousRoot)) throw new Error('该子树文件已属于其它折叠根，不能覆盖');
      if(parseTreeNodeFields(current).some(n=>n.id!==rootId && n.fields.SubtreeFile?.trim()===args.path)) throw new Error('该子树文件已被其它折叠根使用，不能覆盖');
      const fold=planSubtreeFold(current,markdown,{rootId,previous,...(args.children!==undefined?{mode:'attach'}:args.mode!==undefined?{mode:args.mode}:{})});
      markdown=fold.subtreeMarkdown;
      assertRenderableTree(markdown);
      const parsed=parseTreeNodeFields(markdown);
      const moved=new Set(fold.movedNodeIds);
      for(const node of parsed.filter(n=>n.id!==rootId && !moved.has(n.id) && !parseTreeNodeFields(previous).some(old=>old.id===n.id))){
        const existing=await findDeepSeekNode(scope,node.id,source);
        if(existing) throw new Error(`节点 ${node.id} 已存在于 ${existing.path}，请为新子节点选择唯一 ID`);
      }
      const compactFields={Folded:'true',SubtreeFile:args.path,SubtreeCount:String(parsed.length)};
      for (const key of ['Approach','Input','Output','Metrics','Notes','CurrentResult','RootCauseAnalysis','CaseStudy','NextIdea','SelectedSkills']) compactFields[key]='';
      const rootNode=parsed.find(node=>node.id===rootId);
      for(const key of ['Problem','CurrentResult'])compactFields[key]=(rootNode.fields[key]||'').trim();
      const rootTitle=rootNode.title;
      const patched=patchNodeFields(fold.markdown,rootId,compactFields).markdown.replace(new RegExp(`^##\\s+${rootId}\\s+-[^\\n]*`,'m'),()=>`## ${rootId} - ${rootTitle}`);
      await mkdir(path.dirname(file),{recursive:true});
      if(previous) await backupSubtreeFile(args.path,args.reason);
      await writeFile(file,markdown,'utf8');
      if(await readFile(file,'utf8')!==markdown) throw new Error('子树落盘回读不一致，不能报告成功');
      let persisted;
      if(owner.file===scope.filePath)persisted=await persistTreeMarkdown(scope,patched,{reason:args.reason,source:'deepseek-tool',backup:true});
      else {
        await backupSubtreeFile(owner.path,args.reason);
        await writeFile(owner.file,patched,'utf8');
        if(await readFile(owner.file,'utf8')!==patched)throw new Error('父子树落盘回读不一致，不能报告成功');
        persisted={changes:diffTreeMarkdown(current,patched),receiptVerification:{readBack:true,sha256:crypto.createHash('sha256').update(patched).digest('hex')}};
      }
      const unchangedSiblings=!persisted.changes.some(c=>c.nodeId!=='GraphState'&&c.nodeId!==rootId&&!moved.has(c.nodeId));
      const unchangedGraphState=!persisted.changes.some(c=>c.kind==='graph-state');
      if(!unchangedSiblings || !unchangedGraphState) throw new Error('折叠改变了其它分支或焦点，不能报告成功');
      const changes=[...diffTreeMarkdown(previous,markdown).map(c=>({...c,path:args.path})),...persisted.changes.map(c=>({...c,path:owner.path,...(c.kind==='node-removed'&&moved.has(c.nodeId)?{relocatedTo:args.path}:{})}))];
      const foldReceipt={mainRootIsIndexOnly:true,rootDetailsPath:args.path,migratedNodeIds:fold.movedNodeIds,unchangedSiblings,unchangedGraphState,
        indexFields:['Folded','SubtreeFile','SubtreeCount'],rootFieldsStoredInSubtree:Object.keys(parsed.find(n=>n.id===rootId)?.fields || {}),
        renamedEdges:fold.renamedEdges,retainedMainEdges:fold.retainedMainEdges,
        meaning:'折叠是存储迁移，不是丢失：主树根的细节字段按约定清空为索引，完整根字段和内部节点、边在子树中。不要把这些索引差异恢复回主树；焦点工具会读取子树里的真实节点。'};
      return {ok:true,path:args.path,parentPath:owner.path,foldRoot:rootId,title:rootTitle,nodeCount:parsed.length,childCount:parsed.length-1,movedNodeIds:fold.movedNodeIds,addedNodeIds:parsed.filter(n=>n.id!==rootId&&!moved.has(n.id)&&!parseTreeNodeFields(previous).some(old=>old.id===n.id)).map(n=>n.id),changes,changedNodeIds:changedNodeIds(changes),foldReceipt,receiptVerification:{readBack:true,sha256:crypto.createHash('sha256').update(markdown).digest('hex'),main:persisted.receiptVerification}};
    });
  }
  if (name === "task_tree_check_compact") {
    const files = args.files?.length ? args.files : [scope.tree.path];
    const reports=[];
    for(const rel of files){
      const file=rel===scope.tree.path?scope.filePath:resolveSubtreeFilePath(rel);
      if(!file || !existsSync(file)) throw new Error(`没有可检查的树文件 ${rel}`);
      reports.push(inspectTreeMarkdown(await readFile(file,'utf8'),{file:rel,maxBytes:file===scope.filePath&&scope.active?ACTIVE_METHOD_TREE_MAX_BYTES:0}));
    }
    const violations=reports.flatMap(r=>r.violations),longLines=reports.flatMap(r=>r.longLines);
    return { ok: true, advisory: true, violations,longLines, guidance:'篇幅和格式仅供参考，不阻塞本次任务；不需要为了这些提示重写整树或其它分支。' };
  }
  if (name !== "task_tree_write") return { ok: false, error: `未知任务树工具：${name}` };

  const nodeId = String(args.nodeId || "").trim();
  const fields = args.fields && typeof args.fields === "object" && !Array.isArray(args.fields) ? args.fields : null;
  const reason = String(args.reason || "").trim();
  const fullWrite = typeof args.markdown === 'string';
  if(!fullWrite&&(args.deleteNodeIds!==undefined||args.expectedSha256!==undefined))throw new Error('结构重构参数只能与完整 markdown 一起使用');
  if (!reason || (fullWrite ? Boolean(nodeId || fields) : (!nodeId || !fields || !Object.keys(fields).length))) throw new Error('需要 reason；markdown 与 nodeId+fields 二选一');
  for (const key of Object.keys(fields || {})) {
    if (!/^(Position|Size|Completion|Problem|Approach|Input|Output|Metrics|Notes|CodeLoc|CurrentResult|RootCauseAnalysis|CaseStudy|NextIdea|SelectedSkills|Folded|SubtreeFile|SubtreeCount|ReadStatus|ReadFingerprint)$/.test(key)) throw new Error(`不支持节点字段：${key}`);
    if (/^(Current|Next|NextPlan|Chain|ChainForceNext)$/.test(key)) throw new Error(`${key} 属于 GraphState，不能通过节点字段写入`);
  }
  if (scope.tree.editable === false) throw new Error("任务树是只读的");
  const result = await queueTreeWrite(scope.filePath, async () => {
    const current = existsSync(scope.filePath) ? await readFile(scope.filePath, "utf8") : starterTreeMarkdown(scope.tree);
    if(!fullWrite){
      const located=await findDeepSeekNode(scope,nodeId,current);
      if(located && located.file!==scope.filePath){
        const next=patchNodeFields(located.markdown,nodeId,fields);
        await backupSubtreeFile(located.path,reason);
        await writeFile(located.file,next.markdown,'utf8');
        if(await readFile(located.file,'utf8')!==next.markdown) throw new Error('子节点落盘回读不一致，不能报告成功');
        return {applied:next.applied,changes:diffTreeMarkdown(located.markdown,next.markdown),treePath:located.path,receiptVerification:{readBack:true,sha256:crypto.createHash('sha256').update(next.markdown).digest('hex')}};
      }
    }
    const patched = fullWrite ? { markdown: args.markdown, applied: ['markdown'] } : patchNodeFields(current, nodeId, fields);
    if (fullWrite) assertMainTreeWrite(current,patched.markdown,{...args,subtree:scope.tree.path.startsWith('subtrees/')});
    const parsedNodes = parseTreeNodeFields(patched.markdown);
    if (!parsedNodes.length || !/^# GraphState\s*$/m.test(patched.markdown) || !/^# Edges\s*$/m.test(patched.markdown)) throw new Error('必须提交可解析的任务树节点、GraphState、Edges，而不是代码块或 ASCII 树');
    if (new Set(parsedNodes.map(n => n.id)).size !== parsedNodes.length) throw new Error('节点 ID 重复');
    const persisted = await persistTreeMarkdown(scope, patched.markdown, { reason, source: "deepseek-tool", backup: true });
    return { ...persisted, applied: patched.applied };
  });
  return { ok: true, treeId: scope.tree.id, treePath: result.treePath || scope.tree.path, applied: result.applied, changes: result.changes, changedNodeIds: changedNodeIds(result.changes), receiptVerification: result.receiptVerification };
}

function resolveOpenWebSearchDir() {
  return resolveSearchInstallation(kitDir, projectRoot).dir;
}

function openWebSearchLogDir() {
  const base = process.env.LOCALAPPDATA || process.env.HOME || process.cwd();
  const hash = crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 12);
  return path.join(base, "LLMTaskTree", "logs", hash);
}

function openWebSearchLauncherLogs() {
  const dir = openWebSearchLogDir();
  return {
    dir,
    log: path.join(dir, "open-websearch-launcher.log"),
    err: path.join(dir, "open-websearch-launcher.err.log")
  };
}

async function cleanupLegacyOpenWebSearchLauncherLogs() {
  for (const name of ["open-websearch-launcher.log", "open-websearch-launcher.err.log"]) {
    const legacy = path.join(projectRoot, name);
    if (!existsSync(legacy)) continue;
    try {
      await unlink(legacy);
    } catch {
      // Legacy file may still be locked by an old daemon; ignore.
    }
  }
}

async function testOpenWebSearchDaemon(baseUrl) {
  try {
    const response = await fetch(joinUrl(baseUrl, "/health"), { signal: AbortSignal.timeout(1500) });
    const data = await response.json();
    return response.ok && data.status === "ok";
  } catch {
    return false;
  }
}

async function buildOpenWebSearch(dir) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  if (!existsSync(path.join(dir, "node_modules"))) {
    await execFileAsync(npm, ["install"], { cwd: dir, timeout: 300000, windowsHide: true });
  }
  await execFileAsync(npm, ["run", "build"], { cwd: dir, timeout: 120000, windowsHide: true });
}

async function ensureOpenWebSearchDaemon() {
  const config = await loadWebSearchConfig();
  if (config.provider !== "openwebsearch") return { ok: true, skipped: true };
  const env = await loadLocalEnv();
  const baseUrl = config.baseUrl || env.WEB_SEARCH_BASE_URL || "http://127.0.0.1:3210";
  if (await testOpenWebSearchDaemon(baseUrl)) {
    return { ok: true, baseUrl, running: true };
  }
  if (openWebSearchDaemonPromise) return openWebSearchDaemonPromise;
  openWebSearchDaemonPromise = (async () => {
    const {dir, entry, packaged} = resolveSearchInstallation(kitDir, projectRoot);
    const logs = openWebSearchLauncherLogs();
    await mkdir(logs.dir, { recursive: true }).catch(() => {});
    if (!existsSync(entry)) {
      if (!existsSync(path.join(dir, "package.json"))) {
        throw new Error(`共享搜索服务尚未安装：${dir}。请在 IDE 安装目录运行 npm ci --ignore-scripts；免 key 的 Open-WebSearch 不需要搜索 API key。`);
      }
      if(packaged) throw new Error('Open-WebSearch 发布包入口缺失，请在 IDE 安装目录重新运行 npm ci --ignore-scripts；无需编译发布包。');
      try {
        await buildOpenWebSearch(dir);
      } catch (error) {
        await writeFile(logs.err, `open-webSearch build failed: ${error.message}\n`, "utf8").catch(() => {});
        throw new Error(`open-webSearch build failed: ${error.message}. Run: cd "${dir}" && npm install && npm run build`);
      }
    }
    if (!existsSync(entry)) {
      throw new Error(`open-webSearch is not built at ${entry}. Run setup-open-websearch.ps1.`);
    }
    const url = new URL(baseUrl.startsWith("http") ? baseUrl : `http://${baseUrl}`);
    if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw new Error(`远程搜索服务不可达：${baseUrl}；不会在本机冒充启动远程服务。`);
    const daemonHost = url.hostname || "127.0.0.1";
    const daemonPort = url.port || "3210";
    const engines = String(env.OPEN_WEBSEARCH_ENGINES || "");
    const searchMode = String(env.OPEN_WEBSEARCH_SEARCH_MODE || "request");
    const defaultEngine = engines.split(",").map((item) => item.trim()).filter(Boolean)[0] || "duckduckgo";
    const childEnv = searchDaemonEnvironment({
      ...await localNetworkEnvironment({...process.env,...env}),
      OPEN_WEBSEARCH_DAEMON_HOST: daemonHost,
      OPEN_WEBSEARCH_DAEMON_PORT: daemonPort,
      DEFAULT_SEARCH_ENGINE: defaultEngine,
      ALLOWED_SEARCH_ENGINES: engines,
      SEARCH_MODE: searchMode
    });
    const logHandle=await open(logs.log,'a'),errHandle=await open(logs.err,'a');
    let child;
    try {child = spawn(process.execPath, [entry, "serve", "--host", daemonHost, "--port", daemonPort], {
      cwd: dir,
      detached: true,
      stdio: ['ignore',logHandle.fd,errHandle.fd],
      windowsHide: true,
      env: childEnv
    });}finally{await logHandle.close();await errHandle.close();}
    let launchError;
    child.on('error',error=>{launchError=error;});
    child.unref();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await testOpenWebSearchDaemon(baseUrl)) {
        return { ok: true, baseUrl, running: true, started: true, dir };
      }
      if(launchError)throw new Error(`搜索服务启动失败：${launchError.message}。详见 ${logs.err}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`open-webSearch daemon failed to start at ${baseUrl}. See ${logs.err}`);
  })().finally(() => {
    openWebSearchDaemonPromise = null;
  });
  return openWebSearchDaemonPromise;
}

async function getOpenWebSearchStatus() {
  const config = await loadWebSearchConfig();
  if (config.provider !== "openwebsearch") {
    return { provider: config.provider || "", enabled: config.enabled, reachable: null, dir: resolveOpenWebSearchDir() };
  }
  const env = await loadLocalEnv();
  const baseUrl = config.baseUrl || env.WEB_SEARCH_BASE_URL || "http://127.0.0.1:3210";
  const dir = resolveOpenWebSearchDir();
  const built = existsSync(resolveSearchInstallation(kitDir,projectRoot).entry);
  const reachable = await testOpenWebSearchDaemon(baseUrl);
  return {
    provider: "openwebsearch",
    enabled: config.enabled,
    baseUrl,
    dir,
    built,
    reachable,
    logs: openWebSearchLauncherLogs()
  };
}
const homeDir = process.env.USERPROFILE || process.env.HOME || "";
let knowledgeReindexJob = {
  running: false,
  stage: "idle",
  message: "",
  error: "",
  startedAt: "",
  finishedAt: "",
  totalFiles: 0,
  processedFiles: 0,
  totalChunks: 0,
  embeddedChunks: 0,
  percent: 0
};

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml; charset=utf-8"
};

/**
 * The chat widget's sandbox, which is the only foreign origin allowed to reach this server.
 *
 * Scoped deliberately: a bare `*` would let any page a browser visits read and rewrite the local
 * task tree.
 */
const EMBED_ORIGIN = /^(codex-sandbox|https):\/\/[\w.-]+\.oaiusercontent\.com$/;

/**
 * Chrome treats a request from that sandbox to 127.0.0.1 as public-to-private and preflights it,
 * refusing everything - scripts, styles, fetch, even the frame - until the server opts in. Without
 * this the failures are silent and identical to a server that is not running.
 */
function applyEmbedAccess(req, res) {
  const origin = req.headers.origin;
  if (!origin || !EMBED_ORIGIN.test(origin)) return false;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-credentials", "true");
  res.setHeader("vary", "Origin");
  if (req.headers["access-control-request-private-network"]) {
    res.setHeader("access-control-allow-private-network", "true");
  }
  if (req.method === "OPTIONS") {
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", req.headers["access-control-request-headers"] || "content-type");
    res.setHeader("access-control-max-age", "600");
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

function send(res, status, body, contentType = "text/plain; charset=utf-8", headers = {}) {
  res.writeHead(status, { "content-type": contentType, ...headers });
  res.end(body);
}

function jsonResponse(res, status, payload, headers = {}) {
  send(res, status, JSON.stringify(payload), "application/json; charset=utf-8", headers);
}

// Weak validators cover the complete public state. Elapsed/ETA are derived
// clocks rendered by the client between snapshots; all business fields remain.
function directRunEtag(run) {
  const {elapsedMs, estimatedRemainingMs, estimateRangeMs, ...progress} = run.progress || {};
  const semantic = {...run, progress};
  return `W/"${crypto.createHash('sha256').update(JSON.stringify(semantic)).digest('hex')}"`;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  // Body treeId is the explicit execution target and wins over the viewed URL.
  const context = apiTreeContext.getStore();
  if (context && /application\/json/.test(req.headers['content-type'] || '')) {
    try { const body = JSON.parse(text); if (typeof body.treeId === 'string' && body.treeId) context.treeId = body.treeId; } catch {}
  }
  return text;
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate())
  ].join("") + "-" + [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join("");
}

function isoNow() {
  return new Date().toISOString();
}

function safeModelId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 48);
}

function sanitizeGraphId(value) {
  return String(value || "").trim().replace(/\s+/g, "_").replace(/[^\w-]/g, "");
}

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function joinUrl(baseUrl, suffix) {
  return `${normalizeBaseUrl(baseUrl)}/${String(suffix || "").replace(/^\/+/, "")}`;
}

function parseEnvText(text) {
  const values = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

async function loadLocalEnv() {
  const merged = {};
  for (const file of [globalEnvFile, envFile]) {
    if (!existsSync(file)) continue;
    const values = parseEnvText(await readFile(file, "utf8"));
    for (const [key, value] of Object.entries(values)) {
      // Blank template values must not erase a configured global secret.
      if (String(value).trim() !== "") merged[key] = value;
    }
  }
  return merged;
}

const apiConnections = createApiConnectionsStore({
  file: apiConnectionsFile(globalEnvFile),
  getDefaults: async () => connectionDefaults({ ...await loadLocalEnv(), ...process.env })
});

const progressSummaries=createProgressSummaryStore({getSignal:executionSignal,complete:(messages,job,signal)=>completeModelText({
  signal,
  cwd:projectRoot,messages,model:job.requestActivity?.model||'',
  environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,...apiTreeEnvironment(projectRoot,job.treeId||apiTreeContext.getStore()?.treeId||''),
    MODEL_AGENT_MAIN_REASONING_EFFORT:'low'}
})});

const treeReading=createTreeReadingStore({projectRoot,complete:(messages,tree,signal,onProgress)=>completeModelText({
  cwd:projectRoot,messages,signal,onProgress,
  environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,...apiTreeEnvironment(projectRoot,tree.id)}
})});

async function configuredApi(kind) {
  return configuredConnection(apiConnectionsFile(globalEnvFile), kind, connectionDefaults({ ...await loadLocalEnv(), ...process.env }));
}

function apiAgent(connection, id = 'api-knowledge', model = connection.model) {
  return { id, name: model, model, baseUrl: connection.baseUrl, apiKey: connection.apiKey,
    reasoningEffort: connection.reasoningEffort || 'auto',
    hasApiKey: Boolean(connection.apiKey), enabled: true, wireApi: 'chat', agentFile: '' };
}

function envKeySegment(value) {
  return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function envBool(value, fallback = true) {
  if (value === undefined || value === "") return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function defaultKnowledgeConfig() {
  return {
    docsDir: "knowledge",
    libraryRoot: "knowledge",
    activeLibraryId: "",
    searchAllLibraries: false,
    embedding: {
      baseUrl: "",
      apiKey: "",
      model: "",
      wireApi: "openai",
      batchSize: 64,
      concurrency: 40
    },
    chat: {
      modelId: ""
    },
    chunk: {
      maxChars: 1600,
      overlapChars: 200
    },
    retrieval: {
      diversify: true,
      maxChunksPerDoc: 1,
      candidatePoolMultiplier: 10
    }
  };
}

const RETRIEVAL_DEFAULT_TOP_K = 20;
const RETRIEVAL_MAX_TOP_K = 20;
const RETRIEVAL_WEB_DEFAULT_TOP_K = 8;
const RETRIEVAL_WEB_MAX_TOP_K = 12;
const RETRIEVAL_SNIPPET_CHARS = 1600;
const RETRIEVAL_CONTEXT_MAX_CHARS = 36000;

const WEAK_WEB_QUERY_RE = /^(现在|目前|当前|今天|何时|什么时候|几点|时间|what|how|why|when|where|who|is|are|the|a|an)$/i;

const LOW_VALUE_WEB_HOSTS = new Set([
  "beijing-time.org",
  "www.beijing-time.org",
  "time.is",
  "www.time.is",
  "timeanddate.com",
  "www.timeanddate.com",
  "worldtimeapi.org",
  "www.worldtimeapi.org",
  "www.timeanddate.cn",
  "timeanddate.cn",
  "bjtime.org",
  "www.bjtime.org",
  "quanxiaoha.com",
  "www.quanxiaoha.com"
]);

const TIME_JUNK_TEXT_RE = /北京时间|标准北京时间|在线.*校|几点几分|当前时间|现在几点|sunrise|sunset|daylength|time\.is|beijing[- ]time|汉语词语|词语[_-]?百度百科|在线标准时间/i;

async function readJsonFile(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath, value) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

function normalizeKnowledgeHistoryTurn(turn) {
  if (!turn || typeof turn !== "object") return null;
  const kind = turn.kind === "ask" ? "ask" : "search";
  const query = String(turn.query || "").trim();
  if (!query && !String(turn.answer || "").trim()) return null;
  return {
    id: String(turn.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
    createdAt: String(turn.createdAt || new Date().toISOString()),
    kind,
    query,
    answer: String(turn.answer || ""),
    summary: String(turn.summary || "").slice(0, 120),
    collapsed: turn.collapsed === true,
    referencesOpen: turn.referencesOpen === true,
    includeWeb: turn.includeWeb === true,
  };
}

async function loadKnowledgeHistory() {
  const data = await readJsonFile(knowledgeHistoryFile, { history: [] });
  const raw = Array.isArray(data?.history) ? data.history : Array.isArray(data) ? data : [];
  return raw.map(normalizeKnowledgeHistoryTurn).filter(Boolean);
}

async function saveKnowledgeHistory(history) {
  const normalized = (Array.isArray(history) ? history : [])
    .map(normalizeKnowledgeHistoryTurn)
    .filter(Boolean);
  await writeJsonFile(knowledgeHistoryFile, {
    updatedAt: isoNow(),
    history: normalized
  });
  return normalized;
}

function normalizeModelNodeTurn(turn) {
  if (!turn || typeof turn !== "object") return null;
  const models = {};
  const rawModels = turn.models && typeof turn.models === "object" ? turn.models : {};
  for (const [modelId, entry] of Object.entries(rawModels)) {
    const id = safeModelId(modelId);
    if (!id || !entry || typeof entry !== "object") continue;
    models[id] = {
      name: String(entry.name || modelId),
      answer: String(entry.answer || ""),
      ok: entry.ok !== false,
      error: String(entry.error || ""),
      elapsedMs: Number(entry.elapsedMs) || 0,
    };
  }
  const question = String(turn.question || "").trim();
  if (!question && !Object.keys(models).length) return null;
  return {
    id: String(turn.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
    createdAt: String(turn.createdAt || new Date().toISOString()),
    question,
    ...(turn.selection && typeof turn.selection === "object" ? {selection: Object.fromEntries(["treeId","path","nodeId","field","title","quote","action","threadId","sectionId","reportId","prefix","suffix","start","end","sourceHash"].map(key=>[key,String(turn.selection[key] || "")]))} : {}),
    collapsed: turn.collapsed === true,
    includeWeb: turn.includeWeb === true,
    useKnowledgeSearch: turn.useKnowledgeSearch !== false,
    summary: String(turn.summary || "").slice(0, 120),
    models
  };
}

function normalizeModelNodeConversations(data) {
  const nodes = Object.create(null);
  const rawNodes = data?.nodes && typeof data.nodes === "object" ? data.nodes : {};
  for (const [nodeId, turns] of Object.entries(rawNodes)) {
    const id = nodeId;
    if (!id || id.length > 2048 || /[\u0000-\u001f]/.test(id) || !Array.isArray(turns)) continue;
    const normalized = turns.map(normalizeModelNodeTurn).filter(Boolean);
    if (normalized.length) nodes[id] = normalized;
  }
  return nodes;
}

async function loadModelNodeConversations() {
  const data = await readJsonFile(modelNodeConversationsFile, { nodes: {} });
  return normalizeModelNodeConversations(data);
}

// A scope key is an opaque conversation identity, not a graph node ID.
// Serialize read/modify/write so different tabs cannot erase each other's replies.
let modelConversationWrites = Promise.resolve();
function updateModelNodeConversations(update) {
  const operation = modelConversationWrites.then(async()=>{
    const current = await loadModelNodeConversations();
    const normalized = normalizeModelNodeConversations({nodes: await update(current)});
    await writeJsonFile(modelNodeConversationsFile,{updatedAt:isoNow(),nodes:normalized});
    return normalized;
  });
  modelConversationWrites = operation.catch(()=>{});
  return operation;
}
function saveModelNodeConversations(nodes) {
  const incoming = normalizeModelNodeConversations({nodes});
  return updateModelNodeConversations(current=>{
    for(const [key,turns] of Object.entries(incoming)) {
      const merged=new Map((current[key]||[]).map(turn=>[turn.id,turn]));
      for(const turn of turns)merged.set(turn.id,turn);
      current[key]=[...merged.values()];
    }
    return current;
  });
}

function buildModelRunRetrievalHint({ question, nodeMarkdown, histories }) {
  const parts = [];
  for (const turns of Object.values(histories || {})) {
    for (const turn of normalizeModelConversation(turns).slice(-6)) {
      parts.push(`${turn.role === "user" ? "问" : "答"}：${turn.content.slice(0, 400)}`);
    }
  }
  parts.push(`本轮问题：${String(question || "").trim()}`);
  if (nodeMarkdown) parts.push(`当前节点：\n${String(nodeMarkdown).slice(0, 600)}`);
  return parts.filter(Boolean).join("\n\n").slice(0, 1200);
}

function resolveWorkspacePath(value, fallbackRelative) {
  const raw = String(value || fallbackRelative || "").trim();
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(projectRoot, raw);
  const root = path.resolve(projectRoot);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function sanitizeKnowledgeLibraryId(value) {
  const compact = String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return compact || "default";
}

function knowledgeLibraryIndexPath(libraryId) {
  return path.join(knowledgeIndicesDir, `${sanitizeKnowledgeLibraryId(libraryId)}.json`);
}

function relativeDocsDirFromAbsolute(absPath) {
  return path.relative(projectRoot, absPath).replace(/\\/g, "/");
}

async function resolveKnowledgeLibraryRoot(config) {
  const rootRel = String(config.libraryRoot || config.docsDir || "knowledge").trim() || "knowledge";
  return resolveWorkspacePath(rootRel, "knowledge");
}

async function discoverKnowledgeLibraries(config) {
  const rootPath = await resolveKnowledgeLibraryRoot(config);
  if (!rootPath || !existsSync(rootPath)) return [];
  const entries = await readdir(rootPath, { withFileTypes: true });
  const subdirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  if (subdirs.length) {
    return subdirs.map((name) => {
      const docsPath = path.join(rootPath, name);
      return {
        id: sanitizeKnowledgeLibraryId(name),
        label: name,
        docsDir: relativeDocsDirFromAbsolute(docsPath)
      };
    });
  }
  return [{
    id: "default",
    label: "默认",
    docsDir: relativeDocsDirFromAbsolute(rootPath)
  }];
}

async function enrichKnowledgeLibraries(config) {
  await migrateLegacyKnowledgeIndexIfNeeded(config);
  const libraries = await discoverKnowledgeLibraries(config);
  const enriched = [];
  for (const library of libraries) {
    const index = await loadKnowledgeIndex(library.id);
    const chunks = Array.isArray(index.chunks) ? index.chunks : [];
    enriched.push({
      ...library,
      indexExists: Boolean(index.createdAt && chunks.length),
      totalChunks: chunks.length,
      createdAt: index.createdAt || "",
      embeddingModel: index.embeddingModel || ""
    });
  }
  return enriched;
}

function resolveKnowledgeLibrarySelection(config, { libraryIds, searchAllLibraries } = {}) {
  const libraries = Array.isArray(config.libraries) ? config.libraries : [];
  const knownIds = new Set(libraries.map((item) => item.id));
  if (searchAllLibraries === true) {
    return libraries.map((item) => item.id);
  }
  if (Array.isArray(libraryIds) && libraryIds.length) {
    const picked = libraryIds.map((item) => sanitizeKnowledgeLibraryId(item)).filter((id) => knownIds.has(id));
    if (picked.length) return [...new Set(picked)];
  }
  const active = sanitizeKnowledgeLibraryId(config.activeLibraryId || libraries[0]?.id || "default");
  return knownIds.has(active) ? [active] : (libraries[0] ? [libraries[0].id] : ["default"]);
}

async function migrateLegacyKnowledgeIndexIfNeeded(config) {
  await mkdir(knowledgeIndicesDir, { recursive: true });
  if (!existsSync(knowledgeIndexFile)) return;
  const legacy = await readJsonFile(knowledgeIndexFile, null);
  if (!legacy || !Array.isArray(legacy.chunks) || !legacy.chunks.length) return;
  const libraries = await discoverKnowledgeLibraries(config);
  const targetId = libraries.length === 1
    ? libraries[0].id
    : sanitizeKnowledgeLibraryId(path.basename(String(legacy.docsDir || "").replace(/\\/g, "/")) || "default");
  const targetPath = knowledgeLibraryIndexPath(targetId);
  if (existsSync(targetPath)) return;
  await writeJsonFile(targetPath, {
    ...legacy,
    libraryId: targetId,
    docsDir: libraries.find((item) => item.id === targetId)?.docsDir || legacy.docsDir || ""
  });
}

async function loadKnowledgeConfig({ includeKey = false } = {}) {
  const defaults = defaultKnowledgeConfig();
  const env = await loadLocalEnv();
  const saved = await readJsonFile(knowledgeConfigFile, defaults);
  const embedding = { ...defaults.embedding, ...(saved.embedding || {}) };
  const config = {
    ...defaults,
    ...saved,
    embedding,
    chat: { ...defaults.chat, ...(saved.chat || {}) },
    chunk: { ...defaults.chunk, ...(saved.chunk || {}) },
    retrieval: { ...defaults.retrieval, ...(saved.retrieval || {}) }
  };
  config.docsDir = String(env.KNOWLEDGE_DOCS_DIR || config.docsDir || defaults.docsDir);
  config.libraryRoot = String(env.KNOWLEDGE_LIBRARY_ROOT || config.libraryRoot || config.docsDir || defaults.libraryRoot);
  config.activeLibraryId = sanitizeKnowledgeLibraryId(config.activeLibraryId || "");
  config.searchAllLibraries = config.searchAllLibraries === true;
  config.libraries = await enrichKnowledgeLibraries(config);
  if (!config.activeLibraryId && config.libraries.length) {
    config.activeLibraryId = config.libraries[0].id;
  } else if (config.activeLibraryId && !config.libraries.some((item) => item.id === config.activeLibraryId)) {
    config.activeLibraryId = config.libraries[0]?.id || "";
  }
  config.embedding.baseUrl = normalizeBaseUrl(env.KNOWLEDGE_EMBEDDING_BASE_URL || env.EMBEDDING_BASE_URL || config.embedding.baseUrl || config.embedding.base_url);
  const envEmbeddingKey = env.KNOWLEDGE_EMBEDDING_API_KEY || env.EMBEDDING_API_KEY;
  const savedEmbeddingKey = saved.embedding?.apiKey || saved.embedding?.api_key;
  config.embedding.apiKey = includeKey ? String(envEmbeddingKey || savedEmbeddingKey || "") : "";
  config.embedding.hasApiKey = Boolean(envEmbeddingKey || savedEmbeddingKey);
  config.embedding.model = String(env.KNOWLEDGE_EMBEDDING_MODEL || env.EMBEDDING_MODEL || config.embedding.model || "");
  config.embedding.batchSize = Math.max(1, Math.min(512, Number(env.KNOWLEDGE_EMBEDDING_BATCH_SIZE || env.EMBEDDING_BATCH_SIZE || config.embedding.batchSize) || defaults.embedding.batchSize));
  config.embedding.concurrency = Math.max(1, Math.min(100, Number(env.KNOWLEDGE_EMBEDDING_CONCURRENCY || env.EMBEDDING_CONCURRENCY || config.embedding.concurrency) || defaults.embedding.concurrency));
  config.chat.modelId = String(env.KNOWLEDGE_CHAT_MODEL_ID || config.chat.modelId || "");
  const api = await configuredApi('knowledge');
  if (api) {
    Object.assign(config.embedding, { baseUrl: api.baseUrl, apiKey: includeKey ? api.apiKey : '', hasApiKey: Boolean(api.apiKey), model: api.embeddingModel || '' });
    config.chat.modelId = 'api-knowledge';
    config.chat.model = api.model;
  }
  config.chunk.maxChars = Math.max(400, Math.min(6000, Number(config.chunk.maxChars) || defaults.chunk.maxChars));
  config.chunk.overlapChars = Math.max(0, Math.min(1000, Number(config.chunk.overlapChars) || defaults.chunk.overlapChars));
  config.retrieval.diversify = envBool(env.KNOWLEDGE_RETRIEVAL_DIVERSIFY, config.retrieval.diversify !== false);
  config.retrieval.maxChunksPerDoc = Math.max(1, Math.min(5, Number(env.KNOWLEDGE_RETRIEVAL_MAX_CHUNKS_PER_DOC || config.retrieval.maxChunksPerDoc) || defaults.retrieval.maxChunksPerDoc));
  config.retrieval.candidatePoolMultiplier = Math.max(2, Math.min(30, Number(env.KNOWLEDGE_RETRIEVAL_CANDIDATE_POOL_MULTIPLIER || config.retrieval.candidatePoolMultiplier) || defaults.retrieval.candidatePoolMultiplier));
  return config;
}

async function saveKnowledgeConfig(input) {
  const existing = await loadKnowledgeConfig({ includeKey: true });
  const incomingEmbedding = input?.embedding || {};
  const config = {
    ...defaultKnowledgeConfig(),
    docsDir: String(input?.docsDir || existing.docsDir || "knowledge").trim() || "knowledge",
    libraryRoot: String(input?.libraryRoot || existing.libraryRoot || existing.docsDir || "knowledge").trim() || "knowledge",
    activeLibraryId: sanitizeKnowledgeLibraryId(input?.activeLibraryId || existing.activeLibraryId || ""),
    searchAllLibraries: typeof input?.searchAllLibraries === "boolean" ? input.searchAllLibraries : existing.searchAllLibraries === true,
    embedding: {
      baseUrl: normalizeBaseUrl(incomingEmbedding.baseUrl || incomingEmbedding.base_url || existing.embedding.baseUrl),
      apiKey: String(incomingEmbedding.apiKey || incomingEmbedding.api_key || existing.embedding.apiKey || ""),
      model: String(incomingEmbedding.model || existing.embedding.model || ""),
      wireApi: String(incomingEmbedding.wireApi || incomingEmbedding.wire_api || "openai"),
      batchSize: Math.max(1, Math.min(512, Number(incomingEmbedding.batchSize || incomingEmbedding.batch_size) || existing.embedding.batchSize || 64)),
      concurrency: Math.max(1, Math.min(100, Number(incomingEmbedding.concurrency) || existing.embedding.concurrency || 40))
    },
    chat: {
      modelId: String(input?.chat?.modelId || existing.chat.modelId || "")
    },
    chunk: {
      maxChars: Math.max(400, Math.min(6000, Number(input?.chunk?.maxChars) || existing.chunk.maxChars || 1600)),
      overlapChars: Math.max(0, Math.min(1000, Number(input?.chunk?.overlapChars) || existing.chunk.overlapChars || 200))
    },
    retrieval: {
      diversify: input?.retrieval?.diversify ?? existing.retrieval?.diversify ?? true,
      maxChunksPerDoc: Math.max(1, Math.min(5, Number(input?.retrieval?.maxChunksPerDoc) || existing.retrieval?.maxChunksPerDoc || 1)),
      candidatePoolMultiplier: Math.max(2, Math.min(30, Number(input?.retrieval?.candidatePoolMultiplier) || existing.retrieval?.candidatePoolMultiplier || 10))
    }
  };
  const docsPath = resolveWorkspacePath(config.libraryRoot || config.docsDir, "knowledge");
  if (!docsPath) throw new Error("libraryRoot must stay inside this workspace");
  await mkdir(docsPath, { recursive: true });
  await mkdir(knowledgeIndicesDir, { recursive: true });
  const persisted = { ...config };
  delete persisted.libraries;
  await writeJsonFile(knowledgeConfigFile, persisted);
  return loadKnowledgeConfig();
}

async function walkMarkdownFiles(root) {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".obsidian")) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await walkMarkdownFiles(fullPath));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(fullPath);
  }
  return files;
}

function chunkMarkdown(content, { maxChars, overlapChars }) {
  const blocks = String(content || "")
    .replace(/\r\n/g, "\n")
    .split(/\n(?=#{1,6}\s)|\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks = [];
  let current = "";
  for (const block of blocks) {
    if (current && current.length + block.length + 2 > maxChars) {
      chunks.push(current.trim());
      current = overlapChars > 0 ? current.slice(-overlapChars) : "";
    }
    current = current ? `${current}\n\n${block}` : block;
    while (current.length > maxChars) {
      chunks.push(current.slice(0, maxChars).trim());
      current = overlapChars > 0 ? current.slice(maxChars - overlapChars) : current.slice(maxChars);
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function stableChunkId(relativePath, index, content) {
  return crypto
    .createHash("sha1")
    .update(`${relativePath}\n${index}\n${content}`)
    .digest("hex")
    .slice(0, 16);
}

function sha256Short(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

async function embedTexts(config, texts) {
  const embedding = config.embedding || {};
  if (!embedding.apiKey) throw new Error("missing embedding api_key");
  if (!embedding.model) throw new Error("missing embedding model");
  if (!embedding.baseUrl) throw new Error("missing embedding base_url");
  const response = await fetch(joinUrl(embedding.baseUrl, "/embeddings"), {
    method: "POST",
    headers: {
      "authorization": `Bearer ${embedding.apiKey}`,
      "content-type": "application/json"
    },
    signal:executionSignal(),
    body: JSON.stringify({ model: embedding.model, input: texts })
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`embedding non-json response: ${text.slice(0, 500)}`);
  }
  if (!response.ok) throw new Error(data.error?.message || text.slice(0, 1000));
  const vectors = (data.data || []).map((item) => item.embedding || item.vec).filter(Array.isArray);
  if (vectors.length !== texts.length) throw new Error("embedding response length mismatch");
  return vectors;
}

async function mapConcurrent(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(items.length || 1, Number(concurrency) || 1));
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      await worker(items[currentIndex], currentIndex);
    }
  });
  await Promise.all(workers);
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return -Infinity;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (!magA || !magB) return -Infinity;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function updateKnowledgeReindexJob(patch) {
  knowledgeReindexJob = {
    ...knowledgeReindexJob,
    ...patch
  };
}

function knowledgeReindexStatus() {
  const totalWork = knowledgeReindexJob.totalFiles + knowledgeReindexJob.totalChunks;
  const doneWork = knowledgeReindexJob.processedFiles + knowledgeReindexJob.embeddedChunks;
  const percent = knowledgeReindexJob.running && totalWork
    ? Math.max(1, Math.min(99, Math.round((doneWork / totalWork) * 100)))
    : knowledgeReindexJob.percent;
  return { ...knowledgeReindexJob, percent };
}

async function buildKnowledgeIndex({ libraryId, onProgress } = {}) {
  const config = await loadKnowledgeConfig({ includeKey: true });
  const libraries = await discoverKnowledgeLibraries(config);
  const targetId = sanitizeKnowledgeLibraryId(libraryId || config.activeLibraryId || libraries[0]?.id || "default");
  const library = libraries.find((item) => item.id === targetId) || libraries[0];
  if (!library) throw new Error("no knowledge library folders found under libraryRoot");
  const previousIndex = await loadKnowledgeIndex(library.id);
  const reusableEmbeddings = new Map();
  if (previousIndex.embeddingModel === config.embedding.model && Array.isArray(previousIndex.chunks)) {
    for (const chunk of previousIndex.chunks) {
      if (chunk?.id && Array.isArray(chunk.embedding)) reusableEmbeddings.set(chunk.id, chunk.embedding);
    }
  }
  const docsPath = resolveWorkspacePath(library.docsDir, library.docsDir);
  if (!docsPath) throw new Error("library docsDir must stay inside this workspace");
  await mkdir(docsPath, { recursive: true });
  await mkdir(knowledgeIndicesDir, { recursive: true });
  const files = await walkMarkdownFiles(docsPath);
  onProgress?.({ libraryId: library.id, libraryLabel: library.label, stage: "scan", totalFiles: files.length, processedFiles: 0, message: `扫描 ${library.label}：${files.length} 个 Markdown` });
  const chunks = [];
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const filePath = files[fileIndex];
    const info = await stat(filePath);
    const relativePath = path.relative(docsPath, filePath).replace(/\\/g, "/");
    const title = path.basename(filePath, path.extname(filePath));
    const parts = chunkMarkdown(await readFile(filePath, "utf8"), config.chunk);
    parts.forEach((content, index) => {
      chunks.push({
        id: stableChunkId(`${library.id}/${relativePath}`, index, content),
        libraryId: library.id,
        libraryLabel: library.label,
        path: relativePath,
        title,
        content,
        mtimeMs: info.mtimeMs,
        nchars: content.length
      });
    });
    onProgress?.({ libraryId: library.id, libraryLabel: library.label, stage: "chunk", processedFiles: fileIndex + 1, totalChunks: chunks.length, message: `分块 ${library.label}：${relativePath}` });
  }
  let reusedChunks = 0;
  const missingChunks = [];
  for (const chunk of chunks) {
    const existing = reusableEmbeddings.get(chunk.id);
    if (existing) {
      chunk.embedding = existing;
      reusedChunks += 1;
    } else {
      missingChunks.push(chunk);
    }
  }
  const embeddingBatchSize = Math.max(1, Math.min(512, Number(config.embedding?.batchSize) || 64));
  const embeddingConcurrency = Math.max(1, Math.min(100, Number(config.embedding?.concurrency) || 40));
  onProgress?.({
    libraryId: library.id,
    libraryLabel: library.label,
    stage: "embed",
    totalChunks: chunks.length,
    embeddedChunks: reusedChunks,
    message: missingChunks.length
      ? `${library.label}：复用 ${reusedChunks}，新 embed ${missingChunks.length}（batch=${embeddingBatchSize}, concurrency=${embeddingConcurrency}）`
      : `${library.label}：已复用全部 ${reusedChunks} 个片段`
  });
  const batches = [];
  for (let index = 0; index < missingChunks.length; index += embeddingBatchSize) {
    batches.push({
      start: index,
      chunks: missingChunks.slice(index, index + embeddingBatchSize)
    });
  }
  let completedMissingChunks = 0;
  await mapConcurrent(batches, embeddingConcurrency, async (item) => {
    const batch = item.chunks;
    const embeddings = await embedTexts(config, batch.map((chunk) => chunk.content));
    embeddings.forEach((embedding, offset) => {
      batch[offset].embedding = embedding;
    });
    completedMissingChunks += batch.length;
    onProgress?.({
      libraryId: library.id,
      libraryLabel: library.label,
      stage: "embed",
      embeddedChunks: Math.min(reusedChunks + completedMissingChunks, chunks.length),
      totalChunks: chunks.length,
      message: `${library.label}：${Math.min(reusedChunks + completedMissingChunks, chunks.length)} / ${chunks.length}`
    });
  });
  const index = {
    createdAt: isoNow(),
    libraryId: library.id,
    libraryLabel: library.label,
    docsDir: library.docsDir,
    embeddingModel: config.embedding.model,
    chunk: config.chunk,
    chunks
  };
  await writeJsonFile(knowledgeLibraryIndexPath(library.id), index);
  return index;
}

async function buildAllKnowledgeIndices({ onProgress } = {}) {
  const config = await loadKnowledgeConfig({ includeKey: true });
  const libraries = await discoverKnowledgeLibraries(config);
  if (!libraries.length) throw new Error("no knowledge library folders found under libraryRoot");
  const indices = [];
  for (let index = 0; index < libraries.length; index += 1) {
    const library = libraries[index];
    onProgress?.({
      libraryId: library.id,
      libraryLabel: library.label,
      stage: "library",
      libraryIndex: index + 1,
      libraryCount: libraries.length,
      message: `开始索引库 ${index + 1}/${libraries.length}：${library.label}`
    });
    indices.push(await buildKnowledgeIndex({
      libraryId: library.id,
      onProgress: (patch) => onProgress?.({
        ...patch,
        libraryIndex: index + 1,
        libraryCount: libraries.length
      })
    }));
  }
  return indices;
}

async function startKnowledgeReindex({ libraryId, all = false } = {}) {
  if (knowledgeReindexJob.running) return knowledgeReindexStatus();
  const config = await loadKnowledgeConfig();
  const targetLabel = all
    ? "全部知识库"
    : (config.libraries || []).find((item) => item.id === sanitizeKnowledgeLibraryId(libraryId || config.activeLibraryId))?.label || libraryId || config.activeLibraryId || "当前库";
  updateKnowledgeReindexJob({
    running: true,
    stage: "start",
    message: `准备重建索引：${targetLabel}`,
    error: "",
    startedAt: isoNow(),
    finishedAt: "",
    libraryId: all ? "all" : sanitizeKnowledgeLibraryId(libraryId || config.activeLibraryId),
    libraryLabel: targetLabel,
    totalFiles: 0,
    processedFiles: 0,
    totalChunks: 0,
    embeddedChunks: 0,
    percent: 0
  });
  const runner = all ? buildAllKnowledgeIndices : () => buildKnowledgeIndex({ libraryId: libraryId || config.activeLibraryId });
  runner({
    onProgress: (patch) => updateKnowledgeReindexJob(patch)
  }).then((result) => {
    const indices = Array.isArray(result) ? result : [result];
    const totalChunks = indices.reduce((sum, item) => sum + (item.chunks?.length || 0), 0);
    updateKnowledgeReindexJob({
      running: false,
      stage: "done",
      message: `索引已建立：${indices.length} 个库 · ${totalChunks} 个片段`,
      error: "",
      finishedAt: isoNow(),
      totalChunks,
      embeddedChunks: totalChunks,
      percent: 100
    });
  }).catch((error) => {
    updateKnowledgeReindexJob({
      running: false,
      stage: "error",
      message: "索引建立失败",
      error: error.message,
      finishedAt: isoNow(),
      percent: 0
    });
  });
  return knowledgeReindexStatus();
}

async function loadKnowledgeIndex(libraryId = "default") {
  const id = sanitizeKnowledgeLibraryId(libraryId);
  const perLibrary = await readJsonFile(knowledgeLibraryIndexPath(id), null);
  if (perLibrary && Array.isArray(perLibrary.chunks)) return perLibrary;
  if (id === "default") {
    const legacy = await readJsonFile(knowledgeIndexFile, { createdAt: "", docsDir: "", embeddingModel: "", chunks: [] });
    if (Array.isArray(legacy.chunks) && legacy.chunks.length) return legacy;
  }
  return { createdAt: "", libraryId: id, docsDir: "", embeddingModel: "", chunks: [] };
}

async function loadKnowledgeChunksForLibraries(libraryIds) {
  const merged = [];
  const meta = [];
  for (const libraryId of libraryIds) {
    const index = await loadKnowledgeIndex(libraryId);
    const chunks = Array.isArray(index.chunks) ? index.chunks : [];
    meta.push({
      libraryId,
      createdAt: index.createdAt || "",
      docsDir: index.docsDir || "",
      embeddingModel: index.embeddingModel || "",
      totalChunks: chunks.length
    });
    for (const chunk of chunks) {
      merged.push({
        ...chunk,
        libraryId: chunk.libraryId || libraryId,
        libraryLabel: chunk.libraryLabel || libraryId
      });
    }
  }
  return { chunks: merged, libraries: meta };
}

function documentKeyFromResult(item) {
  const libraryPrefix = item?.libraryId ? `${item.libraryId}/` : "";
  return `${libraryPrefix}${String(item?.path || item?.title || item?.id || "").trim()}`.toLowerCase() || "(unknown)";
}

function diversifyResultsByDocument(results, limit, { maxPerDoc = 1 } = {}) {
  if (!Array.isArray(results) || !results.length) return [];
  const cap = Math.max(1, Number(limit) || results.length);
  const perDoc = Math.max(1, Number(maxPerDoc) || 1);
  const buckets = new Map();
  for (const item of results) {
    const key = documentKeyFromResult(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const diversified = [];
  const docCounts = new Map();
  const keys = [...buckets.keys()];
  while (diversified.length < cap) {
    let added = false;
    for (const key of keys) {
      const bucket = buckets.get(key);
      const used = docCounts.get(key) || 0;
      if (used >= perDoc || !bucket?.length) continue;
      diversified.push(bucket[used]);
      docCounts.set(key, used + 1);
      added = true;
      if (diversified.length >= cap) break;
    }
    if (!added) break;
  }
  return diversified;
}

async function searchKnowledge(query, { topK = 6, libraryIds, searchAllLibraries } = {}) {
  const text = String(query || "").trim();
  if (!text) throw new Error("query is required");
  const config = await loadKnowledgeConfig({ includeKey: true });
  const selectedLibraryIds = resolveKnowledgeLibrarySelection(config, { libraryIds, searchAllLibraries });
  const { chunks, libraries: libraryMeta } = await loadKnowledgeChunksForLibraries(selectedLibraryIds);
  if (!chunks.length) {
    const labels = (config.libraries || []).filter((item) => selectedLibraryIds.includes(item.id)).map((item) => item.label).join("、") || "选定知识库";
    throw new Error(`knowledge index is empty for ${labels}; rebuild it first`);
  }
  const embeddingModels = [...new Set(libraryMeta.map((item) => item.embeddingModel).filter(Boolean))];
  if (embeddingModels.length > 1) {
    throw new Error(`embedding model mismatch across libraries: ${embeddingModels.join(", ")}`);
  }
  if (embeddingModels[0] && embeddingModels[0] !== config.embedding.model) {
    throw new Error(`embedding model mismatch: index=${embeddingModels[0]}, config=${config.embedding.model}`);
  }
  const retrieval = config.retrieval || {};
  const diversify = retrieval.diversify !== false;
  const maxChunksPerDoc = Math.max(1, Math.min(5, Number(retrieval.maxChunksPerDoc) || 1));
  const poolMultiplier = Math.max(2, Math.min(30, Number(retrieval.candidatePoolMultiplier) || 10));
  const limit = Math.max(1, Math.min(RETRIEVAL_MAX_TOP_K, Number(topK) || RETRIEVAL_DEFAULT_TOP_K));
  const [queryEmbedding] = await embedTexts(config, [text]);
  const queryTokens = tokenize(text);
  const ranked = chunks
    .map((chunk) => {
      const vectorScore = cosineSimilarity(queryEmbedding, chunk.embedding);
      const textScore = lexicalKnowledgeScore(chunk, queryTokens, text);
      const score = Number.isFinite(vectorScore)
        ? (vectorScore * 0.82) + (textScore * 0.18)
        : textScore;
      return {
        id: chunk.id,
        libraryId: chunk.libraryId,
        libraryLabel: chunk.libraryLabel,
        path: chunk.path,
        title: chunk.title,
        content: chunk.content,
        score,
        vectorScore,
        textScore,
        nchars: chunk.nchars
      };
    })
    .filter((item) => Number.isFinite(item.score))
    .sort((a, b) => b.score - a.score);
  const candidateLimit = diversify
    ? Math.min(ranked.length, Math.max(limit * poolMultiplier, limit * maxChunksPerDoc * 4))
    : limit;
  const candidates = ranked.slice(0, candidateLimit);
  const results = diversify
    ? diversifyResultsByDocument(candidates, limit, { maxPerDoc: maxChunksPerDoc })
    : candidates.slice(0, limit);
  const distinctDocs = new Set(results.map((item) => documentKeyFromResult(item))).size;
  const totalChunks = libraryMeta.reduce((sum, item) => sum + item.totalChunks, 0);
  return {
    query: text,
    results,
    libraryIds: selectedLibraryIds,
    retrieval: {
      diversified: diversify,
      maxChunksPerDoc,
      candidatePool: candidates.length,
      distinctDocs
    },
    index: {
      createdAt: libraryMeta.map((item) => item.createdAt).filter(Boolean).sort().slice(-1)[0] || "",
      libraryIds: selectedLibraryIds,
      libraries: libraryMeta,
      embeddingModel: embeddingModels[0] || config.embedding.model,
      totalChunks
    }
  };
}

function lexicalKnowledgeScore(chunk, queryTokens, queryText) {
  const pathText = String(chunk.path || "").toLowerCase();
  const titleText = String(chunk.title || "").toLowerCase();
  const contentText = String(chunk.content || "").toLowerCase();
  const compactQuery = String(queryText || "").toLowerCase().trim();
  let score = 0;
  if (compactQuery && (pathText.includes(compactQuery) || titleText.includes(compactQuery))) score += 1;
  for (const token of queryTokens) {
    if (pathText.includes(token)) score += 0.6;
    if (titleText.includes(token)) score += 0.5;
    if (contentText.includes(token)) score += 0.18;
  }
  return Math.min(1, score);
}

function isWeakWebSearchQuery(query) {
  const text = String(query || "").trim();
  if (!text) return true;
  if (text.length <= 2) return true;
  if (WEAK_WEB_QUERY_RE.test(text)) return true;
  if (/^(现在|目前|当前)/.test(text) && text.length <= 8) return true;
  return false;
}

function extractNodeSearchHints(nodeMarkdown) {
  const text = String(nodeMarkdown || "");
  const fields = [];
  for (const label of ["Problem", "Approach", "Metrics", "NextIdea", "Input", "Output"]) {
    const match = text.match(new RegExp(`- ${label}:\\s*(.+)$`, "m"));
    if (match?.[1]) fields.push(match[1].trim());
  }
  return fields.join(" ").replace(/\s+/g, " ").trim().slice(0, 420);
}

function buildRetrievalContextHint({ question = "", nodeMarkdown = "", contextHint = "" } = {}) {
  const parts = [
    String(contextHint || "").trim(),
    String(question || "").trim(),
    extractNodeSearchHints(nodeMarkdown)
  ].filter(Boolean);
  return [...new Set(parts)].join("\n").slice(0, 720);
}

function extractSearchIntentFromContext(contextHint) {
  let text = String(contextHint || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const stripPatterns = [
    /^(请问|我想知道|帮我查|帮我搜索|帮我|能否|请说明|请解释|请)\s*/u,
    /^(现在|目前|当前|今天)[，,：:\s]+/u,
    /^(现在|目前|当前)\s*(的)?\s*(问题|情况|进展|状态|任务|方案|思路|卡点|困难)\s*(是|是什么|怎样|如何|怎么样)?[？?]?\s*/u
  ];
  for (const pattern of stripPatterns) text = text.replace(pattern, "").trim();
  return text.slice(0, 360);
}

function buildWebSearchQuery(rawQuery, contextHint) {
  const raw = String(rawQuery || "").trim();
  let cleaned = raw
    .replace(/^(现在|目前|当前|今天)[，,：:\s]+/u, "")
    .replace(/[？?]\s*$/u, "")
    .trim();
  const intent = extractSearchIntentFromContext(contextHint);

  if (cleaned && !isWeakWebSearchQuery(cleaned)) {
    return cleaned.slice(0, 240);
  }

  if (intent && !isWeakWebSearchQuery(intent)) {
    return intent.slice(0, 240);
  }
  if (intent && cleaned) {
    const merged = `${intent} ${cleaned}`.replace(/\s+/g, " ").trim();
    if (!isWeakWebSearchQuery(merged)) return merged.slice(0, 240);
  }
  if (intent) return intent.slice(0, 240);
  if (cleaned) return cleaned.slice(0, 240);
  return raw.slice(0, 240);
}

function refineSearchQuery(query, contextHint) {
  const raw = String(query || "").trim();
  const hint = String(contextHint || "").trim();
  if (!raw) return extractSearchIntentFromContext(hint).slice(0, 240);
  if (!isWeakWebSearchQuery(raw)) return raw.slice(0, 240);
  return buildWebSearchQuery(raw, hint);
}

function extractBestSearchPhrase(contextHint, { minLength = 4 } = {}) {
  const text = String(contextHint || "").replace(/\r/g, "").trim();
  if (!text) return "";

  const intent = extractSearchIntentFromContext(text);
  if (intent && !isWeakWebSearchQuery(intent)) return intent.slice(0, 240);

  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  for (const line of [...lines].sort((a, b) => b.length - a.length)) {
    const cleaned = line
      .replace(/^(上一轮问|上一轮检索|上一轮答|本轮问题|问|答|Q|A)[：:]\s*/u, "")
      .replace(/^(用户|助手|模型)[：:]\s*/u, "")
      .trim();
    if (cleaned.length >= minLength && !isWeakWebSearchQuery(cleaned)) {
      return cleaned.slice(0, 240);
    }
  }
  if (text.length >= minLength && !isWeakWebSearchQuery(text)) return text.slice(0, 240);
  return intent || text.slice(0, 240);
}

function shouldPreferLlmQueryRewrite(rawQuery, hintBundle, heuristicQuery, { includeWeb = false } = {}) {
  const raw = String(rawQuery || "").trim();
  const hint = String(hintBundle || "").trim();
  if (includeWeb) return true;
  if (isWeakWebSearchQuery(raw)) return true;
  if (isWeakWebSearchQuery(heuristicQuery)) return true;
  if (raw.length <= 12 && hint.length > raw.length + 8) return true;
  return false;
}

function parseLlmSearchQueries(text) {
  const raw = String(text || "").trim();
  const candidates = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(raw);
  const objectMatch = raw.match(/\{[\s\S]*\}/);
  if (objectMatch) candidates.push(objectMatch[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.trim());
      if (Array.isArray(parsed.queries)) {
        return parsed.queries.map((item) => String(item || "").trim()).filter(Boolean);
      }
      if (typeof parsed.query === "string" && parsed.query.trim()) {
        return [parsed.query.trim()];
      }
    } catch {
      // try next candidate
    }
  }
  const line = raw.split(/\n+/).map((item) => item.trim()).find((item) => item.length >= 4 && !isWeakWebSearchQuery(item));
  return line ? [line.slice(0, 240)] : [];
}

async function resolveKnowledgeChatAgent() {
  const api = await configuredApi('knowledge');
  if (api) return apiAgent(api);
  const config = await loadKnowledgeConfig();
  const modelId = safeModelId(config.chat?.modelId);
  if (!modelId) return null;
  const agentConfig = await loadModelAgents({ includeKeys: true });
  const agent = agentConfig.models.find((item) => item.id === modelId);
  if (!agent?.apiKey || !agent.model) return null;
  return agent;
}

async function generateSearchQueriesWithLlm({ rawQuery, hintBundle, nodeMarkdown }) {
  const agent = await resolveKnowledgeChatAgent();
  if (!agent) return { queries: [], source: "" };
  const messages = [
    {
      role: "system",
      content: [
        "你是检索 query 生成器，只输出搜索关键词，不回答问题。",
        "输出格式：仅一个 JSON 对象，无其它文字：{\"queries\":[\"检索短语1\",\"检索短语2\"]}",
        "规则：",
        "- 从用户问题和上下文提取 1-2 条检索短语，每条 4-20 汉字或 3-12 个英文词",
        "- 用名词+技术关键词，像 Google/学术搜索框，不要整句问话",
        "- 禁止：指代词（我们/这个/它/那）、<=3 字、时间/释义/百科泛词",
        "- 好例子：[\"LLM RAG 检索 query 改写\",\"multi-agent task graph markdown\"]",
        "- 坏例子：[\"我们\",\"现在怎么办\",\"什么是\"]"
      ].join("\n")
    },
    {
      role: "user",
      content: [
        `用户问题：${String(rawQuery || "").trim()}`,
        hintBundle ? `对话与任务上下文：\n${String(hintBundle).slice(0, 900)}` : "",
        nodeMarkdown ? `当前节点：\n${String(nodeMarkdown).slice(0, 600)}` : ""
      ].filter(Boolean).join("\n\n")
    }
  ];
  try {
    const answer = await callOpenAICompatible(agent, messages);
    const queries = parseLlmSearchQueries(answer)
      .map((item) => item.replace(/\s+/g, " ").trim())
      .filter((item) => item && !isWeakWebSearchQuery(item))
      .slice(0, 2);
    return { queries, source: "llm" };
  } catch {
    return { queries: [], source: "" };
  }
}

async function resolveRetrievalQueries({ rawQuery, hintBundle, nodeMarkdown, includeWeb = false, useLlmQuery = true }) {
  const raw = String(rawQuery || "").trim();
  let knowledgeQuery = refineSearchQuery(raw, hintBundle);
  let webQuery = buildWebSearchQuery(raw, hintBundle);
  let rewriteSource = "heuristic";
  let llmQueries = [];

  const preferLlm = useLlmQuery !== false && shouldPreferLlmQueryRewrite(raw, hintBundle, knowledgeQuery, { includeWeb });
  if (preferLlm) {
    const llm = await generateSearchQueriesWithLlm({ rawQuery: raw, hintBundle, nodeMarkdown });
    llmQueries = llm.queries;
    if (llmQueries.length) {
      knowledgeQuery = llmQueries[0];
      webQuery = llmQueries[0];
      rewriteSource = "llm";
    }
  }

  if (isWeakWebSearchQuery(knowledgeQuery)) {
    const fromHint = extractBestSearchPhrase(hintBundle);
    if (fromHint && !isWeakWebSearchQuery(fromHint)) {
      knowledgeQuery = fromHint;
      if (isWeakWebSearchQuery(webQuery)) webQuery = fromHint;
      rewriteSource = rewriteSource === "llm" ? "llm+hint" : "hint";
    }
  }
  if (includeWeb && isWeakWebSearchQuery(webQuery)) {
    webQuery = knowledgeQuery;
  }

  return {
    rawQuery: raw,
    knowledgeQuery,
    webQuery: includeWeb ? webQuery : "",
    queryWasWeak: isWeakWebSearchQuery(raw),
    rewriteSource,
    llmQueries
  };
}

function hostnameFromUrl(url) {
  try {
    return new URL(String(url || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isBlockedWebHost(host) {
  const normalized = String(host || "").toLowerCase();
  if (!normalized) return false;
  if (LOW_VALUE_WEB_HOSTS.has(normalized)) return true;
  const blockedSuffixes = ["beijing-time.org", "time.is", "timeanddate.com", "timeanddate.cn", "bjtime.org"];
  return blockedSuffixes.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function isLowValueWebResult(item) {
  const host = hostnameFromUrl(item.url || item.path);
  if (isBlockedWebHost(host)) return true;
  const title = String(item.title || "").trim();
  const content = String(item.content || "").trim();
  const url = String(item.url || item.path || "");
  const blob = `${title}\n${content}\n${url}`;
  if (TIME_JUNK_TEXT_RE.test(blob)) return true;
  if (/baike\.baidu\.com/i.test(url) && /^(现在|当前|时间|北京时间)/.test(title)) return true;
  return false;
}

function diversifyResultsByHost(results, limit) {
  const local = results.filter((item) => item.source === "knowledge");
  const web = results.filter((item) => item.source !== "knowledge");
  const buckets = new Map();
  for (const item of web) {
    const host = hostnameFromUrl(item.url || item.path) || "(unknown)";
    if (!buckets.has(host)) buckets.set(host, []);
    buckets.get(host).push(item);
  }
  const diversified = [];
  const hosts = [...buckets.keys()];
  while (diversified.length < limit && hosts.some((host) => buckets.get(host)?.length)) {
    for (const host of hosts) {
      const bucket = buckets.get(host);
      if (bucket?.length && diversified.length < limit) diversified.push(bucket.shift());
    }
  }
  return [...local, ...diversified];
}

function buildKnowledgeContext(results, { maxChars = RETRIEVAL_CONTEXT_MAX_CHARS, snippetChars = RETRIEVAL_SNIPPET_CHARS } = {}) {
  const blocks = [];
  let used = 0;
  for (let index = 0; index < (results || []).length; index += 1) {
    const item = results[index];
    const header = `[${index + 1}] ${item.libraryLabel ? `[${item.libraryLabel}] ` : ""}${item.title || item.path} (${item.source || "knowledge"}: ${item.url || item.path}, score=${Number(item.score || 0).toFixed(3)})`;
    const remaining = maxChars - used - header.length - 1;
    if (remaining <= 120) break;
    const content = String(item.content || "").slice(0, Math.min(snippetChars, remaining));
    const block = `${header}\n${content}`;
    blocks.push(block);
    used += block.length + 5;
    if (used >= maxChars) break;
  }
  return blocks.join("\n\n---\n\n");
}

async function loadWebSearchConfig({ includeKey = false } = {}) {
  const env = await loadLocalEnv();
  const saved = await readJsonFile(webSearchConfigFile, {});
  return resolveWebSearchConfig(env,saved,{includeKey});
}

async function saveWebSearchConfig(input) {
  const existing = await loadWebSearchConfig({ includeKey: true });
  const config = {
    provider: normalizeWebSearchProvider(input?.provider || existing.provider || ""),
    apiKey: String(input?.apiKey || input?.api_key || existing.apiKey || ""),
    baseUrl: normalizeBaseUrl(input?.baseUrl || input?.base_url || existing.baseUrl || ""),
    enabled: input?.enabled !== false,
    maxResults: Math.max(1, Math.min(15, Number(input?.maxResults) || existing.maxResults || 8))
  };
  await writeJsonFile(webSearchConfigFile, config);
  return loadWebSearchConfig();
}

const memoizedWebSearch = createSearchMemo();
async function searchWeb(query, options = {}) {
  const text = String(query || "").trim();
  if (!text) throw new Error("query is required");
  const config = await loadWebSearchConfig({ includeKey: true });
  if (!config.enabled) return { query: text, results: [], config: await loadWebSearchConfig() };
  if (!config.provider) throw new Error("missing web search provider");
  if (!["searxng", "openwebsearch"].includes(config.provider) && !config.apiKey) throw new Error("missing web search api_key");
  const maxResults = Math.max(1, Math.min(15, Number(options.topK || config.maxResults) || 8));
  const env = await loadLocalEnv();
  const identity = crypto.createHash('sha256').update(JSON.stringify([config,text,maxResults,env.OPEN_WEBSEARCH_ENGINES,env.OPEN_WEBSEARCH_SEARCH_MODE])).digest('hex');
  return memoizedWebSearch(identity, async()=>{
    const providers={tavily:searchTavily,brave:searchBrave,exa:searchExa,searxng:searchSearxng,openwebsearch:searchOpenWebSearch};
    if(!providers[config.provider])throw new Error(`unsupported web search provider: ${config.provider}`);
    const response=await providers[config.provider](text,config,maxResults);
    const quality=searchQuality(text,response.results);
    return {...response,...quality,rejected:[...(response.rejected || []),...quality.rejected],warnings:[...(response.warnings || []),...quality.warnings]};
  },{refresh:options.refresh===true});
}

async function searchTavily(query, config, maxResults) {
  const response = await fetch(config.baseUrl || "https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "authorization": `Bearer ${config.apiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      api_key: config.apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false
    })
  });
  const data = await parseProviderResponse(response);
  const results = (data.results || []).map((item) => ({
    source: "web",
    provider: "tavily",
    title: item.title || item.url || "web result",
    url: item.url || "",
    path: item.url || "",
    content: item.content || item.snippet || "",
    score: Number(item.score) || 0
  }));
  return { query, results };
}

async function searchBrave(query, config, maxResults) {
  const baseUrl = config.baseUrl || "https://api.search.brave.com/res/v1/web/search";
  const url = new URL(baseUrl);
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(maxResults));
  const response = await fetch(url, {
    headers: {
      "accept": "application/json",
      "x-subscription-token": config.apiKey
    }
  });
  const data = await parseProviderResponse(response);
  const results = (data.web?.results || []).map((item, index) => ({
    source: "web",
    provider: "brave",
    title: item.title || item.url || "web result",
    url: item.url || "",
    path: item.url || "",
    content: item.description || item.extra_snippets?.join("\n") || "",
    score: 1 - index / Math.max(maxResults, 1)
  }));
  return { query, results };
}

async function searchExa(query, config, maxResults) {
  const response = await fetch(config.baseUrl || "https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": config.apiKey
    },
    body: JSON.stringify({
      query,
      numResults: maxResults,
      contents: { text: true }
    })
  });
  const data = await parseProviderResponse(response);
  const results = (data.results || []).map((item) => ({
    source: "web",
    provider: "exa",
    title: item.title || item.url || "web result",
    url: item.url || "",
    path: item.url || "",
    content: item.text || item.summary || "",
    score: Number(item.score) || 0
  }));
  return { query, results };
}

async function searchSearxng(query, config, maxResults) {
  if (!config.baseUrl) throw new Error("missing searxng base_url");
  const url = new URL(joinUrl(config.baseUrl, "/search"));
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const response = await fetch(url);
  const data = await parseProviderResponse(response);
  const results = (data.results || []).slice(0, maxResults).map((item, index) => ({
    source: "web",
    provider: "searxng",
    title: item.title || item.url || "web result",
    url: item.url || "",
    path: item.url || "",
    content: item.content || item.snippet || "",
    score: 1 - index / Math.max(maxResults, 1)
  }));
  return { query, results };
}

async function searchOpenWebSearch(query, config, maxResults) {
  const baseUrl = config.baseUrl || "http://127.0.0.1:3210";
  await ensureOpenWebSearchDaemon();
  const env = await loadLocalEnv();
  const engines = String(env.OPEN_WEBSEARCH_ENGINES || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const searchMode = String(env.OPEN_WEBSEARCH_SEARCH_MODE || "").trim();
  const requested=engines.length?engines:['duckduckgo'];
  // Give each engine the full quota instead of splitting it with an empty or
  // query-drifted engine. Independent requests overlap in the shared daemon.
  const responses=await Promise.all(requested.map(async engine=>{
    const started=performance.now();
    try {
      const response=await fetch(joinUrl(baseUrl,"/search"),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,limit:maxResults,engines:[engine],...(searchMode?{searchMode}:{})})});
      const envelope=await parseProviderResponse(response);
      if(envelope.status==='error')throw new Error(envelope.error?.message || envelope.hint || 'openwebsearch error');
      const data=envelope.data || envelope;
      return {...data,requestedEngine:engine,elapsedMs:Math.round(performance.now()-started)};
    }catch(error){return {results:[],requestedEngine:engine,elapsedMs:Math.round(performance.now()-started),partialFailures:[{engine,message:error.message}]};}
  }));
  const failures=responses.flatMap(x=>x.partialFailures || []);
  if(responses.every(x=>!x.results?.length) && failures.length)throw new Error(failures.map(x=>`${x.engine}: ${x.message}`).join('; '));
  const results = responses.flatMap(x=>x.results || []).map((item, index) => ({
    source: "web",
    provider: "openwebsearch",
    engine: item.engine,
    title: item.title || item.url || "web result",
    url: item.url || "",
    path: item.url || "",
    content: item.description || "",
    score: 1 - index / Math.max(maxResults, 1)
  }));
  const quality=searchQuality(query,results);
  const seen=new Set();
  // Cap only the search result count; no document/snippet content truncation.
  const candidates=quality.results.filter(x=>{if(seen.has(x.canonicalUrl))return false;seen.add(x.canonicalUrl);return true;}).slice(0,maxResults);
  return { query,...quality,results:candidates,failures,engines:responses.map(x=>({engine:x.requestedEngine,actualEngines:x.engines || [],elapsedMs:x.elapsedMs,results:x.results?.length || 0})) };
}

async function stopLocalPort(portValue) {
  const portNumber = Number(portValue);
  if (!Number.isInteger(portNumber) || portNumber <= 0) return;
  if (process.platform !== "win32") return;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$port=${portNumber}`,
    `$self=${process.pid}`,
    "$pids = Get-NetTCPConnection -LocalPort $port | Where-Object { $_.OwningProcess -and $_.OwningProcess -ne $self } | Select-Object -ExpandProperty OwningProcess -Unique",
    "foreach ($pidToStop in $pids) { Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue; & taskkill /PID $pidToStop /F 2>$null | Out-Null }"
  ].join("; ");
  await execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { timeout: 8000 }).catch(() => {});
}

async function shutdownBackgroundServices() {
  const webConfig = await loadWebSearchConfig();
  if (webConfig.provider === "openwebsearch") {
    const baseUrl = webConfig.baseUrl || "http://127.0.0.1:3210";
    try {
      const url = new URL(baseUrl);
      if (["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
        await stopLocalPort(url.port || 3210);
      }
    } catch {
      // Ignore malformed optional web-search base URL during shutdown.
    }
  }
}

async function parseProviderResponse(response) {
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`web search non-json response: ${text.slice(0, 500)}`);
  }
  if (!response.ok) throw new Error(data.error?.message || data.message || text.slice(0, 1000));
  return data;
}

async function searchRetrieval(query, { topK = RETRIEVAL_DEFAULT_TOP_K, webTopK = RETRIEVAL_WEB_DEFAULT_TOP_K, includeKnowledge = true, includeWeb = false, contextHint = "", nodeMarkdown = "", useLlmQuery = true, libraryIds, searchAllLibraries } = {}) {
  const rawQuery = String(query || "").trim();
  const hintBundle = buildRetrievalContextHint({ question: contextHint, nodeMarkdown, contextHint });
  const knowledgeTopK = Math.max(1, Math.min(RETRIEVAL_MAX_TOP_K, Number(topK) || RETRIEVAL_DEFAULT_TOP_K));
  const effectiveWebTopK = Math.max(1, Math.min(RETRIEVAL_WEB_MAX_TOP_K, Number(webTopK) || RETRIEVAL_WEB_DEFAULT_TOP_K));
  const resolved = await resolveRetrievalQueries({
    rawQuery,
    hintBundle,
    nodeMarkdown,
    includeWeb,
    useLlmQuery
  });
  const knowledgeQuery = resolved.knowledgeQuery;
  const webQuery = resolved.webQuery;
  const queryWasWeak = resolved.queryWasWeak;
  const results = [];
  const errors = [];
  let index = null;
  if (includeKnowledge) {
    try {
      const local = await searchKnowledge(knowledgeQuery, { topK: knowledgeTopK, libraryIds, searchAllLibraries });
      index = local.index;
      results.push(...local.results.map((item) => ({ ...item, source: "knowledge" })));
    } catch (error) {
      const message = String(error.message || error);
      if (message.includes("index is empty")) {
        errors.push("knowledge: 本地索引为空，请点「重建索引」（联网检索仍可继续）");
      } else {
        errors.push(`knowledge: ${message}`);
      }
    }
  }
  if (includeWeb) {
    try {
      const webFetchK = Math.min(RETRIEVAL_WEB_MAX_TOP_K + 4, Math.max(effectiveWebTopK + 2, Math.ceil(effectiveWebTopK * 1.5)));
      const web = await searchWeb(webQuery, { topK: webFetchK });
      const filtered = (web.results || []).filter((item) => !isLowValueWebResult(item));
      results.push(...diversifyResultsByHost(filtered, effectiveWebTopK));
      if (webQuery && webQuery !== rawQuery) {
        const via = resolved.rewriteSource === "llm" ? "大模型提取关键词" : "规则改写";
        errors.push(`web: 已将「${rawQuery}」改写为「${webQuery}」（${via}）`);
      }
      if ((web.results || []).length && !filtered.length) {
        errors.push("web: 联网命中已过滤低价值页面（时间/释义站），可换更具体的技术关键词再搜");
      }
    } catch (error) {
      errors.push(`web: ${error.message}`);
    }
  }
  if (!results.length && errors.length) throw new Error(errors.join("; "));
  return {
    query: rawQuery,
    refinedQuery: knowledgeQuery,
    webQuery,
    executedQuery: includeWeb ? webQuery : knowledgeQuery,
    queryWasWeak,
    rewriteSource: resolved.rewriteSource,
    llmQueries: resolved.llmQueries,
    libraryIds: index?.libraryIds || (Array.isArray(libraryIds) ? libraryIds : searchAllLibraries ? ["all"] : []),
    searchAllLibraries: searchAllLibraries === true,
    results,
    index,
    errors
  };
}

function parseKnowledgeRetrievalBody(body = {}, config = {}) {
  const searchAllLibraries = typeof body?.searchAllLibraries === "boolean"
    ? body.searchAllLibraries
    : config.searchAllLibraries === true;
  const libraryIds = Array.isArray(body?.libraryIds)
    ? body.libraryIds.map((item) => sanitizeKnowledgeLibraryId(item)).filter(Boolean)
    : undefined;
  return { libraryIds, searchAllLibraries };
}

function defaultModelAgentPrompt(name) {
  return [
    `# ${name || "Model Agent"}`,
    "",
    "你是多个独立模型协作者之一，帮助用户分析共享任务图中的当前节点。",
    "",
    "规则：",
    "- 必须用中文回答，除非用户明确要求其它语言。",
    "- 先读系统提供的当前选中任务树，再聚焦当前节点和用户这一次的问题。",
    "- GraphState.NextPlan 只是可能过期的用户备忘，禁止执行；执行焦点只认 GraphState.Next 和该节点的 NextIdea。",
    "- 你会看到系统自动检索出的本地 Markdown 知识库片段，也可能看到联网搜索结果；这些是可用证据，不足时要明确说还缺什么。",
    "- 不要假设其它模型会同意你；独立给出判断、风险、反例和下一步建议。",
    "- 如果当前选中任务树与历史或其它信息冲突，以当前树为准。",
    "- 回答要适合用户横向比较多个模型：结构清楚、不要长篇铺陈、优先给结论和依据。"
  ].join("\n");
}

async function readModelAgentPrompt(agent) {
  if (agent.source === 'api-connections' || agent.id?.startsWith('api-collaboration-')) return defaultModelAgentPrompt(agent.name);
  await mkdir(modelAgentsDir, { recursive: true });
  const configured = agent.agentFile ? resolveWorkspacePath(agent.agentFile, "") : null;
  const agentPath = configured || path.join(modelAgentsDir, `${agent.id}.md`);
  if (!existsSync(agentPath)) {
    await writeFile(agentPath, defaultModelAgentPrompt(agent.name), "utf8");
  }
  return await readFile(agentPath, "utf8");
}

async function loadModelAgents({ includeKeys = false } = {}) {
  const api = await configuredApi('collaboration');
  if (api) {
    const selected = api.selectedModels?.length ? api.selectedModels : [api.model].filter(Boolean);
    return { models: selected.map((model, index) => ({ ...apiAgent(api, `api-collaboration-${index}`, model),
      apiKey: includeKeys ? api.apiKey : '', source: 'api-connections' })) };
  }
  const env = await loadLocalEnv();
  const data = await readJsonFile(modelAgentsFile, { models: [] });
  const models = Array.isArray(data.models) ? [...data.models] : [];
  const envIds = String(env.MODEL_AGENT_IDS || "").split(",").map((item) => safeModelId(item)).filter(Boolean);
  for (const id of envIds) {
    const segment = envKeySegment(id);
    const envAgent = {
      id,
      name: env[`MODEL_AGENT_${segment}_NAME`] || id,
      baseUrl: env[`MODEL_AGENT_${segment}_BASE_URL`] || "",
      model: env[`MODEL_AGENT_${segment}_MODEL`] || "",
      apiKey: env[`MODEL_AGENT_${segment}_API_KEY`] || "",
      enabled: envBool(env[`MODEL_AGENT_${segment}_ENABLED`], true),
      wireApi: env[`MODEL_AGENT_${segment}_WIRE_API`] || "chat",
      agentFile: env[`MODEL_AGENT_${segment}_AGENT_FILE`] || path.join("model-agents", `${id}.md`),
      source: "env"
    };
    const existingIndex = models.findIndex((item) => safeModelId(item.id || item.name || item.model) === id);
    if (existingIndex >= 0) models[existingIndex] = { ...models[existingIndex], ...envAgent };
    else models.push(envAgent);
  }
  return {
    models: models.map((item) => {
      const id = safeModelId(item.id || item.name || item.model) || `model-${Math.random().toString(36).slice(2, 8)}`;
      const key = String(item.apiKey || item.api_key || "");
      return {
        id,
        name: String(item.name || id),
        baseUrl: normalizeBaseUrl(item.baseUrl || item.base_url),
        model: String(item.model || ""),
        apiKey: includeKeys ? key : "",
        hasApiKey: Boolean(key),
        enabled: item.enabled !== false,
        wireApi: String(item.wireApi || item.wire_api || "chat"),
        agentFile: String(item.agentFile || item.agent_file || path.join("model-agents", `${id}.md`)),
        source: item.source || "json"
      };
    })
  };
}

async function saveModelAgents(models) {
  const existing = await readJsonFile(modelAgentsFile, { models: [] });
  const keyById = new Map((Array.isArray(existing.models) ? existing.models : []).map((item) => [
    safeModelId(item.id || item.name || item.model),
    String(item.apiKey || item.api_key || "")
  ]));
  const normalized = (Array.isArray(models) ? models : []).map((item, index) => {
    const id = safeModelId(item.id || item.name || item.model) || `model-${index + 1}`;
    const incomingKey = String(item.apiKey || item.api_key || "");
    return {
      id,
      name: String(item.name || id),
      baseUrl: normalizeBaseUrl(item.baseUrl || item.base_url),
      model: String(item.model || ""),
      apiKey: incomingKey || keyById.get(id) || "",
      enabled: item.enabled !== false,
      wireApi: String(item.wireApi || item.wire_api || "chat"),
      agentFile: String(item.agentFile || item.agent_file || path.join("model-agents", `${id}.md`))
    };
  });
  await writeJsonFile(modelAgentsFile, { models: normalized });
  await mkdir(modelAgentsDir, { recursive: true });
  for (const item of normalized) {
    const configured = resolveWorkspacePath(item.agentFile, "");
    const agentPath = configured || path.join(modelAgentsDir, `${item.id}.md`);
    if (typeof item.agentPrompt === "string" && item.agentPrompt.trim()) {
      await writeFile(agentPath, item.agentPrompt, "utf8");
    } else if (!existsSync(agentPath)) {
      await writeFile(agentPath, defaultModelAgentPrompt(item.name), "utf8");
    }
  }
  return loadModelAgents();
}

async function loadModelAgentDetails() {
  const config = await loadModelAgents({ includeKeys: false });
  const models = [];
  for (const item of config.models) {
    models.push({ ...item, agentPrompt: await readModelAgentPrompt(item) });
  }
  return { models };
}

function extractNodeMarkdown(markdown, nodeId) {
  const lines = String(markdown || "").split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## ${nodeId} - `));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+[A-Za-z0-9_-]+\s+-\s+/.test(lines[index]) || /^#\s+GraphState\s*$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

function extractGraphStateMarkdown(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^#\s+GraphState\s*$/i.test(line.trim()));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#\s+Edges\s*$/i.test(lines[index].trim())) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

function parseGraphStateFields(markdown) {
  const state = {
    current: "",
    next: "",
    nextPlan: "",
    chain: "",
    chainAutoAdvance: false,
    chainForceNext: "",
    chainRunStatus: ""
  };
  let inState = false;
  for (const line of String(markdown || "").split(/\r?\n/)) {
    if (/^#\s+GraphState\s*$/i.test(line.trim())) {
      inState = true;
      continue;
    }
    if (inState && /^#\s+Edges\s*$/i.test(line.trim())) break;
    if (!inState) continue;
    const match = line.match(/^-\s+(Current|Next|NextPlan|Chain|ChainAutoAdvance|ChainForceNext|ChainRunStatus):\s*(.*)$/);
    if (!match) continue;
    const value = match[2].trim();
    if (match[1] === "Current") state.current = sanitizeGraphId(value);
    if (match[1] === "Next") state.next = sanitizeGraphId(value);
    if (match[1] === "NextPlan") state.nextPlan = value;
    if (match[1] === "Chain") state.chain = value;
    if (match[1] === "ChainAutoAdvance") state.chainAutoAdvance = /^(true|yes|1|是|on)$/i.test(value);
    if (match[1] === "ChainForceNext") state.chainForceNext = sanitizeGraphId(value);
    if (match[1] === "ChainRunStatus") state.chainRunStatus = value.toLowerCase();
  }
  return state;
}

function parseChainNodeIds(chainText) {
  return String(chainText || "")
    .split(/[,，\s]+/)
    .map((item) => sanitizeGraphId(item))
    .filter(Boolean);
}

/**
 * Matches exactly one `- Field: value` line.
 * `\s*` around the colon must not be used here: on an empty field (`- ChainForceNext: `)
 * it crosses the newline and swallows the following line.
 */
function fieldLinePattern(fieldName, { capture = false } = {}) {
  const value = capture ? "([^\\r\\n]*)" : "[^\\r\\n]*";
  return new RegExp(`^-[^\\S\\r\\n]+${fieldName}:[^\\S\\r\\n]*${value}$`, "m");
}

function extractNodeFieldValue(markdown, nodeId, fieldName) {
  const block = extractNodeMarkdown(markdown, nodeId);
  if (!block) return "";
  const match = block.match(fieldLinePattern(fieldName, { capture: true }));
  return match ? match[1].trim() : "";
}

function isNodeChainComplete(markdown, nodeId) {
  const completion = extractNodeFieldValue(markdown, nodeId, "Completion");
  if (completion === "已完成") return { complete: true, reason: "Completion=已完成" };
  if (completion === "需重做") return { complete: false, reason: "Completion=需重做" };
  const result = extractNodeFieldValue(markdown, nodeId, "CurrentResult");
  if (result.length >= 20) return { complete: true, reason: "CurrentResult 已有实质内容" };
  return { complete: false, reason: "Completion 未标记已完成，且 CurrentResult 过短" };
}

function setGraphStateField(markdown, fieldName, value) {
  const line = `- ${fieldName}: ${String(value ?? "").trim()}`;
  const pattern = fieldLinePattern(fieldName);
  if (pattern.test(markdown)) return markdown.replace(pattern, line);
  return markdown.replace(/(#\s+GraphState[^\S\r\n]*\r?\n)/i, `$1${line}\n`);
}

function getNextNodeNextIdea(markdown, nodeId) {
  if (!nodeId) return "";
  return String(extractNodeFieldValue(markdown, nodeId, "NextIdea") || "").trim();
}

function advanceAgentChain(markdown, { force = false } = {}) {
  const state = parseGraphStateFields(markdown);
  const chain = parseChainNodeIds(state.chain);
  const notes = [];

  if (state.chainForceNext) {
    const forced = state.chainForceNext;
    let updated = setGraphStateField(markdown, "Current", state.next || state.current || forced);
    updated = setGraphStateField(updated, "Next", forced);
    updated = setGraphStateField(updated, "ChainForceNext", "");
    return {
      ok: true,
      advanced: true,
      forced: true,
      done: false,
      state: parseGraphStateFields(updated),
      markdown: updated,
      message: `已应用 ChainForceNext → ${forced}`,
      agentPrompt: buildChainAgentPrompt(parseGraphStateFields(updated), chain, { redactFuture: true, markdown: updated })
    };
  }

  if (!chain.length) {
    return { ok: false, advanced: false, message: "GraphState.Chain 为空", state };
  }

  if (!state.next) {
    return { ok: false, advanced: false, message: "GraphState.Next 为空", state };
  }

  const idx = chain.indexOf(state.next);
  if (idx < 0) {
    return { ok: false, advanced: false, message: `GraphState.Next=${state.next} 不在 Chain 中`, state, chain };
  }

  if (!force && !state.chainAutoAdvance) {
    return { ok: false, advanced: false, message: "ChainAutoAdvance 未开启；可手动推进或 force=true", state, chain };
  }

  const completion = isNodeChainComplete(markdown, state.next);
  if (!force && !completion.complete) {
    return { ok: false, advanced: false, message: `节点 ${state.next} 尚未完成：${completion.reason}`, state, chain, completion };
  }

  const newCurrent = state.next;
  const newNext = chain[idx + 1] || "";
  const done = !newNext;
  let updated = setGraphStateField(markdown, "Current", newCurrent);
  updated = setGraphStateField(updated, "Next", newNext);
  updated = setGraphStateField(updated, "ChainRunStatus", done ? "done" : "running");

  return {
    ok: true,
    advanced: true,
    forced: false,
    done,
    state: parseGraphStateFields(updated),
    markdown: updated,
    message: done ? `链已走完；Current=${newCurrent}` : `链已推进：Current=${newCurrent}，Next=${newNext}`,
    agentPrompt: buildChainAgentPrompt(parseGraphStateFields(updated), chain, { redactFuture: true, markdown: updated })
  };
}

function buildChainAgentPrompt(state, chain, { redactFuture = false, markdown = "" } = {}) {
  const idx = state.next ? chain.indexOf(state.next) : -1;
  const nextIdea = getNextNodeNextIdea(markdown, state.next);
  const chainLine = redactFuture && chain.length
    ? `ChainPosition: ${idx >= 0 ? idx + 1 : "?"}/${chain.length}（后续节点 ID 不可见）`
    : `Chain: ${chain.length ? chain.join(" → ") : "(未设置 Chain)"}`;
  const stopInstruction = process.platform === "win32"
    ? "运行 llm-task-tree-kit/scripts/chain-loop-stop.ps1 -SoftOnly（默认不关闭 IDE）"
    : "在当前 Agent 中停止 /loop（Linux/macOS 不需要关闭 IDE 进程）";
  return [
    "【Agent 链式单步】",
    chainLine,
    `Current: ${state.current || "(空)"}`,
    `Next: ${state.next || "(空)"}`,
    `NextIdea: ${nextIdea || "(空)"}`,
    state.chainRunStatus ? `ChainRunStatus: ${state.chainRunStatus}` : "",
    state.chainForceNext ? `ChainForceNext: ${state.chainForceNext}（链式模式：本轮通过 chain-advance 推进，不要手改 markdown 里的 Next）` : "",
    state.chainAutoAdvance ? "ChainAutoAdvance: 是（Next 完成后调用 POST /api/graph-state/chain-advance 推进）" : "ChainAutoAdvance: 否",
    "",
    "优先读 GET /api/graph-state/chain-step 的 stepMarkdown 确定本步焦点；若 NextIdea 需要全局上下文，可读完整 task-tree.md。",
    "本轮唯一任务：严格按 Next 节点的 NextIdea（页面「下一步思路」）执行；不要读 GraphState.NextPlan（「下一步」）；不要一轮做完 Chain 里多个节点。",
    "非链式循环时不要修改 GraphState.Current/Next/NextPlan；链式推进 Next 只能用 chain-advance API。",
    `shouldStopLoop=true 时：${stopInstruction}。`,
    `本轮结束时：更新 Next 节点 CurrentResult；若已完成且 ChainAutoAdvance=是，调用 chain-advance；若返回 done=true，${stopInstruction}。`
  ].filter(Boolean).join("\n");
}

function getChainVisibleNodeIds(chain, nextId) {
  if (!chain.length) return ["ROOT"];
  const idx = nextId ? chain.indexOf(nextId) : -1;
  const through = idx >= 0 ? chain.slice(0, idx + 1) : chain.slice(0, 1);
  return [...new Set(["ROOT", ...through])];
}

function buildRedactedGraphStateBlock(state, chain, markdown) {
  const idx = state.next ? chain.indexOf(state.next) : -1;
  const step = idx >= 0 ? idx + 1 : 0;
  const nextIdea = getNextNodeNextIdea(markdown, state.next);
  const lines = [
    "# GraphState",
    "",
    `- Current: ${state.current || ""}`,
    `- Next: ${state.next || ""}`,
    `- NextIdea: ${nextIdea || ""}`,
    chain.length ? `- ChainPosition: ${step}/${chain.length}` : "",
    state.chainAutoAdvance ? "- ChainAutoAdvance: true" : "",
    state.chainRunStatus ? `- ChainRunStatus: ${state.chainRunStatus}` : "",
    state.chainForceNext ? `- ChainForceNext: ${state.chainForceNext}` : "",
    "",
    "> loop 执行依据是 Next 节点的 NextIdea（下一步思路），不是 GraphState.NextPlan（下一步）。",
    "> 完整 Chain 列表与后续节点内容未包含在此文件中。"
  ].filter(Boolean);
  return lines.join("\n");
}

function evaluateChainLoopStop(state, chain, markdown) {
  if (state.chainRunStatus === "done") {
    return { shouldStopLoop: true, stopReason: "ChainRunStatus=done" };
  }
  if (!chain.length) {
    return { shouldStopLoop: true, stopReason: "Chain 为空" };
  }
  if (!state.next) {
    return { shouldStopLoop: true, stopReason: "GraphState.Next 为空（链已跑完）" };
  }
  const completion = extractNodeFieldValue(markdown, state.next, "Completion");
  if (completion === "需重做") {
    return { shouldStopLoop: true, stopReason: `Next=${state.next} 为需重做，请人工修复后重启 loop` };
  }
  return { shouldStopLoop: false, stopReason: "" };
}

function buildChainStepContext(markdown) {
  const state = parseGraphStateFields(markdown);
  const chain = parseChainNodeIds(state.chain);
  const stop = evaluateChainLoopStop(state, chain, markdown);
  const visibleIds = state.next ? getChainVisibleNodeIds(chain, state.next) : ["ROOT"];
  const parts = [
    "# LLM Task Graph",
    "",
    "> 链式单步上下文：ROOT + 当前及之前链上节点 + GraphState（含 Next 的 NextIdea）。需要时可读完整 task-tree.md。",
    ""
  ];
  for (const id of visibleIds) {
    const block = extractNodeMarkdown(markdown, id);
    if (block) parts.push(block, "");
  }
  parts.push(buildRedactedGraphStateBlock(state, chain, markdown));
  const stepMarkdown = parts.join("\n").trim();
  const idx = state.next ? chain.indexOf(state.next) : -1;
  const redactedState = {
    ...state,
    nextIdea: getNextNodeNextIdea(markdown, state.next),
    chain: idx >= 0 && chain.length ? `${idx + 1}/${chain.length}` : ""
  };
  delete redactedState.chainForceNext;
  return {
    state: redactedState,
    chainPosition: chain.length && idx >= 0 ? { step: idx + 1, total: chain.length } : null,
    visibleNodeIds: visibleIds,
    stepMarkdown,
    stepContextFile: ".chain-run/step-context.md",
    agentPrompt: buildChainAgentPrompt(state, chain, { redactFuture: true, markdown }),
    shouldStopLoop: stop.shouldStopLoop,
    stopReason: stop.stopReason,
    nextComplete: state.next ? isNodeChainComplete(markdown, state.next) : null
  };
}

/**
 * The live facts the Codex presets are built from. Read fresh on every menu open and every send,
 * because a prompt naming the wrong Next node is worse than no prompt at all.
 */
async function readCodexPromptState() {
  const scope = await readScopeMarkdown("");
  const markdown = scope?.markdown || "";
  const state = parseGraphStateFields(markdown);
  const treeNodes = parseTreeNodeFields(markdown);
  const rootNode = treeNodes.find((node) => node.id === "ROOT") || null;
  const nextNode = treeNodes.find((node) => node.id === state.next) || null;
  const chain = buildChainStepContext(markdown);
  const heading = state.next
    ? extractNodeMarkdown(markdown, state.next).split(/\r?\n/, 1)[0] || ""
    : "";

  return {
    focus: {
      nodeId: state.next,
      title: heading.replace(/^##\s+\S+\s+-\s+/, "").trim(),
      nextIdea: getNextNodeNextIdea(markdown, state.next),
      rootPurpose: rootNode?.fields?.Problem || rootNode?.title || "",
      rootDirection: rootNode?.fields?.Approach || "",
      rootSuccess: rootNode?.fields?.Metrics || "",
      nextProblem: nextNode?.fields?.Problem || "",
      stageSuccess: nextNode?.fields?.Metrics || ""
    },
    chain: {
      agentPrompt: chain.agentPrompt,
      shouldStopLoop: chain.shouldStopLoop,
      stopReason: chain.stopReason,
      position: chain.chainPosition ? `第 ${chain.chainPosition.step}/${chain.chainPosition.total} 步` : ""
    }
  };
}

/** Stable role trees are compact project memory; only their ROOT anchors enter a new context. */
async function readContextRoleAnchors() {
  treeRegistry = await loadTreeRegistry({ projectRoot, registryFile: treeRegistryFile });
  const entries = (treeRegistry.trees || []).filter((entry) => ["background", "architecture"].includes(entry.role));
  const anchors = [];
  for (const entry of entries) {
    try {
      const markdown = await readFile(resolveTreeFile(projectRoot, entry), "utf8");
      const root = parseTreeNodeFields(markdown).find((node) => node.id === "ROOT" || node.id === "ARCH") || null;
      if (!root) continue;
      anchors.push({
        id: entry.id,
        title: entry.title || root.title || entry.id,
        problem: root.fields?.Problem || "",
        approach: root.fields?.Approach || "",
        currentResult: root.fields?.CurrentResult || ""
      });
    } catch {
      // Missing optional role memory must remain visible as an absent anchor, not block rotation.
    }
  }
  return anchors;
}

async function writeChainStepContextFile(markdown, meta = {}) {
  const context = buildChainStepContext(markdown);
  const chainRunDir = path.resolve(projectRoot, ".chain-run");
  await mkdir(chainRunDir, { recursive: true });
  const suffix = meta.subtreePath ? path.basename(String(meta.subtreePath)) : "step-context";
  const fileName = meta.scope === "subtree" ? `step-context-${suffix}` : "step-context.md";
  await writeFile(path.join(chainRunDir, fileName), `${context.stepMarkdown}\n`, "utf8");
  return {
    ...context,
    scope: meta.scope || "main",
    subtreePath: meta.subtreePath || "",
    loopStopCommand: buildLoopStopCommand(context.stopReason, { soft: true }),
    loopStopCommandHard: buildLoopStopCommand(context.stopReason, { soft: false })
  };
}

function buildChainTreeMarkdown(fullMarkdown, nodeIds) {
  const ids = [...new Set((nodeIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  if (!ids.length) return fullMarkdown;
  const parts = [
    "# LLM Task Graph",
    "",
    "> 链式执行模式：仅包含当前链路上的节点，不是完整 task-tree.md。",
    ""
  ];
  for (const id of ids) {
    const block = extractNodeMarkdown(fullMarkdown, id);
    if (block) parts.push(block, "");
  }
  const graphState = extractGraphStateMarkdown(fullMarkdown);
  if (graphState) parts.push(graphState);
  return parts.join("\n").trim();
}

function resolveSubtreeFilePath(relativePath) {
  const raw = String(relativePath || "").trim().replace(/\\/g, "/");
  if (!raw || raw.includes("..")) return null;
  const normalized = raw.replace(/^\/+/, "");
  if (!normalized.startsWith("subtrees/") || !normalized.endsWith(".md")) return null;
  const resolved = path.resolve(projectRoot, normalized);
  const base = path.resolve(subtreesDir);
  if (!resolved.startsWith(base)) return null;
  return resolved;
}

function parseSubtreeFoldRoot(subtreeMarkdown) {
  const match = String(subtreeMarkdown || "").match(/^>\s*Fold root:\s*(\S+)/m);
  return match ? sanitizeGraphId(match[1]) : "";
}

function findMainTreeStubForSubtree(mainMarkdown, subtreeRelativePath) {
  const normalized = String(subtreeRelativePath || "").trim().replace(/\\/g, "/");
  const lines = String(mainMarkdown || "").split(/\r?\n/);
  let currentId = "";
  for (const line of lines) {
    const heading = line.match(/^##\s+([A-Za-z0-9_-]+)\s+-\s+/);
    if (heading) currentId = heading[1];
    if (currentId && new RegExp(`^-\\s+SubtreeFile:\\s*${normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(line.trim())) {
      return currentId;
    }
  }
  return parseSubtreeFoldRoot(mainMarkdown) || "";
}

function compactStubNode(mainMarkdown, nodeId) {
  const block = extractNodeMarkdown(mainMarkdown, nodeId);
  if (!block) return "";
  const title = block.split(/\r?\n/)[0];
  const pick = ["Completion", "AssignedTo", "SubtreeFile", "SubtreeCount", "CurrentResult", "Notes", "Problem"];
  const out = [title];
  for (const field of pick) {
    const value = extractNodeFieldValue(mainMarkdown, nodeId, field);
    if (!value) continue;
    out.push(`- ${field}: ${value.length > 160 ? `${value.slice(0, 160)}…` : value}`);
  }
  return out.join("\n");
}

function buildSubtreeAgentContext(mainMarkdown, subtreeMarkdown, subtreeRelativePath) {
  const foldRoot = parseSubtreeFoldRoot(subtreeMarkdown) || findMainTreeStubForSubtree(mainMarkdown, subtreeRelativePath);
  const workState = parseGraphStateFields(subtreeMarkdown);
  const mapParts = [
    "# Task Map (read-only)",
    "",
    "> 主树摘要：只含 ROOT 与本包 stub，不含其它子树详情。",
    ""
  ];
  const rootBlock = extractNodeMarkdown(mainMarkdown, "ROOT");
  if (rootBlock) mapParts.push(rootBlock, "");
  if (foldRoot) mapParts.push(compactStubNode(mainMarkdown, foldRoot), "");
  const siblingStubs = [];
  for (const line of String(mainMarkdown || "").split(/\r?\n/)) {
    const m = line.match(/^-\s+SubtreeFile:\s*(subtrees\/[^\s]+\.md)/);
    if (m && m[1] !== subtreeRelativePath.replace(/\\/g, "/")) {
      const sid = findMainTreeStubForSubtree(mainMarkdown, m[1]);
      if (sid) siblingStubs.push(compactStubNode(mainMarkdown, sid));
    }
  }
  if (siblingStubs.length) {
    mapParts.push("## 其它并行子树 stub（仅摘要）", "", siblingStubs.join("\n\n"), "");
  }
  const mapMarkdown = mapParts.join("\n").trim();
  const workParts = [
    "# Subtree Work Site",
    "",
    "> 本 Agent 的唯一权威任务文件内容。只改此子树 md 及对应代码。",
    "",
    subtreeMarkdown.trim()
  ];
  const workMarkdown = workParts.join("\n");
  const nextIdea = workState.next ? getNextNodeNextIdea(subtreeMarkdown, workState.next) : "";
  const agentPrompt = [
    "【子树 Worker v2】",
    `FoldRoot: ${foldRoot || "(未知)"}`,
    `SubtreeFile: ${subtreeRelativePath}`,
    `Next: ${workState.next || "(空)"}`,
    `NextIdea: ${nextIdea || "(空)"}`,
    "",
    "读：允许 Read 完整 task-tree.md（折叠后 stub 索引，约 3k token）；禁止 Read 其它 subtrees/*.md。",
    "写：只改本 SubtreeFile + 对应代码；禁止写 task-tree.md 详文；合并仅人操作 UI ⊞ 展开。",
    "可选：POST /api/subtree-file/sync-stub 同步子树的实际父入口题目、问题和结论。",
    "本轮只执行 Next 节点的 NextIdea（下一步思路），不要读 GraphState.NextPlan。"
  ].join("\n");
  return {
    foldRoot,
    subtreeFile: subtreeRelativePath.replace(/\\/g, "/"),
    mapMarkdown,
    workMarkdown,
    agentPrompt,
    graphState: workState,
    siblingStubCount: siblingStubs.length
  };
}

async function syncSubtreeParents(scope, filePath, body = {}) {
  if (!scope || scope.tree.editable === false) return [];
  return queueTreeWrite(scope.filePath, async () => {
    const source = await readFile(scope.filePath, 'utf8');
    const linked = await readLinkedTreeFiles({projectRoot, treeFile: scope.tree.path, markdown: source});
    const relative = path.relative(projectRoot, filePath).replace(/\\/g, '/');
    const child = await readFile(filePath, 'utf8');
    const changes = [];
    for (const owner of linked.filter(entry => entry.file !== filePath)) {
      const roots = owner.nodes.filter(node => node.fields.SubtreeFile?.trim() === relative);
      if (!roots.length) continue;
      const publish = async () => {
        const before = await readFile(owner.file, 'utf8');
        let next = before;
        for (const root of roots) {
          const summary = syncSubtreeSummary(next, child, root.id);
          if (summary.ok) next = summary.markdown;
        }
        if (next === before) return;
        if (owner.file === scope.filePath) await persistTreeMarkdown(scope, next, {reason: body.reason || '同步子树主题摘要', source: 'ui', backup: body.backup !== false});
        else {await backupSubtreeFile(owner.path, body.reason || '同步子树主题摘要'); await writeFile(owner.file, next, 'utf8');}
        changes.push(...diffTreeMarkdown(before, next).map(change => ({...change, path: owner.path})));
      };
      if (owner.file === scope.filePath) await publish();
      else await queueTreeWrite(owner.file, publish);
    }
    return changes;
  });
}

function compactModelHistory(history, modelId, nodeId) {
  const turns = Array.isArray(history[modelId]) ? history[modelId] : [];
  return turns
    .filter((item) => !nodeId || item.nodeId === nodeId)
    .slice(-6)
    .map((item) => [
      `Time: ${item.createdAt || ""}`,
      `Node: ${item.nodeId || ""}`,
      `Question: ${item.question || ""}`,
      `Answer: ${String(item.answer || "").slice(0, 4000)}`
    ].join("\n"))
    .join("\n\n---\n\n");
}

function buildModelAgentMessages({ agentPrompt, treeMarkdown, nodeMarkdown, question, historyText, sharedHistoryText, knowledgeContext }) {
  const system = [
    agentPrompt,
    "",
    "独立性规则：你不会看到其它模型本轮的回答，必须独立判断。",
    "页面临时记忆规则：你可以看到本页面里其它模型和用户此前围绕该节点的临时对话，用它理解已经讨论过什么；但这些内容没有写入任务树，不能覆盖当前选中任务树。",
    "共享上下文规则：系统提供的当前选中任务树是权威任务状态。",
    "折叠子树规则：带 Folded/SubtreeFile 的节点表示其子树已移到 subtrees/*.md；可按需查目录和读取相关子树，不把折叠索引当作全文。",
    "输出规则：用中文回答；可以使用简洁 Markdown，但不要输出大段代码块式报告。表格必须用 GitHub 风格 Markdown（表头行 + |---|---| 分隔行 + 数据行），不要用 HTML 表格。",
    "检索工具规则：如果你需要查本地知识库或联网搜索，不要猜。请只输出一个 JSON 对象，不要输出其它文字：",
    "{\"tool\":\"search\",\"query\":\"主题名词 + 技术关键词组成的检索短语\",\"includeWeb\":true,\"topK\":20}",
    "如何写合格的 search.query：",
    "1) 从「当前节点 Problem/Approach」和「用户问题」里提取主题，写成 3-20 词的检索短语；",
    "2) 好例子：「LLM task graph shared markdown memory」「RAG tool retrieval ToolRet benchmark」「multi-agent task orchestration context」；",
    "3) 坏例子：「现在」「当前怎么样」「怎么办」——系统会用用户问题替你改写，但会损失检索质量；",
    "4) 联网 query 应像学术/Google 搜索框里的关键词，不要查时间、词语释义、百科泛词；",
    "5) 若 TOOL_RESULT 出现 query 改写提示，下一轮请直接用改写后的主题短语，不要重复弱 query。",
    "收到 TOOL_RESULT 后，再决定是否继续检索或给最终回答。最多请求 3 次检索。"
  ].join("\n");
  const user = [
    "当前完整任务树：",
    "```markdown",
    treeMarkdown,
    "```",
    "",
    "当前节点：",
    "```markdown",
    nodeMarkdown || "(node not found)",
    "```",
    knowledgeContext ? ["", "系统在你回答前已自动检索并注入以下本地知识库/联网上下文（优先依据它作答；若仍不足可再输出 search JSON 补充检索）：", "```text", knowledgeContext, "```"].join("\n") : "",
    sharedHistoryText ? ["", "页面内其它模型/用户的临时共享上下文：", "```text", sharedHistoryText, "```"].join("\n") : "",
    historyText ? ["", "你在该节点的历史记录：", historyText].join("\n") : "",
    "",
    "用户这次给当前节点的问题：",
    question
  ].filter(Boolean).join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user }
  ];
}

function normalizeModelConversation(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && (item.role === "user" || item.role === "assistant") && typeof item.content === "string")
    .map((item) => ({
      role: item.role,
      content: item.content
    }));
}

function parseAgentToolRequest(text) {
  const raw = String(text || "").trim();
  const candidates = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(raw);
  const objectMatch = raw.match(/\{[\s\S]*\}/);
  if (objectMatch) candidates.push(objectMatch[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.trim());
      if (parsed && parsed.tool === "search" && typeof parsed.query === "string" && parsed.query.trim()) {
        return {
          query: parsed.query.trim(),
          includeWeb: parsed.includeWeb !== false,
          topK: Math.max(1, Math.min(RETRIEVAL_MAX_TOP_K, Number(parsed.topK) || RETRIEVAL_DEFAULT_TOP_K))
        };
      }
    } catch {
      // Continue trying less strict candidates.
    }
  }
  return null;
}

function normalizeKnowledgeAskHistory(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((turn) => ({
      question: String(turn?.question || "").trim(),
      answer: String(turn?.answer || "").trim()
    }))
    .filter((turn) => turn.question);
}

function normalizeSharedModelContext(value) {
  if (!Array.isArray(value)) return "";
  return value
    .filter((item) => item && typeof item.content === "string")
    .map((item) => {
      const model = item.modelName || item.modelId || "unknown";
      const role = item.role === "assistant" ? "模型" : "用户";
      return `[${model}] ${role}: ${item.content}`;
    })
    .join("\n\n");
}

function modelAgentEndpoint(agent) {
  const wire = String(agent.wireApi || "chat").toLowerCase();
  const isResponses = wire === "responses" || wire === "response";
  return joinUrl(agent.baseUrl, isResponses ? "/responses" : "/chat/completions");
}

function formatModelApiError(error, agent) {
  const endpoint = modelAgentEndpoint(agent);
  const cause = error?.cause;
  const causeBits = [
    cause?.code,
    cause?.message && cause.message !== error?.message ? cause.message : "",
    typeof cause === "string" ? cause : ""
  ].filter(Boolean);
  const causeText = causeBits.length ? causeBits.join(" · ") : "";
  const message = String(error?.message || error || "unknown error");
  if (message === "fetch failed" || /fetch failed/i.test(message)) {
    return [
      `无法连接模型 API：${endpoint}`,
      causeText ? `(${causeText})` : "",
      "请检查 .env 中 MODEL_AGENT_*_BASE_URL、API 服务是否在线、本机网络能否访问该地址。"
    ].filter(Boolean).join(" ");
  }
  if (error?.name === "AbortError" || /timeout/i.test(message)) {
    return `${message}（${endpoint}）`;
  }
  return message;
}

async function probeModelAgent(agent, { timeoutMs = 8000, signal = executionSignal() } = {}) {
  if (!agent.baseUrl) return { ok: false, error: "missing base_url" };
  const endpoint = modelAgentEndpoint(agent);
  const modelsUrl = joinUrl(agent.baseUrl, "/models");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = agent.apiKey ? { authorization: `Bearer ${agent.apiKey}` } : {};
  try {
    const modelsResponse = await fetch(modelsUrl, { method: "GET", headers, signal: AbortSignal.any([controller.signal,executionSignal(),signal]) });
    if (modelsResponse.ok) {
      return { ok: true, endpoint, modelsUrl, status: modelsResponse.status };
    }
  } catch (error) {
    if (error?.name === "AbortError") {
      return { ok: false, endpoint, modelsUrl, error: `连接超时（>${Math.round(timeoutMs / 1000)}s）` };
    }
    return { ok: false, endpoint, modelsUrl, error: formatModelApiError(error, agent) };
  } finally {
    clearTimeout(timer);
  }

  const chatController = new AbortController();
  const chatTimer = setTimeout(() => chatController.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        model: agent.model || "probe",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1
      }),
      signal: AbortSignal.any([chatController.signal,executionSignal(),signal])
    });
    if (response.ok) return { ok: true, endpoint, status: response.status };
    const text = await response.text();
    let detail = text.slice(0, 240);
    try {
      detail = JSON.parse(text)?.error?.message || detail;
    } catch {
    }
    return { ok: false, endpoint, status: response.status, error: detail || `HTTP ${response.status}` };
  } catch (error) {
    if (error?.name === "AbortError") {
      return { ok: false, endpoint, error: `连接超时（>${Math.round(timeoutMs / 1000)}s）` };
    }
    return { ok: false, endpoint, error: formatModelApiError(error, agent) };
  } finally {
    clearTimeout(chatTimer);
  }
}

async function runModelAgentWithTools({ agent, agentPrompt, treeMarkdown, nodeMarkdown, question, history, sharedHistory, enableTools, includeWeb, providedKnowledgeContext, treeId, readingLibrary, readOnly = false, signal = executionSignal() }) {
  const toolEvents = [];
  const messages = buildModelAgentMessages({
    agentPrompt,
    treeMarkdown,
    nodeMarkdown,
    question: '', // The current question is appended after history, exactly once.
    historyText: "",
    sharedHistoryText: normalizeSharedModelContext(sharedHistory),
    knowledgeContext: providedKnowledgeContext
  });
  const priorTurns = normalizeModelConversation(history).filter(turn=>turn.role!=='assistant'||!isDiscussionToolRequest(turn.content));
  if (priorTurns.length) {
    messages.push({
      role: "user",
      content: [
        "以下是你和用户在该节点的临时会话历史，仅用于本轮连续对话；它没有写入任务树：",
        "```text",
        priorTurns.map((turn) => `${turn.role === "user" ? "用户" : "你"}：${turn.content}`).join("\n\n"),
        "```"
      ].join("\n")
    });
  }
  messages.push({ role: "user", content: question });

  if(readOnly)return runReadOnlyDiscussion({messages,readingLibrary,includeWeb,signal,
    complete:async (input,discussionTools)=>({text:await callOpenAICompatible(agent,input,{treeId,signal,allowWeb:includeWeb,discussionTools,
      dialogueContext:[...priorTurns,{role:'user',content:question}],persistAnswer:text=>!isDiscussionToolRequest(text)})}),
    search:async request=>{
      const result=await searchRetrieval(request.query,{topK:request.topK,includeKnowledge:true,includeWeb:request.includeWeb,
        contextHint:[question,nodeMarkdown].filter(Boolean).join('\n\n'),nodeMarkdown,useLlmQuery:false});
      return {...result,results:(result.results||[]).map(({title,url,path,snippet,content,source})=>({title,url,path,snippet:String(snippet||content||'').slice(0,RETRIEVAL_SNIPPET_CHARS),source}))};
    }
  });
  let answer = "";
  for (;;) {
    const invoke = input => callOpenAICompatible(agent, input, { execute: !readOnly, treeId, signal,
      dialogueContext: [...priorTurns,{role:'user',content:question}],
      persistAnswer: text => !(readingLibrary&&parseReadingRequest(text))&&(!enableTools || !parseAgentToolRequest(text))
    });
    answer = readingLibrary ? (await completeWithReading({messages,library:readingLibrary,signal,complete:async input=>({text:await invoke(input)})})).text : await invoke(messages);
    const request = enableTools ? parseAgentToolRequest(answer) : null;
    if (!request) break;
    let search;
    try {
      search = await searchRetrieval(request.query, {
        topK: request.topK,
        includeKnowledge: true,
        includeWeb: includeWeb && request.includeWeb,
        contextHint: [question, nodeMarkdown].filter(Boolean).join("\n\n"),
        nodeMarkdown,
        useLlmQuery: true
      });
    } catch (error) {
      search = { results: [], errors: [error.message] };
    }
    toolEvents.push({
      query: request.query,
      refinedQuery: search.webQuery || search.refinedQuery,
      rewriteSource: search.rewriteSource,
      llmQueries: search.llmQueries,
      queryWasWeak: search.queryWasWeak,
      includeWeb: includeWeb && request.includeWeb,
      resultCount: search.results.length,
      errors: search.errors || []
    });
    messages.push({ role: "assistant", content: answer });
    messages.push({
      role: "user",
      content: [
        "TOOL_RESULT search",
        `query_requested: ${request.query}`,
        search.webQuery && search.webQuery !== request.query ? `query_executed: ${search.webQuery}` : `query_executed: ${search.refinedQuery || request.query}`,
        search.rewriteSource === "llm" ? "search_hint: 系统已用大模型从用户问题提取检索关键词作为 query_executed。" : "",
        search.queryWasWeak ? "search_hint: 你上轮的 query 过短或只有时间/指代词，系统已用「用户问题 + 当前节点 Problem/Approach」改写成 query_executed。下轮请直接在 search JSON 里写 query_executed 这类主题短语。" : "",
        search.errors?.length ? `errors: ${search.errors.join("; ")}` : "",
        "```text",
        buildKnowledgeContext(search.results || []),
        "```",
        "请基于这些结果继续。如果还需要检索，可以再次只输出 search JSON；否则给出最终中文回答。"
      ].filter(Boolean).join("\n")
    });
  }
  return { answer, toolEvents };
}

async function callOpenAICompatible(agent, messages, { execute = false, treeId = '', dialogueContext = null, persistAnswer, allowWeb = false, discussionTools, signal = executionSignal() } = {}) {
  if (!agent.apiKey) throw new Error("missing api_key");
  if (!agent.model) throw new Error("missing model");
  if (!agent.baseUrl) throw new Error("missing base_url");
  try {
    const scope = await readDeepSeekTreeScope({treeId});
    const result = await startCodexTurn({
      cwd: projectRoot, prompt: messages.filter(m => m.role === 'user').at(-1)?.content || '', messages,
      dialogueContext, ...(persistAnswer ? {persistAnswer} : {}),
      model: agent.model, environment: { MODEL_AGENT_MAIN_BASE_URL: agent.baseUrl, MODEL_AGENT_MAIN_API_KEY: agent.apiKey, MODEL_AGENT_MAIN_MODEL: agent.model,
        MODEL_AGENT_MAIN_REASONING_EFFORT: agent.reasoningEffort || 'auto',
        ...(scope ? { TASK_TREE_CONTEXT_TREE_FILE: scope.tree.path } : {}),
        MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '', MODEL_AGENT_MAIN_FALLBACK_MODELS: '' },
      waitForCompletion: true, signal:AbortSignal.any([signal,executionSignal()]),
      ...(execute ? {
        tools: deepSeekTaskTreeTools(),
        toolHandler: (name, args) => executeDeepSeekTaskTreeTool(name, { ...args, treeId: args.treeId || scope.tree.id }),
        systemPrompt: await buildDeepSeekTaskTreeSystemPrompt({treeScope:scope})
      } : { ...(discussionTools||{}), runtimeToolNames: ['skills_list','skills_read','read_file','task_tree_focus','task_tree_node',...(allowWeb?['web_search','web_search_batch','fetch_url']:[])], systemPrompt: '本轮是只读问答或检索处理；遵守共享全局规则，只输出调用方所要求的答案或格式，不修改文件。' })
    });
    if (result.status === 'failed') throw new Error(result.error?.message || 'DeepSeek execution failed');
    const answer = String(result.messages?.at(-1)?.content || result.output || '').trim();
    if (!answer) throw new Error("model returned empty content");
    return answer;
  } catch (error) {
    throw new Error(formatModelApiError(error, agent));
  }
}

function safeReason(reason) {
  return String(reason || "将自动保存图谱修改")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "")
    .replace(/\s+/g, "")
    .slice(0, 80) || "将自动保存图谱修改";
}

function registeredTreeVersionsDir(tree = activeTreeEntry) {
  return tree?.path === "task-tree.md" ? versionsDir : path.join(versionsDir, "trees", tree?.id || "method");
}

async function backupTree(reason, tree = activeTreeEntry, filePath = resolveTreeFile(projectRoot, tree), content) {
  if (!existsSync(filePath)) return null;
  // Persist already holds the exact current bytes; re-reading the same file
  // for the backup doubled the I/O of every serialized tree save.
  return recordTreeHistory(registeredTreeVersionsDir(tree), content ?? await readFile(filePath, 'utf8'), reason);
}

function subtreeVersionKey(relPath) {
  return String(relPath || "").trim().replace(/\\/g, "/").replace(/^subtrees\//, "").replace(/\.md$/, "") || "subtree";
}

function subtreeVersionsDir(relPath) {
  return path.join(versionsDir, "subtrees", subtreeVersionKey(relPath));
}

async function backupSubtreeFile(relPath, reason) {
  const filePath = resolveSubtreeFilePath(relPath);
  if (!filePath || !existsSync(filePath)) return null;
  return recordTreeHistory(subtreeVersionsDir(relPath), await readFile(filePath, 'utf8'), reason);
}

async function listSubtreeVersions(relPath) {
  const filePath = resolveSubtreeFilePath(relPath);
  return queueTreeWrite(filePath, async () => {
    if (existsSync(filePath)) await observeTreeHistory(subtreeVersionsDir(relPath), await readFile(filePath, 'utf8'));
    return listTreeHistory(subtreeVersionsDir(relPath));
  });
}

async function readScopeMarkdown(subtreeRel) {
  const rel = String(subtreeRel || "").trim().replace(/\\/g, "/");
  if (rel) {
    const filePath = resolveSubtreeFilePath(rel);
    if (!filePath || !existsSync(filePath)) return null;
    return {
      markdown: await readFile(filePath, "utf8"),
      filePath,
      scope: "subtree",
      rel: path.relative(projectRoot, filePath).replace(/\\/g, "/")
    };
  }
  return {
    markdown: existsSync(treeFile) ? await readFile(treeFile, "utf8") : "",
    filePath: treeFile,
    scope: "main",
    rel: path.basename(treeFile)
  };
}

function buildLoopStopCommand(reason, { soft = true } = {}) {
  if (process.platform !== "win32") return "在当前 Agent 中停止 /loop（Linux/macOS 不需要关闭 IDE 进程）";
  const kitScript = "llm-task-tree-kit/scripts/chain-loop-stop.ps1";
  const escaped = String(reason || "链式执行结束").replace(/"/g, '`"');
  if (soft) {
    return `powershell -File ${kitScript} -SoftOnly -Reason "${escaped}"`;
  }
  return `powershell -File ${kitScript} -Hard -Reason "${escaped}"`;
}

async function writeCurrentVersion(markdown, tree = activeTreeEntry) {
  if (typeof markdown === 'string') await observeTreeHistory(registeredTreeVersionsDir(tree), markdown);
}

async function listVersions(tree = activeTreeEntry) {
  const filePath = resolveTreeFile(projectRoot, tree);
  return queueTreeWrite(filePath, async () => {
    if (existsSync(filePath)) await writeCurrentVersion(await readFile(filePath, 'utf8'), tree);
    return listTreeHistory(registeredTreeVersionsDir(tree));
  });
}

async function walkFiles(root, fileName) {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(fullPath, fileName));
    else if (entry.isFile() && entry.name === fileName) files.push(fullPath);
  }
  return files;
}

function extractSkillDescription(text) {
  const match = text.match(/^description:\s*([\s\S]+?)(\r?\n[a-zA-Z_-]+:|\r?\n---|\r?\n# )/m);
  return match ? match[1].trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ") : "";
}

function extractSkillName(text, filePath) {
  const match = text.match(/^name:\s*(.+)$/m);
  return match ? match[1].trim().replace(/^["']|["']$/g, "") : path.basename(path.dirname(filePath));
}

const EXACT_SKILL_CN = {
  diagnose: "诊断复杂 bug/性能问题：复现、缩小范围、假设验证、修复与回归。",
  "diagnosing-bugs": "诊断复杂 bug/性能问题：复现、缩小范围、假设验证、修复与回归。",
  tdd: "测试驱动开发：先写失败测试，再最小实现，最后重构。",
  "grill-me": "动手前追问澄清：目标、边界、约束与风险。",
  "grill-with-docs": "追问澄清计划，并沉淀术语与决策文档。",
  handoff: "把当前上下文压成交接文档，供下轮会话继续。",
  "to-prd": "把讨论整理成 PRD/规格文档，便于拆分执行。",
  "to-issues": "把计划拆成可执行 issue，或分诊排序问题。",
  prototype: "快速做可丢弃原型，验证交互与实现路径。",
  "find-skills": "按任务目标搜索、推荐或安装 agent skills。",
  "write-a-skill": "把可复用工作流写成新 skill。",
  "skill-creator": "创建、修改并评测 agent skill，优化内容与触发准确率。",
  "skill-installer": "从官方清单或指定 GitHub 仓库安装 Codex skill。",
  autoskill: "分析本机 screenpipe 工作轨迹，发现重复科研流程并起草新 skill。",
  "ask-matt": "在现有工程 skills 中选择合适入口，并给出从想法到交付的调用顺序。",
  "task-tree-grill": "访谈式建树/修树：生成 task-tree 节点、边与 GraphState。",
  "task-tree-chain-run": "按执行链单步跑 Codex/Cursor loop（chain-step + NextIdea）。",
  vllm: "vLLM 生产推理：PagedAttention、连续批处理、OpenAI API、量化与张量并行。",
  "serving-llms-vllm": "vLLM 生产推理：PagedAttention、连续批处理、OpenAI API、量化与张量并行。",
  sglang: "SGLang 推理：RadixAttention 前缀缓存、结构化/JSON 解码、agent 前缀共享。",
  "tensorrt-llm": "TensorRT-LLM：NVIDIA 栈上的低延迟推理与编译优化。",
  "llama-cpp": "llama.cpp 本地 CPU/GPU 推理与 GGUF 模型加载。",
  peft: "PEFT 参数高效微调：LoRA/适配器，少显存微调大模型。",
  "trl-fine-tuning": "TRL 微调：SFT/DPO/PPO 等 HuggingFace 训练循环。",
  unsloth: "Unsloth 加速微调：更快 LoRA/SFT，省显存。",
  verl: "verl 分布式 RLHF/GRPO 训练框架（Ray + vLLM）。",
  "grpo-rl-training": "GRPO 强化学习训练：组相对策略优化。",
  openrlhf: "OpenRLHF：开源 RLHF/PPO/DPO 训练管线。",
  axolotl: "Axolotl 统一 YAML 配置微调多种开源模型。",
  "llama-factory": "LLaMA-Factory 一站式微调、评测与导出。",
  litgpt: "LitGPT 轻量训练/微调 GPT 类模型。",
  deepspeed: "DeepSpeed 分布式训练与 ZeRO 显存优化。",
  accelerate: "HuggingFace Accelerate 简化多卡/混合精度训练。",
  "pytorch-fsdp2": "PyTorch FSDP2 全分片数据并行大模型训练。",
  "pytorch-lightning": "PyTorch Lightning 结构化训练循环与日志。",
  "megatron-core": "Megatron-Core 大规模 Transformer 并行训练。",
  "moe-training": "MoE 混合专家模型训练与路由策略。",
  "flash-attention": "FlashAttention 加速注意力，降显存提吞吐。",
  bitsandbytes: "bitsandbytes 8bit/4bit 量化训练与推理。",
  awq: "AWQ 激活感知权重量化，加速推理。",
  gptq: "GPTQ 权重量化压缩，适合边缘部署。",
  gguf: "GGUF 格式转换与 llama.cpp 生态量化。",
  hqq: "HQQ 半二次量化，低比特推理。",
  "model-merging": "合并多个微调权重（SLERP/TIES 等）。",
  "model-pruning": "结构化/非结构化剪枝减参数。",
  "knowledge-distillation": "知识蒸馏：小模型学大模型。",
  chroma: "Chroma 嵌入式向量库与本地 RAG。",
  faiss: "FAISS 高效向量相似度检索。",
  qdrant: "Qdrant 向量数据库与过滤检索。",
  pinecone: "Pinecone 托管向量索引与语义检索。",
  langchain: "LangChain 链式调用、工具与 RAG 编排。",
  llamaindex: "LlamaIndex 数据索引与 RAG 管线。",
  crewai: "CrewAI 多角色 agent 协作编排。",
  autogpt: "AutoGPT 自主 agent 任务循环。",
  dspy: "DSPy 声明式 prompt/模块优化与评测。",
  outlines: "Outlines 结构化生成：JSON/regex/grammar 约束解码。",
  guidance: "Guidance 模板化约束生成与 token 级控制。",
  instructor: "Instructor 结构化输出（Pydantic）与 LLM 解析。",
  "mcp-builder": "构建 MCP 服务器，把工具暴露给 agent。",
  "literature-review": "多视角对话式文献综述与证据综合。",
  "literature-search-arxiv": "arXiv/学术文献检索与元数据整理。",
  "citation-management": "引用管理、BibTeX 与文献库整理。",
  "ml-paper-writing": "机器学习论文结构与段落写作。",
  "systems-paper-writing": "系统类论文写作与实验叙事。",
  "academic-plotting": "学术论文配图：matplotlib/seaborn 规范图。",
  "brainstorming-research-ideas": "研究选题 brainstorm 与方向发散。",
  "creative-thinking-for-research": "研究创意与问题重构方法。",
  "experiment-design": "实验设计、对照与变量控制。",
  triage: "问题分诊：归类、优先级与下一步行动。",
  "improve-codebase-architecture": "改进模块边界、领域模型与代码结构。",
  "ai-research-reproduction": "复现论文/开源实现的步骤与验证。",
  "ai-research-explore": "探索新研究方向与基线对比。",
  docx: "读写编辑 Word docx 文档。",
  pptx: "制作与修改 PPT/幻灯片。",
  xlsx: "Excel 表格读写、公式与多 sheet。",
  pdf: "PDF 解析、提取与批注。",
  "frontend-design": "高质感前端界面与交互设计实现。",
  "web-artifacts-builder": "构建可交付的 Web 小组件/artifact。",
  modal: "Modal 云函数/GPU 无服务器部署。",
  skypilot: "SkyPilot 多云 GPU 任务调度。",
  mlflow: "MLflow 实验跟踪、模型注册与对比。",
  tensorboard: "TensorBoard 训练曲线与可视化。",
  "weights-and-biases": "W&B 实验日志、超参与 artifact。",
  swanlab: "SwanLab 训练监控与实验管理。",
  nanogpt: "nanoGPT 极简 GPT 训练教学代码。",
  torchtitan: "TorchTitan Meta 官方大模型训练栈。",
  "lm-evaluation-harness": "Eleuther 评测 harness：多 benchmark 测模型。",
  "bigcode-evaluation-harness": "代码模型评测（HumanEval 等）。",
  "nemo-evaluator": "NVIDIA NeMo 模型评测套件。",
  llamaguard: "LlamaGuard 内容安全分类与护栏。",
  "prompt-guard": "Prompt 注入/越狱检测与防护。",
  "nemo-guardrails": "NeMo Guardrails 对话流程与安全轨。",
  whisper: "Whisper 语音转文字与多语言 ASR。",
  "stable-diffusion": "Stable Diffusion 文生图/图生图。",
  llava: "LLaVA 多模态图文理解与对话。",
  "segment-anything": "SAM 图像分割与 mask 生成。",
  clip: "CLIP 图文嵌入与零样本分类。",
  "sentence-transformers": "句子 embedding 与语义相似度。",
  saelens: "SAE 稀疏自编码器可解释性分析。",
  pyvene: "pyvene 模型干预与因果分析。",
  "transformer-lens": "TransformerLens 激活/注意力探查。",
  nnsight: "nnsight 神经网络内部追踪与编辑。",
  "long-context": "长上下文扩展：位置插值/窗口技巧。",
  rwkv: "RWKV 线性注意力 RNN 式 LLM。",
  mamba: "Mamba 状态空间模型训练与推理。",
  ray: "Ray Data 分布式数据预处理。",
  "ray-train": "Ray Train 分布式训练编排。",
  slime: "Slime RL 训练框架（若已安装）。",
  miles: "Miles 相关 agent/训练工具（按 SKILL 专项）。",
  openpi: "OpenPI 策略/机器人相关（按 SKILL 专项）。",
  "openvla-oft": "OpenVLA 视觉-语言-动作模型微调。",
  cosmos: "Cosmos 相关（按 SKILL 专项）。",
  "cosmos-policy": "Cosmos 策略模型训练/推理专项。",
  "0-autoresearch-skill": "自动研究循环：假设→实验→记录。",
  "a-evolve": "进化式搜索改进方案或代码。",
  "doc-coauthoring": "与人协作共写文档（分段审稿式）。",
  "internal-comms": "内部沟通稿：周报、通报、FAQ。",
  "presenting-conference-talks": "学术报告结构与演讲稿。",
  "latex-thesis-zh": "中文 LaTeX 学位论文排版。",
  caveman: "极简/debug 式问题排查风格 skill。",
  grill: "追问式澄清（grill 系列）。"
};

const EXACT_SKILL_HIGHLIGHT_CN = {
  "find-skills": "亮点：先搜索可用能力，再决定安装；适合本机还没有目标 skill。",
  "write-a-skill": "亮点：把已有工作流直接整理成可复用 skill，侧重编写规范。",
  "skill-creator": "亮点：包含有/无 skill 对照评测、迭代改写和触发描述优化。",
  "skill-installer": "亮点：支持官方精选、实验目录和指定 GitHub 路径（含私有仓库）。",
  autoskill: "亮点：依据真实操作历史发现重复流程；需本机已运行 screenpipe，并由用户显式触发。",
  "ask-matt": "亮点：它是工程工作流路由器，不负责安装或编写 skill。",
  "task-tree-grill": "亮点：直接生成可落盘的节点、边和 Current/Next 状态，不只是给文字建议。",
  "task-tree-chain-run": "亮点：一次只推进执行链的一步，适合受控连续运行。"
};

const NAME_PATTERN_CN = [
  { test: (n) => /vllm|pagedattention/i.test(n), text: "vLLM 在线推理：连续批处理、KV 缓存优化、OpenAI 兼容端点。" },
  { test: (n) => /^sglang$/i.test(n), text: "SGLang：RadixAttention 前缀缓存与结构化解码 serving。" },
  { test: (n) => /tensorrt/i.test(n), text: "TensorRT 系列：NVIDIA 推理编译与低延迟部署。" },
  { test: (n) => /llama\.?cpp|gguf/i.test(n), text: "本地 GGUF/llama.cpp 推理与量化加载。" },
  { test: (n) => /fine.?tun|lora|peft|sft|dpo|ppo|rlhf|grpo/i.test(n), text: "大模型微调或强化学习对齐训练。" },
  { test: (n) => /quant|gguf|gptq|awq|fp8|int8|int4/i.test(n), text: "模型量化压缩与低比特推理部署。" },
  { test: (n) => /rag|retriev|embed|vector|faiss|chroma|qdrant|pinecone/i.test(n), text: "RAG/向量检索与知识库构建。" },
  { test: (n) => /agent|crew|langchain|llamaindex|autogpt/i.test(n), text: "Agent 编排、工具调用或多 agent 协作。" },
  { test: (n) => /literature|citation|arxiv|paper|scholar/i.test(n), text: "文献检索、引用或论文写作辅助。" },
  { test: (n) => /stat|regression|survival|power analysis/i.test(n), text: "统计分析、假设检验或样本量计算。" },
  { test: (n) => /plot|matplotlib|seaborn|visual/i.test(n), text: "科研绘图与可视化出图。" },
  { test: (n) => /train|deepspeed|fsdp|megatron|moe/i.test(n), text: "大规模或分布式模型训练工程。" },
  { test: (n) => /eval|benchmark|harness/i.test(n), text: "模型评测 benchmark 与指标对比。" },
  { test: (n) => /guard|safety|jailbreak/i.test(n), text: "模型安全、护栏或内容审核。" },
  { test: (n) => /docx|pptx|xlsx|pdf|word|slides/i.test(n), text: "办公文档（Word/PPT/Excel/PDF）处理。" },
  { test: (n) => /task-tree/i.test(n), text: "任务图 task-tree 协作与节点推进。" },
  { test: (n) => /skill/i.test(n), text: "Skill 编写、路由或发现。" },
  { test: (n) => /bio|genomic|protein|chem|drug|rdkit/i.test(n), text: "生物信息/化学信息学专项流程。" },
  { test: (n) => /speech|whisper|audio|tts/i.test(n), text: "语音/音频处理与转写。" },
  { test: (n) => /diffusion|image|vision|vlm|llava/i.test(n), text: "图像/多模态生成或理解。" }
];

function inferChineseSkillSummary(name, description) {
  const text = String(description || "").toLowerCase();
  const bits = [];
  const lexicon = [
    { re: /pagedattention|continuous batching/, cn: "连续批处理" },
    { re: /prefix caching|radixattention/, cn: "前缀缓存" },
    { re: /structured (generation|output|decoding)|constrained decoding/, cn: "结构化解码" },
    { re: /openai[- ]compatible|openai api/, cn: "OpenAI 兼容 API" },
    { re: /fine-tun|lora|adapter/, cn: "微调/LoRA" },
    { re: /quantiz|gguf|gptq|awq|fp8|int8/, cn: "量化部署" },
    { re: /tensor parallel/, cn: "张量并行" },
    { re: /multi-agent|agentic/, cn: "Agent 工作流" },
    { re: /function calling|tool call/, cn: "工具调用" },
    { re: /retrieval augmented|rag/, cn: "RAG" },
    { re: /vector (database|store)|embedding search/, cn: "向量检索" },
    { re: /literature review|survey paper/, cn: "文献综述" },
    { re: /hypothesis test|regression|statistical/, cn: "统计分析" },
    { re: /distributed training|multi-gpu/, cn: "分布式训练" },
    { re: /low latency|throughput/, cn: "低延迟/高吞吐" },
    { re: /json schema|regex output/, cn: "JSON/正则约束输出" }
  ];
  for (const { re, cn } of lexicon) {
    if (re.test(text) && !bits.includes(cn)) bits.push(cn);
    if (bits.length >= 4) break;
  }
  const label = String(name || "skill").replace(/^serving-llms-/, "");
  if (bits.length) return `「${label}」：${bits.join("、")}。`;
  const topic = label
    .replace(/literature|paper|citation/gi, "文献")
    .replace(/research/gi, "研究")
    .replace(/review/gi, "审查")
    .replace(/search|lookup|find/gi, "检索")
    .replace(/writing|writer/gi, "写作")
    .replace(/install|installer/gi, "安装")
    .replace(/skill/gi, "能力")
    .replace(/agent/gi, "智能体")
    .replace(/[-_]+/g, " ")
    .trim();
  return `用于${topic || label}任务，提供针对性的执行步骤与检查项。`;
}

function toChineseSkillSummary(name, description, folder = "") {
  const keys = [name, folder].filter(Boolean);
  for (const key of keys) {
    if (EXACT_SKILL_CN[key]) return EXACT_SKILL_CN[key];
    const lower = key.toLowerCase();
    if (EXACT_SKILL_CN[lower]) return EXACT_SKILL_CN[lower];
  }
  for (const rule of NAME_PATTERN_CN) {
    for (const key of keys) {
      if (rule.test(key)) return rule.text;
    }
  }
  return inferChineseSkillSummary(name || folder, description);
}

function toChineseSkillHighlight(name, description, functionText) {
  const key = String(name || "").toLowerCase();
  if (EXACT_SKILL_HIGHLIGHT_CN[key]) return EXACT_SKILL_HIGHLIGHT_CN[key];
  const text = String(description || "").toLowerCase();
  if (/screenpipe/.test(text)) return "亮点：从本机操作轨迹提炼真实重复流程；需要 screenpipe。";
  if (/github repo|curated list/.test(text) && /install/.test(text)) return "亮点：可从清单或 GitHub 路径直接安装，适合补齐缺失能力。";
  if (/benchmark|eval|test prompt/.test(text)) return "亮点：带测试与效果对比，适合需要验证质量的任务。";
  if (/multi-agent|agentic/.test(text)) return "亮点：侧重多智能体分工、交接或协同执行。";
  if (/local|offline|privacy/.test(text)) return "亮点：强调本地执行或隐私边界。";
  const topic = String(functionText || "").replace(/[。；].*$/, "").slice(0, 48);
  return `亮点：聚焦${topic || name}，只在当前任务明确相关时启用。`;
}

function publicSkillPayload(skill) {
  return {
    id: skill.id,
    name: skill.name,
    functionText: skill.functionText,
    highlightText: skill.highlightText,
    matchText: skill.matchText || "",
    source: skill.repo || "",
    score: skill.score || 0
  };
}

async function loadSkillIndex() {
  if (skillIndexCache) return skillIndexCache;
  const roots = [
    { repo: "project", root: path.join(projectRoot, "skills") },
    { repo: "kit", root: path.join(kitDir, "skills") },
    { repo: "codex", root: path.join(homeDir, ".codex", "skills") },
    { repo: "agents", root: path.join(homeDir, ".agents", "skills") },
    { repo: "orchestra", root: path.join(homeDir, ".orchestra", "skills") }
  ].filter((item) => item.root && existsSync(item.root));
  const skills = [];
  for (const item of roots) {
    const files = await walkFiles(item.root, "SKILL.md");
    for (const filePath of files) {
      const text = await readFile(filePath, "utf8");
      const name = extractSkillName(text, filePath);
      const description = extractSkillDescription(text);
      if (!description) continue;
      const folder = path.basename(path.dirname(filePath));
      skills.push({
        id: `${item.repo}:${name}`,
        repo: item.repo,
        name,
        path: filePath,
        description,
        functionText: toChineseSkillSummary(name, description, folder),
        highlightText: toChineseSkillHighlight(name, description, toChineseSkillSummary(name, description, folder))
      });
    }
  }
  skillIndexCache = skills.sort((a, b) => a.name.localeCompare(b.name));
  return skillIndexCache;
}

function tokenize(value) {
  const stopWords = new Set([
    "skill", "skills", "agent", "agents",
    "能力", "技能", "当前", "任务", "节点", "选择", "筛选", "推荐"
  ]);
  return String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !stopWords.has(word));
}

function scoreSkill(skill, queryTokens, queryText) {
  const haystack = `${skill.name} ${skill.description}`.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (haystack.includes(token)) score += token.length > 4 ? 3 : 1;
  }
  if (queryText.includes(skill.name.toLowerCase())) score += 20;
  if (skill.name === "ask-matt" || skill.name === "autoskill") score += 2;
  score += intentBoost(skill.name, queryText);
  return score;
}

function preferredSkillCopy(current, candidate) {
  if (!current) return candidate;
  const repoRank = { project: 0, kit: 1, codex: 2, agents: 3, orchestra: 4 };
  const currentSystem = /[\\/]\.system[\\/]/i.test(current.path || "") ? 1 : 0;
  const candidateSystem = /[\\/]\.system[\\/]/i.test(candidate.path || "") ? 1 : 0;
  if (currentSystem !== candidateSystem) return candidateSystem < currentSystem ? candidate : current;
  const currentRank = repoRank[current.repo] ?? 99;
  const candidateRank = repoRank[candidate.repo] ?? 99;
  if (candidateRank !== currentRank) return candidateRank < currentRank ? candidate : current;
  return String(candidate.path || "").length < String(current.path || "").length ? candidate : current;
}

function dedupeSkillsByIdentity(skills) {
  const byName = new Map();
  for (const skill of skills) {
    const key = String(skill.name || "").trim().toLowerCase();
    byName.set(key, preferredSkillCopy(byName.get(key), skill));
  }
  return [...byName.values()];
}

function dedupeSkillsByDescription(skills) {
  const seen = new Set();
  return skills.filter((skill) => {
    const key = String(skill.functionText || "").replace(/\s+/g, "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function skillMatchText(skill, queryTokens, queryText) {
  const name = String(skill.name || "").toLowerCase();
  if (name === "ask-matt" && /选择|筛选|推荐|路由|哪个|which|route/.test(queryText)) {
    return "匹配当前任务：先判断应该调用哪个 skill";
  }
  if (name === "find-skills" && /搜索|查找|发现|安装|search|find|install/.test(queryText)) {
    return "匹配当前任务：搜索或补齐可用 skill";
  }
  if (["skill-creator", "write-a-skill"].includes(name) && /编写|创建|修改|描述|亮点|评测|write|create|edit|description|eval/.test(queryText)) {
    return "匹配当前任务：改进 skill 内容、说明或触发";
  }
  if (name === "skill-installer" && /安装|install|github|仓库/.test(queryText)) {
    return "匹配当前任务：从清单或仓库安装 skill";
  }
  if (name === "autoskill" && /screenpipe|工作轨迹|操作历史|重复流程|recent work/.test(queryText)) {
    return "匹配当前任务：从真实操作历史发现新 skill";
  }
  const haystack = `${skill.name} ${skill.description}`.toLowerCase();
  const matched = [...new Set(queryTokens.filter((token) =>
    token.length <= 18 && haystack.includes(token)
  ))].slice(0, 3);
  if (matched.length) return `匹配节点关键词：${matched.join("、")}`;
  if (/skill|skills|技能|能力|路由|筛选/.test(queryText)) return "匹配当前任务：skill 筛选、路由或维护";
  if (/任务树|任务图|task-tree/.test(queryText)) return "匹配当前任务：任务图维护与推进";
  if (/bug|debug|报错|失败|修复/.test(queryText)) return "匹配当前任务：诊断与修复";
  if (/论文|文献|paper|research/.test(queryText)) return "匹配当前任务：科研与文献处理";
  return "与当前节点目标最接近";
}

function intentBoost(name, queryText) {
  const rules = [
    { names: ["diagnose", "diagnosing-bugs"], patterns: [/bug|debug|fail|error|broken|slow|regression|调试|报错|失败|定位|修复|没反应|性能/], boost: 25 },
    { names: ["tdd"], patterns: [/test|spec|coverage|测试|验证|回归/], boost: 18 },
    { names: ["grill-with-docs", "grilling", "grill-me"], patterns: [/需求|澄清|计划|设计|不确定|追问|讨论|对齐|grill/], boost: 16 },
    { names: ["to-prd"], patterns: [/prd|需求文档|产品文档|规格|specification/], boost: 18 },
    { names: ["to-issues"], patterns: [/issue|ticket|拆分|任务拆解|工单/], boost: 18 },
    { names: ["implement"], patterns: [/实现|编码|开发|落地|execute|implement/], boost: 15 },
    { names: ["review"], patterns: [/review|审查|代码审查|检查变更/], boost: 18 },
    { names: ["prototype"], patterns: [/原型|prototype|试做|探索界面|交互方案/], boost: 18 },
    { names: ["domain-modeling", "codebase-design"], patterns: [/领域|术语|架构|模块|接口|边界|重构|domain|architecture/], boost: 16 },
    { names: ["ask-matt"], patterns: [/选择.*skill|筛选.*skill|推荐.*skill|哪个.*skill|技能.*路由|能力.*路由|自动调用|route.*skill/], boost: 32 },
    { names: ["find-skills"], patterns: [/搜索.*skill|查找.*skill|发现.*skill|安装.*skill|search.*skill|find.*skill/], boost: 22 },
    { names: ["skill-creator", "write-a-skill"], patterns: [/编写.*skill|创建.*skill|修改.*skill|skill.*描述|skill.*亮点|skill.*评测|write.*skill|create.*skill|skill.*description|skill.*eval/], boost: 26 },
    { names: ["skill-installer"], patterns: [/安装.*skill|install.*skill|github.*skill|skill.*仓库/], boost: 30 },
    { names: ["autoskill"], patterns: [/screenpipe|工作轨迹|操作历史|重复.*流程|recent work|workflow history/], boost: 34 },
    { names: ["task-tree-grill"], patterns: [/task-tree|任务树|任务图|建树|初始树|建立.*树|一开始.*树|current|nextplan/], boost: 35 },
    { names: ["literature-review", "research-lookup", "paper-lookup"], patterns: [/论文|文献|research|paper|sota|综述/], boost: 20 },
    { names: ["scientific-writing"], patterns: [/论文写作|scientific writing|manuscript|imrad/], boost: 20 },
    { names: ["statistical-analysis", "statistical-power"], patterns: [/统计|显著性|样本量|power|p值|回归分析/], boost: 20 }
  ];
  return rules.reduce((sum, rule) => {
    if (!rule.names.includes(name)) return sum;
    return sum + (rule.patterns.some((pattern) => pattern.test(queryText)) ? rule.boost : 0);
  }, 0);
}

async function recommendSkills(body) {
  const allSkills = await loadSkillIndex();
  const skillsById = new Map(allSkills.map((skill) => [skill.id, skill]));
  const skills = dedupeSkillsByIdentity(allSkills);
  const queryText = [
    body?.nextPlan,
    body?.nextIdea,
    body?.node?.title,
    body?.node?.problem,
    body?.node?.approach,
    body?.node?.metrics,
    body?.node?.notes
  ].filter(Boolean).join("\n").toLowerCase();
  const queryTokens = tokenize(queryText);
  let scored = skills
    .map((skill) => ({
      ...skill,
      score: scoreSkill(skill, queryTokens, queryText),
      matchText: skillMatchText(skill, queryTokens, queryText)
    }))
    .filter((skill) => skill.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const topScore = scored[0]?.score || 0;
  if (topScore >= 10) scored = scored.filter((skill) => skill.score >= Math.max(5, Math.floor(topScore * 0.3)));
  scored = dedupeSkillsByDescription(scored).slice(0, 8);

  if (!scored.length) {
    scored = skills
      .filter((skill) => ["ask-matt", "grill-with-docs", "grilling", "autoskill", "scientific-critical-thinking"].includes(skill.name))
      .map((skill) => ({ ...skill, score: 0, matchText: "通用候选：节点信息不足时用于进一步澄清或路由" }));
    scored = dedupeSkillsByDescription(scored).slice(0, 6);
  }

  const selectedIds = String(body?.selectedSkills || "")
    .split(/,\s*/)
    .map((item) => item.trim())
    .filter(Boolean);
  const result = [];
  const seen = new Set();
  const seenNames = new Set();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    const skill = skillsById.get(id);
    const name = skill?.name || (id.includes(":") ? id.split(":").slice(1).join(":") : id);
    const nameKey = String(name).toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seen.add(id);
    seenNames.add(nameKey);
    result.push(skill ? publicSkillPayload({ ...skill, score: skill.score || 0, matchText: "当前节点已选择" }) : publicSkillPayload({
      id,
      name,
      functionText: toChineseSkillSummary(name, ""),
      highlightText: toChineseSkillHighlight(name, "", ""),
      matchText: "当前节点已选择",
      score: 0
    }));
  }
  for (const skill of scored) {
    const nameKey = String(skill.name || "").toLowerCase();
    if (seen.has(skill.id) || seenNames.has(nameKey)) continue;
    seen.add(skill.id);
    seenNames.add(nameKey);
    result.push(publicSkillPayload(skill));
  }
  return result.slice(0, 16);
}

function safeWorkspaceFilePath(value) {
  const raw = decodeURIComponent(String(value || "").trim());
  if (!raw) return null;
  const normalized = raw.replace(/\//g, path.sep);
  const filePath = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(projectRoot, normalized);
  const root = path.resolve(projectRoot);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) return null;
  return filePath;
}

async function readTextFilePreview(filePath, maxChars = 6000) {
  const info = await stat(filePath);
  if (!info.isFile()) {
    const error = new Error("Path is not a file");
    error.statusCode = 400;
    throw error;
  }
  const limit = Math.max(400, Math.min(50000, Number(maxChars) || 6000));
  const maxBytes = Math.min(info.size, limit * 4);
  const file = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await file.read(buffer, 0, maxBytes, 0);
    const content = buffer.subarray(0, bytesRead).toString("utf8");
    return {
      size: info.size,
      truncated: info.size > bytesRead,
      content: content.length > limit ? content.slice(0, limit) : content
    };
  } finally {
    await file.close();
  }
}

function collectEditorCandidates(env = {}) {
  const editors = [];
  const seen = new Set();
  const push = (name, command, shell = false) => {
    const cmd = String(command || "").trim();
    if (!cmd) return;
    const key = `${name}:${cmd}`;
    if (seen.has(key)) return;
    seen.add(key);
    editors.push({ name, command: cmd, shell });
  };

  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "";

  push("Cursor", env.CURSOR_CLI_PATH || process.env.CURSOR_CLI_PATH);
  push("Cursor", env.CURSOR_PATH || process.env.CURSOR_PATH);
  for (const candidate of [
    path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
    path.join(localAppData, "Programs", "Cursor", "Cursor.exe"),
    path.join(programFiles, "Cursor", "Cursor.exe"),
    path.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
    "D:\\cursor\\Cursor.exe",
    "D:\\cursor\\resources\\app\\bin\\cursor.cmd"
  ]) {
    if (existsSync(candidate)) push("Cursor", candidate, candidate.endsWith(".cmd"));
  }

  push("VS Code", env.CODE_CLI_PATH || process.env.CODE_CLI_PATH);
  push("VS Code", env.VSCODE_PATH || process.env.VSCODE_PATH);
  for (const candidate of [
    path.join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
    path.join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
    path.join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"),
    "D:\\Microsoft VS Code\\bin\\code.cmd"
  ]) {
    if (existsSync(candidate)) push("VS Code", candidate, true);
  }

  for (const entry of String(process.env.PATH || "").split(path.delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    for (const [name, bin, shell] of [
      ["Cursor", "cursor.cmd", true],
      ["Cursor", "cursor.exe", false],
      ["Cursor", "cursor", true],
      ["VS Code", "code.cmd", true],
      ["VS Code", "code", true]
    ]) {
      const candidate = path.join(trimmed, bin);
      if (existsSync(candidate)) push(name, candidate, shell);
    }
  }

  push("Cursor", "cursor", process.platform === "win32");
  push("VS Code", "code", process.platform === "win32");

  return editors;
}

async function openInEditor(filePath, lineValue = 1) {
  const env = await loadLocalEnv();
  const line = Math.max(1, Number.parseInt(String(lineValue), 10) || 1);
  const target = `${filePath}:${line}`;
  const errors = [];
  for (const editor of collectEditorCandidates(env)) {
    try {
      const options = {
        cwd: projectRoot,
        timeout: 8000,
        windowsHide: true
      };
      if (editor.shell) options.shell = true;
      await execFileAsync(editor.command, ["-g", target], options);
      return { editor: editor.name, path: filePath, line };
    } catch (error) {
      errors.push(`${editor.name} (${editor.command}): ${error.message}`);
    }
  }
  const hint = "请安装 Cursor 或 VS Code，并在项目 .env 中设置 CURSOR_CLI_PATH=Cursor.exe 完整路径。";
  throw new Error(errors.length ? `${hint} 尝试记录: ${errors.join(" | ")}` : hint);
}

function collectNodeField(markdown, fieldName) {
  const values = new Map();
  let currentId = "";
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const heading = line.match(/^##\s+([A-Za-z0-9_-]+)\s+-\s+.+$/);
    if (heading) {
      currentId = heading[1].trim();
      continue;
    }
    if (!currentId) continue;
    const field = line.match(new RegExp(`^-\\s+${fieldName}:\\s*(.*)$`));
    if (field) values.set(currentId, field[1].trim());
  }
  return values;
}

function mergePreservedNodeFields(incoming, current) {
  const completionByNode = collectNodeField(current, "Completion");
  if (!completionByNode.size) return incoming;

  const lines = String(incoming || "").split(/\r?\n/);
  const output = [];
  let currentId = "";
  let seenCompletion = false;

  function maybeInsertCompletion() {
    if (!currentId || seenCompletion || !completionByNode.has(currentId)) return;
    output.push(`- Completion: ${completionByNode.get(currentId)}`);
    seenCompletion = true;
  }

  for (const line of lines) {
    const heading = line.match(/^##\s+([A-Za-z0-9_-]+)\s+-\s+.+$/);
    if (heading) {
      maybeInsertCompletion();
      currentId = heading[1].trim();
      seenCompletion = false;
      output.push(line);
      continue;
    }

    if (currentId && /^-\s+Completion:\s*/.test(line)) seenCompletion = true;
    if (currentId && /^-\s+Problem:\s*/.test(line)) maybeInsertCompletion();
    output.push(line);
  }

  maybeInsertCompletion();
  return output.join("\n");
}

function mergePreservedGraphStateFocus(incoming, current, { allowChange = false } = {}) {
  if (allowChange || !current) return incoming;
  const prev = parseGraphStateFields(current);
  const nextState = parseGraphStateFields(incoming);
  if (isChainRunActive(nextState) || isChainRunActive(prev)) return incoming;
  let markdown = incoming;
  markdown = setGraphStateField(markdown, "Current", prev.current || "");
  markdown = setGraphStateField(markdown, "Next", prev.next || "");
  markdown = setGraphStateField(markdown, "NextPlan", prev.nextPlan || "");
  if (/^-\s+ChainForceNext:/m.test(current) || /^-\s+ChainForceNext:/m.test(incoming)) markdown = setGraphStateField(markdown, "ChainForceNext", prev.chainForceNext || "");
  return markdown;
}

function isChainRunActive(state = {}) {
  return String(state.chainRunStatus || "").trim() === "running";
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const normalized = path.normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(publicDir, normalized);

  if (!filePath.startsWith(publicDir)) {
    send(res, 403, "Forbidden");
    return;
  }

  if (!existsSync(filePath)) {
    send(res, 404, "Not found");
    return;
  }

  const ext = path.extname(filePath);
  let body = await readFile(filePath);
  if (ext === '.html' && pathname === '/index.html') {
    const boot = (await readFile(path.join(publicDir, 'page-boot.js'), 'utf8')).replace(/<\/script/gi, '<\\/script');
    body = body.toString('utf8').replace('<script src="/page-boot.js"></script>', () => `<script>${boot}</script>`);
  }
  // A restored browser tab must revalidate HTML and scripts against the current service.
  res.setHeader('cache-control', 'no-cache');
  send(res, 200, body, mimeTypes[ext] || "application/octet-stream");
}

const handleScopedRequest = async (req, res) => {
  try {
    if (applyEmbedAccess(req, res)) return;
    const reqPath = new URL(req.url, `http://${req.headers.host}`).pathname;
    if(browserSessions.handle(req,res))return;
    if(requiresWorkspaceMaintenance(req))await workspaceMaintenance.wait();

    if(reqPath==='/api/maintenance/storage'&&req.method==='POST'){
      const result=await workspaceMaintenance.sweep();
      jsonResponse(res,result?.skipped==='active'?409:200,result);return;
    }

    if (reqPath === '/api/graph-export-assets' && req.method === 'GET') {
      await serveOfflineUiAssets(req,res,publicDir);
      return;
    }

    if (reqPath === "/api/trees" && req.method === "GET") {
      const registry = await refreshTreeRegistry();
      // Runtime branch trees are retained recovery evidence. Hide them from
      // the normal catalog so already-open, older clients also stop showing
      // stale parallel branches; owning controls may opt into the full list.
      const requestUrl = new URL(req.url, `http://${req.headers.host}`);
      const includeRuntime = requestUrl.searchParams.get('includeRuntime') === '1';
      const visible = includeRuntime ? registry.trees : registry.trees.filter(tree => !tree.runtimeKind);
      const trees = await Promise.all(visible.map(async (tree) => {
        const filePath = resolveTreeFile(projectRoot, tree);
        const info = existsSync(filePath) ? await stat(filePath) : null;
        return { ...tree, active: tree.id === registry.activeMethod, exists: Boolean(info), size: info?.size || 0, mtimeMs: info?.mtimeMs || 0 };
      }));
      jsonResponse(res, 200, { ...registry, trees });
      return;
    }

    if (reqPath === "/api/trees" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      try {
        const current = await refreshTreeRegistry();
        const added = await addTree({ projectRoot, registryFile: treeRegistryFile, registry: current, input: {...body,createFile:true} });
        treeRegistry = added.registry;
        const git = await ensureProjectGitRepository();
        jsonResponse(res, 201, { ok: true, tree: added.tree, registry: added.registry, git });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message || "create tree failed" });
      }
      return;
    }

    if (reqPath === "/api/trees/active" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      try {
        const current = await refreshTreeRegistry();
        treeRegistry = await setActiveMethod({ registryFile: treeRegistryFile, registry: current, treeId: body.treeId || body.id });
        activeTreeEntry = findTree(treeRegistry, treeRegistry.activeMethod);
        treeFile = resolveTreeFile(projectRoot, activeTreeEntry);
        jsonResponse(res, 200, { ok: true, ...treeRegistry });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message || "set active tree failed" });
      }
      return;
    }

    if (reqPath === "/api/maintenance/status" && req.method === "GET") {
      const registry = await refreshTreeRegistry();
      const status = await auditTurnMaintenance({ projectRoot, changedFiles: [], activeTreeId: registry.activeMethod });
      jsonResponse(res, 200, status);
      return;
    }

    if (reqPath === "/api/maintenance/postflight" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const registry = await refreshTreeRegistry();
      const status = await auditTurnMaintenance({
        projectRoot,
        startedAtMs: Number(body.startedAtMs || 0),
        changedFiles: Array.isArray(body.changedFiles) ? body.changedFiles : [],
        activeTreeId: body.activeTreeId || registry.activeMethod
      });
      jsonResponse(res, status.ok ? 200 : 409, status);
      return;
    }

    if (reqPath === "/api/execution-catalog" && req.method === "GET") {
      const catalog = await buildExecutionCatalog({ projectRoot, treeFile, subtreesDir });
      jsonResponse(res, 200, catalog);
      return;
    }

    if (reqPath === "/api/flow-script" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const mode = url.searchParams.get("mode") || "project";
      const catalog = await buildExecutionCatalog({ projectRoot, treeFile, subtreesDir });
      const data = await getFlowScript({ scriptsDir, mode, catalog });
      jsonResponse(res, 200, data);
      return;
    }

    if (reqPath === "/api/flow-script" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      const mode = body.mode || "project";
      if (typeof body.script !== "object" || !Array.isArray(body.script.blocks)) {
        jsonResponse(res, 400, { error: "script.blocks required" });
        return;
      }
      const data = await putFlowScript({
        scriptsDir,
        mode,
        script: body.script,
        reason: body.reason || "保存脚本",
        backup: body.backup !== false
      });
      jsonResponse(res, 200, data);
      return;
    }

    if (reqPath === "/api/flow-script/restore" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const mode = body.mode || "project";
      const versionId = String(body.versionId || "");
      if (!versionId) {
        jsonResponse(res, 400, { error: "versionId required" });
        return;
      }
      try {
        const data = await restoreFlowScript({ scriptsDir, mode, versionId });
        jsonResponse(res, 200, data);
      } catch (error) {
        jsonResponse(res, 404, { error: error.message || "restore failed" });
      }
      return;
    }

    if (reqPath === "/api/flow-script/drift" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const mode = url.searchParams.get("mode") || "project";
      const catalog = await buildExecutionCatalog({ projectRoot, treeFile, subtreesDir });
      const { script } = await getFlowScript({ scriptsDir, mode, catalog });
      const drift = computeFlowDrift(catalog, script?.blocks || []);
      const nodeIds = [...new Set(collectFlowNodeIds(script?.blocks || []))];
      const stepPacks = await listStepPackIndex({ scriptsDir, nodeIds });
      jsonResponse(res, 200, { mode, drift, stepPacks });
      return;
    }

    if (reqPath === "/api/flow-script/sync-status" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const mode = body.mode || "project";
      const catalog = await buildExecutionCatalog({ projectRoot, treeFile, subtreesDir });
      const current = await getFlowScript({ scriptsDir, mode, catalog });
      const { blocks, changed } = syncFlowBlockStatuses(catalog, current.script?.blocks || []);
      const data = await putFlowScript({
        scriptsDir,
        mode,
        script: { blocks, focusId: current.script?.focusId || "ROOT" },
        reason: body.reason || `同步 ${changed} 个块状态`,
        backup: body.backup !== false
      });
      jsonResponse(res, 200, { ...data, statusSynced: changed });
      return;
    }

    if (reqPath === "/api/flow-script/rebuild" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const mode = body.mode || "project";
      const catalog = await buildExecutionCatalog({ projectRoot, treeFile, subtreesDir });
      const current = await getFlowScript({ scriptsDir, mode, catalog });
      const built = autoBuildFlowScript(catalog, mode);
      const focusId = resolveRebuiltFlowFocus({
        previousFocusId: current.script?.focusId,
        blocks: built.blocks,
        graphState: catalog.graphState
      });
      const data = await putFlowScript({
        scriptsDir,
        mode,
        script: { blocks: built.blocks, focusId },
        reason: body.reason || "从任务图重排流程",
        backup: body.backup !== false
      });
      jsonResponse(res, 200, data);
      return;
    }

    if (reqPath === "/api/flow-step" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const nodeId = url.searchParams.get("nodeId") || "";
      if (!nodeId) {
        jsonResponse(res, 400, { error: "nodeId required" });
        return;
      }
      const data = await getFlowStep({ scriptsDir, nodeId });
      jsonResponse(res, 200, data);
      return;
    }

    if (reqPath === "/api/flow-step" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      const nodeId = String(body.nodeId || "");
      if (!nodeId) {
        jsonResponse(res, 400, { error: "nodeId required" });
        return;
      }
      const data = await putFlowStep({
        scriptsDir,
        nodeId,
        step: body.step || {},
        reason: body.reason || "更新步骤审计包"
      });
      jsonResponse(res, 200, data);
      return;
    }

    if (reqPath === '/api/requirements-export' && req.method === 'POST') {
      const controller=new AbortController();
      const abort=()=>{if(!res.writableEnded)controller.abort(new Error('需求导出已取消'));};
      res.once('close',abort);
      let heartbeat,streaming=false;
      const send=event=>{if(!res.destroyed&&!res.writableEnded)res.write(JSON.stringify(event)+'\n');};
      try {
        const body=JSON.parse(await readBody(req));
        const scope=await resolveRequestedTree(req.url,body);
        if(!scope){jsonResponse(res,404,{error:'找不到指定任务树'});return;}
        const mod=await import('./server/requirements-export.js');
        if(body.action==='download'){
          const bytes=await mod.buildRequirementsDocx(body.markdown);
          if(!res.destroyed){res.writeHead(200,{'content-type':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','content-disposition':`attachment; filename="requirements.docx"; filename*=UTF-8''${encodeURIComponent(mod.requirementsFilename(mod.requirementsTitle(body.markdown,scope.tree.title)))}`,'cache-control':'no-store'});res.end(bytes);}
        }else if(body.action==='prepare'){
          res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-cache, no-transform','x-accel-buffering':'no'});
          res.flushHeaders();streaming=true;
          const startedAt=Date.now();let progress={phase:'waiting',characters:0};
          const report=next=>{progress={...progress,...next};send({type:'progress',...progress,elapsedMs:Date.now()-startedAt});};
          report(progress);heartbeat=setInterval(()=>report(progress),10000);heartbeat.unref();
          const result=await mod.prepareRequirements({projectRoot,tree:scope.tree,input:body,signal:AbortSignal.any([controller.signal,executionSignal()]),onProgress:report,
            complete:(messages,tree,signal,onProgress)=>completeModelText({cwd:projectRoot,messages,signal,onProgress,environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,...apiTreeEnvironment(projectRoot,tree.id)}})});
          send({type:'complete',...result});res.end();
        }else throw Object.assign(new Error('无效的需求导出操作'),{status:400});
      }catch(error){
        if(!res.destroyed){if(streaming){send({type:'error',error:error.message});res.end();}else jsonResponse(res,error.status||500,{error:error.message});}
      }finally{clearInterval(heartbeat);res.off('close',abort);}
      return;
    }

    if (reqPath === "/api/tree-reading" && ['GET','PATCH','POST','DELETE'].includes(req.method)) {
      const controller=new AbortController();
      const abort=()=>{if(!res.writableEnded)controller.abort(new Error('阅读页已关闭，本次整理已取消'));};
      res.once('close',abort);
      let heartbeat,streaming=false;
      const startedAt=Date.now();let progress={phase:'waiting',characters:0};
      const send=event=>{if(!res.destroyed&&!res.writableEnded)res.write(JSON.stringify(event)+'\n');};
      const report=next=>{progress={...progress,...next};send({type:'progress',...progress,elapsedMs:Date.now()-startedAt});};
      try {
        const body=req.method==='GET'?{}:JSON.parse(await readBody(req));
        const scope=await resolveRequestedTree(req.url,body);
        if(!scope){jsonResponse(res,404,{error:'找不到指定任务树'});return;}
        const requestUrl=new URL(req.url,'http://localhost');
        const reportTree={...scope.tree,reportId:requestUrl.searchParams.get('report')||'main'};
        if(req.method==='DELETE'){jsonResponse(res,200,await treeReading.removeReport(reportTree,body));return;}
        if(req.method==='POST'){
          res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-cache, no-transform','x-accel-buffering':'no'});
          res.flushHeaders();streaming=true;report(progress);
          heartbeat=setInterval(()=>report(progress),10000);heartbeat.unref();
          const document=await treeReading.generate(reportTree,body,{signal:AbortSignal.any([controller.signal,executionSignal()]),onProgress:report});
          send({type:'complete',document});res.end();
        }else{
          const document=req.method==='GET'?await treeReading.get(reportTree):body.action==='create'?await treeReading.createReport(reportTree,body):body.action==='configure'?await treeReading.configure(reportTree,body):await treeReading.edit(reportTree,body);
          jsonResponse(res,200,{document,...(req.method==='GET'&&requestUrl.searchParams.get('all')==='1'?{documents:await treeReading.all(reportTree)}:{})});
        }
      }catch(error){
        if(!res.destroyed){
          if(streaming){send({type:'error',error:error.message,status:error.status||500});res.end();}
          else jsonResponse(res,error.status||500,{error:error.message});
        }
      }finally{clearInterval(heartbeat);res.off('close',abort);}
      return;
    }

    if (reqPath === "/api/tree" && req.method === "GET") {
      const scope = await resolveRequestedTree(req.url);
      if (!scope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      const markdown = existsSync(scope.filePath) ? await readFile(scope.filePath, "utf8") : starterTreeMarkdown(scope.tree);
      // This endpoint is polled every 1.4 s per open tab while agents edit the
      // tree. An unchanged poll must cost a 304, not the whole markdown again.
      const etag = contentEtag([markdown, scope.tree.id, scope.active, scope.registry.activeMethod]);
      if (isNotModified(req, etag)) { res.writeHead(304, { etag, "cache-control": "no-cache" }); res.end(); return; }
      jsonResponse(res, 200, { markdown, tree: { ...scope.tree, active: scope.active }, activeMethod: scope.registry.activeMethod }, { etag, "cache-control": "no-cache" });
      return;
    }

    if (reqPath === "/api/execution-scopes" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        jsonResponse(res, 201, { scope: await executionScopes.create(body) });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message });
      }
      return;
    }

    const executionScopeMatch = reqPath.match(/^\/api\/execution-scopes\/([A-Za-z0-9._-]+)(?:\/(close))?$/);
    if (executionScopeMatch && req.method === "GET") {
      const scope = await executionScopes.get(executionScopeMatch[1]);
      if (!scope) jsonResponse(res, 404, { error: "execution scope not found" });
      else jsonResponse(res, 200, { scope });
      return;
    }
    if (executionScopeMatch?.[2] === "close" && req.method === "POST") {
      const scope = await executionScopes.close(executionScopeMatch[1]);
      if (!scope) jsonResponse(res, 404, { error: "execution scope not found" });
      else jsonResponse(res, 200, { scope });
      return;
    }

    if (reqPath === "/api/tree/agent-subtree-node-patch" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const nodeId = String(body.nodeId || "").trim();
        const scope = await readDeepSeekTreeScope(body);
        const located = await findDeepSeekNode(scope, nodeId);
        if (!located || located.file === scope.filePath) throw new Error(`子树中没有节点 ${nodeId}`);
        if (body.scopeId) await executionScopes.assertWritable(body.scopeId, nodeId, { treeId: scope.tree.id });
        jsonResponse(res, 200, await executeDeepSeekTaskTreeTool("task_tree_write", {
          nodeId, fields: body.fields, reason: body.reason,
          ...(body.treeId ? { treeId: body.treeId } : {})
        }));
      } catch (error) {
        jsonResponse(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    // User-confirmed selection replacement: explicit source + compare-and-swap,
    // serialized with every other write to this exact tree file.
    if (reqPath === "/api/tree/selection" && req.method === "POST") {
      try {
        const body=JSON.parse(await readBody(req));
        if(typeof body.treeId!=='string'||!body.treeId||typeof body.nodeId!=='string'||typeof body.path!=='string')throw Error('需要明确的任务树、来源路径和节点');
        const scope=await readDeepSeekTreeScope(body);
        if(scope.tree.editable===false)throw Object.assign(Error('tree is read-only'),{status:403});
        const expectedPath=body.path || scope.tree.path;
        // An index and its folded detail can both contain the same ID. Locate
        // the explicitly selected source, rather than guessing from that ID.
        const files=await readLinkedTreeFiles({projectRoot,treeFile:scope.tree.path,markdown:scope.markdown});
        const source=files.find(file=>file.path===expectedPath && file.nodes.some(n=>n.id===body.nodeId));
        if(!source)throw Error('所选来源不属于当前任务树，请重新选择原文');
        const result=await queueTreeWrite(source.file,async()=>{
          const current=await readFile(source.file,'utf8');
          const patched=replaceNodeSelection(current,body);
          if(source.file===scope.filePath){
            const saved=await persistTreeMarkdown(scope,patched.markdown,{reason:'应用所选文字改写',source:'ui'});
            return {markdown:saved.persisted,changes:saved.changes};
          }
          await backupSubtreeFile(source.path,'应用所选文字改写');
          await writeFile(source.file,patched.markdown,'utf8');
          if(await readFile(source.file,'utf8')!==patched.markdown)throw Error('保存回读不一致');
          return {markdown:patched.markdown,changes:diffTreeMarkdown(current,patched.markdown)};
        });
        jsonResponse(res,200,{ok:true,treeId:scope.tree.id,path:source.path,...result});
      }catch(error){jsonResponse(res,error.status||400,{error:error.message});}
      return;
    }

    if (reqPath === "/api/tree/node-patch" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const qualityAdvisory = body.qualityMode === 'advisory' || process.env.TASK_TREE_QUALITY_MODE === 'advisory';
        const nodeId = String(body.nodeId || "").trim();
        const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? body.fields : null;
        if (!nodeId || !fields || !Object.keys(fields).length) throw new Error("nodeId and fields are required");
        if (!String(body.reason || "").trim()) throw new Error("reason is required");
        for (const key of Object.keys(fields)) {
          if (/^(Current|Next|NextPlan|Chain|ChainForceNext)$/.test(key)) throw new Error(`${key} 属于 GraphState，不能通过节点字段写入`);
        }
        const scope = await resolveRequestedTree(req.url, body);
        if (!scope) throw new Error("tree not found");
        if (scope.tree.editable === false) {
          jsonResponse(res, 403, { error: "tree is read-only" });
          return;
        }
        const scopeId = String(body.scopeId || "").trim();
        let executionScope = null;
        if (scopeId) executionScope = await executionScopes.assertWritable(scopeId, nodeId, { treeId: scope.tree.id });
        const result = await queueTreeWrite(scope.filePath, async () => {
          const current = existsSync(scope.filePath) ? await readFile(scope.filePath, "utf8") : starterTreeMarkdown(scope.tree);
          const patched = patchNodeFields(current, nodeId, fields);
          const gate = inspectTreeMarkdown(patched.markdown, {
            file: path.relative(projectRoot, scope.filePath).replace(/\\/g, "/"),
            maxBytes: scope.active ? ACTIVE_METHOD_TREE_MAX_BYTES : 0
          });
          if (!qualityAdvisory && (gate.violations.length || gate.longLines.length)) {
            const error = new Error("精炼门禁不通过，已拒绝写入");
            error.status = 422;
            error.details = { violations: gate.violations, longLines: gate.longLines };
            throw error;
          }
          const persisted = await persistTreeMarkdown(scope, patched.markdown, body);
          return { ...persisted, applied: patched.applied, ...(qualityAdvisory ? {advisory:true,warnings:{violations:gate.violations,longLines:gate.longLines}} : {}) };
        });
        jsonResponse(res, 200, {
          ok: true,
          tree: { ...scope.tree, active: scope.active },
          executionScope,
          applied: result.applied,
          ...(result.advisory ? {advisory:true,warnings:result.warnings} : {}),
          changes: result.changes,
          changedNodeIds: changedNodeIds(result.changes)
        });
      } catch (error) {
        jsonResponse(res, error.status || (/范围|可写|关闭/.test(error.message) ? 403 : 400), { error: error.message, ...(error.details || {}) });
      }
      return;
    }

    if (reqPath === "/api/graph-state" && req.method === "GET") {
      const markdown = existsSync(treeFile) ? await readFile(treeFile, "utf8") : "";
      const state = parseGraphStateFields(markdown);
      const chain = parseChainNodeIds(state.chain);
      jsonResponse(res, 200, {
        state: { ...state, chain: state.chain ? "(redacted; use chain-step)" : "" },
        agentPrompt: buildChainAgentPrompt(state, chain, { redactFuture: true, markdown }),
        nextComplete: state.next ? isNodeChainComplete(markdown, state.next) : null,
        shouldStopLoop: evaluateChainLoopStop(state, chain, markdown).shouldStopLoop
      });
      return;
    }

    if (reqPath === "/api/graph-state/chain-step" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const subtree = url.searchParams.get("subtree") || "";
      const scope = await readScopeMarkdown(subtree);
      if (!scope) {
        jsonResponse(res, 404, { error: "subtree not found" });
        return;
      }
      const context = await writeChainStepContextFile(scope.markdown, {
        scope: scope.scope,
        subtreePath: scope.scope === "subtree" ? scope.rel : ""
      });
      jsonResponse(res, 200, context);
      return;
    }

    if (reqPath === "/api/graph-state/chain-advance" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const subtree = String(body.subtree || "").trim();
      const scope = await readScopeMarkdown(subtree);
      if (!scope) {
        jsonResponse(res, 404, { error: "subtree not found" });
        return;
      }
      const markdown = scope.markdown;
      const result = advanceAgentChain(markdown, { force: body.force === true });
      if (result.advanced && result.markdown && result.markdown !== markdown) {
        if (scope.scope === "subtree") {
          await backupSubtreeFile(scope.rel, body.reason || "将链式推进子树GraphState");
          await writeFile(scope.filePath, result.markdown, "utf8");
        } else {
          await backupTree(body.reason || "将链式推进GraphState");
          await writeFile(treeFile, result.markdown, "utf8");
          await writeCurrentVersion(result.markdown);
        }
        await writeChainStepContextFile(result.markdown, {
          scope: scope.scope,
          subtreePath: scope.scope === "subtree" ? scope.rel : ""
        }).catch(() => {});
      }
      jsonResponse(res, 200, {
        ...result,
        scope: scope.scope,
        subtreePath: scope.scope === "subtree" ? scope.rel : "",
        shouldStopLoop: Boolean(result.done),
        loopStopCommand: buildLoopStopCommand(result.done ? "链已走完" : "", { soft: true })
      });
      return;
    }

    if (reqPath === "/api/graph-state/chain-force-next" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const nextId = sanitizeGraphId(String(body.nextId || body.next || ""));
      if (!nextId) {
        jsonResponse(res, 400, { error: "nextId is required" });
        return;
      }
      const markdown = existsSync(treeFile) ? await readFile(treeFile, "utf8") : "";
      let updated = setGraphStateField(markdown, "ChainForceNext", nextId);
      await backupTree(body.reason || `将强制下一步设为${nextId}`);
      await writeFile(treeFile, updated, "utf8");
      const state = parseGraphStateFields(updated);
      jsonResponse(res, 200, {
        ok: true,
        state,
        chain: parseChainNodeIds(state.chain),
        message: `ChainForceNext 已设为 ${nextId}；下轮 Agent 必须先切换 Next`
      });
      return;
    }

    if (reqPath === '/api/remote-ssh' || reqPath.startsWith('/api/remote-ssh/')) {
      // Only the local launcher controls SSH. Remote pages reconnect through that launcher.
      const origin = req.headers.origin;
      if (executionHost.mode === 'ssh') { jsonResponse(res, 409, { error: '请从本机 IDE 的 SSH 入口管理连接' }); return; }
      if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
        jsonResponse(res, 403, { error: 'SSH 管理仅允许同源请求' }); return;
      }
      try {
        if (reqPath === '/api/remote-ssh' && req.method === 'GET') jsonResponse(res, 200, await remoteSsh.list());
        else if (reqPath.startsWith('/api/remote-ssh/jobs/') && req.method === 'GET') {
          const job = remoteSsh.job(reqPath.slice('/api/remote-ssh/jobs/'.length));
          jsonResponse(res, job ? 200 : 404, job ? { job } : { error: '连接任务不存在，请重新连接' });
        } else if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req));
          if (reqPath === '/api/remote-ssh/save') jsonResponse(res, 200, { profile: await remoteSsh.save(body) });
          else if (reqPath === '/api/remote-ssh/connect') jsonResponse(res, 202, { job: await remoteSsh.connect(body) });
          else if (reqPath === '/api/remote-ssh/disconnect') jsonResponse(res, 200, await remoteSsh.disconnect(body.id));
          else jsonResponse(res, 404, { error: '未知 SSH 操作' });
        } else jsonResponse(res, 405, { error: '不支持此请求方法' });
      } catch (error) { jsonResponse(res, 400, { error: error.message }); }
      return;
    }

    if (reqPath === "/api/project" && req.method === "GET") {
      // Probes from the supervisor and launcher must not look like user
      // activity, or an open-but-untouched project could never go idle.
      if (req.headers['x-task-tree-probe']) probeOnly = true;
      send(res, 200, JSON.stringify({
        root: projectRoot,
        // An idle-shutdown decision needs real use, not just no running task:
        // a page the user keeps open is still in use.
        lastActivityAt: lastClientActivityAt,
        kitDir,
        pid: process.pid,
        instanceId: serverInstanceId,
        startedAt: serverStartedAt,
        runtimeRevision: serverRuntimeRevision,
        runtimeState: projectShutdownPromise ? 'stopping' : runtimeReload.active ? 'reloading' : 'ready',
        runtimeCapabilities: {checkpointReload:false},
        name: path.basename(projectRoot),
        executionHost,
        treeFile: path.relative(projectRoot, treeFile),
        // The widget needs to know whether a framable https address exists before it tries one.
        httpsUrl: tlsListener ? `https://${host}:${tlsListener.address()?.port}` : null
      }), "application/json; charset=utf-8");
      return;
    }

    if (reqPath === "/api/projects" && req.method === "GET") {
      jsonResponse(res, 200, { current: projectRoot, projects: describeProjects({ currentRoot: projectRoot }) });
      return;
    }

    if (reqPath === "/api/projects/open" && req.method === "POST") {
      const body = req.headers["content-length"] ? JSON.parse(await readBody(req)) : {};
      const root = typeof body.root === "string" ? body.root.trim() : "";
      if (!root) {
        jsonResponse(res, 400, { error: "root is required" });
        return;
      }
      try {
        jsonResponse(res, 200, await ensureProjectServer(root, { fallbackKitDir: kitDir }));
      } catch (error) {
        jsonResponse(res, 502, { error: error.message });
      }
      return;
    }

    if (reqPath === "/api/codex/threads" && req.method === "GET") {
      // Threads and presets travel together because the menu shows both at once, and a second
      // round-trip would let the two halves disagree about which node is Next.
      try {
        const requestUrl = new URL(req.url, `http://${req.headers.host}`);
        const { threads, cache } = await readCodexThreadsFast({ refresh: requestUrl.searchParams.get("refresh") === "1" });
        const allSystemThreads = threads.filter(isTaskTreeSystemThread);
        const systemThreads = allSystemThreads.slice(0, 40).map((thread) => ({
          ...thread,
          kind: taskTreeSystemThreadKind(thread)
        }));
        const projectThreads = threads.filter((thread) => !isTaskTreeSystemThread(thread));
        jsonResponse(res, 200, {
          threads: projectThreads,
          systemThreads,
          systemThreadCount: allSystemThreads.length,
          cache,
          pinned: readPinnedThread(projectRoot),
          context: await mainContextLifecycle.status(),
          presets: describePresets(await readCodexPromptState())
        });
      } catch (error) {
        jsonResponse(res, 502, { error: error.message, presets: describePresets(await readCodexPromptState()) });
      }
      return;
    }

    if (reqPath === "/api/codex/pin" && req.method === "POST") {
      const body = req.headers["content-length"] ? JSON.parse(await readBody(req)) : {};
      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      writePinnedThread(projectRoot, threadId);
      if (threadId) await mainContextLifecycle.observeAccepted({ threadId });
      jsonResponse(res, 200, { pinned: readPinnedThread(projectRoot) });
      return;
    }

    if (reqPath === "/api/codex/context/status" && req.method === "GET") {
      jsonResponse(res, 200, { context: await refreshMainContextFromCodexRollout() });
      return;
    }

    if (reqPath === "/api/codex/context/rotate" && req.method === "POST") {
      const body = req.headers["content-length"] ? JSON.parse(await readBody(req)) : {};
      const sourceThreadId = (typeof body.threadId === "string" && body.threadId.trim()) || readPinnedThread(projectRoot);
      try {
        const result = await rotateMainCodexContext({
          sourceThreadId,
          dryRun: body.dryRun === true,
          openSuccessor: body.open !== false,
          archiveOld: body.archiveOld !== false,
          automatic: false,
          reason: "manual"
        });
        if (!result.dryRun) await mainContextLifecycle.recordManualRotation({ sourceThreadId, result });
        jsonResponse(res, result.dryRun ? 200 : 201, result);
      } catch (error) {
        jsonResponse(res, error.status || 502, { error: error.message, sourceThreadId, ...(error.inspection ? { inspection: error.inspection } : {}) });
      }
      return;
    }

    if (reqPath === '/api/node/materials' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
      try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const treeId = url.searchParams.get('treeId'), nodeId = url.searchParams.get('nodeId');
        const tree = await readDeepSeekTreeScope({ treeId });
        if (!treeId || !nodeId || !await findDeepSeekNode(tree, nodeId)) throw Object.assign(new Error('节点不存在。'), { status: 404 });
        const scope = { projectRoot, treeId, nodeId };
        if (req.method === 'GET') jsonResponse(res, 200, { materials: await listNodeMaterials(scope) });
        else {
          const body = JSON.parse(await readBody(req));
          const action = req.method === 'POST' ? 'add' : req.method === 'PATCH' ? 'select' : 'remove';
          jsonResponse(res, 200, { materials: await updateNodeMaterial(scope, { action, id: body.id, ...(body.enabled !== undefined ? { enabled: body.enabled } : {}) }) });
        }
      } catch (error) { jsonResponse(res, error.status || 400, { error: error.message }); }
      return;
    }
    if (reqPath === '/api/chat/attachments/import' && req.method === 'POST') {
      try {
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('本地文件导入需要 JSON 请求。'), { status: 415 });
        const url = new URL(req.url, `http://${req.headers.host}`);
        const treeId = url.searchParams.get('treeId'), nodeId = url.searchParams.get('nodeId');
        if (!treeId || !nodeId) throw Object.assign(new Error('导入需要 treeId 和 nodeId。'), { status: 400 });
        const tree = await readDeepSeekTreeScope({ treeId });
        if (!await findDeepSeekNode(tree, nodeId)) throw Object.assign(new Error('节点不存在。'), { status: 404 });
        const body = JSON.parse(await readBody(req));
        const attachment = await importLocalAttachment({ projectRoot, treeId, nodeId, path: body.path });
        jsonResponse(res, 201, { attachment });
      } catch (error) { jsonResponse(res, error.status || 400, { error: error.message }); }
      return;
    }
    if (reqPath === '/api/chat/attachments' && req.method === 'POST') {
      try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const treeId = url.searchParams.get('treeId'), nodeId = url.searchParams.get('nodeId');
        if (!treeId || !nodeId) { jsonResponse(res, 400, { error: '上传需要 treeId 和 nodeId。' }); return; }
        await readDeepSeekTreeScope({ treeId });
        let size = 0; const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error('单个附件不能超过 20 MiB；不会截断。'), { status: 413 });
          chunks.push(chunk);
        }
        const attachment = await saveAttachment({ projectRoot, treeId, nodeId, name: url.searchParams.get('name'), bytes: Buffer.concat(chunks) });
        jsonResponse(res, 201, { attachment });
      } catch (error) { jsonResponse(res, error.status || 400, { error: error.message }); }
      return;
    }
    const attachmentMatch = reqPath.match(/^\/api\/chat\/attachments\/([a-f0-9-]+)$/i);
    if (attachmentMatch && req.method === 'GET') {
      try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const { meta, file } = await loadAttachment({ projectRoot, id: attachmentMatch[1], treeId: url.searchParams.get('treeId'), nodeId: url.searchParams.get('nodeId') });
        res.writeHead(200, { 'content-type': meta.mime, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
          'content-disposition': `${meta.kind === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}` });
        res.end(await readFile(file));
      } catch (error) { jsonResponse(res, error.status || 400, { error: error.message }); }
      return;
    }

    if(reqPath==='/api/chat/queue'&&['GET','POST','PATCH','DELETE'].includes(req.method)){
      try{
        const url=new URL(req.url,'http://localhost');
        const body=req.method==='GET'?{target:JSON.parse(url.searchParams.get('target')||'null')}:JSON.parse(await readBody(req));
        const target=body.target;
        // Queue admission resolves the real destination now; it cannot silently
        // retarget to whichever tree happens to be visible when dispatched.
        if(target?.kind==='node'){
          const tree=await readDeepSeekTreeScope({treeId:target.treeId});
          if(!await findDeepSeekNode(tree,target.nodeId))throw Object.assign(new Error('节点不存在。'),{status:404});
          if(req.method==='POST'||req.method==='PATCH')for(const id of body.attachments||[])await loadAttachment({projectRoot,treeId:target.treeId,nodeId:target.nodeId,id});
        }else if(target?.kind==='agent'){
          const detail=await parallelCodex.getJob(target.runId,target.taskId);
          if(!detail)throw Object.assign(new Error('子 Agent 不存在。'),{status:404});
          const scope=detail.job.controls?.attachmentScope;
          if(req.method==='POST'||req.method==='PATCH')for(const id of body.attachments||[])
            await loadAttachment({projectRoot,...scope,id});
        }
        let queue;
        if(req.method==='GET')queue=await messageQueue.view(target);
        else if(req.method==='POST')queue=await messageQueue.enqueue(target,body);
        else if(req.method==='DELETE')queue=await messageQueue.remove(target,body.id);
        else if(body.action==='pause'||body.action==='resume')queue=await messageQueue.pause(target,body.action==='pause');
        else if(body.action==='send-now')queue=await messageQueue.sendNow(target,body.id,body.revision);
        else if(body.action==='edit')queue=await messageQueue.beginEdit(target,body.id,body.revision);
        else if(body.action==='cancel-edit')queue=await messageQueue.cancelEdit(target,body.id,body.revision);
        else queue=await messageQueue.update(target,body.id,body);
        jsonResponse(res,req.method==='POST'?202:200,{queue});
      }catch(error){jsonResponse(res,error.status||400,{error:error.message});}
      return;
    }

    if (reqPath === "/api/codex/run" && req.method === "POST") {
      const body = req.headers["content-length"] ? JSON.parse(await readBody(req)) : {};
      if(body.queueMessageId!==undefined&&(!await messageQueue.isClaimed({kind:'node',treeId:body.treeId,nodeId:body.nodeId},body.queueMessageId))){
        jsonResponse(res,409,{error:'消息未由队列领取，不能直接执行。'});return;
      }
      if (body.editMessageIndex !== undefined && (body.progress !== true || typeof body.prompt !== 'string' || !body.prompt.trim())) {
        jsonResponse(res, 400, { error: '编辑重发需要指定节点，并提供非空的新消息。' }); return;
      }
      if (body.attachments !== undefined && body.progress !== true) {
        jsonResponse(res, 400, { error: '附件只能发送到指定节点的对话，请提供 progress、treeId 和 nodeId。' }); return;
      }
      // `fresh` forces a new conversation; otherwise an explicit id wins over the pinned one, and
      // the pinned one is only a default so the usual click keeps landing where the user works.
      const wanted = body.fresh === true
        ? ""
        : (typeof body.threadId === "string" && body.threadId.trim()) || readPinnedThread(projectRoot);

      let prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt && body.attachments?.length) prompt = '请分析我上传的附件。';
      if (!prompt) {
        const { prompt: built, blocked } = buildPresetPrompt(body.preset || "open", await readCodexPromptState());
        // A preset with nothing to say must not spend a turn; the reason is more useful than a run.
        if (blocked) {
          jsonResponse(res, 409, { error: blocked });
          return;
        }
        prompt = built;
      }

      // Lets the prompt be inspected (and tested) without spending a turn on the model.
      if (body.dryRun === true) {
        jsonResponse(res, 200, { dryRun: true, preset: body.preset || "open", prompt, threadId: wanted || null });
        return;
      }

      if(body.resumeGuidance!==undefined&&(!body.resumeRunId||body.progress!==true)){
        jsonResponse(res,400,{code:'INVALID_RESUME_GUIDANCE',error:'续接指导需要明确的进度执行恢复请求'});return;
      }
      try {
        if (body.progress === true) {
          let resumeRun = body.resumeRunId ? directRuns.get(body.resumeRunId) : null;
          if(body.restartRecovery===true&&!resumeRun?.recoveryPending){
            jsonResponse(res,409,{error:'该任务已被接管或停止，不再自动续跑。'});return;
          }
          const requestedReviewScope=body.reviewScopeFiles===undefined?resumeRun?.reviewScopeFiles:body.reviewScopeFiles;
          let reviewScopeFiles;
          if(requestedReviewScope!==undefined){
            try {reviewScopeFiles=validateReviewScopeFiles(requestedReviewScope);}
            catch(error){jsonResponse(res,400,{error:error.message});return;}
          }
          const executionObjective = body.resumeRunId ? resumeRun?.prompt || prompt : prompt;
          const canResume = resumeRun?.recoveryPending || (['failed','blocked','stopped'].includes(resumeRun?.status)
            && resumeRun.checkpoint?.workerPath);
          if(body.resumeRunId && (!canResume || directRunControllers.has(body.resumeRunId))) {
            jsonResponse(res,409,{error:'该执行没有待恢复任务或已经在恢复。'});return;
          }
          let guidanceParallel;
          if(body.resumeGuidance!==undefined){
            try {
              guidanceParallel=resumeRun?.parallel?.id?await parallelCodex.snapshot(resumeRun.parallel.id):null;
              validateResumeGuidance(guidanceParallel,body.resumeGuidance);
            }catch(error){jsonResponse(res,error.statusCode||400,{code:error.code||'INVALID_RESUME_GUIDANCE',error:error.message});return;}
          }
          const nodeId = String(body.nodeId || "").trim();
          if (!nodeId) { jsonResponse(res, 400, { error: '节点对话需要 nodeId' }); return; }
          const requestedTreeId=String(body.treeId||'').trim();
          if(requestedTreeId){
            const pendingConversationId=nodeConversationId(requestedTreeId,nodeId);
            const pendingRunId=startingDirectConversations.get(pendingConversationId);
            if(pendingRunId){jsonResponse(res,409,{code:'CHAT_QUEUE_BUSY',runId:pendingRunId,error:'该节点已有请求正在准备，已保留本次输入；请稍候查看当前请求。'});return;}
          }
          const deepSeekTreeScope = await readDeepSeekTreeScope({ treeId: body.treeId || "" });
          const deepSeekSystemPrompt = buildIsolatedNodeSystemPrompt({ nodeId, treeScope: deepSeekTreeScope });
          const initialReads = [
            { name: 'task_tree_node', args: { nodeId } }
          ];
          const conversationId = nodeConversationId(deepSeekTreeScope.tree.id, nodeId);
          // A node conversation owns both its dialogue and unfinished files.
          // A typed follow-up must not silently start from the clean main tree
          // merely because the browser omitted the final-review-only resume ID.
          if (!resumeRun && body.editMessageIndex === undefined) {
            const previous = latestNodeRuns(directRuns).find(run => run.treeId === deepSeekTreeScope.tree.id && run.nodeId === nodeId);
            if ((['failed','blocked','stopped'].includes(previous?.status)||previous?.executionMode==='answer_only') && previous.checkpoint?.workerPath) resumeRun = previous;
          }
          const id = resumeRun?.id || crypto.randomUUID();
          const resumeOnlyReview = Boolean(body.resumeRunId && resumeRun?.workerCompleted);
          if(resumeRun&&directRunControllers.has(resumeRun.id)){
            jsonResponse(res,409,{error:'上一轮仍在收尾，请等待工作区释放后再继续。'});return;
          }
          if(resumeRun && (resumeRun.nodeId!==nodeId || resumeRun.treeId!==deepSeekTreeScope.tree.id)) {
            jsonResponse(res,409,{error:'恢复任务与节点或树不匹配。'});return;
          }
          if (startingDirectConversations.has(conversationId)) {
            jsonResponse(res, 409, { code:'CHAT_QUEUE_BUSY',runId:startingDirectConversations.get(conversationId),error: '这个节点已有请求正在准备，请勿重复发送。' }); return;
          }
          if (deletingDirectConversations.has(conversationId)) {
            jsonResponse(res, 409, { error: '这个节点的对话正在删除，请稍后重试。' }); return;
          }
          const conversation = directConversations.get(conversationId) || { id: conversationId, nodeId, treeId: deepSeekTreeScope.tree.id, messages: [], activeRunId: "", threadId: '' };
          if (conversation.activeRunId) {
            const active = directRuns.get(conversation.activeRunId);
            if (active && active!==resumeRun && ["starting", "running", "stopping"].includes(active.status)) {
              jsonResponse(res, 409, { code:"CHAT_QUEUE_BUSY",error: "这个节点的上一轮对话还在执行，请等它完成后再继续。", runId: active.id, conversationId });
              return;
            }
          }
          const editing = body.editMessageIndex !== undefined;
          if (editing && (!body.sourceRunId || body.sourceRunId !== [...directRuns.values()].find(r => r.conversationId === conversationId)?.id)) {
            jsonResponse(res, 409, { error: '对话已更新，请刷新后重新选择要编辑的消息。' }); return;
          }
          const revised = editing ? reviseUserMessage(conversation.messages, body.editMessageIndex, prompt) : null;
          if (body.attachments !== undefined && (!Array.isArray(body.attachments) || !body.attachments.every(id => typeof id === 'string'))) {
            jsonResponse(res, 400, { error: 'attachments 必须是附件标识数组。' }); return;
          }
          let preparationStarted=false,tracked,runController;
          const previousRuns=[...directRuns.values()].filter(run=>run.conversationId===conversationId);
          const previousConversation={...conversation};
          startingDirectConversations.set(conversationId,id);
          try {
          const scope = { projectRoot, treeId: deepSeekTreeScope.tree.id, nodeId };
          if (body.useNodeMaterials !== undefined && typeof body.useNodeMaterials !== 'boolean') throw Object.assign(new Error('useNodeMaterials 必须是布尔值。'), { status: 400 });
          const materials = await listNodeMaterials(scope);
          const attachmentIds = [...new Set([...(body.attachments || []), ...(revised?.at(-1)?.attachments || []).map(a => a.id)])];
          const attachments = await Promise.all(attachmentIds.map(async id => attachmentReference((await loadAttachment({ ...scope, id })).meta)));
          if (body.useNodeMaterials !== false) attachments.push(...materials.filter(m => m.enabled));
          attachments.push(...await attachPromptImages(prompt, scope));
          const uniqueAttachments = [...new Map(attachments.map(a => [a.id, a])).values()];
          const userMessage = { role: "user", content: prompt, ...(uniqueAttachments.length ? { attachments: uniqueAttachments } : {}) };
          const messages = body.restartRecovery===true ? dialogueMessages(conversation.messages)
            : [...(revised ? revised.slice(0, -1) : dialogueMessages(conversation.messages)), userMessage];
          if (editing) await backupDirectDialogues({ runs: [...directRuns.values()].filter(r => r.conversationId === conversationId), conversations: [conversation] }, 'edited');
          else if(body.restartRecovery!==true&&conversation.messages.length) await backupDirectDialogues({runs:[...directRuns.values()].filter(r=>r.conversationId===conversationId),conversations:[conversation]},'before-next-turn');
          if(body.resumeWorkspacePath!==undefined&&(!resumeRun||typeof body.resumeWorkspacePath!=='string'||!body.resumeWorkspacePath.trim()))
            throw Object.assign(new Error('指定续接候选需要已有停止/失败的运行及有效路径。'),{status:400});
          const retainedWorkspaces=body.resumeWorkspacePath
            ?[...(resumeRun?.retainedWorkspaces||[]),{workspacePath:body.resumeWorkspacePath,sourcePath:body.resumeWorkspacePath,role:'review-candidate'}]
            :resumeRun?.retainedWorkspaces||[];
          if(resumeRun?.checkpoint?.workerPath&&!retainedWorkspaces.some(item=>item.workspacePath===resumeRun.checkpoint.workerPath))
            retainedWorkspaces.unshift({workspacePath:resumeRun.checkpoint.workerPath,sourcePath:resumeRun.checkpoint.workerPath,role:'execution-worker'});
          // Reusing candidate files does not bind a typed follow-up to its old
          // graph. Otherwise task_tree_plan_execute silently discards new jobs.
          // Only explicit recovery injects the original delegation unchanged.
          const resumedParallel = guidanceParallel || (body.resumeRunId && resumeRun?.parallel?.id ? await parallelCodex.snapshot(resumeRun.parallel.id) : null);
          const selectedSource = await findDeepSeekNode(deepSeekTreeScope, nodeId);
          if(body.restartRecovery===true&&(!resumeRun.recoveryPending||directRunControllers.has(id)))
            throw Object.assign(new Error('该任务已被接管或停止，不再自动续跑。'),{status:409});
          tracked = {
            id,
            ...(body.queueMessageId?{queueMessageId:body.queueMessageId}:{}),
            agentTracking:true,agentLinks:[],
            nodeId,
            treeId: deepSeekTreeScope.tree.id,
            projectRoot,
            treePath: selectedSource?.path || deepSeekTreeScope.tree.path,
            conversationId,
            prompt: executionObjective,
            messages,
            status: "starting",
            phase: 'preparing',
            threadId: "",
            turnId: "",
            events: [],
            streams: {},
            output: "",
            reasoning: "",
            error: "",
            checkpoint: resumeRun?.checkpoint || null,
            workerCompleted: resumeOnlyReview,
            retainedWorkspaces,
            ...(resumedParallel ? {parallel:{...resumeRun.parallel,id:resumedParallel.id,
              status:resumedParallel.status,origin:'resumed'}} : {}),
            recoveryPending: false,
            recoveryHistory: resumeRun?.recoveryHistory || [],
            ...(reviewScopeFiles === undefined ? {} : {reviewScopeFiles}),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          for (const old of directRuns.values()) {
            if (old.treeId === tracked.treeId && old.nodeId === nodeId) directRuns.delete(old.id);
          }
          directRuns.set(id, tracked);
          const localController=new AbortController();
          runController={signal:AbortSignal.any([localController.signal,executionSignal()]),abort:reason=>localController.abort(reason)};
          directRunControllers.set(id,runController);
          conversation.activeRunId = id;
          conversation.messages = messages;
          directConversations.set(conversationId, conversation);
          directRunEvent(tracked, "queued", "已收到节点执行请求");
          await persistDirectState();
          // 202 acknowledges durable ownership, not a finished checkout/model.
          // Preparation must not keep the browser's submission open.
          jsonResponse(res,202,{...publicDirectRun(tracked),prompt,deepLink:''});
          preparationStarted=true;
          const prepareAndStart=async()=>{
          const measurePreparation=async(phase,label,operation)=>{
            runController.signal.throwIfAborted();
            tracked.phase=phase;
            directRunEvent(tracked,'execution/preparing',label);
            const startedAt=new Date().toISOString(),started=performance.now();
            try{return await operation();}
            finally{(tracked.integrationTimings||=[]).push({role:'submission',operation:phase,startedAt,durationMs:performance.now()-started});scheduleDirectStateFlush();}
          };
          const modelMessages=await measurePreparation('preparing-attachments','正在准备本轮附件',
            ()=>materializeAttachments(filterMaterialHistory(messages,materials,uniqueAttachments.map(a=>a.id)),scope));
          const continuation=resumeRun?.checkpoint?await resolveContinuationWorkspace({projectRoot,
            ...(body.resumeWorkspacePath?{workspacePath:body.resumeWorkspacePath}:{}),
            run:{...resumeRun,workspacePath:body.resumeWorkspacePath||resumeRun.workspacePath,retainedWorkspaces}}):null;
          const isolated = resumeRun?.checkpoint ? {...continuation.checkpoint,workerPath:continuation.workerPath} : await measurePreparation('preparing-workspace','正在准备隔离工作区',()=>directNodeWorkspace.prepare(id,{signal:runController.signal}));
          tracked.checkpoint=isolated;
          tracked.retainedWorkspaces=continuation?.retainedWorkspaces||retainedWorkspaces;
          runController.signal.throwIfAborted();
          if(resumeRun?.checkpoint) {
            try {
              if (!(await stat(isolated.workerPath)).isDirectory()) throw new Error('原路径不是工作目录');
            } catch(error) {
              throw Object.assign(new Error(`上一轮工作区不可用，已暂停续跑，未新建空分支或重新执行：${isolated.workerPath}（${error.code || error.message}）`),
                {status:409,code:'CONTINUATION_WORKSPACE_UNAVAILABLE',workspacePath:isolated.workerPath});
            }
            modelMessages.push({role:'system',content:[
              '【继续上一轮未合入工作区】宿主已复用原始文件检查点，当前工作目录就是上一轮候选，不是干净的主项目。',
              `来源运行：${resumeRun.id}；实际目录：${JSON.stringify(isolated.workerPath)}。`,
              '先核对已有文件及上轮未完成部分，保留并复用已有产物；当前用户新要求仍须执行，不要仅凭旧完成报告跳过，也不要重复下载、提取或重做已成功步骤。'
            ].join('\n')});
            const pending = pendingDelegationState(isolated.pendingDelegation);
            if (pending) {
              // pendingDelegationState already projects the durable job contract.
              // Re-projecting here dropped inputPaths from restart handoffs.
              const jobs = pending.jobs;
              modelMessages.push({role:'system',content:[
                '【已保存但未完成的分工计划】宿主从检查点恢复；保存不代表计划有效、子 Agent 已启动或交付完成。',
                `状态：${pending.status || 'unknown'}；阶段：${pending.stage || 'unknown'}；原运行：${pending.runId || '未启动'}。`,
                pending.reason ? `拆分原因：${pending.reason}` : '',
                pending.sharedContract ? `共享合同：${pending.sharedContract}` : '',
                pending.acceptanceCriteria.length ? `总验收条件：${pending.acceptanceCriteria.join('；')}` : '',
                `任务白名单：${JSON.stringify(jobs)}`,
                pending.error ? `上次分工错误：${JSON.stringify(pending.error)}` : '',
                pending.workspacePath ? `计划关联工作区：${JSON.stringify(pending.workspacePath)}` : '',
                pending.retainedWorkspaces?.length ? `保留候选：${JSON.stringify(pending.retainedWorkspaces)}` : '',
                '当前用户要求优先，复用原候选和已完成成果。failed/invalid 计划先按具体错误修正后重新提交 task_tree_plan_execute，不得原样重试参数错误。started 运行由宿主恢复，勿重复提交。'
              ].filter(Boolean).join('\n')});
            }
          }
          if(!editing&&previousConversation.messages.length){
            const retained=await retainedNodeWorkspaces({projectRoot,treeId:deepSeekTreeScope.tree.id,nodeId,
              currentWorkerPath:isolated.workerPath,currentRunId:id});
            if(retained.prompt)modelMessages.push({role:'system',content:retained.prompt});
          }
          await persistDirectState();
          const adaptiveExecution = createAdaptiveNodeExecution({ coordinator: parallelCodex, workspace: directNodeWorkspace,
            ...(resumedParallel?{resumeRunId:resumedParallel.id}:{}),
            ...(body.resumeGuidance===undefined?{}:{resumeGuidance:body.resumeGuidance}),
            state: isolated, nodeId, treeScope: deepSeekTreeScope, objective: executionObjective, contextMessages: modelMessages, historyMessages: messages,
            onProgress: progress => {
              if(progress.event==='delegation_timing'){
                (tracked.integrationTimings||=[]).push(progress.detail);scheduleDirectStateFlush();return;
              }
              const previousJobs = new Map((tracked.parallel?.jobs || []).map(job => [job.taskId, job]));
              tracked.parallel = { id: progress.id || tracked.parallel?.id || '', status: progress.status || tracked.parallel?.status,
                origin:resumedParallel&&progress.id===resumedParallel.id?'resumed':'created',
                ownerMessageIndex: tracked.parallel?.ownerMessageIndex ?? messages.findLastIndex(message=>message.role==='user'),
                ...(tracked.parallel?.recoveryRequestedAt?{recoveryRequestedAt:tracked.parallel.recoveryRequestedAt}:{}),
                coordination: progress.coordination || tracked.parallel?.coordination,
                supervision: parallelSupervisionProgress(progress.supervision || tracked.parallel?.supervision),
                ...(progress.error?{error:progress.error}:{}),
                reason: progress.reason || tracked.parallel?.reason || '',
                result: progress.result || tracked.parallel?.result || null,
                partialIntegration: progress.result?.partialIntegration || tracked.parallel?.partialIntegration || null,
                repairJobs:progress.repairJobs||tracked.parallel?.repairJobs||[],
                jobs: (progress.jobs || tracked.parallel?.jobs || []).map(job => ({ taskId: job.taskId, parentTaskId:job.parentTaskId || '', title: job.title, status: job.status,
                  splitChildren:job.splitChildren,executionStatus:job.executionStatus,deliveryStatus:job.deliveryStatus,modelUsage:job.modelUsage,
                  activity:job.activity,completedTools:job.completedTools,startedAt:job.startedAt,finishedAt:job.finishedAt,
                  activeModelRequests:job.activeModelRequests,activeTools:job.activeTools,requestActivity:job.requestActivity,
                  capacityActivity:job.capacityActivity,integrationPhase:job.integrationPhase,workerCompleted:job.workerCompleted,waitingForUpstream:job.waitingForUpstream,
                  communication:job.communication,executionStrategy:job.executionStrategy,contextActivity:job.contextActivity,deliveryActivity:job.deliveryActivity,
                  error: job.error || '', failure:job.failure || null, appliedFileCount:job.appliedFileCount??job.appliedFiles?.length??0,
                  output: previousJobs.get(job.taskId)?.output || job.output || '' })) };
              const phaseMessage=recordParallelExecutionPhase(tracked,progress);
              if(progress.event==='delegation_preparation_failed')directRunEvent(tracked,'execution/delegation-failed',phaseMessage);
              if(progress.event==='review_repair_started')directRunEvent(tracked,'execution/repair',phaseMessage);
              if(progress.event==='final_review_phase') {
                tracked.phase=progress.detail.phase;
                directRunEvent(tracked,'review/phase',progress.detail.message);
              }
              if(['final_review_progress','merge_conflict_progress','review_repair_progress'].includes(progress.event)) {
                tracked.phase=progress.event==='merge_conflict_progress'?'merging':progress.event==='review_repair_progress'?'repairing':'checking';
                const previousActivity=tracked.reviewActivity?.message;
                const activity=recordIntegrationProgress(tracked,progress.detail.notification);
                if(activity&&activity!==previousActivity)directRunEvent(tracked,'review/activity',activity);
                else if(activity)tracked.updatedAt=tracked.reviewActivity.at;
              }
              if (progress.notification) {
                const event = progress.notification;
                const child = tracked.parallel.jobs.find(job => job.taskId === progress.taskId);
                if (child && event.params?.item?.type === 'agentMessage') {
                  if (event.method === 'item/updated') child.output += event.params.item.delta || '';
                  if (event.method === 'item/completed') child.output = event.params.item.text || child.output;
                }
                if (event.method === 'item/completed' && event.params?.item?.type === 'agentMessage') {
                  directRunEvent(tracked, 'worker/output', `${progress.taskId}：${event.params.item.text || ''}`);
                }
              } else if (progress.event === 'coordination_recovery_scheduled') {
                directRunEvent(tracked,'worker/status',`${progress.detail.taskId}：协调器${progress.detail.message}`);
              } else if (progress.event === 'worker_subdivided') {
                directRunEvent(tracked,'worker/status',`${progress.detail.taskId}：已有成果已保存，继续拆分为 ${progress.detail.taskIds.length} 个任务；就绪分支立即并发执行`);
              } else if (progress.phase === 'checkpoint') {
                directRunEvent(tracked,'worker/phase',progress.message);
              } else if (progress.event === 'worker_stopped') {
                const child = tracked.parallel.jobs.find(job => job.taskId === progress.detail.taskId);
                if (child) { child.status = 'retrying'; child.error = '模型会话意外停止，正在自动续跑'; child.output = progress.detail.output || child.output || ''; }
                directRunEvent(tracked, 'worker/status', `${progress.detail.taskId}：模型会话意外停止，正在自动续跑`);
              } else if (progress.event === 'worker_retrying') {
                const child = tracked.parallel.jobs.find(job => job.taskId === progress.detail.taskId);
                if (child) { child.status = 'retrying'; child.error = `正在自动续跑（第 ${progress.detail.retryCount || 1} 次）`; }
                directRunEvent(tracked, 'worker/status', `${progress.detail.taskId}：${child?.error || '正在自动续跑'}`);
              } else if (progress.event === 'worker_phase') directRunEvent(tracked, 'worker/phase', `${progress.detail.taskId}：${progress.detail.message}`);
              else if (progress.event === 'completed' || progress.event === 'blocked') directRunEvent(tracked, 'worker/status', `${progress.detail.taskId}：${progress.event === 'completed' ? '已整合，待最终任务验收' : progress.detail.error}`);
              scheduleDirectStateFlush();
            } });
          const turnOptions = {
            signal: runController.signal,
            prompt, messages: modelMessages, dialogueContext: messages, cwd: isolated.workerPath, threadId: conversation.threadId || '', waitForCompletion: false,
            environment: { ...apiTreeEnvironment(projectRoot,deepSeekTreeScope.tree.id), TASK_TREE_PROJECT_ROOT: projectRoot, TASK_TREE_CONTEXT_TREE_FILE: deepSeekTreeScope.tree.path, TASK_TREE_CONTEXT_NODE_ID: nodeId, TASK_TREE_QUALITY_MODE: 'advisory' },
            systemPrompt: [deepSeekSystemPrompt,await measurePreparation('preparing-context','正在准备任务上下文',()=>directNodeWorkspace.sourceContext(isolated,{signal:runController.signal}))].filter(Boolean).join('\n\n'),
            contextMessages:await measurePreparation('preparing-context','正在准备协作上下文',()=>parallelCodex.agentContext({treeId:deepSeekTreeScope.tree.id,nodeId})),
            tools: [NODE_EXECUTION_TOOL,...AGENT_DIRECTORY_TOOLS], toolHandler: async (name,args,toolScope)=>{
              if(!AGENT_DIRECTORY_TOOLS.some(tool=>tool.function.name===name))return adaptiveExecution(name,args,{...toolScope,signal:runController.signal});
              const result=await parallelCodex.agentTool(name,args,{...toolScope,treeId:deepSeekTreeScope.tree.id,signal:runController.signal});
              if(recordAgentActivity(tracked,name,args,result)){
                tracked.updatedAt=new Date().toISOString();await persistDirectState();
              }
              return result;
            },
            initialToolCalls: initialReads.map(({name,args},index)=>({id:`host-${index}-${id}`,type:'function',function:{name,arguments:JSON.stringify(args)}})),
            ...(resumedParallel&&body.resumeRunId?{resumeDelegationCall:{id:`resume-${id}`,type:'function',function:{name:NODE_EXECUTION_TOOL.function.name,arguments:JSON.stringify({reason:'服务重启，复用原分支任务与成果继续执行',jobs:resumedParallel.jobs.map(({taskId,nodeId,title,instruction})=>({taskId,nodeId,title,instruction})),sharedContract:resumedParallel.sharedContract||''})}}}:{}),
            onAccepted: ({ threadId, turnId }) => {
              if (tracked.status !== 'stopping') tracked.status = "running";
              tracked.threadId = threadId || ""; tracked.turnId = turnId || "";
              conversation.threadId = threadId || '';
              directRunEvent(tracked, "turn/accepted", "模型已接受执行");
            },
            onNotification: (message) => directRunNotification(tracked, message),
            onCompletedError: async error => {
              tracked.status=runController.signal.aborted?'stopped':isExecutionBlocked(error)?'blocked':'failed';
              tracked.error=tracked.status==='stopped'?'':`宿主整合验收收尾异常：${error.message}；执行者成果保留，可继续验收。`;
              tracked.workspacePath ||= isolated.workerPath;
              conversation.activeRunId='';
              directRunControllers.delete(id);
              directRunEvent(tracked,tracked.status,tracked.error||'已停止');
              await persistDirectState();
            },
            onCompleted: async ({ status, error, output, presentation, reasoning, timing, executionMode, messages: completedMessages }) => {
              if(status==='completed'&&executionMode==='answer_only'){
                // A terminal answer is not an engineering delivery. Retain all
                // candidates but never checkpoint, merge, review or rewrite the
                // tree just because this conversation also owns old execution.
                tracked.executionMode='answer_only';tracked.workerCompleted=false;
                tracked.status=runController.signal.aborted?'stopped':'completed';tracked.phase=tracked.status;
                tracked.output=String(output||'');tracked.reasoning=String(reasoning||'');tracked.timing=timing;
                tracked.presentation=presentation||{process:'',answer:tracked.output};
                tracked.workspacePath=isolated.workerPath;tracked.error='';tracked.review=null;
                // Answer completion does not consume an older execution's
                // candidate or its branch identity. Keep their original owner
                // metadata so a later authorized execution can resume them.
                if(resumeRun?.parallel)tracked.parallel=resumeRun.parallel;
                tracked.changedFiles=[];tracked.appliedFiles=[];tracked.treeChanges=[];
                conversation.messages=dialogueMessages(completedMessages||[...messages,{role:'assistant',content:tracked.output,presentation:tracked.presentation}]);
                tracked.messages=conversation.messages;conversation.activeRunId='';
                directConversations.set(conversationId,conversation);
                directRunEvent(tracked,tracked.status,tracked.status==='stopped'?'已停止；原候选保留':'回答完成；本轮未执行分工或工程整合验收，原候选保留');
                try{await persistDirectState();}
                catch(error){tracked.persistenceWarning=error.message;directRunEvent(tracked,'dialogue/save-warning','回答已返回，但状态保存失败；原工作区保留，请勿关闭服务。');}
                finally{directRunControllers.delete(id);}
                return;
              }
              if(status==='completed') {
                tracked.workerCompleted=true;
                tracked.output=String(output||tracked.streams?.agentMessage?.text||'');
                if(presentation)tracked.presentation=presentation;
                tracked.messages=dialogueMessages(completedMessages||[...messages,{role:'assistant',content:tracked.output}]);
                // Persist this boundary before merge/review. Restart must not
                // execute a completed Worker merely because review was pending.
                await persistDirectState().catch(()=>persistDirectState()).catch(error=>{
                  tracked.persistenceWarning=error.message;
                  directRunEvent(tracked,'dialogue/save-warning','执行结果保存暂时失败，仍继续整合；隔离工作区保留。');
                });
              }
              let mergeError = null;
              let finishReceipt;
              try {
                const finishOptions = {
                  nodeId, treeId:deepSeekTreeScope.tree.id, objective: executionObjective, output, presentation:presentation||tracked.presentation, status, threadId: tracked.threadId, signal: runController.signal,
                  historyMessages: modelMessages, dialogueContext: messages,
                  treeFile: selectedSource?.path || deepSeekTreeScope.tree.path,
                  ...(reviewScopeFiles === undefined ? {} : {reviewScopeFiles}),
                  onRetainedWorkspace:entry=>{
                    tracked.retainedWorkspaces=[...(tracked.retainedWorkspaces||[]),entry];
                    scheduleDirectStateFlush();
                  },
                  onTiming: sample => {
                    (tracked.integrationTimings ||= []).push(sample);
                    // The apply owner declares retirement before releasing a
                    // changed-input candidate. Persist that same boundary so
                    // a stop/restart cannot advertise its cleaned path again.
                    if(sample.role==='review-invalidated')tracked.retainedWorkspaces=continuationWorkspaceReceipts(tracked);
                    scheduleDirectStateFlush();
                  },
                  onRepairProgress: progress => {
                    tracked.phase='repairing';
                    const jobs=progress.jobs||[];
                    tracked.reviewActivity={...tracked.reviewActivity,at:new Date().toISOString(),
                      message:`已退回执行阶段并发修复：${jobs.filter(job=>job.status==='completed').length}/${jobs.length} 个修复任务完成；已有成果保留。`};
                    scheduleDirectStateFlush();
                  },
                  onNotification: message => {
                    const previousActivity=tracked.reviewActivity?.message;
                    const activity=recordIntegrationProgress(tracked,message);
                    if(activity&&activity!==previousActivity)directRunEvent(tracked,'review/activity',activity);
                    else if(activity)tracked.updatedAt=tracked.reviewActivity.at;
                    if(activity)scheduleDirectStateFlush();
                  },
                  onPhase: (phase, message) => { tracked.phase = phase; tracked.reviewActivity={...tracked.reviewActivity,message,at:new Date().toISOString()}; directRunEvent(tracked, phase, message); scheduleDirectStateFlush(); }
                };
                // A retained checker candidate already contains the worker's
                // complete delivery. Rebuild against live state, not the old
                // integration branch (which may already contain that delta or
                // be paused in a conflict). Never replay completed execution.
                const receipt = resumeOnlyReview && !resumedParallel
                  ? await directNodeWorkspace.reviewIntegrated(isolated,{...finishOptions,
                    // Re-accepting finished work must never reopen execution.
                    noExecutionRepair:true,
                    resumeCandidate:{workspacePath:isolated.workerPath,snapshotCommit:isolated.snapshotCommit}})
                  : await directNodeWorkspace.finish(isolated,finishOptions);
                finishReceipt = receipt;
                tracked.changedFiles = receipt.changedFiles;
                tracked.appliedFiles = receipt.appliedFiles;
                tracked.treeChanges = receipt.treeChanges || [];
                if(receipt.cleanupWarnings?.length){
                  tracked.cleanupWarnings=receipt.cleanupWarnings;
                  directRunEvent(tracked,'cleanup/warning','成果已验收并合入；部分临时工作区清理失败，原目录已保留。',{cleanupWarnings:receipt.cleanupWarnings});
                }
                tracked.workspacePath = receipt.workspacePath || '';
                tracked.retainedWorkspaces=[...(tracked.retainedWorkspaces||[]),...(receipt.retainedWorkspaces||[])];
                tracked.review = receipt.review || null;
                if(receipt.delivery){
                  output=receipt.delivery.output;
                  tracked.presentation=receipt.delivery.presentation||{process:'',answer:output};
                  completedMessages=dialogueMessages(completedMessages||messages);
                  if(completedMessages.at(-1)?.role==='assistant')completedMessages.pop();
                  completedMessages.push({role:'assistant',content:output,presentation:tracked.presentation});
                }
                if (receipt.review) directRunEvent(tracked, 'review/completed', `最后检查${receipt.review.verdict === 'pass' ? '通过' : '失败'}：${receipt.review.reason}`, { review: receipt.review });
              } catch (integrationError) {
                mergeError = integrationError;
                tracked.workspacePath = integrationError.workspacePath || isolated.workerPath;
                tracked.retainedWorkspaces = [...(tracked.retainedWorkspaces||[]),...(integrationError.retainedWorkspaces||[])];
                tracked.review = integrationError.review || null;
              }
              if (error?.review && !mergeError) {
                tracked.review = error.review;
                tracked.workspacePath = error.workspacePath || tracked.workspacePath;
              }
              if(error?.retainedWorkspaces)tracked.retainedWorkspaces=[...(tracked.retainedWorkspaces||[]),...error.retainedWorkspaces];
              try { if (status !== 'stopped') {
                const scope = await readDeepSeekTreeScope({ treeId: deepSeekTreeScope.tree.id });
                const fresh = await readTreeSummary({ projectRoot, tree: scope.tree, markdown: scope.markdown, persist: true });
                tracked.treeSummary = { snapshotPath: fresh.snapshotPath, fingerprint: fresh.fingerprint, generatedAt: fresh.generatedAt };
              }
              } catch (summaryError) { tracked.summaryWarning = summaryError.message; }
              tracked.timing = timing;
              tracked.status = status === 'stopped' || runController.signal.aborted ? 'stopped' : status==='blocked'||isExecutionBlocked(mergeError||error) ? 'blocked' : status === "failed" || error || mergeError ? "failed" : finishReceipt?.status || "completed";
              tracked.phase = tracked.status;
              tracked.error = tracked.status === 'stopped' ? '' : mergeError?.message || error?.message || finishReceipt?.error || "";
              tracked.output = String(output || tracked.streams?.agentMessage?.text || "");
              tracked.reasoning = String(reasoning || tracked.streams?.reasoning?.text || "");
              const delivery=integratedDeliveryView({...tracked,messages:completedMessages || [...messages,{role:'assistant',content:tracked.output}]});
              tracked.output=delivery.output;
              if(delivery.presentation)tracked.presentation=delivery.presentation;
              conversation.messages = dialogueWithCompletionReceipt(delivery.messages, tracked);
              tracked.messages = conversation.messages;
              conversation.activeRunId = "";
              directConversations.set(conversationId, conversation);
              directRunEvent(tracked, tracked.status, tracked.status === 'stopped' ? '已停止；未合入的隔离修改已保留' : tracked.status === "completed" ? "已整合到项目，执行完成" : (tracked.error || "执行失败"));
              recordRunDuration(directTimingSamples,tracked);
              try {await persistDirectState();}
              catch(error) {tracked.persistenceWarning=error.message;directRunEvent(tracked,'dialogue/save-warning','状态保存失败；结果已返回，工作区保留，请勿关闭服务。');}
              finally {directRunControllers.delete(id);}
            }
          };
          const resumeCompletedWorker = async()=>{
            tracked.threadId=resumeRun.threadId||'';tracked.turnId=resumeRun.turnId||'';
            if(resumedParallel)await adaptiveExecution(NODE_EXECUTION_TOOL.function.name,{
              reason:'复用已完成并行成果',jobs:resumedParallel.jobs.map(({taskId,nodeId,title,instruction})=>({taskId,nodeId,title,instruction})),
              sharedContract:resumedParallel.sharedContract||''
            },{signal:runController.signal});
            await turnOptions.onCompleted({status:'completed',output:resumeRun.output,presentation:resumeRun.presentation,messages:conversation.messages});
          };
          runController.signal.throwIfAborted();
          const result = await (resumeOnlyReview ? Promise.resolve().then(()=>{
            tracked.status='running';tracked.phase='checking';
            void resumeCompletedWorker().catch(error=>{
              directRunControllers.delete(id);tracked.status=runController.signal.aborted?'stopped':isExecutionBlocked(error)?'blocked':'failed';tracked.error=error.message;
              tracked.workspacePath=isolated.workerPath;conversation.activeRunId='';
              directRunEvent(tracked,tracked.status,error.message);void persistDirectState().catch(()=>{});
            });
            return {threadId:resumeRun.threadId||'',turnId:resumeRun.turnId||''};
          }) : startCoordinatedNodeTurn(startCodexTurn,turnOptions,{state:tracked,runId:id,
            resumeFromCheckpoint:!!resumeRun&&body.fresh===true,
            resumeState:resumeRun||tracked,
            onRecovery:async recovery=>{
              tracked.phase='coordinating';tracked.workerCompleted=false;
              directRunEvent(tracked,'worker/status','协调器保留工作区和旧对话，从任务树与检查点换新上下文继续');
              await persistDirectState();
            }})).catch(error => {
            directRunControllers.delete(id);
            tracked.status = runController.signal.aborted ? 'stopped' : 'failed'; tracked.error = error.message;
            if (!tracked.workspacePath) {
              tracked.workspacePath = isolated.workerPath;
            }
            conversation.activeRunId = '';
            directRunEvent(tracked, 'failed', error.message);
            void persistDirectState().catch(e => console.warn(e.message));
            throw error;
          });
          tracked.threadId ||= result.threadId || "";
          tracked.turnId ||= result.turnId || "";
          if (tracked.status === 'starting') tracked.status = "running";
          };
          void prepareAndStart().catch(async error=>{
            tracked.status=runController.signal.aborted?'stopped':isExecutionBlocked(error)?'blocked':'failed';
            tracked.phase=tracked.status;
            tracked.error=tracked.status==='stopped'?'':error.message;
            if(tracked.checkpoint?.workerPath)tracked.workspacePath ||= tracked.checkpoint.workerPath;
            if(conversation.activeRunId===id)conversation.activeRunId='';
            directRunEvent(tracked,tracked.status,tracked.error||'准备阶段已停止');
            // Publish the terminal state only after the durable write settles.
            try{await persistDirectState();}
            catch(saveError){tracked.persistenceWarning=saveError.message;}
            finally{directRunControllers.delete(id);}
          }).finally(()=>{
            if(startingDirectConversations.get(conversationId)===id)startingDirectConversations.delete(conversationId);
          });
          return;
          } catch(error) {
            if(tracked&&!preparationStarted){
              directRuns.delete(id);
              for(const old of previousRuns)directRuns.set(old.id,old);
              Object.assign(conversation,previousConversation);
              if(previousRuns.length||previousConversation.messages.length)directConversations.set(conversationId,conversation);
              else directConversations.delete(conversationId);
              directRunControllers.delete(id);
            }
            throw error;
          } finally {
            if(!preparationStarted&&startingDirectConversations.get(conversationId)===id)startingDirectConversations.delete(conversationId);
          }
        }
        const { threadId, turnId, resumed } = await startCodexTurn({
          prompt,
          cwd: projectRoot, signal:executionSignal(),
          threadId: wanted,
          onAccepted: (accepted) => mainContextLifecycle.observeAccepted(accepted),
          onUsage: (tokenUsage, meta) => mainContextLifecycle.observeUsage({ ...meta, tokenUsage }),
          onContextCompaction: (event) => mainContextLifecycle.observeCompaction(event),
          onCompleted: (completed) => mainContextLifecycle.completeTurn(completed)
        });
        writePinnedThread(projectRoot, threadId);
        if (body.open !== false) openInCodex(threadId);
        jsonResponse(res, 200, {
          threadId,
          turnId,
          resumed,
          prompt,
          deepLink: threadDeepLink(threadId),
          context: await mainContextLifecycle.status()
        });
      } catch (error) {
        jsonResponse(res, error.status || 502, { error: error.message, threadId: error.threadId || null,
          ...(['CONTINUATION_WORKSPACE_UNAVAILABLE','CONTINUATION_CANDIDATE_UNAVAILABLE'].includes(error.code) ? {code:error.code,workspacePath:error.workspacePath} : {}) });
      }
      return;
    }

    const directRunMatch = reqPath.match(/^\/api\/codex\/run\/([A-Za-z0-9-]+)$/);
    const stopRunMatch = reqPath.match(/^\/api\/codex\/run\/([A-Za-z0-9-]+)\/stop$/);
    if (stopRunMatch && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const run = directRuns.get(stopRunMatch[1]);
      if (!run || run.treeId !== body.treeId || run.nodeId !== body.nodeId) { jsonResponse(res, 404, { error: '找不到该节点的执行记录' }); return; }
      // Stop wins even while startup recovery is still acquiring its owner.
      run.recoveryPending=false;
      await messageQueue.pause({kind:'node',treeId:run.treeId,nodeId:run.nodeId});
      const controller = directRunControllers.get(run.id);
      // A recovered coordinator can still be executing after the direct turn
      // lost its controller (or was recorded as failed). Never let that stale
      // outer status turn Stop into a no-op.
      const linked = run.parallel?.id ? await parallelCodex.snapshot(run.parallel.id) : null;
      const linkedActive = linked && !['accepted','completed','failed','blocked','stopped','paused'].includes(linked.status);
      if (!['starting', 'running', 'stopping'].includes(run.status) && !linkedActive) { jsonResponse(res, 200, { run: publicDirectRun(run) }); return; }
      if (!controller && !linked) {
        run.status='stopped';run.finishedAt=new Date().toISOString();
        const conversation=directConversations.get(run.conversationId);
        if(conversation?.activeRunId===run.id)conversation.activeRunId='';
        await persistDirectState();
        jsonResponse(res,202,{run:publicDirectRun(run)});return;
      }
      run.status = 'stopping';
      directRunEvent(run, 'stopping', '正在停止模型和工具；已保存的文件不会回滚');
      controller?.abort(new DOMException('用户停止执行', 'AbortError'));
      // The parallel run can outlive/recover without this direct turn. Stop
      // its own cancellation owner too; parent abort alone is not sufficient.
      if(linked){
        await messageQueue.pauseAgentRun(linked.id);
        const stopped=await parallelCodex.stop(linked.id);
        if(!controller){
          run.parallel.recoveryRequestedAt ||= new Date().toISOString();
          syncParallelRecoveryOwner(run,stopped);
        }
      }
      await persistDirectState();
      jsonResponse(res, 202, { run: publicDirectRun(run) }); return;
    }
    if (reqPath === '/api/codex/conversation/export' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      if (!body.treeId || !body.nodeId) { jsonResponse(res, 400, { error: '导出需要 treeId 和 nodeId' }); return; }
      const id = nodeConversationId(body.treeId, body.nodeId);
      const conversation = directConversations.get(id);
      const run = [...directRuns.values()].find(r => r.conversationId === id);
      if (!conversation && !run) { jsonResponse(res, 404, { error: '找不到节点对话' }); return; }
      const file = await exportDialogueToDesktop({ treeId: body.treeId, nodeId: body.nodeId,
        projectRoot, treePath: run?.treePath || '', workspacePath: run?.workspacePath || '',
        status: run?.status, messages: dialogueSnapshot(conversation, run), baseUrl: `http://${req.headers.host}` });
      jsonResponse(res, 200, { ok: true, path: file }); return;
    }
    const deliveryMatch=reqPath.match(/^\/api\/codex\/(run|parallel)\/([A-Za-z0-9-]+)\/deliveries(\/preview)?$/);
    if(deliveryMatch&&['GET','POST'].includes(req.method)){
      try{
        const [,kind,id,preview]=deliveryMatch;
        let result;
        if(req.method==='GET'&&preview){
          const query=new URL(req.url,'http://localhost').searchParams;
          result=await candidateDelivery.preview(kind,id,{previewToken:query.get('previewToken'),file:query.get('file')});
        }else if(req.method==='GET')result=await candidateDelivery.list(kind,id);
        else if(!preview)result=await candidateDelivery.apply(kind,id,JSON.parse(await readBody(req)));
        else throw Object.assign(new Error('预览只支持读取'),{status:405});
        jsonResponse(res,200,result);
      }catch(error){jsonResponse(res,error.status||500,{error:error.message,code:error.code||'DELIVERY_FAILED',files:error.files||[]});}
      return;
    }
    if (reqPath === '/api/codex/runs' && req.method === 'GET') {
      const runs=latestNodeRuns(directRuns);
      await Promise.all(runs.map(async run=>{
        await refreshAgentActivity(run,parallelCodex);
        if(run.parallel?.recoveryRequestedAt&&!directRunControllers.has(run.id)){
          const parallel=await parallelCodex.snapshot(run.parallel.id);
          if(parallel)syncParallelRecoveryOwner(run,parallel);
        }
      }));
      const statusOnly=new URL(req.url,`http://${req.headers.host}`).searchParams.get('view')==='status';
      jsonResponse(res, 200, {runs:statusOnly?runs.map(({id,status})=>({id,status})):runs.map(publicDirectRun)});
      return;
    }
    if (reqPath === '/api/codex/drafts' && ['GET','PUT'].includes(req.method)) {
      try {
        if(req.method==='GET')jsonResponse(res,200,{drafts:await dialogueDrafts.list()});
        else jsonResponse(res,200,{draft:await dialogueDrafts.save(JSON.parse(await readBody(req)))});
      } catch(error){jsonResponse(res,error.status||500,{error:error.message});}
      return;
    }
    if (reqPath === '/api/codex/conversation' && req.method === 'DELETE') {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const treeId = url.searchParams.get('treeId') || '';
      const nodeId = url.searchParams.get('nodeId') || '';
      if (!treeId || !nodeId) { jsonResponse(res, 400, { error: '删除需要 treeId 和 nodeId' }); return; }
      const conversationId = nodeConversationId(treeId, nodeId);
      const runs = [...directRuns.values()].filter(run => run.treeId === treeId && run.nodeId === nodeId);
      const conversation = directConversations.get(conversationId);
      if (runs.some(run => ['starting', 'running', 'stopping'].includes(run.status)) || deletingDirectConversations.has(conversationId) || startingDirectConversations.has(conversationId)) {
        jsonResponse(res, 409, { error: '节点还在执行，请等本轮完成后再删除对话。' }); return;
      }
      if (!runs.length && !conversation) { jsonResponse(res, 404, { error: '找不到节点对话' }); return; }
      deletingDirectConversations.add(conversationId);
      try {
        await backupDirectDialogues({ runs, conversations: conversation ? [conversation] : [] }, 'deleted');
        const threads = new Set([...runs.map(run => run.threadId), conversation?.threadId].filter(id => /^deepseek-[0-9a-f-]{36}$/i.test(id || '')));
        for (const other of directConversations.values()) if (other.id !== conversationId) threads.delete(other.threadId);
        for (const other of directRuns.values()) if (other.treeId !== treeId || other.nodeId !== nodeId) threads.delete(other.threadId);
        for (const threadId of threads) await archiveThreadDialogue({ threadId });
        const draft=await dialogueDrafts.clear(treeId,nodeId);
        for (const run of runs) directRuns.delete(run.id);
        directConversations.delete(conversationId);
        await persistDirectState();
        jsonResponse(res, 200, { ok: true, deletedRunIds: runs.map(run => run.id), draft });
      } finally { deletingDirectConversations.delete(conversationId); }
      return;
    }
    if (directRunMatch && req.method === "GET") {
      const tracked = directRuns.get(directRunMatch[1]);
      if (!tracked) { jsonResponse(res, 404, { error: "找不到节点执行记录" }); return; }
      await refreshAgentActivity(tracked,parallelCodex);
      if(tracked.parallel?.recoveryRequestedAt&&!directRunControllers.has(tracked.id)){
        const parallel=await parallelCodex.get(tracked.parallel.id);
        if(parallel&&syncParallelRecoveryOwner(tracked,parallel))await persistDirectState();
      }
      const progressOnly=new URL(req.url,`http://${req.headers.host}`).searchParams.get('view')==='progress';
      const payload = { run: publicDirectRun(tracked,{progressOnly}) };
      const etag = directRunEtag(payload.run);
      const validators = String(req.headers['if-none-match'] || '').split(',').map(value=>value.trim().replace(/^W\//,''));
      if (validators.includes('*') || validators.includes(etag.replace(/^W\//,''))) {
        res.writeHead(304, { etag, 'cache-control': 'no-cache' });
        res.end();
        return;
      }
      jsonResponse(res, 200, payload, { etag, 'cache-control': 'no-cache' });
      return;
    }

    if (reqPath === "/api/codex/parallel" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const run = await parallelCodex.start(body.jobs,{
          objective:body.objective,sharedContract:body.sharedContract,
          acceptanceCriteria:body.acceptanceCriteria,coverage:body.coverage,
          treeId:body.treeId,subtree:body.subtree,nodeId:body.nodeId,
          ensureSourceTreeDelivery:body.ensureSourceTreeDelivery===true
        });
        jsonResponse(res, 202, { run });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message });
      }
      return;
    }

    const evidenceRecheck = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/evidence-recheck$/);
    if(evidenceRecheck && req.method==='POST'){
      try {
        let manifest;
        try{manifest=JSON.parse(await readBody(req));}
        catch{throw Object.assign(new Error('复验清单必须是 JSON'),{statusCode:400,code:'INVALID_REVIEW_EVIDENCE'});}
        const receipt=await parallelCodex.recheckEvidence(evidenceRecheck[1],manifest);
        jsonResponse(res,200,{receipt});
      }catch(error){
        jsonResponse(res,error.statusCode||500,{error:error.statusCode?error.message:'无法保存独立复验回执，请稍后再试',code:error.statusCode?error.code:'EVIDENCE_RECHECK_ERROR'});
      }
      return;
    }

    const parallelResume = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/resume$/);
    if (parallelResume && req.method === "POST") {
      try {
        const body = await readBody(req);
        const payload = body ? JSON.parse(body) : {};
        if (typeof payload !== 'object' || Array.isArray(payload) || payload === null) {
          throw new Error('续跑请求必须是 JSON 对象');
        }
        const {reviewScopeFiles,taskIds,resumeGuidance}=payload;
        jsonResponse(res, 202, { run: await parallelCodex.resume(parallelResume[1],{
          ...(reviewScopeFiles===undefined?{}:{reviewScopeFiles}),
          ...(taskIds===undefined?{}:{taskIds}),
          ...(resumeGuidance===undefined?{}:{resumeGuidance})
        }) });
      } catch (error) {
        jsonResponse(res,error.statusCode||(error.message.includes('不支持续跑')?409:400),{
          error:error.message,...(error.code?{code:error.code}:{})
        });
      }
      return;
    }

    if (reqPath === "/api/codex/parallel/plan" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const run = await parallelCodex.plan({
          objective: typeof body.objective === "string" ? body.objective.trim() : "",
          treeId: typeof body.treeId === 'string' ? body.treeId : undefined,
          nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
          subtree: typeof body.subtree === 'string' ? body.subtree : undefined,
          ensureSourceTreeDelivery:body.ensureSourceTreeDelivery===true
        });
        jsonResponse(res, 201, { run });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message });
      }
      return;
    }

    if(reqPath==='/api/agents'&&req.method==='GET') {
      try {
        const query=new URL(req.url,'http://localhost').searchParams;
        const scope=Object.fromEntries(['treeId','nodeId'].filter(key=>query.has(key)).map(key=>[key,query.get(key)]));
        jsonResponse(res,200,{agents:await parallelCodex.listAgents(scope)});
      }catch(error){jsonResponse(res,error.statusCode||400,{error:error.message,code:error.code||'AGENT_DIRECTORY_FAILED'});}
      return;
    }
    const retainedAgent=reqPath.match(/^\/api\/agents\/(agent-[a-f0-9]{64})(\/messages)?$/);
    if(retainedAgent&&(req.method==='GET'&&!retainedAgent[2]||req.method==='POST'&&retainedAgent[2])) {
      try {
        if(req.method==='GET')jsonResponse(res,200,{agent:await parallelCodex.readAgent(retainedAgent[1])});
        else {
          const body=JSON.parse(await readBody(req));
          const result=await parallelCodex.messageAgent({...body,agentId:retainedAgent[1]});
          const resumed=await parallelCodex.snapshot(result.runId);
          if(resumed)await markParallelRecovery(resumed);
          jsonResponse(res,202,result);
        }
      }catch(error){jsonResponse(res,error.statusCode||400,{error:error.message,code:error.code||'AGENT_DIRECTORY_FAILED'});}
      return;
    }
    const parallelAgentMessages = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/messages$/);
    const parallelAgentControl = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/jobs\/([A-Za-z0-9._-]+)\/control$/);
    if(parallelAgentControl&&req.method==='POST') {
      try {
        const body=JSON.parse(await readBody(req));
        if(body.action==='pause')await messageQueue.pause({kind:'agent',runId:parallelAgentControl[1],taskId:parallelAgentControl[2]});
        const result=await parallelCodex.controlAgent(parallelAgentControl[1],parallelAgentControl[2],body);
        if(body.action==='resume')await markParallelRecovery(result.run);
        jsonResponse(res,202,result);
      } catch(error) {
        jsonResponse(res,error.statusCode||error.status||400,{error:error.message,code:error.code||'INVALID_AGENT_CONTROL'});
      }
      return;
    }
    if(parallelAgentMessages&&req.method==='POST') {
      try {
        const body=JSON.parse(await readBody(req));
        const result=await parallelCodex.sendAgentMessage(parallelAgentMessages[1],body);
        if(body.mode==='resume')await markParallelRecovery(result.run);
        jsonResponse(res,202,result);
      } catch(error) {
        jsonResponse(res,error.statusCode||error.status||400,{error:error.message,code:error.code||'INVALID_AGENT_MESSAGE'});
      }
      return;
    }

    const parallelBranchPlan = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/branch$/);
    if (parallelBranchPlan && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const run = await parallelCodex.addBranch(parallelBranchPlan[1], {
          nodeId: typeof body.nodeId === "string" ? body.nodeId.trim() : "",
          objective: typeof body.objective === "string" ? body.objective.trim() : ""
        });
        jsonResponse(res, 202, { run });
      } catch (error) {
        jsonResponse(res, 400, { error: error.message });
      }
      return;
    }

    const parallelAppend = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/append$/);
    if (parallelAppend && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const run = await parallelCodex.append(parallelAppend[1], body);
        jsonResponse(res, 202, { run });
      } catch (error) {
        jsonResponse(res, error.code === "CONTEXT_BUSY" ? 409 : 400, { error: error.message });
      }
      return;
    }

    const parallelThreadOpen = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/thread\/([A-Za-z0-9._-]+)\/open$/);
    if (parallelThreadOpen && req.method === "POST") {
      try {
        const opened = await parallelCodex.openThread(parallelThreadOpen[1], parallelThreadOpen[2]);
        openInCodex(opened.threadId);
        jsonResponse(res, 200, opened);
      } catch (error) {
        jsonResponse(res, error.code === "THREAD_NOT_READY" ? 409 : 400, { error: error.message });
      }
      return;
    }

    const parallelBriefMatch=reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/jobs\/([^/]+)\/summary$/);
    if(parallelBriefMatch&&req.method==='GET') {
      const detail=await parallelCodex.getJob(parallelBriefMatch[1],decodeURIComponent(parallelBriefMatch[2]));
      if(!detail){jsonResponse(res,404,{error:'找不到这个并行分支'});return;}
      if(detail.job.role==='repair'){jsonResponse(res,200,{status:'ready',summary:detail.job.error||detail.job.activity?.label||detail.job.summary||'',version:detail.job.finishedAt||detail.job.activity?.at||detail.job.startedAt||''});return;}
      const brief=progressSummaries.read(parallelBriefMatch[1],{...detail.job,treeId:detail.treeId},{retry:new URL(req.url,'http://localhost').searchParams.get('retry')==='1'});
      jsonResponse(res,['pending','updating'].includes(brief.status)?202:200,brief);
      return;
    }
    const parallelJobMatch = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)\/jobs\/([^/]+)$/);
    if (parallelJobMatch && req.method === 'GET') {
      const detail = await parallelCodex.getJob(parallelJobMatch[1], decodeURIComponent(parallelJobMatch[2]));
      jsonResponse(res, detail ? 200 : 404, detail || {error:'找不到这个并行分支'});
      return;
    }
    const parallelMatch = reqPath.match(/^\/api\/codex\/parallel\/([A-Za-z0-9-]+)$/);
    if (parallelMatch && req.method === "GET") {
      const view = new URL(req.url, `http://${req.headers.host}`).searchParams.get('view');
      if(view && view !== 'progress') {
        jsonResponse(res, 400, {error:'不支持的并行运行视图'});
        return;
      }
      const run = await parallelCodex.get(parallelMatch[1], {view});
      if (!run) {
        jsonResponse(res, 404, { error: "找不到这次并行运行" });
        return;
      }
      jsonResponse(res, 200, { run });
      return;
    }

    if (reqPath === '/api/runtime/reload' && req.method === 'POST') {
      const body=req.headers['content-length']?JSON.parse((await readBody(req))||'{}'):{};
      if(body.checkpoint!==undefined&&typeof body.checkpoint!=='boolean'){
        jsonResponse(res,400,{error:'checkpoint must be boolean'});return;
      }
      const result=await runtimeReload.request({checkpoint:body.checkpoint===true});
      jsonResponse(res,result.status,result.body);
      // The signal path cannot see “this SIGTERM came from an admitted reload”
      // once the request returns, so record the decision here. Without it the
      // shutdown treats a code replacement as an explicit stop and revokes
      // queue authorization the user had just granted.
      if(result.status===202){runtimeReload.replacing=true;setImmediate(()=>process.kill(process.pid,'SIGTERM'));}
      return;
    }

    if (reqPath === "/api/shutdown" && req.method === "POST") {
      jsonResponse(res, 200, { ok: true, message: "shutting down task tree server and local background services" });
      setImmediate(() => { void shutdownProject({background:true}); });
      return;
    }

    if (reqPath === "/api/tree" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      if (typeof body.markdown !== "string") {
        send(res, 400, JSON.stringify({ error: "markdown must be a string" }), "application/json; charset=utf-8");
        return;
      }
      const scope = await resolveRequestedTree(req.url, body);
      if (!scope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      if (scope.tree.editable === false) {
        jsonResponse(res, 403, { error: "tree is read-only" });
        return;
      }
      if (body.scopeId) {
        jsonResponse(res, 403, { error: "带执行范围的 Agent 禁止整棵树覆盖；请使用 /api/tree/node-patch" });
        return;
      }
      const saved = await queueTreeWrite(scope.filePath, async () => {
        if(body.source !== 'ui') assertMainTreeWrite(existsSync(scope.filePath)?await readFile(scope.filePath,'utf8'):'',body.markdown,body);
        return persistTreeMarkdown(scope, body.markdown, body);
      });
      jsonResponse(res, 200, {
        ok: true,
        tree: { ...scope.tree, active: scope.active },
        changes: saved.changes,
        changedNodeIds: changedNodeIds(saved.changes),
        receiptVerification:saved.receiptVerification
      });
      return;
    }

    if (reqPath === "/api/current-version" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      if (typeof body.markdown !== "string") {
        send(res, 400, JSON.stringify({ error: "markdown must be a string" }), "application/json; charset=utf-8");
        return;
      }
      const scope = await resolveRequestedTree(req.url, body);
      if (!scope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      await queueTreeWrite(scope.filePath, async () => {
        if (existsSync(scope.filePath)) await writeCurrentVersion(await readFile(scope.filePath, 'utf8'), scope.tree);
      });
      jsonResponse(res, 200, { ok: true, versions: await listVersions(scope.tree) });
      return;
    }

    if (reqPath === "/api/subtree-file/agent-context" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const rel = url.searchParams.get("path") || url.searchParams.get("subtree");
      const filePath = resolveSubtreeFilePath(rel);
      if (!filePath || !existsSync(filePath)) {
        jsonResponse(res, 404, { error: "subtree file not found" });
        return;
      }
      const mainMarkdown = existsSync(treeFile) ? await readFile(treeFile, "utf8") : "";
      const subtreeMarkdown = await readFile(filePath, "utf8");
      const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");
      const context = buildSubtreeAgentContext(mainMarkdown, subtreeMarkdown, relPath);
      const outDir = path.resolve(projectRoot, ".subtree-run");
      await mkdir(outDir, { recursive: true });
      const safeName = relPath.replace(/[^a-zA-Z0-9_-]+/g, "-");
      await writeFile(path.join(outDir, `${safeName}-context.md`), `${context.mapMarkdown}\n\n---\n\n${context.workMarkdown}\n`, "utf8");
      jsonResponse(res, 200, context);
      return;
    }

    if (reqPath === "/api/subtree-file/versions" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const rel = url.searchParams.get("path") || url.searchParams.get("subtree");
      if (!resolveSubtreeFilePath(rel)) {
        jsonResponse(res, 404, { error: "subtree file not found" });
        return;
      }
      jsonResponse(res, 200, { path: rel, versions: await listSubtreeVersions(rel) });
      return;
    }

    if (reqPath === "/api/subtree-file/restore" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const rel = body.path || body.subtree;
      const filePath = resolveSubtreeFilePath(rel);
      if (!filePath) {
        jsonResponse(res, 400, { error: "invalid subtree path" });
        return;
      }
      const markdown = await readTreeHistory(subtreeVersionsDir(rel), body.name);
      if (markdown === null) { jsonResponse(res, 404, {error:'version not found'}); return; }
      const current = await queueTreeWrite(filePath, async () => {
        const previous = existsSync(filePath) ? await readFile(filePath, 'utf8') : '';
        await recordTreeHistory(subtreeVersionsDir(rel), previous, '回退前版本');
        if (typeof body.currentMarkdown === 'string' && body.currentMarkdown !== previous)
          await recordTreeHistory(subtreeVersionsDir(rel), body.currentMarkdown, '回退前未保存内容');
        await writeFile(filePath, markdown, 'utf8');
        await observeTreeHistory(subtreeVersionsDir(rel), markdown);
        return previous;
      });
      const changes = diffTreeMarkdown(current, markdown);
      jsonResponse(res, 200, { ok: true, markdown, changes, changedNodeIds: changedNodeIds(changes), versions: await listSubtreeVersions(rel) });
      return;
    }

    if (reqPath === "/api/subtree-file" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.searchParams.get("agentContext") === "1") {
        const rel = url.searchParams.get("path") || url.searchParams.get("subtree");
        const filePath = resolveSubtreeFilePath(rel);
        if (!filePath || !existsSync(filePath)) {
          jsonResponse(res, 404, { error: "subtree file not found" });
          return;
        }
        const mainMarkdown = existsSync(treeFile) ? await readFile(treeFile, "utf8") : "";
        const subtreeMarkdown = await readFile(filePath, "utf8");
        const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");
        const context = buildSubtreeAgentContext(mainMarkdown, subtreeMarkdown, relPath);
        jsonResponse(res, 200, context);
        return;
      }
      const filePath = resolveSubtreeFilePath(url.searchParams.get("path"));
      if (!filePath || !existsSync(filePath)) {
        jsonResponse(res, 404, { error: "subtree file not found" });
        return;
      }
      jsonResponse(res, 200, { path: path.relative(projectRoot, filePath).replace(/\\/g, "/"), markdown: await readFile(filePath, "utf8") });
      return;
    }

    if (reqPath === "/api/subtree-file/sync-stub" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const filePath = resolveSubtreeFilePath(body.path);
      if (!filePath || !existsSync(filePath)) {jsonResponse(res, 404, {error: 'subtree file not found'}); return;}
      const scope = await resolveRequestedTree(req.url, body);
      const changes = await syncSubtreeParents(scope, filePath, body);
      jsonResponse(res, 200, {ok: true, changes, changedNodeIds: changedNodeIds(changes)});
      return;
    }

    if (reqPath === '/api/subtree-file/membership' && req.method === 'POST') {
      try {
        const body=JSON.parse(await readBody(req));
        if(body.scopeId || process.env.TASK_TREE_EXECUTION_SCOPE) throw Object.assign(new Error('范围调整由用户操作，不能以 Agent 执行范围覆盖归属'),{statusCode:403});
        if(!['read','preview','apply'].includes(body.action)) throw new Error('action 必须为 read、preview 或 apply');
        const scope=await resolveRequestedTree(req.url,body);
        if(!scope || scope.tree.editable===false) throw new Error('任务树不存在或只读');
        const parentFile=body.parentPath?resolveSubtreeFilePath(body.parentPath):scope.filePath;
        if(!parentFile || !/^[A-Za-z0-9_-]+$/.test(body.foldRoot||''))throw new Error('父画布路径或节点 ID 无效');
        // A nested canvas must be reachable from the selected tree, not merely
        // an unrelated file in subtrees/ with a matching node ID.
        const linked=new Set(),pending=[scope.filePath];
        for(let i=0;i<pending.length;i++){
          const file=pending[i];if(linked.has(file))continue;linked.add(file);
          if(file===parentFile)break;
          const markdown=await readFile(file,'utf8');
          for(const node of parseTreeNodeFields(markdown))if(node.fields.SubtreeFile?.trim()){
            const child=resolveSubtreeFilePath(node.fields.SubtreeFile.trim());
            if(child)pending.push(child);
          }
        }
        if(!linked.has(parentFile))throw new Error('父画布不属于当前树');
        const initial=await readFile(parentFile,'utf8');
        const node=parseTreeNodeFields(initial).find(n=>n.id===body.foldRoot);
        if(!node)throw new Error('当前画布中找不到所选节点');
        const relative=node.fields.SubtreeFile?.trim()||`subtrees/${body.foldRoot}-subtree.md`;
        const childFile=resolveSubtreeFilePath(relative);
        if(!childFile || childFile===parentFile || childFile===scope.filePath)throw new Error('子树路径无效或引用自身');
        const result=await queueTreeWrite(parentFile,()=>queueTreeWrite(childFile,async()=>{
          const parent=await readFile(parentFile,'utf8'), child=existsSync(childFile)?await readFile(childFile,'utf8'):'';
          const fresh=parseTreeNodeFields(parent).find(n=>n.id===body.foldRoot);
          if(!fresh || (fresh.fields.SubtreeFile?.trim()||`subtrees/${body.foldRoot}-subtree.md`)!==relative)
            throw Object.assign(new Error('子树索引已变化，请重新打开范围选择'),{statusCode:409,code:'TREE_VERSION_CONFLICT'});
          if(parseTreeNodeFields(parent).some(n=>n.id!==body.foldRoot&&n.fields.SubtreeFile?.trim()===relative))throw new Error('子树已属于其它节点');
          if(!fresh.fields.SubtreeFile?.trim()&&child)throw new Error('目标子树文件已存在但未归属于此节点，请先接入，不能覆盖');
          const view=readSubtreeMembership(parent,child,{rootId:body.foldRoot,path:relative});
          if(body.action==='read')return {ok:true,...view};
          if(body.action==='apply' && (typeof body.revision!=='string'||body.revision!==view.revision))
            throw Object.assign(new Error('树已被其它操作更新；请重新打开范围选择，保留最新成果后再调整'),{statusCode:409,code:'TREE_VERSION_CONFLICT'});
          const plan=planSubtreeMembership(parent,child,{rootId:body.foldRoot,path:relative,childNodeIds:body.childNodeIds});
          const {parentMarkdown,childMarkdown,...preview}=plan;
          if(body.action==='preview')return {...preview,revision:view.revision,path:relative};
          if(!plan.ok)throw Object.assign(new Error(plan.blockers.join('\n')),{code:'SUBTREE_BOUNDARY_CONFLICT'});
          assertRenderableTree(parentMarkdown);assertRenderableTree(childMarkdown);
          const reason=`调整 ${body.foldRoot} 的子树范围`;
          if(parentFile===scope.filePath)await backupTree(reason,scope.tree,parentFile);
          else await backupSubtreeFile(body.parentPath,reason);
          if(child)await backupSubtreeFile(relative,reason);
          await mkdir(path.dirname(childFile),{recursive:true});
          try {
            await writeFile(childFile,childMarkdown,'utf8');
            await writeFile(parentFile,parentMarkdown,'utf8');
            if(await readFile(childFile,'utf8')!==childMarkdown || await readFile(parentFile,'utf8')!==parentMarkdown)throw new Error('范围保存回读不一致');
          } catch(error){
            const restores=await Promise.allSettled([writeFile(parentFile,parent,'utf8'),child?writeFile(childFile,child,'utf8'):unlink(childFile).catch(e=>{if(e.code!=='ENOENT')throw e;})]);
            const failed=restores.filter(r=>r.status==='rejected');
            if(failed.length)throw new Error(`保存及还原失败，原文已备份：${error.message}；${failed.map(r=>r.reason.message).join('；')}`);
            throw error;
          }
          const changes=[...diffTreeMarkdown(parent,parentMarkdown).map(c=>({...c,path:body.parentPath||scope.tree.path})),...diffTreeMarkdown(child,childMarkdown).map(c=>({...c,path:relative}))];
          // Storage membership does not change execution order or focus.
          if(parentFile===scope.filePath)await writeCurrentVersion(parentMarkdown,scope.tree);
          return {...preview,path:relative,changes,changedNodeIds:changedNodeIds(changes),
            receiptVerification:{readBack:true,revision:membershipRevision(parentMarkdown,childMarkdown)}};
        }));
        jsonResponse(res,200,result);
      }catch(error){jsonResponse(res,error.statusCode||400,{ok:false,error:error.message,code:error.code||'SUBTREE_MEMBERSHIP_INVALID'});}
      return;
    }

    if (reqPath === "/api/subtree-file/fold" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req));
        const result = await executeDeepSeekTaskTreeTool("task_tree_subtree", {
          action: "write", path: body.path, reason: body.reason,
          ...(body.markdown!==undefined?{markdown:body.markdown}:{}),
          ...(body.children!==undefined?{children:body.children}:{}),
          ...(body.title!==undefined?{title:body.title}:{}),
          ...(body.foldRoot ? { foldRoot: body.foldRoot } : {}),
          ...(body.mode!==undefined ? { mode: body.mode } : {}),
          ...(body.treeId ? { treeId: body.treeId } : {})
        });
        jsonResponse(res, 200, result);
      } catch (error) {
        jsonResponse(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (reqPath === "/api/subtree-file" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const filePath = resolveSubtreeFilePath(body.path);
      if (!filePath || typeof body.markdown !== "string") {
        jsonResponse(res, 400, { error: "invalid subtree path or markdown" });
        return;
      }
      try {
        assertRenderableTree(body.markdown);
      } catch (error) {
        jsonResponse(res, 400, { error: error.message });
        return;
      }
      const saved=await queueTreeWrite(filePath,async()=>{
        const current = existsSync(filePath) ? await readFile(filePath, "utf8") : "";
        if(body.deleteNodeIds!==undefined||body.expectedSha256!==undefined)
          assertMainTreeWrite(current,body.markdown,{...body,subtree:true});
        const markdown=mergePreservedGraphStateFocus(body.markdown,current,{allowChange:body.source==='ui'});
        await mkdir(subtreesDir, { recursive: true });
        if (current !== markdown && existsSync(filePath)) await backupSubtreeFile(body.path, body.reason || `将保存子树${path.basename(filePath)}`);
        await writeFile(filePath, markdown, "utf8");
        await observeTreeHistory(subtreeVersionsDir(body.path), markdown);
        if(await readFile(filePath,'utf8')!==markdown)throw new Error('子树落盘回读不一致，不能报告成功');
        return {changes:diffTreeMarkdown(current,markdown),receiptVerification:{readBack:true,sha256:crypto.createHash('sha256').update(markdown).digest('hex')}};
      });
      const scope=await resolveRequestedTree(req.url,body);
      const parentChanges=await syncSubtreeParents(scope,filePath,body);
      jsonResponse(res, 200, { ok: true, path: path.relative(projectRoot, filePath).replace(/\\/g, "/"), ...saved, parentChanges, changedNodeIds: changedNodeIds([...saved.changes,...parentChanges]) });
      return;
    }

    if (reqPath === "/api/subtree-file" && req.method === "DELETE") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const filePath = resolveSubtreeFilePath(url.searchParams.get("path"));
      if (!filePath || !existsSync(filePath)) {
        jsonResponse(res, 404, { error: "subtree file not found" });
        return;
      }
      const current = await readFile(filePath, "utf8");
      await backupTree(url.searchParams.get("reason") || `将展开子树并删除${path.basename(filePath)}`);
      const { unlink } = await import("node:fs/promises");
      await unlink(filePath);
      const changes = diffTreeMarkdown(current, "");
      jsonResponse(res, 200, { ok: true, changes, changedNodeIds: changedNodeIds(changes) });
      return;
    }

    if (reqPath === '/api/version' && req.method === 'GET') {
      const url = new URL(req.url, 'http://127.0.0.1');
      const scope = await resolveRequestedTree(req.url);
      const rel = url.searchParams.get('path');
      if (!scope || (rel && !resolveSubtreeFilePath(rel))) { jsonResponse(res,404,{error:'tree not found'}); return; }
      const markdown = await readTreeHistory(rel ? subtreeVersionsDir(rel) : registeredTreeVersionsDir(scope.tree), url.searchParams.get('name'));
      if (markdown === null) { jsonResponse(res,404,{error:'version not found'}); return; }
      jsonResponse(res,200,{markdown,tree:scope.tree,path:rel||scope.tree.path});
      return;
    }

    if (reqPath === "/api/versions" && req.method === "GET") {
      const scope = await resolveRequestedTree(req.url);
      if (!scope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      jsonResponse(res, 200, { versions: await listVersions(scope.tree), tree: scope.tree });
      return;
    }

    if (reqPath === "/api/skills/recommend" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const recommendations = await recommendSkills(body);
      send(res, 200, JSON.stringify({ recommendations }), "application/json; charset=utf-8");
      return;
    }

    if (['/api/api-connections','/api/api-connections/models'].includes(reqPath)) {
      try {
        const url=new URL(req.url,'http://127.0.0.1');
        const editing=url.searchParams.get('scope') || (url.searchParams.has('tree')?'tree':'global');
        if(!['global','tree'].includes(editing))throw new Error('未知 API 配置范围');
        const tree=editing==='tree'?(await resolveRequestedTree(req.url))?.tree:null;
        if(editing==='tree'&&!tree){jsonResponse(res,404,{error:'tree not found'});return;}
        const file=tree?treeApiConnectionsFile(apiConnections.file,projectRoot,tree.id):apiConnections.file;
        const own=tree?createApiConnectionsStore({file}):apiConnections;
        const scope=()=>({editing,mode:tree?treeApiMode(file):'global',...(tree?{treeId:tree.id,title:tree.title}:{})});
        const effective=()=>tree&&treeApiMode(file)==='inherit'?apiConnections:own;
        if(reqPath==='/api/api-connections'&&req.method==='GET') {
          jsonResponse(res,200,{scope:scope(),connections:await effective().get()});return;
        }
        const body=JSON.parse(await readBody(req));
        if(reqPath==='/api/api-connections'&&req.method==='PUT') {
          if(body.mode!==undefined){
            if(!tree||body.connections!==undefined)throw new Error('模式切换需要单独提交到指定树');
            await own.setMode(body.mode);
          }else{
            if(tree&&treeApiMode(file)!=='tree')throw new Error('当前树跟随统一配置；请先启用本树专用配置，或编辑统一配置');
            await own.save(body.connections);
          }
          jsonResponse(res,200,{scope:scope(),connections:await effective().get()});return;
        }
        if(reqPath==='/api/api-connections/models'&&req.method==='POST') {
          if(tree&&treeApiMode(file)!=='tree')throw new Error('请在统一配置中刷新模型列表，或启用本树专用配置');
          jsonResponse(res,200,{...await own.models(body.kind),scope:scope()});return;
        }
        jsonResponse(res,405,{error:'method not allowed'});
      }catch(error){jsonResponse(res,400,{error:error.message});}
      return;
    }
    if (reqPath === "/api/model-agents" && req.method === "GET") {
      jsonResponse(res, 200, await loadModelAgentDetails());
      return;
    }

    if (reqPath === "/api/model-agents/health" && req.method === "GET") {
      const config = await loadModelAgents({ includeKeys: true });
      const enabled = config.models.filter((item) => item.enabled !== false);
      const results = await Promise.all(enabled.map(async (agent) => {
        const probe = await probeModelAgent(agent);
        return {
          id: agent.id,
          name: agent.name,
          model: agent.model,
          baseUrl: agent.baseUrl,
          endpoint: probe.endpoint || modelAgentEndpoint(agent),
          ok: probe.ok,
          error: probe.error || "",
          status: probe.status || 0
        };
      }));
      jsonResponse(res, 200, { checkedAt: new Date().toISOString(), results });
      return;
    }

    if (reqPath === "/api/model-agents" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      jsonResponse(res, 200, await saveModelAgents(body.models));
      return;
    }

    if (reqPath === "/api/model-agent-history" && req.method === "GET") {
      jsonResponse(res, 200, await readJsonFile(modelHistoryFile, {}));
      return;
    }

    if (reqPath === "/api/model-agent-history" && req.method === "DELETE") {
      await writeJsonFile(modelHistoryFile, {});
      jsonResponse(res, 200, { ok: true });
      return;
    }

    if (reqPath === "/api/model-conversations" && req.method === "GET") {
      const nodes = await loadModelNodeConversations();
      jsonResponse(res, 200, {
        nodes,
        capabilities: {readingAnnotations:true},
        file: path.basename(modelNodeConversationsFile),
        updatedAt: (await readJsonFile(modelNodeConversationsFile, {})).updatedAt || ""
      });
      return;
    }

    if (reqPath === "/api/model-conversations" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      const nodes = await saveModelNodeConversations(body.nodes || {});
      jsonResponse(res, 200, { ok: true, nodes });
      return;
    }

    if (reqPath === "/api/model-conversations" && req.method === "DELETE") {
      const body = req.headers["content-length"] ? JSON.parse(await readBody(req)) : {};
      if (body.nodeId) {
        const nodeId = String(body.nodeId);
        const nodes = await updateModelNodeConversations(nodes=>{if(Array.isArray(body.turnIds)){const ids=new Set(body.turnIds.map(String));nodes[nodeId]=(nodes[nodeId]||[]).filter(turn=>!ids.has(turn.id));if(!nodes[nodeId].length)delete nodes[nodeId];}else delete nodes[nodeId];return nodes;});
        jsonResponse(res, 200, { ok: true, nodes });
        return;
      }
      await updateModelNodeConversations(()=>({}));
      jsonResponse(res, 200, { ok: true, nodes: {} });
      return;
    }

    if (reqPath === "/api/knowledge/history" && req.method === "GET") {
      const history = await loadKnowledgeHistory();
      jsonResponse(res, 200, {
        history,
        file: path.basename(knowledgeHistoryFile),
        updatedAt: (await readJsonFile(knowledgeHistoryFile, {})).updatedAt || ""
      });
      return;
    }

    if (reqPath === "/api/knowledge/history" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      const history = await saveKnowledgeHistory(body.history);
      jsonResponse(res, 200, { ok: true, history });
      return;
    }

    if (reqPath === "/api/knowledge/history" && req.method === "DELETE") {
      await writeJsonFile(knowledgeHistoryFile, { updatedAt: isoNow(), history: [] });
      jsonResponse(res, 200, { ok: true });
      return;
    }

    if (reqPath === "/api/knowledge/config" && req.method === "GET") {
      const config = await loadKnowledgeConfig();
      const webSearch = await loadWebSearchConfig();
      const libraries = config.libraries || [];
      const totalChunks = libraries.reduce((sum, item) => sum + (Number(item.totalChunks) || 0), 0);
      jsonResponse(res, 200, {
        config,
        index: {
          exists: libraries.some((item) => item.indexExists) || existsSync(knowledgeIndexFile),
          libraryRoot: config.libraryRoot || config.docsDir || "knowledge",
          libraries,
          createdAt: libraries.map((item) => item.createdAt).filter(Boolean).sort().slice(-1)[0] || "",
          docsDir: config.libraryRoot || config.docsDir || "knowledge",
          embeddingModel: libraries.map((item) => item.embeddingModel).filter(Boolean)[0] || "",
          totalChunks
        },
        reindex: knowledgeReindexStatus(),
        webSearch,
        openWebSearch: await getOpenWebSearchStatus(),
        copilot: {
          detected: existsSync(path.join(projectRoot, "copilot", ".obsidian")) || existsSync(path.join(kitDir, "copilot", ".obsidian")),
          note: "Copilot indexes are model-specific and large; this panel builds its own compatible index from markdown files."
        }
      });
      return;
    }

    if (reqPath === "/api/web-search/config" && req.method === "GET") {
      jsonResponse(res, 200, { config: await loadWebSearchConfig(), openWebSearch: await getOpenWebSearchStatus() });
      return;
    }

    if (reqPath === "/api/web-search/config" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      jsonResponse(res, 200, { config: await saveWebSearchConfig(body) });
      return;
    }

    if (reqPath === "/api/web-search/search" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      jsonResponse(res, 200, await searchWeb(body.query, { topK: body.topK, refresh:body.refresh }));
      return;
    }

    if (reqPath === "/api/web-search/batch" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      try {jsonResponse(res, 200, await searchWebBatch(body,args=>searchWeb(args.query,args)));}
      catch(error){if(error instanceof TypeError)jsonResponse(res,400,{error:error.message});else throw error;}
      return;
    }

    if (reqPath === "/api/knowledge/config" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req));
      jsonResponse(res, 200, { config: await saveKnowledgeConfig(body) });
      return;
    }

    if (reqPath === "/api/knowledge/reindex" && req.method === "POST") {
      let body = {};
      try {
        const raw = await readBody(req);
        if (raw) body = JSON.parse(raw);
      } catch {
        body = {};
      }
      jsonResponse(res, 202, {
        ok: true,
        job: await startKnowledgeReindex({
          libraryId: body.libraryId,
          all: body.all === true
        })
      });
      return;
    }

    if (reqPath === "/api/knowledge/reindex-status" && req.method === "GET") {
      jsonResponse(res, 200, { job: knowledgeReindexStatus() });
      return;
    }

    if (reqPath === "/api/knowledge/search" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const config = await loadKnowledgeConfig();
      const retrievalScope = parseKnowledgeRetrievalBody(body, config);
      jsonResponse(res, 200, await searchRetrieval(body.query, {
        topK: body.topK,
        webTopK: body.webTopK,
        includeKnowledge: body.includeKnowledge !== false,
        includeWeb: body.includeWeb === true,
        contextHint: body.contextHint || body.query,
        nodeMarkdown: String(body.nodeMarkdown || ""),
        useLlmQuery: body.useLlmQuery !== false,
        ...retrievalScope
      }));
      return;
    }

    if (reqPath === "/api/knowledge/ask" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const question = String(body.question || "").trim();
      if (!question) {
        jsonResponse(res, 400, { error: "question is required" });
        return;
      }
      const priorTurns = normalizeKnowledgeAskHistory(body.history);
      const historyHint = priorTurns
        .map((turn) => `问：${turn.question}\n答：${(turn.answer || "").slice(0, 500)}`)
        .join("\n\n");
      const retrievalHint = [
        historyHint,
        String(body.contextHint || "").trim(),
        question
      ].filter(Boolean).join("\n\n");
      const config = await loadKnowledgeConfig();
      const retrievalScope = parseKnowledgeRetrievalBody(body, config);
      const search = await searchRetrieval(question, {
        topK: body.topK || RETRIEVAL_DEFAULT_TOP_K,
        webTopK: body.webTopK || RETRIEVAL_WEB_DEFAULT_TOP_K,
        includeKnowledge: body.includeKnowledge !== false,
        includeWeb: body.includeWeb === true,
        contextHint: retrievalHint,
        nodeMarkdown: String(body.nodeMarkdown || ""),
        useLlmQuery: body.useLlmQuery !== false,
        ...retrievalScope
      });
      const modelId = safeModelId(body.modelId || config.chat.modelId);
      if (!modelId) {
        jsonResponse(res, 400, { error: "select a chat model first" });
        return;
      }
      const agentConfig = await loadModelAgents({ includeKeys: true });
      const api = await configuredApi('knowledge');
      const agent = api ? apiAgent(api) : agentConfig.models.find((item) => item.id === modelId);
      if (!agent) {
        jsonResponse(res, 404, { error: "chat model not found" });
        return;
      }
      const priorRetrievalContext = String(body.priorRetrievalContext || "").slice(0, RETRIEVAL_CONTEXT_MAX_CHARS);
      const newContext = buildKnowledgeContext(search.results);
      const fullContext = priorRetrievalContext
        ? `${priorRetrievalContext}\n\n---\n\n## 本轮新检索\n\n${newContext}`.slice(0, RETRIEVAL_CONTEXT_MAX_CHARS)
        : newContext;
      const messages = [
        {
          role: "system",
          content: [
            "Answer the user's question using the retrieved markdown knowledge base context.",
            "If the context is insufficient, say what is missing. Cite source paths in the answer.",
            "Reply in Chinese with concise Markdown (headings, bullet lists).",
            "For tables, use GitHub-flavored Markdown only: header row, then |---|---| separator row, then data rows. Do not use HTML <table>.",
            "Prior turns are conversation history only; retrieved context is the evidence."
          ].join(" ")
        },
        ...priorTurns.flatMap((turn) => [
          { role: "user", content: turn.question },
          { role: "assistant", content: turn.answer || "(暂无回答)" }
        ]),
        {
          role: "user",
          content: [
            "Question:",
            question,
            "",
            "Retrieved context:",
            "```text",
            fullContext,
            "```"
          ].join("\n")
        }
      ];
      const answer = await callOpenAICompatible(agent, messages, {dialogueContext:[...priorTurns.flatMap(turn=>[{role:'user',content:turn.question},{role:'assistant',content:turn.answer}]),{role:'user',content:question}]});
      jsonResponse(res, 200, {
        question,
        answer,
        results: search.results,
        errors: search.errors,
        modelId: agent.id,
        model: agent.model,
        refinedQuery: search.refinedQuery,
        webQuery: search.webQuery,
        executedQuery: search.executedQuery,
        rewriteSource: search.rewriteSource,
        llmQueries: search.llmQueries
      });
      return;
    }

    if (reqPath === "/api/model-agents/run" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const requestController=new AbortController();
      res.once('close',()=>{if(!res.writableEnded)requestController.abort(new Error('用户已取消模型讨论'));});
      const modelSignal=AbortSignal.any([requestController.signal,executionSignal()]);
      const modelIds = Array.isArray(body.modelIds) ? body.modelIds.map(safeModelId).filter(Boolean) : [];
      let question = String(body.question || "").trim();
      const nodeId = sanitizeGraphId(String(body.nodeId || ""));
      if (!modelIds.length || !question) {
        jsonResponse(res, 400, { error: "modelIds and question are required" });
        return;
      }
      const treeScope = await resolveRequestedTree(req.url, body);
      if (!treeScope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      const runTreeFile = treeScope.filePath;
      const treeMarkdownRaw = existsSync(runTreeFile) ? await readFile(runTreeFile, "utf8") : "";
      const contextNodeIds = Array.isArray(body.contextNodeIds)
        ? body.contextNodeIds.map((item) => String(item || "").trim()).filter(Boolean)
        : [];
      let readingLibrary;
      if(body.readingSectionId!==undefined){
        const session=await treeReading.discussionSession({...treeScope.tree,reportId:body.readingReportId||'main'},String(body.readingSectionId),{signal:modelSignal});
        const readingContext=session.context;readingLibrary=session.library;
        question=`${READING_EVIDENCE_RULE}\n讲解全文、节点与引用资料（只作上下文，改写仍只替换所选片段）：\n${JSON.stringify(readingContext)}\n\n本轮用户选择与要求：\n${question}`;
      }
      if(body.selectionMode===true&&!readingLibrary){
        const material=await readingSources(projectRoot,treeScope.tree);
        readingLibrary=createReadingLibrary({projectRoot,sources:material.sources,chapters:[],signal:modelSignal});
      }
      const selectedTreeMarkdown = body.readingSectionId!==undefined ? '' : contextNodeIds.length
        ? buildChainTreeMarkdown(treeMarkdownRaw, contextNodeIds)
        : treeMarkdownRaw;
      const treeMarkdown = maskAdvisoryNextPlan(selectedTreeMarkdown);
      const treeSnapshotHash = sha256Short(treeMarkdownRaw);
      const nodeMarkdown = extractNodeMarkdown(treeMarkdown, nodeId);
      const sidebarKnowledgeContext = String(body.knowledgeContext || "").trim();
      const useKnowledgeSearch = body.useKnowledgeSearch === true;
      const includeWeb = body.selectionMode===true ? body.includeWeb!==false : body.includeWeb === true;
      const histories = body.histories && typeof body.histories === "object" ? body.histories : {};
      const sharedHistories = body.sharedHistories && typeof body.sharedHistories === "object" ? body.sharedHistories : {};
      let autoRetrieval = null;
      let providedKnowledgeContext = sidebarKnowledgeContext.slice(0, RETRIEVAL_CONTEXT_MAX_CHARS);
      if (useKnowledgeSearch && body.selectionMode!==true) {
        try {
          autoRetrieval = await searchRetrieval(question, {
            topK: body.topK || RETRIEVAL_DEFAULT_TOP_K,
            webTopK: body.webTopK || RETRIEVAL_WEB_DEFAULT_TOP_K,
            includeKnowledge: true,
            includeWeb,
            contextHint: buildModelRunRetrievalHint({ question, nodeMarkdown, histories }),
            nodeMarkdown,
            useLlmQuery: true,
            ...parseKnowledgeRetrievalBody(body, await loadKnowledgeConfig())
          });
          const autoContext = buildKnowledgeContext(autoRetrieval.results || []);
          providedKnowledgeContext = sidebarKnowledgeContext
            ? `${sidebarKnowledgeContext}\n\n---\n\n## 本轮自动检索\n\n${autoContext}`.slice(0, RETRIEVAL_CONTEXT_MAX_CHARS)
            : autoContext.slice(0, RETRIEVAL_CONTEXT_MAX_CHARS);
        } catch (error) {
          autoRetrieval = { error: error.message, results: [], errors: [error.message] };
        }
      }
      const enableTools = useKnowledgeSearch;
      const config = await loadModelAgents({ includeKeys: true });
      const agents = config.models.filter((item) => modelIds.includes(item.id));
      if (!agents.length) {
        jsonResponse(res, 400, { error: "No enabled model agents matched modelIds" });
        return;
      }
      const probes = await Promise.all(agents.map((agent) => probeModelAgent(agent,{signal:modelSignal})));
      if (probes.every((item) => !item.ok)) {
        jsonResponse(res, 200, {
          nodeId,
          question,
          treeSnapshotHash,
          treeChangedDuringRun: false,
          treeChangedNote: "模型 API 不可达，未发起检索与推理。",
          elapsedMs: 0,
          results: agents.map((agent, index) => ({
            id: agent.id,
            name: agent.name,
            model: agent.model,
            ok: false,
            error: probes[index]?.error || "model API unreachable",
            elapsedMs: 0
          })),
          useKnowledgeSearch,
          includeWeb,
          autoRetrieval: null,
          knowledgeResults: [],
          knowledgeErrors: [],
          apiUnreachable: true
        });
        return;
      }
      const started = Date.now();
      const results = await Promise.all(agents.map(async (agent) => {
        const itemStarted = Date.now();
        try {
          const agentPrompt = await readModelAgentPrompt(agent);
          const run = await runModelAgentWithTools({
            agent,
            agentPrompt,
            question,
            treeMarkdown,
            nodeMarkdown,
            history: histories[agent.id],
            sharedHistory: sharedHistories[agent.id],
            enableTools,
            includeWeb,
            providedKnowledgeContext,
            readingLibrary,
            treeId: treeScope.tree.id,
            readOnly: body.selectionMode === true,
            signal: modelSignal
          });
          return {
            id: agent.id,
            name: agent.name,
            model: agent.model,
            ok: true,
            answer: run.answer,
            toolEvents: run.toolEvents,
            elapsedMs: Date.now() - itemStarted
          };
        } catch (error) {
          return {
            id: agent.id,
            name: agent.name,
            model: agent.model,
            ok: false,
            error: error.message,
            elapsedMs: Date.now() - itemStarted
          };
        }
      }));
      jsonResponse(res, 200, {
        nodeId,
        question,
        treePath: treeScope.tree.path,
        treeSnapshotHash,
        treeChangedDuringRun: sha256Short(existsSync(runTreeFile) ? await readFile(runTreeFile, "utf8") : "") !== treeSnapshotHash,
        treeChangedNote: `运行期间 ${treeScope.tree.path} 若有外部改动，不影响本轮模型回答；上下文用的是开始时的树快照。`,
        elapsedMs: Date.now() - started,
        results,
        useKnowledgeSearch,
        includeWeb,
        autoRetrieval: autoRetrieval ? {
          executedQuery: autoRetrieval.executedQuery || autoRetrieval.webQuery || autoRetrieval.refinedQuery || question,
          rewriteSource: autoRetrieval.rewriteSource || "",
          resultCount: Array.isArray(autoRetrieval.results) ? autoRetrieval.results.length : 0,
          includeWeb,
          errors: autoRetrieval.errors || (autoRetrieval.error ? [autoRetrieval.error] : [])
        } : null,
        knowledgeResults: autoRetrieval?.results || [],
        knowledgeErrors: autoRetrieval?.errors || (autoRetrieval?.error ? [autoRetrieval.error] : [])
      });
      return;
    }

    if (reqPath === "/api/restore" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const scope = await resolveRequestedTree(req.url, body);
      if (!scope) {
        jsonResponse(res, 404, { error: "tree not found" });
        return;
      }
      const markdown = await readTreeHistory(registeredTreeVersionsDir(scope.tree), body.name);
      if (markdown === null) { jsonResponse(res,404,{error:'version not found'}); return; }
      await queueTreeWrite(scope.filePath, async () => {
        await backupTree('回退前版本',scope.tree,scope.filePath);
        if (typeof body.currentMarkdown === 'string') await recordTreeHistory(registeredTreeVersionsDir(scope.tree),body.currentMarkdown,'回退前未保存内容');
        await writeFile(scope.filePath, markdown, 'utf8');
        await writeCurrentVersion(markdown, scope.tree);
      });
      jsonResponse(res, 200, { ok: true, markdown, versions: await listVersions(scope.tree), tree: scope.tree });
      return;
    }

    if (reqPath === "/api/server-info" && req.method === "GET") {
      jsonResponse(res, 200, {
        kitDir,
        projectRoot,
        stubDir,
        features: {
          openInEditor: true,
          modelAgentHealth: true,
          flowScript: true,
          serverInfo: true
        }
      });
      return;
    }

    if (reqPath === "/api/open-in-editor" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      const filePath = safeWorkspaceFilePath(body.path);
      if (!filePath) {
        send(res, 403, JSON.stringify({ error: "Path is outside project root" }), "application/json; charset=utf-8");
        return;
      }
      if (!existsSync(filePath)) {
        send(res, 404, JSON.stringify({ error: `File not found: ${body.path || ""}` }), "application/json; charset=utf-8");
        return;
      }
      const info = await stat(filePath);
      if (!info.isFile()) {
        send(res, 400, JSON.stringify({ error: "Path is not a file" }), "application/json; charset=utf-8");
        return;
      }
      const result = await openInEditor(filePath, body.line);
      send(res, 200, JSON.stringify({ ok: true, ...result }), "application/json; charset=utf-8");
      return;
    }

    if(reqPath.startsWith('/api/artifact/')&&['GET','HEAD'].includes(req.method)){
      await serveProjectArtifact(req,res,projectRoot);return;
    }

    if (reqPath === "/api/file" && req.method === "GET") {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const filePath = safeWorkspaceFilePath(url.searchParams.get("path"));
      if (!filePath) {
        send(res, 403, "Path is outside project root");
        return;
      }
      if (!existsSync(filePath)) {
        send(res, 404, `File not found: ${url.searchParams.get("path") || ""}`);
        return;
      }
      if (url.searchParams.get("preview") === "1") {
        try {
          const preview = await readTextFilePreview(filePath, url.searchParams.get("maxChars"));
          send(res, 200, JSON.stringify({
            path: path.relative(projectRoot, filePath).replace(/\\/g, "/"),
            ...preview
          }), "application/json; charset=utf-8");
        } catch (error) {
          send(res, error.statusCode || 500, error.message || "File preview failed");
        }
        return;
      }
      const info = await stat(filePath);
      if (!info.isFile()) {
        send(res, 400, "Path is not a file");
        return;
      }
      // File-opening is navigation; explicit raw/preview reads retain source.
      // Use a path URL so CSS, scripts, images and links resolve beside the HTML.
      if(url.searchParams.get('raw')!=='1'&&/\.(?:html?|png|jpe?g|gif|webp|avif|svg)$/i.test(filePath)){
        const location='/api/artifact/'+path.relative(projectRoot,filePath).split(path.sep).map(encodeURIComponent).join('/');
        send(res,302,'','text/plain; charset=utf-8',{location,'cache-control':'no-cache'});return;
      }
      const body = await readFile(filePath, "utf8");
      send(res, 200, body, "text/plain; charset=utf-8");
      return;
    }

    await serveStatic(req, res);
  } catch (error) {
    send(res, 500, JSON.stringify({ error: error.message }), "application/json; charset=utf-8");
  }
};

let tlsListener = null;

/** Appended, not overwritten: the interesting part is usually the sequence, not the last line. */
function noteTlsEvent(line) {
  const file = path.join(stubDir || projectRoot, "https-log.txt");
  appendFile(file, `${new Date().toISOString()} ${line}\n`, "utf8").catch(() => {});
}

let activeHttpRequests=0;
let activeMutationRequests=0;
const runtimeReload=createRuntimeReload({
 isWriting:()=>activeMutationRequests!==1,
 isBusy:()=>startingDirectConversations.size>0||directRunControllers.size>0||parallelCodex.busy(),
 drain:drainProjectExecution,
 persist:persistDirectState
});
const handleRequest = (req, res) => {
  // Supervisor/launcher probes carry this header and must not count as use.
  probeOnly = Boolean(req.headers['x-task-tree-probe']);
  if (!probeOnly) lastClientActivityAt = Date.now();
  if((runtimeReload.active||projectShutdownPromise)&& !['GET','HEAD'].includes(req.method)){
    jsonResponse(res,503,{error:projectShutdownPromise?'PROJECT_SHUTTING_DOWN':'RUNTIME_RELOADING'},{'Retry-After':'1'});return;
  }
  activeHttpRequests++;
  const mutation=!['GET','HEAD'].includes(req.method);if(mutation)activeMutationRequests++;
  const workspaceMutation=requiresWorkspaceMaintenance(req);if(workspaceMutation)activeWorkspaceRequests++;
  let completed=false;
  const finish=()=>{if(!completed){completed=true;activeHttpRequests--;if(mutation)activeMutationRequests--;if(workspaceMutation)activeWorkspaceRequests--;}};
  res.once('finish',finish);res.once('close',finish);
  return apiTreeContext.run({projectRoot,
  executionSignal:browserSessions.signal,
  treeId:new URL(req.url, 'http://127.0.0.1').searchParams.get('tree') || ''}, () => handleScopedRequest(req,res));
};
const server = http.createServer(handleRequest);
// A stray async throw must not abort every in-flight agent and every
// not-yet-drained checkpoint; a losing launcher must not kill the winner.
installProcessGuards({onFatal:()=>{void shutdownProject();}});
guardServerListen({server,probe:async()=>{
  // EADDRINUSE is only benign when the existing listener serves this exact
  // project. A different project on the same port is a real conflict.
  const response=await fetch(`http://${host}:${port}/api/server-info`,{signal:AbortSignal.timeout(1500)});
  if(!response.ok)return false;
  const identity=await response.json().catch(()=>null);
  if(typeof identity?.projectRoot!=='string')return false;
  const [mine,theirs]=await Promise.all([realpath(projectRoot),realpath(identity.projectRoot)]);
  return mine===theirs;
}});
server.once('listening',()=>messageQueue.start());
const candidateOwner=watchCandidateOwner({projectRoot,ownerPid:process.env.TASK_TREE_SERVER_OWNER_PID,
  isIdle:()=>!activeHttpRequests&&!browserSessions.size&&!directRunControllers.size&&!parallelCodex.busy(),
  onOrphan:()=>process.kill(process.pid,'SIGTERM')});
async function drainProjectExecution(){
  await parallelCodex.drain();
  // Ownership is released only after tools, dialogue and integration cleanup.
  // An execution that ignores its abort must not keep this process alive: the
  // supervisor waits for this process to exit before launching the replacement.
  const outcome=await waitForOwnersToRelease(directRunControllers,{timeoutMs:20_000});
  if(!outcome.released)
    console.warn(`退出前仍有执行未释放：${outcome.remaining.join('、')}；已保存的检查点保留，恢复时续接。`);
}
let projectShutdownPromise;
function shutdownProject({background=false}={}){
  if(projectShutdownPromise)return projectShutdownPromise;
  projectShutdownPromise=(async()=>{
    candidateOwner.close();
    const queueClosed=messageQueue.close();
    clearInterval(workspaceMaintenanceTimer);
    clearInterval(mainContextWatcherTimer);
    await workspaceMaintenance.wait({abort:true});
    if(directStateFlushTimer)clearTimeout(directStateFlushTimer);
    browserSessions.stop();
    let saved=true;
    try {
      // An idle code replacement preserves queued authorization. Explicit
      // shutdown revokes it and pauses every queue. Viewer presence cannot.
      await stopProjectExecution(undefined,{pauseQueue:!runtimeReload.replacing});
      await queueClosed;
      await drainProjectExecution();
      await persistDirectState();
    }catch(error){saved=false;console.warn(`退出前保存对话失败：${error.message}`);}
    if(background)await shutdownBackgroundServices().catch(error=>console.warn(`关闭后台服务失败：${error.message}`));
    await finishProjectShutdown({servers:[server,tlsListener],saved});
  })();
  return projectShutdownPromise;
}
for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>{void shutdownProject();});

/**
 * The same app over TLS, for hosts that refuse to frame a plain http page. It is an addition, not
 * a replacement: every launcher, probe and bookmark keeps using the http address.
 */
function startTlsListener(httpPort) {
  const credentials = loadLocalTls();
  if (!credentials) return;
  const httpsPort = httpsPortFor(httpPort);
  const secure = https.createServer({ pfx: credentials.pfx, passphrase: credentials.passphrase }, handleRequest);
  secure.on("error", (error) => console.warn(`https listener unavailable: ${error.message}`));
  // A rejected certificate and a request that never left the sandbox look identical from the
  // browser side, so the one place that can tell them apart writes it down.
  secure.on("tlsClientError", (error) => noteTlsEvent(`tlsClientError ${error?.code || ""} ${error?.message || error}`));
  secure.on("request", (req) => {
    const origin = req.headers.origin || "";
    if (EMBED_ORIGIN.test(origin)) noteTlsEvent(`${req.method} ${req.url} origin=${origin}`);
  });
  secure.listen(httpsPort, host, () => {
    console.log(`Task tree app also running at https://${host}:${httpsPort}`);
  });
  tlsListener = secure;
}

server.listen(port, host, async () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  console.log(`Task tree app running at http://${host}:${actualPort}`);
  if (process.env.TASK_TREE_REMOTE_READY_FILE) {
    await writeFile(process.env.TASK_TREE_REMOTE_READY_FILE, JSON.stringify({ port: actualPort, root: projectRoot }));
  }
  startTlsListener(actualPort);
  // A service interruption retains the user's execution intent. Re-enter the
  // same durable route: completed workers skip execution and proceed to review.
  // Stopped/paused runs have no recoveryPending marker and stay untouched.
  const recoveries=[...directRuns.values()].filter(run=>run.recoveryPending);
  const ownedRunIds=new Set(recoveries.map(run=>run.parallel?.id).filter(Boolean));
  await parallelCodex.recoverInterrupted({ownedRunIds});
  await mapConcurrent(recoveries,4,async run=>{
    if(!run.recoveryPending||directRunControllers.has(run.id)||browserSessions.signal.aborted)return;
    try {
      const response=await fetch(`http://127.0.0.1:${actualPort}/api/codex/run`,{
        method:'POST',signal:browserSessions.signal,headers:{'content-type':'application/json'},
        body:JSON.stringify({progress:true,treeId:run.treeId,nodeId:run.nodeId,resumeRunId:run.id,
          restartRecovery:true,prompt:run.prompt})
      });
      const receipt=await response.json();
      if(response.status!==202)throw new Error(receipt.error||`恢复请求失败 (${response.status})`);
    }catch(error){
      // A concurrent Stop/new request owns the replacement; never undo it.
      if(directRuns.get(run.id)!==run||!run.recoveryPending)return;
      run.recoveryPending=false;run.status='blocked';run.error=`服务中断后续接未完成：${error.message}`;
      const conversation=directConversations.get(run.conversationId);
      if(conversation?.activeRunId===run.id)conversation.activeRunId='';
      await persistDirectState();
    }
  });

  if (!codexThreadCache.threads.length) refreshCodexThreadCache().catch(() => {});
  cleanupLegacyOpenWebSearchLauncherLogs().catch(() => {});
});
