import {readFile,writeFile} from 'node:fs/promises';
const folder='docs/review-efficiency-20261013';
const sources=['tree-receipt-checkpoint.json','tree-receipt-repeat-checkpoint.json','tree-receipt-selection-checkpoint.json','tree-receipt-final.json'];
const content=['# N3 逐字段保存回执','以下内容仅来自工具实际持久化的 changes；不包含未变化字段、推测或请求中未保存的内容。GraphState与执行顺序未修改。'];
for(const source of sources){
 const receipt=JSON.parse(await readFile(`${folder}/${source}`,'utf8'));
 content.push(`## ${source}`);
 for(const change of receipt.changes||[])content.push(`### ${change.nodeId} · ${change.field}\n\n旧值：${change.before}\n\n→ 新值：${change.after}`);
}
await writeFile(`${folder}/tree-receipts.zh.md`,content.join('\n\n')+'\n');
console.log('Persisted receipt values rendered without truncation.');
