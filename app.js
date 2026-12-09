'use strict';
// 影片下載：貼上 X（推特）貼文網址 → 用 api.fxtwitter.com 讀出貼文裡的影片 → 直接從 X 的影片伺服器（video.twimg.com）下載。
// 手機（iPhone）：下載完按「存到相簿」，跳出分享選單選「儲存影片」。
// 電腦：下載完直接存到瀏覽器的「下載」資料夾。
// 不經過其他網站、不記錄任何東西。

const $ = s => document.querySelector(s);
const form = $('#form'), urlIn = $('#url'), goBtn = $('#go'), pasteBtn = $('#paste'), clearBtn = $('#clear');
const msg = $('#msg'), result = $('#result'), list = $('#list');

// 手機：用分享選單存到相簿；電腦：存到「下載」資料夾
const IS_PHONE = (() => {
  try {
    if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) return false;
    if (!navigator.canShare) return false;
    return navigator.canShare({ files: [new File(['x'], 'a.mp4', { type: 'video/mp4' })] });
  } catch (e) { return false; }
})();

const state = { busy: 0, token: 0 };

function showMsg(text, isErr) {
  msg.textContent = text || '';
  msg.classList.toggle('err', !!isErr);
  msg.hidden = !text;
}

// 從貼上的文字找出 X 貼文編號（可以夾雜其他文字）
function parseInput(text) {
  const t = String(text || '').trim();
  if (!t) return { kind: 'empty' };
  const m = t.match(/(?:^|[\/.\s])(?:twitter|x|fxtwitter|vxtwitter|fixupx|fixvx|twittpr|nitter)\.(?:com|net)\/(?:i\/web\/|i\/|[A-Za-z0-9_]{1,30}\/)?status(?:es)?\/(\d{1,25})/i);
  if (m) return { kind: 'x', id: m[1] };
  if (/instagram\.com|instagr\.am/i.test(t)) return { kind: 'ig' };
  if (/^\d{10,25}$/.test(t)) return { kind: 'x', id: t };
  return { kind: 'bad' };
}

