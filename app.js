'use strict';
// 影片下載：貼上 X（推特）貼文網址 → 用 api.fxtwitter.com 讀出貼文裡的照片和影片 → 直接從 X 的伺服器（twimg.com）下載。
// IG：問自己的 Cloudflare 小伺服器找出照片和影片的網址 → 直接從 IG 的伺服器下載（不行才請小伺服器轉傳）。
// 一則有好幾個項目時，排成縮圖格子、可以勾選要存哪幾個（2026/12/09 使用者選的 B 款）。
// 手機（iPhone）：下載完按「存到相簿」，跳出分享選單選「儲存影片／儲存 N 個項目」。
// 電腦：下載完直接存到瀏覽器的「下載」資料夾。
// 不記錄任何東西。

const $ = s => document.querySelector(s);
const form = $('#form'), urlIn = $('#url'), pasteBtn = $('#paste'), clearBtn = $('#clear'), dockAction = $('#dockAction');
const msg = $('#msg'), result = $('#result'), list = $('#list');

// 手機：用分享選單存到相簿；電腦：存到「下載」資料夾
const IS_PHONE = (() => {
  try {
    if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) return false;
    if (!navigator.canShare) return false;
    return navigator.canShare({ files: [new File(['x'], 'a.mp4', { type: 'video/mp4' })] });
  } catch (e) { return false; }
})();

const state = { query: null, transfer: null, pendingReload: false };
let autoTimer, clipboardRequest = 0;

function cancelQuery() {
  clearTimeout(autoTimer);
  clipboardRequest++;
  state.query?.controller.abort();
  state.query = null;
}

// 查詢與下載分開取消，舊任務收尾時不能清掉新任務。
async function runTransfer(work) {
  if (state.transfer) return;
  const controller = new AbortController();
  state.transfer = controller;
  try {
    await work(controller.signal);
  } finally {
    if (state.transfer === controller) state.transfer = null;
  }
}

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
  const ig = t.match(/instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (ig) return { kind: 'ig', code: ig[1] };
  if (/instagram\.com|instagr\.am/i.test(t)) return { kind: 'igbad' };
  return { kind: 'bad' };
}

function fmtDur(sec) {
  if (!(sec > 0)) return '';
  const s = Math.round(sec), m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
function fmtMB(bytes) { return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1) + ' MB'; }

// 選畫質最好的 mp4
function bestMp4(v) {
  const mp4s = (v.formats || v.variants || []).filter(f => f && f.url && (f.container === 'mp4' || f.content_type === 'video/mp4' || /\.mp4(\?|$)/.test(f.url)));
  mp4s.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const url = (mp4s[0] && mp4s[0].url) || v.url;
  let w = v.width, h = v.height;
  const r = url && url.match(/\/(\d{2,5})x(\d{2,5})\//);
  if (r) { w = +r[1]; h = +r[2]; }
  return { url, w, h, bitrate: mp4s[0]?.bitrate };
}

// X：整理出貼文裡的照片和影片（照貼文順序；引用的貼文也算）
function collectItems(tweet) {
  const out = [];
  const add = (tw, fromQuote) => {
    const m = (tw && tw.media) || {};
    const all = m.all || [...(m.photos || []), ...(m.videos || [])];
    const base = { fromQuote, site: 'x', author: (tw.author && tw.author.screen_name) || 'x', tid: tw.id };
    for (const x of all) {
      if (x.type === 'photo') {
        if (!x.url) continue;
        const clean = x.url.split('?')[0], pbs = /pbs\.twimg\.com\/media\//.test(clean);
        out.push({ ...base, type: 'photo', url: pbs ? clean + '?name=orig' : x.url, thumb: pbs ? clean + '?name=small' : x.url, w: x.width, h: x.height });
      } else {
        const b = bestMp4(x);
        if (!b.url) continue;
        out.push({ ...base, type: 'video', ...b, thumb: x.thumbnail_url, dur: x.duration, gif: x.type === 'gif' });
      }
    }
  };
  add(tweet, false);
  if (tweet.quote) add(tweet.quote, true);
  return out;
}

// Instagram：問自己的 Cloudflare 小伺服器（worker/ig-worker.js），它會假裝成一般瀏覽器去 IG 找影片的真實網址
const IG_WORKER = 'https://vdl-ig.hskwnid006.workers.dev';
async function lookupIG(code, signal) {
  let data;
  for (let i = 0; i < 2; i++) {   // IG 偶爾暫時擋住：自動再試一次
    signal.throwIfAborted();
    if (i) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1500);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
    }
    try {
      const res = await fetch(`${IG_WORKER}/ig?url=${encodeURIComponent('https://www.instagram.com/p/' + code + '/')}`, { cache: 'no-store', signal });
      data = await res.json();
    } catch (e) {
      throw new Error(navigator.onLine === false ? '現在沒有網路，連上網路後再試一次。' : '讀不到這則貼文，等一下再試一次。');
    }
    if (!data || data.error !== 'not_found') break;
  }
  const items = data && (data.items || (data.videos || []).map(v => ({ ...v, type: 'video' })));
  if (items && items.length) {
    data.items = items.map(v => ({ ...v, site: 'ig', author: data.author || 'ig', tid: code }));
    return data;
  }
  if (data && (data.error === 'no_media' || data.error === 'no_video')) throw new Error('這則貼文沒有照片或影片。');
  throw new Error('IG 暫時不給讀（可能是私人帳號，或 IG 暫時擋住）。等幾分鐘再試一次。');
}

