import {VERIFICATION_COMMANDS_SCHEMA} from './worker-verification.js';
// Read-only evaluation hands defects back to execution; it never edits delivery.
// Hook/global-method loading remains the normal runtime lifecycle.
import {executionErrorDetails,isExecutionBlocked} from './execution-error.js';
import {providerFailureKind} from './provider-circuit.js';
import {BLOCKER_GUIDANCE,SERVICE_RECOVERY_GUIDANCE} from './delivery-guidance.js';
export const WORKER_RESULT_SCHEMA={type:'object',additionalProperties:false,required:['event','evidence'],properties:{
  verificationCommands:VERIFICATION_COMMANDS_SCHEMA,
  event:{type:'string',enum:['completed','blocked']},evidence:{type:'string',minLength:1},
  peerRequests:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['toTaskId','question'],properties:{toTaskId:{type:'string'},question:{type:'string'},why:{type:'string'},expect:{type:'string'}}}}
}};
export const COMPLETION_REVIEW_TOOL = {type:'function',function:{
  name:'completion_review_submit',
  description:'只读验收后单独调用。可复现的核心交付缺陷用failed及具体issues；必要外部条件不可用、无法判定产物时用blocked，保留候选，不派猜测性修复；仅有非关键建议用pass及advisories。不得自行修改产物或把未要求的完备性当阻断。',
  parameters:{type:'object',additionalProperties:false,required:['verdict','reason','evidence'],properties:{
    verdict:{type:'string',enum:['pass','failed','blocked']},reason:{type:'string',minLength:1,description:'面向用户的最终报告，最多150字：只写结果、影响目标的关键问题和必要下一步。不得粘贴日志、错误码、进程ID、路径清单、逐步取证过程；详细依据放evidence，根因细节放rootCause。不得省略未完成或验证范围。'},
    blockedBy:{type:'string',enum:['review-capability','external-prerequisite'],description:'仅verdict=blocked时填写；pass/failed不使用此路由字段。阻碍归属：验收命令/沙箱/回执读取能力不足用review-capability；业务必需的授权、真实输入或外部服务不可用用external-prerequisite。前者仅补决定性验证，不派业务改造。'},
    goalSatisfied:{type:'boolean',description:'仅在实际证据确认用户核心效果及明确交付均已达到时为true；未验证、外部受阻或核心错误时为false。可选建议不改变此事实。'},
    issues:{type:'array',items:{type:'object',additionalProperties:false,required:['id','problem'],properties:{id:{type:'string',minLength:1},problem:{type:'string',minLength:1},blocking:{type:'boolean',description:'该问题是否实质阻断用户核心效果；false只作建议，不派返修。'},files:{type:'array',items:{type:'string',minLength:1}},inputPaths:{type:'array',items:{type:'string',minLength:1},description:'仅当阻断来自未交接的现存来源资料时填写精确项目相对路径（文件或必要子目录）；宿主会核实来源并自动快照交接。不要填候选产物、TODO/证据记录、凭据或推测路径。路径未知时留空。'},acceptanceCriteria:{type:'string',minLength:1}}},description:'仅列出会实质阻断用户核心目标的问题；failed至少列一项及其文件、精确缺失输入（若有）和复验依据。'},
    advisories:{type:'array',items:{type:'object',additionalProperties:false,required:['id','problem'],properties:{id:{type:'string',minLength:1},problem:{type:'string',minLength:1},files:{type:'array',items:{type:'string',minLength:1}}}},description:'不影响目标完成的可选改进、非关键遗漏或轻微树/记录差异。仅有建议时verdict必须为pass。'},
    evidence:{type:'array',minItems:1,maxItems:3,items:{type:'string'}},rootCause:{type:'string'},caseStudy:{type:'string'},
    dependencyScope:{type:'object',additionalProperties:false,required:['complete','files'],description:'本次判定全部实际依赖的项目相对文件或目录（不使用通配符）。确知全集才声明complete=true，包含测试、脚本和数据的传递依赖，不是只列输出；不确定则complete=false、files为空数组，宿主保守检查。宿主始终保护交付文件和实际读取文件。',properties:{complete:{type:'boolean'},files:{type:'array',items:{type:'string',minLength:1}}}},
    unrelatedInputChanges:{type:'array',description:'仅宿主给出并发变化清单时使用：实际核对后，逐项说明为何该变化与本节点结论无关；不必冒称知道全项目依赖。宿主只认可当次内容版本，且不排除实际读取或交付文件。',items:{type:'object',additionalProperties:false,required:['file','reason'],properties:{file:{type:'string',minLength:1},reason:{type:'string',minLength:1}}}},
    sources:{type:'array',maxItems:3,items:{type:'object',required:['url','finding'],properties:{url:{type:'string'},finding:{type:'string'}}}},solution:{type:'string'},
    treeState:{type:'object',additionalProperties:false,required:['status','reason'],properties:{status:{type:'string',enum:['consistent','minor_drift']},reason:{type:'string',minLength:1}},description:'只读核对实际节点与产物。会使核心目标无法成立的不一致列为阻断；不影响目标的轻微记录差异用minor_drift和advisories，不因此退回完整任务。'}
  }}
}};

