import {loginPrewarmEnabled} from './worker-prewarm-lifetime.mjs';
import os from 'node:os';
import path from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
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
await writeFile(file,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(process.execPath)}</string><string>${escape(path.join(root,'scripts/prewarm-agent-worker.mjs'))}</string><string>--keep-alive</string></array>
<key>WorkingDirectory</key><string>${escape(root)}</string>
<key>RunAtLoad</key><${loginPrewarm}/><key>KeepAlive</key><${loginPrewarm}/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${escape(path.join(logDir,'task-tree-shared-worker.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logDir,'task-tree-shared-worker-error.log'))}</string>
</dict></plist>`,{mode:0o600});
const domain=`gui/${process.getuid()}`;
try{execFileSync('launchctl',['bootout',`${domain}/${label}`],{stdio:'ignore'});}catch{}
execFileSync('launchctl',['bootstrap',domain,file],{stdio:'inherit'});
console.log(JSON.stringify({installed:true,file,loginPrewarm}));
