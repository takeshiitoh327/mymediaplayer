'use strict';

/* ======================================================================
 * MyTube — a small YouTube-like player with timers on the watch page.
 * Pure front-end; data lives in this browser's localStorage.
 * ==================================================================== */

// Bump together with VERSION in sw.js on every change: v0.01, v0.02, …
const APP_VERSION = 'v0.01';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------------------- storage ---------------------------- */

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('mytube.' + key);
      return v == null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('mytube.' + key, JSON.stringify(value)); } catch { /* ignore */ }
  },
};

let videos = store.get('videos', []);          // persisted YouTube entries
const localVideos = [];                         // this session's local files
const progress = store.get('progress', {});     // id -> { t, d }
const prefs = Object.assign({ autoNext: true, loopOne: false, fadeOut: true }, store.get('prefs', {}));

const saveVideos = () => store.set('videos', videos);
const saveProgress = () => store.set('progress', progress);
const savePrefs = () => store.set('prefs', prefs);
const allVideos = () => [...localVideos, ...videos];
const findVideo = (id) => allVideos().find((v) => v.id === id);

/* ---------------------------- helpers ---------------------------- */

function parseYouTubeId(input) {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  let url;
  try { url = new URL(s.includes('://') ? s : 'https://' + s); } catch { return null; }
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') return url.pathname.slice(1, 12) || null;
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.searchParams.get('v')) return url.searchParams.get('v').slice(0, 11);
    const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
    if (m) return m[1];
  }
  return null;
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function parseTimecode(s) {
  if (!s || !s.trim()) return 0;
  const parts = s.trim().split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** "HH:MM" -> next timestamp (today, or tomorrow if already past). */
function nextClockTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

const fmtClock = (ms) => new Date(ms).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });

function thumbStyle(v) {
  return v.kind === 'youtube' ? `background-image:url('https://i.ytimg.com/vi/${v.ytId}/mqdefault.jpg')` : '';
}

async function fetchYouTubeMeta(ytId) {
  try {
    const u = 'https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + ytId);
    const r = await fetch(u);
    if (!r.ok) return null;
    const j = await r.json();
    return { title: j.title, author: j.author_name };
  } catch { return null; }
}

/** Adds a YouTube video to the list (or returns the existing entry). */
function addYouTube(ytId) {
  const id = 'yt:' + ytId;
  let v = videos.find((x) => x.id === id);
  if (!v) {
    v = { id, kind: 'youtube', ytId, title: 'YouTube 影片 ' + ytId, author: '', addedAt: Date.now() };
    videos.unshift(v);
    saveVideos();
  }
  return v;
}

function toast(msg) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#333;color:#fff;' +
      'padding:10px 18px;border-radius:8px;z-index:99;box-shadow:0 4px 16px #0008;transition:opacity .3s';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.style.opacity = '0'; }, 3500);
}

/* ---------------------------- players ---------------------------- */

let ytApiPromise = null;
function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (!ytApiPromise) {
    ytApiPromise = new Promise((resolve, reject) => {
      window.onYouTubeIframeAPIReady = resolve;
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { ytApiPromise = null; reject(new Error('無法載入 YouTube 播放器')); };
      document.head.appendChild(s);
    });
  }
  return ytApiPromise;
}

