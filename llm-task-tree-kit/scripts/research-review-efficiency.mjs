import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const folder = 'docs/review-efficiency-research-20261013';
await mkdir(folder, { recursive: true });
const papers = [
  ['agentic-rubrics', 'https://arxiv.org/html/2601.04171', 'https://aclanthology.org/2026.acl-long.697/'],
  ['agentless', 'https://arxiv.org/html/2407.01489', 'https://doi.org/10.1145/3715754'],
  ['swe-agent', 'https://arxiv.org/html/2405.15793', 'https://arxiv.org/abs/2405.15793'],
  ['codemonkeys', 'https://arxiv.org/html/2501.14723', 'https://arxiv.org/abs/2501.14723'],
  ['critic', 'https://arxiv.org/html/2305.11738', 'https://arxiv.org/abs/2305.11738'],
  ['self-refine', 'https://arxiv.org/html/2303.17651', 'https://arxiv.org/abs/2303.17651'],
  ['reflexion', 'https://arxiv.org/html/2303.11366', 'https://arxiv.org/abs/2303.11366'],
  ['self-correction-limit', 'https://arxiv.org/html/2310.01798', 'https://arxiv.org/abs/2310.01798'],
  ['llmcompiler', 'https://arxiv.org/html/2312.04511', 'https://arxiv.org/abs/2312.04511'],
  ['deepseek-r1', 'https://www.nature.com/articles/s41586-025-09422-z', 'https://www.nature.com/articles/s41586-025-09422-z'],
  ['build-systems', 'https://www.microsoft.com/en-us/research/publication/build-systems-la-carte/', 'https://doi.org/10.1145/3236774']
];
const repos = [
  ['OpenAutoCoder/Agentless', 'agentless/test/select_regression_tests.py', 'agentless/repair/rerank.py'],
  ['SWE-agent/mini-swe-agent', 'src/minisweagent/models/utils/cache_control.py', 'README.md'],
  ['SWE-agent/SWE-agent', 'README.md'],
  ['ScalingIntelligence/codemonkeys', 'codemonkeys/stages/selection_state_machine.py', 'codemonkeys/stages/testing_state_machine.py'],
  ['Aider-AI/aider', 'aider/website/docs/usage/lint-test.md'],
  ['bazelbuild/bazel', 'README.md'],
  ['vercel/turborepo', 'README.md'],
  ['langchain-ai/langgraph', 'README.md']
];
const text = html => html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
async function retrieve(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
    return { url, status: response.status, content: await response.text() };
  } catch (error) { return { url, error: error.message }; }
}
const records = await Promise.all(papers.map(async ([id, url, landing]) => {
  let result = await retrieve(url);
  if (result.status !== 200) result = await retrieve(landing);
  if (result.content) await writeFile(`${folder}/${id}.html`, result.content);
  const plain = text(result.content || '');
  const excerpts = [...plain.matchAll(/.{0,150}(?:rubric|verification|regression|test selection|feedback|cache|dependency|parallel|critique|self.correct|reward).{0,450}/gi)].slice(0,18).map(match => match[0]);
  return { kind: 'paper', id, requestedUrl: url, landing, url: result.url, status: result.status, error: result.error,
    title: result.content?.match(/<title>([^<]+)/i)?.[1], sha256: createHash('sha256').update(result.content || '').digest('hex'), excerpts };
}));
const repositories = await Promise.all(repos.map(async ([repo, ...files]) => {
  const metadata = await retrieve(`https://api.github.com/repos/${repo}`);
  const tree = await retrieve(`https://api.github.com/repos/${repo}/git/trees/HEAD`);
  const info = JSON.parse(metadata.content || '{}'), sha = JSON.parse(tree.content || '{}').sha;
  const sources = await Promise.all(files.map(async file => {
    const result = await retrieve(`https://raw.githubusercontent.com/${repo}/${sha}/${file}`);
    const local = `${folder}/${repo.replaceAll('/', '-')}-${file.replaceAll('/', '-')}`;
    if (result.content) await writeFile(local, result.content);
    return { file, url: result.url, status: result.status, local, sha256: createHash('sha256').update(result.content || '').digest('hex') };
  }));
  return { kind: 'repository', repo, stars: info.stargazers_count, sha, url: info.html_url, sources };
}));
const evidence = { observedAt: new Date().toISOString(), papers: records, repositories,
  note: 'Stored primary pages and selected version-pinned repository files. Citation counts and conference metadata require separate verification; adaptations do not constitute reproducing the papers\' benchmark scores.' };
await writeFile(`${folder}/sources.json`, JSON.stringify(evidence, null, 2) + '\n');
for (const record of records) console.log(JSON.stringify({ id: record.id, title: record.title, status: record.status, excerpts: record.excerpts.slice(0,3) }));
for (const record of repositories) console.log(JSON.stringify(record));
