import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runtimeRevision, projectServiceIdle } from '../server/runtime-revision.js';
import { startProjectService } from '../server/shared-runtime-service.js';

const run = promisify(execFile);
const [mode, stubDir, projectRoot, port, host, envFile] = process.argv.slice(2);
const kitRoot = path.resolve(import.meta.dirname, '..');
if (process.platform !== 'darwin') throw new Error('macOS project service requires launchd');

if (mode === 'serve') {
  const service=await startProjectService({kitDir:kitRoot,projectRoot,stubDir,port,host,envFile});
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>service.stop(signal));
  process.exit(await service.done);
} else if (mode === 'start') {
  const label = 'local.task-tree.project-' + createHash('sha256').update(projectRoot).digest('hex').slice(0, 16);
  const domain = `gui/${process.getuid()}`;
  const file = path.join(os.homedir(), 'Library/LaunchAgents', label + '.plist');
  const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const args = [process.execPath, path.join(kitRoot, 'scripts/project-service-macos.mjs'), 'serve', stubDir, projectRoot, port, host, envFile];
  const revision = await runtimeRevision(kitRoot);
  // Only paths and normal executable search paths are persisted, never inherited API keys.
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(value => `<string>${xml(value)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(projectRoot)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path.dirname(process.execPath))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string><key>TASK_TREE_RUNTIME_REVISION</key><string>${revision}</string></dict>
<key>RunAtLoad</key><false/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>2</integer>
<key>StandardOutPath</key><string>/dev/null</string>
<key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>\n`;
  const previous = await readFile(file, 'utf8').catch(() => '');
  const registered = await run('launchctl', ['print', `${domain}/${label}`]).then(() => true, () => false);
  if (!registered && await fetch(`http://${host}:${port}/api/project`, {signal:AbortSignal.timeout(1500)}).then(r=>r.ok,()=>false)) {
    console.warn('端口已有非托管服务；保留现有进程，不创建竞争监听。');
    process.exit(0);
  }
  if (registered && previous !== plist) {
    const url = `http://${host}:${port}`;
    // "Not answering" and "busy" are different states. A service that is down
    // (idle shutdown, crash, reboot) owns no work, so refusing to start it left
    // the project unopenable until the user found launchctl. Only a reachable
    // service with active runs may postpone the update.
    const serving = await fetch(`${url}/api/project`, {signal:AbortSignal.timeout(1500)})
      .then(r=>r.ok,()=>false);
    const idle = serving ? await projectServiceIdle(url, projectRoot) : true;
    if (!idle) {
      console.warn('IDE更新已就绪；当前服务仍有任务，保留运行，待任务结束后自动更新。');
      process.exit(0);
    }
    await run('launchctl', ['bootout', `${domain}/${label}`]);
    // The supervisor forwards SIGTERM, but the child may take time to exit.
    // Do not race a new server against the old listener on the same port.
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && await fetch(`${url}/api/project`, {signal:AbortSignal.timeout(500)}).then(r=>r.ok,()=>false)) {
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    // launchctl bootout may return before the job is fully unregistered.
    // Bootstrap during that gap fails with EIO even when the plist is valid.
    while (Date.now() < deadline && await run('launchctl', ['print', `${domain}/${label}`]).then(()=>true,()=>false)) {
      await new Promise(resolve=>setTimeout(resolve,50));
    }
  }
  if (previous !== plist) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, plist, { mode: 0o600 });
  }
  // On-demand: the job is registered but not launched at login, so opening a
  // project is what starts it. Bootstrap only registers, so always kickstart.
  if (!registered || previous !== plist) await run('launchctl', ['bootstrap', domain, file]);
  await run('launchctl', ['kickstart', `${domain}/${label}`]);
} else throw new Error('Expected start or serve');
