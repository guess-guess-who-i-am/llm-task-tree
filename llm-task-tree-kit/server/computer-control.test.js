import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createComputerControl} from './computer-control.js';

function fakeEnvironment({accessibility = true, screenCapture = true, idle = 10, front = 'Finder'} = {}) {
  const calls = [];
  const execFileImpl = async (file, args, options = {}) => {
    calls.push({file, args, input: options.input});
    if (file === 'osascript') {
      const script = args.join(' ');
      if (script.includes('frontmost is true')) return {stdout: front, stderr: ''};
      if (script.includes('unix id of process')) return {stdout: '4242', stderr: ''};
      return {stdout: args.includes('-l') ? '[]' : '', stderr: ''};
    }
    if (file === 'pgrep') return {stdout: '4242', stderr: ''};
    if (file === 'screencapture') {
      const target = args[args.length - 1];
      await writeFile(target, 'png');
      return {stdout: '', stderr: ''};
    }
    if (file === 'open') return {stdout: '', stderr: ''};
    return {stdout: '', stderr: ''};
  };
  const runHelperImpl = async payload => {
    calls.push({file: 'helper', payload});
    if (payload.action === 'probe') return JSON.stringify({ok: true, accessibility, screenCapture, idleSeconds: idle});
    if (payload.action === 'request') return JSON.stringify({ok: true, accessibilityRequested: true, screenCaptureRequested: true});
    if (payload.action === 'idle') return JSON.stringify({ok: true, idleSeconds: idle});
    return JSON.stringify({ok: true, action: payload.action});
  };
  return {calls, execFileImpl, runHelperImpl};
}

const temp = async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'computer-control-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
};

test('mouse and keyboard refuse to run without Accessibility', async t => {
  const projectRoot = await temp(t);
  const {execFileImpl} = fakeEnvironment({accessibility: false});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl});
  await assert.rejects(control.click({x: 10, y: 20}), error => error.code === 'COMPUTER_PERMISSION_REQUIRED' && error.permission === 'accessibility');
  await assert.rejects(control.type({text: 'hi'}), error => error.code === 'COMPUTER_PERMISSION_REQUIRED');
});

test('destructive actions need the user approval, then run once', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});

  await assert.rejects(control.click({x: 5, y: 5, destructive: true}),
    error => error.code === 'COMPUTER_CONFIRMATION_REQUIRED');

  const request = await control.confirm({action: 'request', actionText: '点击删除按钮', why: '清理旧数据'});
  assert.equal(request.status, 'pending');
  await assert.rejects(control.click({x: 5, y: 5, destructive: true, confirmationId: request.confirmationId}),
    error => error.code === 'COMPUTER_CONFIRMATION_REQUIRED');

  await control.approveFromUserMessage({content: '确认'});
  const done = await control.click({x: 5, y: 5, destructive: true, confirmationId: request.confirmationId});
  assert.equal(done.ok, true);
  const helperCall = calls.filter(call => call.file === 'helper').map(call => call.payload).at(-1);
  assert.equal(helperCall.action, 'click');
  assert.equal(helperCall.x, 5);

  await assert.rejects(control.click({x: 5, y: 5, destructive: true, confirmationId: request.confirmationId}),
    error => error.code === 'COMPUTER_CONFIRMATION_REQUIRED');
});

test('screenshots go through screencapture and can be cropped to an area', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  const shot = await control.screenshot({area: {x: 10, y: 20, width: 300, height: 200}});
  assert.equal(shot.ok, true);
  assert.ok(existsSync(shot.path));
  const capture = calls.find(call => call.file === 'screencapture');
  assert.deepEqual(capture.args.slice(0, 3), ['-x', '-R', '10,20,300,200']);
});

test('chrome:// pages open through the browser scripting interface, not open -a', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  const opened = await control.app({action: 'open_url', app: 'Google Chrome', url: 'chrome://inspect/#remote-debugging'});
  assert.equal(opened.ok, true);
  const script = calls.filter(call => call.file === 'osascript').map(call => call.args.join(' ')).join('\n');
  assert.match(script, /make new tab at end of tabs of window 1 with properties/);
  assert.ok(!calls.some(call => call.file === 'open' && call.args.includes('chrome://inspect/#remote-debugging')),
    'the open command must not be used for chrome:// URLs');
});

test('typing sends the exact text to the helper', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  await control.type({text: '你好 world'});
  const payload = calls.filter(call => call.file === 'helper').map(call => call.payload).at(-1);
  assert.equal(payload.action, 'type');
  assert.equal(payload.text, '你好 world');
});

