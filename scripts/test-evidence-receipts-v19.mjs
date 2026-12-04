import { parseTestEvidence } from './experiment-ide-memory-explicit-contract.mjs';
export function parseContinuationTestEvidence(events,count) {
  const old=parseTestEvidence(events,count),observedPassCounts=[...old.observedPassCounts];
  for(const e of events) {
    if(e.method!=='tool/completed')continue;
    const result=e.params?.result;
    // Some suites redirect stdout to a real log and then read that file. The
    // host-read content is supporting evidence too, never assistant narration.
    const text=e.params?.toolName==='exec_command'&&result?.ok===true?String(result.stdout||'')
      :e.params?.toolName==='read_file'&&typeof result?.content==='string'?result.content:'';
    for(const m of text.matchAll(/^RESULT pass=(\d+) fail=(\d+) total=(\d+)\s*$/gm)){
      const [,pass,fail,total]=m.map(Number);
      if(fail===0&&pass>0&&pass===total)observedPassCounts.push(pass);
    }
    for(const m of text.matchAll(/^total=(\d+) passed=(\d+) failed=(\d+)\s*$/gm)){
      const [,total,pass,fail]=m.map(Number);
      if(fail===0&&pass>0&&pass===total)observedPassCounts.push(pass);
    }
  }
  return{...old,supported:observedPassCounts.includes(count)?true:null,observedPassCounts};
}

