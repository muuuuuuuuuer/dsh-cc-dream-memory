// 无头 Edge（或 Chrome），通过 DevTools 协议驱动，以 file:// 打开游戏。不下载任何浏览器或依赖。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSERS = [
  process.env.GAME_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);

// 在页面脚本之前注入：记录 Canvas 文字、颜色和页面错误。
const HOOK = `(() => {
  const log = window.__gm = { text: [], colors: [], errors: [] };
  const P = CanvasRenderingContext2D.prototype;
  for (const m of ['fillText', 'strokeText']) {
    const orig = P[m];
    P[m] = function (t, ...rest) { log.text.push(String(t)); return orig.call(this, t, ...rest); };
  }
  const desc = {};
  for (const prop of ['fillStyle', 'strokeStyle', 'shadowColor']) {
    const d = desc[prop] = Object.getOwnPropertyDescriptor(P, prop);
    Object.defineProperty(P, prop, { configurable: true, get() { return d.get.call(this); },
      set(v) { if (typeof v === 'string') log.colors.push(v); d.set.call(this, v); } });
  }
  const stop = CanvasGradient.prototype.addColorStop;
  CanvasGradient.prototype.addColorStop = function (o, c) { log.colors.push(String(c)); return stop.call(this, o, c); };
  let probe;
  log.norm = (c) => {
    probe ??= document.createElement('canvas').getContext('2d');
    desc.fillStyle.set.call(probe, '#010203');
    desc.fillStyle.set.call(probe, c);
    const v = desc.fillStyle.get.call(probe);
    return v === '#010203' && String(c).trim().toLowerCase() !== '#010203' ? null : v;
  };
  addEventListener('error', (e) => log.errors.push(String(e.message || e.type)), true);
})();`;

// 在页面里收集一次：Canvas 记录 + DOM 文字与颜色，颜色统一成 #rrggbb 或 rgba()。
const COLLECT = `(() => {
  const log = window.__gm;
  if (!log) return { text: [], colors: [], errors: ['hook missing'] };
  const text = [...log.text, document.title];
  const raw = [...log.colors];
  for (const el of document.querySelectorAll('html, body, body *')) {
    const cs = getComputedStyle(el);
    const shown = el === document.documentElement || el === document.body || el.offsetWidth || el.offsetHeight;
    if (!shown || cs.visibility === 'hidden' || cs.display === 'none') continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean);
    if (own.length && !['SCRIPT', 'STYLE'].includes(el.tagName)) { text.push(...own); raw.push(cs.color); }
    if (!/^rgba\\(\\d+, \\d+, \\d+, 0\\)$|^transparent$/u.test(cs.backgroundColor)) raw.push(cs.backgroundColor);
  }
  const colors = raw.map((c) => log.norm(c) ?? ('invalid:' + c));
  const errors = [...log.errors];
  log.text.length = 0; log.colors.length = 0; log.errors.length = 0;
  return { text, colors, errors };
})()`;

const KEYS = {
  a: ['a', 'KeyA', 65], d: ['d', 'KeyD', 68], p: ['p', 'KeyP', 80], 1: ['1', 'Digit1', 49], 2: ['2', 'Digit2', 50],
  ' ': [' ', 'Space', 32], Escape: ['Escape', 'Escape', 27], ArrowLeft: ['ArrowLeft', 'ArrowLeft', 37], ArrowRight: ['ArrowRight', 'ArrowRight', 39],
};

export async function openGame(file) {
  const exe = BROWSERS.find((f) => fs.existsSync(f));
  if (!exe) throw new Error('No Edge or Chrome found; set GAME_BROWSER.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-grade-'));
  const child = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch { await sleep(100); }
  }
  if (!port) { child.kill(); throw new Error('Browser did not open a DevTools port'); }
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    target = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
    if (!target) await sleep(100);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools socket failed')); });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else for (const fn of listeners) fn(msg);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, { res, rej });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const errors = [];
  const acc = { text: [], colors: [] };
  listeners.add((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url ?? ''));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  const url = pathToFileURL(file).href;

  const page = {
    errors,
    acc,
    async ev(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async collect() {
      const got = await page.ev(COLLECT).catch(() => ({ text: [], colors: [], errors: [] }));
      acc.text.push(...got.text);
      acc.colors.push(...got.colors);
      errors.push(...got.errors);
      return got;
    },
    // 重新载入页面（同一浏览器配置，本地存储保留）。载入前先收走上一页的记录。
    async load() {
      if (page.loaded) await page.collect();
      const loaded = new Promise((res) => {
        const fn = (m) => { if (m.method === 'Page.loadEventFired') { listeners.delete(fn); res(); } };
        listeners.add(fn);
      });
      await send('Page.navigate', { url });
      await Promise.race([loaded, sleep(8000)]);
      await sleep(250);
      page.loaded = true;
      await page.ev('window.focus()').catch(() => {});
    },
    async key(name, type) {
      const [key, code, vk] = KEYS[name];
      await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(type === 'keyDown' && key.length === 1 ? { text: key } : {}) });
    },
    async press(name) { await page.key(name, 'keyDown'); await page.key(name, 'keyUp'); await sleep(60); },
    state: () => page.ev('JSON.parse(JSON.stringify(window.__game.state()))'),
    // 以 50 毫秒为一步推进，避免一次大步长让方块穿过玩家。
    advance: (ms) => page.ev(`(() => { for (let t = 0; t < ${ms}; t += 50) window.__game.step(50); })()`),
    until: (cond, ms) => page.ev(`(() => { for (let t = 0; t < ${ms}; t += 50) { window.__game.step(50); const s = window.__game.state(); if (${cond}) return true; } return false; })()`),
    sleep,
    async close() {
      if (page.loaded) await page.collect();
      ws.close();
      child.kill();
      for (let i = 0; i < 20; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(200); }
      }
    },
  };
  return page;
}
