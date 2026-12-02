import {execFile,spawn} from 'node:child_process';
import {mkdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {approveComputerGuidance,computerApprovalStatus,consumeComputerApproval,requestComputerApproval} from './computer-approvals.js';

const execFileAsync = promisify(execFile);
const helperFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'computer-helper.py');

// The host runs as a launchd process without a bundle. macOS attributes
// Accessibility and Screen Recording to the responsible binary, so these checks
// must run inside the helper (same process tree as the agent's commands).
export function computerControlAvailable(platform = process.platform) {
  return platform === 'darwin';
}

function appleScript(script) {
  return ['-e', script];
}

// AppleScript string literal escaping for app/window/button names.
function asString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function chromeLike(app) {
  return /chrome|chromium|brave|edge|arc/i.test(String(app || ''));
}

function safariLike(app) {
  return /safari/i.test(String(app || ''));
}

export function createComputerControl({
  projectRoot,
  taskId = '',
  platform = process.platform,
  pythonPath = '/usr/bin/python3',
  helper = helperFile,
  execFileImpl = execFileAsync,
  runHelperImpl
} = {}) {
  if (!projectRoot) throw new Error('computer control needs projectRoot');
  const root = path.resolve(projectRoot);

  // execFile has no stdin option, and the helper reads its request from stdin;
  // spawn keeps the pipe open until the JSON payload is fully written.
  function spawnHelper(payload) {
    return new Promise((resolve, reject) => {
      const child = spawn(pythonPath, ['-I', helper], {stdio: ['pipe', 'pipe', 'pipe']});
      let stdout = '', stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(Object.assign(new Error('电脑操控助手超时'), {code: 'COMPUTER_HELPER_TIMEOUT'}));
      }, 30000);
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.on('error', error => { clearTimeout(timer); reject(Object.assign(new Error(`电脑操控助手启动失败：${error.message}`), {code: 'COMPUTER_HELPER_FAILED'})); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0 && !stdout.trim()) {
          reject(Object.assign(new Error(`电脑操控助手执行失败：${stderr.trim() || `exit ${code}`}`), {code: 'COMPUTER_HELPER_FAILED'}));
          return;
        }
        resolve(stdout);
      });
      child.stdin.end(JSON.stringify(payload));
    });
  }

  async function runHelper(payload) {
    if (!computerControlAvailable(platform)) {
      throw Object.assign(new Error('电脑操控目前只支持 macOS'), {code: 'COMPUTER_UNSUPPORTED_PLATFORM'});
    }
    const stdout = runHelperImpl ? await runHelperImpl(payload) : await spawnHelper(payload);
    let parsed;
    try {
      parsed = JSON.parse(String(stdout).trim() || '{}');
    } catch {
      throw Object.assign(new Error('电脑操控助手返回了无法解析的结果'), {code: 'COMPUTER_HELPER_INVALID'});
    }
    if (parsed.ok === false) {
      throw Object.assign(new Error(parsed.error || '电脑操控失败'), {code: 'COMPUTER_ACTION_FAILED'});
    }
    return parsed;
  }

  async function osascript(args) {
    try {
      const result = await execFileImpl('osascript', args, {maxBuffer: 4 * 1024 * 1024, timeout: 30000});
      return String(result.stdout || '').trim();
    } catch (error) {
      throw Object.assign(new Error(`AppleScript 执行失败：${String(error.stderr || error.message).trim()}`), {code: 'COMPUTER_APPLESCRIPT_FAILED'});
    }
  }

  async function ensurePermissions({needAccessibility = false, needScreenCapture = false} = {}) {
    const status = await runHelper({action: 'probe'});
    if (needAccessibility && !status.accessibility) {
      throw Object.assign(new Error('缺少辅助功能授权：在系统设置 → 隐私与安全性 → 辅助功能 中添加 IDE 宿主 node 可执行文件，然后重试。可用 computer_permissions(action="request") 触发系统提示。'),
        {code: 'COMPUTER_PERMISSION_REQUIRED', permission: 'accessibility'});
    }
    if (needScreenCapture && !status.screenCapture) {
      throw Object.assign(new Error('缺少屏幕录制授权：在系统设置 → 隐私与安全性 → 屏幕与系统音频录制 中添加 IDE 宿主 node 可执行文件，然后重试。可用 computer_permissions(action="request") 触发系统提示。'),
        {code: 'COMPUTER_PERMISSION_REQUIRED', permission: 'screen-capture'});
    }
    return status;
  }

  async function frontmostApp() {
    try {
      return (await osascript(appleScript('tell application "System Events" to get name of first process whose frontmost is true'))).trim();
    } catch {
      return '';
    }
  }

  async function pidOf(app) {
    const name = String(app || '').trim();
    if (!name) throw new Error('后台操作需要 app 名称来定位目标进程');
    try {
      const raw = await osascript(appleScript(`tell application "System Events" to get unix id of process ${asString(name)}`));
      const pid = Number(String(raw).trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {}
    try {
      const {stdout} = await execFileImpl('pgrep', ['-x', name], {timeout: 5000});
      const pid = Number(String(stdout || '').trim().split(/\s+/)[0]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {}
    throw Object.assign(new Error(`找不到应用「${name}」的运行进程`), {code: 'COMPUTER_APP_NOT_RUNNING', app: name});
  }

  // The user's own input always wins. Foreground input, and background input to
  // the app the user is currently typing in, wait until the machine is idle.
  async function assertUserNotBusy({app} = {}) {
    const status = await runHelper({action: 'idle'});
    const idle = Number(status.idleSeconds);
    const front = app ? await frontmostApp() : '';
    const sameAppFrontmost = Boolean(app && front && front.toLowerCase() === String(app).toLowerCase());
    if (idle < 2 && (!app || sameAppFrontmost)) {
      throw Object.assign(new Error(`用户正在使用这台电脑（${idle.toFixed(1)} 秒前还有键鼠输入${sameAppFrontmost ? '，且目标应用在前台' : ''}）。稍后重试，或用 computer_dialogs/computer_windows 先做不打扰的操作。`),
        {code: 'COMPUTER_USER_ACTIVE', idleSeconds: idle, frontmost: front});
    }
    return {idle, front};
  }

  async function confirmIfDestructive(args) {
    if (!args.destructive) return null;
    return consumeComputerApproval({projectRoot: root, id: args.confirmationId, taskId});
  }

  const control = {
    async permissions({action = 'status'} = {}) {
      if (action === 'request') {
        const requested = await runHelper({action: 'request'});
        // Opening the panes lets the user flip the switch the OS prompt points at.
        await execFileImpl('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']).catch(() => {});
        await execFileImpl('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']).catch(() => {});
        return {...requested, hint: '系统会弹出授权提示；若未出现，在系统设置中手动添加 IDE 宿主的 node 可执行文件，然后重启 IDE 服务。'};
      }
      return runHelper({action: 'probe'});
    },

    async screenshot({path: target, area} = {}) {
      await ensurePermissions({needScreenCapture: true});
      const file = target ? path.resolve(root, String(target))
        : path.join(root, '.task-tree-runs', 'screenshots', `screen-${Date.now()}.png`);
      await mkdir(path.dirname(file), {recursive: true});
      const args = ['-x'];
      // A zero/negative size is not a crop request; passing it to screencapture
      // makes the whole capture fail and hides the real screen.
      const crop = area && Number(area.width) > 0 && Number(area.height) > 0;
      if (crop) {
        args.push('-R', `${Math.round(Number(area.x) || 0)},${Math.round(Number(area.y) || 0)},${Math.round(Number(area.width))},${Math.round(Number(area.height))}`);
      }
      args.push(file);
      await execFileImpl('screencapture', args, {timeout: 30000});
      const info = await stat(file);
      return {ok: true, path: file, bytes: info.size, hint: '用 view_image 读取该文件查看画面。'};
    },

    async windows({app} = {}) {
      await ensurePermissions({needAccessibility: true});
      const script = app
        ? `const se=Application('System Events');const p=se.processes.byName(${JSON.stringify(String(app))});
           JSON.stringify(p.windows().map(w=>({name:w.name(),position:w.position(),size:w.size()})))`
        : `const se=Application('System Events');
           JSON.stringify(se.processes().filter(p=>!p.backgroundOnly()).map(p=>({app:p.name(),
             windows:p.windows().map(w=>({name:w.name(),position:w.position(),size:w.size()}))})).filter(p=>p.windows.length))`;
      const raw = await osascript(['-l', 'JavaScript', ...appleScript(script)]);
      let parsed;
      try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
      return {ok: true, windows: parsed};
    },

    async click(args = {}) {
      await ensurePermissions({needAccessibility: true});
      await confirmIfDestructive(args);
      const app = String(args.app || '').trim();
      if (app) {
        await assertUserNotBusy({app});
        const pid = await pidOf(app);
        return runHelper({action: 'click', x: args.x, y: args.y, button: args.button || 'left', count: args.count || 1, pid});
      }
      await assertUserNotBusy({});
      return runHelper({action: 'click', x: args.x, y: args.y, button: args.button || 'left', count: args.count || 1});
    },

    async move(args = {}) {
      await ensurePermissions({needAccessibility: true});
      await assertUserNotBusy({});
      return runHelper({action: 'move', x: args.x, y: args.y});
    },

    async scroll(args = {}) {
      await ensurePermissions({needAccessibility: true});
      await confirmIfDestructive(args);
      const app = String(args.app || '').trim();
      if (app) {
        await assertUserNotBusy({app});
        const pid = await pidOf(app);
        return runHelper({action: 'scroll', x: args.x ?? 0, y: args.y ?? 0, dx: args.dx || 0, dy: args.dy || 0, pid});
      }
      await assertUserNotBusy({});
      return runHelper({action: 'scroll', x: args.x ?? 0, y: args.y ?? 0, dx: args.dx || 0, dy: args.dy || 0});
    },

    async type(args = {}) {
      await ensurePermissions({needAccessibility: true});
      await confirmIfDestructive(args);
      const app = String(args.app || '').trim();
      if (app) {
        await assertUserNotBusy({app});
        const pid = await pidOf(app);
        return runHelper({action: 'type', text: String(args.text || ''), pid});
      }
      await assertUserNotBusy({});
      return runHelper({action: 'type', text: String(args.text || '')});
    },

    async key(args = {}) {
      await ensurePermissions({needAccessibility: true});
      await confirmIfDestructive(args);
      const app = String(args.app || '').trim();
      if (app) {
        await assertUserNotBusy({app});
        const pid = await pidOf(app);
        return runHelper({action: 'key', keys: String(args.keys || ''), pid});
      }
      await assertUserNotBusy({});
      return runHelper({action: 'key', keys: String(args.keys || '')});
    },

    async app(args = {}) {
      const action = String(args.action || '').toLowerCase();
      const app = String(args.app || '').trim();
      if (action === 'list') {
        await ensurePermissions({needAccessibility: true});
        const raw = await osascript(['-l', 'JavaScript', ...appleScript(`JSON.stringify(Application('System Events').processes().filter(p=>!p.backgroundOnly()).map(p=>p.name()))`)]);
        let names = [];
        try { names = JSON.parse(raw || '[]'); } catch { names = []; }
        return {ok: true, apps: names};
      }
      if (action === 'activate' || action === 'quit') {
        if (!app) throw new Error('app 需要应用名称');
        // Activating takes the user's focus away; only do it while they are idle.
        if (action === 'activate') await assertUserNotBusy({});
        await osascript([...appleScript(`tell application ${JSON.stringify(app)} to ${action === 'activate' ? 'activate' : 'quit'}`)]);
        return {ok: true, action, app};
      }
      if (action === 'open_url') {
        const url = String(args.url || '').trim();
        if (!url) throw new Error('open_url 需要 url');
        const activate = args.activate === true;
        if (chromeLike(app)) {
          const script = `tell application ${JSON.stringify(app)}
            ${activate ? 'activate' : ''}
            if (count of windows) = 0 then make new window
            make new tab at end of tabs of window 1 with properties {URL:${JSON.stringify(url)}}
            set active tab index of window 1 to (count of tabs of window 1)
          end tell`;
          await osascript(appleScript(script));
        } else if (safariLike(app)) {
          const script = `tell application "Safari"
            ${activate ? 'activate' : ''}
            if (count of windows) = 0 then make new document
            set URL of current tab of window 1 to ${JSON.stringify(url)}
          end tell`;
          await osascript(appleScript(script));
        } else {
          await execFileImpl('open', ['-a', app || 'Safari', url], {timeout: 30000});
        }
        return {ok: true, action, app, url, hint: '用 computer_screenshot 或 computer_windows 回读实际页面，不要凭命令成功就声称已打开。'};
      }
      throw new Error(`未知的 app action：${action}（支持 list/activate/quit/open_url）`);
    },

    async dialogs({app} = {}) {
      await ensurePermissions({needAccessibility: true});
      const source = `const se=Application('System Events');
        const out=[];
        const procs=${app ? '[]' : 'se.processes()'};
        ${app ? `let p=null;try{p=se.processes.byName(${JSON.stringify(String(app))});}catch(e){}`
          : `procs.forEach(p=>{`}
        if(p){
          let ws=[];try{ws=p.windows();}catch(e){ws=[];}
          ws.forEach(w=>{
            let role='',subrole='',name='';
            try{role=w.role();}catch(e){}
            try{subrole=w.subrole();}catch(e){}
            try{name=w.name();}catch(e){}
            if(!/AXDialog|AXSheet|AXSystemDialog|AXAlert/i.test(role+' '+subrole))return;
            let buttons=[];try{buttons=w.buttons().map(b=>b.name());}catch(e){}
            let position=[],size=[];
            try{position=w.position();}catch(e){}
            try{size=w.size();}catch(e){}
            out.push({app:p.name(),role,subrole,name,buttons,position,size});
          });
        }
        ${app ? '' : `});`}
        JSON.stringify(out)`;
      const raw = await osascript(['-l', 'JavaScript', ...appleScript(source)]);
      let parsed = [];
      try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
      // Windows without buttons are usually overlays or panels, not prompts the
      // agent can act on; keep them but say so instead of letting the model
      // chase a dialog it cannot press.
      const dialogs = parsed.map(dialog => ({...dialog, actionable: Array.isArray(dialog.buttons) && dialog.buttons.length > 0}));
      return {ok: true, dialogs,
        hint: dialogs.some(dialog => dialog.actionable)
          ? '这些是当前弹出的对话框及其按钮；确认这是预期的弹窗后，用 computer_press_button 处理，或截图回读再决定。'
          : dialogs.length ? '检测到的窗口没有可点击按钮（多为系统浮层或面板），不是需要处理的弹窗；不要为它们空等。' : '当前没有检测到对话框。'};
    },

    async pressButton(args = {}) {
      await ensurePermissions({needAccessibility: true});
      const appName = String(args.app || '').trim();
      const button = String(args.button || '').trim();
      if (!appName || !button) throw new Error('press_button 需要 app 和 button');
      const windowName = String(args.window || '').trim();
      const target = windowName ? `window ${asString(windowName)}` : 'window 1';
      const script = `tell application "System Events" to tell process ${asString(appName)} to click button ${asString(button)} of ${target}`;
      await osascript(appleScript(script));
      return {ok: true, app: appName, button, window: windowName || 'window 1',
        hint: '用 computer_dialogs 或 computer_screenshot 回读，确认弹窗已关闭；点击成功不等于页面状态正确。'};
    },

    async pressAt(args = {}) {
      await ensurePermissions({needAccessibility: true});
      return runHelper({action: 'axPress', x: args.x, y: args.y});
    },

    async hit(args = {}) {
      await ensurePermissions({needAccessibility: true});
      return runHelper({action: 'axHit', x: args.x, y: args.y});
    },

    async confirm(args = {}) {
      const action = String(args.action || '').toLowerCase();
      if (action === 'request') {
        const record = await requestComputerApproval({projectRoot: root, taskId, action: args.actionText || args.description, why: args.why});
        return {ok: true, status: record.status, confirmationId: record.id, expiresInMs: record.expiresAt - Date.now(),
          hint: '该动作已登记为待确认。把动作和影响告诉用户，然后继续做其他不依赖它的工作，不要空等或停住整个任务；用户回复确认后用同一个 confirmationId 重试。'};
      }
      if (action === 'status') {
        const record = await computerApprovalStatus({projectRoot: root, id: args.confirmationId});
        return {ok: true, record};
      }
      throw new Error('confirm 只支持 request/status');
    },

    // Host-side hook: a user message that contains an approval word approves the
    // pending request for that branch. Ordinary chat never approves.
    async approveFromUserMessage({content, targetTaskId = taskId}) {
      return approveComputerGuidance({projectRoot: root, taskId: targetTaskId, content});
    }
  };
  return control;
}