/** Common interface: play, pause, seek, time, duration, volume, setVolume, playing, destroy. */
class YouTubePlayer {
  constructor(el, ytId, { start = 0, autoplay = false, onEnded, onPlay } = {}) {
    this.ready = loadYouTubeApi().then(() => new Promise((resolve) => {
      this.p = new YT.Player(el, {
        videoId: ytId,
        playerVars: { autoplay: autoplay ? 1 : 0, start: Math.floor(start), rel: 0, playsinline: 1 },
        events: {
          onReady: () => resolve(),
          onStateChange: (e) => {
            if (e.data === YT.PlayerState.ENDED) onEnded?.();
            if (e.data === YT.PlayerState.PLAYING) onPlay?.();
          },
        },
      });
    }));
  }
  play() { this.p?.playVideo?.(); }
  pause() { this.p?.pauseVideo?.(); }
  seek(t) { this.p?.seekTo?.(t, true); }
  time() { return this.p?.getCurrentTime?.() || 0; }
  duration() { return this.p?.getDuration?.() || 0; }
  volume() { return this.p?.getVolume?.() ?? 100; }
  setVolume(v) { this.p?.setVolume?.(Math.round(v)); }
  playing() { return this.p?.getPlayerState?.() === 1; }
  destroy() { try { this.p?.destroy?.(); } catch { /* ignore */ } }
}

class FilePlayer {
  constructor(el, src, { start = 0, autoplay = false, onEnded, onPlay } = {}) {
    const v = document.createElement('video');
    v.src = src;
    v.controls = true;
    v.playsInline = true;
    v.addEventListener('ended', () => onEnded?.());
    v.addEventListener('play', () => onPlay?.());
    el.replaceWith(v);
    this.v = v;
    this.ready = new Promise((resolve) => {
      v.addEventListener('loadedmetadata', () => {
        if (start) v.currentTime = start;
        if (autoplay) v.play().catch(() => {});
        resolve();
      }, { once: true });
      v.addEventListener('error', () => resolve(), { once: true });
    });
  }
  play() { this.v.play().catch(() => {}); }
  pause() { this.v.pause(); }
  seek(t) { this.v.currentTime = t; }
  time() { return this.v.currentTime || 0; }
  duration() { return this.v.duration || 0; }
  volume() { return this.v.volume * 100; }
  setVolume(x) { this.v.volume = Math.min(1, Math.max(0, x / 100)); }
  playing() { return !this.v.paused && !this.v.ended; }
  destroy() { this.v.pause(); this.v.removeAttribute('src'); this.v.load(); }
}

/* ---------------------------- timers ---------------------------- */
/*
 * stopTimer  : { mode: 'time', endAt, fade, baseVolume? } | { mode: 'end' }
 * startTimer : { at, videoId, pos }
 * Both survive navigation between pages (they are app-level, not page-level).
 */

const FADE_SEC = 30;
const timers = { stop: null, start: null, stopTO: 0, startTO: 0 };
let current = null;          // { video, player }
let pendingAutoplay = null;  // { id, pos } consumed by the next watch page

function setStopTimer(t) {
  clearStopTimer(false);
  timers.stop = t;
  if (t.mode === 'time') {
    timers.stopTO = setTimeout(fireStop, t.endAt - Date.now());
    toast(`將在 ${fmtClock(t.endAt)} 停止播放`);
  } else {
    toast('播完這部影片後停止');
  }
  tick();
}

function clearStopTimer(notify = true) {
  clearTimeout(timers.stopTO);
  const t = timers.stop;
  if (t?.baseVolume != null && current) current.player.setVolume(t.baseVolume);
  timers.stop = null;
  if (notify && t) toast('已取消定時停止');
  tick();
}

function fireStop() {
  const t = timers.stop;
  if (!t) return;
  clearTimeout(timers.stopTO);
  timers.stop = null;
  if (current) {
    current.player.pause();
    if (t.baseVolume != null) setTimeout(() => current?.player.setVolume(t.baseVolume), 300);
  }
  toast('⏰ 定時時間到，已停止播放');
  tick();
}

function setStartTimer(t) {
  clearStartTimer(false);
  timers.start = t;
  timers.startTO = setTimeout(fireStart, t.at - Date.now());
  current?.player.pause();
  toast(`將在 ${fmtClock(t.at)} 開始播放`);
  tick();
}

function clearStartTimer(notify = true) {
  clearTimeout(timers.startTO);
  const had = !!timers.start;
  timers.start = null;
  if (notify && had) toast('已取消定時播放');
  tick();
}

