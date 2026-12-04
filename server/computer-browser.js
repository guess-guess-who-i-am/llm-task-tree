import {spawn,execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {chmod,copyFile,mkdir,open,readFile,readdir,rename,rm,stat,unlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDecipheriv,createHash,pbkdf2Sync,randomUUID} from 'node:crypto';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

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

const LOCK_ATTEMPTS = 600;
const LOCK_RETRY_MS = 200;
const STALE_LOCK_MS = 5 * 60 * 1000;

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
    // Chrome runs as a process group: killing only the parent leaves its
    // helpers alive, and those keep the profile's SingletonLock, so the next
    // render waits forever on a profile nobody will release.
    const child = spawn(binary, args, {stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    let stdout = '', stderr = '', settled = false;
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree();
      reject(Object.assign(new Error('页面渲染超时'), {code: 'COMPUTER_BROWSER_TIMEOUT'}));
    }, timeoutMs);
    const abort = () => {
      if (settled) return;
      settled = true;
      killTree();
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

export function defaultChromeProfile() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
}

// Chrome on macOS stores the cookie key in the "Chrome Safe Storage" keychain
// item and encrypts each value as v10 = AES-128-CBC(PBKDF2(password,
// "saltysalt", 1003, SHA-1)), IV = 16 spaces, plaintext prefixed with the
// SHA-256 of the host. A copied profile alone is not enough: headless Chrome
// silently drops cookies it cannot decrypt, so the login would look absent.
// Decrypt here and write plaintext back, which Chrome reads as-is.
const CHROME_KEY_ITERATIONS = 1003;
const CHROME_KEY_SALT = 'saltysalt';

export function decryptCookieValue(key, host, encrypted) {
  if (!Buffer.isBuffer(encrypted) || encrypted.length <= 3) return null;
  if (encrypted.subarray(0, 3).toString('latin1') !== 'v10') return null;
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
  const hostHash = createHash('sha256').update(String(host), 'utf8').digest();
  const value = plain.length > 32 && plain.subarray(0, 32).equals(hostHash) ? plain.subarray(32) : plain;
  return value.toString('utf8');
}

// Cache path: re-derived from the same keychain password on the same macOS
// boot, so it is stable until the user logs out or changes the password.
// Storing only the 16-byte derived key (not the plaintext password) in a
// mode-0600 file limits the damage if something unexpected reads it.
function safeStorageKeyCachePath() {
  const uid = process.getuid?.() ?? createHash('sha256').update(os.homedir()).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `task-tree-chrome-key-${uid}.bin`);
}

async function defaultReadSafeStorageKey() {
  const cachePath = safeStorageKeyCachePath();
  // Try the cached key first so we do not ask the user to approve the
  // keychain access more than once per boot.
  try {
    const cached = await readFile(cachePath);
    if (Buffer.isBuffer(cached) && cached.length === 16) return cached;
  } catch { /* cache miss or stale — fall through */ }

  const {stdout} = await execFileAsync('security',
    ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'],
    {timeout: 15000, maxBuffer: 1024 * 1024});
  const password = String(stdout || '').trim();
  if (!password) {
    throw Object.assign(new Error('钥匙串里没有 Chrome Safe Storage，无法复用 Chrome 的登录态'),
      {code: 'COMPUTER_LOGIN_KEY_MISSING'});
  }
  const key = pbkdf2Sync(password, CHROME_KEY_SALT, CHROME_KEY_ITERATIONS, 16, 'sha1');
  // Write atomically so a concurrent process never reads a partial key.
  const tmp = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, key, {flag: 'wx', mode: 0o600});
    await rename(tmp, cachePath);
  } catch { await unlink(tmp).catch(() => {}); /* non-fatal: next call will retry */ }
  return key;
}

