// 最小可玩版視覺小說引擎：章節按需載入、選項分支、立繪 / CG / BGM、存檔、跳過、歷史
(() => {
'use strict';
const $ = s => document.querySelector(s);
const P = 'gal_';
// 場景編輯器的「從這一句試玩」：用真正的遊戲播放，但不會寫入存檔、已讀、結局等記錄
const PLAYTEST = new URLSearchParams(location.search).has('playtest');
const LS = {
  get(k, d) { try { const v = localStorage.getItem(P + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { if (PLAYTEST) return; try { localStorage.setItem(P + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { if (PLAYTEST) return; try { localStorage.removeItem(P + k); } catch (e) {} }
};
const clone = o => JSON.parse(JSON.stringify(o));
const DIR = { bg: 'assets/bg/', cg: 'assets/cg/', chars: 'assets/chars/', bgm: 'assets/bgm/', se: 'assets/se/', voice: 'assets/voice/', items: 'assets/items/' };
const SLOTS = 6;
// 在自己電腦上開遊戲時，常常直接覆蓋圖檔：載入素材一律向伺服器確認有沒有更新，避免一直看到瀏覽器快取的舊圖
const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
// 場景編輯器（tools/editor）會把遊戲嵌成預覽畫面並傳入要顯示的狀態，這個模式不播放任何聲音
const EDITOR = new URLSearchParams(location.search).has('editor');
const POS = ['left', 'center', 'right'];

let cfg, chars;
const cache = {};            // 章節 id -> {ops, labels}
let cur = null;              // 目前章節
let S = null;                // 遊戲狀態 {chapter, idx, flags, V, history}
let replayScene = null;       // 正在「回想場景」裡播放的場景名稱（null = 一般遊玩；回想中不寫自動存檔、不記結局）
let lastChoiceSave = null;   // 這一章最近一次出現選項時的存檔資料（結局後可以「回到上一個選項」）
let lastBlock = null;        // 最近一次停下來等玩家時的快照（存檔用）
let waiting = null;          // 'say' | 'choice' | 'banner' | null
let busy = false;
let typing = null;
let skipMode = false, holding = false, suppressClick = false;
let bannerCb = null;
let read = LS.get('read', {});
let muted = LS.get('mute', false);
const vol = Object.assign({ master: 0.8, bgm: 0.75, voice: 1, se: 1 }, LS.get('vol', {}));
// 閱讀速度（滑桿的格數）。預設格數的手感和原本一樣：每個字 30 毫秒
const TEXT_MS = [80, 60, 45, 30, 20, 12, 0];                 // 0 = 瞬間顯示
const AUTO_RATE = [2, 1.6, 1.25, 1, 0.8, 0.6, 0.45];         // 自動播放停留時間的倍率
const prefs = Object.assign({ text: 3, auto: 3 }, LS.get('prefs', {}));
let autoMode = false, autoKey = '', autoAt = 0;

// @cg 檔名 up|down|left|right [秒數]：CG 放大一點點（多出可以移動的邊），再慢慢上下 / 左右移動（鏡頭運鏡）。
// up = 鏡頭從下往上、down = 從上往下、right = 從左往右、left = 從右往左；秒數預設 8
const cgFxOf = a => { const dir = a.slice(1).find(x => /^(up|down|left|right)$/.test(x)); return dir ? { dir, sec: Number(a.slice(1).find(x => /^\d/.test(x))) || 8, pic: a.includes('pic') } : null; };
const blankV = () => ({ bg: null, cg: null, cgFx: null, pic: null, bgm: null, gauge: null, loops: [], spr: { left: null, center: null, right: null } });

// ---------- 載入與解析 ----------
async function getJSON(url) { const r = await fetch(url, { cache: 'no-cache' }); if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); }

async function loadChapter(id) {
  if (cache[id]) return cache[id];
  const r = await fetch(`chapters/${id}.txt`, { cache: 'no-cache' });
  if (!r.ok) throw new Error('找不到章節 ' + id);
  cache[id] = parse(await r.text());
  return cache[id];
}

// 指令裡的檔名可以含空白、括號（下載來的音效常常這樣）：@se My Rain (Free).wav loop
// 做法：把檔名後面的「選項」（loop、秒數、cut、left…）拿掉，剩下的就是檔名，空白與括號轉成網址用的 %20 %28 %29，
// 之後所有地方都當一個沒有空白的檔名使用
const FILE_OPT = { bg: /^(fade|cut|black)$/, cg: /^(up|down|left|right|pic|\d+(\.\d+)?)$/, pic: /^(left|center|right|above|push)$/, bgm: /^\d+(\.\d+)?$/, se: /^(loop|\d+(\.\d+)?)$/, voice: /^$/ };
const encName = s => s.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
function normArg(cmd, arg) {
  if (!(cmd in FILE_OPT) || !arg) return arg;
  const toks = arg.split(/\s+/);
  if (cmd === 'se' && toks[0] === 'off') {                       // @se off [檔名] [秒數]
    let end = toks.length; while (end > 1 && /^\d+(\.\d+)?$/.test(toks[end - 1])) end--;
    const name = toks.slice(1, end).join(' ');
    return ['off', ...(name ? [encName(name)] : []), ...toks.slice(end)].join(' ');
  }
  if (toks[0] === 'off') return arg;                              // @cg off、@pic off、@bgm off [秒數]、@voice off
  let end = toks.length;
  while (end > 1 && FILE_OPT[cmd].test(toks[end - 1])) end--;
  return [encName(toks.slice(0, end).join(' ')), ...toks.slice(end)].join(' ');
}

function parse(text) {
  const ops = [], labels = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (line[0] === '*') { labels[line.slice(1).trim()] = ops.length; continue; }
    if (line[0] === '@') {
      const m = line.match(/^@(\w+)\s*(.*)$/);
      if (!m) continue;
      const cmd = m[1], arg = normArg(m[1], m[2].trim()), li = i;
      if (cmd === 'choice') {
        const opts = [];
        while (++i < lines.length) {
          const l = lines[i].trim();
          if (l.startsWith('@endchoice')) break;
          const o = l.match(/^-\s*(.+?)\s*->\s*(\S+)$/);
          if (o) opts.push({ text: o[1], target: o[2] });
        }
        ops.push({ t: 'choice', opts, line: li });
      } else ops.push({ t: cmd, arg, line: li });
      continue;
    }
    const d = line.match(/^([^：:]{1,30})[：:]\s*(.*)$/);
    if (d) {
      const key = Object.keys(chars).find(k => k === d[1] || chars[k].name === d[1]);
      if (key) { ops.push({ t: 'say', who: key, text: d[2], line: i }); continue; }
    }
    ops.push({ t: 'say', who: null, text: line, line: i });
  }
  return { ops, labels };
}

function assetOf(op) {
  const a = (op.arg || '').split(/\s+/);
  if (op.t === 'bg' && a[0] && a[0] !== 'off') return DIR.bg + a[0];
  if ((op.t === 'cg' || op.t === 'pic') && a[0] && a[0] !== 'off') return DIR.cg + a[0];
  if (op.t === 'bgm' && a[0] && a[0] !== 'off') return DIR.bgm + a[0];
  if (op.t === 'se' && a[0] && a[0] !== 'off') return DIR.se + a[0];
  if (op.t === 'voice' && a[0] && a[0] !== 'off') return DIR.voice + a[0];
  if (op.t === 'show' && chars[a[0]] && chars[a[0]].sprites[a[1]]) return DIR.chars + chars[a[0]].sprites[a[1]];
  return null;
}
// 章節用到的素材；from / count 可只取某一段（例如開頭的 30 個指令）
function assetsOf(ch, from = 0, count = Infinity) {
  const list = [];
  for (const op of ch.ops.slice(from, from + count)) { const u = assetOf(op); if (u) list.push(u); }
  return [...new Set(list)];
}
// 存檔 / 場景目前畫面上的素材
function assetsOfV(V) {
  const l = [];
  if (V.bg) l.push(DIR.bg + V.bg);
  if (V.cg) l.push(DIR.cg + V.cg);
  if (V.pic) { l.push(DIR.cg + V.pic.name); if (V.pic.prev) l.push(DIR.cg + V.pic.prev); }
  if (V.bgm) l.push(DIR.bgm + V.bgm);
  (V.loops || []).forEach(n => l.push(DIR.se + n));
  for (const p of POS) { const sp = V.spr && V.spr[p]; if (sp && chars[sp.c] && chars[sp.c].sprites[sp.e]) l.push(DIR.chars + chars[sp.c].sprites[sp.e]); }
  return l;
}

// ---------- 素材載入（含進度）----------
// 每個檔案只下載一次（結果進瀏覽器快取，之後 <img> / <audio> 直接用）；失敗不會卡住遊戲
const assetJobs = new Map();
function loadAsset(url) {
  let j = assetJobs.get(url);
  if (j) return j;
  j = { loaded: 0, total: 0, done: false };
  j.promise = (async () => {
    try {
      const r = await fetch(url, LOCAL ? { cache: 'no-cache' } : undefined);
      if (!r.ok) throw new Error(r.status);
      j.total = Number(r.headers.get('content-length')) || 0;
      if (r.body && r.body.getReader) {
        const rd = r.body.getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; j.loaded += value.length; }
      } else await r.arrayBuffer();
    } catch (e) { console.warn('素材載入失敗：', url); }
    j.done = true;
  })();
  assetJobs.set(url, j);
  return j;
}
// 整體進度：已知各檔大小時按「位元組」計算（大檔案佔比較多，進度才平順）；還不知道大小時退回按檔案數
function overallProgress(jobs) {
  if (!jobs.length) return 1;
  const known = jobs.every(j => j.done || j.total);
  if (known) {
    let got = 0, all = 0;
    for (const j of jobs) { const t = Math.max(j.total, j.loaded, 1); all += t; got += j.done ? t : Math.min(j.loaded, t * 0.99); }
    return got / all;
  }
  return jobs.reduce((n, j) => n + (j.done ? 1 : 0), 0) / jobs.length;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const loadingEl = $('#loading');
function showLoading(label) {
  if (!loadingEl) return;
  $('#loading-label').textContent = label || '載入中';
  $('#loading-bar').style.width = '0%'; $('#loading-pct').textContent = '0%';
  loadingEl.style.display = 'flex'; loadingEl.style.opacity = 1;
}
function setLoading(f) {
  if (!loadingEl) return;
  const pct = Math.round(Math.max(0, Math.min(1, f)) * 100);
  $('#loading-bar').style.width = pct + '%'; $('#loading-pct').textContent = pct + '%';
}
async function hideLoading() {
  if (!loadingEl) return;
  loadingEl.style.opacity = 0;
  await sleep(350);
  loadingEl.style.display = 'none';
}
// 等這批素材載完。很快載完就不顯示進度條；超過 250ms 才跳出（immediate 則一開始就顯示）。最多等 25 秒，不會卡死。
async function withLoading(urls, label, immediate) {
  const jobs = [...new Set(urls)].map(loadAsset);
  if (!immediate && jobs.every(j => j.done)) return;
  let shown = !!immediate;
  if (shown) showLoading(label);
  const t = shown ? null : setTimeout(() => { shown = true; showLoading(label); }, 250);
  const tick = setInterval(() => { if (shown) setLoading(overallProgress(jobs)); }, 80);
  await Promise.race([Promise.all(jobs.map(j => j.promise)), sleep(25000)]);
  clearTimeout(t); clearInterval(tick);
  if (shown) { setLoading(1); await sleep(180); if (!immediate) await hideLoading(); }
}

// 背景預載整章素材（不阻擋遊戲）
const preloaded = new Set();
async function preload(id) {
  if (!id || preloaded.has(id)) return;
  preloaded.add(id);
  try { assetsOf(await loadChapter(id)).forEach(loadAsset); } catch (e) {}
}
const chapterIds = () => cfg.chapters.map(c => c.id);
const nextChapterId = id => chapterIds()[chapterIds().indexOf(id) + 1] || null;
const chapterTitle = id => (cfg.chapters.find(c => c.id === id) || {}).title || id;

// ---------- 視覺 ----------
const el = { bg: $('#bg'), cg: $('#cg'), name: $('#name'), text: $('#text'), box: $('#textbox'), mark: $('#next-mark'),
  menubar: $('#menubar'), choices: $('#choices'), banner: $('#banner'), ctitle: $('#chapter-title'), marquee: $('#marquee'),
  title: $('#title-screen'), panel: $('#panel'), pbody: $('#panel-body'), ptitle: $('#panel-title'),
  spr: { left: $('#spr-left'), center: $('#spr-center'), right: $('#spr-right') } };

// 背景切換：mode = 'cut'（直接切）| 'fade'（交叉淡化，預設）。第一次出現、讀檔、編輯器預覽一律直接切
function setBg(n, mode) {
  const prev = S.V.bg;
  S.V.bg = n; unlockBg(n);                                    // 看過的背景會記錄起來（小房間可以選）
  const url = n ? `url(${DIR.bg + n})` : '';
  if (mode !== 'fade' || EDITOR || !prev || prev === n) { el.bg.style.backgroundImage = url; return; }
  // 舊背景複製一份蓋在上面淡出，新背景在下面（等新圖載入完再開始，避免閃一下）
  const ghost = document.createElement('div');
  ghost.className = 'layer bgghost';
  ghost.style.backgroundImage = el.bg.style.backgroundImage; ghost.style.opacity = 1;
  el.bg.after(ghost);
  void ghost.offsetWidth;
  el.bg.style.backgroundImage = url;
  (n ? whenLoaded(DIR.bg + n, 700) : Promise.resolve()).then(() => {
    ghost.style.opacity = 0;
    setTimeout(() => ghost.remove(), 650);
  });
}
const whenLoaded = (src, ms) => new Promise(res => { const im = new Image(); const done = () => res(); im.onload = im.onerror = done; im.src = src; setTimeout(done, ms); });
// 變黑再亮：先淡出到全黑，換背景，再亮起來（這段時間不能點擊，約 1 秒）
function bgThroughBlack(n) {
  busy = true; waiting = null;
  const fx = $('#fx');
  fx.style.transition = 'opacity .4s'; fx.style.opacity = 1;
  const loaded = whenLoaded(DIR.bg + n, 1500);
  setTimeout(async () => {
    await loaded;
    setBg(n, 'cut');
    setTimeout(() => {
      fx.style.opacity = 0;
      setTimeout(() => { busy = false; run(); }, 420);
    }, 120);
  }, 420);
}
// 運鏡的路線：圖片照「移動方向的那一邊」鋪滿畫面（至少多出 1.2 倍的距離可以移動），從圖片的一端一路移到另一端。
// 例如 up = 從圖片最底下開始往上移，但不會移到最上面；right = 從最左邊開始往右移，但不會移到最右邊
function cgPlan(iw, ih, dir) {
  const W = 1216, H = 832, vert = dir === 'up' || dir === 'down';
  const c = vert ? Math.max(W / iw, 1.2 * H / ih) : Math.max(H / ih, 1.2 * W / iw);
  const t = 60;                                          // 只走全程的 60%：起點貼著圖片邊緣，終點停在離另一端還有 40% 的地方
  const [a, b] = { up: ['50% 100%', `50% ${100 - t}%`], down: ['50% 0%', `50% ${t}%`], right: ['0% 50%', `${t}% 50%`], left: ['100% 50%', `${100 - t}% 50%`] }[dir];
  return { size: `${iw * c}px ${ih * c}px`, from: a, to: b, vert, w: iw * c, h: ih * c, endPct: Number(b.split(' ')[1].replace('%', '')) };   // vert / w / h / endPct：上下移動結束後縮成直式 CG 要用
}
// 加上 pic（@cg 檔名 up 8 pic）：只移一次，停下來後縮成置中的直式 CG；移動中點一下畫面就直接變直式
let cgSettle = null;    // 正在移動中的 pic 運鏡：呼叫它 = 立刻變成直式
// fade = 換圖時要不要漸變：舊的 CG 複製一份蓋在上面淡出（和換背景一樣），新的在下面；原本沒有 CG（或 @cg off 剛淡完）就是新的從透明淡入。
// 讀檔、編輯器預覽、快進都不傳 fade，直接換
function setCg(n, fx, fade) {
  S.V.cg = n; S.V.cgFx = n && fx ? fx : null;
  const cs = getComputedStyle(el.cg), op = Number(cs.opacity), prev = el.cg._img;
  let ghost = null;
  if (fade && !EDITOR && n && prev && prev !== n && op > 0.05) {
    ghost = document.createElement('div'); ghost.className = 'layer bgghost';
    ghost.style.backgroundImage = el.cg.style.backgroundImage; ghost.style.backgroundSize = cs.backgroundSize; ghost.style.backgroundPosition = cs.backgroundPosition;
    ghost.style.backgroundRepeat = cs.backgroundRepeat; ghost.style.backgroundColor = cs.backgroundColor;
    ghost.style.opacity = op; el.cg.after(ghost);
  }
  el.cg._img = n || prev;
  el.cg.getAnimations().forEach(an => { if (!(an instanceof CSSTransition)) an.cancel(); });   // 只停運鏡，保留淡入淡出
  cgSettle = null;
  if (n) {
    Object.assign(el.cg.style, { backgroundSize: '', backgroundPosition: '', backgroundRepeat: '', backgroundColor: '' });   // 收起時不重設，淡出中才不會突然跳回鋪滿
    if (fade && !EDITOR && !ghost && op <= 0.05) { el.cg.style.opacity = 0; void el.cg.offsetWidth; }   // 從無到有：從透明淡入
    el.cg.style.backgroundImage = `url(${DIR.cg + n})`; el.cg.style.opacity = 1;
  } else el.cg.style.opacity = 0;
  if (ghost) {
    void ghost.offsetWidth; ghost.style.opacity = 0;
    setTimeout(() => ghost.remove(), 650);
  }
  const tok = el.cg._tok = {};
  if (n && fx) {                                              // 運鏡：要先知道圖的長寬，才算得出從哪一端移到哪一端
    const im = new Image();
    im.onload = () => {
      if (el.cg._tok !== tok) return;                         // 已經換成別張 / 收起了
      const p = cgPlan(im.naturalWidth, im.naturalHeight, fx.dir);
      el.cg.style.backgroundSize = p.size;
      if (fx.pic) {
        const k = Math.min(1216 / im.naturalWidth, 832 / im.naturalHeight);
        const end = { backgroundSize: `${im.naturalWidth * k}px ${im.naturalHeight * k}px`, backgroundPosition: '50% 50%', backgroundColor: 'rgba(0,0,0,.6)' };
        const show = () => Object.assign(el.cg.style, end, { backgroundRepeat: 'no-repeat' });
        if (EDITOR || !fade) { show(); return; }                  // 讀檔、快進、編輯器預覽：直接是直式
        el.cg.style.backgroundRepeat = 'no-repeat';
        const pan = el.cg.animate([{ backgroundPosition: p.from }, { backgroundPosition: p.to }], { duration: fx.sec * 1000, easing: 'linear', fill: 'forwards' });
        // smooth = 移動走完：先淡出，再淡入直式圖；點一下（smooth = false）= 直接切換
        let out = null;
        const swap = () => { cgSettle = null; pan.cancel(); if (out) out.cancel(); show(); };
        const settle = smooth => {
          if (!smooth) { swap(); return; }
          out = el.cg.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 600, easing: 'ease-in', fill: 'forwards' });
          out.onfinish = () => { if (el.cg._tok !== tok) return; swap(); el.cg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 700, easing: 'ease-out' }); };
        };
        pan.onfinish = () => { if (el.cg._tok === tok) settle(true); };
        cgSettle = () => settle(false);
        return;
      }
      if (EDITOR) { el.cg.style.backgroundPosition = p.from; return; }   // 編輯器左側點選：只顯示放大後的樣子（起點），不跟著移動
      const an = el.cg.animate([{ backgroundPosition: p.from }, { backgroundPosition: p.to }], { duration: fx.sec * 1000, easing: 'linear', direction: 'alternate', iterations: Infinity });   // 來回重複移動，直到換圖 / @cg off
    };
    im.src = DIR.cg + n;
  }
}
// 立繪：同一位置換成另一張圖（換表情、換角色）時，用和「出現」一樣的淡入：
// 舊圖留在原處淡出，新圖同時淡入（交叉淡化），不再瞬間跳換。instant = 讀檔 / 預覽用，直接換不做動畫
// 有立繪在畫面上時，背景加高斯模糊（CSS 的 .spr-on）；立繪全部消失就還原
function syncBgBlur() { $('#stage').classList.toggle('spr-on', POS.some(p => S.V.spr[p])); }
function setSpr(pos, c, e, instant) {
  S.V.spr[pos] = c ? { c, e } : null;
  syncBgBlur();
  const img = el.spr[pos];
  if (!(c && chars[c] && chars[c].sprites[e])) { img.style.opacity = 0; return; }
  const src = DIR.chars + chars[c].sprites[e];
  const shown = img.style.opacity === '1' && img.getAttribute('src');
  if (shown === src) return;                                  // 同一張，不用動
  if (instant || !shown) { img.src = src; img.style.opacity = 1; return; }   // 第一次出現：維持原本的淡入
  // 交叉淡化：複製一份舊圖放在後面淡出，新圖從透明開始淡入（等圖片解碼完再開始，避免閃一下）
  if (img._ghost) img._ghost.remove();
  const ghost = img.cloneNode(false);
  ghost.removeAttribute('id'); ghost.style.opacity = 1;
  img.parentNode.insertBefore(ghost, img);
  void ghost.offsetWidth;                                    // 先讓舊圖以 opacity:1 畫出來，之後改成 0 才會有淡出動畫
  img._ghost = ghost;
  const tok = img._tok = (img._tok || 0) + 1;
  img.style.transition = 'none'; img.style.opacity = 0; img.src = src;
  const go = () => {
    if (img._tok !== tok) return;
    void img.offsetWidth;                                    // 讓瀏覽器先套用 opacity:0，再開始淡入
    img.style.transition = ''; img.style.opacity = 1; ghost.style.opacity = 0;
    setTimeout(() => { if (img._ghost === ghost) img._ghost = null; ghost.remove(); }, 450);
  };
  // 等新圖載入完再開始淡入；用 load 事件加逾時保底（不要用 decode()：分頁在背景時它可能一直不回，立繪就永遠不出現）
  let started = false;
  const start = () => { if (!started) { started = true; go(); } };
  if (img.complete && img.naturalWidth) start();
  else { img.onload = img.onerror = start; setTimeout(start, 700); }
}
// @pic 的選項 → 畫面狀態；push = 原本的直式 CG 往左移，新的從右下角往上滑入（cur 是目前畫面上的 pic）
function picState(a, cur) {
  if (a[0] === 'off') {           // @pic off = 全部收起；@pic off left / right = 只刪那一邊的，剩下那張移到中間
    if (!cur || !cur.prev || !/^(left|right)$/.test(a[1] || '')) return null;
    return { name: a[1] === 'left' ? cur.name : cur.prev, pos: 'center', above: cur.above, prev: null };
  }
  const push = a.includes('push');
  const pos = a.slice(1).find(x => /^(left|center|right)$/.test(x)) || (push ? 'right' : 'center');
  return { name: a[0], pos, above: a.includes('above'), prev: push && cur ? cur.name : null };
}
// 直式插圖：pos = center | left | right，opts 含 'above' 時縮放在對話框上方的區域內
// st.prev 有值 = push 狀態：舊圖在左、新圖在右；anim 為 true 時播放「舊圖左移、新圖從下滑入」
function setPic(st, anim) {
  const box = $('#pic'), img = $('#pic-img'), prev = $('#pic-prev');
  S.V.pic = st ? { name: st.name, pos: st.pos || 'center', above: !!st.above, prev: st.prev || null } : null;
  if (!st) { box.classList.remove('on'); return; }
  img.src = DIR.cg + st.name;
  if (st.prev) prev.src = DIR.cg + st.prev;
  box.className = 'on ' + (st.pos || 'center') + (st.above ? ' above' : '') + (st.prev ? ' push' : '');
  if (st.prev && anim) { void box.offsetWidth; box.classList.add('anim'); }   // 先移掉再加上，動畫才會重播
}
// 兩張並排時刪掉其中一張：剩下那張從原本的位置滑到中間
function settlePic(side) {
  const cur = S.V.pic, box = $('#pic'), img = $('#pic-img');
  const keepPrev = side === 'right';                       // 刪右邊 → 留左邊（舊圖）
  const r0 = (keepPrev ? $('#pic-prev') : img).getBoundingClientRect();
  setPic(picState(['off', side], cur));
  const go = () => {
    const k = box.getBoundingClientRect().width / box.offsetWidth || 1, dx = (r0.left - img.getBoundingClientRect().left) / k;
    if (dx) img.animate([{ transform: `translateX(calc(-50% + ${dx}px))` }, { transform: 'translateX(-50%)' }], { duration: 500, easing: 'ease-out' });
  };
  if (img.complete && img.naturalWidth) go(); else img.onload = go;
}
function applyV(V) {
  setBg(V.bg, 'cut'); setCg(V.cg, V.cgFx);
  setPic(V.pic);
  for (const p of POS) setSpr(p, V.spr[p] && V.spr[p].c, V.spr[p] && V.spr[p].e, true);
  setBgm(V.bgm);
  S.V.gauge = V.gauge || null; syncGauge();
  S.V.loops = [...(V.loops || [])];
  syncLoops(S.V.loops);
}

// ---------- 音訊 ----------
// 音量改用 Web Audio 的 GainNode 控制：iOS Safari 會忽略 <audio>.volume，只有 GainNode 才調得動。
// 瀏覽器要求先有使用者操作才能啟動音訊，所以在第一次點擊 / 按鍵時才建立。
const bgmEl = new Audio(); bgmEl.loop = true;
const voiceEl = new Audio();
let fadeT = null;
let actx = null, bgmGain = null, voiceGain = null, seGain = null;
const targetVol = () => (muted ? 0 : vol.master * vol.bgm);
const voiceVol = () => (muted ? 0 : vol.master * vol.voice);
const seVol = () => (muted ? 0 : vol.master * vol.se * 0.9);

function initAudio() {
  if (actx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    actx = new AC();
    const mk = el => { const g = actx.createGain(); actx.createMediaElementSource(el).connect(g); g.connect(actx.destination); return g; };
    bgmGain = mk(bgmEl); voiceGain = mk(voiceEl);
    seGain = actx.createGain(); seGain.connect(actx.destination);
    bgmEl.volume = voiceEl.volume = 1;
    bgmGain.gain.value = bgmEl._lvl || 0;
    applyVolumes();
  } catch (e) { actx = null; bgmGain = voiceGain = seGain = null; }
}
function resumeAudio() {
  initAudio();
  loadHoverSe();
  if (actx && actx.state === 'suspended') actx.resume();
  // 瀏覽器擋掉自動播放時（例如一進網頁的標題音樂），第一次操作後補播
  if (wantBgm && bgmEl.paused) setBgm(wantBgm);
  seLoops.forEach(l => { if (l.el.paused) l.el.play().catch(() => {}); });
}
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, resumeAudio, true));