async function lookup(id, signal) {
  let res, data;
  try {
    res = await fetch(`https://api.fxtwitter.com/status/${id}`, { cache: 'no-store', signal, referrerPolicy: 'no-referrer' });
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
  if (!result.hidden || composing) return;
  urlIn.blur();
  const text = urlIn.value.trim();
  if (state.query?.text === text) return;
  cancelQuery();
  const p = parseInput(text);
  result.hidden = true; list.textContent = '';
  if (p.kind !== 'x' && p.kind !== 'ig') document.body.classList.remove('has-result');
  if (p.kind === 'empty') return showMsg('先貼上 X 或 IG 貼文的網址。', true);
  if (p.kind === 'igbad') return showMsg('這個 IG 網址不是貼文。請在貼文或 Reels 按「分享」→「複製連結」再貼上。', true);
  if (p.kind === 'bad') return showMsg('看不懂這個網址。請在 X 或 IG 的貼文按「分享」→「複製連結」再貼上。', true);
  const controller = new AbortController();
  const { signal } = controller;
  state.query = { text, controller };
  dockAction.textContent = '';
  showMsg('正在找…');
  try {
    if (p.kind === 'ig') {
      const post = await lookupIG(p.code, signal);
      if (signal.aborted) return;
      render({ who: post.author ? '@' + post.author : '', text: post.text, avatar: post.avatar }, post.items);
    } else {
      const tweet = await lookup(p.id, signal);
      if (signal.aborted) return;
      const vids = collectItems(tweet);
      if (!vids.length) return showMsg('這則貼文沒有照片或影片。', true);
      const a = tweet.author || {};
      render({ who: a.name ? `${a.name}  @${a.screen_name}` : '', text: tweet.text, avatar: a.avatar_url }, vids);
    }
  } catch (err) {
    if (!signal.aborted) { document.body.classList.remove('has-result'); showMsg(err.message, true); }
  } finally {
    if (!signal.aborted) {
      state.query = null;
      if (msg.textContent === '正在找…') showMsg('');
    }
  }
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function render(post, items) {
  $('#who').textContent = post.who || '';
  $('#txt').textContent = (post.text || '').trim();
  $('#txt').hidden = !$('#txt').textContent;
  list.textContent = '';
  // 只有一個：大卡片；好幾個：縮圖格子＋勾選
  list.appendChild(items.length === 1 ? makeCard(items[0]) : makeGrid(items));
  result.classList.toggle('multi', items.length > 1);
  // 頭像：用 X／IG 上真正的大頭貼；讀不到時顯示帳號第一個字
  const piImg = $('#piImg'), piTxt = $('#piTxt');
  piTxt.textContent = ((post.who || '').replace(/^.*@/, '').trim()[0] || '·');
  piImg.hidden = true; piTxt.hidden = false;
  piImg.onload = () => { piImg.hidden = false; piTxt.hidden = true; };
  piImg.onerror = () => { piImg.hidden = true; piTxt.hidden = false; };
  if (post.avatar) piImg.src = post.avatar; else piImg.removeAttribute('src');
  document.body.classList.add('has-result');
  result.hidden = false;
}

const baseName = (v, i, total) => `${v.site || 'x'}_${v.author}_${v.tid}${total > 1 ? '_' + (i + 1) : ''}`;
const kindLabel = v => v.type === 'photo' ? '照片' : (v.gif ? 'GIF' : '影片');
function onProgressFor(btn, bar, prefix = '') {
  return (got, all, phase) => {
    if (phase === 'convert') {
      bar.style.width = `${Math.min(100, got * 100)}%`;
      btn.textContent = `${prefix}轉成高畫質 mp4 ${Math.floor(got * 100)}%`;
      return;
    }
    bar.style.width = all ? `${Math.min(100, got / all * 100)}%` : '100%';
    btn.textContent = prefix + (all ? `下載中 ${Math.floor(got / all * 100)}%` : `下載中 ${fmtMB(got)}`);
  };
}

// 短按仍由原本的 click 勾選；長按、拖曳後的 click 不改變選取。
let cancelPeek = null;
function bindPeek(target, item) {
  let skipClick = false;
  target.addEventListener('contextmenu', e => e.preventDefault());
  target.addEventListener('dragstart', e => e.preventDefault());
  target.addEventListener('click', e => {
    if (skipClick && e.detail) e.stopImmediatePropagation();
  }, true);
  target.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return;
    if (cancelPeek) cancelPeek();
    skipClick = false;
    target.setPointerCapture(e.pointerId);
    const events = new AbortController();
    const options = { signal: events.signal };
    let close;
    const timer = setTimeout(() => {
      skipClick = true;
      close = showPeek(target, item);
    }, 320);
    function finish(event) {
      if (event?.pointerId != null && event.pointerId !== e.pointerId) return;
      clearTimeout(timer);
      events.abort();
      cancelPeek = null;
      if (close) close();
    }
    cancelPeek = finish;
    target.addEventListener('pointermove', move => {
      if (move.pointerId !== e.pointerId || close) return;
      if (Math.hypot(move.clientX - e.clientX, move.clientY - e.clientY) > 10) {
        skipClick = true;
        finish();
      }
    }, options);
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      target.addEventListener(name, finish, options);
    }
    window.addEventListener('blur', finish, options);
    window.addEventListener('pagehide', finish, options);
    document.addEventListener('visibilitychange', finish, options);
    window.addEventListener('scroll', finish, options);
  });
}

