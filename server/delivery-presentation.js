import {dialogueHasRunOutput} from './dialogue-state.js';

// A worker reports from a candidate checkout. Only the host's completed merge
// receipt authorizes presenting those links as project results. This is a view,
// not a rewrite of historical transcripts or a second model summarization.
export function integratedDeliveryView(run) {
  const view={output:run?.output||'',presentation:run?.presentation,messages:run?.messages||[]};
  if(run?.status!=='completed'||run.executionMode==='answer_only'
    ||!(run.review?.verdict==='pass'||run.parallel?.status==='accepted'))return view;
  const safe=file=>typeof file==='string'&&file&&!/^[/.]|[:\\\u0000-\u001f]/.test(file)
    &&!file.split('/').some(part=>!part||part==='.'||part==='..');
  const files=new Set([...(run.appliedFiles||[]),...(run.parallel?.result?.appliedFiles||[])].filter(safe));
  const roots=[run.projectRoot,run.checkpoint?.workerPath,run.workspacePath,
    run.parallel?.workspace?.integrationPath,
    ...(run.parallel?.jobs||[]).map(job=>job.workerPath),
    ...(run.retainedWorkspaces||[]).map(item=>item.workspacePath)]
    .filter(root=>typeof root==='string'&&root.startsWith('/')&&root!=='/')
    .map(root=>root.replace(/\/+$/,''));
  const project=text=>String(text||'').split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g).map(part=>{
    if(part.startsWith('`')||part.startsWith('~~~'))return part;
    return part.replace(/\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g,(original,label,angle,bare)=>{
      const target=angle||bare;
      if(!target.startsWith('/'))return original;
      const matches=[...new Set(roots.flatMap(root=>target.startsWith(root+'/')
        &&files.has(target.slice(root.length+1))?[target.slice(root.length+1)]:[]))];
      return matches.length===1?`[${label}](<${matches[0]}>)`:original;
    });
  }).join('');
  const presentation=value=>value?{...value,answer:project(value.answer)}:value;
  const messages=[...view.messages];
  if(dialogueHasRunOutput(messages,run)){
    const last=messages.at(-1);
    messages[messages.length-1]={...last,content:project(last.content),
      ...(last.presentation?{presentation:presentation(last.presentation)}:{})};
  }
  return {output:project(view.output),presentation:presentation(view.presentation),messages};
}