const getBgmLevel = () => (bgmGain ? bgmGain.gain.value : bgmEl.volume);
function setBgmLevel(v) { bgmEl._lvl = v; if (bgmGain) bgmGain.gain.value = v; else bgmEl.volume = v; }
function applyVolumes() {
  setBgmLevel(targetVol());
  if (typeof applyLoopVolumes === 'function') applyLoopVolumes();
  if (seGain) seGain.gain.value = seVol();
  if (voiceGain) voiceGain.gain.value = voiceVol(); else voiceEl.volume = voiceVol();
}
function playVoice(n) {
  if (EDITOR) return;
  voiceEl.pause(); if (!n || n === 'off') return;
  voiceEl.src = DIR.voice + n;
  if (voiceGain) voiceGain.gain.value = voiceVol(); else voiceEl.volume = voiceVol();
  voiceEl.play().catch(() => {});
}
let wantBgm = null;
// 以「時間」為準的音量漸變：從目前音量線性變到 to，花 ms 毫秒；中途有新的漸變會取代舊的
let fadeTok = 0;
function fadeBgm(to, ms, done) {
  const tok = ++fadeTok;
  clearInterval(fadeT);
  const from = getBgmLevel(), t0 = performance.now();
  if (ms <= 0 || from === to) { setBgmLevel(to); if (done) done(); return; }
  const id = fadeT = setInterval(() => {
    if (tok !== fadeTok) { clearInterval(id); return; }
    const k = Math.min(1, (performance.now() - t0) / ms);
    setBgmLevel(from + (to - from) * k);
    if (k >= 1) { clearInterval(id); if (done) done(); }
  }, 30);
}
// sec = 漸變秒數（劇情裡 @bgm 檔名 秒數 / @bgm off 秒數）；沒指定時：停止 1.5 秒淡出、換歌 1 秒淡出再 1.2 秒淡入。快進時縮短
function setBgm(n, sec) {
  if (EDITOR) return;
  wantBgm = n;
  if (S) S.V.bgm = n;
  const src = n ? new URL(DIR.bgm + n, location.href).href : null;
  const quick = holding || skipMode;
  const custom = typeof sec === 'number' && isFinite(sec) && sec >= 0;
  const outMs = quick ? 200 : custom ? sec * 1000 : (n ? 1000 : 1500);
  const inMs = quick ? 200 : custom ? sec * 1000 : 1200;
  if (n && bgmEl.src === src && !bgmEl.paused) { fadeBgm(targetVol(), 250); return; }   // 同一首：只調音量
  const start = () => {
    if (!n) { bgmEl.pause(); return; }
    bgmEl.src = src; setBgmLevel(0);
    const p = bgmEl.play(); if (p) p.catch(() => {});
    fadeBgm(targetVol(), inMs);
  };
  if (bgmEl.paused || !bgmEl.src) { start(); return; }
  fadeBgm(0, outMs, start);                                    // 先淡出目前這首，淡到 0 才停止 / 換歌
}
// ---------- 按鈕的滑鼠移入音效 ----------
// 音效檔預設 assets/se/ui_hover.wav；在 chapters/index.json 加 "uiHoverSe": "檔名" 可換成別的，填 null 則關閉。
// 用 Web Audio 解碼一次後重複播放（很輕量）；音量跟著「全部音量」與靜音；觸控裝置沒有「移入」所以不播；瀏覽器規定要玩家點過畫面一次才發得出聲音
let hoverBuf = null, hoverLoading = false, hoverLast = 0;
async function loadHoverSe() {
  if (hoverBuf || hoverLoading || !actx || EDITOR) return;
  const name = cfg && cfg.uiHoverSe !== undefined ? cfg.uiHoverSe : 'ui_hover.wav';
  if (!name) return;
  hoverLoading = true;
  try {
    const r = await fetch(DIR.se + name);
    if (!r.ok) throw new Error(r.status);
    hoverBuf = await actx.decodeAudioData(await r.arrayBuffer());
  } catch (e) { console.warn('找不到按鈕音效：', name); }
  hoverLoading = false;
}
function playHover() {
  const now = performance.now();
  if (EDITOR || muted || now - hoverLast < 70) return;      // 太密集時略過，避免嘰嘰嘰一串
  if (!hoverBuf) { loadHoverSe(); return; }
  if (!actx || actx.state !== 'running') return;
  hoverLast = now;
  const src = actx.createBufferSource(), g = actx.createGain();
  src.buffer = hoverBuf; g.gain.value = vol.master * vol.se * 0.45;
  src.connect(g); g.connect(actx.destination);
  src.start();
}
document.addEventListener('pointerover', e => {
  if (e.pointerType === 'touch') return;
  const b = e.target.closest && e.target.closest('button');
  if (!b || b.disabled || (e.relatedTarget && b.contains(e.relatedTarget))) return;
  playHover();
});

