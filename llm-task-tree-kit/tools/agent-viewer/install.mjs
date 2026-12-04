import {mkdir,copyFile,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
const exec=promisify(execFile),dir=import.meta.dirname,args=process.argv.slice(2),roots=[];
for(let i=0;i<args.length;i++){if(args[i]==='--root'&&args[i+1])roots.push(path.resolve(args[++i]));else throw Error('Use --root <project>');}
if(!roots.length)throw Error('Choose project roots with --root');
const app=path.join(os.homedir(),'Applications','Agent 观察窗.app'),contents=path.join(app,'Contents');
await mkdir(path.join(contents,'MacOS'),{recursive:true});await mkdir(path.join(contents,'Resources'),{recursive:true});
for(const file of ['observer.mjs','viewer.html'])await copyFile(path.join(dir,file),path.join(contents,'Resources',file));
await writeFile(path.join(contents,'Resources','config.json'),JSON.stringify({node:process.execPath,roots},null,2));
await writeFile(path.join(contents,'Info.plist'),`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>local.task-tree.agent-observer</string><key>CFBundleName</key><string>Agent 观察窗</string><key>CFBundleExecutable</key><string>AgentObserver</string><key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict><key>NSHighResolutionCapable</key><true/></dict></plist>`);
const result=await exec('swiftc',[path.join(dir,'Observer.swift'),'-o',path.join(contents,'MacOS','AgentObserver'),'-framework','AppKit','-framework','WebKit'],{timeout:120000});
if(result.stderr)process.stderr.write(result.stderr);
console.log(JSON.stringify({app,roots}));
