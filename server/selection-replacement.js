import {parseTreeNodeFields} from './tree-quality.js';
import {patchNodeFields} from './tree-node-patch.js';
const fields = new Set(['Title','Problem','Approach','Input','Output','Metrics','Notes','CurrentResult','RootCauseAnalysis','CaseStudy','NextIdea','CodeLoc']);
// Match the editor's field decoding, including its indented list representation.
export function selectionFieldValue(markdown, nodeId, field) {
  const node = parseTreeNodeFields(markdown).find(node => node.id === nodeId);
  if (!node) throw new Error('指定来源中没有这个节点');
  return String(field==='Title'?node.title:node.fields[field] || '').split('\n').map((line, i) => i ? line.replace(/^  -\s?/, '').trim() : line.trim()).filter(Boolean).join('\n');
}
export function replaceNodeSelection(markdown, body) {
  const {nodeId,field,baseline,start,end,replacement} = body;
  if (!fields.has(field) || typeof baseline !== 'string' || typeof replacement !== 'string' || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > baseline.length) throw new Error('无效的选区或字段');
  const current = selectionFieldValue(markdown,nodeId,field);
  if (current !== baseline) throw Object.assign(new Error('原文已变化，建议已保留；请重新选择需要修改的文字。'), {status:409});
  const value = baseline.slice(0,start) + replacement + baseline.slice(end);
  if(field==='Title'){
    if(!value.trim()||value.length>160||/[\r\n]/.test(value))throw new Error('标题需要一行非空文字，最多160字');
    const escaped=nodeId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const updated=markdown.replace(new RegExp('^##\\s+'+escaped+'\\s+-[^\\n]*','m'),()=> '## '+nodeId+' - '+value.trim());
    return {markdown:updated,applied:['Title'],value};
  }
  const result = patchNodeFields(markdown,nodeId,{[field]:value});
  if (selectionFieldValue(result.markdown,nodeId,field) !== value.trim()) throw new Error('改写包含无法保存的空行或缩进，请调整预览后重试');
  return {...result,value};
}
