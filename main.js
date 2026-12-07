// Soranix desktop shell (castLabs Electron, which can play Spotify's protected audio).
//
// One frameless, see-through window spans the displays. Only the Soranix
// windows drawn by the page are visible; everywhere else the mouse passes straight
// through to the desktop and other apps, so the player windows float freely like a
// classic desktop player. The page is served from http://127.0.0.1:8888/ (the Redirect
// URI registered with Spotify) by a tiny built-in server, so no Python is needed.
const { app, BrowserWindow, components, screen, ipcMain, shell, Menu, session, desktopCapturer, webFrameMain, Notification, Tray } = require('electron');
const http = require('http');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;

const PORT = 8888;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
// what starts Soranix again (an AppImage runs from a temporary folder that's gone once it closes)
const APP_EXE = process.env.APPIMAGE || process.execPath;
const ICON = path.join(ROOT, 'icons', IS_WIN ? 'soranix.ico' : 'icon-512.png');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp',
};
// only the app's own files are served (never node_modules or anything else in the folder)
const PUBLIC = new Set(['index.html', 'app.js', 'ytm.js', 'navidrome.js', 'import-dl.js', 'skin.js', 'versions.js', 'style.css', 'manifest.json']);
const isPublic = rel => PUBLIC.has(rel) || /^icons\/[\w.-]+\.(png|ico|webp)$/.test(rel) || /^vendor\/[\w.-]+\.js$/.test(rel);
// where updates come from (GitHub releases of this repository, nothing else)
// (fork with the Navidrome mode: updates come from the fork's own releases, so an upstream
// release can't replace it; set back to mixooo/Soranix for the upstream pull request)
const REPO = 'seegerd89/Soranix';
const fromRepo = u => typeof u === 'string' && u.startsWith(`https://github.com/${REPO}/releases/download/`);
const isNewer = (a, b) => {
  const p = v => String(v).split('.').map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const ghText = async url => { const r = await fetch(url, { headers: { 'User-Agent': 'Soranix-Updater', Accept: 'application/vnd.github+json' } }); if (!r.ok) throw new Error('GitHub answered ' + r.status); return r.text(); };
const ghJson = async url => JSON.parse(await ghText(url));
// where the MSI installs Soranix (per-user), started again after an update
const installedExe = () => path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Soranix', 'Soranix.exe');
// Links clicked in the app open in your browser, but only web and email links: a link from
// public data (artist pages come from MusicBrainz / Wikipedia, which anyone can edit) must never
// be able to open a file or start a program on this PC (file:, ms-*:, search-ms: and the like).
function openLink(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') return shell.openExternal(u.href);
  } catch {}
  console.log('[security] blocked a link that is not a web address:', String(url).slice(0, 80));
}

function startServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let rel;
      try { rel = decodeURIComponent(new URL(req.url, ORIGIN).pathname).replace(/^\/+/, '') || 'index.html'; }
      catch { res.writeHead(400); return res.end(); }
      if (!isPublic(rel)) { res.writeHead(404); return res.end('Not found'); }
      fs.readFile(path.join(ROOT, rel), (err, data) => {
        if (err) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
      });
    });
    srv.once('error', reject);
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}
// Port already taken? If it's Soranix's own Python server (start.bat), just use it.
function isOurServer() {
  return new Promise(resolve => {
    http.get(ORIGIN + '/manifest.json', res => {
      let body = '';
      res.on('data', d => (body += d));
      res.on('end', () => resolve(res.statusCode === 200 && /"Soranix"/.test(body)));
    }).on('error', () => resolve(false));
  });
}

// troubleshooting only: set SORANIX_DEBUG=1 to allow a local debugger on port 9229
if (process.env.SORANIX_DEBUG) app.commandLine.appendSwitch('remote-debugging-port', '9229');

// a music player keeps running at full speed in the background
// ---------------------------------------------------------------- hardware acceleration
// Soranix draws every window on one see-through layer, with the graphics card. On old graphics
// (or a broken driver) that can flash white or crash the graphics part, so it can draw without
// the graphics card instead (Settings > Hardware acceleration: Automatic / On / Off). Automatic
// turns it off for: no real graphics driver, a driver from before 2017, Intel graphics older
// than 2015, or the graphics part crashing twice in 10 minutes (a card Chromium itself blocks is
// drawn without it anyway)
// (that one until the driver changes). It has to be decided before Soranix starts drawing, so
// the choice is kept in gpu.json and a change takes effect at the next start.
const GPU_FILE = path.join(app.getPath('userData'), 'gpu.json');
const GPU = (() => { try { return JSON.parse(fs.readFileSync(GPU_FILE, 'utf8')) || {}; } catch { return {}; } })();
if (!['auto', 'on', 'off'].includes(GPU.mode)) GPU.mode = 'auto';
const saveGpu = () => { try { fs.mkdirSync(path.dirname(GPU_FILE), { recursive: true }); fs.writeFileSync(GPU_FILE, JSON.stringify(GPU, null, 1)); } catch {} };
const gpuWantOff = () => GPU.mode === 'off' || (GPU.mode === 'auto' && !!GPU.auto?.off);
const GPU_OFF_NOW = gpuWantOff() || app.commandLine.hasSwitch('disable-gpu');
if (GPU_OFF_NOW) app.disableHardwareAcceleration();
// what Automatic thinks of this PC's graphics (after start: Electron only tells then)
async function gpuJudge() {
  const info = await app.getGPUInfo('basic').catch(() => null);
  const devs = (info?.gpuDevice || []).filter(d => d.vendorId);
  const real = devs.filter(d => d.vendorId !== 0x1414);   // (0x1414: Microsoft's stand-in when there's no driver)
  const d = real[0];
  // (Mac and Linux number their drivers differently, and Chromium copes there by itself when there's
  // no graphics card: only the crash rule below applies)
  if (!IS_WIN) return { off: false, reason: '', name: d?.deviceString || info?.auxAttributes?.glRenderer || 'your graphics card', gpu: process.platform + (d ? `:${d.vendorId}:${d.deviceId}:${d.driverVersion}` : '') };
  const name = d ? (d.deviceString || `graphics ${d.vendorId.toString(16)}:${d.deviceId.toString(16)}`) : 'Microsoft Basic Display Adapter';
  let reason = '';
  if (!d) reason = 'no graphics driver is installed';
  else {
    // a Windows driver's first number grows with each driver generation: 24 = 2017
    const major = parseInt(String(d.driverVersion || '').split('.')[0], 10);
    if (major && major < 24) reason = `the graphics driver is from before 2017 (${d.driverVersion})`;
    else if (d.vendorId === 0x8086 && d.deviceId < 0x1600) reason = 'Intel graphics from before 2015';
  }
  return { off: !!reason, reason, name, gpu: d ? `${d.vendorId}:${d.deviceId}:${d.driverVersion}` : 'none' };
}
// at start: (re)judged when the graphics card or driver is new to Soranix; if Automatic now
// decides otherwise than this start was made with, Soranix restarts once, before any window
async function gpuStartCheck() {
  const j = await gpuJudge();
  GPU.name = j.name;
  if (GPU.auto?.gpu !== j.gpu) { GPU.auto = { off: j.off, reason: j.reason, gpu: j.gpu, at: Date.now() }; saveGpu(); }
  else saveGpu();
  if (GPU.mode === 'auto' && gpuWantOff() !== GPU_OFF_NOW && !app.commandLine.hasSwitch('disable-gpu') && !process.argv.includes('--gpu-checked')) {
    console.log('[gpu] automatic:', GPU.auto.off ? 'off (' + GPU.auto.reason + ')' : 'on', '- restarting');
    app.relaunch({ execPath: APP_EXE, args: process.argv.slice(1).concat('--gpu-checked') });
    app.exit(0);
    return false;
  }
  console.log('[gpu]', GPU_OFF_NOW ? 'off' : 'on', '-', GPU.mode, GPU.auto?.reason || '', '-', j.name);
  return true;
}
// the graphics part crashing: noted (last 10), and with Automatic, twice in 10 minutes turns it
// off from the next start (the player is told, to offer a restart)
const gpuCrashes = [];
let gpuQuitting = false;
app.on('before-quit', () => { gpuQuitting = true; });
app.on('child-process-gone', (_e, d) => {
  if (d.type !== 'GPU' || d.reason === 'clean-exit' || gpuQuitting) return;
  const now = Date.now();
  gpuCrashes.push(now);
  GPU.crashes = (GPU.crashes || []).concat({ at: now, reason: d.reason, code: d.exitCode }).slice(-10);
  console.log('[gpu] the graphics part stopped:', d.reason, d.exitCode);
  const recent = gpuCrashes.filter(t => now - t < 10 * 60000).length;
  if (GPU.mode === 'auto' && !GPU_OFF_NOW && recent >= 2 && !GPU.auto?.off) {
    GPU.auto = { ...(GPU.auto || {}), off: true, reason: `the graphics part crashed ${recent} times`, crash: true, at: now };
    try { if (win && !win.isDestroyed()) win.webContents.send('gpu-event', { type: 'auto-off', reason: GPU.auto.reason }); } catch {}
  }
  saveGpu();
});
ipcMain.handle('gpu', (_e, fn, arg) => {
  if (fn === 'set' && ['auto', 'on', 'off'].includes(arg)) { GPU.mode = arg; saveGpu(); }
  if (fn === 'restart') {
    app.relaunch({ execPath: APP_EXE, args: process.argv.slice(1).filter(a => a !== '--gpu-checked') });
    app.quit(); setTimeout(() => app.exit(0), 3000);
    return true;
  }
  return { mode: GPU.mode, active: app.isHardwareAccelerationEnabled(), next: !gpuWantOff(), auto: GPU.auto || null, name: GPU.name || '', crashes: (GPU.crashes || []).length };
});

app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// Chromium keeps an empty page process ready, and old pages alive for the Back button (about
// 100 MB each), so web pages open faster;
// Soranix almost never opens a new page, so that memory is saved
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,BackForwardCache');
// macOS 13+: let MilkDrop / the visualizer hear what the Mac is playing (asks for Screen Recording permission)
if (IS_MAC) app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');

// Linux: the same through PulseAudio / PipeWire
if (IS_LINUX) app.commandLine.appendSwitch('enable-features', 'PulseaudioLoopbackForScreenShare');

// Linux: the see-through, click-through layer needs X11 window shapes. Under Wayland,
// start again through XWayland (the .deb launcher already passes this switch).
// (the command line itself is checked: newer Electron sets ozone-platform=wayland on its own, so
// app.commandLine.hasSwitch('ozone-platform') is always true and the restart never happened)
if (IS_LINUX && !process.argv.some(a => /^--ozone-platform(=|$)/.test(a)) && process.env.XDG_SESSION_TYPE === 'wayland') {
  // (not with app.relaunch: its helper, which waits for this copy to end, runs from the AppImage's
  // mount, which goes away with this copy, so the new one never started. A small shell waits
  // instead, up to 10 s. Electron has set CHROME_DESKTOP and EGL_PLATFORM=wayland for this copy by
  // now: passed on, CHROME_DESKTOP makes the new copy's helper processes fail to start ("Did not
  // receive ping from zygote child", "GPU process isn't usable") and EGL_PLATFORM is wrong for X11.)
  const env = { ...process.env }; delete env.CHROME_DESKTOP; delete env.EGL_PLATFORM;
  const wait = 'i=0; while kill -0 "$0" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; exec "$@"';
  spawn('/bin/sh', ['-c', wait, String(process.pid), process.env.APPIMAGE || process.execPath, ...process.argv.slice(1), '--ozone-platform=x11'],
    { detached: true, stdio: 'ignore', env }).unref();
  app.exit(0);
}