function runSqlite(dbPath, sql) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/sqlite3', [dbPath], {stdio: ['pipe', 'pipe', 'pipe']});
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(Object.assign(new Error('写入 cookie 库超时'), {code: 'COMPUTER_LOGIN_TIMEOUT'}));
    }, 120000);
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `sqlite3 exit ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(sql);
  });
}

// Runs inside the caller's profile lock: decrypt every v10 cookie and clear
// the encrypted column so Chrome loads the value without touching Keychain.
async function decryptCookieDatabase(dbPath, key) {
  const raw = await execFileAsync('/usr/bin/sqlite3', ['-json', dbPath,
    'select rowid as id, host_key, name, hex(encrypted_value) as enc, value from cookies;'],
    {maxBuffer: 64 * 1024 * 1024});
  let rows = [];
  try { rows = JSON.parse(String(raw.stdout || '[]')); } catch { rows = []; }
  const statements = [];
  let decrypted = 0;
  let plain = 0;
  let undecryptable = 0;
  for (const row of rows) {
    let value = row.value ?? '';
    if (row.enc) {
      let text = null;
      try { text = decryptCookieValue(key, row.host_key, Buffer.from(row.enc, 'hex')); } catch { text = null; }
      if (text == null) {
        // Newer app-bound (v20) cookies cannot be read outside Chrome itself.
        undecryptable += 1;
        continue;
      }
      value = text;
      decrypted += 1;
    } else {
      plain += 1;
    }
    const hex = Buffer.from(value, 'utf8').toString('hex');
    statements.push(`update cookies set value=CAST(x'${hex}' AS TEXT), encrypted_value=x'' where rowid=${Number(row.id)};`);
  }
  if (statements.length) await runSqlite(dbPath, `begin;\n${statements.join('\n')}\ncommit;\n`);
  return {decrypted, plain, undecryptable};
}

export function createComputerBrowser({
  projectRoot,
  exists = existsSync,
  chromePath = null,
  timeoutMs = 60000,
  chromeProfile = defaultChromeProfile(),
  readSafeStorageKey = defaultReadSafeStorageKey
} = {}) {
  if (!projectRoot) throw new Error('computer browser needs projectRoot');
  const root = path.resolve(projectRoot);
  const stateDir = path.join(root, '.task-tree-runs');
  const profileDir = path.join(stateDir, 'browser-profile');
  const lockFile = `${profileDir}.lock`;
  const shotDir = path.join(stateDir, 'screenshots');
  const syncMarker = path.join(stateDir, 'login-sync.json');
  // Cookies rotate and expire. A login copied once would slowly go stale, so a
  // render refreshes it when the copy is older than this.
  const LOGIN_REFRESH_MS = 10 * 60 * 1000;
  const domDir = path.join(stateDir, 'web');
  const galleryFile = path.join(stateDir, 'browser-gallery.html');

  // One persistent profile means one Chrome at a time; it also keeps cookies
  // between renders, which is what makes a logged-in session reusable.
  async function withProfileLock(work) {
    await mkdir(profileDir, {recursive: true, mode: 0o700});
    let handle = null;
    for (let attempt = 0; attempt < LOCK_ATTEMPTS && !handle; attempt += 1) {
      try {
        handle = await open(lockFile, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await stat(lockFile).catch(() => null);
        if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await rm(lockFile, {force: true}).catch(() => {});
          continue;
        }
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    if (!handle) throw Object.assign(new Error('浏览器正被另一个分支使用，请稍后重试'), {code: 'COMPUTER_BROWSER_BUSY'});
    try {
      return await work();
    } finally {
      await handle.close().catch(() => {});
      await rm(lockFile, {force: true}).catch(() => {});
    }
  }

  async function refreshGallery() {
    const entries = (await readdir(shotDir).catch(() => []))
      .filter(name => name.startsWith('web-') && name.endsWith('.png'))
      .sort()
      .reverse()
      .slice(0, 40);
    const items = entries.map(name => `<figure><img src="screenshots/${name}" loading="lazy"><figcaption>${name}</figcaption></figure>`).join('\n');
    await writeFile(galleryFile, `<!doctype html><meta charset="utf-8"><title>Agent 看到的页面</title>