// `complete` is a claim about the entire dependency boundary, not merely a
// boolean decoration. An empty complete boundary would make the watcher ignore
// every project input, so reject it at final-result submission while the same
// read-only review session can correct its own receipt.
export function validateCompletionReviewDependencyScope(review) {
  const scope=review?.dependencyScope;
  if(!scope)return;
  if(scope.complete===true&&(!Array.isArray(scope.files)||scope.files.length===0))
    throw Object.assign(new TypeError('dependencyScope.complete=true 时 files 必须列出至少一个实际项目内依赖；范围未知请提交 complete=false 和空 files'),{argumentPath:'arguments.dependencyScope'});
}

// A handoff narrative is unfinished checking, never a product verdict. Keep
// the same read-only owner and receipts so it can finish the actual finding.
export function unfinalizedReviewFeedback(output) {
  const text = String(output || '').trim();
  if (!text || !/(?:仍未解决|尚未解决)/.test(text)
    || !/(?:执行者工作已结束|结果待宿主整合验收|待宿主整合验收)/.test(text)) return null;
  return '你仍是当前只读验收者，交接旁白不是最终判定。复用已有真实取证继续核查缺口，不从头重查；核心目标已满足则提交pass，实际缺陷给出具体issues，必要外部条件仅作待执行者调查的blocked观察。继续使用现有只读工具，完成后调用completion_review_submit；不要修改业务产物或把格式问题当业务失败。';
}

