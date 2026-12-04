import {spawn} from 'node:child_process';
import {rgPath} from '@vscode/ripgrep';
import {mkdtemp,realpath,rm,access,lstat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {COMMAND_EXIT_WAIT_PROPERTY,createCommandSessions} from './command-sessions.js';
import {createLinuxReviewSandbox} from './linux-review-sandbox.js';
import {copyReviewWorkspace} from './review-workspace-copy.js';

// This is a host-owned capability list, not an MCP readOnlyHint supplied by an
// arbitrary connector. Unknown tools fail closed. Shell, downloads, tree writes,
// and even command_session are excluded: a review gets its own sandbox sessions.
const READ_TOOLS=new Set(['read_file','view_image','skills_list','skills_read','web_search','web_search_batch','fetch_url','global_config_status',
  'task_tree_session','task_tree_focus','task_tree_node','task_tree_read','task_tree_flow_status','task_tree_check_compact']);
export const isCompletionReviewReadTool=tool=>READ_TOOLS.has(tool.function?.name);
// One credential authority consumed by native reads and the OS sandbox. Keep
// expressions POSIX-compatible; SB has no /i flag, so compile explicit case
// pairs there. Copies in a candidate get the same rules as the real home.
const CREDENTIAL_POLICY=[
  {pattern:'(^|/)([.]env([.][^/]*)?|auth[.]json|[^/]*credentials[^/]*|client[_-]?secrets?([.][^/]*)?|id_(rsa|ed25519|ecdsa|dsa)|[.](netrc|npmrc|pypirc|git-credentials|bash_history|zsh_history))$'},
  {pattern:'(^|/)([.]ssh|[.]aws|[.]azure|[.]kube|[.]workbuddy-ai|[.]config/gcloud|Library/Keychains)(/|$)'},
  // .codex also contains legitimate installed Skills and managed worktrees;
  // source scoping protects its other files, while credential/history locations
  // remain forbidden even when an enclosing project root is granted.
  {pattern:'(^|/)[.]codex/(config[.]toml|history[.]jsonl|sessions|archived_sessions)(/|$)'}
];
const policyRegexes=CREDENTIAL_POLICY.map(rule=>({...rule,regex:new RegExp(rule.pattern,'i')}));
const sandboxCaseInsensitive=pattern=>pattern.replace(/[a-z]/gi,letter=>`[${letter.toLowerCase()}${letter.toUpperCase()}]`);
const isWithin=(file,root)=>file===root||file.startsWith(root+path.sep);
export async function assertCompletionReviewReadPath(cwd,requested,{receiptPaths=[],readRoots=[]}={}){
  const resolved=await realpath(path.resolve(cwd,requested));
  // Large verifier outputs are archived by the host, never by the candidate.
  // Permit only this turn's exact generated receipt files, not all of .codex.
  const receipt=receiptPaths.includes(resolved)&&/(?:^|\/)task-tree-tool-output\/(?:command-[^/]+\/(?:receipt[.]json|stdout[.]txt|stderr[.]txt)|page-[^/]+\/(?:receipt[.]json|content[.]txt|links[.]json))$/.test(resolved);
  if(policyRegexes.some(rule=>rule.regex.test(resolved)))
    throw Object.assign(new Error('只读验收禁止读取凭据路径或其符号链接'),{code:'REVIEW_CREDENTIAL_READ_DENIED'});
  if(receipt)return;
  const roots=await Promise.all([cwd,...readRoots].map(root=>realpath(root)));
  if(!roots.some(root=>isWithin(resolved,root)))
    throw Object.assign(new Error('只读验收仅能读取候选、宿主授权源码来源和本轮精确回执'),{code:'REVIEW_READ_OUT_OF_SCOPE'});
}
const tool=(name,description,properties,required)=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
export const COMPLETION_REVIEW_READONLY_TOOLS=[
  tool('completion_review_verify','Independently verify candidate. Explicitly choose testWorkspace for every command: false reads or computes existing evidence in a read-only sandbox (Linux creates a filtered snapshot); true creates a disposable writable candidate copy with loopback networking for builds, tests that write files, or browser servers. Prefer false for JSON/report inspection, hashes, statistics and read-only assertions. Keep dependent steps together and use relative project paths. Other source directories are NOT automatically copied or mounted. Prefer native read_file for source inspection. If a command needs source inputs, list their exact absolute files/directories in sourcePaths, e.g. {command:"cat /project/docs/receipt.json",sourcePaths:["/project/docs/receipt.json"],testWorkspace:false}; select only required inputs. Real candidate/source files and credentials stay protected. Do not repair the copy to pass verification. Unsupported sandbox fails closed.',
    {command:{type:'string',minLength:1},yieldMs:{type:'integer',minimum:0,maximum:30000},testWorkspace:{type:'boolean',description:'Choose false for read-only evidence checks (Linux uses a filtered snapshot); choose true when tests/builds write project files or start a loopback service in an isolated copy.'},sourcePaths:{type:'array',items:{type:'string',minLength:1},description:'Exact authorized source files/directories needed by this command. Omit for candidate-only checks; never include the whole project just to read one receipt.'}},['command','testWorkspace']),
  tool('completion_review_session','Control only a command started by completion_review_verify. Use wait with untilExit:true for the final test result, or plain wait to inspect intermediate output. Both wake on exit, guidance, cancellation or a host diagnostic checkpoint; omit waitMs. A diagnostic keeps the command alive: inspect process/subprocess state or output files before repeating. poll is for timed diagnosis; stop ends this verification command. Running is not success.',
    {sessionId:{type:'string'},action:{type:'string',enum:['poll','wait','stop']},untilExit:COMMAND_EXIT_WAIT_PROPERTY,waitMs:{type:'integer',minimum:0,maximum:30000}},['sessionId','action'])
];
// Informational turns need command-shaped observations without becoming an
// implementation task. The host forces original-candidate read-only mode;
// this tool never infers safety by parsing arbitrary shell text.
export const INFORMATION_INSPECTION_TOOLS=[
  tool('inspect_command','只读查询当前状态或计算已有资料；系统禁止写文件及外部网络。仅问答优先此工具，取得证据后可直接用task_tree_answer_only_submit回答，不触发工程验收。需要修改或构建时使用正常执行工具。',
    {command:{type:'string',minLength:1},yieldMs:{type:'integer',minimum:0,maximum:30000}},['command']),
  tool('inspect_command_session','等待或停止本轮inspect_command的只读命令。只需最终回执时用wait且untilExit:true；需中途输出时用普通wait。诊断检查点不会终止命令。',
    {sessionId:{type:'string'},action:{type:'string',enum:['poll','wait','stop']},untilExit:COMMAND_EXIT_WAIT_PROPERTY,waitMs:{type:'integer',minimum:0,maximum:30000}},['sessionId','action'])
];
const unavailable=()=>Object.assign(new Error('只读验收沙箱不可用；禁止退回无限制 shell。请由执行阶段在受信环境验证并提供证据。'),{code:'REVIEW_SANDBOX_UNAVAILABLE'});
const sb=s=>JSON.stringify(s);

export async function createCompletionReviewReadonly({cwd,signal,readRoots=[],platform=process.platform,onProgress=()=>{}}={}){
  let sessions,scratch;
  const ripgrepRoot=path.dirname(await realpath(rgPath));
  const linux=platform==='linux'?await createLinuxReviewSandbox({readOnlyRuntimeRoots:[ripgrepRoot]}):null;
  const commandsAvailable=platform==='darwin'||linux?.available===true;
  const controller=new AbortController(),preparations=new Set(),workspaces=new Map();
  const abort=()=>controller.abort(signal.reason);
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  const initialize=async()=>{
    if(sessions)return sessions;
    if(!commandsAvailable)throw Object.assign(unavailable(),linux?.message?{cause:linux}:{});
    if(platform==='darwin')try{await access('/usr/bin/sandbox-exec');}catch{throw unavailable();}
    scratch=await realpath(await mkdtemp(path.join(os.tmpdir(),'task-tree-readonly-review-')));
    sessions=createCommandSessions({cwd,env:{PATH:[path.dirname(process.execPath),ripgrepRoot,'/usr/bin','/bin','/usr/sbin','/sbin','/opt/homebrew/bin','/usr/local/bin'].join(':'),
      HOME:scratch,TMPDIR:scratch+'/',TMP:scratch,TEMP:scratch,LANG:'en_US.UTF-8',GIT_OPTIONAL_LOCKS:'0',GIT_PAGER:'cat',PAGER:'cat',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'},signal,
      spawnCommand:linux?.spawnCommand||((command,options,context)=>spawn('/usr/bin/sandbox-exec',['-p',context.profile,'/bin/sh','-c',command],{
        ...options,shell:false,...(context.cwd?{cwd:context.cwd,env:{...options.env,HOME:context.temporary,TMPDIR:context.temporary+'/',TMP:context.temporary,TEMP:context.temporary}}:{})}))});
    return sessions;
  };
  const profileForCurrentRoots=async(testWorkspace=false,sourcePaths=[])=>{
    const nodeExecutable=await realpath(process.execPath);
    const sourceRoots=await Promise.all([cwd,...sourcePaths].map(root=>realpath(root)));
    const runtimeRoot=path.dirname(path.dirname(nodeExecutable));
    const systemRoots=await Promise.all(['/System','/usr','/bin','/sbin','/opt/homebrew','/Library/Apple','/Library/Frameworks',
      '/Library/Developer/CommandLineTools','/private/var/db/dyld','/private/var/db/timezone','/dev']
      .map(root=>realpath(root).catch(error=>{if(error.code==='ENOENT')return null;throw error;})));
    const readableRoots=[...new Set([...sourceRoots,scratch,runtimeRoot,ripgrepRoot,...systemRoots.filter(Boolean)])];
    return ['(version 1)','(deny default)',
      '(allow process-exec process-fork sysctl-read)',
      '(allow file-read-metadata)',
      '(allow file-read-data (literal "/"))',
      `(allow file-read* ${readableRoots.map(root=>`(subpath ${sb(root)})`).join(' ')})`,
      // Filename guard also covers copied credentials inside the candidate and
      // symlink targets. The environment never inherits API keys or NODE_OPTIONS.
      ...CREDENTIAL_POLICY.map(rule=>`(deny file-read-data (regex #${sb(sandboxCaseInsensitive(rule.pattern))}))`),
      `(allow file-write* (subpath ${sb(scratch)}) (literal "/dev/null"))`,
      ...(testWorkspace?['(allow signal (target self) (target children))','(allow network-bind (local ip "localhost:*"))',
        '(allow network-inbound (local ip "localhost:*"))','(allow network-outbound (remote ip "localhost:*"))']:[])].join('\n');
  };
  const copyWorkspace=async(sourceRoot,target)=>{
    // Copy-on-write where supported, never hard links. Include ignored test
    // dependencies but never copy credentials; relative symlinks stay relative.
    await copyReviewWorkspace(sourceRoot,target,{signal:controller.signal,
      filter:async source=>{
        controller.signal.throwIfAborted();
        if(isWithin(source,scratch))return false;
        const relative=path.relative(sourceRoot,source).split(path.sep).join('/');
        if(relative==='备用/IDE分支'||relative.startsWith('备用/IDE分支/'))return false;
        if(policyRegexes.some(rule=>rule.regex.test(source)))return false;
        // Runtime sockets/FIFOs/devices are not project artifacts. fs.cp
        // rejects them; copying their names would not reproduce the endpoint.
        const info=await lstat(source);
        return info.isFile()||info.isDirectory()||info.isSymbolicLink();
      }});
  };
  const prepareTestWorkspace=async()=>{
    controller.signal.throwIfAborted();
    const temporary=await mkdtemp(path.join(scratch,'test-'));
    const target=path.join(temporary,'workspace');
    await copyWorkspace(cwd,target);
    controller.signal.throwIfAborted();
    return {cwd:target,temporary};
  };
  const withWorkspace=receipt=>({...receipt,...workspaces.get(receipt.sessionId)});
  // Serialize lazy initialization so concurrent verify tools share one private
  // directory and one cancellation/session owner, not leaking sibling sessions.
  let initializing;
  return {
    tools:commandsAvailable ? COMPLETION_REVIEW_READONLY_TOOLS : [],
    capability:{available:commandsAvailable,backend:platform==='darwin'?'sandbox-exec':linux?.backend||'unsupported',
      ...(!commandsAvailable&&linux?{errorCode:linux.errorCode,message:linux.message}:{})},
    async call(name,args,{toolCallId}={}){
      if(name==='completion_review_verify'){
        // Authorization to inspect a source is not an instruction to clone it.
        // Native reads retain their scope; shell inputs are demand-selected.
        const sourcePaths=[];
        for(const requested of args.sourcePaths||[]){
          await assertCompletionReviewReadPath(cwd,requested,{readRoots});
          sourcePaths.push(await realpath(path.resolve(cwd,requested)));
        }
        const commands=await (initializing ||= initialize());
        controller.signal.throwIfAborted();
        // The choice is explicit on purpose: a read in the writable copy can
        // hide a real missing file, and a build in the read-only copy fails for
        // reasons the change did not cause. Guessing either way produces a
        // wrong verdict, so the schema requires it.
        const testWorkspace=args.testWorkspace!==false;
        let workspace,preparationMs=0;
        const preparationStarted=performance.now();
        if(testWorkspace||linux){
          // The command's yield clock starts after preparation. Surface this
          // host work while it is happening, without waking or scoring a model.
          const progress={...(toolCallId?{toolCallId}:{}),workspaceKind:testWorkspace?'test-copy':'readonly-copy',startedAt:new Date().toISOString()};
          onProgress({...progress,status:'started'});
          const pending=(async()=>{
            try{
              controller.signal.throwIfAborted();
              const prepared=await (linux?linux.prepare({cwd,readRoots:sourcePaths,scratch,testWorkspace,copyWorkspace,signal:controller.signal}):prepareTestWorkspace());
              controller.signal.throwIfAborted();
              preparationMs=performance.now()-preparationStarted;
              onProgress({...progress,status:'completed',endedAt:new Date().toISOString(),durationMs:preparationMs});
              return prepared;
            }catch(error){
              onProgress({...progress,status:'failed',endedAt:new Date().toISOString(),durationMs:performance.now()-preparationStarted});
              throw error;
            }
          })();
          preparations.add(pending);
          try{workspace=await pending;}finally{preparations.delete(pending);}
        }
        const receipt=await commands.start(args.command,{yieldMs:args.yieldMs,
          spawnContext:{...(!linux?{profile:await profileForCurrentRoots(testWorkspace,sourcePaths)}:{}),...workspace}});
        if(workspace)workspaces.set(receipt.sessionId,{workspaceKind:testWorkspace?'test-copy':'readonly-copy',verificationPath:workspace.cwd,sourcePath:cwd,verificationPreparationMs:preparationMs});
        return withWorkspace(receipt);
      }
      if(name==='completion_review_session'){
        if(!sessions)throw new Error('找不到本验收的只读命令会话');
        return withWorkspace(await sessions.control(args));
      }
      throw new Error('不是只读验收工具');
    },
    // Only host-created copies from this review, never arbitrary temporary paths.
    readRoots:()=>[...workspaces.values()].map(workspace=>workspace.verificationPath),
    pendingCommands:()=>sessions?.pending()||[],
    interruptCommandWaits:()=>sessions?.interruptWaits()||0,
    async close(){controller.abort();signal?.removeEventListener('abort',abort);await initializing?.catch(()=>{});sessions?.close();
      await Promise.allSettled([...preparations]);if(scratch)await rm(scratch,{recursive:true,force:true});}
  };
}
