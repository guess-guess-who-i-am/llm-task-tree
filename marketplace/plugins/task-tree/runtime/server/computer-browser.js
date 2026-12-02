import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir,readdir,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Reading a web page must not put a window in front of the user. A one-shot
// headless Chrome renders the page and exits; it has no window, takes no focus,
// and does not touch the user's browser profile.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'
].filter(Boolean);

function chromeBinary(exists) {
  for (const candidate of CHROME_CANDIDATES) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function runChrome(binary, args, {timeoutMs = 60000, signal} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(Object.assign(new Error('页面渲染超时'), {code: 'COMPUTER_BROWSER_TIMEOUT'}));
    }, timeoutMs);
    const abort = () => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(Object.assign(new Error('页面渲染已取消'), {code: 'COMPUTER_BROWSER_ABORTED'}));
    };
    signal?.addEventListener('abort', abort, {once: true});
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', error => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(`无法启动浏览器：${error.message}`), {code: 'COMPUTER_BROWSER_FAILED'}));
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (settled) return;
      settled = true;
      resolve({code, stdout, stderr});
    });
  });
}

export function createComputerBrowser({
  projectRoot,
  exists = existsSync,
  chromePath = null,
  timeoutMs = 60000
} = {}) {
  if (!projectRoot) throw new Error('computer browser needs projectRoot');
  const root = path.resolve(projectRoot);

  async function render({url, width = 1440, height = 900, waitMs = 5000, signal} = {}) {
    const target = String(url || '').trim();
    if (!/^https?:\/\/|^file:\/\/|^chrome:\/\//i.test(target)) {
      throw Object.assign(new Error('只接受 http(s)、file 或 chrome:// 地址'), {code: 'COMPUTER_BROWSER_INVALID_URL'});
    }
    const binary = chromePath || chromeBinary(exists);
    if (!binary) throw Object.assign(new Error('找不到 Chrome/Chromium 可执行文件'), {code: 'COMPUTER_BROWSER_UNAVAILABLE'});
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const shotDir = path.join(root, '.task-tree-runs', 'screenshots');
    const domDir = path.join(root, '.task-tree-runs', 'web');
    await mkdir(shotDir, {recursive: true});
    await mkdir(domDir, {recursive: true});
    const screenshotPath = path.join(shotDir, `web-${stamp}.png`);
    const domPath = path.join(domDir, `web-${stamp}.html`);
    const textPath = path.join(domDir, `web-${stamp}.txt`);
    // A fresh profile per call keeps concurrent renders from corrupting one
    // another; it is removed immediately after the process exits.
    const profile = path.join(root, '.task-tree-runs', 'browser-profiles', stamp);
    await mkdir(profile, {recursive: true});
    const args = [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--hide-scrollbars',
      `--user-data-dir=${profile}`,
      `--window-size=${Math.max(320, Math.min(3840, Number(width) || 1440))},${Math.max(240, Math.min(2160, Number(height) || 900))}`,
      `--virtual-time-budget=${Math.max(0, Math.min(60000, Number(waitMs) || 0))}`,
      `--screenshot=${screenshotPath}`,
      '--dump-dom',
      target
    ];
    try {
      const result = await runChrome(binary, args, {timeoutMs, signal});
      if (!result.stdout.trim()) {
        throw Object.assign(new Error(`页面没有返回 DOM（exit ${result.code}）${result.stderr ? `：${result.stderr.split('\n')[0]}` : ''}`),
          {code: 'COMPUTER_BROWSER_FAILED'});
      }
      await writeFile(domPath, result.stdout, 'utf8');
      await writeFile(textPath, stripHtml(result.stdout), 'utf8');
      const title = result.stdout.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || '';
      const shot = await stat(screenshotPath).catch(() => null);
      return {
        ok: true,
        url: target,
        title: title.replace(/&amp;/g, '&'),
        screenshotPath: shot ? screenshotPath : null,
        screenshotBytes: shot ? shot.size : 0,
        domPath,
        textPath,
        hint: '用 view_image 看 screenshotPath、read_file 读 textPath 或 domPath；页面没有出现在用户屏幕上，也没有抢焦点。'
      };
    } finally {
      await rm(profile, {recursive: true, force: true}).catch(() => {});
      // Keep only the newest renders so repeated checks do not grow forever.
      for (const dir of [shotDir, domDir]) {
        const entries = await readdir(dir).catch(() => []);
        const web = entries.filter(name => name.startsWith('web-')).sort();
        for (const name of web.slice(0, Math.max(0, web.length - 60))) {
          await rm(path.join(dir, name), {force: true}).catch(() => {});
        }
      }
    }
  }

  return {render};
}
