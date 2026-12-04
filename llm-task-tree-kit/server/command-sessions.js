import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {createDockerResourceLease} from './docker-resource-lifetime.js';
import {browserObserverEnv} from './browser-observer-env.js';

// Bound only how long an RPC waits, never how long the command may run.
// A busy loop, slow build or inherited stdout must not trap the model inside
// one await forever. Sessions belong to one runtime, not the shared broker.
const waitDuration = (value, fallback) => Number.isFinite(value)
  ? Math.max(0, Math.min(30_000, value)) : fallback;
// Host-owned batching window, not a command timeout. A brief test/build often
// prints progress just before exit; waiting up to half a second avoids paying
// another model round for that line. Continuous output cannot reset the window.
const outputCoalesceMs = 500;
// Host diagnostic cadence, never a command deadline. Keep short polling out of
// the model loop, but hand control back after one minute of silence so a broken
// subprocess or an inherited pipe cannot hide behind an event-only wait forever.
const diagnosticWaitMs = 60_000;
export const COMMAND_EXIT_WAIT_PROPERTY={type:'boolean',description:'Applies only to action:wait; ignored by poll, stop and write. For a noninteractive test or build, true retains intermediate output and returns on exit, human guidance, cancellation or a host checkpoint at 60 seconds.'};

// Recognize only a literal single rg invocation. Pipes, substitutions, chained
// commands and newlines retain shell failure semantics. Quoted regex operators
// are arguments, not shell operators. Never generalize exit 1 to test runners.
const standaloneRipgrep=command=>/^[ \t]*(?:rg|ripgrep)(?:[ \t]+(?:'[^'\r\n]*'|"(?:[^"\\$`\r\n]|\\[^\r\n])*"|[^\s'"\\;&|<>`$()]+))*[ \t]*$/.test(command);

export function createCommandSessions({ cwd, env, signal, spawnCommand } = {}) {
  const sessions = new Map();
  // Injected sandbox spawners own their restricted resource boundary. Ordinary
  // execution uses the daemon lease, including Docker started inside scripts.
  const docker=spawnCommand?null:createDockerResourceLease({cwd,env});
  let closed = false;
  let closing;
  const wake = (entry,reason) => { for(const waiter of [...entry.waiters])waiter(reason); };
  const kill = entry => {
    if (!entry.groupOpen || !entry.child.pid) return;
    // A shell can finish after redirecting a background child's stdio. Its
    // receipt is complete, but that process group still belongs to this task.
    if (!entry.finished) entry.cancelled = true;
    try {
      if (process.platform === 'win32') {
        if (entry.finished) return;
        // Windows has no POSIX process groups; include grandchildren too.
        const killer=spawn('taskkill',['/pid',String(entry.child.pid),'/T','/F'],{stdio:'ignore'});
        killer.on('error',()=>entry.child.kill());
      } else {
        if (entry.finished) {
          // Node has reaped the old leader. If its PID exists again, it is no
          // longer ours; do not signal a new group that reused the numeric ID.
          try { process.kill(entry.child.pid, 0); entry.groupOpen = false; return; }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        process.kill(-entry.child.pid, 'SIGKILL');
      }
      entry.groupOpen = false;
    } catch (error) {
      if (error.code === 'ESRCH') entry.groupOpen = false;
      else entry.killError = error.message;
    }
  };
  const close = () => {
    if (closed) return closing;
    closed = true;
    signal?.removeEventListener('abort', close);
    for (const entry of sessions.values()) kill(entry);
    closing=docker?.close();
    void closing?.catch(()=>{}); // Abort events cannot await; close callers still receive the rejection.
    return closing;
  };
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();

  async function receipt(entry, waitMs, eventWait = false, untilExit = false) {
    let wakeReason;
    let timer;
    if(eventWait){
      if(entry.finished)wakeReason='exit';
      else if(entry.interruptReason){wakeReason=entry.interruptReason;entry.interruptReason=null;}
      else wakeReason=await new Promise(resolve=>{
        let diagnosticTimer;
        const done=reason=>{
          clearTimeout(timer);clearTimeout(diagnosticTimer);entry.waiters.delete(onEvent);
          entry.interruptReason=null;resolve(reason);
        };
        const onEvent=reason=>{
          if(reason!=='output'||entry.interactive){done(reason);return;}
          if(untilExit)return;
          // Real output supersedes a silence check; coalesce its final burst.
          clearTimeout(diagnosticTimer);
          if(timer===undefined)timer=setTimeout(()=>done('output'),outputCoalesceMs);
        };
        entry.waiters.add(onEvent);
        diagnosticTimer=setTimeout(()=>done('diagnostic'),diagnosticWaitMs);
        if(entry.stdout||entry.stderr)onEvent('output');
        // Ignore model-supplied waitMs here: normal waits cannot become a
        // one-second heartbeat loop, nor can callers disable the host check.
      });
    } else if (!entry.finished && waitMs > 0) {
      try { await Promise.race([entry.done, new Promise(resolve => { timer=setTimeout(resolve,waitMs); })]); }
      finally { clearTimeout(timer); }
    }
    const stdout = entry.stdout, stderr = entry.stderr;
    // Every byte is delivered once, without retaining a second lifetime-sized
    // copy in the warm broker after the caller receives it.
    entry.stdout = ''; entry.stderr = '';
    if(entry.finished)entry.observedFinished=true;
    const noMatches=entry.finished&&entry.exitCode===1&&!entry.exitSignal&&!entry.hadStderr
      &&!entry.cancelled&&!entry.error&&!entry.inputError&&entry.ripgrepQuery;
    return {
      ok: !entry.cancelled && !entry.error && !entry.inputError && (!entry.finished || entry.exitCode === 0 || noMatches),
      ...(noMatches?{outcome:'no-matches'}:{}),
      running: !entry.finished, sessionId: entry.id, pid: entry.child.pid,
      elapsedMs: (entry.endedAt || Date.now()) - entry.startedAt, exitCode: entry.exitCode,
      signal: entry.exitSignal, cancelled: entry.cancelled, timedOut: false, stdout, stderr,
      stdinOpen: !entry.finished && !entry.child.stdin.destroyed && !entry.child.stdin.writableEnded,
      inputPendingBytes: entry.child.stdin.writableLength,
      silenceMs: Math.max(0,Date.now()-entry.lastOutputAt),
      processExited: !!entry.processExited,
      ...(entry.processExited?{processExitCode:entry.processExitCode,processExitSignal:entry.processExitSignal}:{}),
      ...(eventWait?{wakeReason}:{}),
      ...(entry.inputError ? { inputError: entry.inputError } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.killError ? { error: entry.killError } : {}),
      ...(!entry.finished ? { next: wakeReason==='diagnostic'
        ? '本次等待已到诊断检查点，命令仍保留，未超时或完成。先检查进程、子进程、输出文件和输入需求；主进程已退出但管道仍开时检查继承管道。根据证据继续等待、补输入或停止卡住的会话；不要只原样反复等待或重复启动命令，可先推进独立工作。'
        : '命令仍在运行。非交互测试只需最终结果时，用 wait 且 untilExit:true；需看进度或输入提示时用普通 wait。指导会唤醒，需定时诊断用 poll。可先继续不依赖此命令的工作。' } : {})
    };
  }
  return {
    async start(command, { yieldMs, spawnContext, input, keepStdinOpen = false, executable } = {}) {
      if (closed) throw new Error('Command runtime closed');
      if(input!==undefined&&typeof input!=='string')throw new Error('命令 input 必须是字符串');
      const baseEnv=docker?await docker.environment():env;
      const commandEnv=spawnCommand?baseEnv:await browserObserverEnv({cwd,env:baseEnv});
      if(closed)throw new Error('Command runtime closed');
      const options={cwd,env:commandEnv,shell:true,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']};
      // Only the host supplies this factory. Review sessions use it to put the
      // entire command process tree inside the OS sandbox, never an outer shell.
      // Host-owned standalone programs reuse session cancellation/output without
      // interpolating patches or paths into a shell. Not a model-facing option.
      if(executable&&spawnCommand)throw new Error('Standalone programs cannot bypass a command sandbox');
      const child=executable?spawn(executable.file,executable.args||[],{...options,shell:false,...(executable.argv0?{argv0:executable.argv0}:{})})
        :spawnCommand?spawnCommand(command,options,spawnContext):spawn(command,options);
      const startedAt=Date.now();
      const entry={id:randomUUID(),child,startedAt,lastOutputAt:startedAt,stdout:'',stderr:'',waiters:new Set(),interruptReason:null,interactive:keepStdinOpen,
        cancelled:false,finished:false,groupOpen:!!child.pid,exitCode:null,exitSignal:null,
        ripgrepQuery:!executable&&standaloneRipgrep(command),hadStderr:false};
      sessions.set(entry.id,entry);
      let finish;
      entry.done=new Promise(resolve=>{finish=resolve;});
      child.stdout.setEncoding('utf8').on('data',text=>{entry.stdout+=text;entry.lastOutputAt=Date.now();wake(entry,'output');});
      child.stderr.setEncoding('utf8').on('data',text=>{entry.stderr+=text;entry.hadStderr ||= !!text;entry.lastOutputAt=Date.now();wake(entry,'output');});
      child.stdin.on('error',error=>{entry.inputError=error.message;});
      child.once('error',error=>{entry.error=error.message;entry.finished=true;entry.endedAt=Date.now();finish();wake(entry,'exit');});
      // 'exit' and 'close' differ when descendants inherit stdout/stderr.
      // Retain that distinction for diagnosis; only close completes receipts.
      child.once('exit',(code,exitSignal)=>{entry.processExited=true;entry.processExitCode=code;entry.processExitSignal=exitSignal;});
      child.once('close',(code,exitSignal)=>{
        entry.exitCode=code;entry.exitSignal=exitSignal;entry.finished=true;entry.endedAt=Date.now();
        if (entry.groupOpen && process.platform !== 'win32') {
          // Forget empty groups immediately, rather than retaining an old PID
          // as a cleanup target for the remainder of a long Agent task.
          try { process.kill(-child.pid, 0); }
          catch (error) { if (error.code === 'ESRCH') entry.groupOpen = false; }
        }
        finish();wake(entry,'exit');
      });
      if(keepStdinOpen){if(input!==undefined)child.stdin.write(input);}
      else child.stdin.end(input);
      return receipt(entry,waitDuration(yieldMs,10_000));
    },
    async control({ sessionId, action = 'poll', waitMs, input, endStdin = false, untilExit } = {}) {
      const entry=sessions.get(sessionId);
      if (!entry) throw new Error('找不到本执行会话的命令 sessionId；不可操作其他 Agent 的命令');
      if (!['poll','wait','stop','write'].includes(action)) throw new Error('命令会话 action 仅支持 poll、wait、stop 或 write');
      if (untilExit!==undefined&&typeof untilExit!=='boolean')
        throw Object.assign(new Error('untilExit 必须是布尔值'),{code:'INVALID_COMMAND_EXIT_WAIT'});
      const waitForExit = action === 'wait' && untilExit === true;
      if (waitForExit&&entry.interactive&&!entry.finished)
        throw Object.assign(new Error('交互命令需要普通 wait，以便及时读取输入提示'),{code:'COMMAND_EXIT_WAIT_INTERACTIVE'});
      if(action==='write'){
        if(closed||entry.finished||entry.child.stdin.destroyed||entry.child.stdin.writableEnded)throw new Error('命令 stdin 已结束，不能继续输入');
        if(input!==undefined&&typeof input!=='string')throw new Error('命令 input 必须是字符串');
        // A pipe may be full while the program waits for something else.
        // Acknowledging queued input must not wait for that program to read it;
        // otherwise even stop becomes unreachable through a serial tool RPC.
        const done=error=>{if(error)entry.inputError=error.message;};
        if(endStdin)entry.child.stdin.end(input,done);
        else entry.child.stdin.write(input??'',done);
      }
      if (action==='stop') kill(entry);
      return receipt(entry,action==='wait'?undefined:waitDuration(waitMs,action==='stop'?1000:10_000),action==='wait',waitForExit);
    },
    // Host-only wakeup: guidance returns control to the existing model loop,
    // without stopping a healthy subprocess or consuming any of its output.
    interruptWaits(reason='guidance') {
      let interrupted=0;
      for(const entry of sessions.values())if(!entry.finished){
        entry.interruptReason=reason;interrupted+=entry.waiters.size;wake(entry,reason);
      }
      return interrupted;
    },
    pending: () => [...sessions.values()].filter(entry=>!entry.observedFinished).map(entry=>({
      sessionId:entry.id,pid:entry.child.pid,running:!entry.finished,elapsedMs:Date.now()-entry.startedAt,
      exitCode:entry.exitCode,needsFinalReceipt:true,interactive:entry.interactive
    })),
    close
  };
}