function fireStart() {
  const t = timers.start;
  if (!t) return;
  clearTimeout(timers.startTO);
  timers.start = null;
  if (current && current.video.id === t.videoId) {
    current.player.seek(t.pos);
    current.player.play();
  } else {
    pendingAutoplay = { id: t.videoId, pos: t.pos };
    location.hash = '#/watch/' + encodeURIComponent(t.videoId);
  }
  toast('⏰ 定時播放開始');
  tick();
}

/*
 * Keep the screen on while a timer is set. On phones the page is suspended once
 * the screen turns off, and a suspended page cannot start or stop playback on time.
 */
let wakeLock = null, wakeLockPending = false;
function updateWakeLock() {
  const want = !!(timers.stop || timers.start) && document.visibilityState === 'visible';
  if (want && !wakeLock && !wakeLockPending && 'wakeLock' in navigator) {
    wakeLockPending = true;
    navigator.wakeLock.request('screen')
      .then((l) => { wakeLock = l; l.addEventListener('release', () => { wakeLock = null; }); })
      .catch(() => {})
      .finally(() => { wakeLockPending = false; });
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}
document.addEventListener('visibilitychange', updateWakeLock);

/** Runs ~2x a second: updates countdowns, badge and the volume fade. */
function tick() {
  const now = Date.now();
  const s = timers.stop, st = timers.start;
  if (s?.mode === 'time' && s.endAt <= now) fireStop();
  if (st && st.at <= now) fireStart();

  // volume fade during the last FADE_SEC seconds
  if (timers.stop?.mode === 'time' && timers.stop.fade && current) {
    const left = (timers.stop.endAt - now) / 1000;
    if (left <= FADE_SEC) {
      if (timers.stop.baseVolume == null) timers.stop.baseVolume = current.player.volume();
      current.player.setVolume(timers.stop.baseVolume * Math.max(0, left) / FADE_SEC);
    }
  }

  const stopText = !timers.stop ? '' : timers.stop.mode === 'end'
    ? '播完這部後停止'
    : `${fmtDuration((timers.stop.endAt - now) / 1000)} 後停止（${fmtClock(timers.stop.endAt)}）`;
  const startText = timers.start
    ? `${fmtDuration((timers.start.at - now) / 1000)} 後開始播放（${fmtClock(timers.start.at)}）` : '';

  updateWakeLock();

  const badge = $('#timerBadge');
  const parts = [];
  if (timers.stop) parts.push('⏹ ' + (timers.stop.mode === 'end' ? '播完停止' : fmtDuration((timers.stop.endAt - now) / 1000)));
  if (timers.start) parts.push('▶ ' + fmtDuration((timers.start.at - now) / 1000));
  badge.hidden = !parts.length;
  badge.textContent = parts.join('  ');

  const stopStatus = $('#stopStatus');
  if (stopStatus) {
    stopStatus.innerHTML = stopText ? `${esc(stopText)}<button data-cancel="stop">取消</button>` : '';
  }
  const startStatus = $('#startStatus');
  if (startStatus) {
    startStatus.innerHTML = startText ? `${esc(startText)}<button data-cancel="start">取消</button>` : '';
  }
  const overlay = $('#startOverlay');
  if (overlay) {
    const show = !!(timers.start && current && timers.start.videoId === current.video.id);
    overlay.hidden = !show;
    if (show) $('#startOverlayCount').textContent = fmtDuration((timers.start.at - now) / 1000);
  }
  document.querySelectorAll('#stopPresets button[data-mode="end"]').forEach((b) =>
    b.classList.toggle('active', timers.stop?.mode === 'end'));
}
setInterval(tick, 500);

/* ---------------------------- pages ---------------------------- */

const app = $('#app');
let homeFilter = 'all';

function render() {
  if (current) {
    saveCurrentProgress();
    current.player.destroy();
    current = null;
  }
  const hash = location.hash || '#/';
  const m = hash.match(/^#\/watch\/(.+)$/);
  const f = hash.match(/[?&]filter=(\w+)/);
  if (f) homeFilter = f[1];
  if (m) renderWatch(decodeURIComponent(m[1]));
  else { document.title = 'MyTube'; renderHome(); }
  tick();
  window.scrollTo(0, 0);
}

function cardHtml(v, cls = 'card') {
  const p = progress[v.id];
  const pct = p && p.d ? Math.min(100, (p.t / p.d) * 100) : 0;
  const icon = v.kind === 'local' ? '🎞' : '';
  const sub = v.kind === 'local' ? '本機檔案（本次開啟）' : (v.author || 'YouTube');
  return `<a class="${cls}" href="#/watch/${encodeURIComponent(v.id)}">
      <div class="thumb" style="${thumbStyle(v)}">${icon}${pct ? `<div class="progress" style="width:${pct}%"></div>` : ''}</div>
      <div><h4>${esc(v.title)}</h4><div class="sub">${esc(sub)}</div></div>
    </a>`;
}

function renderHome() {
  app.innerHTML = '';
  app.appendChild($('#homeTpl').content.cloneNode(true));
  const q = $('#searchInput').value.trim().toLowerCase();

  const chips = [['all', '全部'], ['youtube', 'YouTube'], ['local', '本機'], ['continue', '繼續觀看']];
  $('#tagChips').innerHTML = chips.map(([k, label]) =>
    `<button data-filter="${k}" class="${homeFilter === k ? 'active' : ''}">${label}</button>`).join('');
  $('#tagChips').onclick = (e) => {
    const k = e.target.dataset.filter;
    if (k) { homeFilter = k; renderHome(); }
  };

  let list = allVideos();
  if (homeFilter === 'youtube' || homeFilter === 'local') list = list.filter((v) => v.kind === homeFilter);
  if (homeFilter === 'continue') {
    list = list.filter((v) => progress[v.id]?.t > 5)
      .sort((a, b) => (progress[b.id].at || 0) - (progress[a.id].at || 0));
  }
  if (q) list = list.filter((v) => `${v.title} ${v.author || ''}`.toLowerCase().includes(q));

  $('#grid').innerHTML = list.map((v) => cardHtml(v)).join('');
  $('#empty').hidden = list.length > 0;
  if (!list.length && (q || homeFilter !== 'all')) $('#empty').textContent = '沒有符合的影片。';

  $('#addForm').onsubmit = async (e) => {
    e.preventDefault();
    const lines = $('#addInput').value.split(/\s+/).filter(Boolean);
    let added = 0, bad = 0;
    const newOnes = [];
    for (const line of lines) {
      const ytId = parseYouTubeId(line);
      if (!ytId) { bad++; continue; }
      if (videos.some((v) => v.id === 'yt:' + ytId)) continue;
      newOnes.push(addYouTube(ytId));
      added++;
    }
    $('#addInput').value = '';
    $('#addMsg').textContent = `已加入 ${added} 部` + (bad ? `，${bad} 個網址無法辨識` : '');
    renderHomeGridOnly();
    // fill in titles in the background
    await Promise.all(newOnes.map(async (v) => {
      const meta = await fetchYouTubeMeta(v.ytId);
      if (meta) Object.assign(v, meta);
    }));
    saveVideos();
    if (!location.hash.startsWith('#/watch')) renderHomeGridOnly();
  };

  $('#fileInput').onchange = (e) => {
    const files = [...e.target.files];
    files.forEach((f) => {
      localVideos.unshift({
        id: 'local:' + Date.now() + ':' + f.name,
        kind: 'local',
        title: f.name.replace(/\.[^.]+$/, ''),
        url: URL.createObjectURL(f),
      });
    });
    renderHomeGridOnly();
    if (files.length === 1) location.hash = '#/watch/' + encodeURIComponent(localVideos[0].id);
  };
}

function renderHomeGridOnly() {
  if (!location.hash.startsWith('#/watch')) {
    const msg = $('#addMsg')?.textContent;
    renderHome();
    if (msg) $('#addMsg').textContent = msg;
  }
}

function upNextList(video) {
  const list = allVideos();
  const i = list.findIndex((v) => v.id === video.id);
  return i < 0 ? list : [...list.slice(i + 1), ...list.slice(0, i)];
}

function saveCurrentProgress() {
  if (!current) return;
  const t = current.player.time(), d = current.player.duration();
  if (!d) return;
  // near the end counts as finished
  progress[current.video.id] = { t: d - t < 10 ? 0 : t, d, at: Date.now() };
  saveProgress();
}

function renderWatch(id) {
  const video = findVideo(id);
  if (!video) {
    app.innerHTML = '<p class="empty">找不到這部影片（本機檔案在重新整理後需要重新開啟）。<br><a href="#/" style="color:#3ea6ff">回首頁</a></p>';
    return;
  }
  app.innerHTML = '';
  app.appendChild($('#watchTpl').content.cloneNode(true));
  $('#watchTitle').textContent = video.title;
  $('#watchAuthor').textContent = video.kind === 'local' ? '本機檔案' : (video.author || '');
  document.title = video.title + ' - MyTube';

  // starting position & autoplay
  let start = 0, autoplay = false;
  if (pendingAutoplay?.id === id) {
    start = pendingAutoplay.pos || 0;
    autoplay = true;
  } else {
    const p = progress[id];
    if (p && p.t > 5) start = p.t;
  }
  pendingAutoplay = null;
  if (timers.start?.videoId === id) autoplay = false;

  const onEnded = () => {
    if (timers.stop?.mode === 'end') {
      timers.stop = null;
      toast('⏰ 已播完，依定時設定停止');
      tick();
      return;
    }
    if (prefs.loopOne) { current.player.seek(0); current.player.play(); return; }
    if (prefs.autoNext) {
      const next = upNextList(video)[0];
      if (next) {
        pendingAutoplay = { id: next.id, pos: 0 };
        progress[video.id] = { t: 0, d: current.player.duration(), at: Date.now() };
        saveProgress();
        location.hash = '#/watch/' + encodeURIComponent(next.id);
      }
    }
  };
  const onPlay = () => {
    // pressing play manually while waiting for a scheduled start cancels it
    if (timers.start?.videoId === id && timers.start.at - Date.now() > 1000) clearStartTimer();
  };

  const el = $('#player');
  const player = video.kind === 'youtube'
    ? new YouTubePlayer(el, video.ytId, { start, autoplay, onEnded, onPlay })
    : new FilePlayer(el, video.url, { start, autoplay, onEnded, onPlay });
  current = { video, player };
  player.ready.catch((err) => toast(err.message));

  // fetch a missing title
  if (video.kind === 'youtube' && !video.author) {
    fetchYouTubeMeta(video.ytId).then((meta) => {
      if (!meta) return;
      Object.assign(video, meta);
      saveVideos();
      if (current?.video === video) {
        $('#watchTitle').textContent = video.title;
        $('#watchAuthor').textContent = video.author;
        document.title = video.title + ' - MyTube';
      }
    });
  }

  // toggles
  $('#autoNext').checked = prefs.autoNext;
  $('#loopOne').checked = prefs.loopOne;
  $('#fadeOut').checked = prefs.fadeOut;
  $('#autoNext').onchange = (e) => { prefs.autoNext = e.target.checked; savePrefs(); };
  $('#loopOne').onchange = (e) => { prefs.loopOne = e.target.checked; savePrefs(); };
  $('#fadeOut').onchange = (e) => {
    prefs.fadeOut = e.target.checked; savePrefs();
    if (timers.stop?.mode === 'time') timers.stop.fade = prefs.fadeOut;
  };
  $('#removeBtn').onclick = () => {
    if (!confirm('要從清單移除這部影片嗎？')) return;
    videos = videos.filter((v) => v.id !== id);
    const li = localVideos.findIndex((v) => v.id === id);
    if (li >= 0) localVideos.splice(li, 1);
    delete progress[id];
    saveVideos(); saveProgress();
    location.hash = '#/';
  };

  // stop timer
  $('#stopPresets').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.mode === 'end') {
      if (timers.stop?.mode === 'end') clearStopTimer();
      else setStopTimer({ mode: 'end' });
    } else {
      setStopTimer({ mode: 'time', endAt: Date.now() + Number(b.dataset.min) * 60000, fade: prefs.fadeOut });
    }
  };
  $('#stopMinBtn').onclick = () => {
    const n = Number($('#stopMin').value);
    if (!(n > 0)) return toast('請輸入分鐘數');
    setStopTimer({ mode: 'time', endAt: Date.now() + n * 60000, fade: prefs.fadeOut });
  };
  $('#stopAtBtn').onclick = () => {
    const v = $('#stopAt').value;
    if (!v) return toast('請選擇時間');
    setStopTimer({ mode: 'time', endAt: nextClockTime(v), fade: prefs.fadeOut });
  };

  // start timer
  const startPos = () => parseTimecode($('#startPos').value);
  $('#startAtBtn').onclick = () => {
    const v = $('#startAt').value;
    if (!v) return toast('請選擇時間');
    setStartTimer({ at: nextClockTime(v), videoId: id, pos: startPos() });
  };
  $('#startMinBtn').onclick = () => {
    const n = Number($('#startMin').value);
    if (!(n > 0)) return toast('請輸入分鐘數');
    setStartTimer({ at: Date.now() + n * 60000, videoId: id, pos: startPos() });
  };
  $('#startOverlayCancel').onclick = () => clearStartTimer();

  // cancel buttons inside status lines
  $('.timer-panel').addEventListener('click', (e) => {
    const c = e.target.dataset?.cancel;
    if (c === 'stop') clearStopTimer();
    if (c === 'start') clearStartTimer();
  });

  // up next
  $('#upNext').innerHTML = upNextList(video).map((v) => cardHtml(v, 'up-item')).join('') ||
    '<p class="hint">清單裡只有這部影片。</p>';
}