function showPeek(target, item) {
  const rect = target.getBoundingClientRect();
  const thumb = target.querySelector('img');
  const ratio = (item.w / item.h) || (thumb?.naturalWidth / thumb?.naturalHeight) || rect.width / rect.height;
  const width = Math.min(innerWidth * .94, innerHeight * .84 * ratio, 1120);
  const height = width / ratio;
  const layer = el('div', 'peek');
  const frame = el('div', 'peek-frame');
  frame.style.width = width + 'px';
  frame.style.height = height + 'px';
  const photo = el('img');
  photo.alt = '';
  if (item.thumb) photo.src = item.thumb;
  frame.append(photo);
  layer.append(frame);
  document.body.append(layer);
  let video;
  if (item.type === 'video') {
    video = el('video');
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.src = item.url;
    const remaining = el('span', 'remaining');
    remaining.hidden = true;
    function updateRemaining() {
      const seconds = Math.ceil(video.duration - video.currentTime);
      if (!Number.isFinite(seconds)) return;
      remaining.textContent = fmtDur(seconds) || '0:00';
      remaining.hidden = false;
    }
    video.addEventListener('loadedmetadata', updateRemaining);
    video.addEventListener('timeupdate', updateRemaining);
    frame.append(video, remaining);
    video.play().catch(() => { video.remove(); remaining.remove(); }); // 無法播放時保留封面
  } else if (item.url !== item.thumb) {
    const full = new Image();
    full.onload = () => { if (layer.isConnected) photo.replaceWith(full); };
    full.src = item.url;
  }

  // 從縮圖中心展開，等比例縮放，用裁切還原格子的形狀。
  const dx = rect.left + rect.width / 2 - innerWidth / 2;
  const dy = rect.top + rect.height / 2 - innerHeight / 2;
  const scale = target.matches('.cell, .video-cover') ? Math.max(rect.width / width, rect.height / height) : Math.min(rect.width / width, rect.height / height);
  const inset = Math.max(0, (height - rect.height / scale) / 2) + 'px ' + Math.max(0, (width - rect.width / scale) / 2) + 'px';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const start = reduced ? { opacity: 0 } : {
    transform: `translate(${dx}px,${dy}px) scale(${scale})`,
    clipPath: `inset(${inset} round ${12 / scale}px)`
  };
  const end = reduced ? { opacity: 1 } : { transform: 'translate(0,0) scale(1)', clipPath: 'inset(0px round 18px)' };
  frame.animate([start, end], { duration: reduced ? 100 : 340, easing: 'cubic-bezier(.2,.85,.28,1.16)' });
  layer.animate([{ opacity: 0 }, { opacity: 1 }], 150);
  return () => {
    if (video) {
      frame.querySelector('.remaining')?.remove();
      video.pause();
      video.removeAttribute('src');
      video.load(); // 停止串流並歸零
      video.remove();
    }
    const current = getComputedStyle(frame);
    const from = reduced ? { opacity: current.opacity } : { transform: current.transform, clipPath: current.clipPath };
    const duration = reduced ? 90 : 210;
    frame.animate([from, start], { duration, easing: 'cubic-bezier(.45,0,.25,1)', fill: 'forwards' });
    layer.animate([{ opacity: getComputedStyle(layer).opacity }, { opacity: 0 }], duration).onfinish = () => layer.remove();
  };
}

