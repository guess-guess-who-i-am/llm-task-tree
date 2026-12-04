// Classify tool intent transiently; never persist tool arguments or contents.
export const BUSINESS_EVIDENCE_TOOLS=new Set(['read_files','read_file','read_document','view_image','web_search','web_search_batch','fetch_url','exec_command','exec_commands','parallel_commands','command_session','apply_patch','write_file']);
export function isBusinessTool(name,args={}){
  if(!BUSINESS_EVIDENCE_TOOLS.has(name))return false;
  if(typeof args==='string'){try{args=JSON.parse(args);}catch{return false;}}
  if(name==='read_files')return Array.isArray(args?.files)&&args.files.some(file=>isBusinessTool('read_file',file));
  if(['read_file','read_document'].includes(name)){
    const file=String(args?.path||args?.filePath||'').replaceAll('\\','/');
    if(/(?:^|\/)(?:AGENTS(?:\.[^/]*)?\.md|task-tree\.md|task-trees\.json)$/.test(file)
      ||/(?:^|\/)(?:\.agents|\.codex)\/skills\//.test(file)
      ||/(?:^|\/)llm-task-tree\/skills\//.test(file))return false;
  }
  return true;
}
