const { app, BrowserWindow, Menu, shell } = require('electron');
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const DEFAULT_URL = 'http://127.0.0.1:3080/';
const CMD = 'npx @deepseek-ai/dsh web --no-open';
const RETRY_MS = 2000;

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let child = null;        // فقط اگر خودمان سرور را اجرا کرده باشیم
let timer = null;
let printedUrl = null;   // آدرس توکن‌دار که dsh چاپ می‌کند
let outBuf = '';
const allowed = new Set();

function allow(u) {
  const o = new URL(u);
  allowed.add(o.origin);
  if (o.hostname === '127.0.0.1') allowed.add(`${o.protocol}//localhost:${o.port}`);
  if (o.hostname === 'localhost') allowed.add(`${o.protocol}//127.0.0.1:${o.port}`);
}
allow(DEFAULT_URL);

function page(title, msg) {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(
    `<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#111;color:#bbb;font-family:system-ui,sans-serif">
<div style="text-align:center;max-width:520px;padding:0 24px"><div style="font-size:18px">${title}</div>
<div style="margin-top:8px;font-size:13px;opacity:.7;line-height:1.6">${msg}</div></div></body>`);
}
const LOADING = page('DeepSeek', 'Starting…');
const AUTH_HELP = page('DeepSeek',
  'Port 3080 is held by a server that needs its own login token and could not be closed automatically.<br>' +
  'Stop that process (e.g. <code>fuser -k 3080/tcp</code>), then reopen this app.');

// آدرس را از خروجی dsh بیرون می‌کشد؛ خط «dsh web: <url>» را ترجیح می‌دهد
function extractUrl(text) {
  const clean = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  const re = /https?:\/\/[^\s"'<>)\]]+/;
  let fallback = null;
  for (const line of clean.split(/\r?\n/)) {
    const m = line.match(re);
    if (!m) continue;
    if (/dsh web:/i.test(line)) return m[0];
    if (!fallback && /token=/i.test(m[0])) fallback = m[0];
  }
  return fallback;
}


const fs = require('fs');

function cmdlineOf(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch (_) { return ''; }
}
function ppidOf(pid) {
  try { return Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) \S+ /, '').split(' ')[0]); } catch (_) { return 0; }
}

// پیدا کردن PID پردازش‌هایی که پورت را LISTEN کرده‌اند، فقط با /proc (بدون ss/lsof)
function listenerPids(port) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[3] === '0A' && c[1].split(':')[1] === hexPort) inodes.add(c[9]);
    }
  }
  const pids = new Set();
  if (!inodes.size) return pids;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${d}/fd`); } catch (_) { continue; }
    for (const fd of fds) {
      try {
        const m = fs.readlinkSync(`/proc/${d}/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
        if (m && inodes.has(m[1])) { pids.add(Number(d)); break; }
      } catch (_) {}
    }
  }
  return pids;
}

// فقط لینوکس: پردازش‌های dsh که پورت را گرفته‌اند (و والدهای dsh‌شان) را می‌بندد
function killStaleDsh(port) {
  if (process.platform !== 'linux') return Promise.resolve(false);
  let killed = false;
  try {
    for (let pid of listenerPids(Number(port))) {
      for (let depth = 0; pid > 1 && depth < 4; depth++) {
        if (!/dsh/i.test(cmdlineOf(pid))) break;
        try { process.kill(pid, 'SIGTERM'); killed = true; } catch (_) {}
        pid = ppidOf(pid);
      }
    }
  } catch (_) {}
  return Promise.resolve(killed);
}

function probe(u) {
  const { hostname, port } = new URL(u);
  return new Promise((resolve) => {
    const s = net.connect({ host: hostname, port: Number(port) || 80 });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(1000);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function onOutput(chunk) {
  if (printedUrl) return;
  outBuf = (outBuf + chunk.toString()).slice(-8000);
  const u = extractUrl(outBuf);
  if (u) {
    try { allow(u); printedUrl = u; } catch (_) {}
  }
}

function startServer() {
  if (child) return;
  printedUrl = null;
  outBuf = '';
  if (process.platform === 'win32') {
    child = spawn(CMD, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    // شل لاگین/تعاملی تا PATH مربوط به nvm/npm هم لود شود
    const sh = process.env.SHELL || 'bash';
    child = spawn(sh, ['-ilc', 'exec ' + CMD], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.on('exit', () => { child = null; printedUrl = null; });
  child.on('error', () => { child = null; });
}

function stopServer() {
  if (!child) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGTERM');
  } catch (_) {}
  child = null;
}

async function tick() {
  if (!win || win.isDestroyed()) return;

  if (printedUrl) {
    // سرور خودمان بالا آمد و آدرس توکن‌دار را چاپ کرد
    if (await probe(printedUrl)) { win.loadURL(printedUrl); return; }
  } else if (!child && await probe(DEFAULT_URL)) {
    // سرور از قبل (بیرون از برنامه) در حال اجراست
    win.loadURL(DEFAULT_URL);
    return;
  } else if (!child) {
    startServer();
  }
  timer = setTimeout(tick, RETRY_MS);
}

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'DeepSeek',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#111111',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  win.on('page-title-updated', (e) => e.preventDefault());
  win.loadURL(LOADING);

  // سرور قدیمی/بیرونی بدون توکن → اگر dsh است ببندش و سرور خودمان را بساز
  let staleTried = false;
  win.webContents.session.webRequest.onCompleted(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*', 'http://127.0.0.1:*/*', 'http://localhost:*/*'] },
    async (d) => {
      if (d.resourceType !== 'mainFrame' || d.statusCode !== 401 || printedUrl) return;
      if (!win || win.isDestroyed()) return;
      if (!staleTried && await killStaleDsh(new URL(DEFAULT_URL).port)) {
        staleTried = true;
        win.loadURL(LOADING);
        clearTimeout(timer);
        timer = setTimeout(tick, 1500);   // کمی صبر تا پورت آزاد شود، بعد سرور خودمان
      } else if (win && !win.isDestroyed()) {
        win.loadURL(AUTH_HELP);
      }
    });

  // اگر بعد از لود، سرور افتاد، دوباره همین چرخه را شروع کن
  win.webContents.on('did-fail-load', (_e, code, _d, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && !url.startsWith('data:')) {
      win.loadURL(LOADING);
      clearTimeout(timer);
      timer = setTimeout(tick, RETRY_MS);
    }
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('data:')) return;
    if (!allowed.has(new URL(url).origin)) { e.preventDefault(); shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!allowed.has(new URL(url).origin)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => { win = null; clearTimeout(timer); });
  tick();
}

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
app.on('before-quit', stopServer);
