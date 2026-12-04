import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

// Host-generated receipts only. File contents bind progress to real outputs;
// new UUIDs, checkout paths, timestamps and repair narration are not progress.
export async function verificationEvidenceFingerprint(receipts=[]) {
  const records=await Promise.all(receipts.map(async receipt=>{
    const outputs=await Promise.all(['stdoutPath','stderrPath'].map(async key=>{
      if(!receipt[key])return null;
      try{return createHash('sha256').update(await readFile(receipt[key])).digest('hex');}
      catch(error){if(error.code==='ENOENT')return null;throw error;}
    }));
    return JSON.stringify([receipt.command,receipt.workspaceKind,receipt.ok,receipt.exitCode,
      receipt.running,receipt.errorCode||null,...outputs]);
  }));
  return JSON.stringify([...new Set(records)].sort());
}

export function coordinationVerificationReceipts(receipt) {
  return [...(receipt?.initialReceipt?.verificationReceipt||[]),...(receipt?.jobs||[]).flatMap(job=>job.verificationReceipt||[])];
}

// Evidence-only recovery retains other checks from the same execution owner;
// rerunning a command replaces its obsolete outcome rather than showing both.
export function mergeVerificationReceipts(previous=[],current=[]) {
  return [...new Map([...previous,...current].map(receipt=>[
    JSON.stringify([receipt.command,receipt.workspaceKind]),receipt
  ])).values()];
}
