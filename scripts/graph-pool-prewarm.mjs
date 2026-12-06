/** Verify actual readiness of the single shared bilingual graph generation. */
export async function warmGraphPool(queryGraph) {
  const results=await Promise.all([
    'task tree software engineering tools',
    '任务树、软件工程、工具检索与根因分析'
  ].map(query=>queryGraph(query)));
  const owner=results[0]?.pid;
  if(!Number.isInteger(owner)||owner<=0||results.some(result=>result.pid!==owner))
    throw new Error('Graph owner changed during prewarm; readiness not established');
  if(results.some(result=>result.ok!==true||result.queryPid!==owner||!(result.loads>=1)||
      !Array.isArray(result.results)||!result.results.length||
      !['en','zh'].every(language=>result.readyLanguages?.includes(language))))
    throw new Error('Shared graph not fully warm: initialized bilingual retrieval required');
  return {...results[0],warmedProcessPids:[owner],warmedProcesses:1};
}