test('dialogs are read from the real accessibility tree, not guessed from pixels', async t => {
  const projectRoot = await temp(t);
  const calls = [];
  const execFileImpl = async (file, args) => {
    calls.push({file, args});
    if (file !== 'osascript') return {stdout: '', stderr: ''};
    return {stdout: JSON.stringify([{app: 'Google Chrome', role: 'AXWindow', subrole: 'AXDialog',
      name: '保存密码？', buttons: ['保存', '不保存'], position: [600, 300], size: [400, 200]}]), stderr: ''};
  };
  const runHelperImpl = async payload => JSON.stringify({ok: true, accessibility: true, screenCapture: true});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  const result = await control.dialogs({app: 'Google Chrome'});
  assert.equal(result.dialogs.length, 1);
  assert.deepEqual(result.dialogs[0].buttons, ['保存', '不保存']);
  assert.match(result.hint, /computer_press_button/);
});

test('a dialog button is pressed by name without coordinates', async t => {
  const projectRoot = await temp(t);
  const calls = [];
  const execFileImpl = async (file, args) => {
    calls.push({file, args});
    return {stdout: '', stderr: ''};
  };
  const runHelperImpl = async () => JSON.stringify({ok: true, accessibility: true, screenCapture: true});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  await control.pressButton({app: 'Google Chrome', button: '允许'});
  const script = calls.find(call => call.file === 'osascript').args.join(' ');
  assert.match(script, /click button "允许" of window 1/);
  assert.match(script, /process "Google Chrome"/);
});

test('a pending destructive action tells the agent to keep working', async t => {
  const projectRoot = await temp(t);
  const {execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  const request = await control.confirm({action: 'request', actionText: '点击删除'});
  assert.match(request.hint, /继续做其他/);
  await assert.rejects(control.click({x: 1, y: 2, destructive: true, confirmationId: request.confirmationId}),
    error => /继续其他独立工作|不要空等/.test(error.message));
});


test('clicking with app never moves the shared cursor and targets that process', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment({idle: 0.2, front: 'Finder'});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  await control.click({x: 700, y: 400, app: 'Google Chrome'});
  const payload = calls.filter(call => call.file === 'helper').map(call => call.payload).at(-1);
  assert.equal(payload.action, 'click');
  assert.equal(payload.pid, 4242);
  assert.ok(!('move' === payload.action));
});

test('foreground input waits while the user is active, but background input to another app is allowed', async t => {
  const projectRoot = await temp(t);
  const {execFileImpl, runHelperImpl} = fakeEnvironment({idle: 0.2, front: 'Finder'});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  await assert.rejects(control.click({x: 10, y: 10}), error => error.code === 'COMPUTER_USER_ACTIVE');
  await control.click({x: 700, y: 400, app: 'Google Chrome'});
});

test('typing into the app the user is currently using waits, but into a background app does not', async t => {
  const projectRoot = await temp(t);
  const active = fakeEnvironment({idle: 0.3, front: 'Google Chrome'});
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl: active.execFileImpl, runHelperImpl: active.runHelperImpl});
  await assert.rejects(control.type({text: 'hi', app: 'Google Chrome'}), error => error.code === 'COMPUTER_USER_ACTIVE');
  const background = fakeEnvironment({idle: 0.3, front: 'Finder'});
  const other = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl: background.execFileImpl, runHelperImpl: background.runHelperImpl});
  await other.type({text: 'hi', app: 'Google Chrome'});
  const payload = background.calls.filter(call => call.file === 'helper').map(call => call.payload).at(-1);
  assert.equal(payload.pid, 4242);
});

test('opening a URL does not steal focus unless activate is requested', async t => {
  const projectRoot = await temp(t);
  const {calls, execFileImpl, runHelperImpl} = fakeEnvironment();
  const control = createComputerControl({projectRoot, taskId: 'job-a', execFileImpl, runHelperImpl});
  await control.app({action: 'open_url', app: 'Google Chrome', url: 'chrome://inspect'});
  const quiet = calls.filter(call => call.file === 'osascript').map(call => call.args.join(' ')).join('\n');
  assert.ok(!/activate/.test(quiet), 'background open_url must not activate Chrome');
  await control.app({action: 'open_url', app: 'Google Chrome', url: 'chrome://inspect', activate: true});
  const loud = calls.filter(call => call.file === 'osascript').map(call => call.args.join(' ')).join('\n');
  assert.match(loud, /activate/);
});