// ---------- 循環音效（環境音）----------
// @se 檔名 loop [秒數]  開始不斷重複播放（和 BGM 同時、可以同時有好幾條）；@se off [檔名] [秒數]  淡出並停止。
// 循環音效是畫面狀態的一部分：存檔、讀檔會一起還原，換章節也不會中斷，直到你寫 @se off
const seLoops = new Map();                       // 檔名 → { el, gain, level, timer, stopping }
const loopVol = l => seVol() * l.level;
function applyLoopVolumes() {
  seLoops.forEach(l => { if (l.gain) l.gain.gain.value = loopVol(l); else l.el.volume = Math.min(1, loopVol(l)); });
}
function fadeLoop(name, to, ms, done) {
  const l = seLoops.get(name);
  if (!l) return;
  clearInterval(l.timer);
  const from = l.level, t0 = performance.now();
  if (ms <= 0 || from === to) { l.level = to; applyLoopVolumes(); if (done) done(); return; }
  l.timer = setInterval(() => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    l.level = from + (to - from) * k; applyLoopVolumes();
    if (k >= 1) { clearInterval(l.timer); if (done) done(); }
  }, 30);
}
function startSeLoop(name, sec) {
  if (EDITOR || !name) return;
  const ms = holding || skipMode ? 150 : sec != null ? sec * 1000 : 800;
  const old = seLoops.get(name);
  if (old) { old.stopping = false; if (old.el.paused) old.el.play().catch(() => {}); fadeLoop(name, 1, ms); return; }   // 已經在播（或正在淡出）：拉回正常音量
  const el = new Audio(DIR.se + name); el.loop = true;
  const l = { el, gain: null, level: 0, timer: null, stopping: false };
  if (actx) { try { const g = actx.createGain(); g.gain.value = 0; actx.createMediaElementSource(el).connect(g); g.connect(actx.destination); l.gain = g; } catch (e) { l.gain = null; } }
  if (!l.gain) el.volume = 0;
  seLoops.set(name, l);
  el.play().catch(() => {});                      // 被瀏覽器擋住時，玩家第一次操作後會補播（resumeAudio）
  fadeLoop(name, 1, ms);
}
// name 不給 = 停止全部循環音效
function stopSeLoop(name, sec) {
  const ms = holding || skipMode ? 150 : sec != null ? sec * 1000 : 1000;
  (name ? [name] : [...seLoops.keys()]).forEach(n => {
    const l = seLoops.get(n);
    if (!l) return;
    l.stopping = true;
    fadeLoop(n, 0, ms, () => { if (l.stopping) { l.el.pause(); seLoops.delete(n); } });
  });
}
// 讓正在播的循環音效和「這個畫面狀態」一致（讀檔、換位置時用）
function syncLoops(wanted) {
  [...seLoops.keys()].filter(n => !wanted.includes(n)).forEach(n => stopSeLoop(n, 0.3));
  wanted.forEach(n => startSeLoop(n, 0.3));
}

// 一次性音效：記下「正在播放」的，之後可以用 @se off 檔名 提前停止（淡出）
const seOnce = new Set();                       // { name, el, gain, level, timer }
function playSe(n) {
  if (EDITOR) return;
  const a = new Audio(DIR.se + n);
  const rec = { name: n, el: a, gain: null, level: 1, timer: null };
  if (actx && seGain) {
    try { const g = actx.createGain(); actx.createMediaElementSource(a).connect(g); g.connect(seGain); seGain.gain.value = seVol(); rec.gain = g; }
    catch (e) { a.volume = seVol(); }
  } else a.volume = seVol();
  seOnce.add(rec);
  a.onended = () => { clearInterval(rec.timer); seOnce.delete(rec); };
  a.play().catch(() => {});
}
// name 不給 = 停止全部正在播放的一次性音效；ms 毫秒淡出（0 = 立刻停）
function stopSeOnce(name, ms) {
  [...seOnce].filter(r => !name || r.name === name).forEach(r => {
    clearInterval(r.timer);
    const done = () => { clearInterval(r.timer); r.el.pause(); seOnce.delete(r); };
    if (ms <= 0) { done(); return; }
    const from = r.level, t0 = performance.now();
    r.timer = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      r.level = from * (1 - k);
      if (r.gain) r.gain.gain.value = r.level; else r.el.volume = Math.min(1, seVol() * r.level);
      if (k >= 1) done();
    }, 30);
  });
}
function setMute(m) {
  muted = m; LS.set('mute', m);
  applyVolumes();
  $('#btn-mute').textContent = (m ? '🔇 音樂 關' : '🔊 音樂 開');
  if (!m && wantBgm && bgmEl.paused) setBgm(wantBgm);
}

// ---------- 執行流程 ----------
function run() {
  voiceEl.pause();
  while (true) {
    const op = cur.ops[S.idx];
    if (!op) { chapterEnd(); return; }
    S.idx++;
    if (exec(op)) return;
  }
}

// 計量表：@gauge 旗標名 標籤 → 右側顯示該旗標（0～100）；@gauge off 收起來。數值用 @set 增減
function syncGauge() {
  const g = S && S.V.gauge, box = $('#gauge');
  box.hidden = !g;
  $('#stage').classList.toggle('gauge-on', !!g);          // 有計量表時，選項排到左側
  if (!g) return;
  const v = Math.max(0, Math.min(100, Number(S.flags[g.flag]) || 0));
  $('#gauge-fill').style.height = v + '%';
  box.dataset.stage = v >= 95 ? 5 : v >= 75 ? 4 : v >= 55 ? 3 : v >= 35 ? 2 : 1;   // 數值越高眼皮越闔：1 = 全開，5 = 閉上（style.css）
  box.classList.toggle('low', v < 80); box.classList.toggle('near', v >= 75);   // 快滿了才閃
}

function snapshot() { lastBlock = { idx: S.idx - 1, V: clone(S.V), flags: clone(S.flags) }; autosave(); }

// 回傳 true 表示流程在此暫停（等玩家或非同步動作自行呼叫 run）
function exec(op) {
  const a = (op.arg || '').split(/\s+/);
  switch (op.t) {
    case 'say': showSay(op); return true;
    case 'choice': showChoice(op); return true;
    case 'title': showTitleCard(op.arg); return true;
    case 'marquee': showMarquee(op.arg); return true;       // @marquee 文字：警戒帶＋標題（換視角用）
    case 'bg': {
      const fast = holding || skipMode;                                  // 快進時不做轉場
      const name = a[0] === 'off' || !a[0] ? null : a[0];                 // @bg off = 關掉背景（沒有背景圖）
      if (a[1] === 'black' && !EDITOR && !fast && S.V.bg && name && name !== S.V.bg) { bgThroughBlack(name); return true; }
      setBg(name, a[1] === 'cut' || fast ? 'cut' : 'fade');
      break;
    }
    case 'cg': setCg(a[0] === 'off' ? null : a[0], cgFxOf(a), !(holding || skipMode)); unlockCg(a[0]); break;       // 看過的 CG 會記錄起來（鑑賞模式用）
    case 'pic':
      if (a[0] === 'off' && S.V.pic && S.V.pic.prev && /^(left|right)$/.test(a[1] || '')) settlePic(a[1]);
      else setPic(a[0] === 'off' ? null : picState(a, S.V.pic), true);
      unlockCg(a[0]); break;
    case 'bgm': setBgm(a[0] === 'off' ? null : a[0], a[1] !== undefined && a[1] !== '' && !isNaN(a[1]) ? Number(a[1]) : undefined); break;
    case 'se': {
      // @se 檔名            播放一次
      // @se 檔名 loop [秒]   循環播放，直到 @se off
      // @se off [檔名] [秒]  停止（不給檔名 = 全部循環音效）
      const num = x => (x !== undefined && x !== '' && !isNaN(x) ? Number(x) : undefined);
      if (!S.V.loops) S.V.loops = [];
      if (a[0] === 'off') {
        const nm = a.slice(1).find(x => x && isNaN(x)), sc = num(a.slice(1).find(x => x !== '' && !isNaN(x)));
        stopSeLoop(nm, sc);
        stopSeOnce(nm, holding || skipMode ? 100 : sc !== undefined ? sc * 1000 : 300);        // 一次性音效也一起停（預設 0.3 秒淡出）
        S.V.loops = nm ? S.V.loops.filter(x => x !== nm) : [];
      } else if (a[1] === 'loop') {
        startSeLoop(a[0], num(a[2]));
        if (!S.V.loops.includes(a[0])) S.V.loops.push(a[0]);
      } else playSe(a[0]);
      break;
    }
    case 'voice': playVoice(a[0]); break;
    case 'show': {
      const pos = a[2] || 'center';
      for (const p of POS) if (p !== pos && S.V.spr[p] && S.V.spr[p].c === a[0]) setSpr(p, null);
      setSpr(pos, a[0], a[1]); break;
    }
    case 'hide':
      for (const p of POS)
        if (a[0] === 'all' || p === a[0] || (S.V.spr[p] && S.V.spr[p].c === a[0])) setSpr(p, null);
      break;
    case 'gauge':
      S.V.gauge = a[0] && a[0] !== 'off' ? { flag: a[0], label: a[1] || a[0] } : null;
      syncGauge(); break;
    case 'set': {
      const m = op.arg.match(/^(\w+)\s*(\+=|-=|=)\s*(.+)$/);
      if (m) {
        const v = /^-?\d+(\.\d+)?$/.test(m[3]) ? Number(m[3]) : m[3];
        if (m[2] === '=') S.flags[m[1]] = v;
        else S.flags[m[1]] = (S.flags[m[1]] || 0) + (m[2] === '+=' ? v : -v);
        syncGauge();
        const g = S.V.gauge;                                             // 計量表正在顯示且數值增減：焦糖滴落音效
        if (g && g.flag === m[1] && m[2] !== '=' && !holding && !skipMode)
          playSe(`gauge/2_caramel_drop_${m[2] === '+=' ? 'up' : 'down'}.wav`);
      }
      break;
    }
    case 'if': {
      const m = op.arg.match(/^(\w+)\s*(==|!=|>=|<=|>|<)\s*(\S+)\s*->\s*(\S+)$/);
      if (m) {
        const l = S.flags[m[1]] === undefined ? 0 : S.flags[m[1]];
        const r = /^-?\d+(\.\d+)?$/.test(m[3]) ? Number(m[3]) : m[3];
        const ok = { '==': l == r, '!=': l != r, '>=': l >= r, '<=': l <= r, '>': l > r, '<': l < r }[m[2]];
        if (ok) return goto(m[4]);
      }
      break;
    }
    case 'jump': return goto(a[0]);
    case 'chapter': if (replayScene) { endReplay(); return true; } enterChapter(a[0], a[1]); return true;
    case 'ending': {
      if (replayScene) { endReplay(); return true; }
      if (lastChoiceSave && lastChoiceSave.chapter === S.chapter) { const es = LS.get('ending_saves', {}); es[op.arg] = lastChoiceSave; LS.set('ending_saves', es); }   // 結局一覽的「從分歧點重玩」用
      const list = LS.get('endings', []);
      if (!list.includes(op.arg)) { list.push(op.arg); LS.set('endings', list); }
      showBanner(`結局：${op.arg}`, '已解鎖，可在「鑑賞」查看　點擊繼續', () => run());
      return true;
    }
    case 'scene': {                                          // @scene 名稱 = 回想場景的起點（走到這裡就解鎖）；@scene end = 終點
      const nm = (op.arg || '').trim();
      if (nm === 'end') { if (replayScene) { endReplay(); return true; } }
      else if (nm && !replayScene) { const sc = LS.get('scenes', {}); sc[nm] = { chapter: S.chapter, flags: clone(S.flags), V: clone(S.V) }; LS.set('scenes', sc); }
      break;
    }
    case 'end':
      if (replayScene) { endReplay(); return true; }
      if (a[0] === 'card') {                                  // @end card 圖檔：對話框先消失，圖（assets/bg/）再緩緩淡入，點擊回標題
        [el.box, el.name, el.mark, el.choices].forEach(x => { x.style.display = 'none'; });
        const f = a.slice(1).join(' ');
        showBanner('', '點擊回到標題', toTitle, 'endcard');
        if (f) el.banner.style.backgroundImage = `url(${DIR.bg + encName(f)})`;
        el.banner.style.opacity = 0; void el.banner.offsetWidth; el.banner.style.opacity = 1;
      }
      else {
        showBanner('— 完 —', '感謝遊玩　點擊回到標題', toTitle);
        if (lastChoiceSave && lastChoiceSave.chapter === S.chapter) {               // 這一章裡有選項：讓玩家直接回到最近的分歧點重選
          const data = lastChoiceSave, b = document.createElement('button');
          b.className = 'banner-btn'; b.textContent = '↩ 回到上一個選項';
          b.onclick = e => { e.stopPropagation(); el.banner.style.display = 'none'; waiting = null; bannerCb = null; loadSave(null, data); };
          el.banner.appendChild(b);
        }
      }
      return true;
  }
  return false;
}