function fmtDur(sec) {
  if (!(sec > 0)) return '';
  const s = Math.round(sec), m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
function fmtMB(bytes) { return (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1) + ' MB'; }

// 選畫質最好的 mp4
function bestMp4(v) {
  const mp4s = (v.formats || v.variants || []).filter(f => f && f.url && (f.container === 'mp4' || f.content_type === 'video/mp4' || /\.mp4(\?|$)/.test(f.url)));
  mp4s.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const url = (mp4s[0] && mp4s[0].url) || v.url;
  let w = v.width, h = v.height;
  const r = url && url.match(/\/(\d{2,5})x(\d{2,5})\//);
  if (r) { w = +r[1]; h = +r[2]; }
  return { url, w, h };
}

function collectVideos(tweet) {
  const out = [];
  const add = (tw, fromQuote) => {
    const vids = (tw && tw.media && tw.media.videos) || [];
    for (const v of vids) {
      const b = bestMp4(v);
      if (!b.url) continue;
      out.push({ ...b, thumb: v.thumbnail_url, dur: v.duration, gif: v.type === 'gif', fromQuote, author: (tw.author && tw.author.screen_name) || 'x', tid: tw.id });
    }
  };
  add(tweet, false);
  if (tweet.quote) add(tweet.quote, true);
  return out;
}

async function lookup(id) {
  let res, data;
  try {
    res = await fetch(`https://api.fxtwitter.com/status/${id}`, { cache: 'no-store', referrerPolicy: 'no-referrer' });
    data = await res.json();
  } catch (e) {
    throw new Error(navigator.onLine === false ? '現在沒有網路，連上網路後再試一次。' : '讀不到這則貼文，等一下再試一次。');
  }
  if (data && data.tweet) return data.tweet;
  const code = (data && data.code) || res.status;
  if (code === 404) throw new Error('找不到這則貼文，可能已經刪除，或網址不完整。');
  if (code === 401) throw new Error('這是私人帳號的貼文，沒辦法下載。');
  throw new Error('讀不到這則貼文，等一下再試一次。');
}

async function find(e) {
  if (e) e.preventDefault();
  urlIn.blur();
  const p = parseInput(urlIn.value);
  result.hidden = true; list.textContent = '';
  if (p.kind === 'empty') return showMsg('先貼上 X 貼文的網址。', true);
  if (p.kind === 'ig') return showMsg('Instagram 之後才會支援，目前只能下載 X（推特）的影片。', true);
  if (p.kind === 'bad') return showMsg('看不懂這個網址。請在 X 的貼文按「分享」→「複製連結」再貼上。', true);
  const my = ++state.token;
  goBtn.disabled = true; goBtn.textContent = '尋找中…';
  showMsg('');
  try {
    const tweet = await lookup(p.id);
    if (my !== state.token) return;
    const vids = collectVideos(tweet);
    if (!vids.length) return showMsg('這則貼文沒有影片。', true);
    render(tweet, vids);
  } catch (err) {
    if (my === state.token) showMsg(err.message, true);
  } finally {
    if (my === state.token) { goBtn.disabled = false; goBtn.textContent = '找影片'; }
  }
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function render(tweet, vids) {
  const a = tweet.author || {};
  $('#who').textContent = a.name ? `${a.name}  @${a.screen_name}` : '';
  $('#txt').textContent = (tweet.text || '').trim();
  $('#txt').hidden = !$('#txt').textContent;
  list.textContent = '';
  vids.forEach((v, i) => list.appendChild(makeCard(v, i, vids.length)));
  result.hidden = false;
}

function makeCard(v, i, total) {
  const card = el('div', 'card');
  const th = el('div', 'thumb');
  if (v.w && v.h) th.style.aspectRatio = `${v.w}/${v.h}`;
  if (v.thumb) { const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.src = v.thumb; th.appendChild(img); }
  const d = fmtDur(v.dur);
  if (d) th.appendChild(el('span', 'dur', d));
  card.appendChild(th);

  const info = el('div', 'info');
  const label = (v.gif ? 'GIF' : '影片') + (total > 1 ? ` ${i + 1}` : '') + (v.fromQuote ? '（引用的貼文）' : '');
  info.appendChild(el('span', 'name', label));
  const q = v.w && v.h ? `${Math.min(v.w, v.h)}p` : '';
  const meta = el('span', 'meta', q);
  info.appendChild(meta);
  card.appendChild(info);

  const act = el('div', 'act');
  const bar = el('div', 'bar'); bar.appendChild(el('i')); bar.hidden = true;
  const btn = el('button', 'primary', '下載');
  btn.type = 'button';
  const note = el('p', 'note'); note.hidden = true;
  act.append(bar, btn, note);
  card.appendChild(act);

  const name = `x_${v.author}_${v.tid}${total > 1 ? '_' + (i + 1) : ''}.mp4`;
  let file = null;
  const setNote = (t, err) => { note.textContent = t; note.classList.toggle('err', !!err); note.hidden = !t; };

  btn.addEventListener('click', async () => {
    if (file) return save(file, btn, setNote);
    btn.disabled = true; btn.textContent = '下載中…'; bar.hidden = false; setNote('');
    state.busy++;
    try {
      file = await download(v.url, name, (got, all) => {
        bar.firstChild.style.width = all ? `${Math.min(100, got / all * 100)}%` : '100%';
        btn.textContent = all ? `下載中 ${Math.floor(got / all * 100)}%` : `下載中 ${fmtMB(got)}`;
      });
      meta.textContent = [q, fmtMB(file.size)].filter(Boolean).join(' · ');
      bar.hidden = true;
      btn.disabled = false;
      if (IS_PHONE) {
        btn.textContent = '存到相簿';
        setNote('下載好了。按「存到相簿」，再選「儲存影片」。');
      } else {
        saveToDisk(file);
        btn.className = 'outline'; btn.textContent = '再存一次';
        setNote('已存到「下載」資料夾。');
      }
    } catch (err) {
      file = null;
      bar.hidden = true; btn.disabled = false; btn.textContent = '重新下載';
      setNote(navigator.onLine === false ? '網路斷了，連上後再按一次。' : '下載失敗，再按一次試試看。', true);
    } finally {
      state.busy--;
    }
  });
  return card;
}

async function download(url, name, onProgress) {
  const res = await fetch(url, { referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const all = +res.headers.get('content-length') || 0;
  let blob;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const parts = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      onProgress(got, all);
    }
    blob = new Blob(parts, { type: 'video/mp4' });
  } else {
    blob = await res.blob();
  }
  return new File([blob], name, { type: 'video/mp4' });
}

function saveToDisk(file) {
  const u = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = u; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}

async function save(file, btn, setNote) {
  if (!IS_PHONE) { saveToDisk(file); setNote('已存到「下載」資料夾。'); return; }
  try {
    await navigator.share({ files: [file] });
    setNote('完成。存好的影片在「照片」裡。');
  } catch (err) {
    if (err && err.name === 'AbortError') return;   // 自己按了取消
    setNote('沒辦法打開分享選單，再按一次試試看。', true);
  }
}

// ---------- 輸入框 ----------
function syncClear() { clearBtn.hidden = !urlIn.value; }
urlIn.addEventListener('input', syncClear);
clearBtn.addEventListener('click', () => { if (state.pendingReload && !state.busy) return location.reload(); urlIn.value = ''; syncClear(); showMsg(''); result.hidden = true; list.textContent = ''; state.token++; goBtn.disabled = false; goBtn.textContent = '找影片'; urlIn.focus(); });
form.addEventListener('submit', find);
// 直接貼上網址就自動找
urlIn.addEventListener('paste', () => setTimeout(() => { syncClear(); if (parseInput(urlIn.value).kind === 'x') find(); }, 0));
pasteBtn.addEventListener('click', async () => {
  let t = '';
  try { t = await navigator.clipboard.readText(); } catch (e) { t = ''; }
  if (!t) { urlIn.focus(); return showMsg('讀不到剪貼簿。請在上面的輸入框長按（電腦按右鍵）選「貼上」。'); }
  urlIn.value = t.trim(); syncClear();
  find();
});

// 網址帶 ?url=… 時直接找（之後 iPhone 捷徑可以用）
(() => {
  const q = new URLSearchParams(location.search);
  const t = q.get('url') || q.get('text');
  if (t) { urlIn.value = t; syncClear(); find(); history.replaceState(null, '', location.pathname); }
})();

// ---------- 離線與自動更新 ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

const APP_VER = (document.querySelector('meta[name=app-version]') || {}).content;
async function checkNewVersion() {
  if (!location.protocol.startsWith('http') || APP_VER === 'dev') return;
  let v;
  try { v = (await (await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' })).json()).version; } catch (e) { return; }
  if (!v || v === APP_VER || sessionStorage.getItem('vdl-reloaded') === v) return;
  sessionStorage.setItem('vdl-reloaded', v);
  try {
    await fetch(location.pathname, { cache: 'reload' });
    const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
    await Promise.all(regs.map(r => r.update()));
  } catch (e) {}
  if (state.busy || !result.hidden) state.pendingReload = true;   // 下載中或畫面上有影片：先不換，按清除或下載完再換
  else location.reload();
}
checkNewVersion();
setInterval(checkNewVersion, 30 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkNewVersion(); });
