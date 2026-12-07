/* Download songs (right-click a song > Download, My lists > Download, Import playlist > Download):
   songs are saved as audio files (M4A or MP3) with their title, artist, album, track number and
   cover written in, and a .m3u8 playlist next to them if you like.

   Two free programs do the work, run from here (never from the page):
   - yt-dlp (Unlicense) gets a song's audio from YouTube Music,
   - ffmpeg (GPL) writes the tags and the cover, and makes MP3s.
   Neither comes with Soranix: the first Download fetches them once from their official GitHub
   releases (yt-dlp/yt-dlp and yt-dlp/FFmpeg-Builds), checks each against the SHA-256 published in
   the same release, and keeps them in Soranix's own folder (tools). An ffmpeg already installed on
   the computer is used instead when there is one. yt-dlp can be updated from the Download window
   (it needs updating whenever YouTube changes something).

   SoundCloud songs are downloaded from SoundCloud itself (their soundcloud.com page), everything
   else from YouTube Music.

   Navidrome songs are your own files: they're copied from your server as they are (FLAC stays
   FLAC, with the tags and cover already in it); yt-dlp and ffmpeg aren't needed for them.

   Only YouTube video ids (11 letters, digits, - and _) and soundcloud.com song pages reach yt-dlp,
   and every program gets its arguments as a list (no shell), so nothing in a song's name can run
   as a command. */
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');