export function buildCompletionReviewPrompt(context, {previousReview}={}) {
  return [context,
    ...(previousReview?[`上次定位（定向复验）：${JSON.stringify({issues:previousReview.issues||[],evidence:previousReview.evidence||[],advisories:previousReview.advisories||[],repairDelta:previousReview.repairDelta,
      ...(previousReview.dependencyScope?{dependencyScope:previousReview.dependencyScope}:{})})}。历史定位不是当前完成证明；依赖范围按本次实际修改及读取核对，不能盲用旧范围。只复验修复点及受影响的核心要求，复用仍有效证据，不从头重验。`]:[]),
    previousReview?'你是只读修复复验者。以原问题及本次真实修复差异为范围，检查修复是否奏效及是否破坏相关入口；原证据未覆盖的核心要求仍需核对。已验证的分支、历史过程、全量目标覆盖不另起一遍审计。'
      :'你是只读验收者。只判断用户当前要求的核心目标和明确交付。最终检查关注用户入口和跨分支衔接，不逐支重审；软件行为改动只验证相关行为，树和说明任务只核对必需内容。',
    '用户要求解释、研究或把知识写入树时，核对节点是否给出所问问题的实际答案、机制、理由与必要边界；报告文件存在、阅读清单或“已讲清/已交付”不能替代答案。复用同一轮实际产物检查，不加一轮检查或总结调用，也不强制无关节点填齐模板。',
    '优先复用已有且仍有效的测试和取证，只补决定性证据缺口。先看精简清单和真实产物，已有适用verificationReceipt就复用；仅缺证据时用本轮实际提供的工具补验，独立读取或命令并发。不重复全套测试，不为版本、哈希、依赖清单、案例或可选附件额外取证；不要求必须由你再跑一次。',
    '用户核心目标未完成或真实功能缺陷才failed，一次给具体issues、文件及最小复验条件。非关键遗漏不改变结果用途时，判pass并写advisories。只读检查，不修改产物，不自行增加功能、文献数量、覆盖率或完备性要求。',
    '目的与假设必须核对，不受“非关键遗漏”豁免：执行者的做法是否服务用户核心结果；是否落到具体实现与能区分对错的证据（实际文件、行为、命令结果），而不是“应该可以/大概”；关键假设是否真的被验证，而不是默认成立；是否为了工程省事改写目标、跳过决定性验证或把未验证推断当结论。这些属于实质问题，应判failed并给出最小复验条件；反之不要因为方法不同就要求重做。同时核对节点记录与实际产物一致，记录中的判断不能只是汇报口径。',
    '现存来源未交接时，inputPaths只填精确项目相对路径。缺可生成的产物或可取得的资料交回执行者；必要外部条件确实不可得才blocked并标blockedBy=external-prerequisite；验收工具或环境缺能力则blockedBy=review-capability，只补对应验证，不派业务改造。未知不报通过。',
    SERVICE_RECOVERY_GUIDANCE,
    '完成后单独调用 completion_review_submit，只需短判定与最多3条证据；未要求的字段不填。'
  ].join('\n\n');
}

// Only concrete reviewer findings or host-recorded maintenance codes can own a
// repair. A reason, optional advice or missing verdict is never a repair task.
export function reviewRepairIssues(review) {
  if(review?.verdict==='blocked')throw new Error('外部阻碍不是可执行修复问题');
  if(review?.issues?.length)return review.issues;
  if(review?.failureCategory==='task-tree-maintenance'&&review.maintenanceIssues?.length)
    return review.maintenanceIssues.map(code=>({id:code,problem:`宿主维护检查未完成：${code}`,acceptanceCriteria:`消除该维护码并由原维护检查验证：${code}`}));
  throw new Error('返修必须提供具体可执行问题，不能从失败原因或建议生成任务');
}

