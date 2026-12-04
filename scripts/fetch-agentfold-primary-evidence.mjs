import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createAgentWebTools } from '../server/agent-web-tools.js';

// Public primary research retrieval only: no model, credentials or business run.
const directory = 'docs/agentfold-primary-20261019';
await mkdir(directory, { recursive: true });
const web = createAgentWebTools({ cwd: process.cwd(), env: process.env });
const sources = [
  ['iclr-proceedings', 'https://proceedings.iclr.cc/paper_files/paper/2026/hash/fa948624dfde013671e72c1a7ca4aebc-Abstract-Conference.html'],
  ['iclr-poster', 'https://iclr.cc/virtual/2026/poster/10010254'],
  ['arxiv-fulltext', 'https://arxiv.org/html/2510.24699v1']
];
const records = await Promise.all(sources.map(async ([id, url]) => {
  const started = performance.now();
  try {
    const result = await web.fetch_url({ url });
    const path = `${directory}/${id}.json`;
    await writeFile(path, JSON.stringify(result, null, 2) + '\n');
    return { id, url, path, status: 'completed', elapsedMs: Math.round(performance.now() - started),
      title: result.title, characters: result.content.length, truncated: result.truncated,
      sha256: createHash('sha256').update(result.content).digest('hex') };
  } catch (error) {
    return { id, url, status: 'failed', elapsedMs: Math.round(performance.now() - started), error: String(error.message) };
  }
}));
const officialPdf = 'https://proceedings.iclr.cc/paper_files/paper/2026/file/fa948624dfde013671e72c1a7ca4aebc-Paper-Conference.pdf';
try {
  const downloaded = await web.download_file({ url: officialPdf, path: `${directory}/iclr-2026-agentfold.pdf`, overwrite: true });
  const parsed = await web.read_document({ path: downloaded.path });
  await writeFile(`${directory}/iclr-fulltext.json`, JSON.stringify(parsed, null, 2) + '\n');
  records.push({ id: 'iclr-official-fulltext', url: officialPdf, status: 'completed', download: downloaded,
    textPath: `${directory}/iclr-fulltext.json`, characters: parsed.content.length, truncated: parsed.truncated });
} catch (error) {
  records.push({ id: 'iclr-official-fulltext', url: officialPdf, status: 'failed', error: String(error.message) });
}
const report = { checkedAt: new Date().toISOString(), records };
await writeFile(`${directory}/retrieval.json`, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
