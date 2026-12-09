// 影片下載 — Instagram 小伺服器（Cloudflare Worker）
// 做的事：
//   GET /ig?url=<IG 網址>   → 假裝成一般瀏覽器去打開 IG，找出影片的真實網址，回傳 JSON
//   GET /video?u=<影片網址> → 幫 App 把 IG 的影片轉傳過來（IG 的影片伺服器不讓別的網站直接讀）
//   加 &debug=1 會列出每一種找法的結果，測試用
// 不需要登入 IG，不存任何資料。只允許我們自己的網站呼叫。

const ALLOW_ORIGINS = ['https://hskwnid006.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765'];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IG_APP_ID = '936619743392459';
const DOC_ID = '27130156389949648';   // PolarisLoggedOutDesktopWWWPostRootContentQuery（跟 yt-dlp 一樣）

export default {
  async fetch(req) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOW_ORIGINS.includes(origin) ? origin : ALLOW_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Length',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      if (url.pathname === '/ig') return json(await igLookup(url.searchParams.get('url') || '', url.searchParams.has('debug')), 200, cors);
      if (url.pathname === '/video') return await proxyVideo(url.searchParams.get('u') || '', cors, req);
      return json({ ok: true, hint: 'use /ig?url=…' }, 200, cors);
    } catch (e) {
      return json({ error: 'server', message: String(e && e.message || e) }, 500, cors);
    }
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ---------- 找影片 ----------
function shortcodeOf(s) {
  const m = String(s).match(/instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}
function mediaIdOf(code) {
  const ab = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let id = 0n;
  for (const ch of code.slice(0, 11)) id = id * 64n + BigInt(ab.indexOf(ch));
  return id.toString();
}

async function igLookup(input, debug) {
  const code = shortcodeOf(input);
  if (!code) return { error: 'bad_url' };
  const tries = [];
  let meta = null;   // 嵌入頁拿得到作者、文字、縮圖（Reels 的影片拿不到）
  // 順序：嵌入頁（最不會被擋）→ 貼文頁（拿得到 Reels，但常被限流）→ GraphQL
  for (const [name, fn] of [['embed', viaEmbed], ['page', viaPage], ['graphql', viaGraphql]]) {
    try {
      const r = await fn(code);
      tries.push({ name, ...r.debug });
      const res = r.result;
      if (res && res.items.length && !res.pending) {
        const items = res.items.map((it, i) => {
          const o = { ...it, thumb: it.thumb || (meta && meta.items[i] && meta.items[i].thumb) };
          if (!debug) delete o._dbg;
          return o;
        });
        const out = { items, videos: items.filter(it => it.type === 'video'), author: res.author || (meta && meta.author), avatar: res.avatar || (meta && meta.avatar), text: res.text || (meta && meta.text), via: name };
        return debug ? { ...out, tries } : out;
      }
      if (res && !meta) meta = res;
    } catch (e) {
      tries.push({ name, error: String(e && e.message || e) });
    }
  }
  const err = meta && !meta.items.length ? 'no_media' : 'not_found';
  return debug ? { error: err, tries } : { error: err };
}

// 從 IG 的資料結構整理出照片和影片清單（照貼文裡的順序，支援多張的貼文）
function fromProduct(p) {
  const list = p.carousel_media && p.carousel_media.length ? p.carousel_media : [p];
  const items = [];
  for (const it of list) {
    const cands = ((it.image_versions2 && it.image_versions2.candidates) || []).slice().sort((a, b) => (b.width || 0) - (a.width || 0));
    const img = cands[0];
    const vv = it.video_versions;
    if (!vv || !vv.length) {
      if (img && img.url) items.push({ type: 'photo', url: img.url, w: img.width, h: img.height, thumb: (cands.find(c => c.width && c.width <= 640) || img).url });
      continue;
    }
    const best = [...vv].sort((a, b) => (b.width * b.height || 0) - (a.width * a.height || 0))[0];
    const v = { type: 'video', url: best.url, w: best.width, h: best.height, thumb: (img && img.url) || it.display_uri, dur: it.video_duration };
    // 最高畫質常常只有「畫面、聲音分開」的 DASH 版本：一起給 App，App 自己合成一支 mp4
    const dash = parseDash(it.video_dash_manifest);
    v._dbg = { manifest: typeof it.video_dash_manifest === 'string' ? it.video_dash_manifest.length : String(it.video_dash_manifest), reps: dash && dash._reps, versions: vv.length };
    if (dash && (dash.video || dash.hq)) { delete dash._reps; v.dash = dash; const top = dash.hq || dash.video; v.w = top.w; v.h = top.h; }
    else if (!v.w) { v.w = it.original_width; v.h = it.original_height; }
    items.push(v);
  }
  return { items, author: p.user && p.user.username, avatar: p.user && (p.user.profile_pic_url || (p.user.hd_profile_pic_url_info && p.user.hd_profile_pic_url_info.url)), text: p.caption && p.caption.text };
}
function parseDash(xml) {
  if (!xml || typeof xml !== 'string') return null;
  const dec = t => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const reps = [...xml.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g)].map(m => {
    const get = k => (m[1].match(new RegExp('\\b' + k + '="([^"]*)"')) || [])[1] || '';
    const base = (m[2].match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1];
    const mime = get('mimeType'), codecs = get('codecs');
    return { kind: /video/.test(mime) || /avc|hev|hvc|vp0?9|av01/.test(codecs) ? 'video' : (/audio/.test(mime) || /mp4a|opus/.test(codecs) ? 'audio' : ''),
      w: +get('width') || 0, h: +get('height') || 0, bw: +get('bandwidth') || 0, size: +get('FBContentLength') || 0, codecs, url: base && dec(base.trim()) };
  }).filter(r => r.url && r.kind);
  // 只挑 H.264（avc），iPhone 和 Windows 都能播
  const video = reps.filter(r => r.kind === 'video' && /^avc/.test(r.codecs)).sort((a, b) => (b.w * b.h - a.w * a.h) || (b.bw - a.bw))[0];
  const audio = reps.filter(r => r.kind === 'audio').sort((a, b) => b.bw - a.bw)[0];
  // 有時最高畫質只有 VP9（例如 1080p）：另外給 hq，App 會在手機上轉成 H.264
  const anyBest = reps.filter(r => r.kind === 'video').sort((a, b) => (b.w * b.h - a.w * a.h) || (b.bw - a.bw))[0];
  const pick = r => r && { url: r.url, w: r.w, h: r.h, size: r.size, codecs: r.codecs };
  const hq = anyBest && (!video || anyBest.w * anyBest.h > video.w * video.h) ? pick(anyBest) : null;
  return { video: pick(video) || null, hq, audio: pick(audio) || null, _reps: reps.map(r => `${r.kind}:${r.codecs}:${r.w}x${r.h}`) };
}

