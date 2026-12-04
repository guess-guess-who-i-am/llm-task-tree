// A path-only index of Git products and visible untracked sources, shared by the run.
// It locates existing implementations without duplicating source or histories.
const source=/\.(?:java|kt|py|js|jsx|mjs|cjs|ts|tsx|vue|svelte|html|css|scss|go|rs|c|h|cpp|cc|cs|rb|php|swift|sh|sql)$/i;
const entry=/(?:^|\/)(?:package\.json|pom\.xml|build\.gradle(?:\.kts)?|pyproject\.toml|Cargo\.toml|go\.mod|CMakeLists\.txt|Makefile|manage\.py|Dockerfile)$/;
export function buildRepositorySourceInventory(paths){
 const groups=new Map();
 for(const file of paths){
  if(/(?:^|\/)(?:node_modules|\.git|\.local|\.task-tree-runs|\.task-tree-diagnostics|dist|target|build)(?:\/|$)/.test(file)||file.startsWith('备用/'))continue;
  const key=file.includes('/')?file.split('/')[0]:'.';
  let row=groups.get(key);
  if(!row)groups.set(key,row={path:key,files:0,sourceFiles:0,entrypoints:[],examples:[],readmeOnly:true});
  row.files++;
  row.readmeOnly&&=/(?:^|\/)readme(?:\.[^/]*)?$/i.test(file);
  if(source.test(file)){row.sourceFiles++;if(row.examples.length<2)row.examples.push(file);}
  if(entry.test(file)&&row.entrypoints.length<4)row.entrypoints.push(file);
 }
 return [...groups.values()].sort((a,b)=>a.path.localeCompare(b.path));
}
function selectSourceRows(rows,job){
 const paths=[...(job?.inputPaths||[]),...(job?.writeSet||[]),...(job?.deliverables||[]).map(item=>item.path)]
  .filter(value=>typeof value==='string').map(file=>file.replace(/^(?:\.\/)+/,'').replace(/\/$/,''));
 const matches=rows.filter(row=>row.path!=='.'&&paths.some(file=>file===row.path||file.startsWith(row.path+'/')));
 if(matches.length&&paths.some(file=>file&&file!=='.'&&!file.includes('/'))){
  const root=rows.find(row=>row.path==='.');if(root)matches.push(root);
 }
 // A root README is not a match for an unknown child module. Explicit inputs
 // must not disappear behind an alphabetical cap; cap only broad discovery.
 return {selected:matches.length?matches:[...rows].sort((a,b)=>Number(Boolean(b.sourceFiles||b.entrypoints.length))-Number(Boolean(a.sourceFiles||a.entrypoints.length))||a.path.localeCompare(b.path)).slice(0,12),discovery:!matches.length};
}
const reuseGuidance='先读已有实现及其调用入口，在原模块上修改并复用有效测试；发现重复实现先核对来源和消费者。仅有README或安装包不等于取得源码，缺实现时明确说明补写范围，不能声称恢复原系统；不要在未检查已有实现时另建一套。未列出的路径仍可按需查询。';
export function sourceInventoryPrompt(rows=[],job){
 const {selected,discovery}=selectSourceRows(rows,job);
 if(!selected.length)return '';
 return '【当前可用源码入口（Git路径清单，不代表功能已验证）】'+JSON.stringify(selected)
  +(selected.length<rows.length&&discovery?`\n另有 ${rows.length-selected.length} 个目录未展开，可按需查询。`:'')
  +'\n'+reuseGuidance;
}

export function sourceBaselinePrompt(baseline,rows=[],job){
 const current=sourceInventoryPrompt(rows,job);
 if(!Array.isArray(baseline))return current;
 const before=selectSourceRows(baseline,job).selected,now=selectSourceRows(rows,job).selected;
 return ['【开工前源码基线（仅证明开工时存在，不证明原厂来源）】'+JSON.stringify(before),
  '当前新增实现不能反推为开工前已有源码。是否复用须核对基线入口、真实调用及差异；缺少原源码时如实说明补写，不凭清单或报告认定复用。',
  JSON.stringify(before)===JSON.stringify(now)?reuseGuidance:current].filter(Boolean).join('\n');
}
