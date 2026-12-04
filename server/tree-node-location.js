import path from 'node:path';
import {readFile,lstat,mkdir,writeFile} from 'node:fs/promises';
import {parseTreeNodeFields,isTreeMarkdownPath} from './tree-quality.js';

// Resolve only linked descendants of the selected tree, not orphan files or
// other registered trees. Folded roots may occur both as index and detail.
export async function readLinkedTreeFiles({projectRoot,treeFile,markdown,readMissing,targetNodeId}) {
  const root=path.resolve(projectRoot),files=[],seen=new Set(),route=new Set();
  const visit=async(relative,content)=>{
    const file=path.resolve(root,relative),local=path.relative(root,file).replaceAll('\\','/');
    if(!local||local.startsWith('../')||path.isAbsolute(local)||!isTreeMarkdownPath(local)||seen.has(file))return;
    seen.add(file);
    // Validate the whole path before reading: linked trees are project inputs,
    // not permission to follow a symlink into a different project.
    {
      let cursor=root;
      for(const part of local.split('/')){
        cursor=path.join(cursor,part);
        try{if((await lstat(cursor)).isSymbolicLink())throw Error(`来源树不跟随符号链接：${local}`);}
        catch(error){if(error.code!=='ENOENT')throw error;}
      }
    }
    try{content??=await readFile(file,'utf8');}catch(error){
      if(error.code!=='ENOENT')throw error;
      content=await readMissing?.(local);
      if(content===undefined||content===null)return;
    }
    const nodes=parseTreeNodeFields(content);
    files.push({file,path:local,markdown:content,nodes});
    // A selected folded node owns its own detail branch. Do not read or
    // restore every sibling merely to resolve that node's execution context.
    const target=targetNodeId&&nodes.find(node=>node.id===targetNodeId);
    if(target){
      route.add(file);
      const child=String(target.fields.SubtreeFile||'').trim();
      if(child)await visit(child);
      return true;
    }
    for(const node of nodes){
      const child=String(node.fields.SubtreeFile||'').trim();
      if(child&&await visit(child)&&targetNodeId){route.add(file);return true;}
    }
    return false;
  };
  const found=await visit(treeFile,markdown);
  return found&&targetNodeId?files.filter(entry=>route.has(entry.file)):files;
}

// Recovery uses only the caller's saved Git baseline and the selected tree's
// linked descendants. Never search other trees for a same-named ROOT.
export async function restoreLinkedTreeNode(options,nodeId) {
  const missing=new Map();
  const files=await readLinkedTreeFiles({...options,targetNodeId:nodeId,readMissing:async relative=>{
    const text=await options.readMissing(relative);
    if(text!==undefined&&text!==null)missing.set(relative,text);
    return text;
  }});
  if(!files.some(entry=>entry.nodes.some(node=>node.id===nodeId)))return {location:null,restoredPaths:[]};
  const restoredPaths=[];
  const selected=new Set(files.map(entry=>entry.path));
  for(const [relative,text]of missing){
    if(!selected.has(relative))continue;
    const target=path.join(options.projectRoot,relative);
    await mkdir(path.dirname(target),{recursive:true});
    try{await writeFile(target,text,{flag:'wx'});restoredPaths.push(relative);}
    catch(error){if(error.code!=='EEXIST')throw error;}
  }
  return {location:await findLinkedTreeNode(options,nodeId),restoredPaths};
}

export async function findLinkedTreeNode(options,nodeId) {
  const files=await readLinkedTreeFiles({...options,targetNodeId:nodeId});
  for(const entry of files.reverse()){
    const node=entry.nodes.find(node=>node.id===nodeId);
    if(node)return {...entry,node};
  }
  return null;
}

// The locator receipt describes only structural identity, never tree contents
// or a restore exception body. A recovered location must be visible through
// the same selected tree; the restore adapter cannot substitute another ROOT.
export async function resolveSourceTreeNode(options,nodeId) {
  const receipt={treeFile:options.treeFile,nodeId,workspacePath:path.resolve(options.projectRoot),
    sourceCommit:options.sourceCommit||'',...Object.fromEntries(['treeId','runId','taskId']
      .filter(key=>typeof options[key]==='string').map(key=>[key,options[key]])),linkedPaths:[],restoredPaths:[],status:'checking'};
  const inspect=async()=>{
    const files=await readLinkedTreeFiles({...options,targetNodeId:nodeId});receipt.linkedPaths=files.map(file=>file.path);
    for(const file of files.reverse()){
      const node=file.nodes.find(node=>node.id===nodeId);if(node)return {...file,node};
    }
    return null;
  };
  try{
    let location=await inspect();
    if(!location&&options.restore){
      receipt.recoveryAttempted=true;
      const recovered=await options.restore(options.projectRoot,options.sourceCommit,options.treeFile,nodeId);
      receipt.restoredPaths=Array.isArray(recovered?.restoredPaths)?recovered.restoredPaths.filter(file=>typeof file==='string'):[];
      location=await inspect();
    }
    if(location){receipt.status=receipt.recoveryAttempted?'restored':'found';receipt.resolvedPath=location.path;return {location,receipt};}
  }catch(error){
    receipt.status='lookup-failed';
    receipt.causeCode=typeof error.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?error.code:'SOURCE_TREE_READ_FAILED';
    throw Object.assign(new Error(`来源内容节点 ${nodeId} 定位失败；保留来源树与基线回执`),{code:'SOURCE_TREE_LOOKUP_FAILED',sourceLocation:receipt});
  }
  receipt.status='missing';
  throw Object.assign(new Error(`来源内容节点 ${nodeId} 不存在，不能把成果写入执行记录`),{code:'SOURCE_TREE_NODE_NOT_FOUND',sourceLocation:receipt});
}