// 同章節內跳轉回傳 false（讓 run 繼續）；跨章節回傳 true（非同步載入後自行 run）
function goto(target) {
  if (target.includes('/')) { const [c, l] = target.split('/'); enterChapter(c, l); return true; }
  if (target in cur.labels) { S.idx = cur.labels[target]; return false; }
  console.warn('找不到標籤', target);
  return false;
}

async function enterChapter(id, label) {
  busy = true;
  try {
    cur = await loadChapter(id);
    if (lastChoiceSave && lastChoiceSave.chapter !== id) lastChoiceSave = null;
    S.chapter = id; S.idx = label && label in cur.labels ? cur.labels[label] : 0;
    const un = LS.get('unlocked', []);
    if (!un.includes(id)) { un.push(id); LS.set('unlocked', un); }
    // 先等「開頭 30 個指令」用到的素材；其餘在背景載入，下一章也提前預載
    await withLoading(assetsOf(cur, S.idx, 30), chapterTitle(id));
    preload(id); preload(nextChapterId(id));
  } catch (e) { busy = false; alert('載入章節失敗：' + e.message + '\n請用本機伺服器開啟（見 啟動遊戲.bat）。'); return; }
  busy = false;
  run();
}

function chapterEnd() {
  const n = nextChapterId(S.chapter);
  if (n) enterChapter(n);
  else showBanner('未完待續', '敬請期待下一章', toTitle);
}

// ---------- 文字與選項 ----------
function showSay(op) {
  el.choices.style.display = 'none';
  el.box.style.display = 'block';
  const c = op.who ? chars[op.who] : null;
  el.name.style.display = c ? 'block' : 'none';
  if (c) { el.name.textContent = c.name; el.name.style.color = c.color || '#fff'; }
  const key = S.chapter + ':' + (S.idx - 1);
  const last = S.history[S.history.length - 1];
  if (!(last && last.key === key)) {
    S.history.push({ key, name: c ? c.name : '', text: op.text });
    if (S.history.length > 80) S.history.shift();
  }
  const rk = S.chapter + ':' + opFp(op);                       // 已讀記錄用內容指紋，改劇情行數不會讓已讀標記錯位
  const wasRead = !!read[rk];
  if (!wasRead) { read[rk] = 1; LS.set('read', read); }
  waiting = 'say';
  snapshot();
  if (typing) clearInterval(typing.timer);
  el.mark.style.display = 'none';
  const ms = TEXT_MS[prefs.text];
  if (holding || (skipMode && wasRead) || ms === 0) {
    el.text.textContent = op.text; typing = null; el.mark.style.display = 'block'; return;
  }
  let i = 0;
  el.text.textContent = '';
  typing = { full: op.text, timer: setInterval(() => {
    el.text.textContent = op.text.slice(0, ++i);
    if (i >= op.text.length) finishTyping();
  }, ms) };
}
function finishTyping() {
  if (!typing) return;
  clearInterval(typing.timer);
  el.text.textContent = typing.full; typing = null; el.mark.style.display = 'block';
}

// 清醒值段落的選項很多，給一個展開 / 收起鈕；每次出現選項都先展開，玩家可以自己收起
function addFoldButton(n) {
  let choicesFolded = false;
  const b = document.createElement('button');
  b.className = 'choice-fold';
  const sync = () => {
    el.choices.classList.toggle('folded', choicesFolded);
    b.textContent = choicesFolded ? `▶ 行動（${n}）` : '▼ 收起行動';
  };
  b.onclick = e => { e.stopPropagation(); choicesFolded = !choicesFolded; sync(); };
  el.choices.appendChild(b); sync();
  const h = document.createElement('div'); h.className = 'choice-hint'; h.textContent = '選過的會變暗　全部完成後繼續';
  el.choices.appendChild(h);
}

function showChoice(op) {
  waiting = 'choice';
  snapshot();
  lastChoiceSave = clone(packSave());
  skipMode = false; syncSkipBtn(); setAuto(false);
  el.choices.innerHTML = ''; el.choices.classList.remove('folded'); el.choices.classList.toggle('dense', !!S.V.gauge && op.opts.length >= 8);
  if (S.V.gauge) addFoldButton(op.opts.length);
  op.opts.forEach(o => {
    const b = document.createElement('button');
    b.textContent = o.text;
    const key = `${S.chapter}:${op.line}:${o.text}`;          // 這一輪在「這一組選項」選過的會變暗（仍可再選）；記在旗標裡，跟著存檔走
    if ((S.flags._picked || []).includes(key)) b.classList.add('picked');
    b.onclick = e => {
      e.stopPropagation();
      if (!(S.flags._picked || []).includes(key)) S.flags._picked = [...(S.flags._picked || []), key];
      el.choices.style.display = 'none';
      S.history.push({ key: '', name: '選擇', text: o.text });
      waiting = null;
      if (!goto(o.target)) run();
    };
    el.choices.appendChild(b);
  });
  el.choices.style.display = 'flex';
}

function showTitleCard(text) {
  busy = true; waiting = null;
  el.box.style.display = 'none';
  el.ctitle.textContent = text; el.ctitle.style.display = 'flex';
  requestAnimationFrame(() => { el.ctitle.style.opacity = 1; });
  const quick = holding || skipMode;
  setTimeout(() => {
    el.ctitle.style.opacity = 0;
    setTimeout(() => { el.ctitle.style.display = 'none'; busy = false; run(); }, quick ? 50 : 600);
  }, quick ? 150 : 1800);
}

// 警戒帶的低頻警報音效（即時合成，不用音檔）：開場一記悶響＋低沉嗡鳴慢慢升高。回傳 stop()，提早結束時淡出
function marqueeSound() {
  if (EDITOR || muted) return () => {};
  initAudio();                                  // 試玩視窗、讀檔直接進來時還沒建立音訊，這裡補建
  if (!actx || !seGain) return () => {};
  let stopped = false, stopFn = () => {};
  const go = () => {
    if (stopped) return;
    try {
      seGain.gain.value = seVol();
      const t = actx.currentTime + 0.05, D = 4.6;
      const out = actx.createGain(); out.gain.value = 1; out.connect(seGain);
      const hit = actx.createOscillator(), hg = actx.createGain();
      hit.type = 'sine'; hit.frequency.setValueAtTime(106, t); hit.frequency.exponentialRampToValueAtTime(48, t + 0.08);
      hg.gain.setValueAtTime(0.0001, t); hg.gain.linearRampToValueAtTime(0.9, t + 0.01); hg.gain.linearRampToValueAtTime(0.0001, t + 0.9);
      hit.connect(hg).connect(out); hit.start(t); hit.stop(t + 1);
      const oscs = [hit];
      [55, 55.7].forEach(f => {
        const o = actx.createOscillator(), g = actx.createGain(), lp = actx.createBiquadFilter();
        o.type = 'sawtooth'; o.frequency.value = f; lp.type = 'lowpass'; lp.Q.value = 4;
        lp.frequency.setValueAtTime(120, t); lp.frequency.linearRampToValueAtTime(700, t + 3.6);
        g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.12, t + 1.2); g.gain.linearRampToValueAtTime(0.2, t + 3.4); g.gain.linearRampToValueAtTime(0.0001, t + D);
        o.connect(lp).connect(g).connect(out); o.start(t); o.stop(t + D + 0.1); oscs.push(o);
      });
      stopFn = () => {
        const n = actx.currentTime;
        out.gain.cancelScheduledValues(n); out.gain.setValueAtTime(out.gain.value, n); out.gain.linearRampToValueAtTime(0.0001, n + 0.25);
        oscs.forEach(o => { try { o.stop(n + 0.3); } catch (e) {} });
      };
    } catch (e) {}
  };
  // 音訊環境可能還是「暫停」狀態（瀏覽器要玩家操作過才放行）：等它真的恢復再排聲音，不然時間軸沒在走、聲音會被吃掉
  if (actx.state === 'running') go();
  else { try { actx.resume().then(go, () => {}); } catch (e) {} }
  return () => { stopped = true; stopFn(); };
}

// 換視角用的警戒帶動畫：上下兩條黃黑斜紋帶＋ POINT OF VIEW ＋ 標題；點一下可跳過，快轉時縮短
function showMarquee(text) {
  busy = true; waiting = null;
  el.box.style.display = 'none';
  const m = el.marquee;
  m.querySelector('.mq-t').textContent = text || '';
  const quick = holding || skipMode;
  const stopSnd = quick ? () => {} : marqueeSound();
  m.classList.remove('go'); void m.offsetWidth;
  m.style.display = 'block'; m.style.animationDuration = quick ? '.25s' : '';
  m.classList.add('go');
  let done = false;
  const end = ev => {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (done) return; done = true; clearTimeout(timer); m.removeEventListener('click', end); stopSnd();
    m.style.display = 'none'; m.classList.remove('go'); busy = false; run();
  };
  const timer = setTimeout(end, quick ? 300 : 4600);
  m.addEventListener('click', end);
}

function showBanner(big, small, cb, cls) {
  waiting = 'banner'; bannerCb = cb; skipMode = false; syncSkipBtn(); setAuto(false);
  el.banner.className = cls || ''; el.banner.style.backgroundImage = ''; el.banner.style.opacity = '';
  el.banner.innerHTML = `<div>${big}</div><small>${small}</small>`;
  el.banner.style.display = 'flex';
}
el.banner.onclick = () => {
  if (waiting !== 'banner') return;
  el.banner.style.display = 'none'; waiting = null;
  const cb = bannerCb; bannerCb = null; if (cb) cb();
};

// 隱藏對話框 / 選項，看完整的畫面（底下的眼睛鈕、滑鼠右鍵、H 鍵）；再按一次、點畫面或按空白鍵就恢復
let uiHidden = false;
function setUiHidden(v) { uiHidden = v; document.body.classList.toggle('hide-ui', v); $('#btn-hideui').classList.toggle('on', v); }
const inGame = () => !EDITOR && S && $('#ask').hidden && el.title.classList.contains('hidden') && el.panel.classList.contains('hidden') && galEl.root.hidden && galEl.viewer.hidden;
function advance() {
  if (busy || !S) return;
  if (waiting === 'say') {
    if (typing) finishTyping();
    else { waiting = null; run(); }
  }
}

// ---------- 輸入：點擊 / 長按快進 / 鍵盤 ----------
const stage = $('#stage');
const ignoreSel = 'button,#panel,#title-screen,#choices,#banner,#ask';
let pressT = null;
stage.addEventListener('pointerdown', e => {
  if (e.target.closest(ignoreSel)) return;
  pressT = setTimeout(() => { holding = true; suppressClick = true; }, 450);
});
const release = () => {
  clearTimeout(pressT);
  if (holding) { holding = false; setTimeout(() => { suppressClick = false; }, 50); }
};
['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => stage.addEventListener(ev, release));
stage.addEventListener('contextmenu', e => { if (inGame()) { e.preventDefault(); setUiHidden(!uiHidden); } });
stage.addEventListener('click', e => {
  if (e.target.closest(ignoreSel) || suppressClick) return;
  if (uiHidden) { setUiHidden(false); return; }
  if (cgSettle) { cgSettle(); return; }                     // 運鏡中點一下：直接變成直式 CG
  if (autoMode) { setAuto(false); return; }                 // 自動播放中點畫面 = 停下來
  advance();
});
document.addEventListener('keydown', e => {
  if (askOpen()) {                                          // 確認視窗開著：只認 Esc（取消）
    if (e.key === 'Escape') closeAsk();
    return;
  }
  if (!el.panel.classList.contains('hidden') || !el.title.classList.contains('hidden')) return;
  if (e.key === 'h' || e.key === 'H') { if (inGame()) setUiHidden(!uiHidden); return; }
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (uiHidden) setUiHidden(false); else if (cgSettle) cgSettle(); else if (autoMode) setAuto(false); else advance(); }
  // A 自動播放、Q 快速存檔、L 快速讀檔、F 全螢幕（按著 Ctrl / Alt 時留給瀏覽器）
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && inGame()) {
    const k = e.key.toLowerCase();
    if (k === 'a') setAuto(!autoMode);
    else if (k === 'q') quickSave();
    else if (k === 'l') quickLoad();
    else if (k === 'f') toggleFullscreen();
  }
  if (e.key === 'Control') holding = true;
});
document.addEventListener('keyup', e => { if (e.key === 'Control') holding = false; });

// 快進計時器：長按 / Ctrl 全部快進；「跳過」鈕只跳已讀
setInterval(() => {
  if (waiting !== 'say' || busy) return;
  if (holding) { advance(); return; }
  if (autoMode) autoStep();
  if (skipMode) {
    if (typing) { finishTyping(); return; }
    const nextOp = cur.ops[S.idx];
    if (nextOp && nextOp.t === 'say' && !read[S.chapter + ':' + opFp(nextOp)]) { skipMode = false; syncSkipBtn(); return; }
    advance();
  }
}, 60);
function syncSkipBtn() { $('#btn-skip').classList.toggle('on', skipMode); }
// 回標題前先確認有沒有存檔
const askOpen = () => !$('#ask').hidden;
function askTitle() {
  if (PLAYTEST) { toTitle(); return; }
  setAuto(false); skipMode = false; holding = false; syncSkipBtn();
  $('#ask-save').hidden = !(lastBlock && (waiting === 'say' || waiting === 'choice'));   // 結束畫面等無法存檔時不顯示
  $('#ask').hidden = false;
}
function closeAsk() { $('#ask').hidden = true; }
function setAuto(on) {
  autoMode = on; autoKey = '';
  if (on) { skipMode = false; syncSkipBtn(); }
  $('#btn-auto').classList.toggle('on', on);
}
// 字打完後依字數停一下再換行；有語音就等語音播完。開著面板、藏起選單時不計時
function autoStep() {
  if (typing || uiHidden || !inGame()) { autoKey = ''; return; }
  const key = S.chapter + ':' + S.idx;
  if (key !== autoKey) { autoKey = key; autoAt = performance.now(); return; }
  if (!voiceEl.paused && !voiceEl.ended) { autoAt = performance.now() - 600; return; }
  if (performance.now() - autoAt >= (1200 + el.text.textContent.length * 90) * AUTO_RATE[prefs.auto]) { autoKey = ''; advance(); }
}
function quickSave() {
  if (!lastBlock || (waiting !== 'say' && waiting !== 'choice')) return;
  saveTo('quick'); toast('已快速存檔');
}
function quickLoad() {
  if (busy) return;
  if (!LS.get('save_quick', null)) { toast('還沒有快速存檔'); return; }
  if (confirm('讀取快速存檔？目前還沒存的進度會消失。')) loadSave('quick');
}
const canFullscreen = () => !!(document.fullscreenEnabled && document.documentElement.requestFullscreen);
function toggleFullscreen() {
  if (!canFullscreen()) return;
  (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => toast('這個瀏覽器不允許全螢幕'));
}

