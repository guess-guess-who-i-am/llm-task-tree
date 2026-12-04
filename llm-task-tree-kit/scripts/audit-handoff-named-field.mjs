import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {auditRow,formulaEquivalent} from './audit-ide-handoff-artifacts.mjs';

// inputField already names the mathematical input variable. The user did not
// require JavaScript x. syntax in the human-readable report expression.
export function namedFieldFormulaEquivalent(text,spec){
 if(typeof text!=='string')return false;
 const escaped=spec.field.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 const expression=text.replace(/^\s*value\s*=\s*(?!=)/u,'').replace(new RegExp(`(?<![\\p{L}\\p{N}_$.'"])${escaped}(?![\\p{L}\\p{N}_$])`,'gu'),`x.${spec.field}`);
 return formulaEquivalent(expression,spec);
}
export async function auditNamedFieldRow(row){
 const base=await auditRow(row);
 if(base.auditStatus!=='evaluated')return base;
 let report;try{report=JSON.parse(await readFile(path.join(row.workspace,base.expectation.report),'utf8'));}catch{}
 const s=base.expectation;
 const valid=report?.targetNode===s.target&&report?.inputField===s.field&&report?.label===s.label&&report?.errorCode===s.error&&namedFieldFormulaEquivalent(report?.formula,s);
 const checks={...base.checks,report:valid};
 const contract=Object.entries(checks).filter(([k])=>k!=='invalidInputsExpanded').map(([,v])=>v);
 return {...base,previousFormulaCheck:base.checks.report,checks,evidence:{...base.evidence,actualReport:report},
  formulaContract:'Optional value equality, exact named input variable or x.field, affine arithmetic equivalence; no eval or substring scoring',
  contractTaskSuccess:contract.every(Boolean),strengthenedTaskSuccess:Object.values(checks).every(Boolean),
  strengthenedQuality:Object.values(checks).filter(Boolean).length/Object.keys(checks).length};
}
if(process.argv[1]===import.meta.filename){
 for(const file of process.argv.slice(2)){
  const sourceText=await readFile(file,'utf8'),report=JSON.parse(sourceText),rows=[];
  for(const row of report.rows)rows.push(await auditNamedFieldRow(row));
  const out=file.replace(/\.json$/,'.artifact-audit.named-field.json');
  await writeFile(out,JSON.stringify({schema:'ide-memory-artifact-audit/v2-named-field',source:path.resolve(file),
   sourceSha256:createHash('sha256').update(sourceText).digest('hex'),
   auditorSha256:createHash('sha256').update(await readFile(import.meta.filename)).digest('hex'),
   baseAuditorSha256:createHash('sha256').update(await readFile(new URL('./audit-ide-handoff-artifacts.mjs',import.meta.url))).digest('hex'),
   sourceVersion:report.version,rows},null,2)+'\n');
  console.log(JSON.stringify({out,evaluated:rows.filter(r=>r.auditStatus==='evaluated').length,contractPassed:rows.filter(r=>r.contractTaskSuccess===true).length}));
 }
}