/* ---------------------------- global wiring ---------------------------- */

$('#searchForm').onsubmit = (e) => {
  e.preventDefault();
  if (location.hash.startsWith('#/watch')) location.hash = '#/';
  else renderHome();
};
$('#searchInput').addEventListener('input', () => {
  if (!location.hash.startsWith('#/watch')) renderHomeGridOnly();
});

$('#timerBadge').onclick = () => {
  const panel = $('.timer-panel');
  if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  else if (timers.start) location.hash = '#/watch/' + encodeURIComponent(timers.start.videoId);
};

setInterval(saveCurrentProgress, 5000);
window.addEventListener('pagehide', saveCurrentProgress);
window.addEventListener('beforeunload', (e) => {
  if (timers.stop || timers.start) { e.preventDefault(); e.returnValue = ''; }
});
$('#appVersion').textContent = APP_VERSION;
window.addEventListener('hashchange', render);

// A link shared to the app from the YouTube app (Android share sheet) arrives as ?text=…&url=…
(function handleShare() {
  const q = new URLSearchParams(location.search);
  if (!q.has('text') && !q.has('url')) return;
  const words = `${q.get('url') || ''} ${q.get('text') || ''}`.split(/\s+/);
  const ytId = words.map(parseYouTubeId).find(Boolean);
  if (!ytId) {
    history.replaceState(null, '', location.pathname);
    setTimeout(() => toast('分享的內容裡沒有 YouTube 網址'), 0);
    return;
  }
  const v = addYouTube(ytId);
  // replaceState does not fire hashchange, so the render() below opens the video once
  history.replaceState(null, '', location.pathname + '#/watch/' + encodeURIComponent(v.id));
})();

render();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
