import {apiTreeEnvironment} from './api-connections.js';
import {resolveReviewTreeFile} from './review-tree-binding.js';
import { createGitWorkspaceManager } from './parallel-worktree.js';
import { startCodexTurn } from './codex-run.js';
import { assertWorkspaceTreeFiles } from './tree-write-safety.js';
import { buildCompletionReviewPrompt, parseCompletionReview, completionReviewFailure, completionReviewInterruption } from './node-completion-review.js';
import {createReviewInputWatch} from './review-input-watch.js';
import { stageCoordinationEvidence } from './execution-coordination.js';
import {executionErrorDetails,isExecutionBlocked} from './execution-error.js';
import {reviewGuidanceText} from './review-guidance.js';
import {projectActiveUserHistory} from './active-user-history.js';
import {sourceBaselinePrompt} from './repository-source-inventory.js';
import {summarizeAppliedFiles,writeFileInventory} from './worker-delivery-context.js';

function promoteReviewArtifacts(review, artifactPaths) {
  if (!artifactPaths.length) return;
  for (const issue of review?.issues || []) {
    const own = Array.isArray(issue.inputPaths) ? issue.inputPaths : [];
    const promoted = own.filter(file => artifactPaths.includes(file));
    issue.inputPaths = own.filter(file => !artifactPaths.includes(file));
    if (promoted.length) issue.files = [...new Set([...(issue.files || []), ...promoted])];
  }
}
import {mkdir,readdir,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createExecutionDiagnostics} from './execution-diagnostics.js';
import {runReviewRepairCycle} from './review-repair-cycle.js';
import {executeReviewRepair} from './execution-review-repair.js';
import {verificationEvidenceFingerprint,coordinationVerificationReceipts} from './review-verification-evidence.js';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {runMergeConflictWithRecovery} from './merge-conflict-recovery.js';
import {reviewRequiredInputPaths,missingTaskInputs,classifyMissingReviewInputs} from './review-input-materials.js';

function assertCompleted(result, role) {
  if (['failed','blocked','stopped'].includes(result?.status) || result?.error) {
    throw Object.assign(new Error(`${role}${result?.status==='blocked'||isExecutionBlocked(result?.error)?'待协调':'失败'}：${result?.error?.message || result?.status || '未知错误'}`, {cause:result?.error}),
      executionErrorDetails(result?.error));
  }
}

function reviewUserMessages(messages, objective) {
  const users = projectActiveUserHistory(messages).messages.filter(message => message?.role === 'user'
    || (message?.role==='assistant'&&!message.tool_calls?.length));
  const lastUserIndex = users.findLastIndex(message=>message.role==='user');
  const target = String(objective || '').trim();
  return users.flatMap((message, index) => {
    if (typeof message.content === 'string') {
      const content = message.content.trim();
      if (!content || (target && target.includes(content))) return [];
      return [{ role: message.role, content: message.content }];
    }
    if (!Array.isArray(message.content) || index !== lastUserIndex) return [];
    const content = message.content.filter(part => part?.type === 'image_url'
      || (typeof part?.text === 'string' && part.text.trim() && !target.includes(part.text.trim())));
    return content.length ? [{ role: 'user', content }] : [];
  });
}

const gitMetadata=promisify(execFile);
// Compare product tree entries, not commit IDs or mutable apologies. Include
// implementation dependencies as well as the files named by the reviewer.
// Git object IDs cover contents/modes/deletions without reading credentials or
// following symlinks. Host-only archives and dialogue records are not repairs.
async function rejectedFileFingerprint(candidatePath,review) {
  if(!(review?.issues||[]).some(issue=>issue.files?.length))return null;
  const {stdout}=await gitMetadata('git',['ls-tree','-rz','HEAD'],{cwd:candidatePath,maxBuffer:64*1024*1024});
  const hash=createHash('sha256');
  for(const entry of stdout.split('\0')){
    const file=entry.slice(entry.indexOf('\t')+1);
    if(!entry||/^\.task-tree(?:[-./]|$)/.test(file)||file.startsWith('备用/IDE分支/'))continue;
    hash.update(entry).update('\0');
  }
  return hash.digest('hex');
}