// 只查檔頭，不為顯示容量預先下載整支影片。
async function contentLength(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, { method: 'HEAD', signal: controller.signal });
    return response.ok ? Number(response.headers.get('content-length')) : 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timeout);
  }
}

async function videoSizeLabel(v) {
  const approx = bytes => bytes > 0 && Number.isFinite(bytes) ? '約 ' + fmtMB(bytes) : '';
  if (!v.dash) {
    const bytes = await contentLength(v.url);
    return bytes > 0 ? fmtMB(bytes) : approx(v.bitrate * v.dur / 8);
  }
  // IG：分軌合併會改變封裝大小，轉檔的實際位元率也會依裝置與畫面而異。
  const { hq, video, audio } = v.dash;
  async function trackSize(track) {
    if (!track) return 0;
    return track.size || track.bw * v.dur / 8 || await contentLength(track.url);
  }
  if (hq) {
    // 以 1080p 約 6 Mbps 按像素數換算 H.264 輸出量。
    const rate = 6000000 * hq.w * hq.h / (1920 * 1080);
    return approx((rate + (audio ? audio.bw || 128000 : 0)) * v.dur / 8);
  }
  const [picture, sound] = await Promise.all([trackSize(video), trackSize(audio)]);
  return picture && (!audio || sound) ? approx(picture + sound) : '';
}