<style>body{font:14px -apple-system;margin:24px;background:#fafafa}h1{font-size:16px}figure{display:inline-block;vertical-align:top;margin:0 16px 16px 0;width:320px}img{width:320px;border:1px solid #ddd;border-radius:6px;background:#fff}figcaption{color:#666;font-size:12px;word-break:break-all}</style>
<h1>最近渲染的页面（$this_placeholder）</h1>${items}
`.replace('$this_placeholder', new Date().toLocaleString()), 'utf8').catch(() => {});
    return galleryFile;
  }

  async function syncLogin({profileName = 'Default'} = {}) {
    const sourceRoot = path.resolve(chromeProfile);
    const localState = path.join(sourceRoot, 'Local State');
    const sourceProfile = path.join(sourceRoot, profileName);
    const candidates = [path.join(sourceProfile, 'Network', 'Cookies'), path.join(sourceProfile, 'Cookies')];
    let sourceCookies = null;
    for (const candidate of candidates) {
      if (exists(candidate)) { sourceCookies = candidate; break; }
    }
    if (!exists(localState) || !sourceCookies) {
      throw Object.assign(new Error('找不到 Chrome 的登录数据（Local State 或 Cookies）；请确认 Chrome 至少登录过一次。'),
        {code: 'COMPUTER_LOGIN_NOT_FOUND'});
    }
    const key = await readSafeStorageKey();
    return withProfileLock(async () => {
      await mkdir(profileDir, {recursive: true, mode: 0o700});
      await copyFile(localState, path.join(profileDir, 'Local State'));
      // Chrome has used both Default/Cookies and Default/Network/Cookies across
      // versions; write both so the headless build finds the copied session.
      const targets = [
        path.join(profileDir, profileName, 'Network', 'Cookies'),
        path.join(profileDir, profileName, 'Cookies')
      ];
      let cookiesBytes = 0;
      const total = {decrypted: 0, plain: 0, undecryptable: 0};
      for (const targetCookies of targets) {
        await mkdir(path.dirname(targetCookies), {recursive: true, mode: 0o700});
        let copied = false;
        try {
          // A consistent snapshot even while Chrome holds the database open.
          await execFileAsync('sqlite3', [sourceCookies, `.backup '${targetCookies.replace(/'/g, "''")}'`]);
          copied = true;
        } catch {}
        if (!copied) {
          await copyFile(sourceCookies, targetCookies);
          for (const suffix of ['-wal', '-shm', '-journal']) {
            await copyFile(`${sourceCookies}${suffix}`, `${targetCookies}${suffix}`).catch(() => {});
          }
        }
        const stats = await decryptCookieDatabase(targetCookies, key);
        for (const name of Object.keys(total)) total[name] += stats[name];
        cookiesBytes = (await stat(targetCookies)).size;
      }
      await chmod(profileDir, 0o700).catch(() => {});
      const sourceInfo = await stat(sourceCookies).catch(() => null);
      await writeFile(syncMarker, JSON.stringify({at: Date.now(), source: sourceCookies,
        sourceMtimeMs: sourceInfo?.mtimeMs || 0, sourceBytes: sourceInfo?.size || 0}), {mode: 0o600}).catch(() => {});
      return {
        ok: true,
        source: sourceCookies.replace(os.homedir(), '~'),
        profile: profileDir,
        cookiesBytes,
        ...total,
        hint: total.undecryptable
          ? `登录态已导入（${total.decrypted} 条 cookie 已解密）。其中 ${total.undecryptable} 条是 Chrome 新版应用绑定加密（v20），只能在少量站点上缺失登录；如遇登录失效，在浏览器里手动登录一次该站点再同步。`
          : `登录态已导入（${total.decrypted} 条 cookie 已解密，明文只写在项目 .task-tree-runs/browser-profile 内，已忽略版本控制）。之后每次 computer_browser 渲染都会自动带上登录态；Chrome 里的登录变化需要再同步一次。`
      };
    });
  }

  async function history({limit = 20} = {}) {
    const entries = (await readdir(shotDir).catch(() => []))
      .filter(name => name.startsWith('web-') && name.endsWith('.png'))
      .sort()
      .reverse()
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
    const items = [];
    for (const name of entries) {
      const info = await stat(path.join(shotDir, name)).catch(() => null);
      const stamp = name.slice(4, -4);
      items.push({screenshotPath: path.join(shotDir, name), at: info?.mtime?.toISOString?.() || '', bytes: info?.size || 0,
        domPath: path.join(domDir, `web-${stamp}.html`), textPath: path.join(domDir, `web-${stamp}.txt`)});
    }
    return {ok: true, items, gallery: galleryFile};
  }

  async function render({url, width = 1440, height = 900, waitMs = 5000, signal} = {}) {
    const target = String(url || '').trim();
    if (!/^https?:\/\/|^file:\/\/|^chrome:\/\//i.test(target)) {
      throw Object.assign(new Error('只接受 http(s)、file 或 chrome:// 地址'), {code: 'COMPUTER_BROWSER_INVALID_URL'});
    }
    const binary = chromePath || chromeBinary(exists);
    if (!binary) throw Object.assign(new Error('找不到 Chrome/Chromium 可执行文件'), {code: 'COMPUTER_BROWSER_UNAVAILABLE'});
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    await mkdir(shotDir, {recursive: true});
    await mkdir(domDir, {recursive: true});
    const screenshotPath = path.join(shotDir, `web-${stamp}.png`);
    const domPath = path.join(domDir, `web-${stamp}.html`);
    const textPath = path.join(domDir, `web-${stamp}.txt`);
    // First use in a project, and every so often afterwards: carry the user's
    // login over so a logged-in page does not come back anonymous. Failures
    // are not fatal — the page still renders, just without the copied session.
    const hasLogin = exists(path.join(profileDir, 'Default', 'Cookies'))
      || exists(path.join(profileDir, 'Default', 'Network', 'Cookies'));
    let staleLogin = !hasLogin;
    if (!staleLogin) {
      let marker = null;
      try { marker = JSON.parse(await readFile(syncMarker, 'utf8')); } catch { marker = null; }
      staleLogin = !marker || !(Date.now() - Number(marker.at) < LOGIN_REFRESH_MS);
    }
    if (staleLogin) await syncLogin({}).catch(() => {});
    return withProfileLock(async () => {
      const args = [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--hide-scrollbars',
        `--user-data-dir=${profileDir}`,
        `--window-size=${Math.max(320, Math.min(3840, Number(width) || 1440))},${Math.max(240, Math.min(2160, Number(height) || 900))}`,
        // A virtual time budget never settles on a logged-in page: every
        // setInterval/websocket advances the virtual clock and Chrome waits
        // forever. A hard timeout bounds the load instead.
        `--timeout=${Math.max(1000, Math.min(60000, Number(waitMs) || 5000))}`,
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
        const gallery = await refreshGallery();
        return {
          ok: true,
          url: target,
          title: title.replace(/&amp;/g, '&'),
          screenshotPath: shot ? screenshotPath : null,
          screenshotBytes: shot ? shot.size : 0,
          domPath,
          textPath,
          gallery,
          hint: '用 view_image 看 screenshotPath、read_file 读 textPath 或 domPath；用户可在 IDE 里打开 gallery 查看最近渲染过的页面。页面没有出现在屏幕上，也没有抢焦点。'
        };
      } finally {
        for (const dir of [shotDir, domDir]) {
          const entries = await readdir(dir).catch(() => []);
          const web = entries.filter(name => name.startsWith('web-')).sort();
          for (const name of web.slice(0, Math.max(0, web.length - 60))) {
            await rm(path.join(dir, name), {force: true}).catch(() => {});
          }
        }
      }
    });
  }

  return {render, syncLogin, history, profileDir, galleryFile};
}