// The taskbar preview and Alt-Tab show a picture of the player. Normally it is refreshed now and
// then; while a preview can be on screen (mouse over the taskbar, Alt or the Windows key held)
// it is refreshed about 15 times a second, so the preview looks live.
const PREVIEW = { until: 0, keys: false };
// what Windows does with helpers and the registry, done the Mac / Linux way
const PORTED = IS_WIN ? null : require('./mac-linux.js');
let win = null;   // the see-through layer that draws every Soranix window
let host = null;  // small player-sized window: the one the taskbar and Alt-Tab show
if (IS_WIN) app.setAppUserModelId('Soranix');
if (!app.requestSingleInstanceLock()) app.quit();
// (started again while this copy is closing: its windows may be gone already, so they're checked first)
// a music link Soranix was started with (spotify: links, when Settings > Links sends them here)
const linkArg = argv => (argv || []).find(a => /^spotify:/i.test(a) || /^https?:\/\/(open\.spotify\.com|music\.youtube\.com|(www\.)?soundcloud\.com)\//i.test(a)) || '';
let startLink = linkArg(process.argv);
// Settings > Close to tray / Open when Windows starts (kept here: needed before the page loads).
// TRAY.tray = closing the player keeps Soranix running in the tray (on unless turned off);
// minimizing is always a normal minimize to the taskbar. (Saved as closeTray: the old "tray"
// setting meant minimize-to-tray, which hid Soranix from the taskbar.)
const TRAY_FILE = () => path.join(app.getPath('userData'), 'tray.json');
let TRAY = { tray: true, startup: false };
try { const t = JSON.parse(fs.readFileSync(TRAY_FILE(), 'utf8')); TRAY = { tray: t.closeTray ?? true, startup: !!t.startup }; } catch {}
const traySave = () => { try { fs.writeFileSync(TRAY_FILE(), JSON.stringify({ closeTray: TRAY.tray, startup: TRAY.startup })); } catch {} };
const FROM_LOGIN = process.argv.includes('--tray');   // started by Windows at sign-in
let tray = null, shownAt = 0;
// bring Soranix back from the tray (or the taskbar)
function showPlayer() {
  shownAt = Date.now();   // (the focus moves that follow aren't a "click to minimize")
  if (host && !host.isDestroyed()) { host.show(); if (host.isMinimized()) host.restore(); host.setSkipTaskbar(false); }
  if (win && !win.isDestroyed()) { win.show(); win.moveTop(); win.focus(); }
}
// Soranix's minimize (its button, or clicking it on the taskbar): a normal minimize, it stays on the taskbar
function minimizePlayer() { if (host && !host.isDestroyed()) host.minimize(); }
// Soranix's close (its X, Alt+F4): to the tray when Close to tray is on (keeps playing), else quit
let appQuitting = false;
app.on('before-quit', () => { appQuitting = true; });
function closePlayer() { if (TRAY.tray && tray) hideToTray(); else quitApp(); }
function hideToTray() {
  if (win && !win.isDestroyed()) win.hide();
  if (host && !host.isDestroyed()) { host.setSkipTaskbar(true); host.hide(); }
}
// a "Play in Soranix?" notification clicked later in the notification center: Windows starts
// Soranix again (with nothing to say which link), so the link of the last notification plays
let noteLink = null;
const CMD = argv => (argv.map(a => /^--cmd=(toggle|next|prev)$/.exec(a)).find(Boolean) || [])[1];
app.on('second-instance', (_e, argv) => {
  // Linux: Play / Pause, Next, Previous in the icon's right-click menu (electron-builder.yml)
  if (CMD(argv) && win && !win.isDestroyed()) return win.webContents.send('thumb-cmd', CMD(argv));
  showPlayer();
  if (!win || win.isDestroyed()) return;
  let l = linkArg(argv);
  if (!l && noteLink && Date.now() - noteLink.at < 30 * 60000) l = noteLink.text;
  noteLink = null;
  if (l) win.webContents.send('link-event', { type: 'open', text: l });
});
app.on('window-all-closed', () => app.quit());
// macOS: clicking the Dock icon brings the player back
app.on('open-url', (e, url) => {
  e.preventDefault();
  const l = linkArg([url]); if (!l) return;
  if (win && !win.isDestroyed()) { showPlayer(); win.webContents.send('link-event', { type: 'open', text: l }); } else startLink = l;
});
app.on('activate', () => { if (host && !host.isDestroyed() && !host.isVisible()) return showPlayer(); if (host && host.isMinimized()) host.restore(); if (win && !win.isDestroyed()) { win.show(); win.focus(); } });

app.whenReady().then(async () => {
  if (!(await gpuStartCheck())) return;   // (Automatic changed its mind: restarting)
  // macOS keeps a small menu so Cmd+Q and copy / paste (Spotify login) work; elsewhere none
  Menu.setApplicationMenu(IS_MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
  // Spotify says how long to wait in a "Retry-After" header, but browsers hide it from the
  // page unless the response allows it. Allow it, so Soranix waits exactly as long as asked.
  // (Electron keeps only one such hook, so it also lets the page read Deezer's public
  // "related artists" lists, used for the mix of similar music after a searched song.)
  session.defaultSession.webRequest.onHeadersReceived({ urls: ['https://api.spotify.com/*', 'https://api.deezer.com/*'] }, (d, cb) => {
    const h = d.responseHeaders || {};
    if (d.url.startsWith('https://api.deezer.com/')) {
      for (const k of Object.keys(h)) if (k.toLowerCase() === 'access-control-allow-origin') delete h[k];
      h['Access-Control-Allow-Origin'] = ['*'];
      return cb({ responseHeaders: h });
    }
    const key = Object.keys(h).find(k => k.toLowerCase() === 'access-control-expose-headers');
    const cur = key ? [].concat(h[key]).join(', ') : '';
    if (key) delete h[key];
    h['Access-Control-Expose-Headers'] = [cur ? cur + ', Retry-After' : 'Retry-After'];
    cb({ responseHeaders: h });
  });
  // MilkDrop and the visualizer listen only to Soranix's own sound: the player page (Spotify's
  // player and SoundCloud play there) or the hidden YouTube Music window, each captured on its own
  // (Electron's capture of one window's sound), never what other apps play (a browser, a game...).
  // The page says which one before asking (capture-target); the sound keeps playing as normal
  // (local echo), the picture that comes with it is dropped at once, and no screen is captured.
  // Only Soranix's own page can ask, it never opens a picker, and the sound stays on this PC.
  let capWhich = 'page', capYtm = () => null;
  ipcMain.handle('capture-target', (_e, which) => { capWhich = which === 'ytm' ? 'ytm' : 'page'; return true; });
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!String(request.securityOrigin || request.frame?.url || '').startsWith(ORIGIN)) return callback({});
    const w = capWhich === 'ytm' ? capYtm() : win;
    capWhich = 'page';
    const frame = w && !w.isDestroyed() ? w.webContents.mainFrame : null;
    try { callback(frame ? { video: frame, audio: frame, enableLocalEcho: true } : {}); } catch {}   // (it throws when the window is gone)
  });
  try { await components.whenReady(); } catch (e) { console.error('Widevine component:', e); }
  try { await startServer(); }
  catch (e) {
    if (e.code !== 'EADDRINUSE' || !(await isOurServer())) {
      const { dialog } = require('electron');
      dialog.showErrorBox('Soranix', `Soranix needs port ${PORT}, but another program is using it.\nClose that program (or run stop-server.bat) and try again.`);
      return app.quit();
    }
  }

  // Keep the layer anchored to full display bounds. Normal windows still use the work areas.
  const span = () => {
    const ds = screen.getAllDisplays();
    const L = Math.min(...ds.map(d => d.bounds.x)), T = Math.min(...ds.map(d => d.bounds.y));
    const R = Math.max(...ds.map(d => d.bounds.x + d.bounds.width)), B = Math.max(...ds.map(d => d.bounds.y + d.bounds.height));
    const prim = screen.getPrimaryDisplay().id;
    return {
      bounds: { x: L, y: T, width: R - L, height: B - T },
      displays: ds.map(d => ({
        id: d.id, primary: d.id === prim, scaleFactor: d.scaleFactor,
        x: d.workArea.x - L, y: d.workArea.y - T, w: d.workArea.width, h: d.workArea.height,
        fx: d.bounds.x - L, fy: d.bounds.y - T, fw: d.bounds.width, fh: d.bounds.height,
      })),
    };
  };
  const first = span().bounds;

  // Like the classic player, Soranix has one main window that the taskbar and Alt-Tab know
  // about, sized to just the player. It sits right underneath the player and shows a picture
  // of it (that picture is what Alt-Tab and the taskbar preview display). The full-screen
  // layer is "owned" by it: it stays on top of it, minimizes and restores with it, and is
  // left out of Alt-Tab and the taskbar.
  host = new BrowserWindow({
    x: first.x + 16, y: first.y + 16, width: 275, height: 232,
    frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, maximizable: false, fullscreenable: false,
    title: 'Soranix', icon: ICON, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  host.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!DOCTYPE html><html><head><title>Soranix</title><style>html,body{margin:0;background:transparent;overflow:hidden}' +
    'img{display:block;width:100vw;height:100vh;visibility:hidden}img.on{visibility:visible}</style></head>' +
    "<body><img id=\"i\" alt=\"\" onload=\"this.classList.add('on')\" onerror=\"this.classList.remove('on')\"></body></html>"));
  if (IS_WIN) host.setAppDetails({
    appId: 'Soranix', appIconPath: ICON, appIconIndex: 0,
    // packaged Soranix.exe relaunches itself; the dev copy needs the folder path too
    relaunchCommand: app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${ROOT}"`, relaunchDisplayName: 'Soranix',
  });
  // picked from the taskbar or Alt-Tab: put the real player in front and give it the keyboard
  // A taskbar click while Soranix is already in front first takes the keyboard away from the
  // player, then hands it to this window. Seeing those two right after each other means
  // "click to minimize", like any other app.
  let playerBlurAt = 0;
  host.on('focus', () => {
    // (Windows may focus the host while it minimizes: focusing the layer then would show it again
    //  and leave the player stuck on screen)
    if (!win || win.isDestroyed() || host.isMinimized() || !host.isVisible()) return;
    if (IS_WIN && Date.now() - playerBlurAt < 400 && Date.now() - shownAt > 1000) { playerBlurAt = 0; minimizePlayer(); return; }
    win.moveTop(); win.focus();
  });
  // A blur caused by minimizing must not turn the next taskbar restore into another minimize.
  host.on('minimize', () => { shownAt = Date.now(); });
  app.on('browser-window-blur', (_e, w) => { if (w === win) playerBlurAt = Date.now(); });
  host.on('closed', () => quitApp());

  // Buttons under the taskbar preview (point at Soranix on the taskbar):
  // previous, play, pause, stop, next. They work without bringing Soranix to the front.
  const thumbIcons = {};
  const drawIcon = shapes => {
    // 32x32 picture (shown at 16x16 on normal screens), white shapes, smoothed edges
    const W = 32, S = 4, buf = Buffer.alloc(W * W * 4);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const px = x + (sx + 0.5) / S, py = y + (sy + 0.5) / S;
        if (shapes.some(f => f(px, py))) hit++;
      }
      const a = Math.round(255 * hit / (S * S)), o = (y * W + x) * 4;
      buf[o] = buf[o + 1] = buf[o + 2] = a; buf[o + 3] = a;   // premultiplied white
    }
    return require('electron').nativeImage.createFromBitmap(buf, { width: W, height: W, scaleFactor: 2 });
  };
  const rect = (x1, y1, x2, y2) => (x, y) => x >= x1 && x <= x2 && y >= y1 && y <= y2;
  const triR = (x1, y1, x2, y2) => (x, y) => x >= x1 && x <= x2 && Math.abs(y - (y1 + y2) / 2) <= ((y2 - y1) / 2) * (x2 - x) / (x2 - x1);
  const triL = (x1, y1, x2, y2) => (x, y) => x >= x1 && x <= x2 && Math.abs(y - (y1 + y2) / 2) <= ((y2 - y1) / 2) * (x - x1) / (x2 - x1);
  const getIcons = () => {
    if (thumbIcons.play) return thumbIcons;
    thumbIcons.prev = drawIcon([rect(6, 7, 9, 25), triL(9, 7, 26, 25)]);
    thumbIcons.play = drawIcon([triR(8, 6, 26, 26)]);
    thumbIcons.pause = drawIcon([rect(8, 7, 13, 25), rect(19, 7, 24, 25)]);
    thumbIcons.stop = drawIcon([rect(8, 8, 24, 24)]);
    thumbIcons.next = drawIcon([triR(6, 7, 23, 25), rect(23, 7, 26, 25)]);
    return thumbIcons;
  };
  const send = cmd => () => { if (win && !win.isDestroyed()) win.webContents.send('thumb-cmd', cmd); };
  function setThumbar() {
    if (IS_MAC) return app.dock?.setMenu(Menu.buildFromTemplate([
      { label: 'Play / Pause', click: send('toggle') }, { label: 'Next', click: send('next') }, { label: 'Previous', click: send('prev') },
    ]));
    if (!host || host.isDestroyed() || process.platform !== 'win32') return;
    const i = getIcons();
    host.setThumbarButtons([
      { tooltip: 'Previous', icon: i.prev, click: send('prev') },
      { tooltip: 'Play', icon: i.play, click: send('play') },
      { tooltip: 'Pause', icon: i.pause, click: send('pause') },
      { tooltip: 'Stop', icon: i.stop, click: send('stop') },
      { tooltip: 'Next', icon: i.next, click: send('next') },
    ]);
  }

  win = new BrowserWindow({
    // macOS drags child windows along with their parent, and the host moves under the
    // player, so there the layer stands alone and follows the host's minimize / restore
    parent: IS_MAC ? undefined : host, skipTaskbar: true,
    x: first.x, y: first.y, width: first.width, height: first.height,
    frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    enableLargerThanScreen: IS_MAC,
    resizable: false, movable: false, maximizable: false, fullscreenable: false,
    title: 'Soranix', icon: ICON, show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required', // a music player may start audio without an extra click
      backgroundThrottling: false,                // keep playback and timers running when the app isn't focused
      spellcheck: false,                          // (no spelling checker loaded for the search boxes)
    },
  });
  // Windows / macOS: clicks pass through until the mouse is over a Soranix window (the page
  // reports it). Linux can't forward mouse moves to an ignoring window, so there the layer's
  // X11 shape alone decides what it covers (see setShape below); start with almost nothing.
  if (IS_LINUX) { try { win.setShape([{ x: 0, y: 0, width: 1, height: 1 }]); } catch {} }
  else win.setIgnoreMouseEvents(true, { forward: true });
  // The layer goes and comes back with the player. (On Windows it's owned by the host, which
  // should hide it too, but doesn't always: the player stayed on screen after a minimize.)
  host.on('minimize', () => { if (win && !win.isDestroyed()) win.hide(); });
  host.on('restore', () => { if (win && !win.isDestroyed() && host.isVisible()) { win.show(); win.moveTop(); win.focus(); } });
  win.once('ready-to-show', () => {
    if (FROM_LOGIN && TRAY.tray) { trayMake(); return; }   // (started with Windows: waits in the tray)
    host.show(); win.show(); setThumbar();
  });
  // Close to tray: Alt+F4 (or Windows closing the window) hides Soranix to the tray instead of quitting
  for (const w of [host, win]) w.on('close', e => { if (!appQuitting && TRAY.tray && tray) { e.preventDefault(); hideToTray(); } });
  // Windows forgets the buttons when the taskbar restarts or the window is restored: set them again
  host.on('show', setThumbar);
  host.on('restore', () => { shownAt = Date.now(); setThumbar(); });

  // page log, for troubleshooting: %APPDATA%/soranix/soranix.log (kept small)
  const logFile = path.join(app.getPath('userData'), 'soranix.log');
  try { if (fs.statSync(logFile).size > 2e6) fs.unlinkSync(logFile); } catch {}
  win.webContents.on('console-message', (e) => {
    const msg = e.message ?? '';
    fs.appendFile(logFile, new Date().toISOString() + ' ' + msg + String.fromCharCode(10), () => {});
  });

  // links that open in a new tab (Wikipedia, artist links, Spotify dashboard) go to the real browser
  win.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
  // stay on Soranix or Spotify's login page; anything else opens in the browser
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(ORIGIN) || url.startsWith('https://accounts.spotify.com/') || url.startsWith('https://challenge.spotify.com/')) return;
    e.preventDefault(); openLink(url);
  });

  // Share the shape between the native window region and cursor polling. On macOS
  // only cursor polling is available. Linux needs a tiny region when nothing is shown.
  let shapeKey = '', shapeRects = [], normalOnTop = false, visualizerFullscreen = false;
  const setShape = (rects, force = false) => {
    if (!win || win.isDestroyed()) return;
    const key = JSON.stringify(rects);
    if (!force && key === shapeKey) return;
    shapeKey = key; shapeRects = rects;
    if (!IS_MAC) {
      try { win.setShape(rects); } catch (e) { console.error('setShape', e); }
    }
  };
  const emptyShape = IS_LINUX ? [{ x: 0, y: 0, width: 1, height: 1 }] : [];

  // Equalizer: eq-frame.js runs where each service's sound is, put there when the page loads and
  // told the settings when they change:
  //   Spotify: the Web Playback SDK's frame (sdk.scdn.co) inside the player page;
  //   YouTube Music: the hidden YouTube Music window (music.youtube.com);
  //   SoundCloud: the player page itself (Soranix plays SoundCloud's streams there).
  // The player page can't reach the other sites' frames and windows itself, so it goes through here.
  const EQ_CODE = fs.readFileSync(path.join(ROOT, 'eq-frame.js'), 'utf8');
  const EQ_WHERE = /^(https:\/\/sdk\.scdn\.co\/|https:\/\/music\.youtube\.com\/|http:\/\/127\.0\.0\.1:8888\/)/;
  let eqWant = null, mixWant = '';
  const eqInto = frame => {
    if (!frame || !EQ_WHERE.test(frame.url)) return;
    frame.executeJavaScript(EQ_CODE + (eqWant ? `;window.__sxEq.set(${JSON.stringify(eqWant)})` : '') + (mixWant ? `;window.__sxEq.setMix(${mixWant})` : '')).catch(() => {});
  };
  const eqFrames = () => [win, ytm].filter(w => w && !w.isDestroyed()).flatMap(w => w.webContents.mainFrame.framesInSubtree);
  const eqWatch = wc => wc.on('did-frame-finish-load', (_e, _isMain, pid, rid) => { try { eqInto(webFrameMain.fromId(pid, rid)); } catch {} });
  eqWatch(win.webContents);
  PORTED?.onMix((l, r, seconds) => {
    mixWant = [l, r, seconds].join();
    for (const f of eqFrames()) if (EQ_WHERE.test(f.url)) f.executeJavaScript(`window.__sxEq?.setMix(${mixWant})`).catch(() => {});
  });
  ipcMain.handle('eq', (_e, s) => {
    eqWant = { on: !!s?.on, pre: Math.max(-12, Math.min(12, +s?.pre || 0)), bands: Array.from({ length: 10 }, (_, i) => Math.max(-12, Math.min(12, +s?.bands?.[i] || 0))) };
    for (const f of eqFrames()) eqInto(f);
    return true;
  });

  // Spotify login pop-up: a small window just for Spotify's sign-in page. When Spotify sends
  // you back to Soranix's address, the pop-up closes and the player picks up the login.
  let loginWin = null;
  ipcMain.on('open-login', (_e, url) => {
    if (!String(url).startsWith('https://accounts.spotify.com/')) return;
    if (loginWin && !loginWin.isDestroyed()) { loginWin.loadURL(url); loginWin.focus(); return; }
    const W = 500, H = 720;
    const area = screen.getDisplayMatching(host.getBounds()).workArea;
    loginWin = new BrowserWindow({
      width: W, height: H, x: Math.round(area.x + (area.width - W) / 2), y: Math.round(area.y + Math.max(0, (area.height - H) / 2)),
      parent: IS_MAC ? undefined : host, modal: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: 'Soranix - Log in to Spotify', icon: ICON, backgroundColor: '#121212', autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    loginWin.setMenu(null);
    const showSite = () => {
      let site = ''; try { site = new URL(loginWin.webContents.getURL()).host; } catch {}
      loginWin.setTitle(`Soranix - Log in to Spotify (${site || 'loading'})`);
    };
    loginWin.webContents.on('did-navigate', showSite);
    // show which site you're on in the title, so you can see it's really Spotify
    loginWin.webContents.on('page-title-updated', ev => { ev.preventDefault(); showSite(); });
    const finish = (ev, to) => {
      if (!String(to).startsWith(ORIGIN)) return;
      ev.preventDefault();
      loginWin.close();
      win.loadURL(to); // the player reloads with Spotify's answer and finishes connecting
    };
    loginWin.webContents.on('will-redirect', finish);
    loginWin.webContents.on('will-navigate', finish);
    // links inside the login page that open new windows (help, sign up) go to the real browser
    loginWin.webContents.setWindowOpenHandler(({ url: u }) => { openLink(u); return { action: 'deny' }; });
    loginWin.on('closed', () => { loginWin = null; });
    loginWin.loadURL(url);
  });

  // Clicks reach the layer only while the mouse is over a Soranix window. The page reports that
  // from its mouse moves, but while another app (a game, say) has the keyboard, Windows sends
  // the page no mouse moves, so the first click fell through and only brought Soranix forward.
  // So the mouse position is also checked here against the areas the page covers.
  let pageOver = false, polledOver = false, layerQuitting = false;
  const layerVisible = () => !layerQuitting && win && !win.isDestroyed() &&
    win.isVisible() && !win.isMinimized() && !host.isDestroyed() && !host.isMinimized();
  // The page draws 30 times a second (time, analyser, scrolling title) and MilkDrop 60. With
  // background throttling off (for playback) the browser never tells it nobody can see it, so
  // it kept drawing while minimized or in the tray: it's told here, and rests meanwhile.
  let lastShown = null;
  const tellShown = () => {
    if (!win || win.isDestroyed()) return;
    const v = !!layerVisible();
    if (v !== lastShown) { lastShown = v; win.webContents.send('layer-shown', v); }
  };
  for (const w of [host, win]) for (const ev of ['minimize', 'restore', 'show', 'hide']) w.on(ev, () => setTimeout(tellShown, 0));
  win.webContents.on('did-finish-load', () => { lastShown = null; setTimeout(tellShown, 0); });
  const applyHover = () => {
    if (!IS_LINUX && win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(!layerVisible() || !(polledOver || (!visualizerFullscreen && pageOver)), { forward: true });
    }
  };
  function cursorOverShape(p) {
    const b = win.getBounds(), x = p.x - b.x, y = p.y - b.y;
    return shapeRects.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  }
  const setFullscreenLevel = active => {
    if (active === visualizerFullscreen) return;
    visualizerFullscreen = active;
    if (active) win.setAlwaysOnTop(true, 'screen-saver');
    else {
      win.setAlwaysOnTop(false);
      if (normalOnTop) win.setAlwaysOnTop(true, 'floating');
    }
    pageOver = false;
  };
  const leaveFullscreen = () => {
    if (!visualizerFullscreen || !win || win.isDestroyed()) return;
    setFullscreenLevel(false);
    setShape(emptyShape);
    polledOver = false;
    applyHover();
    if (!win.webContents.isCrashed()) win.webContents.send('fullscreen-exit');
  };
  ipcMain.on('layer-shape', (e, rects, fullscreen) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !Array.isArray(rects)) return;
    if (fullscreen && !layerVisible()) {
      win.webContents.send('fullscreen-exit');
      return;
    }
    setShape(rects.length ? rects : emptyShape);
    setFullscreenLevel(fullscreen === true && rects.length > 0);
    if (!IS_LINUX) {
      polledOver = layerVisible() && cursorOverShape(screen.getCursorScreenPoint());
      applyHover();
    }
  });
  host.on('minimize', leaveFullscreen);
  win.on('minimize', leaveFullscreen);
  win.on('hide', leaveFullscreen);
  app.on('before-quit', () => { layerQuitting = true; leaveFullscreen(); });
  win.webContents.on('did-start-navigation', d => {
    if (!d.isMainFrame || d.isSameDocument) return;
    leaveFullscreen();
    if (!String(d.url).startsWith(ORIGIN)) setShape([]);
  });
  win.webContents.on('render-process-gone', () => {
    leaveFullscreen();
    setShape(emptyShape);
    pageOver = polledOver = false;
    applyHover();
  });
  ipcMain.on('ui-hover', (e, over) => {
    if (win && !win.isDestroyed() && e.sender === win.webContents) { pageOver = !!over; applyHover(); }
  });
  if (!IS_LINUX) setInterval(() => {
    if (!layerVisible()) return;
    const p = screen.getCursorScreenPoint(), over = cursorOverShape(p);
    if (over !== polledOver) { polledOver = over; applyHover(); }
    // over the taskbar (the part of a screen outside its work area): a preview may show
    if (!visualizerFullscreen) {
      const wa = screen.getDisplayNearestPoint(p).workArea;
      if (p.x < wa.x || p.y < wa.y || p.x >= wa.x + wa.width || p.y >= wa.y + wa.height || PREVIEW.keys) PREVIEW.until = Date.now() + 1500;
    }
  }, 40);
  // Balance: a tiny helper sets the left/right volume of Soranix's own sound in Windows
  // (the same per-app volume the Windows mixer uses). It quits when Soranix does.
  let balancer = null;
  try {
    const exe = path.join(ROOT, 'helpers', 'balance.exe');
    if (IS_WIN && fs.existsSync(exe)) {
      balancer = spawn(exe, [path.parse(process.execPath).name], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      // the helper says when Alt or the Windows key is held (Alt-Tab / Win+Tab show previews)
      let buf = '';
      balancer.stdout.on('data', d => {
        buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
        for (const l of lines) if (l.startsWith('preview ')) { PREVIEW.keys = l.endsWith('1'); if (PREVIEW.keys) PREVIEW.until = Date.now() + 1500; }
      });
      balancer.on('error', () => { balancer = null; });
      balancer.on('exit', () => { balancer = null; });
    }
  } catch { balancer = null; }
  // Settings > Global hotkeys: these work even while another app or a game has the keyboard.
  // Each command takes the first of its key combinations that no other program uses yet.
  // Answers which keys each command got (none: every choice was taken).
  const HOTKEYS = [
    ['toggle', ['Control+Alt+Space', 'Control+Alt+P', 'Control+Alt+Home']],
    ['next', ['Control+Alt+Right']], ['prev', ['Control+Alt+Left']],
    ['volup', ['Control+Alt+Up']], ['voldown', ['Control+Alt+Down']],
  ];
  const { globalShortcut } = require('electron');
  ipcMain.handle('global-keys', (_e, on) => {
    globalShortcut.unregisterAll();
    if (!on) return {};
    const send = cmd => () => { if (win && !win.isDestroyed()) win.webContents.send('thumb-cmd', cmd); };
    const got = {};
    for (const [cmd, keys] of HOTKEYS) got[cmd] = keys.find(k => { try { return globalShortcut.register(k, send(cmd)); } catch { return false; } }) || null;
    return got;
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  // Minimizing / restoring the player made Electron mark both windows always-on-top (WS_EX_TOPMOST),
  // so after Alt-Tab Soranix stayed above every other app. Put the real setting back each time.
  const fixTop = () => {
    if (!win || win.isDestroyed() || host.isDestroyed()) return;
    if (host.isAlwaysOnTop()) host.setAlwaysOnTop(false);
    if (!visualizerFullscreen && win.isAlwaysOnTop() !== normalOnTop) win.setAlwaysOnTop(normalOnTop, 'floating');
  };
  for (const ev of ['minimize', 'restore', 'show']) host.on(ev, () => { fixTop(); setTimeout(fixTop, 150); });
  // Settings > Always on top: keep the Soranix windows above other apps
  ipcMain.on('on-top', (_e, on) => {
    normalOnTop = !!on;
    if (win && !win.isDestroyed() && !visualizerFullscreen) win.setAlwaysOnTop(normalOnTop, 'floating');
  });

  // Settings > Lower music while someone talks: how much quieter (0 = off)
  ipcMain.on('duck', (_e, v) => {
    const n = Math.max(0, Math.min(100, Math.round(+v || 0)));
    try { balancer?.stdin.write(`duck ${n}\n`); } catch {}
    PORTED?.setDuck(n);
  });
  ipcMain.on('balance', (_e, v) => {
    const n = Math.max(-100, Math.min(100, Math.round(+v || 0)));
    try { balancer?.stdin.write(`pan ${n}\n`); } catch {}
    PORTED?.balance(n);
  });
  app.on('before-quit', () => { try { balancer?.kill(); } catch {} });

  // ---- the tray icon (Settings > Close to tray): click = show / hide; right-click = a small menu
  function trayMake() {
    if (tray) return;
    const { nativeImage } = require('electron');
    const small = () => nativeImage.createFromPath(path.join(ROOT, 'icons', 'icon-64.png')).resize({ width: 36, height: 36, quality: 'best' }).toPNG();
    tray = new Tray(IS_WIN ? ICON : IS_MAC ? nativeImage.createFromBuffer(small(), { scaleFactor: 2 }) : path.join(ROOT, 'icons', 'icon-32.png'));
    tray.setToolTip('Soranix');
    const cmd = c => () => { if (win && !win.isDestroyed()) win.webContents.send('thumb-cmd', c); };
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show Soranix', click: showPlayer },
      { type: 'separator' },
      { label: 'Play / Pause', click: cmd('toggle') },
      { label: 'Next', click: cmd('next') },
      { label: 'Previous', click: cmd('prev') },
      { type: 'separator' },
      { label: 'Quit Soranix (close completely)', click: () => quitApp() },
    ]));
    if (!IS_MAC) tray.on('click', () => { if (host && !host.isDestroyed() && host.isVisible() && !host.isMinimized()) hideToTray(); else showPlayer(); });
  }
  const trayDrop = () => { try { tray?.destroy(); } catch {} tray = null; };
  if (TRAY.tray) trayMake();
  // Open when Windows starts: Windows' own list of apps to start at sign-in (Task Manager >
  // Startup apps shows it too); started that way Soranix waits in the tray if that's on
  // (Linux: a file in ~/.config/autostart, mac-linux.js)
  const setLogin = on => (IS_LINUX ? PORTED.setLogin(on) : app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: loginArgs() }));
  const loginOn = () => (IS_LINUX ? PORTED.loginOn() : !!app.getLoginItemSettings({ path: process.execPath, args: loginArgs() }).openAtLogin);
  const loginArgs = () => (app.isPackaged ? ['--tray'] : [ROOT, '--tray']);
  ipcMain.handle('tray', (_e, change) => {
    if (change && typeof change === 'object') {
      if ('tray' in change) { TRAY.tray = !!change.tray; if (TRAY.tray) trayMake(); else { trayDrop(); showPlayer(); } }
      if ('startup' in change) {
        TRAY.startup = !!change.startup;
        setLogin(TRAY.startup);
      }
      traySave();
    }
    return { tray: TRAY.tray, startup: loginOn(), dev: !app.isPackaged };
  });
  app.on('before-quit', trayDrop);

  ipcMain.on('app-cmd', (_e, cmd) => { if (cmd === 'minimize') minimizePlayer(); else if (cmd === 'close') closePlayer(); else if (cmd === 'quit') quitApp(); });
  // Quit; if something still holds Soranix open a few seconds later, end it anyway, so it never
  // stays in Task Manager (or keeps playing) after being closed.
  function quitApp() { app.quit(); setTimeout(() => app.exit(0), 3000); }

  // ---------------------------------------------------------------- YouTube Music (test)
  // When YouTube Music is picked, a hidden window runs music.youtube.com and plays the music;
  // the player page controls it through ytm-bridge.js. It has its own session, so the Google
  // login stays separate from everything else. It is only created when YouTube Music is used.
  let ytm = null, ytmLoggingIn = false, quitting = false;
  capYtm = () => ytm;   // (the visualizers can listen to it: see capture-target)
  // A page can refuse to be closed ("Leave site?"): YouTube Music does while it plays, which
  // silently cancelled quitting and left it playing in the background. So these hidden
  // windows are destroyed outright (no asking) when Soranix quits.
  app.on('before-quit', () => {
    quitting = true;
    try { for (const w of [ytm, scw]) if (w && !w.isDestroyed()) w.destroy(); } catch {}
  });
  const YTM_URL = 'https://music.youtube.com/';
  const YTM_BRIDGE = fs.readFileSync(path.join(ROOT, 'ytm-bridge.js'), 'utf8');
  const YTM_CALLS = new Set(['hello', 'state', 'play', 'pause', 'seek', 'vol', 'next', 'prev', 'load', 'search', 'liked', 'playlists', 'playlist', 'frame', 'videoFor', 'songFor', 'account', 'find', 'findPage', 'album', 'artist', 'home', 'shelfMore', 'history', 'cue', 'like', 'unlike', 'addToPlaylist', 'song', 'page']);
  function ytmWindow() {
    if (ytm && !ytm.isDestroyed()) return ytm;
    const ses = session.fromPartition('persist:ytm');
    // Google's sign-in refuses browsers built into apps ("This browser or app may not be
    // secure"). This window introduces itself as the Chrome it's built on (no "Electron" in its
    // name), like the SoundCloud window. (It used to pose as Firefox 133: Google now turns that
    // away, as the page underneath is plainly Chrome.)
    ses.setUserAgent(CHROME_UA);
    // Nobody looks at this window, so it doesn't load pictures (thumbnails, avatars; Soranix shows
    // covers itself) or ad and tracking requests: less memory, processor and network for music.
    // (While its sign-in page is shown, everything loads as normal.)
    const NOT_NEEDED = /doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|\/pagead\/|\/ptracking|\/api\/stats\/(ads|qoe|atr)|\/youtubei\/v1\/log_event|play\.google\.com\/log/;
    // YouTube Music's service worker (a background script for offline use and notifications)
    // would keep a page process of its own running (about 120 MB): not installed, and removed
    ses.clearStorageData({ storages: ['serviceworkers'] }).catch(() => {});
    ses.webRequest.onBeforeRequest((d, cb) => {
      if (/^https:\/\/music\.youtube\.com\/sw\.js/.test(d.url)) return cb({ cancel: true });
      if (ytm && !ytm.isDestroyed() && ytm.isVisible()) return cb({});
      cb({ cancel: d.resourceType === 'image' || NOT_NEEDED.test(d.url) });
    });
    ses.webRequest.onBeforeSendHeaders((d, cb) => {
      const h = d.requestHeaders;
      for (const k of Object.keys(h)) {
        const l = k.toLowerCase();
        if (l === 'user-agent' && h[k] !== CHROME_UA) h[k] = CHROME_UA;
        // Electron calls itself only "Chromium" in these; real Chrome adds "Google Chrome"
        else if (l === 'sec-ch-ua') h[k] = CH_BRANDS(CHROME_MAJOR);
        else if (l === 'sec-ch-ua-full-version-list') h[k] = CH_BRANDS(process.versions.chrome, '24.0.0.0');
      }
      cb({ requestHeaders: h });
    });
    ytm = new BrowserWindow({
      width: 1100, height: 760, show: false, title: 'Soranix - YouTube Music', icon: ICON, autoHideMenuBar: true,
      webPreferences: { session: ses, preload: path.join(ROOT, 'ytm-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
    });
    ytm.on('close', e => { if (!quitting) { e.preventDefault(); ytm.hide(); } }); // closing just hides it
    ytm.webContents.on('will-prevent-unload', e => e.preventDefault()); // never "Leave site?"
    ytm.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
    // signed in: Google sends the window back to YouTube Music; hide it again and tell the player
    ytm.webContents.on('did-navigate', (_e, url) => {
      if (ytmLoggingIn && url.startsWith(YTM_URL)) { ytmLoggingIn = false; ytm.hide(); if (win && !win.isDestroyed()) win.webContents.send('ytm-event', 'login-done'); }
    });
    eqWatch(ytm.webContents); // the equalizer goes in with every page it loads
    ytm.loadURL(YTM_URL);
    return ytm;
  }
  // Lyrics from Limusic's lyrics service (lyrics.limusic.app), filed by YouTube video id, timed
  // to the exact upload. Used in YouTube Music mode only; asked from here because the service
  // doesn't answer web pages directly.
  // Smart lyrics' second free source: NetEase Cloud Music's public search and lyrics answers (no
  // key, no account; what most free lyric apps use). Only the song and artist words are sent.
  // search: up to 10 songs (id, name, artists, album, length); lyric: the LRC text of one song.
  const NE_H = { 'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`, Referer: 'https://music.163.com/' };
  ipcMain.handle('netease-lyrics', async (_e, fn, arg) => {
    try {
      if (fn === 'search') {
        const q = String(arg || '').slice(0, 200).trim(); if (!q) return [];
        const r = await fetch('https://music.163.com/api/search/get?' + new URLSearchParams({ s: q, type: 1, limit: 10 }), { headers: NE_H });
        const j = await r.json();
        return (j.result?.songs || []).map(x => ({ id: x.id, name: String(x.name || ''), artists: (x.artists || []).map(a => String(a.name || '')), album: String(x.album?.name || ''), dur: +x.duration || 0 }));
      }
      if (fn === 'lyric') {
        if (!/^\d{1,15}$/.test(String(arg))) return null;
        const r = await fetch(`https://music.163.com/api/song/lyric?id=${arg}&lv=1&kv=1&tv=-1`, { headers: NE_H });
        const j = await r.json();
        return { lrc: String(j.lrc?.lyric || ''), pure: !!j.pureMusic || !!j.nolyric };
      }
    } catch (e) { return { error: e.message }; }
    return null;
  });
  ipcMain.handle('limusic-lyrics', async (_e, id) => {
    if (!/^[\w-]{11}$/.test(String(id))) return null;
    try {
      const r = await fetch(`https://lyrics.limusic.app/v1/lyrics/${id}`, {
        headers: { 'User-Agent': 'Soranix (https://github.com/mixooo/Soranix)' }, signal: AbortSignal.timeout(4000),
      });
      if (r.status === 404) return { none: true };
      if (!r.ok) return null;
      const j = await r.json();
      return { origin: String(j.origin || ''), lines: (j.lines || []).map(l => ({ t: Math.max(0, +l.time_ms || 0), end: +l.end_time_ms || 0, text: String(l.text || '') })) };
    } catch { return null; }
  });
  ipcMain.handle('ytm', async (_e, fn, args) => {
    if (fn === 'stop') { if (ytm && !ytm.isDestroyed()) ytm.destroy(); ytm = null; return true; }
    const w = ytmWindow();
    if (fn === 'login') {
      ytmLoggingIn = true;
      w.loadURL('https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=' +
        encodeURIComponent('https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=' + encodeURIComponent(YTM_URL)));
      w.show(); w.focus();
      return true;
    }
    if (fn === 'show') { w.show(); w.focus(); return true; }
    // log out: everything the YouTube Music window keeps (its Google sign-in included) is cleared
    if (fn === 'logout') { await w.webContents.session.clearStorageData(); w.loadURL(YTM_URL); return true; }
    if (!YTM_CALLS.has(fn)) throw new Error('unknown YouTube Music call');
    if (w.webContents.isLoading() || !w.webContents.getURL().startsWith(YTM_URL)) {
      await new Promise(res => { const t = setTimeout(res, 20000); w.webContents.once('did-finish-load', () => { clearTimeout(t); res(); }); });
    }
    await w.webContents.executeJavaScript(YTM_BRIDGE);
    return w.webContents.executeJavaScript(`window.__sx.${fn}(...${JSON.stringify(Array.isArray(args) ? args : [])})`);
  });

  // ---------------------------------------------------------------- Spotify web session
  // Like spotifast's librespot session: a hidden Spotify web player (open.spotify.com) whose own
  // internal requests (Pathfinder queries) read playlists, artists, albums and search without
  // counting against the Web API's per-app limits. It shares the Spotify sign-in Soranix already
  // has (the login pop-up's cookies); if there is none, "show" opens it to sign in once. Muted:
  // it never plays. Its access stays inside that page (spw-preload.js).
  let spw = null, spwIdle = null, spwFresh = false;
  const SPW_URL = 'https://open.spotify.com/';
  const SPW_SKIP = /^https:\/\/(?:www\.)?(?:google\.com\/recaptcha|gstatic\.com\/recaptcha|recaptcha\.net)\/|^https:\/\/[^/]*(?:googletagmanager\.com|google-analytics\.com|doubleclick\.net|googlesyndication\.com|hotjar\.com|sentry\.io)\//;
  // Memory: the web player is a big page. It only answers questions, so while hidden it gets no
  // pictures, fonts or video (and no DRM, see spw-preload.js), and after a minute without a
  // question it's closed; the next question opens it again (a few seconds, no Web API requests).
  const SPW_IDLE = +process.env.SORANIX_SPW_IDLE || 60000;   // (memory first: ~165 MB back a minute after the last question)
  const spwRest = () => { clearTimeout(spwIdle); spwIdle = setTimeout(() => { if (spw && !spw.isDestroyed() && !spw.isVisible()) { spw.destroy(); spw = null; } }, SPW_IDLE); };
  function spwWindow() {
    if (spw && !spw.isDestroyed()) return spw;
    spw = new BrowserWindow({
      width: 1100, height: 760, show: false, title: 'Soranix - Spotify (sign in)', icon: ICON, autoHideMenuBar: true, paintWhenInitiallyHidden: false,
      webPreferences: { preload: path.join(ROOT, 'spw-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
    });
    spwFresh = true;
    const wcId = spw.webContents.id;
    spw.webContents.session.webRequest.onBeforeRequest({ urls: ['https://*/*'] }, (d, cb) => {
      // (its service worker, a background script for offline use, would run as a process of its own)
      if (/^https:\/\/open\.spotify\.com\/service-worker\.js/.test(d.url)) return cb({ cancel: true });
      const mine = d.webContentsId === wcId && spw && !spw.isDestroyed() && !spw.isVisible();
      // while hidden it only answers questions: no pictures, fonts or video, and no Google
      // check (reCAPTCHA, a whole process of its own, only for signing in) or trackers
      cb({ cancel: mine && (['image', 'font', 'media'].includes(d.resourceType) || SPW_SKIP.test(d.url)) });
    });
    spw.webContents.session.clearStorageData({ origin: 'https://open.spotify.com', storages: ['serviceworkers'] }).catch(() => {});
    spw.webContents.setAudioMuted(true);
    // a plain desktop Chrome: Spotify gives anything else its smaller mobile player
    spw.webContents.setUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`);
    spw.on('close', e => { if (!quitting) { e.preventDefault(); spw.hide(); } });
    spw.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
    spw.loadURL(SPW_URL);
    return spw;
  }
  app.on('before-quit', () => { try { if (spw && !spw.isDestroyed()) spw.destroy(); } catch {} });
  ipcMain.handle('spw', async (_e, fn, args) => {
    if (fn === 'stop') { if (spw && !spw.isDestroyed()) spw.destroy(); spw = null; return true; }
    const w = spwWindow();
    spwRest();
    if (fn === 'show') { w.show(); w.focus(); return true; }
    if (fn === 'hide') { w.hide(); return true; }
    if (w.webContents.isLoading()) await new Promise(res => { const t = setTimeout(res, 20000); w.webContents.once('did-finish-load', () => { clearTimeout(t); res(); }); });
    if (fn === 'status') {
      // the page picks up its access with its own first requests, a few seconds after loading
      const ask = () => w.webContents.executeJavaScript('window.__sxw ? __sxw.status() : null');
      let st = await ask();
      for (let i = 0; i < 16 && !st?.signedIn && !w.isDestroyed(); i++) { await new Promise(r => setTimeout(r, 500)); st = await ask(); }
      return st;
    }
    if (fn === 'reload') { w.webContents.reload(); return true; }
    if (fn === 'query') {
      const [name, vars] = Array.isArray(args) ? args : [];
      // opened again after resting: wait (up to 8 s) until the page has its access again
      if (spwFresh) {
        for (let i = 0; i < 16 && !w.isDestroyed(); i++) {
          if ((await w.webContents.executeJavaScript('window.__sxw ? __sxw.status() : null').catch(() => null))?.signedIn) break;
          await new Promise(r => setTimeout(r, 500));
        }
      }
      spwFresh = false;
      if (!/^[A-Za-z0-9]{1,60}$/.test(String(name))) throw new Error('bad query name');
      return w.webContents.executeJavaScript(`__sxw.query(${JSON.stringify(String(name))}, ${JSON.stringify(vars || {})})`);
    }
    throw new Error('unknown Spotify web call');
  });

  // ---------------------------------------------------------------- SoundCloud (test)
  // Like Aurora: Soranix asks SoundCloud's web API itself (api-v2.soundcloud.com, the API the
  // site's own player uses), with the site's public client id, and plays SoundCloud's own stream
  // links in its player (see ytm.js). You sign in with an authorized token from your own browser
  // (library > Sign in with authorized token): SoundCloud's own sign-in refuses browsers built
  // into apps. A SoundCloud browser window only opens for SoundCloud's human check; its session
  // keeps the SoundCloud login (and the check's pass) apart from everything else.
  let scw = null;
  // the way Chrome itself introduces itself: only the main version, the rest 0 (as Chrome has
  // done since 2023, and Aurora's Chromium does)
  const CHROME_MAJOR = process.versions.chrome.split('.')[0];
  const CH_BRANDS = (v, nb = '24') => `"Google Chrome";v="${v}", "Chromium";v="${v}", "Not_A Brand";v="${nb}"`;
  const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
  const SC_URL = 'https://soundcloud.com/';
  const SC_WEB = 'https://soundcloud.com', SC_API = 'https://api-v2.soundcloud.com';
  // a desktop Chrome (the mobile site's page carries no list of scripts to find the client id in)
  const SC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
  const SC_VERIFY = 'SoundCloud wants to check that you are human: open Verify SoundCloud in the library and pass its check.';
  // sign-in pop-ups of the SoundCloud browser: same session (so the sign-in reaches the page),
  // a small window over it, closed by the provider when it's done
  const SC_SIGN_HOSTS = /(^|\.)(soundcloud\.com|google\.com|gstatic\.com|youtube\.com|apple\.com|icloud\.com|facebook\.com|fbcdn\.net|recaptcha\.net)$/;
  function scPopups(wc, ses) {
    wc.setWindowOpenHandler(({ url }) => {
      let ok = url === 'about:blank' || url === '';
      try { const u = new URL(url); if (u.protocol === 'https:' && SC_SIGN_HOSTS.test(u.hostname)) ok = true; } catch {}
      if (!ok) { openLink(url); return { action: 'deny' }; }
      const parent = BrowserWindow.fromWebContents(wc);
      return { action: 'allow', overrideBrowserWindowOptions: {
        width: 520, height: 720, icon: ICON, autoHideMenuBar: true, title: 'Soranix - Sign in', parent: parent || undefined,
        webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    });
    // the pop-up's own pop-ups follow the same rule
    wc.on('did-create-window', child => { try { scPopups(child.webContents, ses); } catch {} });
  }
  // The SoundCloud browser gives ONE identity on every request, as Aurora's Chromium does: the
  // plain Chrome form of the Chromium it is. Electron leaves its own name ("soranix/... Electron")
  // on requests the window's setting doesn't reach (SoundCloud's service worker, some frames'
  // files), so one visitor showed two browsers at once, which SoundCloud's bot protection blocks.
  // SoundCloud's service worker isn't installed either (as in the YouTube Music window).
  // SORANIX_SCLOG=1: every request is also written to sc-requests.log in the app's data folder:
  // address without its query (no email or tokens), status and a few headers.
  {
    const ses = session.fromPartition('persist:sc');
    ses.setUserAgent(CHROME_UA);
    ses.clearStorageData({ storages: ['serviceworkers'] }).catch(() => {});
    const LOG = process.env.SORANIX_SCLOG === '1', file = path.join(app.getPath('userData'), 'sc-requests.log');
    if (LOG) try { fs.writeFileSync(file, ''); } catch {}
    const line = t => { try { fs.appendFileSync(file, new Date().toISOString().slice(11, 23) + ' ' + t + '\n'); } catch {} };
    const short = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u).slice(0, 80); } };
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https:\/\/(www\.)?soundcloud\.com\/service-worker\.js/.test(d.url) }));
    ses.webRequest.onBeforeSendHeaders((d, cb) => {
      const h = d.requestHeaders;
      for (const k of Object.keys(h)) if (k.toLowerCase() === 'user-agent' && h[k] !== CHROME_UA) h[k] = CHROME_UA;
      if (LOG && /soundcloud|captcha-delivery|google|apple|facebook/.test(d.url) && d.resourceType !== 'image' && d.resourceType !== 'media')
        line(`>> ${d.method} ${short(d.url)} [${d.resourceType}] ua=${(h['User-Agent'] || '').slice(0, 120)} ch=${h['sec-ch-ua'] || '-'} lang=${h['Accept-Language'] || '-'}`);
      cb({ requestHeaders: h });
    });
    if (LOG) {
      ses.webRequest.onCompleted(d => {
        if (d.statusCode < 300 && d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame' && d.resourceType !== 'xhr') return;
        const g = k => { const v = Object.entries(d.responseHeaders || {}).find(([n]) => n.toLowerCase() === k)?.[1]; return v ? String(v).slice(0, 80) : '-'; };
        line(`<< ${d.statusCode} ${d.method} ${short(d.url)} [${d.resourceType}] server=${g('server')} dd=${g('x-datadome')} cache=${g('x-cache')} cf=${g('x-amz-cf-id')}`);
      });
      ses.webRequest.onErrorOccurred(d => line(`!! ${d.error} ${d.method} ${short(d.url)} [${d.resourceType}]`));
    }
  }
  function scWindow() {
    if (scw && !scw.isDestroyed()) return scw;
    const ses = session.fromPartition('persist:sc');
    // a plain Chrome, which is what this is (only the app's name is left out)
    ses.setUserAgent(CHROME_UA);
    scw = new BrowserWindow({
      width: 1000, height: 780, show: false, title: 'Soranix - SoundCloud', icon: ICON, autoHideMenuBar: true,
      webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    scw.on('close', e => { if (!quitting) { e.preventDefault(); scw.hide(); } }); // closing just hides it
    // "Continue with Google / Apple / Facebook" open their sign-in pop-up in this same browser
    // (as in Aurora: the pop-up hands the sign-in back to the page that opened it). A pop-up that
    // starts blank (sign-in buttons often open it empty, then send it on) is allowed too, and so
    // are the pop-up's own pop-ups (Google's account chooser, Apple's two-step code); anything
    // else opens in your own browser.
    scPopups(scw.webContents, ses);
    return scw;
  }
  ipcMain.handle('sc', async (_e, fn) => {
    if (fn === 'stop') { if (scw && !scw.isDestroyed()) scw.destroy(); scw = null; return true; }
    // log out: your login (and everything else the SoundCloud session keeps) is cleared
    if (fn === 'logout') { await session.fromPartition('persist:sc').clearStorageData(); return true; }
    if (fn === 'signin') return scSignIn();
    // a change may be coming (a menu opened): the page starts loading now, so it's ready
    if (fn === 'warm') { if ((await scCookies()).oauth_token) { clearTimeout(scPageIdle); scPage().then(scPageDone, () => {}); } return true; }
    const w = scWindow();
    if (fn === 'show') { w.show(); w.focus(); return true; }
    if (fn === 'hide') { w.hide(); return true; }
    // SoundCloud's human check: its page, shown, so you can pass the check yourself
    if (fn === 'verify') { w.loadURL(SC_URL); w.show(); w.focus(); return true; }
    throw new Error('unknown SoundCloud call');
  });

  // ---- SoundCloud's web API, asked from here (like Aurora's own HTTP client)
  const scSes = () => session.fromPartition('persist:sc');
  const SC_ID_FILE = path.join(app.getPath('userData'), 'soundcloud-client.json');
  let scCid = '';
  async function scText(url, headers = {}) {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`SoundCloud request failed (${r.status}). Try again later.`);
    return r.text();
  }
  // the client id: in one of the last scripts soundcloud.com loads; kept, and found again when it stops working
  async function scClientId(fresh) {
    if (!fresh && !scCid) { try { scCid = JSON.parse(fs.readFileSync(SC_ID_FILE, 'utf8')).id || ''; } catch {} }
    if (!fresh && scCid) return scCid;
    const page = await scText(SC_WEB, { 'User-Agent': SC_UA });
    const scripts = [...page.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map(m => m[0]).reverse();
    for (const s of scripts) {
      const m = /client_id[:=]"?([a-zA-Z0-9]{32})/.exec(await scText(s, { 'User-Agent': SC_UA }));
      if (m) { scCid = m[1]; try { fs.writeFileSync(SC_ID_FILE, JSON.stringify({ id: scCid })); } catch {} return scCid; }
    }
    throw new Error('Could not reach SoundCloud. Please retry.');
  }
  // your SoundCloud login (from signing in in the SoundCloud window) and the human check's pass
  async function scCookies() {
    const out = {};
    for (const c of await scSes().cookies.get({ url: SC_WEB })) out[c.name] = c;
    return out;
  }
  const scTokenExp = tok => { try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).exp || 0; } catch { return 0; } };
  // the login lasts a day; the site swaps its refresh cookie for a new one the same way
  async function scRefresh() {
    const c = await scCookies();
    if (!c.oauth_token) return false;
    const r = await fetch(SC_WEB + '/n/api/refresh-token', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Cookie: Object.values(c).map(x => `${x.name}=${x.value}`).join('; '), Origin: SC_WEB, Referer: SC_WEB + '/', 'User-Agent': SC_UA } }).catch(() => null);
    if (!r?.ok) return false;
    for (const h of r.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = h.split(';'), i = pair.indexOf('='); if (i < 1) continue;
      const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
      const was = c[name], gone = !value || /max-age=0/i.test(attrs.join(';'));
      if (gone) await scSes().cookies.remove(SC_WEB, name).catch(() => {});
      else await scSes().cookies.set({ url: SC_WEB, name, value, domain: was?.domain, path: was?.path || '/', secure: true, httpOnly: was?.httpOnly ?? true,
        expirationDate: Math.floor(Date.now() / 1000) + 30 * 86400 }).catch(() => {});
    }
    return true;
  }
  // ---- Changes (likes, playlists) go out from a real soundcloud.com page, like Aurora's
  // SoundCloudWebWriter: SoundCloud's bot protection (DataDome) turns away changes that don't come
  // from a browser it has seen. A hidden soundcloud.com page (the SoundCloud session, so your
  // login and its pass are there) runs the site's own scripts, its protection included, and the
  // change is sent from inside it the way the site sends it: with your login, the protection's
  // cookie and its id header. Closed again 2 minutes after the last change.
  let scPageIdle = null, scPageBusy = Promise.resolve();
  // Ready as soon as the page itself is there (not after all its ads) and the protection's cookie
  // is set; one load at a time (a change and an early "warm" share it).
  let scPageLoading = null;
  async function scPage() {
    const w = scWindow();
    if (scPageLoading) { await scPageLoading; return w; }
    const u = w.webContents.getURL();
    if (u.startsWith(SC_WEB + '/') && !w.webContents.isLoading()) return w;
    scPageLoading = (async () => {
      const ready = new Promise(res => { const t = setTimeout(res, 20000); w.webContents.once('dom-ready', () => { clearTimeout(t); res(); }); });
      if (!u.startsWith(SC_WEB + '/')) w.loadURL(SC_URL);
      await ready;
      for (let i = 0; i < 30; i++) {
        if (i >= 3 && (await scSes().cookies.get({ url: SC_WEB, name: 'datadome' }).catch(() => [])).length) break;
        await new Promise(r => setTimeout(r, 100));
      }
    })();
    try { await scPageLoading; } finally { scPageLoading = null; }
    return w;
  }
  function scPageDone() {
    clearTimeout(scPageIdle);
    scPageIdle = setTimeout(() => { if (scw && !scw.isDestroyed() && !scw.isVisible()) { scw.destroy(); scw = null; } }, 120000);
  }
  async function scPageFetch(w, method, url, token, body) {
    const js = `(async () => {
      const dd = (document.cookie.match(/(?:^|; )datadome=([^;]+)/) || [])[1];
      const h = { Authorization: ${JSON.stringify('OAuth ' + token)}, Accept: 'application/json', 'Content-Type': 'application/json' };
      if (dd) h['x-datadome-clientid'] = dd;
      try {
        const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, credentials: 'include', headers: h, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} });
        return { status: r.status, text: await r.text() };
      } catch (e) { return { status: 0, text: String(e) }; }
    })()`;
    const r = await Promise.race([w.webContents.executeJavaScript(js, true), new Promise(res => setTimeout(() => res({ status: 0, text: 'timeout' }), 20000))]);
    if (!r?.status) throw new Error('Could not connect to SoundCloud. Please retry.');
    return r;
  }
  // SoundCloud's check, when it asks: shown in that page for you to pass yourself (Soranix never
  // answers it). Its frame hands the page the cookie it earned, as the site's own script does.
  function scCheckUrl(status, text) {
    if (status !== 403) return null;
    try { const u = new URL(JSON.parse(text).url); return u.protocol === 'https:' && /(^|\.)captcha-delivery\.com$/.test(u.hostname) ? u.href : null; } catch { return null; }
  }
  async function scPageCheck(w, url) {
    const shown = () => { w.setTitle('Soranix - SoundCloud check (pass it to continue)'); w.show(); w.focus(); };
    shown();
    const js = `new Promise(res => {
      const f = document.createElement('iframe'); f.id = 'soranix-check'; f.src = ${JSON.stringify(url)};
      f.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;border:0;z-index:2147483647;background:#fff';
      const h = e => {
        let host = ''; try { host = new URL(e.origin).hostname; } catch (x) { return; }
        if (host !== 'captcha-delivery.com' && !host.endsWith('.captcha-delivery.com')) return;
        let d = e.data; try { if (typeof d === 'string') d = JSON.parse(d); } catch (x) { return; }
        if (!d || !d.cookie) return;
        document.cookie = d.cookie; f.remove(); removeEventListener('message', h); res(true);
      };
      addEventListener('message', h);
      window.__sxCheckCancel = () => { f.remove(); removeEventListener('message', h); res(false); };
      document.body.appendChild(f);
    })`;
    let onHide;
    const closed = new Promise(res => { onHide = () => res(false); w.once('hide', onHide); });
    const ok = await Promise.race([w.webContents.executeJavaScript(js, true).catch(() => false), closed, new Promise(res => setTimeout(() => res(false), 300000))]);
    w.removeListener('hide', onHide);
    if (!ok) w.webContents.executeJavaScript('window.__sxCheckCancel && __sxCheckCancel()').catch(() => {});
    if (w.isVisible()) w.hide();
    return !!ok;
  }
  // a change, from the page; one at a time
  function scWrite(method, url, token, body) {
    const run = scPageBusy.then(async () => {
      clearTimeout(scPageIdle);
      try {
        let w = await scPage();
        let r = await scPageFetch(w, method, url, token, body);
        const check = scCheckUrl(r.status, r.text);
        if (check) {
          if (!(await scPageCheck(w, check))) return r;
          // the page's protection script still holds the refused visit: a fresh page, then once more
          w.loadURL(SC_URL); w = await scPage();
          r = await scPageFetch(w, method, url, token, body);
        }
        return r;
      } finally { scPageDone(); }
    });
    scPageBusy = run.catch(() => {});
    return run;
  }
  const scGet = (pathOrUrl, retry = false) => scReq('GET', pathOrUrl, null, retry);
  let scMe = { tok: '', id: '' };
  async function scMeId() {
    const tok = (await scCookies()).oauth_token?.value || '';
    if (tok && scMe.tok === tok && scMe.id) return scMe.id;
    const me = await scGet('/me'); scMe = { tok, id: String(me.id) }; return scMe.id;
  }
  async function scReq(method, pathOrUrl, body = null, retry = false) {
    const u = new URL(String(pathOrUrl).startsWith('https://') ? pathOrUrl : SC_API + pathOrUrl);
    if (u.origin !== SC_API) throw new Error('not a SoundCloud address');
    u.searchParams.set('client_id', await scClientId(retry));
    let c = await scCookies();
    // (renewed only when it says it runs out within 5 minutes; a login without a date isn't renewed ahead)
    const exp = c.oauth_token ? scTokenExp(c.oauth_token.value) : 0;
    if (exp && exp - Date.now() / 1000 < 300) { await scRefresh(); c = await scCookies(); }
    const headers = { Accept: 'application/json', Origin: SC_WEB, Referer: SC_WEB + '/', 'User-Agent': SC_UA };
    if (body) headers['Content-Type'] = 'application/json';
    if (c.oauth_token) headers.Authorization = 'OAuth ' + c.oauth_token.value;
    if (c.datadome) headers.Cookie = 'datadome=' + c.datadome.value;   // (a passed human check counts)
    let r, text;
    if (method !== 'GET' && c.oauth_token) {
      const w = await scWrite(method, u.href, c.oauth_token.value, body);
      r = { status: w.status, ok: w.status >= 200 && w.status < 300 }; text = w.text;
    } else {
      try { r = await fetch(u, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); }
      catch { throw new Error('Could not connect to SoundCloud. Please retry.'); }
      text = await r.text();
    }
    if (r.status === 403 && /captcha-delivery\.com/.test(text)) throw new Error(SC_VERIFY);
    // a stale client id is refused like a bad login: once more with a fresh id (and a fresh login)
    if ((r.status === 401 || r.status === 403) && !retry) { if (r.status === 401 && c.oauth_token) await scRefresh(); return scReq(method, pathOrUrl, body, true); }
    if (r.status === 401) throw new Error(c.oauth_token ? 'Your SoundCloud login ran out: sign in again from the library.' : 'Sign in to SoundCloud to do this.');
    if (r.status === 403) throw new Error('SoundCloud did not allow this request. Please try again.');
    if (r.status === 404) throw new Error('SoundCloud could not find this.');
    if (!r.ok) throw new Error(`SoundCloud request failed (${r.status}). Try again later.`);
    return text ? JSON.parse(text) : null;
  }
  // what Soranix gets: songs in the same shape as from YouTube Music
  const scPath = url => { try { return new URL(url).pathname.replace(/\/$/, ''); } catch { return ''; } };
  const scArt = (u, size) => String(u || '').replace(/-(large|t\d+x\d+|crop|original)\.(jpg|png)/, `-${size}.$2`);
  const scList = j => (Array.isArray(j) ? j : j?.collection || []);
  function scSong(a) {
    if (!a || a.kind !== 'track' || a.policy === 'BLOCK') return null;
    const pm = a.publisher_metadata || {}, user = a.user || {}, cover = a.artwork_url || user.avatar_url || '';
    return { kind: 'track', videoId: String(a.id), url: scPath(a.permalink_url), type: a.policy === 'SNIP' ? 'SNIP' : '',
      title: a.title || '', artists: [pm.artist || user.username || ''].filter(Boolean), album: pm.album_title || '',
      dur: a.full_duration || a.duration || 0, img: scArt(cover, 't67x67'), imgLarge: scArt(cover, 't500x500') };
  }
  function scCard(a) {
    if (!a) return null;
    if (a.kind === 'track') return scSong(a);
    const pic = a.artwork_url || a.avatar_url || a.calculated_artwork_url || a.user?.avatar_url, img = scArt(pic, 't200x200'), imgLarge = scArt(pic, 't500x500');
    if (a.kind === 'user') return { type: 'artist', id: scPath(a.permalink_url), name: a.username || a.full_name || '', sub: [a.city, a.followers_count != null ? `${Number(a.followers_count).toLocaleString('en')} followers` : ''].filter(Boolean).join(' • '), img, imgLarge };
    if (/playlist/.test(a.kind || '')) {
      const album = /album|ep|single|compilation/i.test(a.set_type || '');
      return { type: album ? 'album' : 'playlist', id: a.kind === 'system-playlist' && a.urn ? 'urn:' + a.urn : scPath(a.permalink_url), name: a.title || a.short_title || '',
        num: a.kind === 'system-playlist' ? undefined : a.id, ownerId: a.user_id ?? a.user?.id, sharing: a.sharing, description: a.description || '', link: a.permalink_url || '',
        sub: [album ? 'Album' : 'Playlist', a.user?.username || a.made_for?.username || '', a.release_date ? String(a.release_date).slice(0, 4) : a.track_count ? `${a.track_count} songs` : ''].filter(Boolean).join(' • '), img, imgLarge };
    }
    return null;
  }
  // a playlist's songs come partly as bare ids: the rest are asked for, 50 at a time
  async function scFullTracks(tracks) {
    const have = new Map(tracks.filter(t => t?.title).map(t => [String(t.id), t]));
    const need = tracks.filter(t => t && !t.title).map(t => String(t.id));
    for (let i = 0; i < need.length && i < 500; i += 50) for (const t of scList(await scGet('/tracks?ids=' + need.slice(i, i + 50).join(',')))) have.set(String(t.id), t);
    return tracks.map(t => have.get(String(t?.id))).map(scSong).filter(Boolean);
  }
  const scResolve = p => scGet('/resolve?url=' + encodeURIComponent(SC_WEB + String(p)));
  async function scOwnPlaylist(id) {
    if (String(id).startsWith('urn:')) throw new Error('SoundCloud\'s own mixes can\'t be changed');
    const pl = await scResolve(id), me = await scMeId();
    if (!pl?.id) throw new Error('SoundCloud could not find this playlist');
    if (String(pl.user_id ?? pl.user?.id) !== me) throw new Error('this isn\'t your playlist');
    return pl;
  }
  const SC_FN = {
    async signedIn() { return !!(await scCookies()).oauth_token; },
    // your login, pasted from your own browser (Firefox / Chrome: the soundcloud.com cookie
    // "oauth_token"), for when SoundCloud's sign-in refuses Soranix's built-in browser. Kept in the
    // SoundCloud session like a sign-in there, and checked with SoundCloud right away.
    async setLogin(value) {
      let v = String(value || '').trim().replace(/^oauth_token\s*[=:]\s*/i, '').replace(/^["']|["']$/g, '');
      if (!/^[\w.\-~+/=]{20,4096}$/.test(v)) throw new Error('That doesn\'t look like the oauth_token value. Copy only its Value.');
      const exp = scTokenExp(v), ses = scSes();
      const old = (await ses.cookies.get({ url: SC_WEB, name: 'oauth_token' }).catch(() => []))[0];
      await ses.cookies.set({ url: SC_WEB, name: 'oauth_token', value: v, domain: '.soundcloud.com', path: '/', secure: true,
        expirationDate: exp > Date.now() / 1000 ? exp : Math.floor(Date.now() / 1000) + 86400 });
      try { const me = await scGet('/me'); return { name: me.username || me.full_name || '', handle: me.permalink ? '@' + me.permalink : '' }; }
      catch (e) {
        await ses.cookies.remove(SC_WEB, 'oauth_token').catch(() => {});
        // (the login you had before stays)
        if (old) await ses.cookies.set({ url: SC_WEB, name: 'oauth_token', value: old.value, domain: old.domain, path: old.path || '/', secure: true,
          ...(old.expirationDate ? { expirationDate: old.expirationDate } : {}) }).catch(() => {});
        throw new Error(/ran out|Sign in/.test(e.message) ? 'SoundCloud didn\'t accept that login (it may have run out): copy it again from your browser.' : e.message);
      }
    },
    // a small question, to see whether SoundCloud answers again (after its human check)
    async ping() { await scGet('/search/tracks?q=a&limit=1'); return true; },
    async find(q, filter) {
      const p = { songs: '/search/tracks', artists: '/search/users', albums: '/search/albums', playlists: '/search/playlists_without_albums' }[filter] || '/search';
      return scList(await scGet(`${p}?q=${encodeURIComponent(String(q))}&limit=40`)).map(scCard).filter(Boolean).slice(0, 60);
    },
    // one page of results and SoundCloud's link to the next (More)
    async findPage(q, filter, next) {
      const p = { songs: '/search/tracks', artists: '/search/users', albums: '/search/albums', playlists: '/search/playlists_without_albums' }[filter] || '/search';
      const j = await scGet(next || `${p}?q=${encodeURIComponent(String(q))}&limit=40`);
      return { items: scList(j).map(scCard).filter(Boolean), next: j?.next_href || null };
    },
    // Discover: the sections of SoundCloud's Discover page (its "mixed selections")
    async home() {
      return scList(await scGet('/mixed-selections?limit=12')).map(s => ({ title: s.title || s.short_title || '', items: scList(s.items).map(scCard).filter(Boolean), more: null }))
        .filter(s => s.title && s.items.length);
    },
    async playlist(id) {
      const pl = String(id).startsWith('urn:') ? await scGet('/system-playlists/' + encodeURIComponent(String(id).slice(4))) : await scResolve(id);
      return scFullTracks(pl?.tracks || []);
    },
    async album(id) { return SC_FN.playlist(id); },
    // a pasted / copied SoundCloud link: a song, a playlist or album, or someone's page (their popular songs)
    async link(url) {
      const u = new URL(String(url));
      if (!/(^|\.)soundcloud\.com$/i.test(u.hostname)) throw new Error('not a SoundCloud link');
      const x = await scGet('/resolve?url=' + encodeURIComponent(SC_WEB + u.pathname));
      if (x?.kind === 'track') { const s = scSong(x); if (!s) throw new Error('SoundCloud doesn\'t play this song here'); return { kind: 'song', title: s.title, sub: s.artists.join(', '), songs: [s] }; }
      if (x?.kind === 'playlist' || x?.kind === 'system-playlist') return { kind: 'playlist', title: x.title || '', sub: x.user?.username || 'SoundCloud', img: scArt(x.artwork_url || '', 't67x67'), songs: await scFullTracks(x.tracks || []) };
      if (x?.kind === 'user') return { kind: 'artist', title: x.username || '', sub: 'Popular songs', img: scArt(x.avatar_url || '', 't67x67'), songs: scList(await scGet(`/users/${x.id}/toptracks?limit=50`)).map(scSong).filter(Boolean) };
      throw new Error('Soranix can\'t play this kind of SoundCloud link');
    },
    async artist(p) { const u = await scResolve(p); return scList(await scGet(`/users/${u.id}/toptracks?limit=50`)).map(scSong).filter(Boolean); },
    async liked() { const me = await scGet('/me'); return scList(await scGet(`/users/${me.id}/track_likes?limit=200`)).map(x => scSong(x.track)).filter(Boolean); },
    // your library: the playlists and albums you made or liked (and SoundCloud's mixes you saved),
    // newest first, every page (up to 500); own = made by you (liked ones can be unliked)
    async playlists() {
      const out = [];
      let next = '/me/library/all?limit=50';
      for (let i = 0; next && i < 10; i++) {
        const j = await scGet(next);
        for (const x of scList(j)) {
          const raw = x.playlist || x.system_playlist, c = scCard(raw);
          if (c) out.push({ id: c.id, name: c.name, sub: c.sub, img: c.img, own: !/like/i.test(String(x.type || '')) && !x.system_playlist, kind: String(x.type || ''),
            num: c.num, sharing: c.sharing, description: c.description, link: c.link });
        }
        next = j?.next_href || null;
      }
      return out;
    },
    // a new playlist (private), with songs if given
    async newPlaylist(title, ids) {
      const name = String(title || '').trim().slice(0, 100);
      if (!name) throw new Error('give the playlist a name');
      const tracks = (ids || []).map(Number).filter(Boolean);
      const pl = await scReq('POST', '/playlists', { playlist: { title: name, sharing: 'private', tracks } });
      const c = scCard(pl); if (!c) throw new Error('SoundCloud did not make the playlist');
      return c;
    },
    // like (save to your library) or unlike someone's playlist or album
    async likePlaylist(id, on, num, ownerId) {
      if (String(id).startsWith('urn:')) throw new Error('SoundCloud\'s own mixes can\'t be liked here');
      const pl = num ? { id: num, user_id: ownerId } : await scResolve(id), me = await scMeId();
      if (!pl?.id) throw new Error('SoundCloud could not find this playlist');
      if (String(pl.user_id ?? pl.user?.id) === me) throw new Error('this is your own playlist');
      await scReq(on ? 'PUT' : 'DELETE', `/users/${me}/playlist_likes/${pl.id}`);
      return true;
    },
    // your Likes and your playlists (signed in): what SoundCloud's own buttons do
    async like(ids) { const me = await scMeId(); for (const id of ids || []) await scReq('PUT', `/users/${me}/track_likes/${encodeURIComponent(String(id))}`); return true; },
    async unlike(ids) { const me = await scMeId(); for (const id of ids || []) await scReq('DELETE', `/users/${me}/track_likes/${encodeURIComponent(String(id))}`); return true; },
    async addToPlaylist(id, ids) {
      if (String(id).startsWith('urn:')) throw new Error('SoundCloud\'s own mixes can\'t be changed');
      const pl = await scResolve(id), me = await scGet('/me');
      if (String(pl?.user_id ?? pl?.user?.id) !== String(me.id)) throw new Error('you can only add songs to your own playlists');
      const have = (pl.tracks || []).map(t => Number(t.id)), add = (ids || []).map(Number).filter(n => n && !have.includes(n));
      if (!add.length) return true;
      await scReq('PUT', `/playlists/${pl.id}`, { playlist: { tracks: [...have, ...add] } });
      return true;
    },
    // ---- your own playlists: rename / description / public or private, delete, remove and move songs
    async editPlaylist(id, change) {
      const pl = await scOwnPlaylist(id), body = {};
      if (change?.title != null) { const t = String(change.title).trim().slice(0, 100); if (!t) throw new Error('give the playlist a name'); body.title = t; }
      if (change?.description != null) body.description = String(change.description).slice(0, 4000);
      if (change?.sharing != null) { if (!['public', 'private'].includes(change.sharing)) throw new Error('bad sharing'); body.sharing = change.sharing; }
      const j = await scReq('PUT', `/playlists/${pl.id}`, { playlist: body });
      return scCard(j || { ...pl, ...body });
    },
    // a song's SoundCloud page (for Copy link, when the row doesn't carry it)
    async trackLink(id) { const t = await scGet('/tracks/' + encodeURIComponent(String(id))); return t?.permalink_url || ''; },
    async deletePlaylist(id) { const pl = await scOwnPlaylist(id); await scReq('DELETE', `/playlists/${pl.id}`); return true; },
    async removeFromPlaylist(id, ids) {
      const pl = await scOwnPlaylist(id), gone = new Set((ids || []).map(String));
      const now = (pl.tracks || []).map(t => Number(t.id)), keep = now.filter(n => !gone.has(String(n)));
      if (keep.length !== now.length) await scReq('PUT', `/playlists/${pl.id}`, { playlist: { tracks: keep } });
      return now.length - keep.length;
    },
    // where: 'up' | 'down' | 'top' | 'bottom' | { before: a song's id, or null for the end }
    // (the songs keep their order among themselves)
    async moveInPlaylist(id, ids, where) {
      const pl = await scOwnPlaylist(id), pick = new Set((ids || []).map(String));
      const now = (pl.tracks || []).map(t => Number(t.id));
      let order = now.slice();
      if (where === 'top' || where === 'bottom') {
        const moved = order.filter(n => pick.has(String(n))), rest = order.filter(n => !pick.has(String(n)));
        order = where === 'top' ? [...moved, ...rest] : [...rest, ...moved];
      } else if (where === 'up') {
        for (let i = 1; i < order.length; i++) if (pick.has(String(order[i])) && !pick.has(String(order[i - 1]))) [order[i - 1], order[i]] = [order[i], order[i - 1]];
      } else if (where === 'down') {
        for (let i = order.length - 2; i >= 0; i--) if (pick.has(String(order[i])) && !pick.has(String(order[i + 1]))) [order[i + 1], order[i]] = [order[i], order[i + 1]];
      } else if (where && typeof where === 'object') {
        // dragged: the songs go right before that song (at the end when it's gone or not given)
        const moved = order.filter(n => pick.has(String(n))), rest = order.filter(n => !pick.has(String(n)));
        const b = where.before == null ? -1 : rest.findIndex(n => String(n) === String(where.before));
        rest.splice(b < 0 ? rest.length : b, 0, ...moved);
        order = rest;
      } else throw new Error('bad move');
      if (order.join() !== now.join()) await scReq('PUT', `/playlists/${pl.id}`, { playlist: { tracks: order } });
      return order.map(String);
    },
    async account() { if (!(await scCookies()).oauth_token) return null; const a = await scGet('/me'); return { name: a.username || a.full_name || '', handle: a.permalink ? '@' + a.permalink : '' }; },
    // a song's stream: SoundCloud's signed link to it (HLS or a plain file), like Aurora; previews
    // (Go+ songs) and encrypted streams can't be played here
    async stream(id) {
      const t = await scGet('/tracks/' + encodeURIComponent(String(id)));
      const all = t?.media?.transcodings || [];
      const ok = all.filter(x => !x.snipped && x.url && ['hls', 'progressive'].includes(x.format?.protocol) && !/ogg|opus/i.test(x.format?.mime_type || ''));
      const pick = ok.find(x => x.format.protocol === 'progressive') || ok[0];
      if (!pick) throw new Error(all.some(x => x.snipped) || t?.policy === 'SNIP' ? 'Go+ only - skipped' : 'SoundCloud only streams this song encrypted (Go+) - skipped');
      const s = await scGet(pick.url + (pick.url.includes('?') ? '&' : '?') + 'track_authorization=' + encodeURIComponent(t.track_authorization || ''));
      if (!/^https:\/\//.test(s?.url || '')) throw new Error('SoundCloud gave no stream for this song');
      return { url: s.url, hls: pick.format.protocol === 'hls', track: scSong(t) };
    },
  };
  // ---- Skins: classic Winamp 2 skins (.wsz files) in the Skins folder (%APPDATA%/Soranix/Skins).
  // list / read(name) -> bytes / add(name, bytes) / remove(name) / folder (opens it)
  const SKIN_DIR = path.join(app.getPath('userData'), 'Skins');
  const skinName = n => { const b = path.basename(String(n || '')); if (!/\.(wsz|zip)$/i.test(b)) throw new Error('not a skin file'); return b; };
  ipcMain.handle('skins', async (_e, fn, name, bytes) => {
    fs.mkdirSync(SKIN_DIR, { recursive: true });
    if (fn === 'list') return fs.readdirSync(SKIN_DIR).filter(f => /\.(wsz|zip)$/i.test(f)).sort((a, b) => a.localeCompare(b));
    if (fn === 'read') return fs.readFileSync(path.join(SKIN_DIR, skinName(name)));
    if (fn === 'add') {
      const b = Buffer.from(bytes);
      if (b.length > 20e6 || b.readUInt32LE(0) !== 0x04034b50) throw new Error('not a skin file (a .wsz is a ZIP)');
      fs.writeFileSync(path.join(SKIN_DIR, skinName(name)), b); return skinName(name);
    }
    if (fn === 'remove') { fs.rmSync(path.join(SKIN_DIR, skinName(name)), { force: true }); return true; }
    if (fn === 'folder') { shell.openPath(SKIN_DIR); return true; }
    throw new Error('unknown skins call');
  });

  // ---- MilkDrop presets you added (Butterchurn .json presets) in the Presets folder
  // (%APPDATA%/Soranix/Presets). list -> names / read(name) -> text / add(name, text) / remove(name) /
  // folder (opens it). The page checks and rebuilds each preset before MilkDrop uses it (mdClean).
  const PRESET_DIR = path.join(app.getPath('userData'), 'Presets');
  const presetFile = n => {
    const b = path.basename(String(n || '')).replace(/\.json$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
    if (!b || b.length > 180 || /^\.+$/.test(b)) throw new Error('not a preset name');
    return path.join(PRESET_DIR, b + '.json');
  };
  ipcMain.handle('presets', async (_e, fn, name, text) => {
    fs.mkdirSync(PRESET_DIR, { recursive: true });
    if (fn === 'list') return fs.readdirSync(PRESET_DIR).filter(f => /\.json$/i.test(f)).map(f => f.slice(0, -5)).sort((a, b) => a.localeCompare(b));
    if (fn === 'read') { const f = presetFile(name); if (fs.statSync(f).size > 2e6) throw new Error('preset too big'); return fs.readFileSync(f, 'utf8'); }
    if (fn === 'add') {
      const t = String(text || '');
      if (t.length > 2e6) throw new Error('preset too big');
      const p = JSON.parse(t); if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('not a Butterchurn preset');
      const f = presetFile(name); fs.writeFileSync(f, t); return path.basename(f, '.json');
    }
    if (fn === 'remove') { fs.rmSync(presetFile(name), { force: true }); return true; }
    if (fn === 'folder') { shell.openPath(PRESET_DIR); return true; }
    throw new Error('unknown presets call');
  });

  // ---- Links: play a Spotify / YouTube Music / SoundCloud link in Soranix
  // short links (spotify.link, on.soundcloud.com) are followed to the real page (one request)
  ipcMain.handle('resolve-link', async (_e, url) => {
    const u = new URL(String(url));
    if (!/^(spotify\.link|spotify\.app\.link|on\.soundcloud\.com)$/i.test(u.hostname)) throw new Error('not a short link');
    const r = await fetch(u.href, { redirect: 'follow', headers: { 'user-agent': CHROME_UA } });
    let to = r.url;
    if (/spotify\.(app\.)?link$/i.test(new URL(to).hostname)) to = ((await r.text()).match(/https:\/\/open\.spotify\.com\/[^"'\s<>\\?]+/) || [])[0] || to;
    return to;
  });
  // Search lyrics > Upload lyrics: lyrics go to LRCLIB (lrclib.net), which takes anonymous
  // uploads after a small proof of work (find a number that makes SHA-256(prefix + number) fall
  // under the target: about 16 million tries). It's solved on a few worker threads so Soranix
  // keeps running, then the lyrics are sent once with the answer. Sent from here, not the page,
  // because LRCLIB's upload isn't open to web pages (CORS).
  const LRCLIB_UA = 'Soranix (https://github.com/mixooo/Soranix)';
  const solveLrclib = (prefix, targetHex) => new Promise((resolve, reject) => {
    const { Worker } = require('worker_threads');
    const n = Math.max(1, Math.min(8, require('os').cpus().length - 1));
    const code = `const { parentPort, workerData: w } = require('worker_threads'); const crypto = require('crypto');
      const target = Buffer.from(w.target, 'hex'), base = crypto.createHash('sha256').update(w.prefix);
      for (let nonce = w.start; ; nonce += w.step) {
        const h = base.copy().update(String(nonce)).digest();
        let ok = true;
        for (let i = 0; i < h.length; i++) { if (h[i] > target[i]) { ok = false; break; } if (h[i] < target[i]) break; }
        if (ok) { parentPort.postMessage(nonce); break; }
      }`;
    const ws = []; let done = false;
    const finish = (err, v) => { if (done) return; done = true; clearTimeout(timer); ws.forEach(w => w.terminate()); err ? reject(err) : resolve(v); };
    const timer = setTimeout(() => finish(new Error("LRCLIB's check took too long")), 180000);
    for (let i = 0; i < n; i++) {
      const w = new Worker(code, { eval: true, workerData: { prefix, target: targetHex, start: i, step: n } });
      w.on('message', v => finish(null, String(v))); w.on('error', e => finish(e)); ws.push(w);
    }
  });
  ipcMain.handle('lrclib-publish', async (_e, d) => {
    const s = v => String(v ?? '').trim();
    const body = { trackName: s(d?.trackName), artistName: s(d?.artistName), albumName: s(d?.albumName), duration: Math.round(+d?.duration || 0) };
    if (!body.trackName || !body.artistName || !body.albumName || !(body.duration > 0)) throw new Error('song, artist, album and length are needed');
    if (s(d?.plainLyrics)) body.plainLyrics = s(d.plainLyrics);
    if (s(d?.syncedLyrics)) body.syncedLyrics = s(d.syncedLyrics);
    // (no lyrics at all would mark the song as instrumental on LRCLIB: not from here)
    if (!body.plainLyrics && !body.syncedLyrics) throw new Error('there are no lyrics to upload');
    const cr = await fetch('https://lrclib.net/api/request-challenge', { method: 'POST', headers: { 'user-agent': LRCLIB_UA } });
    if (!cr.ok) throw new Error('LRCLIB answered ' + cr.status);
    const ch = await cr.json();
    if (!/^[\w-]+$/.test(ch?.prefix || '') || !/^[0-9a-f]{64}$/i.test(ch?.target || '')) throw new Error('LRCLIB sent an unexpected check');
    const nonce = await solveLrclib(ch.prefix, ch.target);
    const r = await fetch('https://lrclib.net/api/publish', {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'user-agent': LRCLIB_UA, 'content-type': 'application/json', 'x-publish-token': ch.prefix + ':' + nonce },
    });
    if (r.ok) return { ok: true };
    const j = await r.json().catch(() => ({}));
    throw new Error(j.message || 'LRCLIB answered ' + r.status);
  });
  // Download songs as audio files (yt-dlp + ffmpeg, fetched on first use): see downloads.js
  require('./downloads.js')({ ipcMain, app, shell, getWin: () => win });
  // the link Soranix was started with (asked for once, when the player is ready)
  ipcMain.handle('start-link', () => { const l = startLink; startLink = ''; return l; });
  // Settings > Links > Play copied links: a new music link copied in another app (Discord,
  // Telegram, a browser...) shows a Windows notification, and clicking it plays the link.
  // The clipboard is watched by a tiny helper (helpers/clip.exe), not by Soranix itself:
  // reading the clipboard waits on whichever app put something there, and a stuck app would
  // freeze Soranix. Windows tells the helper when the clipboard changes (no polling); it quits
  // with Soranix.
  let clipProc = null, clipNote = null;
  const clipStop = () => { try { clipProc?.kill(); } catch {} clipProc = null; };
  app.on('will-quit', clipStop);
  ipcMain.handle('link-watch', (_e, on) => {
    clipStop();
    if (PORTED) return PORTED.linkWatch(on, text => { if (win && !win.isDestroyed()) win.webContents.send('link-event', { type: 'copied', text }); });
    if (!on) return false;
    const exe = path.join(ROOT, 'helpers', 'clip.exe');
    if (!fs.existsSync(exe)) return false;
    clipProc = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    clipProc.on('error', () => { clipProc = null; });
    let buf = '';
    clipProc.stdout.on('data', d => {
      buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const l of lines) {
        const t = Buffer.from(l.trim(), 'base64').toString('utf8');
        if (t && win && !win.isDestroyed()) win.webContents.send('link-event', { type: 'copied', text: t });
      }
    });
    const me = clipProc; clipProc.on('exit', () => { if (clipProc === me) clipProc = null; });
    return true;
  });
  ipcMain.handle('link-notify', (_e, title, body, text) => {
    if (!Notification.isSupported()) return false;
    try { clipNote?.close(); } catch {}
    clipNote = new Notification({ title: String(title), body: String(body), silent: true });
    noteLink = { text: String(text), at: Date.now() };
    clipNote.on('click', () => {
      noteLink = null;
      if (host && !host.isDestroyed()) { if (host.isMinimized()) host.restore(); host.show(); }
      if (win && !win.isDestroyed()) { win.focus(); win.webContents.send('link-event', { type: 'open', text: String(text) }); }
    });
    clipNote.show();
    return true;
  });
  // Settings > Links > Open spotify: links in Soranix: Windows sends spotify: links (from Discord,
  // browsers, the "Open in app" buttons) to Soranix instead of the Spotify app. What was there
  // before is kept and put back when it's turned off. (The Spotify app takes them back each time
  // it starts, so Soranix sets this again at each start while it's on.)
  const SP_KEY = 'HKCU\\Software\\Classes\\spotify', SP_CMD = SP_KEY + '\\shell\\open\\command';
  const SP_SAVE = path.join(app.getPath('userData'), 'spotify-links.json');
  const reg = args => new Promise(res => execFile('reg', args, { windowsHide: true }, (err, out) => res(err ? null : String(out))));
  const spCmdNow = async () => { const o = await reg(['query', SP_CMD, '/ve']); return o ? (o.match(/REG_(?:EXPAND_)?SZ\s+(.*)/) || [])[1]?.trim() || '' : ''; };
  const spMine = () => `"${process.execPath}"${app.isPackaged ? '' : ` "${ROOT}"`} "%1"`;
  ipcMain.handle('spotify-links', async (_e, on) => {
    if (PORTED) return PORTED.spotifyLinks(!!on);
    const now = await spCmdNow(), mine = spMine();
    if (on) {
      if (now !== mine) {
        if (now) fs.writeFileSync(SP_SAVE, JSON.stringify({ prev: now }));
        await reg(['add', SP_KEY, '/v', 'URL Protocol', '/d', '', '/f']);
        await reg(['add', SP_CMD, '/ve', '/d', mine, '/f']);
      }
      return { on: (await spCmdNow()) === mine };
    }
    if (now === mine) {
      let prev = ''; try { prev = JSON.parse(fs.readFileSync(SP_SAVE, 'utf8')).prev || ''; } catch {}
      if (prev) await reg(['add', SP_CMD, '/ve', '/d', prev, '/f']);
      else await reg(['delete', SP_KEY, '/f']);
    }
    return { on: false };
  });

  // Navidrome / Subsonic server: its own file
  require('./navidrome-main').register(ipcMain, app);
  ipcMain.handle('scapi', async (_e, fn, args) => {
    if (!Object.hasOwn(SC_FN, fn)) throw new Error('unknown SoundCloud call');
    return SC_FN[fn](...(Array.isArray(args) ? args : []));
  });

  // ---- Sign in to SoundCloud, built like Aurora: ONE SoundCloud browser (the persist:sc session)
  // for everything: the sign-in page, SoundCloud's check and the hidden pages that send changes
  // share the same saved profile, so your login and any check you pass stay with the pages that
  // use them (nothing is copied between browsers). You sign in on SoundCloud's own page
  // yourself; when SoundCloud gives the page your login, Soranix checks it and hides the window.
  // The old separate sign-in browser (persist:sc-login) and its saved data are removed.
  // (the bookmark sign-in of a test build registered soranix:// links: that's undone)
  try { app.removeAsDefaultProtocolClient('soranix', process.execPath, app.isPackaged ? [] : [ROOT]); } catch {}
  for (const old of ['sc-login', 'sc-signin']) try { fs.rmSync(path.join(app.getPath('userData'), 'Partitions', old), { recursive: true, force: true }); } catch {}
  let scSigning = null;
  function scSignIn() {
    const w = scWindow();
    w.setTitle('Soranix - Sign in to SoundCloud');
    w.show(); w.focus();
    if (scSigning) return true;
    const ses = scSes();
    const send = m => { if (win && !win.isDestroyed()) win.webContents.send('ytm-event', m); };
    let busy = false;
    const done = () => { ses.cookies.removeListener('changed', onCookie); w.removeListener('hide', onHide); scSigning = null; };
    const take = async () => {
      if (busy) return; busy = true;
      await new Promise(r => setTimeout(r, 1500));   // (the renewal key comes in the same answer)
      try {
        const me = await scGet('/me');
        send({ type: 'sc-login', account: { name: me.username || me.full_name || '', handle: me.permalink ? '@' + me.permalink : '' } });
        done();
        if (!w.isDestroyed()) { w.hide(); scPageDone(); }
      } catch (e) { busy = false; send({ type: 'sc-login', error: e.message }); }
    };
    const onCookie = (_e, c, _cause, removed) => {
      if (!removed && c.name === 'oauth_token' && c.value && /(^|\.)soundcloud\.com$/.test(String(c.domain).replace(/^\./, ''))) take();
    };
    const onHide = () => { if (!busy) { done(); scPageDone(); } };   // (closed without signing in)
    ses.cookies.on('changed', onCookie);
    w.once('hide', onHide);
    scSigning = true;
    clearTimeout(scPageIdle);
    w.loadURL('https://soundcloud.com/signin');
    return true;
  }
  // ---------------------------------------------------------------- Discord activity
  // "Listening to YouTube Music / SoundCloud / Spotify" on your Discord profile: Soranix talks to
  // the Discord app on this PC the way games do (its local connection, nothing over the internet
  // from here). The title is the name of the Discord application whose id the page sends (one per
  // service, made by you in Discord's Developer Portal); the song, artist, cover and progress bar
  // come from the player. Only the song shown is sent, to Discord.
  const net = require('net');
  const DC = { sock: null, appId: '', ready: false };
  const dcFrame = (op, obj) => { const j = Buffer.from(JSON.stringify(obj)); const h = Buffer.alloc(8); h.writeInt32LE(op, 0); h.writeInt32LE(j.length, 4); return Buffer.concat([h, j]); };
  const dcPipe = i => (IS_WIN ? `\\\\?\\pipe\\discord-ipc-${i}` : path.join(process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp', `discord-ipc-${i}`));
  function dcClose() { try { DC.sock?.destroy(); } catch {} DC.sock = null; DC.ready = false; DC.appId = ''; }
  async function dcConnect(appId) {
    if (DC.sock && DC.ready && DC.appId === appId) return true;
    dcClose();
    let sock = null;
    for (let i = 0; i < 10 && !sock; i++) {
      sock = await new Promise(res => { const s = net.createConnection(dcPipe(i), () => res(s)); s.once('error', () => res(null)); });
    }
    if (!sock) return false;   // Discord isn't running
    DC.sock = sock; DC.appId = appId;
    return new Promise(res => {
      let buf = Buffer.alloc(0), done = false;
      const end = v => { if (!done) { done = true; res(v); } };
      sock.on('data', d => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 8) {
          const op = buf.readInt32LE(0), len = buf.readInt32LE(4);
          if (buf.length < 8 + len) break;
          let msg = null; try { msg = JSON.parse(buf.subarray(8, 8 + len).toString()); } catch {}
          buf = buf.subarray(8 + len);
          if (op === 1 && msg?.evt === 'READY') { DC.ready = true; end(true); }
          else if (op === 2) { if (DC.sock === sock) dcClose(); end(false); }          // closed (an unknown app id, say)
          else if (op === 3) sock.write(dcFrame(4, msg));                              // ping -> pong
        }
      });
      sock.on('error', () => { if (DC.sock === sock) dcClose(); end(false); });
      sock.on('close', () => { if (DC.sock === sock) dcClose(); end(false); });
      sock.write(dcFrame(0, { v: 1, client_id: appId }));
      setTimeout(() => end(DC.ready), 5000);
    });
  }
  ipcMain.handle('discord', async (_e, appId, activity) => {
    // off: the activity is taken away (closing the connection clears it too)
    if (!appId) { if (DC.sock && DC.ready) { try { DC.sock.write(dcFrame(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: null }, nonce: String(Date.now()) })); } catch {} } setTimeout(dcClose, 300); return 'off'; }
    if (!/^\d{15,22}$/.test(String(appId))) return 'bad-id';
    if (!(await dcConnect(String(appId)))) return DC.sock ? 'refused' : 'no-discord';
    try { DC.sock.write(dcFrame(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: activity || null }, nonce: String(Date.now()) })); }
    catch { dcClose(); return 'no-discord'; }
    return 'ok';
  });

  // ---------------------------------------------------------------- Last.fm
  // Scrobbling: the songs you play (any service) are added to your Last.fm profile. Last.fm's
  // desktop sign-in: a token, which you allow on last.fm in your browser, becomes a session key
  // (kept by the page with the API key). Every call is signed with the API secret (md5 of the
  // sorted parameters, as Last.fm asks). Only song, artist, album, length and time are sent.
  const LFM_API = 'https://ws.audioscrobbler.com/2.0/';
  ipcMain.handle('lastfm', async (_e, fn, a = {}) => {
    const key = String(a.key || '').trim(), secret = String(a.secret || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(key) || !/^[0-9a-f]{32}$/i.test(secret)) return { error: 'bad-key' };
    const call = async (method, params, post) => {
      const p = { ...params, method, api_key: key };
      for (const k of Object.keys(p)) if (p[k] === undefined || p[k] === null || p[k] === '') delete p[k]; else p[k] = String(p[k]);
      p.api_sig = require('crypto').createHash('md5').update(Object.keys(p).sort().map(k => k + p[k]).join('') + secret, 'utf8').digest('hex');
      p.format = 'json';   // (not part of the signature)
      const body = new URLSearchParams(p);
      const r = await fetch(post ? LFM_API : LFM_API + '?' + body, post
        ? { method: 'POST', body, headers: { 'User-Agent': 'Soranix/' + app.getVersion() } }
        : { headers: { 'User-Agent': 'Soranix/' + app.getVersion() } });
      const j = await r.json().catch(() => null);
      if (!j) return { error: 'net', message: 'HTTP ' + r.status };
      return j.error ? { error: j.error, message: j.message || '' } : j;
    };
    try {
      if (fn === 'start') {
        const j = await call('auth.getToken', {}, false);
        if (j.error) return j;
        openLink(`https://www.last.fm/api/auth/?api_key=${key}&token=${encodeURIComponent(j.token)}`);
        return { token: j.token };
      }
      if (fn === 'finish') {
        const j = await call('auth.getSession', { token: a.token }, false);
        return j.error ? j : { sk: j.session?.key, user: j.session?.name };
      }
      const sk = String(a.sk || '');
      if (fn === 'nowplaying') {
        const s = a.song || {};
        return await call('track.updateNowPlaying', { sk, artist: s.artist, track: s.track, album: s.album, duration: s.dur ? Math.round(s.dur / 1000) : '' }, true);
      }
      if (fn === 'scrobble') {
        const p = { sk };
        (a.items || []).slice(0, 50).forEach((s, i) => Object.assign(p, {
          [`artist[${i}]`]: s.artist, [`track[${i}]`]: s.track, [`album[${i}]`]: s.album,
          [`timestamp[${i}]`]: s.timestamp, [`duration[${i}]`]: s.dur ? Math.round(s.dur / 1000) : '' }));
        return await call('track.scrobble', p, true);
      }
      return { error: 'unknown' };
    } catch (e) { return { error: 'net', message: e.message }; }
  });

  // ---------------------------------------------------------------- playlists made by others
  // Spotify's Web API lists the songs only of playlists you made or collaborate on. Playlists made
  // by someone else (or by Spotify) are read from Spotify's public embed player page instead (the
  // widget websites show), which lists up to 100 songs. No Web API request, no login sent.
  ipcMain.handle('spotify-embed', async (_e, id) => {
    if (!/^[A-Za-z0-9]{22}$/.test(String(id))) return { error: 'bad-id' };
    try {
      const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
      const r = await fetch('https://open.spotify.com/embed/playlist/' + id, { headers: { 'User-Agent': ua, 'Accept-Language': 'en' } });
      if (!r.ok) return { error: 'HTTP ' + r.status };
      const m = /<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/s.exec(await r.text());
      const e = m && JSON.parse(m[1]).props?.pageProps?.state?.data?.entity;
      if (!Array.isArray(e?.trackList)) return { error: 'none' };
      return {
        name: e.name || '', owner: e.subtitle || '', img: e.coverArt?.sources?.[0]?.url || '',
        tracks: e.trackList.filter(t => t && t.entityType === 'track' && /^spotify:track:[A-Za-z0-9]{22}$/.test(t.uri))
          .map(t => ({ uri: t.uri, name: String(t.title || ''), artist: String(t.subtitle || ''), dur: +t.duration || 0, playable: t.isPlayable !== false })),
      };
    } catch (err) { return { error: err.message }; }
  });

  // ---------------------------------------------------------------- updates
  // Twice a day Soranix asks GitHub whether a newer release exists. If so, the page asks you
  // first; only when you press Install is the new MSI downloaded, checked against the SHA-256
  // fingerprint published with the release, and installed (Soranix closes, updates, restarts).
  const UPD = { latest: null, busy: false };
  const say = m => { if (win && !win.isDestroyed()) win.webContents.send('update', m); };
  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.on('update-check', () => checkForUpdate(true));
  ipcMain.on('update-install', () => installUpdate());
  // a restarted player page (a switch to YouTube Music / SoundCloud) asks how far the download is
  ipcMain.handle('update-progress', () => UPD.dl || null);
  async function checkForUpdate(manual = false, launch = false) {
    if (UPD.busy) return;
    try {
      const rel = await ghJson(`https://api.github.com/repos/${REPO}/releases/latest`);
      const version = String(rel.tag_name || '').replace(/^v/, '');
      // Windows: the MSI and its .sha256 file; Mac and Linux: this system's package and the SHA-256 GitHub keeps of it
      const msi = PORTED ? PORTED.pickAsset(rel.assets) : (rel.assets || []).find(a => /\.msi$/i.test(a.name));
      const sum = PORTED ? msi : (rel.assets || []).find(a => /\.msi\.sha256$/i.test(a.name));
      if (!isNewer(version, app.getVersion()) || !msi || !sum || !fromRepo(msi.browser_download_url) || !fromRepo(sum.browser_download_url)) {
        if (manual) say({ state: 'none', version: app.getVersion() });
        return;
      }
      UPD.latest = { version, name: msi.name, size: msi.size, msiUrl: msi.browser_download_url, sumUrl: sum.browser_download_url, sha: PORTED ? msi.digest.slice(7) : '' };
      say({ state: 'available', manual, launch, version, current: app.getVersion(), sizeMB: Math.round(msi.size / 1048576), notes: String(rel.body || '') });
    } catch (e) {
      console.log('[update] check failed:', e.message);
      if (manual) say({ state: 'error', message: e.message });
    }
  }
  async function installUpdate() {
    const u = UPD.latest; if (!u || UPD.busy) return;
    UPD.busy = true;
    try {
      const dir = path.join(app.getPath(PORTED ? 'userData' : 'temp'), 'Soranix-update');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, u.name.replace(/[^\w.-]/g, '_'));
      // the fingerprint published next to the MSI
      const expect = (u.sha || await ghText(u.sumUrl)).trim().split(/\s+/)[0].toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expect)) throw new Error('the release has no valid fingerprint');
      // download, hashing as it arrives
      const r = await fetch(u.msiUrl, { headers: { 'User-Agent': 'Soranix-Updater' } });
      if (!r.ok || !r.body) throw new Error('download failed (' + r.status + ')');
      const hash = require('crypto').createHash('sha256'), out = fs.createWriteStream(file);
      const total = +r.headers.get('content-length') || u.size || 0;
      let got = 0, lastPct = -1;
      for await (const chunk of r.body) {
        hash.update(chunk); got += chunk.length;
        if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
        const pct = total ? Math.floor(got * 100 / total) : 0;
        if (pct !== lastPct) { lastPct = pct; UPD.dl = { version: u.version, pct }; say({ state: 'downloading', pct, version: u.version }); }
      }
      await new Promise((res, rej) => out.end(err => (err ? rej(err) : res())));
      if (hash.digest('hex') !== expect) { fs.rmSync(file, { force: true }); throw new Error('the download did not match its fingerprint, so it was not installed'); }
      UPD.dl = null;
      say({ state: 'installing', version: u.version });
      if (PORTED) {
        await PORTED.install(file);
        app.relaunch({ execPath: APP_EXE, args: process.argv.slice(1).filter(a => a !== '--gpu-checked') });
        return quitApp();
      }
      // after Soranix has closed: install quietly (progress bar only), then start the new version
      const exe = installedExe();
      const cmd = `ping -n 4 127.0.0.1 >nul & msiexec /i "${file}" /passive /norestart /l*v "${path.join(dir, 'install.log')}" & start "" "${exe}"`;
      spawn('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
      setTimeout(() => app.quit(), 800);
    } catch (e) {
      UPD.busy = false; UPD.dl = null;
      console.log('[update] install failed:', e.message);
      say({ state: 'error', message: e.message });
    }
  }
  if (app.isPackaged) {
    // 8 s after Soranix starts: asked every launch (even after "Later"), once the page is there
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(() => checkForUpdate(false, true), 1500));
      else checkForUpdate(false, true);
    }, 8000);
    setInterval(() => checkForUpdate(false), 12 * 3600000);
  }

  // The page reports where the player is (main + EQ + playlist). Keep the main window under
  // it and refresh the picture Alt-Tab shows. While a window is being dragged the picture is
  // cleared, so no ghost of the old position shows through.
  let player = null, dragging = false, shotTimer = 0, lastShot = '';
  // while dragging: make the picture window fully see-through, so it never shows a stale or
  // empty picture behind the moving player (it comes back with a fresh picture afterwards)
  const blank = () => { try { host.setOpacity(0); } catch {} host.webContents.executeJavaScript("document.getElementById('i').classList.remove('on')").catch(() => {}); };
  let snapping = false;
  const snap = async () => {
    if (snapping || !player || dragging || visualizerFullscreen || !layerVisible()) return;
    snapping = true;
    try {
      const img = await win.webContents.capturePage({ x: Math.round(player.x), y: Math.round(player.y), width: Math.round(player.w), height: Math.round(player.h) });
      if (img.isEmpty()) return;
      const url = img.toDataURL();
      if (url === lastShot) return;
      lastShot = url;
      await host.webContents.executeJavaScript(`document.getElementById('i').src=${JSON.stringify(url)}`);
      try { host.setOpacity(1); } catch {}
    } catch {} finally { snapping = false; }
  };
  ipcMain.on('player-rect', (_e, r) => {
    if (!r || !host || host.isDestroyed()) return;
    player = r;
    const ob = win.getBounds();
    const b = { x: Math.round(ob.x + r.x), y: Math.round(ob.y + r.y), width: Math.max(1, Math.round(r.w)), height: Math.max(1, Math.round(r.h)) };
    if (!host.isMinimized()) host.setBounds(b);
    if (r.dragging && !dragging) { lastShot = ''; blank(); }
    dragging = !!r.dragging;
    clearTimeout(shotTimer);
    if (!dragging) shotTimer = setTimeout(snap, 250);
  });
  setInterval(snap, 8000); // keeps the picture fresh without costly constant captures
  setInterval(() => { if (Date.now() < PREVIEW.until) snap(); }, 66); // live while a preview can show

  const fit = () => {
    if (!win || win.isDestroyed()) return;
    const sp = span();
    win.setBounds(sp.bounds);
    if (shapeKey) setShape(shapeRects, true);
    win.webContents.send('displays', sp.displays);
  };
  let fitTimer = 0;
  const fitSoon = () => {
    clearTimeout(fitTimer);
    if (visualizerFullscreen) fit();
    else fitTimer = setTimeout(fit, 300);
  };
  screen.on('display-metrics-changed', fitSoon);
  screen.on('display-added', fitSoon);
  screen.on('display-removed', fitSoon);
  ipcMain.handle('get-displays', () => span().displays);
  win.webContents.on('did-finish-load', fit);

  // sound (Chromium's audio service) and Spotify's decryption (the Widevine CDM) get an
  // above-normal priority, so the music keeps flowing smoothly while other apps work hard
  const os = require('os');
  const boosted = new Set();
  const boost = () => {
    for (const m of app.getAppMetrics()) {
      const name = String(m.serviceName || m.name || '');
      if (boosted.has(m.pid) || !(m.type === 'Utility' && /audio|cdm|media/i.test(name))) continue;
      try { os.setPriority(m.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); boosted.add(m.pid); } catch {}
    }
  };
  setInterval(boost, 5000);

  win.loadURL(ORIGIN + '/');
});