export function buildReviewRepairPrompt({objective,review,attempt}) {
  return [
    '【执行阶段修复回交】你是前一阶段的原执行者，不是验收者。复用当前候选已有成果，只修复下列实际问题，不重新下载或提取已成功内容，不擅自改变目标。先修用户不能得到原效果的首个原因，并用原入口输入验证；不要把补报告、换措辞或增加建议当成主问题解决。advisories不是本次返修任务，除非与核心修复不可分，不顺手扩张它们。若问题实际依赖尚未取得的授权、真人输入或不可用服务，先核对是否有新的具体可执行线索；无新输入也先评估目标影响和合法等价办法，不重跑相同调查或伪造成功。',
    '结束时调用 structured_result_submit：event=completed 仅表示本次问题已修复并有验证证据，不代表独立验收通过；问题仍因外部条件受阻时 event=blocked，evidence 写已核实事实、保留成果与具体恢复条件。新增资料或修改文档本身不代表原问题已解决。',
    BLOCKER_GUIDANCE,
    ...(review.failureCategory==='verification-recovery'?['本次仅恢复验收证据：先找已有实际命令回执，缺少才在原执行环境验证。将必要命令通过verificationCommands交给宿主，保证原始输出可读取；不得为绕过验收工具故障修改正确业务、放宽断言或重做已完成目标。']:[]),
    ...(review.repairStatus==='no-progress'?[`宿主实测本次产物没有新增有效结果：${review.rootCause} ${review.solution} 先核对为何上次工具未落地产物、修改对象错误或又回到旧版本；不能只改报告或重放同一路线。`]:[]),
    '已知本地复验命令可在最终structured_result_submit的verificationCommands中提交，宿主在本会话结束前运行，失败留在当前会话修复；只提交没有刚执行过的必要命令，不放付费实验或外部副作用。未知入口先查清，不用猜测命令替代真实验证。',
    `用户目标：${objective || ''}`,
    `第 ${attempt} 次回交；验收问题：${JSON.stringify(reviewRepairIssues(review))}`,
    ...(review.issues?.some(issue=>issue.parentAcceptanceReference)?['parentAcceptanceReference 是父级整合复验参考；保留其中涉及本模块的接口与约束，当前完成条件是本子范围的 acceptanceCriteria，不接手兄弟修复或父级全部待办。']:[]),
    ...(review.repairHistory?.length?[`此前针对同一目标缺口的实际返修（完整回执已保留，按需读取）：${JSON.stringify(review.repairHistory.slice(-3).map(item=>({attempt:item.attempt,changed:item.changed,output:item.output.slice(-1200)})))}。文件有变化不等于功能进步；复用已成功部分，不重复失败路线。${review.repeatedGoalFailures>=2?'同一难点已经反复失败：先定位原因，再按不同可检验解法重构；存在两个独立难点时必须用已有分工工具并行攻克，不能一个人继续硬扛或只补报告。':'根据上次失败换一种针对根因的办法。'}`]:[]),
    '验收报告 unittest/pytest/npm test/测试命令失败时，先区分真实断言失败与验收环境的只读、缓存、回环通信或依赖限制；环境限制不能靠修改业务代码或削弱测试来掩盖。仅对实际行为缺陷定位首个失败、修复原实现或测试夹具，复验该缺陷原入口及受影响回归并提交实际退出码；影响共享基础设施或无法界定影响范围时才跑统一测试，不因原报告引用全套测试就默认全量复跑；不要由验收者修改。若有两项以上独立且非微小的修复成果，主动分 Agent 并发；独立读取与命令批量并发，真实依赖才串行。修后运行相关验证、更新必要节点并报告真实证据。不要自称验收通过，宿主将交给只读验收者重新判定。'
  ].join('\n\n');
}