export function createDirectNodeWorkspace({ projectRoot, workspace = createGitWorkspaceManager({ projectRoot }), startTurn = startCodexTurn, reviewTurn = startTurn, repairTurn = startTurn } = {}) {
  if (!projectRoot) throw new Error('projectRoot is required');
  async function sourceContext({workerPath,snapshotCommit},{signal}={}){
    if(!workspace.sourceInventory)return '';
    const [baseline,current]=await Promise.all([workspace.sourceInventory(workerPath,{ref:snapshotCommit,signal}),workspace.sourceInventory(workerPath,{signal})]);
    return sourceBaselinePrompt(baseline,current);
  }
  // Publication has already succeeded. Cleanup cannot reverse that fact;
  // retain the path and failure visibly rather than scheduling paid repairs.
  async function cleanupPublished(warnings,workspacePath,operation){
    try{await operation();}
    catch(error){warnings.push({workspacePath,code:error.code||'WORKSPACE_CLEANUP_FAILED',message:String(error.message||error)});}
  }
  async function check(candidatePath,sourceCommit,details,candidate={}) {
    // accept owns this lease through publication and cancellation settlement.
    if(candidate.workspaceProtected)return checkProtected(candidatePath,sourceCommit,details,candidate);
    const protection=await workspace.protectWorkspace?.(candidatePath);
    let deferredRelease=false;
    try{return await checkProtected(candidatePath,sourceCommit,details,candidate);}
    catch(error){
      // Input invalidation wins Promise.race before the cancelled model and
      // its Stop Hook have finished. Keep the old checkout leased without
      // delaying review of the new candidate behind that cancelled response.
      if(error.reviewPending){
        deferredRelease=true;
        error.reviewPending=Promise.resolve(error.reviewPending).catch(()=>{})
          .finally(()=>protection?.release());
        void error.reviewPending.catch(()=>{});
      }
      throw error;
    }
    finally{if(!deferredRelease)await protection?.release();}
  }
  async function checkProtected(candidatePath,sourceCommit,details,candidate={}) {
    details.onRetainedWorkspace?.({workspacePath:candidatePath,sourcePath:candidatePath,role:'review-candidate'});
    // A resume that already completed its work may only be accepted or blocked;
    // repairing it would re-run the business the branch already delivered.
    const repairDisabled=details.resumeCandidate&&details.noExecutionRepair===true;
    const repair=repairDisabled?null
      :(details.repairCandidate||(repairTurn?args=>executeReviewRepair(args,{...details,sourceBaselineCommit:sourceCommit,apiProjectRoot:details.apiProjectRoot||projectRoot},repairTurn):null));
    let reviewedCommit;
    return runReviewRepairCycle({candidatePath,signal:details.signal,onPhase:details.onPhase,
      review:async(reviewAttempt,previousReview)=>{
        const currentCommit=await workspace.head?.(candidatePath);
        const review=await checkOnce(candidatePath,sourceCommit,details,{...candidate,reviewAttempt,previousReview,reviewedCommit});
        reviewedCommit=currentCommit;
        return {...review,...(details.repairDelivery?{delivery:details.repairDelivery}:{})};
      },
      repair:repair?async args=>{
        let inputPaths=reviewRequiredInputPaths(args.review);
        if(inputPaths.length&&workspace.captureReviewInputs&&workspace.materializeReviewInputs){
          // A requested repair input can be the very code being repaired.
          // Candidate code is already handed off by Git; only absent inputs
          // need a source overlay. Never copy an older main-project file over it.
          const missingAtCandidate=await missingTaskInputs(candidatePath,inputPaths);
          const missingEverywhere=await missingTaskInputs(projectRoot,missingAtCandidate);
          const classified=await classifyMissingReviewInputs(projectRoot,missingEverywhere);
          if(classified.artifactPaths.length){
            promoteReviewArtifacts(args.review,classified.artifactPaths);
            inputPaths=inputPaths.filter(file=>!classified.artifactPaths.includes(file));
            details.reviewInputExcludePaths=[...new Set([...(details.reviewInputExcludePaths||[]),...classified.artifactPaths])];
            details.onTiming?.({role:'review-input-reclassified',paths:classified.artifactPaths,status:'repair-target'});
          }
          if(classified.sourcePaths.length){
            // Absence proves neither an external dependency nor an impossible
            // repair. Let execution investigate ownership and obtain/create
            // legitimate inputs; never try to snapshot nonexistent paths.
            for(const issue of args.review.issues||[]){
              const absent=(issue.inputPaths||[]).filter(file=>classified.sourcePaths.includes(file));
              if(!absent.length)continue;
              issue.inputPaths=issue.inputPaths.filter(file=>!absent.includes(file));
              issue.problem+=`；宿主核对候选与原来源均无这些路径：${absent.join('、')}。先定位真实路径、恢复已完成上游或完成本应生成的交付；缺文件本身不证明需用户补充。独立真值不能由被评方法伪造；确无合法获取途径再提交真实尝试与恢复条件。`;
            }
            details.onTiming?.({role:'review-input-unavailable',paths:classified.sourcePaths,status:'execution-investigation'});
          }
          const recoverable=missingAtCandidate.filter(file=>!missingEverywhere.includes(file));
          const additions=recoverable.length
            ?[await workspace.captureReviewInputs(projectRoot,{paths:recoverable})]:[];
          const previous=Array.isArray(details.reviewInputs)?details.reviewInputs:[];
          const receipts=[...previous,...additions].filter((item,index,all)=>all.findIndex(other=>
            (other.manifestPath||`${other.sourceRoot||''}:${(other.paths||[]).join('|')}`)
              ===(item.manifestPath||`${item.sourceRoot||''}:${(item.paths||[]).join('|')}`))===index);
          await workspace.materializeReviewInputs(candidatePath,receipts,{register:true});
          // Callers share this array with the run receipt. Preserve that
          // identity so newly recovered dependencies survive the next boundary.
          previous.splice(0,previous.length,...receipts);
          details.reviewInputs=previous;
          details.onTiming?.({role:'review-input-handoff',paths:inputPaths,status:'completed'});
        }
        const result=await repair({...args,baseCommit:details.repairBaseCommit||sourceCommit});
        if(result?.coordinationReceipt)details.delegationReceipt=result.coordinationReceipt;
        if(Array.isArray(result?.verificationReceipt))details.verificationReceipt=result.verificationReceipt;
        if(typeof result?.output==='string'&&result.output.trim()){
          details.output=result.output;details.presentation=result.presentation;
          details.repairDelivery={output:result.output,...(result.presentation?{presentation:result.presentation}:{})};
        }
        return result;
      }:null,
      fingerprint:workspace.head?async verdict=>JSON.stringify([
        verdict.failureCategory==='verification-recovery'?null:await rejectedFileFingerprint(candidatePath,verdict)
          ??JSON.stringify([await workspace.head(candidatePath),details.output||'',details.presentation||null]),
        await verificationEvidenceFingerprint([...(details.verificationReceipt||[]),...coordinationVerificationReceipts(details.delegationReceipt)])
      ]):undefined,
      commit:()=>workspace.commitCandidateRepairs(candidatePath,{signal:details.signal})});
  }
  async function checkOnce(candidatePath, sourceCommit, { nodeId, objective, output, presentation, changedFiles, onPhase, onTiming:parentTiming, onNotification, signal, delegationReceipt, historyMessages = [], historySourceMessages = [], userGuidance = [], treeId, apiProjectRoot, treeFile, sharedContract = '', reviewInputs = [], reviewInputExcludePaths=[], executionFiles = [], reviewScopeFiles, verificationReceipt = [] }, { attempt = 0, candidateId,reviewAttempt=0,previousReview,reviewedCommit } = {}) {
    const recheck=Boolean(previousReview);
    const diagnostics=createExecutionDiagnostics({projectRoot,id:`review-${randomUUID()}`,role:'review-host',nodeId,
      enabled:process.env.TASK_TREE_DIAGNOSTICS!=='off',onError:error=>console.warn(`验收诊断写入失败（${error.code||'IO_ERROR'}）；任务继续。`)});
    const onTiming=sample=>{const entry={reviewAttempt,...sample};diagnostics.record('review/stage',entry);parentTiming?.(entry);};
    const measure=async(operation,fn)=>{const begin=performance.now();let errorCode;
      const startedAt=new Date().toISOString();
      const stage={operation,attempt,candidateId,status:'started',startedAt};
      diagnostics.record('review/stage',stage);
      onNotification?.({method:'review/stage',params:stage});
      try{return await fn();}
      catch(error){errorCode=error.code||'EXECUTION_ERROR';if(error.file)onTiming({role:'review-input-changed',operation,file:error.file,errorCode});throw error;}
      finally{const sample={role:'review-stage',operation,attempt,candidateId,startedAt,endedAt:new Date().toISOString(),durationMs:performance.now()-begin,...(errorCode?{status:'failed',errorCode}:{status:'completed'})};
        onTiming(sample);onNotification?.({method:'review/stage',params:sample});}};
    try {
    onPhase?.('checking', recheck?'正在复验修复点和受影响入口，复用已通过部分':'正在检查目标完成及整合衔接');
    let inputMaterials=null;
    // The repair handoff above already materializes newly requested sources.
    // Revalidating and overlaying every immutable source snapshot here repeats
    // handoff. Concurrent input protection still covers the complete delivery
    // and actual reads below; repair additions were materialized explicitly.
    if(!recheck&&workspace.materializeReviewInputs){
      inputMaterials=await measure('review.inputs',async()=>{
        // Only actual snapshots require an extra product/input comparison.
        // Git changes (including deletions) must survive older input overlays.
        const product=reviewInputs.some(receipt=>receipt?.manifestPath)
          ?await workspace.inspectChanges(candidatePath,sourceCommit,undefined,{signal}):{changedFiles:[]};
        try{return await workspace.materializeReviewInputs(candidatePath,reviewInputs,{excludePaths:[...reviewInputExcludePaths,...product.changedFiles]});}
        catch(error){
          if(error.code==='REVIEW_INPUT_MISSING'&&error.file){
            const classified=await classifyMissingReviewInputs(candidatePath,[error.file]);
            if(classified.artifactPaths.includes(error.file))return null;
          }
          throw error;
        }
      });
    }
    const summary = await measure(recheck?'review.repair-diff':'workspace.summarize',()=>workspace.summarize(candidatePath, recheck&&reviewedCommit||sourceCommit,{forReview:true,deferFiles:executionFiles}));
    onTiming?.({role:'review-scope',attempt,candidateId,changedFiles:summary.changedFiles,branchCount:delegationReceipt?.jobs?.length||0});
    const reviewHistory=recheck?[]:reviewUserMessages(historyMessages,objective);
    const guidance = reviewGuidanceText(userGuidance);
    const manifest = await measure(recheck?'review.coordination-refresh':'review.coordination-evidence',()=>stageCoordinationEvidence(candidatePath,delegationReceipt,{previousReview}));
    // An addressable host manifest avoids a model round spent rediscovering
    // the diff, without broadcasting source/archive bodies into every prompt.
    const reviewVerificationReceipt=[...new Map([...verificationReceipt,...coordinationVerificationReceipts(delegationReceipt)]
      .map(receipt=>[JSON.stringify([receipt.command,receipt.stdoutPath,receipt.stderrPath]),receipt])).values()];
    const candidateEvidence='.task-tree-runs/review-candidate-evidence.json';
    const executionArchive='.task-tree-runs/review-execution-archive.json';
    await measure('review.candidate-evidence',async()=>{
      await mkdir(path.join(candidatePath,'.task-tree-runs'),{recursive:true});
      if(!recheck)await writeFile(path.join(candidatePath,executionArchive),JSON.stringify({baseCommit:sourceCommit,deferredEvidence:summary.deferredEvidence||null,workerOutput:output||'',
        preMaintenanceReports:presentation?.preMaintenanceReports||[],...(presentation?{workerPresentation:presentation}:{})},null,2)+'\n');
      const inventory={changedFiles:summary.changedFiles,deferredFiles:summary.deferredEvidence?.files||[]};
      // Directory listings are navigation, not acceptance evidence. A large
      // inventory used to precede (and bury) the actual receipts, then repeat
      // almost every path in deferredFiles. Retain the lossless index once,
      // with compact locations in the entry packet the checker reads first.
      const large=Buffer.byteLength(JSON.stringify(inventory))>16*1024;
      const fileInventory=large?path.relative(candidatePath,await writeFileInventory(path.join(candidatePath,'.task-tree-runs'),inventory)).split(path.sep).join('/'):undefined;
      await writeFile(path.join(candidatePath,candidateEvidence),JSON.stringify({schema:'review-candidate/v3',
        verificationReceipt:reviewVerificationReceipt,patchPreview:summary.patchPreview||'',executionArchive,
        ...(fileInventory?{fileInventory,inventoryUsage:'完整路径索引按相关目录检索或分段读取；先使用本入口的验证回执与真实产物，不要整份载入。'}:{}),
        changedFiles:large?summarizeAppliedFiles(inventory.changedFiles):inventory.changedFiles,
        deferredFiles:large?summarizeAppliedFiles(inventory.deferredFiles):inventory.deferredFiles},null,2)+'\n');
    });
    const delivery=typeof presentation?.answer==='string'&&presentation.answer.trim()?presentation.answer:output;
    const prompt = await measure('review.prompt',async()=>buildCompletionReviewPrompt([
        recheck?'【修复复验】只核对原问题、修复影响及原证据未覆盖的核心要求；复用已通过部分。':'【功能验收】直接在当前候选工作区验证用户要求的行为。',
        `节点：${nodeId}`,
        `用户目标：${objective}`,
        await sourceContext({workerPath:candidatePath,snapshotCommit:sourceCommit}),
        ...(delivery ? [`执行者交付（仅作定位线索，仍需核对真实产物）：\n${delivery}`] : []),
        `候选差异定位：${candidateEvidence}。需要定位时读取此清单及必要的真实产物，不重复全项目扫描。清单是定位线索，不是完成证明。完整执行过程另存executionArchive，仅在当前证据矛盾时按需读取。`,
        ...(reviewVerificationReceipt.length?[`宿主实际验证定位：${JSON.stringify(reviewVerificationReceipt.map(({id,command,ok,exitCode,stdoutPath,stderrPath})=>({id,command,ok,exitCode,stdoutPath,stderrPath})))}。可直接并发读取所需真实产物与原始输出，不必先读清单再找路径；核对适用范围，仍有效就复用。`]:[]),
        ...(guidance ? [`用户运行中补充要求：\n${guidance}`] : []),
        ...(sharedContract ? [`共享接口约定：\n${sharedContract}`] : []),
        ...(manifest ? [manifest] : []),
        ...(inputMaterials?.exclusionNotice ? [inputMaterials.exclusionNotice] : []),
        ...(inputMaterials?.conflictNotice ? [inputMaterials.conflictNotice] : []),
        ...(inputMaterials?.fileCount ? ['登记的本地验收输入已恢复到原路径。'] : [])
      ].join('\n\n'),{previousReview}));
      onTiming?.({role:'review-input',attempt,candidateId,promptChars:prompt.length,promptBytes:Buffer.byteLength(prompt),
        changedFiles:summary.changedFiles.length,deferredFiles:summary.deferredEvidence?.files?.length||0});
      const inputWatch = await measure('review.dependencies.snapshot',()=>createReviewInputWatch({projectRoot,candidatePath,
        // The full original-to-current diff can contain concurrent tasks. A
        // caller-declared complete boundary replaces that ambient diff as the
        // dependency inventory; actual checker reads always join it below.
        files:reviewScopeFiles === undefined ? changedFiles ?? summary.changedFiles : [],
        ...(reviewScopeFiles === undefined ? {} : {dependencyScope:{complete:true,files:reviewScopeFiles}}),signal}));
      onTiming?.({role:'review-dependencies',attempt,candidateId,
        strategy:reviewScopeFiles === undefined ? 'conservative-project-content' : 'declared-complete-scope',
        ...(reviewScopeFiles === undefined ? {} : {reviewScopeFiles})});
      let reviewPending;
      let result;
      let review;
      let clarifiedUnknownChanges=false;
      let clarifiedMissingReviewInputs=false;
      let pendingDelta;
      const reviewStarted = performance.now();
      try {
      // Execution may move its node out of a folded file. Review follows the
      // same tree identity in the candidate registry, never the saved worker
      // location or whichever unrelated tree happens to be active.
      const reviewTreeFile=await resolveReviewTreeFile({candidatePath,sourceCommit,treeId,treeFile,nodeId});
      reviewPending = reviewTurn({
        historySourceMessages,
        completionReviewReadRoots:[projectRoot],
        cwd: candidatePath, signal:inputWatch.signal, stopHookPolicy: 'fail',
        onNotification: message=>{
          void inputWatch.observe(message).catch(()=>{});
          const p=message.params||{};
          if(message.method==='model/request-started')onTiming({role:'review-model-link',attempt,candidateId,threadId:p.threadId,turnId:p.turnId,round:p.round});
          if(message.method==='model/round-completed')onTiming?.({role:'review-model-round',attempt,candidateId,timing:p});
          if(message.method==='tool/completed')onTiming?.({role:'review-tool',attempt,candidateId,timing:p.timing});
          if(['hook/completed','hook/failed'].includes(message.method))onTiming?.({role:'review-hook',attempt,candidateId,event:p.event,reports:p.reports});
          onNotification?.(message);
        },
        // The checker must write only to its isolated candidate. The live project
        // remains the external input watched for concurrent user changes.
        environment: { ...apiTreeEnvironment(apiProjectRoot||projectRoot,treeId), TASK_TREE_PROJECT_ROOT: candidatePath, TASK_TREE_DIAGNOSTICS_ROOT:projectRoot, TASK_TREE_CONTEXT_NODE_ID: nodeId, TASK_TREE_QUALITY_MODE: 'advisory', ...(reviewTreeFile ? { TASK_TREE_CONTEXT_TREE_FILE: reviewTreeFile } : {}) },
        prompt,
        completionReview:true,
        completionReviewGuard:async submitted=>{
          if(submitted.verdict==='failed'&&!clarifiedMissingReviewInputs){
            const declaredPaths=[...new Set((submitted.issues||[]).flatMap(issue=>Array.isArray(issue?.inputPaths)?issue.inputPaths:[]))];
            if(declaredPaths.length){
              const missingAtCandidate=await missingTaskInputs(candidatePath,declaredPaths);
              const missingEverywhere=await missingTaskInputs(projectRoot,missingAtCandidate);
              if(missingEverywhere.length){
                clarifiedMissingReviewInputs=true;
                return `【验收输入路径纠正】你声明的 inputPaths 在候选和原项目中都不存在：${missingEverywhere.join('、')}。inputPaths 只能填写真实存在的来源文件或目录的精确项目相对路径；业务编号、章节名或资料简称不是路径。请核对实际文件位置后更正；若确实缺少来源资料，则从 inputPaths 移除，并在问题中说明缺少的实际资料。只纠正路径声明，不重做已完成的验收。`;
              }
            }
          }
          if(submitted.verdict!=='pass'||reviewScopeFiles!==undefined||submitted.dependencyScope?.complete===true)return;
          if(clarifiedUnknownChanges){
            const accepted=await measure('review.dependencies.delta-receipt',()=>inputWatch.confirmUnrelated(submitted.unrelatedInputChanges,pendingDelta));
            onTiming?.({role:'review-dependency-receipt',attempt,candidateId,strategy:'version-bound-unrelated',changedFiles:accepted});
            return;
          }
          const delta=await measure('review.dependencies.inspect',()=>inputWatch.inspect());
          if(delta.strategy!=='conservative-project-content'||!delta.changedFiles.length||delta.protectedChanges.length)return;
          clarifiedUnknownChanges=true;pendingDelta=delta;
          const deltaFile='.task-tree-runs/review-concurrent-inputs.json';
          await writeFile(path.join(candidatePath,deltaFile),JSON.stringify(await inputWatch.snapshotDelta(delta),null,2)+'\n');
          onTiming?.({role:'review-dependency-clarification',attempt,candidateId,changedFiles:delta.changedFiles});
          return `【验收依赖澄清，不重做已完成的检查】全项目兜底发现潜在并发变化：${delta.changedFiles.join('、')}。${deltaFile}提供新旧内容副本的路径；读取副本对比，不必重读原文件或全项目。复用真实回执，只判断这批变化是否影响本节点结论，不重复已完成测试。确知全部业务依赖可提交完整dependencyScope；不知道全集也可保持complete=false，对确认无关的变化补unrelatedInputChanges及理由。例：另一个节点的sibling.txt只记录独立事项，实际对比后提交unrelatedInputChanges:[{file:"sibling.txt",reason:"独立事项未被本任务产物、来源或验证使用，变化不影响已核对事实"}]。示例不能照抄；实际验收输入和交付文件不能据此排除，宿主只认可所示精确版本，再变仍拦截。相关、缺完整副本或无法判断的变化不排除，宿主会更新候选重验。`;
        },
        // The runner already supplies focused tree context. No forced read or
        // model-authored dependency inventory before a functional verdict.
        routingPrompt:`验收当前候选是否完成用户目标：${objective||'核对本轮实际交付'}`,
        ...(reviewHistory.length ? { messages: [...reviewHistory, { role: 'user', content: prompt }] } : {}),
        persistDialogue: false,
        forceNewThread: true, waitForCompletion: true
      });
      result = await measure('review.turn',()=>Promise.race([reviewPending,inputWatch.changed]));
      assertCompleted(result, '独立检查');
      // The native runner's output is cumulative process narration; only its
      // validated terminal payload is the verdict. Never parse the transcript
      // instead when a structured submission exists (even an invalid one).
      review = await measure('review.parse',async()=>parseCompletionReview(result.structuredOutput ?? result.output ?? result.messages?.at(-1)?.content));
      onTiming?.({role:'review-dependency-receipt',attempt,candidateId,dependencyScope:review.dependencyScope||null});
      await measure('review.dependencies.validate',()=>inputWatch.validate({dependencyScope:review.dependencyScope}));
      } catch(error) {
        onTiming?.({role:'review',attempt,candidateId,status:error.code==='REVIEW_INPUT_CHANGED'?'cancelled':'failed',
          durationMs:performance.now()-reviewStarted,timing:result?.timing||null,errorCode:error.code||''});
        if(error.code==='REVIEW_INPUT_CHANGED')error.reviewPending=Promise.resolve(reviewPending).catch(()=>{});
        throw error;
      } finally {inputWatch.close();}
      onTiming?.({ role: 'review', attempt, candidateId, timing: result.timing || null, status: result.status });
      assertCompleted(result, '独立检查');
      return review;
    } finally {await diagnostics.flush();}
  }

  async function resolve(candidatePath, files, details) {
    details.onPhase?.('merging', `正在解决 ${files.length} 个合并冲突`);
    const session=await createMergeConflictSession({cwd:candidatePath,files,objective:details.objective,
      context:`节点：${details.nodeId}\n共享接口：${details.sharedContract||'复用已有接口'}`,signal:details.signal});
    const result = await runMergeConflictWithRecovery({startTurn,session,
      objective:details.objective,context:`节点：${details.nodeId}\n共享接口：${details.sharedContract||'复用已有接口'}`,
      onRecovery:()=>details.onPhase?.('merging','受限合并只读未推进，已交回完整执行工具处理同一候选'),
      options:{cwd: candidatePath,
      environment: { ...apiTreeEnvironment(details.apiProjectRoot||projectRoot,details.treeId), TASK_TREE_PROJECT_ROOT: candidatePath, TASK_TREE_DIAGNOSTICS_ROOT:projectRoot, TASK_TREE_QUALITY_MODE: 'advisory', ...(details.treeFile ? { TASK_TREE_CONTEXT_TREE_FILE: details.treeFile } : {}) },
      signal: details.signal,
      onNotification: details.onNotification,
      forceNewThread: true,
      waitForCompletion: true
    }});
    details.onTiming?.({ role: 'resolve', timing: result.timing || null, status: result.status });
    assertCompleted(result, '独立合并');
    if(await session.completionGuard())throw Object.assign(new Error('独立合并未解决 Git 实际冲突；保留候选'),{code:'MERGE_CONFLICT_UNRESOLVED'});
    await workspace.continueIntegration(candidatePath);
  }

  return {
    sourceContext,
    // Children have already been applied, but have deliberately NOT been
    // reviewed. One final owner checks the entire node against the original
    // baseline, including shared interfaces and every branch's evidence.
    async reviewIntegrated(state, details) {
      const cleanupWarnings=[];
      // These steps run before checkOnce's diagnostics exist. Report them
      // separately so checkout time cannot masquerade as model waiting.
      const prepareStep=async(operation,fn)=>{
        const startedAt=new Date().toISOString(),start=performance.now();let errorCode;
        details.onTiming?.({role:'review-stage',operation,status:'started',startedAt});
        try{return await fn();}
        catch(error){errorCode=error.code||'EXECUTION_ERROR';throw error;}
        finally{details.onTiming?.({role:'review-stage',operation,startedAt,endedAt:new Date().toISOString(),
          durationMs:performance.now()-start,status:errorCode?'failed':'completed',...(errorCode?{errorCode}:{})});}
      };
      if(!details.reviewInputs&&state.workerPath&&workspace.captureReviewInputs)
        details={...details,reviewInputs:[await prepareStep('review.capture-inputs',()=>workspace.captureReviewInputs(state.workerPath))]};
      const candidateId=`final-${state.runId}-${Date.now()}`;
      // The checker reads its own candidate. Preparing an additional full
      // integration checkout copies the project without supplying any input.
      const current = await prepareStep('review.prepare-snapshot',()=>workspace.prepare(candidateId,{materialize:false}));
      const workerPath = await prepareStep('review.create-worker',()=>workspace.createWorker(candidateId, 'review', current.snapshotCommit));
      let accepted = false;
      let protection;
      try {
        // Ownership spans handoff, model review and publication. A lock scoped
        // only to the model call leaves both Git inventories and apply exposed.
        protection=await workspace.protectWorkspace?.(workerPath);
        if(details.resumeCandidate){
          const source=details.resumeCandidate.workspacePath;
          // Idle candidates can be cold-stored. Restore their path-owned
          // snapshot before reading Git; never substitute project HEAD.
          await workspace.restoreWorkspace?.(source);
          const protection=await workspace.protectWorkspace?.(source);
          try{
            const resumeBase=details.resumeCandidate.snapshotCommit;
            const resumeCommit=await workspace.commit(source,'Resume retained execution repairs',resumeBase);
            try{await workspace.integrate(workerPath,resumeCommit,resumeBase);}
            catch(error){
              if(error.code!=='CHERRY_PICK_CONFLICT')throw error;
              await resolve(workerPath,error.files,details);
            }
          }finally{await protection?.release();}
        }
        // Publish only after retained changes have been merged into this
        // candidate, so recovery never points at an obsolete review worktree.
        await details.onReviewCandidate?.({workspacePath:workerPath,snapshotCommit:current.snapshotCommit});
        const review = await checkProtected(workerPath, state.snapshotCommit, {...details,repairBaseCommit:current.snapshotCommit});
        // Host-only status projection uses the verified verdict; it cannot
        // change business code or turn a failed/blocked check into a pass.
        const repairs = await workspace.inspectChanges(workerPath, current.snapshotCommit,undefined,{signal:details.signal});
        await assertWorkspaceTreeFiles(workerPath,repairs.changedFiles);
        let appliedFiles = [];
        let treeChanges = [];
        if (repairs.changedFiles.length) {
          const commit = await workspace.commit(workerPath, 'final node review repairs', current.snapshotCommit);
          const receipt = await workspace.accept({ deliveryCommit:commit,
            snapshotCommit: current.snapshotCommit, changedFiles: repairs.changedFiles, signal: details.signal,
          // Repairs were verified on this exact candidate. If the related
          // repair base changed, do not silently resolve it after the final
          // check and call the new, unverified repair accepted.
          resolveConflict: async (_candidatePath,files)=>{throw Object.assign(new Error(`最终修复应用时输入已变化：${files.join(', ')}`),{code:'REVIEW_REPAIR_BASE_CHANGED'});} });
          appliedFiles = receipt.appliedFiles;
          treeChanges = receipt.treeChanges || [];
        }
        accepted = true;
        return { review, appliedFiles, treeChanges, cleanupWarnings, ...(review.delivery?{delivery:review.delivery}:{}), reviewInputs:details.reviewInputs||[] };
      } catch (error) {
        if(error.code==='REVIEW_REPAIR_BASE_CHANGED') {
          details.signal?.throwIfAborted();
          details.onTiming?.({role:'review-invalidated',phase:'repair-apply',baseline:current.snapshotCommit});
          details.onPhase?.('checking','最终修复的基线已变化，更新基线后重新检查并修复；不接受过期结果。');
          await protection?.release();
          const receipt=await this.reviewIntegrated(state,{...details,resumeCandidate:{workspacePath:workerPath,snapshotCommit:current.snapshotCommit}});
          await workspace.removeWorker(workerPath).catch(()=>{});
          await workspace.cleanup({...current,runId:candidateId}).catch(()=>{});
          return receipt;
        }
        if(error.code==='REVIEW_INPUT_CHANGED'){
          details.onTiming?.({role:'review-invalidated',file:error.file,phase:'during-review'});
          // The old candidate may contain committed execution repairs. Wait
          // for its cancelled reviewer to stop, then transfer that exact work
          // to a fresh candidate before releasing the original worktree.
          await error.reviewPending;
          await protection?.release();
          const receipt=await this.reviewIntegrated(state,{...details,resumeCandidate:{workspacePath:workerPath,snapshotCommit:current.snapshotCommit}});
          await workspace.removeWorker(workerPath).catch(()=>{});
          await workspace.cleanup({...current,runId:candidateId}).catch(()=>{});
          return receipt;
        }
        const failure = completionReviewInterruption(error);
        failure.workspacePath ||= workerPath;
        failure.retainedWorkspaces=[...(failure.retainedWorkspaces||[]),{workspacePath:workerPath,sourcePath:workerPath,role:'review-candidate'}];
        throw failure;
      } finally {
        await protection?.release();
        if (accepted) {
          await cleanupPublished(cleanupWarnings,workerPath,()=>workspace.removeWorker(workerPath));
          await cleanupPublished(cleanupWarnings,current.integrationPath,()=>workspace.cleanup({ ...current, runId:candidateId }));
        }
      }
    },
    async hasChanges(state) {
      return (await workspace.inspectChanges(state.workerPath, state.publicationCommit || state.snapshotCommit)).changedFiles.length > 0;
    },
    async refresh(state) { return workspace.refresh(state); },
    async checkpoint(state, details) {
      // Publish a recoverable partial result, not an acceptance decision. The
      // original snapshot remains the baseline for the one whole-node check.
      // Checkpoint work precedes coordinator.start, so coordinator timings
      // cannot see it. Measure its real workspace calls without a model turn.
      const timedWorkspace=new Proxy(workspace,{get(target,key,receiver){
        const value=Reflect.get(target,key,receiver);
        if(typeof value!=='function')return value;
        return async(...args)=>{
          const startedAt=new Date().toISOString(),started=performance.now();let status='completed';
          try{return await Reflect.apply(value,receiver,args);}
          catch(error){status='failed';throw error;}
          finally{details.onTiming?.({role:'delegation-workspace',operation:String(key),startedAt,
            endedAt:new Date().toISOString(),durationMs:performance.now()-started,status});}
        };
      }});
      return createDirectNodeWorkspace({projectRoot,workspace:timedWorkspace,startTurn,reviewTurn:null})
        .finish(state,{...details,status:'completed',keepWorkspace:true});
    },
    async prepare(runId,{signal}={}) {
      let state;
      try {
        signal?.throwIfAborted();
        state = await workspace.prepare(runId,{captureInputs:true,materialize:false,signal});
        signal?.throwIfAborted();
        const workerPath = await workspace.createWorker(runId, 'node', state.snapshotCommit,{signal});
        signal?.throwIfAborted();
        if(state.reviewInputs?.length&&workspace.materializeReviewInputs)
          await workspace.materializeReviewInputs(workerPath,state.reviewInputs,{register:true});
        signal?.throwIfAborted();
        return { ...state, runId, workerPath };
      } catch (error) {
        // A rejected prepare may refer to an already existing run directory.
        // Only clean storage this call actually acquired, never a prior owner.
        try{if(state)await workspace.cleanup({ ...state, runId });}
        catch(cleanupError){error.cleanupError=cleanupError.message;}
        throw error;
      }
    },
    async finish(state, details) {
      const { runId, workerPath, snapshotCommit } = state;
      // Publication advances independently of the immutable whole-goal review
      // baseline. Reapplying an already published patch overwrites/contends with
      // newer legitimate live work even when this candidate never changed it.
      const publicationCommit=state.publicationCommit || snapshotCommit;
      const cleanupWarnings=[];
      if (state.finalDelegationReceipt) {
        // The tool finished execution AND the single final review. No parent
        // continuation or second checker is needed merely to repeat a receipt.
        const receipt = state.finalDelegationReceipt;
        if (receipt.ok) await cleanupPublished(cleanupWarnings,state.workerPath,()=>this.abandon(state));
        return { status: receipt.ok ? 'completed' : receipt.status==='blocked'?'blocked':['paused','stopped'].includes(receipt.status)?'stopped':'failed',
          error: receipt.error, changedFiles: receipt.appliedFiles,
          appliedFiles: receipt.appliedFiles, review: receipt.review, cleanupWarnings,
          treeChanges: receipt.treeChanges || [],
          retainedWorkspaces:receipt.retainedWorkspaces || [],
          workspacePath: receipt.workspacePath || '' };
      }
      if (details.status !== 'completed') {
        if(workspace.captureReviewInputs)state.reviewInputs=[await workspace.captureReviewInputs(workerPath)];
        if(workspace.checkpointWorkspace)state.workspaceCheckpoint=await workspace.checkpointWorkspace(workerPath);
        return { status: details.status, changedFiles: [], appliedFiles: [], workspacePath: workerPath,
          ...(state.workspaceCheckpoint?{workspaceCheckpoint:state.workspaceCheckpoint}:{}) };
      }
      // Capture before a checkpoint/delegation can delete or reuse the worker.
      // The dependency channel is independent of Git and never stages inputs.
      if(!details.reviewInputs&&workspace.captureReviewInputs){
        state.reviewInputs=[await workspace.captureReviewInputs(workerPath)];
        details={...details,reviewInputs:state.reviewInputs};
      }
      let applied = false;
      let finalReview = null;
      try {
        details.signal?.throwIfAborted();
        details.onPhase?.('merging', '正在整合节点修改');
        const delivery=state.workerDelivery;
        if (delivery && (delivery.baseCommit !== publicationCommit || !delivery.commit)) {
          throw Object.assign(new Error('冻结交付与当前发布基线不一致，已保留原候选'),{code:'WORKER_BASELINE_MISMATCH'});
        }
        const inspected = delivery || await workspace.inspectChanges(workerPath, publicationCommit,undefined,{signal:details.signal});
        const commit = delivery?.commit ?? (inspected.changedFiles.length
          ? await workspace.commit(workerPath, `node ${details.nodeId}`, publicationCommit, {signal:details.signal}) : publicationCommit);
        if (!inspected.changedFiles.length || (!delivery && commit === publicationCommit)) {
          // Absence of a diff proves neither goal completion nor failure (a
          // read-only request may be correct). Use the same single goal checker
          // and repair-application path as integrated work, not a success shortcut.
          const receipt = reviewTurn ? await this.reviewIntegrated(state,
            {...details,delegationReceipt:state.delegationReceipt}) : {appliedFiles:[]};
          applied = true;
          cleanupWarnings.push(...(receipt.cleanupWarnings||[]));
          return { status: 'completed', changedFiles: receipt.appliedFiles, reviewInputs:details.reviewInputs||[], ...receipt,cleanupWarnings };
        }
        // commit() already pins an exact single-parent delta against this
        // publication baseline. Pass it to the existing object merge path;
        // materializing another full checkout merely to recreate that commit
        // serializes delegation behind repository size. accept() still checks
        // its parent and creates a real candidate for reviews or conflicts.
        details.signal?.throwIfAborted();
        const receipt = await workspace.accept({
          deliveryCommit:commit,
          snapshotCommit:publicationCommit, changedFiles: inspected.changedFiles,
          resolveConflict: async (candidatePath, files) => {
            try {
              await resolve(candidatePath, files, { ...details, changedFiles: inspected.changedFiles });
            } catch (error) {
              await workspace.abortIntegration(candidatePath);
              throw error;
            }
          },
          signal: details.signal,
          onInvalidated: sample => {
            details.onTiming?.({ role: 'review-invalidated', ...sample });
            details.onPhase?.('checking', `${sample.file} 在检查期间发生相关变化，正在检查新的合并候选`);
          },
          validateCandidate: reviewTurn ? async (candidatePath, liveBaseCommit, candidate) => {
            details.signal?.throwIfAborted();
            try {
              // The original baseline defines the whole goal; it must not make
              // unrelated live edits into this task's protected output files.
              const owned=delivery?.changedFiles ?? (await workspace.inspectChanges(workerPath,snapshotCommit,undefined,{signal:details.signal})).changedFiles;
              const merged=(await workspace.inspectChanges(candidatePath,liveBaseCommit,undefined,{signal:details.signal})).changedFiles;
              finalReview = await check(candidatePath, snapshotCommit, { ...details, delegationReceipt: state.delegationReceipt,
                changedFiles:[...new Set([...owned,...merged])] }, candidate);
            } catch (error) {
              if (details.signal?.aborted) throw error;
              if (error.code==='REVIEW_INPUT_CHANGED') throw error;
              throw completionReviewInterruption(error);
            }
            details.signal?.throwIfAborted();
          } : undefined
        });
        applied = true;
        state.publicationCommit=commit;
        return { status: 'completed', changedFiles: [...new Set([...inspected.changedFiles, ...receipt.appliedFiles])], appliedFiles: receipt.appliedFiles, treeChanges: receipt.treeChanges || [], review: finalReview, cleanupWarnings, ...(finalReview?.delivery?{delivery:finalReview.delivery}:{}), reviewInputs:details.reviewInputs||[] };
      } catch (error) {
        // A candidate that lost a file the tree still references is a review
        // interruption, not a raw filesystem error: callers must see which
        // reference broke and keep the candidate for repair.
        if(!error.review&&error.code==='TREE_REFERENCE_MISSING')error=completionReviewInterruption(error);
        error.workspacePath ||= workerPath;
        error.retainedWorkspaces=[...(error.retainedWorkspaces||[]),
          {workspacePath:workerPath,role:'execution-worker'},
          ...(state.integrationPath?[{workspacePath:state.integrationPath,role:'retained-integration'}]:[])];
        throw error;
      } finally {
        if (applied && !details.keepWorkspace) {
          await cleanupPublished(cleanupWarnings,workerPath,()=>workspace.removeWorker(workerPath));
          await cleanupPublished(cleanupWarnings,state.integrationPath,()=>workspace.cleanup({ ...state, runId }));
        }
      }
    },
    async abandon(state) {
      await workspace.removeWorker(state.workerPath);
      await workspace.cleanup(state);
    }
  };
}
