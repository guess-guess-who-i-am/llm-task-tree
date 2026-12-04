import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/page-boot.js', import.meta.url), 'utf8');
function fixture(appFetch) {
  let now = 0, next = 0;
  const timers = new Map(), executed = [], requests = [];
  const panel = { hidden: false, dataset: {}, removeAttribute() {}, setAttribute() {} };
  const message = { textContent: '' };
  const window = { addEventListener() {} };
  const schedule = (callback, ms) => { const id = ++next; timers.set(id, { at: now + ms, callback }); return id; };
  const document = {
    getElementById: id => id === 'pageBootMessage' ? message : panel,
    documentElement: { removeAttribute() {} }, addEventListener() {},
    createElement: tag => ({ tag, remove() {} }),
    head: { append(element) {
      if (element.tag === 'link') queueMicrotask(() => element.onload?.());
      else {
        executed.push(element.textContent);
        if (element.textContent.includes('sourceURL=http://fixture/app.js')) window.taskTreeBoot.ready();
      }
    } }
  };
  const context = vm.createContext({ window, document, location: { href: 'http://fixture/' },
    URL, AbortController, TextDecoder, setTimeout: schedule, clearTimeout: id => timers.delete(id),
    fetch: async (url, options) => {
      requests.push(url);
      return url === '/app.js' ? appFetch(options.signal, schedule) : new Response('// fixture');
    } });
  vm.runInContext(source, context);
  const pending = window.taskTreeBoot.start();
  const flush = async () => { await new Promise(setImmediate); for (let n = 0; n < 80; n++) await Promise.resolve(); };
  return { window, message, requests, executed, timers, pending, flush,
    async advance(ms) {
      await flush();
      const end = now + ms;
      while (true) {
        const item = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!item) break;
        now = item[1].at; timers.delete(item[0]); item[1].callback(); await flush();
      }
      now = end; await flush();
    }
  };
}

test('a progressing stream lasting over 30 seconds executes once with intact UTF-8', async () => {
  const text = '// 慢连接也要完整下载';
  const bytes = new TextEncoder().encode(text);
  const f = fixture((signal, schedule) => new Response(new ReadableStream({ start(controller) {
    // Split a Chinese character between chunks to exercise streaming decoding.
    schedule(() => controller.enqueue(bytes.slice(0, 4)), 8000);
    schedule(() => controller.enqueue(bytes.slice(4, 6)), 24000);
    schedule(() => { controller.enqueue(bytes.slice(6)); controller.close(); }, 40000);
    signal.addEventListener('abort', () => controller.error(signal.reason));
  } })));
  await f.advance(41000); await f.pending;
  assert.equal(f.window.taskTreeBoot.state, 'ready');
  assert.equal(f.requests.filter(url => url === '/app.js').length, 1);
  assert.equal(f.executed.filter(script => script.startsWith(text)).length, 1);
  assert.equal(f.timers.size, 0);
});

test('a stalled script reports its URL, never executes partial content and can retry', async () => {
  let restored = false;
  const f = fixture(signal => restored ? new Response('// restored') : new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('// incomplete'));
    signal.addEventListener('abort', () => controller.error(signal.reason));
  } })));
  await f.advance(92000); await f.pending;
  assert.equal(f.window.taskTreeBoot.state, 'failed');
  assert.match(f.message.textContent, /app\.js.*30 秒.*字节/);
  assert.doesNotMatch(f.message.textContent, /aborted without reason/);
  assert.equal(f.executed.some(script => script.includes('// incomplete')), false);
  assert.equal(f.requests.filter(url => url === '/app.js').length, 3);
  assert.equal(f.timers.size, 0);
  restored = true;
  const retry = f.window.taskTreeBoot.start(); await f.flush(); await retry;
  assert.equal(f.window.taskTreeBoot.state, 'ready');
  assert.equal(f.requests.filter(url => url === '/browser-session.js').length, 1);
});