function fromShortcodeMedia(m) {
  const list = m.edge_sidecar_to_children ? m.edge_sidecar_to_children.edges.map(e => e.node) : [m];
  let pending = false;   // Reels 的影片網址嵌入頁不給，要再去貼文頁拿
  const items = list.map(n => {
    const res = (n.display_resources || []).slice().sort((a, b) => (b.config_width || 0) - (a.config_width || 0));
    const w = n.dimensions && n.dimensions.width, h = n.dimensions && n.dimensions.height;
    if (n.is_video) {
      if (!n.video_url) pending = true;
      return { type: 'video', url: n.video_url, w, h, thumb: n.display_url, dur: n.video_duration };
    }
    return { type: 'photo', url: (res[0] && res[0].src) || n.display_url, w: (res[0] && res[0].config_width) || w, h: (res[0] && res[0].config_height) || h, thumb: ((res.find(r => r.config_width <= 640) || res[0] || {}).src) || n.display_url };
  });
  const cap = m.edge_media_to_caption && m.edge_media_to_caption.edges[0];
  return { items, pending, author: m.owner && m.owner.username, avatar: m.owner && m.owner.profile_pic_url, text: cap && cap.node.text };
}

// 找法 1：IG 給別的網站嵌入用的頁面（不用登入）
async function viaEmbed(code) {
  const res = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, { headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'cross-site' } });
  const html = await res.text();
  const debug = { status: res.status, size: html.length };
  // contextJSON 裡的 shortcode_media
  const cj = html.match(/"contextJSON":"((?:[^"\\]|\\.)*)"/);
  if (cj) {
    try {
      const ctx = JSON.parse(JSON.parse(`"${cj[1]}"`));
      const m = ctx && ctx.gql_data && ctx.gql_data.shortcode_media;
      debug.contextJSON = !!m;
      if (m) return { result: fromShortcodeMedia(m), debug };
    } catch (e) { debug.contextErr = String(e.message); }
  }
  return { result: null, debug };
}