export function parseCompletionReview(output) {
  let result;
  const text = String(output || '').trim();
  // Some gateways wrap the final structured reply in one Markdown fence.
  // Unwrap only a whole-message JSON fence; never fish a pass from narration,
  // multiple objects, partial streams or a conflicting trailing statement.
  const fence = text.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  try { result = JSON.parse(fence ? fence[1] : text); } catch {}
  // Respect explicit semantic declarations, never infer severity from keywords.
  // A positive goal claim alone cannot override a blocking defect, a runtime
  // interruption, missing evidence or an unknown goal.
  if(Array.isArray(result?.issues)&&result.issues.some(issue=>issue?.blocking===false)){
    const optional=result.issues.filter(issue=>issue?.blocking===false);
    result.issues=result.issues.filter(issue=>issue?.blocking!==false);
    if(result.advisories===undefined||Array.isArray(result.advisories)){
      result.advisories=[...(result.advisories||[]),...optional.map(({blocking,...issue})=>issue)];
      if(result.verdict==='failed'&&result.goalSatisfied===true&&result.issues.length===0
        &&typeof result.reason==='string'&&result.reason.trim()
        &&Array.isArray(result.evidence)&&result.evidence.length>0&&result.evidence.every(item=>typeof item==='string'&&item.trim())
        &&(!result.failureCategory||result.failureCategory==='product-rejected')&&!result.maintenanceIssues?.length)
        {result.verdict='pass';result.reason=`核心目标已核实；非阻断建议：${result.reason}`;}
    }
  }
  const validFindings=findings=>findings===undefined||Array.isArray(findings)&&findings.every(issue=>issue&&typeof issue.id==='string'&&issue.id.trim()&&typeof issue.problem==='string'&&issue.problem.trim()&&(issue.files===undefined||Array.isArray(issue.files)&&issue.files.every(file=>typeof file==='string'&&file.trim()))&&(issue.inputPaths===undefined||Array.isArray(issue.inputPaths)&&issue.inputPaths.every(file=>typeof file==='string'&&file.trim()))&&(issue.acceptanceCriteria===undefined||typeof issue.acceptanceCriteria==='string'&&issue.acceptanceCriteria.trim()));
  // blockedBy routes recovery only. Some structured-output gateways populate
  // every optional enum, including on a fully evidenced pass. It is not a
  // second verdict and must not buy another evidence/review model round.
  if(result&&['pass','failed'].includes(result.verdict))delete result.blockedBy;
  let invalid;
  if(!result||!['pass','failed','blocked'].includes(result.verdict))invalid='verdict必须为pass、failed或blocked';
  else if(typeof result.reason!=='string'||!result.reason.trim())invalid='reason必须说明实际判定';
  else if(!validFindings(result.issues))invalid='issues需要具体id、problem及有效文件路径';
  else if(!validFindings(result.advisories))invalid='advisories需要具体id和problem';
  else if(['pass','blocked'].includes(result.verdict)&&result.issues?.length)invalid=`${result.verdict}不能同时携带阻断issues；真实缺陷用failed，非阻断建议放advisories`;
  else if(result.verdict==='failed'&&!result.issues?.length&&result.failureCategory!=='review-format')invalid='failed必须提供具体issues，不因未知或可选建议退回业务';
  else if(result.verdict==='pass'&&result.goalSatisfied===false)invalid='pass与goalSatisfied=false矛盾；目标未达到时不能通过';
  else if(result.blockedBy!==undefined&&!['review-capability','external-prerequisite'].includes(result.blockedBy))invalid='blockedBy必须是review-capability或external-prerequisite';
  if (invalid) {
    const error = new Error(`检查判定无效：${invalid}。只纠正该字段，保留已有取证，不重做任务。`);
    error.code = 'COMPLETION_REVIEW_FAILED';
    error.failureCategory='review-format';
    error.review = { verdict: 'failed',failureCategory:'review-format', reason: error.message, rawOutput:text, rootCause: '检查未提交有效的实质判定，不能据此修改产物', caseStudy: '最终回复无法解析为单个有效判定', sources: [], solution: '保留已有取证，由当前检查会话补齐判定，不交回执行者猜测修改' };
    throw error;
  }
  validateCompletionReviewDependencyScope(result);
  return result;
}

export function completionReviewFailure(review) {
  if(review.verdict==='blocked')review={...review,failureCategory:review.blockedBy==='review-capability'?'review-capability':'review-blocked',rootCause:review.rootCause||(review.blockedBy==='review-capability'?'验收能力或验证证据交接未恢复；不能认定业务产物错误':'必要外部条件不可用，当前证据不足以判定核心交付'),solution:review.solution||'保留当前候选及已完成证据；按所述恢复条件续接验收，不修改业务产物来掩盖外部阻碍。'};
  if(review.verdict==='blocked')return Object.assign(new Error(`待补充必要条件：${review.reason}\n继续条件：${review.solution}`),{
    code:'COMPLETION_REVIEW_FAILED',failureCategory:review.failureCategory,stage:review.stage||'final-review',review
  });
  const titles = {'task-tree-maintenance':'任务树维护未完成','hook-blocked':'Hook 阻塞',
    'hook-execution':'Hook 执行异常','model-response-timeout':'模型响应超时',
    'model-gateway':'模型网关请求失败','model-context':'模型上下文交接异常',
    'model-quota':'模型账户额度不足，验收中断','model-authentication':'模型账户鉴权失败，验收中断',
    'workspace-storage':'工作区存储不足，验收中断','workspace-unavailable':'工作区目录不可用，验收中断',
    'review-format':'最终检查未提交有效判定','review-interrupted':'最后检查执行中断','review-blocked':'必要外部条件未就绪，验收受阻'};
  const interruption = Boolean(titles[review.failureCategory]);
  const error = new Error(interruption ? [
    `${titles[review.failureCategory]}：${review.reason}`,
    `发生环节：${review.stage || 'final-review'} · 原始错误码：${review.causeCode || '未提供'}`,
    ...(review.maintenanceIssues?.length ? [`维护问题码：${review.maintenanceIssues.join('、')}`] : []),
    ...(review.nonMaintenanceBlockers?.length ? [`阻塞来源：${review.nonMaintenanceBlockers.join('、')}`] : []),
    `根因：${review.rootCause || '未确认'}`,
    `原始原因：${(review.evidence || []).join('\n')}`,
    `处理方式：${review.solution || '保留候选与原始诊断，不标记任务成功'}`
  ].join('\n') : [
    `验收发现阻断目标的问题：${review.reason}`,
    ...(review.issues?.length?['需要修复：',...review.issues.map(issue=>`- ${issue.problem}${issue.files?.length?`（${issue.files.join('、')}）`:''}`)]:[]),
    ...(review.rootCause?.trim()?[`根因：${review.rootCause.trim()}`]:[]),
    ...(review.caseStudy?.trim()?[`复现：${review.caseStudy.trim()}`]:[]),
    ...(review.sources?.length?[`参考：${review.sources.map(source=>typeof source==='string'?source:`${source.url||''}${source.finding?`（${source.finding}）`:''}`).filter(Boolean).join('；')}`]:[]),
    ...(review.solution?.trim()?[`处理建议：${review.solution.trim()}`]:[]),
    ...(review.evidence?.length?[`证据：${review.evidence.slice(-3).join('；')}`]:[]),
    '候选成果已保留；仅需修复上述问题并复验，不重做已完成部分。'
  ].join('\n'));
  error.code = 'COMPLETION_REVIEW_FAILED';
  error.failureCategory = review.failureCategory || 'product-rejected';
  error.stage = review.stage || 'final-review';
  error.review = review;
  return error;
}