function makeCard(v) {
  const card = el('div', 'card');
  const th = el('div', 'thumb');
  if (v.type === 'video') th.classList.add('video-cover');
  bindPeek(th, v);
  if (v.w && v.h) th.style.aspectRatio = `${v.w}/${v.h}`;
  if (v.thumb) { const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.src = v.thumb; th.appendChild(img); }
  const d = fmtDur(v.dur);
  if (d) th.appendChild(el('span', 'dur', d));
  card.appendChild(th);

  const info = el('div', 'info');
  const label = kindLabel(v) + (v.fromQuote ? '（引用的貼文）' : '');
  info.appendChild(el('span', 'name', label));
  const qOf = () => !(v.w && v.h) ? '' : v.type === 'photo' ? `${v.w}×${v.h}` : `${Math.min(v.w, v.h)}p`;
  const meta = el('span', 'meta', qOf());
  info.appendChild(meta);
  card.appendChild(info);

  const act = el('div', 'act');
  const bar = el('div', 'bar'); bar.appendChild(el('i')); bar.hidden = true;
  const btn = el('button', 'primary', '下載');
  btn.type = 'button';
  const note = el('p', 'note'); note.hidden = true;
  act.append(bar, btn, note);
  card.appendChild(act);

  const name = baseName(v, 0, 1);
  let file = null;
  if (v.type === 'video') {
    videoSizeLabel(v).then(size => {
      if (size && !file && meta.isConnected) meta.textContent = [qOf(), size].filter(Boolean).join(' · ');
    });
  }
  const setNote = (t, err, ok) => { note.textContent = t; note.classList.toggle('err', !!err); note.classList.toggle('ok', !!ok); note.hidden = !t; };

  btn.addEventListener('click', () => runTransfer(async signal => {
    if (file) return saveFiles([file], setNote, signal);
    btn.disabled = true; btn.textContent = '下載中…'; bar.hidden = false; setNote('');
    try {
      file = await download(v, name, onProgressFor(btn, bar.firstChild), signal);
      if (signal.aborted) return;
      meta.textContent = [qOf(), fmtMB(file.size)].filter(Boolean).join(' · ');
      bar.hidden = true;
      btn.disabled = false;
      if (IS_PHONE) {
        btn.textContent = '存到相簿';
        setNote('');   // 下載成功不顯示小字（使用者要求）
      } else {
        saveToDisk(file);
        btn.className = 'outline'; btn.textContent = '再存一次';
        setNote('');
      }
    } catch (err) {
      if (signal.aborted) return;
      file = null;
      bar.hidden = true; btn.disabled = false; btn.textContent = '重新下載';
      setNote(navigator.onLine === false ? '網路斷了，連上後再按一次。' : '下載失敗，再按一次試試看。', true);
    }
  }));
  return card;
}