module.exports = function setupDownloads({ ipcMain, app, shell, getWin }) {
  const IS_WIN = process.platform === 'win32', IS_MAC = process.platform === 'darwin';
  const TOOLS = path.join(app.getPath('userData'), 'tools');
  const SET_FILE = path.join(app.getPath('userData'), 'downloads.json');
  const bin = n => path.join(TOOLS, n + (IS_WIN ? '.exe' : ''));
  const UA = { 'User-Agent': 'Soranix-Downloads' };
  const YT_REL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
  const YT_ASSET = IS_WIN ? 'yt-dlp.exe' : IS_MAC ? 'yt-dlp_macos' : 'yt-dlp_linux';
  const FF_REL = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/';
  // (there's no official macOS build there: on a Mac, ffmpeg from Homebrew is used)
  const FF_ASSET = IS_WIN ? 'ffmpeg-master-latest-win64-gpl.zip' : IS_MAC ? null : 'ffmpeg-master-latest-linux64-gpl.tar.xz';
  const send = m => { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send('dl-event', m); };

  // ---------------------------------------------------------------- settings
  const DEF = { folder: path.join(app.getPath('music'), 'Soranix'), format: 'm4a', m3u: true };
  let SET = { ...DEF };
  try { Object.assign(SET, JSON.parse(fs.readFileSync(SET_FILE, 'utf8'))); } catch {}
  const saveSet = () => { try { fs.writeFileSync(SET_FILE, JSON.stringify(SET)); } catch {} };

  // ---------------------------------------------------------------- running a program
  // run(file, args, onLine): resolves { code, out, err }; each stdout / stderr line goes to onLine
  const kids = new Set();
  function run(file, args, onLine, owner) {
    return new Promise((resolve, reject) => {
      let p;
      try { p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
      kids.add(p); owner?.kids.add(p);
      let out = '', err = '', bufO = '', bufE = '';
      const lines = (buf, chunk, keep) => {
        buf += chunk; const parts = buf.split(/\r?\n|\r/); const rest = parts.pop();
        for (const l of parts) { keep(l); if (onLine) try { onLine(l); } catch {} }
        return rest;
      };
      p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
      p.stdout.on('data', c => { bufO = lines(bufO, c, l => { out += l + '\n'; }); });
      p.stderr.on('data', c => { bufE = lines(bufE, c, l => { if (err.length < 20000) err += l + '\n'; }); });
      p.on('error', e => { kids.delete(p); owner?.kids.delete(p); reject(e); });
      p.on('close', code => { kids.delete(p); owner?.kids.delete(p); out += bufO; err += bufE; resolve({ code, out, err, killed: p.killed }); });
    });
  }

  // ---------------------------------------------------------------- the tools
  let ffPath = null;
  async function findFfmpeg() {
    if (ffPath && fs.existsSync(ffPath)) return ffPath;
    ffPath = null;
    if (fs.existsSync(bin('ffmpeg'))) return (ffPath = bin('ffmpeg'));
    // one already on the computer (PATH, or Homebrew's folders on a Mac)
    for (const c of ['ffmpeg', ...(IS_MAC ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'] : [])]) {
      try { const r = await run(c, ['-hide_banner', '-version']); if (r.code === 0 && /ffmpeg version/i.test(r.out)) return (ffPath = c); } catch {}
    }
    return null;
  }
  async function ytdlpVersion() {
    if (!fs.existsSync(bin('yt-dlp'))) return '';
    try { const r = await run(bin('yt-dlp'), ['--version']); return r.code === 0 ? r.out.trim().split('\n')[0] : ''; } catch { return ''; }
  }
  async function status() {
    const ff = await findFfmpeg();
    return {
      settings: { ...SET }, ytdlp: await ytdlpVersion(), ffmpeg: !!ff, ffmpegOwn: ff === bin('ffmpeg'),
      // what the first Download fetches (MB, roughly)
      need: { ytdlp: fs.existsSync(bin('yt-dlp')) ? 0 : (IS_WIN ? 23 : 40), ffmpeg: ff ? 0 : FF_ASSET ? (IS_WIN ? 200 : 65) : -1 },
    };
  }
  // a release file, checked against the SHA-256 listed in the release's own checksum file
  async function fetchChecked(base, asset, sumsName, dest, label) {
    const sums = await fetch(base + sumsName, { headers: UA });
    if (!sums.ok) throw new Error(`could not read ${label}'s fingerprints (${sums.status})`);
    const line = (await sums.text()).split('\n').find(l => l.trim().split(/\s+/).pop()?.replace(/^\*/, '') === asset);
    const expect = (line || '').trim().split(/\s+/)[0].toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expect)) throw new Error(`${label}'s release lists no fingerprint for ${asset}`);
    const r = await fetch(base + asset, { headers: UA });
    if (!r.ok || !r.body) throw new Error(`could not download ${label} (${r.status})`);
    const hash = crypto.createHash('sha256'), out = fs.createWriteStream(dest);
    const total = +r.headers.get('content-length') || 0;
    let got = 0, last = -1;
    for await (const chunk of r.body) {
      hash.update(chunk); got += chunk.length;
      if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
      const pct = total ? Math.floor(got * 100 / total) : 0;
      if (pct !== last) { last = pct; send({ type: 'tool', name: label, pct, mb: Math.round(got / 1048576) }); }
    }
    await new Promise((res, rej) => out.end(e => (e ? rej(e) : res())));
    if (hash.digest('hex') !== expect) { fs.rmSync(dest, { force: true }); throw new Error(`${label} didn't match its published fingerprint, so it wasn't kept`); }
  }
  let installing = null;
  function install(force) {
    if (!installing) installing = (async () => {
      fs.mkdirSync(TOOLS, { recursive: true });
      if (force === 'ytdlp' || !fs.existsSync(bin('yt-dlp'))) {
        const tmp = bin('yt-dlp') + '.new';
        await fetchChecked(YT_REL, YT_ASSET, 'SHA2-256SUMS', tmp, 'yt-dlp');
        if (!IS_WIN) fs.chmodSync(tmp, 0o755);
        fs.renameSync(tmp, bin('yt-dlp'));
      }
      if (!await findFfmpeg()) {
        if (!FF_ASSET) throw new Error('ffmpeg is needed: install it with Homebrew (brew install ffmpeg), then try again');
        const work = fs.mkdtempSync(path.join(TOOLS, 'ff-'));
        try {
          const arc = path.join(work, FF_ASSET);
          await fetchChecked(FF_REL, FF_ASSET, 'checksums.sha256', arc, 'ffmpeg');
          send({ type: 'tool', name: 'ffmpeg', pct: 100, unpack: true });
          // Windows 10 and 11 come with tar, which also opens .zip files
          const tar = IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
          const r = await run(tar, IS_WIN ? ['-xf', arc, '-C', work] : ['-xJf', arc, '-C', work]);
          if (r.code !== 0) throw new Error('could not unpack ffmpeg: ' + r.err.trim().split('\n').pop());
          const inner = path.join(work, FF_ASSET.replace(/\.(zip|tar\.xz)$/, ''), 'bin', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg');
          if (!fs.existsSync(inner)) throw new Error('the ffmpeg download had no ffmpeg in it');
          fs.copyFileSync(inner, bin('ffmpeg'));
          if (!IS_WIN) fs.chmodSync(bin('ffmpeg'), 0o755);
          ffPath = null;
        } finally { fs.rmSync(work, { recursive: true, force: true }); }
      }
      return status();
    })().finally(() => { installing = null; });
    return installing;
  }

  // ---------------------------------------------------------------- file names
  const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
  const safeName = s => {
    let n = String(s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
    if (n.length > 150) n = n.slice(0, 150).trim();
    return !n ? 'Untitled' : RESERVED.test(n) ? '_' + n : n;
  };
  const isUnder = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

  // ---------------------------------------------------------------- one song
  const lastError = text => {
    const l = String(text).split('\n').map(x => x.trim()).filter(Boolean);
    return (l.filter(x => /^ERROR:/.test(x)).pop() || l.pop() || 'it failed').replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]{11}:\s*)?/, '').slice(0, 300);
  };
  async function getCover(url, dest) {
    if (!/^https:\/\//i.test(String(url || ''))) return false;
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) return false;
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length < 500 || b.length > 15 * 1048576) return false;
      fs.writeFileSync(dest, b); return true;
    } catch { return false; }
  }
  // a Navidrome song: the original file, straight from your server
  async function ndSong(job, it, i, say) {
    const f = await require('./navidrome-main.js').fileFor(it.nd);
    const ext = /^[a-z0-9]{2,5}$/.test(f.suffix) ? f.suffix : 'audio';
    const file = safeName(`${it.artist || 'Unknown artist'} - ${it.title || 'Untitled'}`) + '.' + ext;
    const final = path.join(job.dir, file);
    if (fs.existsSync(final)) { job.files[i] = { file, it }; return say({ state: 'exists' }); }
    say({ state: 'downloading', pct: 0 });
    const r = await fetch(f.url, { signal: AbortSignal.timeout(30 * 60000) }).catch(() => { throw new Error('could not reach your server'); });
    if (!r.ok || !r.body) throw new Error(`your server answered ${r.status}`);
    const total = Number(r.headers.get('content-length')) || f.size || 0;
    fs.mkdirSync(job.dir, { recursive: true });
    const part = final + '.part', out = fs.createWriteStream(part);
    let got = 0, lastPct = -1;
    try {
      for await (const chunk of r.body) {
        if (job.cancelled) throw new Error('cancelled');
        if (!out.write(chunk)) await new Promise(ok => out.once('drain', ok));
        got += chunk.length;
        const pct = total ? Math.min(99, Math.floor(got * 100 / total)) : 0;
        if (pct !== lastPct) { lastPct = pct; say({ state: 'downloading', pct }); }
      }
      await new Promise((ok, no) => out.end(e => (e ? no(e) : ok())));
      fs.renameSync(part, final);
    } catch (e) { out.destroy(); fs.rmSync(part, { force: true }); throw e; }
    job.files[i] = { file, it };
    say({ state: 'done', file });
  }
  async function oneSong(job, it, i) {
    const say = m => send({ type: 'song', job: job.id, i, ...m });
    if (it.nd) {
      try { return await ndSong(job, it, i, say); }
      catch (e) { return say({ state: job.cancelled ? 'cancelled' : 'error', error: String(e?.message || e) }); }
    }
    const ext = job.format === 'mp3' ? 'mp3' : 'm4a';
    const base = safeName(`${it.artist || 'Unknown artist'} - ${it.title || it.id || 'Untitled'}`);
    const page = it.sc || 'https://www.youtube.com/watch?v=' + it.id;
    const final = path.join(job.dir, base + '.' + ext);
    if (fs.existsSync(final)) { job.files[i] = { file: base + '.' + ext, it }; return say({ state: 'exists' }); }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'soranix-dl-'));
    try {
      say({ state: 'downloading', pct: 0 });
      const args = ['--ignore-config', '--no-playlist', '--no-warnings', '--no-mtime', '--no-part',
        '-f', ext === 'm4a' ? 'bestaudio[ext=m4a]/bestaudio' : 'bestaudio',
        '-o', path.join(work, 'a.%(ext)s'), '--no-simulate', '--print', 'after_move:filepath',
        '--progress', '--newline', '--progress-template', 'download:SXP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s',
        ...(job.ff && job.ff !== 'ffmpeg' ? ['--ffmpeg-location', job.ff] : []),
        page];
      let lastPct = -1;
      const r = await run(bin('yt-dlp'), args, l => {
        const m = l.match(/^SXP (\d+) (\S+) (\S+)/); if (!m) return;
        const total = +m[2] || +m[3] || 0, pct = total ? Math.min(99, Math.floor(+m[1] * 100 / total)) : 0;
        if (pct !== lastPct) { lastPct = pct; say({ state: 'downloading', pct }); }
      }, job);
      if (job.cancelled) throw new Error('cancelled');
      const src = r.out.split('\n').map(s => s.trim()).filter(s => s && fs.existsSync(s)).pop();
      if (r.code !== 0 || !src) throw new Error(lastError(r.err || r.out));
      say({ state: 'tagging' });
      const cover = path.join(work, 'cover.img');
      const hasCover = await getCover(it.cover, cover) || (!it.sc && (await getCover(`https://i.ytimg.com/vi/${it.id}/maxresdefault.jpg`, cover)
        || await getCover(`https://i.ytimg.com/vi/${it.id}/hqdefault.jpg`, cover)));
      const meta = [['title', it.title], ['artist', it.artist], ['album_artist', it.albumArtist || it.artist], ['album', it.album || job.name || ''],
        ['track', it.n ? String(it.n) : ''], ['comment', it.sc || 'https://music.youtube.com/watch?v=' + it.id]]
        .filter(([, v]) => v).flatMap(([k, v]) => ['-metadata', `${k}=${String(v).slice(0, 500)}`]);
      const srcIsM4a = /\.(m4a|mp4)$/i.test(src);
      const out = path.join(work, 'out.' + ext);
      const fa = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, ...(hasCover ? ['-i', cover] : []), '-map', '0:a:0',
        ...(hasCover ? ['-map', '1:v:0', '-c:v', 'mjpeg', '-q:v', '3', '-filter:v', "crop='min(iw,ih)':'min(iw,ih)',scale=600:600", '-disposition:v:0', 'attached_pic'] : []),
        ...(ext === 'mp3' ? ['-c:a', 'libmp3lame', '-q:a', '0', '-id3v2_version', '3'] : srcIsM4a ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '256k']),
        ...(ext === 'm4a' ? ['-movflags', '+faststart'] : []), ...meta, out];
      const f = await run(job.ff, fa, null, job);
      if (job.cancelled) throw new Error('cancelled');
      if (f.code !== 0 || !fs.existsSync(out)) throw new Error('ffmpeg: ' + lastError(f.err));
      fs.mkdirSync(job.dir, { recursive: true });
      fs.copyFileSync(out, final);
      job.files[i] = { file: base + '.' + ext, it };
      say({ state: 'done', file: base + '.' + ext });
    } catch (e) {
      say({ state: job.cancelled ? 'cancelled' : 'error', error: String(e?.message || e) });
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }

  // ---------------------------------------------------------------- a download (a list of songs)
  const jobs = new Map();
  async function runJob(job) {
    let next = 0;
    const worker = async () => {
      while (!job.cancelled && next < job.items.length) { const i = next++; await oneSong(job, job.items[i], i); }
    };
    await Promise.all([worker(), worker()]);   // two songs at a time
    for (let i = next; i < job.items.length; i++) send({ type: 'song', job: job.id, i, state: 'cancelled' });
    // the .m3u8 playlist: every song of the list that's in the folder, in the list's order
    let m3u = '';
    if (job.m3u && job.name && !job.cancelled) {
      const done = job.files.filter(Boolean);
      if (done.length) {
        m3u = safeName(job.name) + '.m3u8';
        const body = '#EXTM3U\n' + done.map(({ file, it }) => `#EXTINF:${Math.round((it.dur || 0) / 1000) || -1},${it.artist} - ${it.title}\n${file}`).join('\n') + '\n';
        try { fs.writeFileSync(path.join(job.dir, m3u), body, 'utf8'); } catch { m3u = ''; }
      }
    }
    jobs.delete(job.id);
    send({ type: 'end', job: job.id, cancelled: !!job.cancelled, dir: job.dir, m3u });
  }
  let jobN = 0;
  async function start(d) {
    const s = v => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300);
    const ND_ID = /^[\w-]{1,64}$/;
    // (only Navidrome songs: no yt-dlp or ffmpeg needed)
    const onlyNd = (Array.isArray(d?.items) ? d.items : []).every(x => ND_ID.test(String(x?.nd || '')));
    const ff = onlyNd ? null : await findFfmpeg();
    if (!onlyNd && (!fs.existsSync(bin('yt-dlp')) || !ff)) throw new Error('yt-dlp and ffmpeg are not ready yet');
    // a YouTube video id, or a SoundCloud song's page
    const SC_PAGE = /^https:\/\/soundcloud\.com\/[\w%.~-]+\/[\w%.~-]+(\/s-[\w-]+)?$/;
    const items = (Array.isArray(d?.items) ? d.items : []).filter(x => /^[\w-]{11}$/.test(String(x?.id || '')) || SC_PAGE.test(String(x?.sc || '')) || ND_ID.test(String(x?.nd || ''))).slice(0, 5000).map(x => ({
      id: /^[\w-]{11}$/.test(String(x.id || '')) ? String(x.id) : '', sc: SC_PAGE.test(String(x.sc || '')) ? String(x.sc) : '', nd: ND_ID.test(String(x.nd || '')) ? String(x.nd) : '', title: s(x.title), artist: s(x.artist), albumArtist: s(x.albumArtist), album: s(x.album), n: Math.max(0, Math.floor(+x.n || 0)),
      dur: Math.max(0, +x.dur || 0), cover: /^https:\/\//i.test(String(x.cover || '')) ? String(x.cover).slice(0, 2000) : '',
    }));
    if (!items.length) throw new Error('no songs to download');
    const name = s(d?.name);
    const root = SET.folder;
    const dir = name ? path.join(root, safeName(name)) : root;
    fs.mkdirSync(dir, { recursive: true });
    const job = { id: ++jobN, items, name, dir, ff, format: SET.format, m3u: !!SET.m3u, files: [], cancelled: false, kids: new Set() };
    jobs.set(job.id, job);
    setImmediate(() => runJob(job));
    return { job: job.id, dir };
  }

  ipcMain.handle('dl', async (_e, fn, arg) => {
    if (fn === 'status') return status();
    if (fn === 'install') return install(arg === 'ytdlp' ? 'ytdlp' : '');
    if (fn === 'set') {
      if (arg && (arg.format === 'm4a' || arg.format === 'mp3')) SET.format = arg.format;
      if (arg && typeof arg.m3u === 'boolean') SET.m3u = arg.m3u;
      saveSet(); return { ...SET };
    }
    if (fn === 'pick-folder') {
      const { dialog } = require('electron');
      const w = getWin();
      const r = await dialog.showOpenDialog(w && !w.isDestroyed() ? w : undefined, { title: 'Download songs to', defaultPath: SET.folder, properties: ['openDirectory', 'createDirectory'] });
      if (!r.canceled && r.filePaths[0]) { SET.folder = r.filePaths[0]; saveSet(); }
      return { ...SET };
    }
    // opens the download folder, or a folder inside it (a playlist's)
    if (fn === 'open') {
      const p = path.resolve(String(arg || SET.folder));
      if (p !== path.resolve(SET.folder) && !isUnder(p, path.resolve(SET.folder))) throw new Error('not a download folder');
      fs.mkdirSync(p, { recursive: true });
      return shell.openPath(p);
    }
    if (fn === 'start') return start(arg);
    if (fn === 'cancel') {
      const job = jobs.get(+arg); if (!job) return false;
      job.cancelled = true;
      for (const k of job.kids) { try { k.kill(); } catch {} }
      return true;
    }
    throw new Error('unknown download call');
  });
  app.on('before-quit', () => { for (const k of kids) { try { k.kill(); } catch {} } });
};