export function completionReviewInterruption(cause) {
  if (cause.code === 'COMPLETION_REVIEW_FAILED') return cause;
  if (isExecutionBlocked(cause)) return cause;
  if(cause.code==='REVIEW_SANDBOX_UNAVAILABLE')return completionReviewFailure({verdict:'blocked',blockedBy:'review-capability',
    reason:cause.message,evidence:[cause.message],causeCode:cause.code,
    solution:'保留当前候选；复用原执行环境验证回执，恢复所缺验收能力后定向续验，不派业务改造。'});
  const failureCode=cause.code==='HOOK_EXECUTION_FAILED'
    ? cause.causeCode || cause.cause?.code || cause.code : cause.code;
  const providerKind=cause.providerFailureKind||providerFailureKind(Number(cause.httpStatus
    ||cause.message?.match(/HTTP\s+(\d{3})/)?.[1]),cause.message);
  const postflight = cause.code === 'STOP_HOOK_BLOCKED';
  const maintenance = postflight && cause.maintenanceOnly === true;
  const category = providerKind==='quota'?'model-quota':providerKind==='authentication'?'model-authentication'
    : maintenance ? 'task-tree-maintenance' : postflight ? 'hook-blocked'
    : cause.code === 'ENOSPC' ? 'workspace-storage'
    : failureCode === 'WORKSPACE_DIRECTORY_MISSING' ? 'workspace-unavailable'
    : cause.code === 'HOOK_EXECUTION_FAILED' ? 'hook-execution'
    : ['MODEL_HEADERS_TIMEOUT','MODEL_STREAM_IDLE_TIMEOUT','MODEL_UPSTREAM_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(cause.code) ? 'model-response-timeout'
    : ['MODEL_REQUEST_EXHAUSTED','MODEL_STREAM_INCOMPLETE','MODEL_STREAM_REQUEST_FAILED'].includes(cause.code) ? 'model-gateway'
    : ['MODEL_CONTEXT_CAPACITY','MODEL_CONTEXT_REJECTED'].includes(cause.code) ? 'model-context'
    : cause.code === 'TREE_REFERENCE_MISSING' ? 'tree-reference' : 'review-interrupted';
  const reason = maintenance
    ? `最后检查未完成：维护 Hook 仍有未闭环事项（${(cause.maintenanceIssues || []).join('、') || '维护状态待处理'}）`
    : postflight ? `最后检查未完成：非维护 Hook 阻塞（${(cause.nonMaintenanceBlockers || []).join('、') || 'Hook 拒绝或策略阻塞'}）`
    : `最后检查未完成：${cause.message}`;
  const error = completionReviewFailure({ verdict: 'failed', reason,
    failureCategory:category, causeCode:failureCode || '', stage:cause.stage || (postflight?'postflight':'final-review'),
    ...(cause.workspacePath?{workspacePath:cause.workspacePath}:{}),
    ...(cause.hookSource?{hookSource:cause.hookSource}:{}),
    ...(cause.hookEvent?{hookEvent:cause.hookEvent}:{}),
    ...(cause.maintenanceIssues ? {maintenanceIssues:cause.maintenanceIssues} : {}),
    ...(cause.nonMaintenanceBlockers ? {nonMaintenanceBlockers:cause.nonMaintenanceBlockers} : {}),
    ...(cause.hookReports ? {hookReports:cause.hookReports} : {}),
    evidence: [cause.cause?.message || cause.message], rootCause: providerKind==='quota'
      ? '模型网关明确拒绝账户额度或本次请求费用预扣；这是账户问题，不是成果验收不合格，也不是 Git 合并冲突'
      : providerKind==='authentication'?'模型网关拒绝当前账户凭据；没有得到有效验收判定，不能据此判定产物错误':maintenance
      ? '收尾 Hook 检测到任务树维护欠项；产物判定与维护状态是两件事，不能据此认定产物错误或 API 故障'
      : postflight ? '收尾 Hook 被非维护策略阻塞；不是任务树欠项或产物验收失败的证明'
      : category==='workspace-storage' ? '工作区磁盘空间或 inode 不足，执行未完成；不能据此判定候选产物错误'
      : category==='workspace-unavailable' ? '执行时候选工作区目录不存在，无法在原候选上完成验收；不是模型网关或 shell 未安装，也不能据此判定产物错误'
      : category==='hook-execution' ? 'Hook 命令或返回协议执行失败；按 Hook 来源排查，不归因产物或模型网关'
      : category==='model-response-timeout' ? '模型请求等待响应头或流数据超时；本次没有完成最终验收，不证明产物错误'
      : category==='tree-reference' ? cause.message
      : '检查执行中断；底层根因未确认，不能据此认定产物错误或上游故障',
    caseStudy: postflight
      ? `检查候选未获最终验收，已整合成果不因此回滚；阻塞分类为${maintenance ? '维护欠项' : '非维护 Hook'}：${cause.message}`
      : `检查候选未获最终验收，已整合成果不因此回滚；最后检查边界返回错误：${cause.message}`,
    sources: [], solution: providerKind
      ? '已完成分支与候选成果保留，验收待继续；处理账户额度或凭据后续接验收，不重新执行已完成任务，也不循环切换同一账户的网关地址。'
      : maintenance
      ? '保留候选产物，退回执行阶段按具体维护码更新任务树、步骤证据或 flow 后重新只读验收。'
      : postflight
        ? '保留候选产物，单独检查被阻塞的 Hook 及其策略/权限；不要把普通 Hook 阻塞包装成 TREE_NOT_UPDATED。'
        : category==='workspace-storage' ? '候选成果已保留。确认存储空间恢复后复用原工作区与已完成分支续接，不重跑整个业务。'
        : category==='workspace-unavailable' ? '保留候选与归档，核对备用回执并恢复工作区目录后续接；不要重新提取已有成果。'
        : category==='tree-reference' ? '候选成果已保留。更新报错所指的树注册入口或 SubtreeFile，或恢复被引用的树文件，再续接验收；不重新执行已完成任务。'
        : '保留候选产物，按原始错误定位请求、工具或 Hook 的首次失败；修复实际故障后从保留结果续接，不为填写资料调查重复执行业务' });
  error.cause = cause;
  if(cause.workspacePath)error.workspacePath=cause.workspacePath;
  if(cause.retainedWorkspaces)error.retainedWorkspaces=cause.retainedWorkspaces;
  Object.assign(error, executionErrorDetails(cause), {code:'COMPLETION_REVIEW_FAILED',failureCategory:category,stage:error.review.stage});
  return error;
}