// 把 IG 的「畫面」和「聲音」兩個檔合成一支 mp4（不重新壓縮，畫質不變，很快）。用「媒體編輯」也在用的 Mediabunny。
let MB = null;
const loadMB = async () => MB || (MB = await import('./vendor/mediabunny.min.mjs'));
async function fetchBlob(url, onBytes, signal) {
  let res;
  try {
    res = await fetch(url, { signal, referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch (e) {
    signal.throwIfAborted();
    if (!/cdninstagram\.com|fbcdn\.net/.test(url)) throw e;
    res = await fetch(`${IG_WORKER}/video?u=${encodeURIComponent(url)}`, { signal });   // IG 偶爾不讓直接讀：請小伺服器轉傳
    if (!res.ok) throw new Error('HTTP ' + res.status);
  }
  const type = (res.headers.get('content-type') || 'video/mp4').split(';')[0];
  if (!res.body || !res.body.getReader) { const b = await res.blob(); onBytes(b.size); return b; }
  const reader = res.body.getReader(); const parts = [];
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); onBytes(value.length); }
  return new Blob(parts, { type });
}
async function downloadDash(d, name, onProgress, transcode, signal) {
  const all = (d.video.size || 0) + ((d.audio && d.audio.size) || 0);
  let got = 0;
  const tick = n => { got += n; onProgress(got, all >= got ? all : 0); };
  const [mb, vBlob, aBlob] = await Promise.all([loadMB(), fetchBlob(d.video.url, tick, signal), d.audio ? fetchBlob(d.audio.url, tick, signal) : null]);
  const vIn = new mb.Input({ source: new mb.BlobSource(vBlob), formats: mb.ALL_FORMATS });
  const vt = await vIn.getPrimaryVideoTrack();
  if (!vt) throw new Error('no video track');
  const aIn = aBlob ? new mb.Input({ source: new mb.BlobSource(aBlob), formats: mb.ALL_FORMATS }) : null;
  const at = aIn ? await aIn.getPrimaryAudioTrack() : null;
  const out = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new mb.BufferTarget() });
  const vSrc = new mb.EncodedVideoPacketSource(vt.codec);
  out.addVideoTrack(vSrc, { rotation: vt.rotation });
  const aSrc = at ? new mb.EncodedAudioPacketSource(at.codec) : null;
  if (aSrc) out.addAudioTrack(aSrc);
  await out.start();
  const pump = async (track, src, isVideo) => {
    const cfg = await track.getDecoderConfig();
    let first = true;
    for await (const pkt of new mb.EncodedPacketSink(track).packets()) {
      signal.throwIfAborted();
      await src.add(pkt, first ? { decoderConfig: cfg } : undefined);
      first = false;
    }
    src.close();
  };
  await Promise.all([pump(vt, vSrc, true), at ? pump(at, aSrc, false) : null]);
  await out.finalize();
  if (!transcode) return new File([out.target.buffer], name, { type: 'video/mp4' });
  // 最高畫質是 VP9：iPhone「照片」不一定能存，在這台裝置上轉成 H.264（畫質很高的設定）
  if (!(await mb.canEncodeVideo('avc', { width: vt.displayWidth, height: vt.displayHeight }))) throw new Error('這台裝置不能轉 H.264');
  onProgress(0, 0, 'convert');
  const out2 = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new mb.BufferTarget() });
  const conv = await mb.Conversion.init({
    input: new mb.Input({ source: new mb.BufferSource(out.target.buffer), formats: mb.ALL_FORMATS }),
    output: out2,
    video: { codec: 'avc', bitrate: mb.QUALITY_HIGH, forceTranscode: true },
    audio: { codec: 'aac' },
  });
  if (!conv.isValid) throw new Error('不能轉檔：' + conv.discardedTracks.map(t => t.reason).join(','));
  conv.onProgress = p => onProgress(p, 1, 'convert');
  signal.throwIfAborted();
  const stop = () => conv.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  try {
    await conv.execute();
  } finally {
    signal.removeEventListener('abort', stop);
  }
  return new File([out2.target.buffer], name, { type: 'video/mp4' });
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/gif': 'gif' };
async function download(v, name, onProgress, signal) {
  signal.throwIfAborted();
  if (v.type === 'photo') {
    let blob = await fetchBlob(v.url, n => onProgress(n, 0), signal);
    let type = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
    return new File([blob], `${name}.${EXT[type] || 'jpg'}`, { type });
  }
  name += '.mp4';
  const d = v.dash;
  if (d) {
    delete v.dash;   // 按「重新下載」時不再重試失敗過的做法
    if (d.hq) {
      try { return await downloadDash({ video: d.hq, audio: d.audio }, name, onProgress, true, signal); }
      catch (e) { signal.throwIfAborted(); console.warn('高畫質轉檔失敗，改用 H.264 版', e); }
    }
    if (d.video) {
      v.w = d.video.w; v.h = d.video.h;
      try { return await downloadDash({ video: d.video, audio: d.audio }, name, onProgress, false, signal); }
      catch (e) { signal.throwIfAborted(); console.warn('DASH 合成失敗，改下載一般版', e); }
    }
    v.w = v.h = 0;
  }
  let res;
  try {
    res = await fetch(v.url, { signal, referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch (e) {
    signal.throwIfAborted();
    if (v.site !== 'ig') throw e;
    // IG 的影片伺服器偶爾不讓直接讀：改請小伺服器轉傳
    res = await fetch(`${IG_WORKER}/video?u=${encodeURIComponent(v.url)}`, { signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  }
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

async function saveFiles(files, setNote, signal) {
  if (!IS_PHONE) {
    for (let i = 0; i < files.length; i++) {
      if (i) await new Promise(r => setTimeout(r, 350));   // 一次存很多個時，Chrome 可能會問「要允許下載多個檔案嗎」→ 按允許
      if (signal.aborted) return false;
      saveToDisk(files[i]);
    }
    setNote('');   // 下載成功不顯示小字（使用者要求）
    return true;
  }
  try {
    await navigator.share({ files });
    setNote('');   // 存好後不顯示「完成…」小字（使用者覺得多餘）
    return true;
  } catch (err) {
    if (err && err.name === 'AbortError') return false;   // 自己按了取消
    setNote('沒辦法打開分享選單，再按一次試試看。', true);
    return false;
  }
}

// ---------- 好幾個項目：縮圖格子＋勾選（預設全部勾選） ----------
const IC_CK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const IC_PHOTO = '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/></svg>';
function makeGrid(items) {
  const wrap = el('div', 'multi-wrap');
  const card = el('div', 'card gridcard');   // 跟單支影片一樣：縮圖和下載按鈕包在同一個框框裡；「已選 n / N 個」放在框框上面
  const selbar = el('div', 'selbar');
  const cnt = el('span', 'cnt');
  const allBtn = el('button', 'link'); allBtn.type = 'button';
  selbar.append(cnt, allBtn);
  const grid = el('div', 'grid');
  const sticky = el('div', 'sticky');
  const bar = el('div', 'bar'); bar.appendChild(el('i')); bar.hidden = true;
  const btn = el('button', 'primary'); btn.type = 'button';
  const hint = el('p', 'hint');
  sticky.append(bar, btn, hint);
  card.append(grid, sticky);
  wrap.append(selbar, card);

  const sel = new Set(items.map((_, i) => i));
  const files = new Map();   // 第幾個 → 下載好的檔案
  const failed = new Set();
  let busy = false, savedKey = '';
  const cells = items.map((v, i) => {
    const c = el('button', 'cell'); c.type = 'button';
    bindPeek(c, v);
    c.setAttribute('aria-label', `${kindLabel(v)} ${i + 1}`);
    if (v.thumb) { const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.src = v.thumb; c.appendChild(img); }
    else c.insertAdjacentHTML('beforeend', IC_PHOTO);
    const d = v.type === 'video' ? (fmtDur(v.dur) || (v.gif ? 'GIF' : '影片')) : '';
    if (d) c.appendChild(el('span', 'dur', d));
    const ck = el('span', 'ck'); ck.innerHTML = IC_CK; c.appendChild(ck);
    const st = el('span', 'st'); c.appendChild(st);
    c.addEventListener('click', () => {
      if (busy) return;
      sel.has(i) ? sel.delete(i) : sel.add(i);
      update();
    });
    grid.appendChild(c);
    return c;
  });
  const chosen = () => [...sel].sort((a, b) => a - b);
  function update() {
    cells.forEach((c, i) => {
      c.classList.toggle('on', sel.has(i));
      c.classList.toggle('done', files.has(i));
      c.classList.toggle('err', failed.has(i));
    });
    const list = chosen();
    cnt.textContent = `已選 ${list.length} / ${items.length} 個`;
    allBtn.textContent = sel.size === items.length ? '全部不選' : '全選';
    allBtn.disabled = busy;
    if (busy) return;
    btn.disabled = !list.length;
    btn.className = 'primary';
    if (!list.length) { btn.textContent = '請勾選要存的項目'; hint.textContent = ''; return; }   // 不放「點縮圖可以勾選或取消」（使用者覺得重複）
    const need = list.filter(i => !files.has(i));
    if (need.length) {
      const f = need.filter(i => failed.has(i)).length;
      btn.textContent = f && f === need.length ? `重新下載失敗的 ${f} 個` : `下載選取的 ${list.length} 個`;
      hint.textContent = '';   // 使用者覺得「n 張照片、n 支影片」多餘
      hint.classList.toggle('err', !!f);
      if (f) hint.textContent = `有 ${f} 個下載失敗，可以再按一次重試`;
      return;
    }
    hint.classList.remove('err');
    if (IS_PHONE) { btn.textContent = `存到相簿（${list.length} 個）`; hint.textContent = ''; }
    else if (savedKey === list.join(',')) { btn.className = 'outline'; btn.textContent = `再存一次（${list.length} 個）`; hint.textContent = ''; }
    else { btn.textContent = `存到「下載」資料夾（${list.length} 個）`; hint.textContent = ''; }
  }
  allBtn.addEventListener('click', () => {
    if (busy) return;
    if (sel.size === items.length) sel.clear(); else items.forEach((_, i) => sel.add(i));
    update();
  });
  const setHint = (t, err) => { hint.textContent = t; hint.classList.toggle('err', !!err); };
  btn.addEventListener('click', () => runTransfer(async signal => {
    if (busy) return;
    const list = chosen();
    const need = list.filter(i => !files.has(i));
    if (!need.length) {
      if (await saveFiles(list.map(i => files.get(i)), setHint, signal) && !IS_PHONE) { savedKey = list.join(','); update(); }
      return;
    }
    busy = true;
    btn.disabled = true; bar.hidden = false; update();
    try {
      for (let k = 0; k < need.length; k++) {
        const i = need[k], v = items[i];
        cells[i].classList.add('loading');
        const prefix = `${k + 1} / ${need.length}　`;
        btn.textContent = `${prefix}下載中…`;
        try {
          files.set(i, await download(v, baseName(v, i, items.length), onProgressFor(btn, bar.firstChild, prefix), signal));
          if (signal.aborted) return;
          failed.delete(i);
        } catch (e) {
          if (signal.aborted) return;
          console.warn('下載失敗', i, e);
          failed.add(i);
        }
        cells[i].classList.remove('loading');
        update();
      }
    } finally {
      busy = false;
      bar.hidden = true; bar.firstChild.style.width = '0';
    }
    update();
    // 電腦：全部下載好就直接存
    const now = chosen();
    if (!IS_PHONE && now.every(i => files.has(i))) {
      if (!await saveFiles(now.map(i => files.get(i)), setHint, signal)) return;
      savedKey = now.join(','); update();
    }
  }));
  update();
  return wrap;
}

// ---------- 輸入框 ----------
function syncClear() { clearBtn.hidden = !urlIn.value; pasteBtn.hidden = !!urlIn.value; }
let composing = false;
$('#again').addEventListener('click', () => clearBtn.click());
clearBtn.addEventListener('click', () => {
  if (state.transfer) {
    if (!confirm('停止下載並返回首頁？')) return;
    state.transfer.abort();
    state.transfer = null;
  }
  cancelQuery();
  if (cancelPeek) cancelPeek();
  if (state.pendingReload) return location.reload();
  urlIn.value = '';
  composing = false;
  syncClear();
  showMsg('');
  result.hidden = true;
  document.body.classList.remove('has-result');
  list.textContent = dockAction.textContent = '';
  urlIn.blur();
});
form.addEventListener('submit', find);

// 編輯當下就使舊查詢失效，不等 600ms。系統貼上也要提示無效連結。
function edited(pasted) {
  syncClear();
  if (state.query?.text === urlIn.value.trim()) return;
  cancelQuery();
  showMsg('');
  if (composing) return;
  if (pasted) return find();
  autoTimer = setTimeout(() => {
    const { kind } = parseInput(urlIn.value);
    if (kind === 'x' || kind === 'ig') find();
  }, 600);
}
urlIn.addEventListener('compositionstart', () => { composing = true; cancelQuery(); });
urlIn.addEventListener('compositionend', () => { composing = false; edited(false); });
urlIn.addEventListener('input', e => edited(e.inputType === 'insertFromPaste'));
pasteBtn.addEventListener('click', async () => {
  const request = ++clipboardRequest;
  let t = '';
  try { t = await navigator.clipboard.readText(); } catch (e) { t = ''; }
  if (request !== clipboardRequest) return;
  if (!t) { urlIn.focus(); return showMsg('讀不到剪貼簿。請在輸入框長按（電腦按右鍵）選「貼上」。'); }
  urlIn.value = t.trim();
  edited(true);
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
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.scope === new URL('./', location.href).href) await registration.update();
  } catch (e) {}
  if (state.transfer || state.query || urlIn.value || !result.hidden) state.pendingReload = true;   // 下載中或畫面上有影片：先不換，按清除或下載完再換
  else location.reload();
}
checkNewVersion();
setInterval(checkNewVersion, 30 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkNewVersion(); });