// 找法 2：IG 網頁版沒登入時用的 GraphQL（跟 yt-dlp 一樣）
async function viaGraphql(code) {
  const home = await fetch('https://www.instagram.com/', { headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': 'en-US,en;q=0.9' } });
  const html = await home.text();
  const lsd = (html.match(/"LSD",\[\],\{"token":"([^"]+)"/) || html.match(/"lsd":"([^"]+)"/) || [])[1] || 'AVqbxe3J_YA';
  const cookies = (home.headers.getSetCookie ? home.headers.getSetCookie() : []).map(c => c.split(';')[0]);
  const csrf = (cookies.find(c => c.startsWith('csrftoken=')) || '').split('=')[1] || '';
  const body = new URLSearchParams({
    lsd, fb_api_caller_class: 'RelayModern', fb_api_req_friendly_name: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
    server_timestamps: 'true', variables: JSON.stringify({ media_id: mediaIdOf(code) }), doc_id: DOC_ID,
  });
  const res = await fetch('https://www.instagram.com/api/graphql', {
    method: 'POST', body,
    headers: {
      'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': '*/*', 'Origin': 'https://www.instagram.com', 'Referer': `https://www.instagram.com/p/${code}/`,
      'X-IG-App-ID': IG_APP_ID, 'X-ASBD-ID': '359341', 'X-IG-WWW-Claim': '0', 'X-FB-LSD': lsd, 'X-Requested-With': 'XMLHttpRequest',
      'X-FB-Friendly-Name': 'PolarisLoggedOutDesktopWWWPostRootContentQuery', ...(csrf ? { 'X-CSRFToken': csrf } : {}), ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
    },
  });
  const txt = await res.text();
  const debug = { finalUrl: res.url, homeStatus: home.status, gotLsd: lsd !== 'AVqbxe3J_YA', gotCsrf: !!csrf, status: res.status, size: txt.length, head: txt.slice(0, 160) };
  let data; try { data = JSON.parse(txt); } catch (e) { return { result: null, debug }; }
  const p = data && data.data && data.data.xig_polaris_media && data.data.xig_polaris_media.if_not_gated_logged_out;
  debug.product = !!p;
  return { result: p ? fromProduct(p) : null, debug };
}

// 找法 3：直接打開貼文頁，從裡面的資料找
async function viaPage(code) {
  // IG 偶爾會對某些 Cloudflare 的連線回 429（轉去登入頁）；多試幾次常常就換到沒被擋的
  let res, html, attempts = 0;
  for (; attempts < 4; attempts++) {
    if (attempts) await new Promise(r => setTimeout(r, 400 * attempts));
    res = await fetch(`https://www.instagram.com/p/${code}/`, { headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': 'en-US,en;q=0.9', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    html = await res.text();
    if (res.status !== 429 && !/\/accounts\/login/.test(res.url)) break;
  }
  const debug = { status: res.status, finalUrl: res.url, size: html.length, attempts: attempts + 1 };
  debug.hasProduct = html.includes('if_not_gated_logged_out');
  if (!debug.hasProduct) return { result: null, debug };
  const re = /<script type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    if (!m[1].includes('if_not_gated_logged_out')) continue;
    try {
      const p = findKey(JSON.parse(m[1]), 'if_not_gated_logged_out');
      if (p) { debug.product = true; return { result: fromProduct(p), debug }; }
    } catch (e) { debug.parseErr = String(e.message); }
  }
  return { result: null, debug };
}

function findKey(o, key, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 40) return null;
  if (!Array.isArray(o) && o[key] && typeof o[key] === 'object') return o[key];
  for (const v of Array.isArray(o) ? o : Object.values(o)) { const r = findKey(v, key, depth + 1); if (r) return r; }
  return null;
}

// ---------- 轉傳影片 ----------
async function proxyVideo(u, cors, req) {
  let target;
  try { target = new URL(u); } catch (e) { return json({ error: 'bad_url' }, 400, cors); }
  if (target.protocol !== 'https:' || !/(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(target.hostname)) return json({ error: 'host_not_allowed' }, 403, cors);
  const h = { 'User-Agent': UA, 'Referer': 'https://www.instagram.com/' };
  const range = req.headers.get('Range'); if (range) h.Range = range;
  const res = await fetch(target.toString(), { headers: h });
  const out = new Headers(cors);
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) { const v = res.headers.get(k); if (v) out.set(k, v); }
  out.set('Cache-Control', 'no-store');
  return new Response(res.body, { status: res.status, headers: out });
}