// ---------- 存檔 ----------
// ---------- 存檔相容：劇情改過之後，讀檔仍能回到同一句 ----------
// 存檔不只記「第幾個指令」（改劇情就會錯位），還記那一句的內容指紋、前後句的指紋、最近的標籤與偏移，
// 讀檔時如果原位置的內容對不上，就在新的章節裡重新找回來
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
const isBlock = op => !!op && (op.t === 'say' || op.t === 'choice');
const opFp = op => (!op ? '' : op.t === 'say' ? hashStr((op.who || '') + '|' + op.text) : op.t === 'choice' ? hashStr('c|' + op.opts.map(o => o.text).join('|')) : '');
function neighborFp(ops, i, dir) { for (let k = i + dir; k >= 0 && k < ops.length; k += dir) if (isBlock(ops[k])) return opFp(ops[k]); return ''; }
function makeAnchor(ch, idx) {
  let label = null, base = -1;
  for (const [n, i] of Object.entries(ch.labels)) if (i <= idx && i > base) { label = n; base = i; }
  return { fp: opFp(ch.ops[idx]), prev: neighborFp(ch.ops, idx, -1), next: neighborFp(ch.ops, idx, 1), label, off: label ? idx - base : null };
}
function relocate(ch, d) {
  const ops = ch.ops, a = d.anchor, max = ops.length;
  if (!a || !a.fp) return { idx: Math.min(d.idx, max), exact: true };          // 舊版存檔：照舊用位置
  if (d.idx < max && opFp(ops[d.idx]) === a.fp) return { idx: d.idx, exact: true };
  let best = -1, bs = -Infinity;
  for (let i = 0; i < max; i++) {
    if (!isBlock(ops[i]) || opFp(ops[i]) !== a.fp) continue;
    let s = 0;
    if (a.label && ch.labels[a.label] !== undefined && ch.labels[a.label] + a.off === i) s += 4;
    if (a.prev && neighborFp(ops, i, -1) === a.prev) s += 2;
    if (a.next && neighborFp(ops, i, 1) === a.next) s += 2;
    s -= Math.abs(i - d.idx) / 1000;                                             // 分數一樣時，選離原位置最近的
    if (s > bs) { bs = s; best = i; }
  }
  if (best >= 0) return { idx: best, exact: false };
  // 那一句本身被改掉了（找不到相同內容）：先找「前一句、後一句都對得上」的位置，也就是被改的那一句
  best = -1; bs = -Infinity;
  for (let i = 0; i < max; i++) {
    if (!isBlock(ops[i])) continue;
    let s = 0;
    if (a.prev && neighborFp(ops, i, -1) === a.prev) s += 2;
    if (a.next && neighborFp(ops, i, 1) === a.next) s += 2;
    if (s < 2) continue;
    s -= Math.abs(i - d.idx) / 1000;
    if (s > bs) { bs = s; best = i; }
  }
  if (best >= 0) return { idx: best, exact: false, lost: true };
  // 還是找不到：用「最近的標籤 + 偏移」，不行就用原本的位置，再往後找最近的一句台詞
  let i = a.label && ch.labels[a.label] !== undefined ? ch.labels[a.label] + a.off : d.idx;
  i = Math.max(0, Math.min(i, max));
  while (i < max && !isBlock(ops[i])) i++;
  return { idx: i, exact: false, lost: true };
}
// 位置換了以後，畫面（背景、立繪、音樂…）依章節由上往下重新推算
function visualAt(ch, idx) {
  const V = blankV();
  for (let i = 0; i < idx && i < ch.ops.length; i++) {
    const op = ch.ops[i], a = (op.arg || '').split(/\s+/);
    switch (op.t) {
      case 'gauge': V.gauge = a[0] && a[0] !== 'off' ? { flag: a[0], label: a[1] || a[0] } : null; break;
      case 'bg': V.bg = !a[0] || a[0] === 'off' ? null : a[0]; break;
      case 'cg': V.cg = !a[0] || a[0] === 'off' ? null : a[0]; V.cgFx = V.cg ? cgFxOf(a) : null; break;
      case 'pic': V.pic = !a[0] ? null : picState(a, V.pic); break;
      case 'bgm': V.bgm = !a[0] || a[0] === 'off' ? null : a[0]; break;
      case 'se':
        if (a[0] === 'off') { const nm = a.slice(1).find(x => x && isNaN(x)); V.loops = nm ? V.loops.filter(x => x !== nm) : []; }
        else if (a[1] === 'loop' && !V.loops.includes(a[0])) V.loops.push(a[0]);
        break;
      case 'show': {
        const pos = a[2] || 'center';
        for (const p of POS) if (p !== pos && V.spr[p] && V.spr[p].c === a[0]) V.spr[p] = null;
        V.spr[pos] = { c: a[0], e: a[1] }; break;
      }
      case 'hide': for (const p of POS) if (a[0] === 'all' || p === a[0] || (V.spr[p] && V.spr[p].c === a[0])) V.spr[p] = null; break;
    }
  }
  return V;
}
let toastT = null;
function toast(msg) {
  const el = $('#toast'); if (!el) return;
  el.textContent = msg; el.style.opacity = 1;
  clearTimeout(toastT); toastT = setTimeout(() => { el.style.opacity = 0; }, 4500);
}

function packSave() {
  const line = S.history[S.history.length - 1];
  return { v: 2, chapter: S.chapter, idx: lastBlock.idx, anchor: makeAnchor(cur, lastBlock.idx), flags: lastBlock.flags, V: lastBlock.V,
    history: S.history, time: Date.now(),
    label: chapterTitle(S.chapter), preview: line ? line.text.slice(0, 24) : '' };
}
function autosave() { if (lastBlock && !replayScene) LS.set('save_auto', packSave()); }
function saveTo(slot) { if (lastBlock) LS.set('save_' + slot, packSave()); }
async function loadSave(slot, data) {
  if (!data) replayScene = null;
  const d = data || LS.get('save_' + slot, null);
  if (!d) return;
  busy = true;
  try { cur = await loadChapter(d.chapter); } catch (e) { busy = false; alert('載入失敗：' + e.message); return; }
  const r = relocate(cur, d);                                       // 劇情改過的話，重新找回那一句的位置
  const V = r.exact ? clone(d.V) : visualAt(cur, r.idx);
  S = { chapter: d.chapter, idx: r.idx, flags: clone(d.flags), V: blankV(), history: clone(d.history || []) };
  const lh = S.history[S.history.length - 1], at = cur.ops[r.idx];
  if (!r.exact && lh && at && at.t === 'say' && lh.text === at.text) lh.key = S.chapter + ':' + r.idx;
  await withLoading([...assetsOfV(V), ...assetsOf(cur, r.idx, 30)], '讀取存檔');
  busy = false;
  closePanel(); startPlay();
  applyV(V);
  preload(nextChapterId(d.chapter));
  if (!r.exact) toast(r.lost ? '劇情有更新，存檔的那一句已經被修改，已回到附近的位置。' : '劇情有更新，已自動找回你的進度。');
  run();
}

// ---------- 畫面切換 ----------
function startPlay() {
  el.title.classList.add('hidden');
  el.menubar.style.display = 'flex';
  el.box.style.display = 'none'; el.choices.style.display = 'none';
  waiting = null; skipMode = false; syncSkipBtn(); setAuto(false);
}
// 量出圖片「真正有內容」的範圍（忽略四周的透明留白與極淡的雜點），回傳原圖像素座標
function contentBox(img) {
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, c.width, c.height).data;
  const cols = new Uint16Array(c.width), rows = new Uint16Array(c.height), rowsL = new Uint16Array(c.height);
  // 略過最外圈 4px：有些匯出的圖四周會有一圈不透明的細框，不能算進內容
  const E = 4;
  for (let y = E; y < c.height - E; y++) for (let xx = E; xx < c.width - E; xx++) if (d[(y * c.width + xx) * 4 + 3] > 60) { cols[xx]++; rows[y]++; }
  const first = a => a.findIndex(v => v >= 2), last = a => { for (let i = a.length - 1; i >= 0; i--) if (a[i] >= 2) return i; return -1; };
  const l = first(cols), r = last(cols);
  // 另外只統計內容左側 84% 的列：右端常有滴落的裝飾，會把上下兩段內容連在一起
  const lim = l + Math.floor((r - l + 1) * 0.84);
  for (let y = E; y < c.height - E; y++) for (let xx = E; xx < lim; xx++) if (d[(y * c.width + xx) * 4 + 3] > 60) rowsL[y]++;
  return { l, r, t: first(rows), b: last(rows), rows, rowsL, w: c.width, h: c.height };
}
// 標題 logo：不改圖檔，用 CSS 把四周透明留白「藏起來」，讓有內容的部分剛好等於指定寬度
function fitLogo(img, width) {
  try {
    const bx = contentBox(img);
    if (bx.r < bx.l || bx.b < bx.t) return null;
    const sc = width / (bx.r - bx.l + 1);
    img.style.width = Math.round(img.naturalWidth * sc) + 'px';
    img.style.marginLeft = -Math.round(bx.l * sc) + 'px';
    img.style.marginTop = -Math.round(bx.t * sc) + 'px';
    img.style.marginBottom = -Math.round((bx.h - 1 - bx.b) * sc) + 'px';
    // 裁掉內容範圍以外的部分（含四周的細框或雜點），只留下真正的 logo
    img.style.clipPath = `inset(${bx.t * sc}px ${(bx.w - 1 - bx.r) * sc}px ${(bx.h - 1 - bx.b) * sc}px ${bx.l * sc}px)`;
    return bx;
  } catch (e) { return null; }
}
let subBox = null;
function fitTitleLogos() {
  const m = $('#game-logo'), sl = $('#game-sublogo'), W = 400;
  if (m && !m.hidden && m.naturalWidth) fitLogo(m, W);
  if (sl && !sl.hidden && sl.naturalWidth) subBox = fitLogo(sl, W);
  alignTitle();
}
// 副標題文字那一行的垂直中心（原圖像素）：把有內容的列合併成區段（容許 3 列空隙），取內容最多的那段
function subTextCenter(bx) {
  const runs = []; let cur = null;
  for (let y = bx.t; y <= bx.b; y++) {
    if (bx.rowsL[y] < 2) continue;
    if (cur && y - cur.end <= 3) { cur.end = y; cur.sum += bx.rowsL[y]; } else { cur = { start: y, end: y, sum: bx.rowsL[y] }; runs.push(cur); }
  }
  const best = runs.reduce((a, r) => (r.sum > a.sum ? r : a));
  return (best.start + best.end) / 2;
}
// 讓副標題文字的中心，和右邊選單按鈕文字的中心在同一條水平線上（量出現在的差距後修正 bottom）
function alignTitle() {
  const sub = $('#game-sublogo');
  if (!sub || sub.hidden || !sub.naturalHeight || !subBox || el.title.classList.contains('hidden')) return;
  const k = stage.getBoundingClientRect().width / stage.offsetWidth;
  const r = sub.getBoundingClientRect();
  const textY = r.top + subTextCenter(subBox) * (r.height / sub.naturalHeight);
  const b = document.querySelector('.menu button').getBoundingClientRect();
  const delta = (textY - (b.top + b.bottom) / 2) / k;
  const brand = $('#title-brand');
  const cur = parseFloat(brand.style.bottom) || parseFloat(getComputedStyle(brand).bottom) || 0;
  if (Math.abs(delta) > 0.3) brand.style.bottom = (cur + delta) + 'px';
}
addEventListener('resize', () => requestAnimationFrame(alignTitle));

function toTitle() {
  replayScene = null;
  if (PLAYTEST) { try { parent.postMessage({ type: 'done' }, location.origin); } catch (e) {} return; }
  waiting = null; skipMode = false; syncSkipBtn(); setAuto(false); closePanel(); setUiHidden(false);
  el.menubar.style.display = 'none'; el.box.style.display = 'none'; $('#gauge').hidden = true; $('#stage').classList.remove('gauge-on');
  el.choices.style.display = 'none'; el.banner.style.display = 'none';
  if (typing) clearInterval(typing.timer);
  typing = null;
  stopSeLoop(null, 0.8);
  stopSeOnce(null, 300);
  applyTitleBg(); setBgm(themeNow().bgm || null);
  el.title.classList.remove('hidden');
  checkThemes();
  requestAnimationFrame(fitTitleLogos);
  $('#btn-continue').disabled = !LS.get('save_auto', null);
}
function newGame(chapterId) {
  S = { chapter: chapterId, idx: 0, flags: {}, V: blankV(), history: [] };
  lastBlock = null; lastChoiceSave = null; replayScene = null;
  applyV(S.V); startPlay();
  enterChapter(chapterId);
}

