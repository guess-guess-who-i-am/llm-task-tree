import {loginPrewarmEnabled} from './worker-prewarm-lifetime.mjs';
import os from 'node:os';
import path from 'node:path';
import { mkdir, writeFile, readFile, rename, unlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

if(process.platform!=='darwin')throw new Error('This installer is for macOS LaunchAgents');
const escape=text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const root=path.resolve(import.meta.dirname,'..');
const home=os.homedir();
const label='local.task-tree.shared-agent';
const file=path.join(home,'Library/LaunchAgents',`${label}.plist`);
const previous=await readFile(file,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
const loginPrewarm=loginPrewarmEnabled(process.argv,previous);
const logDir=path.join(home,'Library/Logs');
await mkdir(path.dirname(file),{recursive:true});await mkdir(logDir,{recursive:true});
const desired=`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(process.execPath)}</string><string>${escape(path.join(root,'scripts/prewarm-agent-worker.mjs'))}</string><string>--keep-alive</string></array>
<key>WorkingDirectory</key><string>${escape(root)}</string>
<key>RunAtLoad</key><${loginPrewarm}/><key>KeepAlive</key><${loginPrewarm}/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${escape(path.join(logDir,'task-tree-shared-worker.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logDir,'task-tree-shared-worker-error.log'))}</string>
</dict></plist>`;
const domain=`gui/${process.getuid()}`;
let active=false;
try{execFileSync('launchctl',['print',`${domain}/${label}`],{stdio:'ignore'});active=true;}catch{}
if(previous!==desired||!active){
  const temporary=file+'.install-'+process.pid;
  try{
    await writeFile(temporary,desired,{mode:0o600});await rename(temporary,file);
    if(active)execFileSync('launchctl',['bootout',`${domain}/${label}`],{stdio:'ignore'});
    // launchd can return EIO briefly while the previous job drains. This is
    // a bounded registration retry, never a worker/model restart loop.
    let failure;
    for(let attempt=0;attempt<5;attempt++){
      try{execFileSync('launchctl',['bootstrap',domain,file],{stdio:'pipe'});failure=undefined;break;}
      catch(error){failure=error;await new Promise(resolve=>setTimeout(resolve,250*2**attempt));}
    }
    if(failure)throw failure;
  }catch(error){
    if(previous){await writeFile(file,previous,{mode:0o600});if(active)try{execFileSync('launchctl',['bootstrap',domain,file],{stdio:'ignore'});}catch{}}
    else await unlink(file).catch(()=>{});
    throw error;
  }finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
console.log(JSON.stringify({installed:true,file,loginPrewarm,changed:previous!==desired||!active}));