// ---------- 面板 ----------
function openPanel(title, build) {
  setUiHidden(false);
  el.ptitle.textContent = title; el.pbody.innerHTML = ''; build(el.pbody);
  el.panel.classList.remove('hidden');
  document.body.classList.add('panel-open');
}
function closePanel() { el.panel.classList.add('hidden'); document.body.classList.remove('panel-open'); }
function fmt(t) {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function slotList(body, mode) {
  body.innerHTML = '';
  const keys = mode === 'save' ? [] : ['auto', 'quick'];
  for (let i = 1; i <= SLOTS; i++) keys.push(i);
  keys.forEach(k => {
    const d = LS.get('save_' + k, null);
    const b = document.createElement('button'); b.className = 'slot';
    const name = k === 'auto' ? '自動存檔' : k === 'quick' ? '快速存檔' : '存檔 ' + k;
    const thumb = document.createElement('span'); thumb.className = 'slot-thumb';
    if (d) thumb.style.backgroundImage = slotThumb(d.V);
    const info = document.createElement('span'); info.className = 'slot-info';
    const head = document.createElement('span'); head.textContent = d ? `${name}　${d.label}　${fmt(d.time)}` : `${name}　（空）`;
    const line = document.createElement('small'); line.textContent = d && d.preview ? d.preview + '…' : '';
    info.append(head, line); b.append(thumb, info);
    b.onclick = () => {
      if (mode === 'save') { saveTo(k); slotList(body, mode); }
      else if (d) loadSave(k);
    };
    body.appendChild(b);
  });
}
// 存檔縮圖：用存檔當時的畫面（直式插圖 > CG > 背景），不用另外截圖，舊存檔也有
function slotThumb(V) {
  if (!V) return '';
  const name = (V.pic && V.pic.name) || V.cg;
  if (name) return name.startsWith('thumbs/') ? `url("${DIR.cg + name}")` : `url("${thumbOf(name)}"), url("${DIR.cg + name}")`;
  return V.bg ? `url("${DIR.bg + V.bg}")` : '';
}
// ---------- 存檔匯出 / 匯入 ----------
const SAVE_KEY = /^(save_(auto|quick|\d+)|read|cg|bgs|room|unlocked|endings|mute|themes|titleTheme)$/;
function exportSaves() {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(P) && SAVE_KEY.test(k.slice(P.length))) data[k.slice(P.length)] = LS.get(k.slice(P.length), null);
  }
  const blob = new Blob([JSON.stringify({ game: cfg.title, version: 1, time: Date.now(), data })], { type: 'application/json' });
  const a = document.createElement('a');
  const d = new Date();
  a.href = URL.createObjectURL(blob);
  a.download = `存檔_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function importSaves(file) {
  const r = new FileReader();
  r.onload = () => {
    let obj;
    try { obj = JSON.parse(r.result); } catch (e) { alert('這不是有效的存檔檔案。'); return; }
    if (!obj || obj.version !== 1 || !obj.data || typeof obj.data !== 'object') { alert('這不是有效的存檔檔案。'); return; }
    const keys = Object.keys(obj.data).filter(k => SAVE_KEY.test(k));
    if (!keys.length) { alert('檔案裡沒有可匯入的存檔。'); return; }
    if (!confirm('匯入會覆蓋目前同名的存檔格，確定要繼續嗎？')) return;
    for (const k of keys) {
      const v = obj.data[k];
      if (k === 'endings' || k === 'unlocked') LS.set(k, [...new Set([...(LS.get(k, [])), ...(Array.isArray(v) ? v : [])])]);
      else if (k === 'read' || k === 'cg' || k === 'bgs') LS.set(k, Object.assign(LS.get(k, {}), v && typeof v === 'object' ? v : {}));
      else if (k === 'themes') LS.set(k, !!LS.get('themes', false) || !!v);
      else LS.set(k, v);
    }
    read = LS.get('read', {});
    setMute(LS.get('mute', false));
    $('#btn-continue').disabled = !LS.get('save_auto', null);
    alert(`已匯入 ${keys.length} 項記錄。`);
  };
  r.readAsText(file);
}
$('#import-file').addEventListener('change', e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) importSaves(f);
});

function devGroup() {
  const g = document.createElement('div'); g.className = 'set-group';
  g.innerHTML = '<h3>工程師模式</h3><div class="set-btns"><button></button></div><p class="set-note">只有在本機開啟時看得到。開啟後標題主題、CG、結局、章節全部可用，不影響真正的收集進度。</p>';
  const b = g.querySelector('button'); b.textContent = devMode() ? '已開啟（點一下關閉）' : '已關閉（點一下開啟）'; b.classList.toggle('on', devMode());
  b.onclick = () => {
    LS.set('devmode', !devMode()); applyTitleBg();
    if (!el.title.classList.contains('hidden')) setBgm(themeNow().bgm || null);
    openPanel('遊戲設定', settingsPanel);
  };
  return g;
}
function settingsPanel(body) {
  const g1 = document.createElement('div'); g1.className = 'set-group';
  g1.innerHTML = '<h3>音量設定</h3>';
  [['master', '全部音量'], ['bgm', '背景音量'], ['se', '音效音量'], ['voice', '語音音量']].forEach(([k, name]) => {
    const row = document.createElement('div'); row.className = 'set-row';
    const lb = document.createElement('label'); lb.textContent = name;
    const rg = document.createElement('input'); rg.type = 'range'; rg.min = 0; rg.max = 100; rg.value = Math.round(vol[k] * 100);
    const out = document.createElement('output'); out.textContent = rg.value + '%';
    rg.oninput = () => { vol[k] = rg.value / 100; out.textContent = rg.value + '%'; LS.set('vol', vol); applyVolumes(); };
    if (k === 'se') rg.onchange = () => playHover();        // 放開滑桿時試聽一下
    row.append(lb, rg, out); g1.appendChild(row);
  });
  const note = document.createElement('p'); note.className = 'set-note';
  note.textContent = '全部音量會同時影響背景、音效和語音。';
  g1.appendChild(note);
  const g2 = document.createElement('div'); g2.className = 'set-group';
  g2.innerHTML = '<h3>存檔管理</h3><div class="set-btns"><button data-act="export">匯出存檔</button><button data-act="import">匯入存檔</button><button data-act="clear">清除記錄</button></div><p class="set-note">存檔只存在這個瀏覽器裡，換裝置或清除瀏覽器資料前請先匯出。</p>';
  body.append(g1, readingGroup(), ...(themes.length > 1 ? [themeGroup()] : []), g2, ...(LOCAL ? [devGroup()] : []));
}
function readingGroup() {
  const g = document.createElement('div'); g.className = 'set-group';
  g.innerHTML = '<h3>閱讀設定</h3>';
  const demo = document.createElement('p'); demo.className = 'set-demo';
  const sample = '這是文字顯示速度的預覽，調整滑桿看看。';
  let timer = null;
  const play = () => {
    clearInterval(timer);
    const ms = TEXT_MS[prefs.text];
    if (!ms) { demo.textContent = sample; return; }
    let i = 0; demo.textContent = '';
    timer = setInterval(() => { demo.textContent = sample.slice(0, ++i); if (i >= sample.length || !demo.isConnected) clearInterval(timer); }, ms);
  };
  // 文字速度、自動速度都用焦糖的狀態來稱呼（由慢到快）
  const SPEED_NAMES = ['凝固', '濃稠', '緩流', '適中', '滑順', '飛濺', '瞬間'];
  const label = v => SPEED_NAMES[v];
  [['text', '文字速度'], ['auto', '自動速度']].forEach(([k, name]) => {
    const row = document.createElement('div'); row.className = 'set-row';
    const lb = document.createElement('label'); lb.textContent = name;
    const rg = document.createElement('input'); rg.type = 'range'; rg.min = 0; rg.max = 6; rg.value = prefs[k];
    const out = document.createElement('output'); out.textContent = label(rg.value);
    rg.oninput = () => { prefs[k] = Number(rg.value); out.textContent = label(rg.value); LS.set('prefs', prefs); if (k === 'text') play(); };
    row.append(lb, rg, out); g.appendChild(row);
  });
  const note = document.createElement('p'); note.className = 'set-note';
  note.textContent = '快捷鍵：A 自動播放、Q 快速存檔、L 快速讀檔、F 全螢幕';
  g.append(demo, note);
  if (canFullscreen()) {
    const btns = document.createElement('div'); btns.className = 'set-btns';
    btns.innerHTML = '<button data-act="fullscreen">切換全螢幕</button>';
    g.appendChild(btns);
  }
  setTimeout(play, 0);
  return g;
}

function openHistory() {
  openPanel('歷史', body => {
    if (!S || !S.history.length) return panelEmpty(body, '尚無紀錄');
    S.history.forEach(h => {
      const d = document.createElement('div'); d.className = 'hist-line';
      if (h.name) { const n = document.createElement('b'); n.textContent = h.name; d.appendChild(n); }
      const t = document.createElement('span'); t.textContent = h.text; d.appendChild(t);
      body.appendChild(d);
    });
    body.scrollTop = body.scrollHeight;
  });
}
const panelIsHistory = () => !el.panel.classList.contains('hidden') && el.ptitle.textContent === '歷史';
// 滑鼠滾輪：遊戲中往上滾 = 開歷史；在歷史底部再往下滾 = 關閉
document.addEventListener('wheel', e => {
  if (!el.panel.classList.contains('hidden')) {
    if (panelIsHistory() && e.deltaY > 0 && el.pbody.scrollTop + el.pbody.clientHeight >= el.pbody.scrollHeight - 2) closePanel();
    return;
  }
  if (e.deltaY < 0 && el.title.classList.contains('hidden') && waiting !== 'banner' && !busy && !askOpen()) openHistory();
}, { passive: true });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !el.panel.classList.contains('hidden')) closePanel(); });

function panelEmpty(body, msg) { body.innerHTML = `<p class="empty">${msg}</p>`; }

// ---------- 鑑賞模式：CG 鑑賞 / 結局一覽 / 章節選擇 ----------
// CG 清單自動從所有章節的 @cg / @pic 收集；想取標題或把同一場景的幾張歸成一組，可以放一個 gallery.json：
//   { "items": [ { "title": "河堤夜跑", "files": ["a.webp", "b.webp"] } ] }（沒列到的 CG 會自動各成一項，標題是「CG 01」…）
// 看過（執行到 @cg / @pic）的 CG 才會解鎖，記在玩家的瀏覽器裡。縮圖在 assets/cg/thumbs/（用「優化素材.bat」產生），找不到就用原圖
const galEl = { root: $('#gallery'), main: $('#gal-main'), title: $('#gal-title'), bg: $('#gal-bg'), viewer: $('#cg-viewer') };
let galTab = 'cg', galPage = 0, galCatalog = null, galViewer = null;
const unlockedCg = () => LS.get('cg', {});
// 工程師模式：只有本機開啟時能用。鑑賞和標題主題「看起來」全部解鎖，不寫入任何解鎖紀錄，關掉就回到原本的進度
const devMode = () => LOCAL && !!LS.get('devmode', false);
const viewCg = () => devMode() ? Object.fromEntries(galCatalog.items.flatMap(i => i.files).map(f => [f, 1])) : unlockedCg();
function unlockCg(name) {
  if (!name || name === 'off' || EDITOR) return;
  const m = unlockedCg();
  if (!m[name]) { m[name] = 1; LS.set('cg', m); }
}
const thumbOf = name => DIR.cg + 'thumbs/' + name.replace(/\.[^.]+$/, '') + '.webp';
function thumbImg(name) {
  const im = document.createElement('img'); im.alt = ''; im.loading = 'lazy'; im.src = thumbOf(name);
  im.onerror = () => { im.onerror = null; im.src = DIR.cg + name; };            // 還沒產生縮圖：直接用原圖
  return im;
}
function lockImg() {
  const im = document.createElement('img'); im.className = 'gal-lock'; im.alt = ''; im.src = DIR.items + 'locker_2.png';   // 鎖頭圖（assets/items/locker.png）有透明背景，直接用原圖
  im.onerror = () => im.remove();
  return im;
}
async function buildCatalog() {
  if (galCatalog) return galCatalog;
  const files = [], endings = [], bgs = [], scenes = [];
  let manual = null;
  try { manual = await getJSON('gallery.json'); } catch (e) {}
  for (const c of cfg.chapters) {
    let ch; try { ch = await loadChapter(c.id); } catch (e) { continue; }
    for (const op of ch.ops) {
      if (op.t === 'cg' || op.t === 'pic') { const n = (op.arg || '').split(/\s+/)[0]; if (n && n !== 'off' && !files.includes(n)) files.push(n); }
      else if (op.t === 'bg') { const n = (op.arg || '').split(/\s+/)[0]; if (n && n !== 'off' && !bgs.includes(n)) bgs.push(n); }
      else if (op.t === 'scene') { const n = (op.arg || '').trim(); if (n && n !== 'end' && !scenes.some(x => x.name === n)) scenes.push({ name: n, chapter: c.title }); }
      else if (op.t === 'ending') { const n = (op.arg || '').trim(); if (n && !endings.some(x => x.name === n)) endings.push({ name: n, chapter: c.title }); }
    }
  }
  const items = [], used = new Set();
  ((manual && manual.items) || []).forEach(it => {
    const fs = (it.files || []).map(encName).filter(f => files.includes(f));
    if (fs.length) { items.push({ title: it.title || '', files: fs }); fs.forEach(f => used.add(f)); }
  });
  files.filter(f => !used.has(f)).forEach(f => items.push({ title: '', files: [f] }));
  items.forEach((it, i) => { if (!it.title) it.title = 'CG ' + String(i + 1).padStart(2, '0'); });
  galCatalog = { items, endings, bgs, scenes };
  return galCatalog;
}
// ---------- 標題主題：事件 CG 和結局全部收集完後，可以更換標題的桌布與音樂（只能選 index.json 的 titleThemes 提供的組合）----------
let themes = [];
async function loadThemes() {
  const base = { name: '原版', bg: cfg.titleBg, bgm: cfg.titleBgm };
  const extra = (cfg.titleThemes || []).filter(t => t && t.name && (t.bg || t.bgm))
    .map(t => ({ name: t.name, bg: t.bg || base.bg, bgm: t.bgm || base.bgm }));
  const has = async url => { try { return (await fetch(url, { method: 'HEAD', cache: 'no-cache' })).ok; } catch (e) { return false; } };
  const ok = await Promise.all(extra.map(async t => (!t.bg || await has(DIR.bg + t.bg)) && (!t.bgm || await has(DIR.bgm + t.bgm))));
  themes = [base, ...extra.filter((t, i) => ok[i])];        // 檔名打錯或檔案不在的組合不列出
}
const themeUnlocked = () => devMode() || !!LS.get('themes', false);      // 解鎖後不收回（之後新增 CG 也一樣）
const themeNow = () => (themeUnlocked() && themes.find(t => t.name === LS.get('titleTheme', ''))) || themes[0] || { bg: cfg.titleBg, bgm: cfg.titleBgm };
function applyTitleBg() { const t = themeNow(); if (t.bg) el.title.style.backgroundImage = `url(${DIR.bg + t.bg})`; }
async function themeProgress() {
  const { items, endings } = await buildCatalog(), un = unlockedCg(), got = LS.get('endings', []);
  const files = items.flatMap(i => i.files);
  return { cg: files.filter(f => un[f]).length, cgAll: files.length, end: endings.filter(e => got.includes(e.name)).length, endAll: endings.length };
}
async function checkThemes() {
  if (EDITOR || PLAYTEST || themeUnlocked() || themes.length < 2) return;
  const p = await themeProgress();
  if (themeUnlocked() || !p.cgAll || p.cg < p.cgAll || p.end < p.endAll) return;
  LS.set('themes', true);
  toast('已解鎖「標題主題」：到「遊戲設定」更換標題的桌布與音樂');
}
function themeGroup() {
  const g = document.createElement('div'); g.className = 'set-group';
  g.innerHTML = '<h3>標題主題</h3><div class="set-btns"></div><p class="set-note"></p>';
  const btns = g.querySelector('.set-btns'), note = g.querySelector('.set-note');
  const draw = () => {
    const open = themeUnlocked(), cur = themeNow().name;
    btns.textContent = '';
    themes.forEach(t => {
      const b = document.createElement('button'); b.textContent = open || t === themes[0] ? t.name : `🔒 ${t.name}`;
      b.disabled = !open; b.classList.toggle('on', t.name === cur);
      b.onclick = () => {
        LS.set('titleTheme', t.name); draw(); applyTitleBg();
        if (!el.title.classList.contains('hidden')) setBgm(t.bgm || null);   // 遊戲中只記下選擇，回標題時才換音樂
      };
      btns.appendChild(b);
    });
    if (open) { note.textContent = '更換標題畫面的桌布與音樂。'; return; }
    note.textContent = '收集完所有事件 CG 和結局後解鎖。';
    themeProgress().then(p => { if (!themeUnlocked()) note.textContent = `收集完所有事件 CG 和結局後解鎖。目前：事件 CG ${p.cg}/${p.cgAll}、結局 ${p.end}/${p.endAll}`; });
  };
  draw();
  checkThemes().then(draw);
  return g;
}

function galSetTitle(t) { galEl.title.textContent = t; }
function galTop(left, right, extra) {
  const d = document.createElement('div'); d.className = 'gal-top';
  const b = document.createElement('b'); b.textContent = left;
  const r = document.createElement('span'); r.textContent = right;
  d.append(b); if (extra) d.append(extra); d.append(r);
  return d;
}
function lockedCard() {
  const c = document.createElement('div'); c.className = 'gal-card';
  const th = document.createElement('div'); th.className = 'gal-th lock'; th.appendChild(lockImg());
  const cap = document.createElement('div'); cap.className = 'gal-cap dim'; cap.textContent = '？？？';
  c.append(th, cap); return c;
}
function renderGalCg() {
  const { items } = galCatalog, un = viewCg();
  const total = items.reduce((s, i) => s + i.files.length, 0), got = items.reduce((s, i) => s + i.files.filter(f => un[f]).length, 0);
  const blur = LS.get('galblur', true) !== false;
  const tg = document.createElement('button'); tg.className = 'gal-toggle'; tg.textContent = '縮圖模糊：' + (blur ? '開' : '關');
  tg.title = '預設把縮圖模糊，點開才看得清楚；可以在這裡切換';
  tg.onclick = () => { LS.set('galblur', !blur); renderGal(); };
  galEl.main.textContent = '';
  galEl.main.appendChild(galTop('事件 CG', `收集率　${got} / ${total}（${total ? Math.round(got / total * 100) : 0}%）`, tg));
  const per = 8, pages = Math.max(1, Math.ceil(items.length / per));
  galPage = Math.max(0, Math.min(galPage, pages - 1));
  const grid = document.createElement('div'); grid.className = 'gal-grid';
  items.slice(galPage * per, galPage * per + per).forEach(it => {
    const have = it.files.filter(f => un[f]);
    if (!have.length) { grid.appendChild(lockedCard()); return; }
    const c = document.createElement('div'); c.className = 'gal-card open';
    const th = document.createElement('div'); th.className = 'gal-th' + (blur ? ' blur' : '');
    th.appendChild(thumbImg(have[0]));
    const bd = document.createElement('small'); bd.textContent = `${have.length}/${it.files.length}`; th.appendChild(bd);
    const cap = document.createElement('div'); cap.className = 'gal-cap'; cap.textContent = it.title;
    c.append(th, cap); c.onclick = () => openCgViewer(it.title, have);
    grid.appendChild(c);
  });
  if (!items.length) { const p = document.createElement('p'); p.className = 'gal-empty'; p.textContent = '還沒有任何 CG。'; grid.appendChild(p); }
  galEl.main.appendChild(grid);
  if (pages > 1) {
    const pg = document.createElement('div'); pg.className = 'gal-page';
    for (let i = 0; i < pages; i++) { const s = document.createElement('button'); s.textContent = i + 1; if (i === galPage) s.className = 'on'; s.onclick = () => { galPage = i; renderGal(); }; pg.appendChild(s); }
    galEl.main.appendChild(pg);
  }
}
// ---------- 回想場景 ----------
function renderGalScene() {
  const { scenes } = galCatalog, got = LS.get('scenes', {}) || {};
  galEl.main.textContent = '';
  galEl.main.appendChild(galTop('回想場景', `${scenes.filter(s => got[s.name]).length} / ${scenes.length}`));
  const list = document.createElement('div'); list.className = 'gal-list';
  scenes.forEach(s => {
    const ok = !!got[s.name];
    const r = document.createElement('div'); r.className = 'gal-row' + (ok ? ' open click' : '');
    if (ok) { const n = document.createElement('span'); n.textContent = s.name; const em = document.createElement('em'); em.textContent = s.chapter + '　▶ 回想'; r.append(n, em); r.onclick = () => playScene(s.name); }
    else { r.appendChild(lockImg()); const n = document.createElement('span'); n.textContent = '？？？'; const em = document.createElement('em'); em.textContent = '尚未經歷'; r.append(n, em); }
    list.appendChild(r);
  });
  if (!scenes.length) { const p = document.createElement('p'); p.className = 'gal-empty'; p.textContent = '這個遊戲還沒有設定回想場景（在章節裡用 @scene 名稱 … @scene end 框起來）。'; list.appendChild(p); }
  galEl.main.appendChild(list);
}
// 從場景起點重新播放：載入章節 → 找到那個 @scene 指令 → 用解鎖時記下的旗標與畫面，從下一個指令開始
async function playScene(name) {
  const rec = (LS.get('scenes', {}) || {})[name]; if (!rec) return;
  let ch; try { ch = await loadChapter(rec.chapter); } catch (e) { alert('載入失敗：' + e.message); return; }
  const i = ch.ops.findIndex(o => o.t === 'scene' && (o.arg || '').trim() === name);
  if (i < 0) { toast('找不到這個場景的起點，可能劇情改過了。'); return; }
  closeGallery();
  replayScene = name;
  loadSave(null, { v: 2, chapter: rec.chapter, idx: i + 1, anchor: null, flags: rec.flags, V: rec.V, history: [] });
}
function endReplay() {
  replayScene = null;
  showBanner('回想結束', '點擊回到鑑賞', () => { toTitle(); openGallery('scene'); });
}

// ---------- 總進度 ----------
function renderGalSum() {
  const { items, endings, scenes } = galCatalog, un = unlockedCg();
  const unCh = LS.get('unlocked', []), gotEnd = LS.get('endings', []), gotSc = LS.get('scenes', {}) || {};
  const rows = [
    ['事件 CG', items.reduce((s, i) => s + i.files.filter(f => un[f]).length, 0), items.reduce((s, i) => s + i.files.length, 0), 'cg'],
    ['結局', endings.filter(e => gotEnd.includes(e.name)).length, endings.length, 'end'],
    ['章節', cfg.chapters.filter(c => c.open || unCh.includes(c.id)).length, cfg.chapters.length, 'ch'],
    ['回想場景', scenes.filter(s => gotSc[s.name]).length, scenes.length, 'scene'],
  ];
  const got = rows.reduce((s, r) => s + r[1], 0), total = rows.reduce((s, r) => s + r[2], 0), pct = total ? Math.floor(got / total * 100) : 0;
  galEl.main.textContent = '';
  galEl.main.appendChild(galTop('總進度', `${got} / ${total}`));
  const big = document.createElement('div'); big.className = 'gal-sum-big';
  big.innerHTML = `<b>${pct}%</b><div class="gal-bar"><i style="width:${pct}%"></i></div>`;
  galEl.main.appendChild(big);
  const list = document.createElement('div'); list.className = 'gal-list';
  rows.forEach(([name, g, t, tab]) => {
    const r = document.createElement('div'); r.className = 'gal-row open click';
    const p = t ? Math.round(g / t * 100) : 0;
    r.innerHTML = `<span>${name}</span><div class="gal-bar sm"><i style="width:${p}%"></i></div><em>${g} / ${t}（${p}%）</em>`;
    r.onclick = () => { galTab = tab; galPage = 0; renderGal(); };
    list.appendChild(r);
  });
  galEl.main.appendChild(list);
}

function renderGalEnd() {
  const { endings } = galCatalog, got = devMode() ? endings.map(e => e.name) : LS.get('endings', []);
  galEl.main.textContent = '';
  galEl.main.appendChild(galTop('已達成的結局', `${endings.filter(e => got.includes(e.name)).length} / ${endings.length}`));
  const list = document.createElement('div'); list.className = 'gal-list';
  endings.forEach(e => {
    const ok = got.includes(e.name);
    const r = document.createElement('div'); r.className = 'gal-row' + (ok ? ' open' : '');
    const hint = (cfg.endingHints || {})[e.name];
    if (ok) {
      const n = document.createElement('span'); n.textContent = e.name; const em = document.createElement('em'); em.textContent = e.chapter; r.append(n, em);
      const sv = (LS.get('ending_saves', {}) || {})[e.name];
      if (sv) { const b = document.createElement('button'); b.className = 'gal-toggle'; b.textContent = '從分歧點重玩'; b.title = '回到導向這個結局的最後一個選項，重新選擇'; b.onclick = () => { closeGallery(); loadSave(null, sv); }; r.append(b); }
    }
    else { r.appendChild(lockImg()); const n = document.createElement('span'); n.textContent = '？？？'; const em = document.createElement('em'); em.textContent = hint ? '提示：' + hint : '未達成'; r.append(n, em); }
    list.appendChild(r);
  });
  if (!endings.length) { const p = document.createElement('p'); p.className = 'gal-empty'; p.textContent = '這個遊戲還沒有設定結局。'; list.appendChild(p); }
  galEl.main.appendChild(list);
}
// 小房間（全螢幕）：選一張看過的背景，最多擺 4 個立繪。右邊是選單（◀ ▶ 切換、移動、放大縮小），也可以直接拖曳立繪、用滾輪縮放；
// 按滑鼠右鍵（或「隱藏」）藏起選單，再按一次右鍵叫回來。設定記在玩家的瀏覽器裡（room）
const ROOM_MAX = 4, ROOM_X = [20, 40, 60, 80];
const ROOM_ZOOM = 1.6;                                      // 小房間立繪的大小範圍：原本大小（1）到 1.6 倍
const ROOM_DOWN = 30;                                       // 最多往下移 30%（臉還看得到）；往上最多移到圖的下緣貼齊畫面底部
const roomEl = $('#room');
const unlockedBg = () => LS.get('bgs', {});
function unlockBg(name) {
  if (!name || name === 'off' || EDITOR) return;
  const m = unlockedBg();
  if (!m[name]) { m[name] = 1; LS.set('bgs', m); }
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function openRoom() {
  const have = galCatalog.bgs;                                   // 劇情裡用到的背景全部開放，不用解鎖
  const withSprites = Object.keys(chars).filter(k => Object.keys(chars[k].sprites || {}).length);
  const saved = LS.get('room', null) || {};
  const room = { bg: have.includes(saved.bg) ? saved.bg : null, spr: [] };
  for (let i = 0; i < ROOM_MAX; i++) {
    const s = Array.isArray(saved.spr) ? saved.spr[i] : null;
    room.spr.push(s && chars[s.c] && chars[s.c].sprites[s.e] ? { c: s.c, e: s.e, x: Number(s.x) || ROOM_X[i], y: Number(s.y) || 0, s: clamp(Number(s.s) || 1, 1, ROOM_ZOOM) } : null);
  }
  let cur = Math.max(0, room.spr.findIndex(Boolean));
  const save = () => LS.set('room', room);
  const fresh = (i, c) => ({ c, e: Object.keys(chars[c].sprites)[0], x: ROOM_X[i], y: 0, s: 1 });

  roomEl.textContent = ''; roomEl.classList.remove('menu-off');
  const bgEl = document.createElement('div'); bgEl.className = 'room-bg';
  const hint = document.createElement('div'); hint.className = 'room-hint';
  const layer = document.createElement('div'); layer.className = 'room-layer';
  const menu = document.createElement('div'); menu.id = 'room-menu';
  roomEl.append(bgEl, hint, layer, menu);

  const imgs = [];
  const place = i => {
    const s = room.spr[i], im = imgs[i];
    if (!s || !im) return;
    s.y = clamp(s.y, -ROOM_DOWN, 89 * (s.s - 1));              // 上下範圍跟著大小變：放得越大，能往上看的越多
    im.style.left = s.x + '%'; im.style.height = (89 * s.s) + '%';
    im.style.bottom = (s.y - 89 * (s.s - 1)) + '%';          // 放大時頭頂位置不變，往下超出畫面，臉不會被切掉
  };
  const draw = () => {
    bgEl.style.backgroundImage = room.bg ? `url(${DIR.bg + room.bg})` : '';
    hint.textContent = have.length ? '' : '劇情裡還沒有用到任何背景';
    layer.textContent = ''; imgs.length = 0;
    room.spr.forEach((s, i) => {
      if (!s) return;
      const im = document.createElement('img'); im.className = 'room-spr' + (i === cur ? ' cur' : ''); im.alt = ''; im.draggable = false;
      im.src = DIR.chars + chars[s.c].sprites[s.e]; imgs[i] = im; place(i);
      im.onpointerdown = e => {
        if (e.button !== 0) return;
        e.preventDefault(); im.setPointerCapture(e.pointerId);
        if (cur !== i) { cur = i; sync(); }
        const r = roomEl.getBoundingClientRect();
        let lx = e.clientX, ly = e.clientY;
        im.onpointermove = ev => {
          s.x = clamp(s.x + (ev.clientX - lx) / r.width * 100, -20, 120);
          s.y -= (ev.clientY - ly) / r.height * 100;
          lx = ev.clientX; ly = ev.clientY; place(i);
        };
        im.onpointerup = im.onpointercancel = () => { im.onpointermove = im.onpointerup = im.onpointercancel = null; save(); };
      };
      layer.appendChild(im);
    });
  };

  // ----- 右邊選單 -----
  const ups = [];
  const sync = () => { draw(); ups.forEach(f => f()); };
  const btn = (t, fn, cls) => { const b = document.createElement('button'); b.textContent = t; b.className = cls || ''; b.onclick = fn; return b; };
  const stepper = (text, step, onSel) => {
    const d = document.createElement('div'); d.className = 'rm-step';
    const t = document.createElement('div'); t.className = 'rm-t';
    d.append(btn('◀', () => step(-1), 'rm-arrow'), t, btn('▶', () => step(1), 'rm-arrow'));
    if (onSel) d.onclick = onSel;
    ups.push(() => { t.textContent = text(); if (onSel) d.classList.toggle('on', onSel.on()); });
    return d;
  };
  const cycle = (list, v, d) => list[(list.indexOf(v) + d + list.length) % list.length];
  const bgOpts = [null, ...have];
  menu.appendChild(stepper(() => room.bg ? `背景 ${have.indexOf(room.bg) + 1} / ${have.length}` : (have.length ? '背景：無' : '沒有可選的背景'), d => { if (!have.length) return; room.bg = cycle(bgOpts, room.bg, d); save(); sync(); }));
  menu.appendChild(Object.assign(document.createElement('div'), { className: 'rm-gap' }));
  const charOpts = [null, ...withSprites];
  for (let i = 0; i < ROOM_MAX; i++) {
    const sel = () => { cur = i; sync(); };
    sel.on = () => cur === i;
    menu.appendChild(stepper(() => `${i + 1}. ${room.spr[i] ? chars[room.spr[i].c].name : '（空）'}`, d => {
      const c = cycle(charOpts, room.spr[i] ? room.spr[i].c : null, d);
      room.spr[i] = c ? fresh(i, c) : null; cur = i; save(); sync();
    }, sel));
  }
  menu.appendChild(stepper(() => room.spr[cur] ? `表情：${room.spr[cur].e}` : '表情：—', d => {
    const s = room.spr[cur]; if (!s) return;
    s.e = cycle(Object.keys(chars[s.c].sprites), s.e, d); save(); sync();
  }));
  menu.appendChild(Object.assign(document.createElement('div'), { className: 'rm-gap' }));
  // 按住會連續移動
  const hold = (b, fn) => {
    let t1 = 0, t2 = 0;
    const stop = () => { clearTimeout(t1); clearInterval(t2); save(); };
    b.onclick = null;
    b.onpointerdown = e => { e.preventDefault(); fn(); t1 = setTimeout(() => { t2 = setInterval(fn, 60); }, 350); };
    b.onpointerup = b.onpointerleave = b.onpointercancel = stop;
    return b;
  };
  const nudge = (dx, dy, k) => () => {                     // dy 正值 = 往上，超出範圍由 place() 擋住
    const s = room.spr[cur]; if (!s) return;
    if (k) s.s = clamp(s.s * k, 1, ROOM_ZOOM); else { s.x = clamp(s.x + dx, -20, 120); s.y += dy; }
    place(cur);
  };
  const pad = document.createElement('div'); pad.className = 'rm-pad';
  pad.append(hold(btn('◀', null), nudge(-2, 0)), hold(btn('▶', null), nudge(2, 0)),
    hold(btn('▲', null), nudge(0, 2)), hold(btn('▼', null), nudge(0, -2)));
  const zoom = document.createElement('div'); zoom.className = 'rm-zoom';
  zoom.append(hold(btn('放大', null), nudge(0, 0, 1.04)), hold(btn('縮小', null), nudge(0, 0, 1 / 1.04)));
  menu.append(pad, zoom);
  menu.appendChild(btn('預設位置', () => { const s = room.spr[cur]; if (s) { Object.assign(s, { x: ROOM_X[cur], y: 0, s: 1 }); save(); sync(); } }, 'rm-wide'));
  menu.appendChild(btn('清空角色', () => { room.spr.fill(null); cur = 0; save(); sync(); }, 'rm-wide'));   // 三個位置的立繪全部拿掉，背景保留
  menu.appendChild(btn('隱藏選單（右鍵）', () => roomEl.classList.add('menu-off'), 'rm-wide'));
  menu.appendChild(Object.assign(document.createElement('div'), { className: 'rm-gap' }));
  menu.appendChild(btn('返回', closeRoom, 'rm-wide'));

  roomEl.oncontextmenu = e => { e.preventDefault(); roomEl.classList.toggle('menu-off'); };
  roomEl.onwheel = e => {                                       // 滾輪縮放：游標指著誰就縮放誰，沒指著就用目前選中的
    const hit = imgs.indexOf(e.target);
    if (hit >= 0 && hit !== cur) { cur = hit; sync(); }
    const s = room.spr[cur]; if (!s || e.target.closest('#room-menu')) return;
    e.preventDefault(); s.s = clamp(s.s * (e.deltaY < 0 ? 1.06 : 1 / 1.06), 1, ROOM_ZOOM); place(cur); save();
  };
  sync();
  roomEl.hidden = false;
}
function closeRoom() { roomEl.hidden = true; roomEl.textContent = ''; }
function renderGalCh() {
  const un = devMode() ? cfg.chapters.map(c => c.id) : LS.get('unlocked', []);
  galEl.main.textContent = '';
  galEl.main.appendChild(galTop('章節', `已解鎖 ${cfg.chapters.filter(c => c.open || un.includes(c.id)).length} / ${cfg.chapters.length}`));
  const list = document.createElement('div'); list.className = 'gal-list';
  cfg.chapters.forEach(c => {
    const ok = c.open || un.includes(c.id);                  // index.json 的 "open": true = 不用解鎖就能選
    const r = document.createElement('div'); r.className = 'gal-row' + (ok ? ' open click' : '');
    if (ok) { const n = document.createElement('span'); n.textContent = c.title; const em = document.createElement('em'); em.textContent = '從這章開始'; r.append(n, em); r.onclick = () => { closeGallery(); newGame(c.id); }; }
    else { r.appendChild(lockImg()); const n = document.createElement('span'); n.textContent = '？？？（未解鎖）'; r.appendChild(n); }
    list.appendChild(r);
  });
  galEl.main.appendChild(list);
}
function renderGal() {
  galEl.root.querySelectorAll('.gal-menu button[data-gal]').forEach(b => b.classList.toggle('on', b.dataset.gal === galTab));
  galSetTitle({ sum: '總進度', cg: 'CG 鑑賞', end: '結局一覽', ch: '章節選擇', scene: '回想場景' }[galTab]);
  ({ sum: renderGalSum, cg: renderGalCg, end: renderGalEnd, ch: renderGalCh, scene: renderGalScene }[galTab])();
}
async function openGallery(tab) {
  galTab = tab || 'sum';
  if (themeNow().bg) galEl.bg.style.backgroundImage = `url(${DIR.bg + themeNow().bg})`;
  galEl.root.hidden = false;
  await buildCatalog();
  renderGal();
}
function closeGallery() { closeCgViewer(); closeRoom(); galEl.root.hidden = true; }
galEl.root.querySelectorAll('.gal-menu button[data-gal]').forEach(b => {
  b.onclick = () => { if (b.dataset.gal === 'back') { closeGallery(); return; } if (b.dataset.gal === 'room') { openRoom(); return; } galTab = b.dataset.gal; galPage = 0; renderGal(); };
});
// 大圖檢視：只列這一組裡已經解鎖的圖，可以左右切換
function openCgViewer(title, files) {
  galViewer = { title, files, i: 0 };
  showCgViewer();
  galEl.viewer.hidden = false;
}
function showCgViewer() {
  const v = galViewer;
  $('#cg-viewer-img').src = DIR.cg + v.files[v.i];
  $('#cg-viewer-cap').textContent = v.title + (v.files.length > 1 ? `（${v.i + 1} / ${v.files.length}）` : '');
  $('#cg-viewer-prev').hidden = $('#cg-viewer-next').hidden = v.files.length < 2;
}
function closeCgViewer() { galEl.viewer.hidden = true; galViewer = null; }
$('#cg-viewer-prev').onclick = e => { e.stopPropagation(); if (galViewer) { galViewer.i = (galViewer.i + galViewer.files.length - 1) % galViewer.files.length; showCgViewer(); } };
$('#cg-viewer-next').onclick = e => { e.stopPropagation(); if (galViewer) { galViewer.i = (galViewer.i + 1) % galViewer.files.length; showCgViewer(); } };
$('#cg-viewer-close').onclick = e => { e.stopPropagation(); closeCgViewer(); };
galEl.viewer.onclick = () => closeCgViewer();
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (!roomEl.hidden) closeRoom(); else if (!galEl.viewer.hidden) closeCgViewer(); else if (!galEl.root.hidden) closeGallery(); }
  else if (galViewer && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) (e.key === 'ArrowRight' ? $('#cg-viewer-next') : $('#cg-viewer-prev')).click();
});

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  switch (b.dataset.act) {
    case 'new': newGame(chapterIds()[0]); break;
    case 'continue': loadSave('auto'); break;
    case 'save': openPanel('存檔', body => slotList(body, 'save')); break;
    case 'load': openPanel('讀檔', body => slotList(body, 'load')); break;
    case 'history': openHistory(); break;
    case 'hideui': setUiHidden(!uiHidden); break;
    case 'skip': if (!skipMode) setAuto(false); skipMode = !skipMode; syncSkipBtn(); break;
    case 'mute': setMute(!muted); break;
    case 'auto': setAuto(!autoMode); break;
    case 'qsave': quickSave(); break;
    case 'qload': quickLoad(); break;
    case 'fullscreen': toggleFullscreen(); break;
    case 'title': askTitle(); break;
    case 'ask-save': closeAsk(); quickSave(); toTitle(); break;
    case 'ask-leave': closeAsk(); toTitle(); break;
    case 'ask-cancel': closeAsk(); break;
    case 'gallery': openGallery('sum'); break;
    case 'chapters': openGallery('ch'); break;
    case 'endings': openGallery('end'); break;
    case 'clear':
      if (confirm('這會刪除所有存檔、已讀與章節解鎖記錄，無法復原。（結局列表會保留）')) {
        ['read', 'unlocked', 'save_auto', 'save_quick', ...Array.from({ length: SLOTS }, (_, i) => 'save_' + (i + 1))].forEach(LS.del);
        read = {}; toTitle();
      }
      break;
    case 'settings': openPanel('遊戲設定', settingsPanel); break;
    case 'export': exportSaves(); break;
    case 'import': $('#import-file').click(); break;
    case 'closepanel': closePanel(); break;
  }
});

// ---------- 初始化 ----------
function fit() {
  const s = Math.min(innerWidth / 1216, innerHeight / 832);
  stage.style.transform = `translate(-50%,-50%) scale(${s})`;
}
addEventListener('resize', fit); fit();
// 舞台是 overflow:hidden，但瀏覽器在點擊、聚焦時仍可能把它「捲」一點，畫面就會整個偏移；一旦被捲動就歸零
stage.addEventListener('scroll', () => { if (stage.scrollTop || stage.scrollLeft) { stage.scrollTop = 0; stage.scrollLeft = 0; } });

// ---------- 試玩模式（編輯器的「從這一句試玩」）----------
// 編輯器傳來 {type:'playtest', chapter, text, line, V, flags}：用「還沒存檔的」章節文字，從第 line 行開始播
if (PLAYTEST) addEventListener('message', async e => {
  if (e.origin !== location.origin || !e.data || e.data.type !== 'playtest' || !chars) return;
  const m = e.data;
  cache[m.chapter] = parse(m.text);
  cur = cache[m.chapter];
  const ops = cur.ops;
  let idx = ops.findIndex(o => o.line === m.line && (o.t === 'marquee' || o.t === 'title'));   // 選的就是動畫／標題卡那一行：從它開始播
  if (idx < 0) idx = ops.findIndex(o => o.line >= m.line && isBlock(o));
  if (idx < 0) idx = ops.findIndex(o => o.line >= m.line);
  if (idx < 0) idx = ops.length;
  const V = m.V || blankV();
  S = { chapter: m.chapter, idx, flags: m.flags || {}, V: blankV(), history: [] };
  busy = true;
  await withLoading([...assetsOfV(V), ...assetsOf(cur, idx, 30)], '載入試玩');
  busy = false;
  closePanel(); startPlay(); applyV(V); lastBlock = null;
  run();
});

// ---------- 場景編輯器預覽 ----------
// 編輯器傳來 {type:'render', V, say:{who,text} | choice:[文字…]}，這裡只負責把畫面畫出來
function previewRender(m) {
  S.V = blankV();
  applyV(m.V || blankV());
  el.choices.style.display = 'none'; el.box.style.display = 'none'; el.mark.style.display = 'none';
  if (m.choice) {
    el.choices.innerHTML = '';
    m.choice.forEach(t => { const b = document.createElement('button'); b.textContent = t; el.choices.appendChild(b); });
    el.choices.style.display = 'flex';
  } else if (m.say) {
    const c = m.say.who ? chars[m.say.who] : null;
    el.box.style.display = 'block';
    el.name.style.display = c ? 'block' : 'none';
    if (c) { el.name.textContent = c.name; el.name.style.color = m.nameColor || c.color || '#fff'; }   // nameColor：編輯器預覽「還沒存檔的顏色」用
    el.text.textContent = m.say.text;
    el.mark.style.display = 'block';
  }
}
if (EDITOR) addEventListener('message', e => {
  if (e.origin !== location.origin || !e.data || e.data.type !== 'render' || !S) return;
  previewRender(e.data);
});

(async function init() {
  try {
    cfg = await getJSON('chapters/index.json');
    chars = await getJSON('chars.json');
  } catch (e) {
    document.body.insertAdjacentHTML('beforeend',
      '<p style="color:#fff;padding:24px;position:absolute;z-index:99">載入失敗：請不要直接雙擊 index.html，改用 啟動遊戲.bat 開啟本機伺服器。<br>' + e.message + '</p>');
    return;
  }
  document.title = cfg.title;
  $('#game-title').textContent = cfg.title;
  $('#game-subtitle').textContent = cfg.subtitle || '';
  if (cfg.titleBg) el.title.style.backgroundImage = `url(${DIR.bg + cfg.titleBg})`;
  const sl = $('#game-sublogo');   // 舊版快取的 index.html 可能沒有這個元素，不要因此中斷
  if (cfg.titleSubLogo && sl) { sl.onload = fitTitleLogos; sl.src = DIR.bg + cfg.titleSubLogo; sl.hidden = false; }
  if (cfg.titleLogo) { const lg = $('#game-logo'); lg.onload = fitTitleLogos; lg.src = DIR.bg + cfg.titleLogo; lg.hidden = false; $('#game-title').hidden = true; }
  // 立繪不一定會經過預先載入（例如小房間），本機開啟時先把登記的立繪全部確認一次
  if (LOCAL) await Promise.all(Object.values(chars).flatMap(c => Object.values(c.sprites || {}))
    .map(f => fetch(DIR.chars + f, { cache: 'no-cache' }).then(r => r.blob()).catch(() => {})));
  setMute(muted);
  if (!canFullscreen()) $('#btn-full').hidden = true;      // iPhone Safari 等不支援網頁全螢幕
  S = { chapter: null, idx: 0, flags: {}, V: blankV(), history: [] };   // 標題畫面階段也要有可用狀態
  if (PLAYTEST) {   // 試玩：不走標題畫面，等編輯器傳來要播的章節
    document.body.classList.add('playtest');
    el.title.classList.add('hidden');
    if (loadingEl) loadingEl.style.display = 'none';
    parent.postMessage({ type: 'ready' }, location.origin);
    return;
  }
  if (EDITOR) {   // 編輯器預覽：不走標題畫面與載入流程
    document.body.classList.add('editor');
    el.title.classList.add('hidden');
    if (loadingEl) loadingEl.style.display = 'none';
    parent.postMessage({ type: 'ready' }, location.origin);
    return;
  }
  // 首次載入：先等標題畫面的圖（有進度條），標題音樂與第一章在背景載入
  $('#loading-title').textContent = cfg.title;
  await loadThemes();
  applyTitleBg();
  await withLoading([themeNow().bg, cfg.titleLogo, cfg.titleSubLogo].filter(Boolean).map(n => DIR.bg + n), '載入中', true);
  toTitle();
  await hideLoading();
  if (themeNow().bgm) loadAsset(DIR.bgm + themeNow().bgm);
  preload(chapterIds()[0]);
})();
})();
