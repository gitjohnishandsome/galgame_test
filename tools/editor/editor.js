// 場景編輯器：點一行劇情 → 預覽那一句的畫面 → 點素材套用，自動改寫劇情檔的 @ 指令
(() => {
'use strict';
const $ = s => document.querySelector(s);
const POS = ['left', 'center', 'right'];
const POS_NAME = { left: '左', center: '中', right: '右' };
const DIRS = { bg: '/assets/bg/', cg: '/assets/cg/', chars: '/assets/chars/', bgm: '/assets/bgm/', se: '/assets/se/', voice: '/assets/voice/' };
const url = (dir, name) => DIRS[dir] + name.split('/').map(encodeURIComponent).join('/');

let cfg, chars = {}, assets = {};
let chapterId = null, lines = [], trailingNL = true, savedText = '';
let sel = 0, tab = 'bg', pvReady = false;
const stateCache = new Map();          // 預覽用的畫面狀態快取（改劇情時清掉）
let editIdx = null, editNew = false;     // 正在編輯的那一行（editNew = 剛新增、還沒填內容）
const undoStack = [];
let kinds = [];

// ---------- 解析 ----------
// ---------- 文字鎖定：預設不能改台詞、旁白、作者註解（文字交給寫作工具），其他功能照常；工具列「文字」可解鎖 ----------
let textLocked = true;
try { textLocked = localStorage.getItem('textLocked') !== '0'; } catch (e) {}
const isTextKind = k => k === 'say' || k === 'comment';
function textGuard(k) {
  if (!textLocked || (k != null && !isTextKind(k))) return true;
  status('文字已鎖定：台詞與旁白請到寫作工具修改（或按工具列「🔒 文字」解鎖）', 'err');
  return false;
}
function applyLock() {
  const b = $('#btn-lock');
  b.textContent = textLocked ? '🔒 文字已鎖定' : '🔓 文字已解鎖';
  b.classList.toggle('on', !textLocked);
  b.title = textLocked ? '台詞、旁白、註解目前不能在這裡修改，請用「開啟寫作工具」。點一下可解鎖' : '目前可以直接改台詞。點一下重新鎖定';
  $('#btn-add').disabled = textLocked; $('#btn-import').disabled = textLocked;
}

function classify() {
  kinds = []; let inChoice = false;
  for (const l of lines) {
    const t = l.trim(); let k;
    if (!t) k = 'blank';
    else if (t[0] === '#') k = 'comment';
    else if (t[0] === '*') k = 'label';
    else if (/^@choice\b/.test(t)) { k = 'choiceStart'; inChoice = true; }
    else if (/^@endchoice\b/.test(t)) { k = 'choiceEnd'; inChoice = false; }
    else if (inChoice && t[0] === '-') k = 'opt';
    else if (t[0] === '@') k = 'cmd';
    else k = 'say';
    kinds.push(k);
  }
  stateCache.clear();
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

function parseCmd(line) {
  const m = line.trim().match(/^@(\w+)\s*(.*)$/);
  if (!m) return { name: '', args: [] };
  // 檔名含空白時，先照引擎的規則切出檔名，再還原成真正的檔名（讓比對素材清單、套用時的取代都能正確運作）
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  return { name: m[1], args: normArg(m[1], m[2].trim()).split(/\s+/).filter(Boolean).map(dec) };
}
function sayInfo(line) {
  const d = line.trim().match(/^([^：:]{1,30})[：:]\s*(.*)$/);
  if (d) {
    const key = Object.keys(chars).find(k => k === d[1] || chars[k].name === d[1]);
    if (key) return { who: key, text: d[2] };
  }
  return { who: null, text: line.trim() };
}
// @pic 的選項 → 畫面狀態（和 engine.js 的 picState 一樣）
function picState(a, cur) {
  if (a[0] === 'off') {           // @pic off = 全部收起；@pic off left / right = 只刪那一邊的，剩下那張移到中間
    if (!cur || !cur.prev || !/^(left|right)$/.test(a[1] || '')) return null;
    return { name: a[1] === 'left' ? cur.name : cur.prev, pos: 'center', above: cur.above, prev: null };
  }
  const push = a.includes('push');
  const pos = a.slice(1).find(x => /^(left|center|right)$/.test(x)) || (push ? 'right' : 'center');
  return { name: a[0], pos, above: a.includes('above'), prev: push && cur ? cur.name : null };
}
// @cg 的運鏡選項（和 engine.js 的 cgFxOf 一樣）
const cgFxOf = a => { const dir = a.slice(1).find(x => /^(up|down|left|right)$/.test(x)); return dir ? { dir, sec: Number(a.slice(1).find(x => /^\d/.test(x))) || 8, pic: a.includes('pic') } : null; };
const CG_FX = [['', '不運鏡（靜止）'], ['up', '由下往上'], ['down', '由上往下'], ['right', '由左往右'], ['left', '由右往左']];
const blankV = () => ({ bg: null, cg: null, cgFx: null, pic: null, bgm: null, loops: [], spr: { left: null, center: null, right: null } });
function applyCmd(V, c) {
  const a = c.args;
  switch (c.name) {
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
      V.spr[pos] = { c: a[0], e: a[1] };
      break;
    }
    case 'hide':
      for (const p of POS) if (a[0] === 'all' || p === a[0] || (V.spr[p] && V.spr[p].c === a[0])) V.spr[p] = null;
      break;
  }
}

// 目前選取的行對應的「顯示行」：玩家真正會看到畫面的那句台詞或選項
function displayIndex(i) {
  if (kinds[i] === 'opt' || kinds[i] === 'choiceEnd') {
    for (let k = i; k >= 0; k--) if (kinds[k] === 'choiceStart') return k;
  }
  for (let k = i; k < lines.length; k++) if (kinds[k] === 'say' || kinds[k] === 'choiceStart') return k;
  return lines.length;
}
// ---------- 修改劇情 ----------
function mutate(fn) {
  undoStack.push({ lines: lines.slice(), sel });
  if (undoStack.length > 200) undoStack.shift();
  fn();
  classify(); renderAll();
}
function undo() {
  const u = undoStack.pop();
  if (!u) return;
  editIdx = null; editNew = false;
  lines = u.lines; sel = Math.min(u.sel, lines.length - 1);
  classify(); renderAll();
}
// 套用一條指令：往上找「上一句台詞 / 標籤 / 選項」之後、顯示行之前的那一段（只會有指令、空行、註解），
// 裡面有同類的指令就取代，沒有就插在顯示行前面
function upsertCmd(text, matcher) {
  const j = displayIndex(sel);
  let b = j;
  while (b > 0 && (kinds[b - 1] === 'cmd' || kinds[b - 1] === 'blank' || kinds[b - 1] === 'comment')) b--;
  for (let k = b; k < j; k++) {
    if (matcher(parseCmd(lines[k]))) { lines[k] = text; return; }
  }
  lines.splice(j, 0, text);
  sel = j + 1;     // 顯示行往後挪了一格，選取跟著走
}
const apply = (text, matcher) => mutate(() => upsertCmd(text, matcher));

let cgFx = '', cgSec = 8;     // 套用 CG 時的運鏡：方向（''=靜止）與秒數
let bgMode = '';     // 背景轉場：'' = 淡入淡出（預設）、'cut' = 直接切換、'black' = 變黑再亮
const setBg = n => apply(`@bg ${n}${bgMode ? ' ' + bgMode : ''}`, c => c.name === 'bg');
const setCg = n => apply(`@cg ${n}${cgFx ? ' ' + cgFx + ' ' + cgSec : ''}`, c => c.name === 'cg');
const setPic = (n, pos) => apply(`@pic ${n}${pos && pos !== 'center' ? ' ' + pos : ''}`, c => c.name === 'pic');
const pushPic = n => apply(`@pic ${n} push`, c => c.name === 'pic' && c.args.includes('push'));   // 只取代同一處的上一個 push，不蓋掉底下那張原本的 @pic
let bgmFade = '';    // 音樂漸變秒數（留空 = 使用預設）
let seFade = '';     // 循環音效的淡入 / 淡出秒數（留空 = 預設）
const loopSe = n => apply(`@se ${n} loop${seFade !== '' ? ' ' + seFade : ''}`, c => c.name === 'se' && c.args[0] === n && c.args[1] === 'loop');
function stopLoopAt(name) {
  const j = displayIndex(sel);
  let b = j;
  while (b > 0 && (kinds[b - 1] === 'cmd' || kinds[b - 1] === 'blank' || kinds[b - 1] === 'comment')) b--;
  for (let k = b; k < j; k++) {
    if (kinds[k] !== 'cmd') continue;
    const c = parseCmd(lines[k]);
    if (c.name === 'se' && c.args[0] === name && c.args[1] === 'loop') { deleteLine(k); return; }
  }
  mutate(() => { lines.splice(j, 0, `@se off ${name}${seFade !== '' ? ' ' + seFade : ''}`); sel = j + 1; });
}
const setVoice = n => apply(`@voice ${n}`, c => c.name === 'voice');
// 這一句目前套用的語音：往上找「上一句台詞之後、這一句之前」那一段裡的 @voice（有幾個取最後一個；@voice off 視為沒有）
function voiceAt(j) {
  let b = j;
  while (b > 0 && (kinds[b - 1] === 'cmd' || kinds[b - 1] === 'blank' || kinds[b - 1] === 'comment')) b--;
  let found = null;
  for (let k = b; k < j; k++) if (kinds[k] === 'cmd') { const c = parseCmd(lines[k]); if (c.name === 'voice') found = { line: k, name: c.args[0] && c.args[0] !== 'off' ? c.args[0] : null }; }
  return found;
}
const setBgm = n => apply(`@bgm ${n}${bgmFade !== '' ? ' ' + bgmFade : ''}`, c => c.name === 'bgm');
const addSe = n => mutate(() => { const j = displayIndex(sel); lines.splice(j, 0, `@se ${n}`); sel = j + 1; });
function showSprite(char, expr, pos) {
  apply(`@show ${char} ${expr} ${pos}`, c =>
    (c.name === 'show' && ((c.args[2] || 'center') === pos || c.args[0] === char)) || (c.name === 'hide' && c.args[0] === pos));
}
// 全部消失：先把這一段裡舊的 @show / @hide 清掉（不然排在後面的 @show 會讓立繪又出現），再寫一行 @hide all
function hideAll() {
  mutate(() => {
    let j = displayIndex(sel), b = j;
    while (b > 0 && (kinds[b - 1] === 'cmd' || kinds[b - 1] === 'blank' || kinds[b - 1] === 'comment')) b--;
    for (let k = j - 1; k >= b; k--) {
      const c = parseCmd(lines[k]);
      if (kinds[k] === 'cmd' && (c.name === 'show' || c.name === 'hide')) { lines.splice(k, 1); j--; }
    }
    lines.splice(j, 0, '@hide all');
    sel = j + 1;
  });
}
// 讓某個位置的立繪消失：在這一句前面「加」一行 @hide（不能取代前面的 @show，否則更早之前的 @show 會冒出來）
function hideSprite(pos) {
  mutate(() => {
    let j = displayIndex(sel), b = j;
    while (b > 0 && (kinds[b - 1] === 'cmd' || kinds[b - 1] === 'blank' || kinds[b - 1] === 'comment')) b--;
    for (let k = j - 1; k >= b; k--) {
      const c = parseCmd(lines[k]);
      if (kinds[k] === 'cmd' && c.name === 'hide' && c.args[0] === pos) { lines.splice(k, 1); j--; }   // 去掉重複的
    }
    lines.splice(j, 0, `@hide ${pos}`);
    sel = j + 1;
  });
}
function deleteLine(i) { mutate(() => { lines.splice(i, 1); if (sel > i) sel--; sel = Math.max(0, Math.min(sel, lines.length - 1)); }); }

// ---------- 畫面 ----------
function curPos() { return (document.querySelector('input[name=pos]:checked') || {}).value || 'center'; }
const isDirty = () => joinText() !== savedText;
const joinText = () => lines.join('\n') + (trailingNL ? '\n' : '');

// 記住上次編輯到哪一章、哪一行，下次開編輯器直接回到那裡（存在這個瀏覽器的 localStorage）
const LAST_KEY = 'gal_editor_last';
function rememberPos() {
  if (!chapterId || !lines.length) return;
  try { localStorage.setItem(LAST_KEY, JSON.stringify({ id: chapterId, line: sel, text: lines[sel] || '' })); } catch (e) {}
}
function lastPos() { try { return JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); } catch (e) { return null; } }
// 上次那一行如果位置變了（章節在別處被改過），用內容找最近的同一行
function findLastLine(p) {
  if (lines[p.line] === p.text) return p.line;
  let best = -1;
  if (p.text.trim()) lines.forEach((t, i) => { if (t === p.text && (best < 0 || Math.abs(i - p.line) < Math.abs(best - p.line))) best = i; });
  return best >= 0 ? best : Math.max(0, Math.min(p.line, lines.length - 1));
}
function renderAll() {
  rememberPos();
  renderLines(); renderRefBar(); renderChips(); renderAssets(); sendPreview(); updateDirty();
}
function updateDirty() {
  $('#btn-save').classList.toggle('dirty', isDirty());
  $('#btn-save').textContent = isDirty() ? '儲存（有未存的修改）' : '儲存';
  $('#btn-undo').disabled = !undoStack.length;
}

// ---------- 分支與流程：選項、標籤、跳轉、旗標 ----------
const labelName = line => line.trim().slice(1).trim();
function labelMap() { const m = {}; kinds.forEach((k, i) => { if (k === 'label') m[labelName(lines[i])] = i; }); return m; }
function parseOpt(line) { const m = line.trim().match(/^-\s*(.+?)\s*->\s*(\S+)$/); return m ? { text: m[1], target: m[2] } : null; }
function parseIf(line) { const m = line.trim().match(/^@if\s+(\w+)\s*(==|!=|>=|<=|>|<)\s*(\S+)\s*->\s*(\S+)$/); return m ? { key: m[1], op: m[2], val: m[3], target: m[4] } : null; }
// 這一行會跳去哪裡（只有選項、@jump、@if 有）
function targetOf(i) {
  const k = kinds[i];
  if (k === 'opt') { const o = parseOpt(lines[i]); return o && o.target; }
  if (k === 'cmd') {
    const c = parseCmd(lines[i]);
    if (c.name === 'jump') return c.args[0] || null;
    if (c.name === 'if') { const f = parseIf(lines[i]); return f && f.target; }
  }
  return null;
}
function blockStartOf(i) {
  for (let k = i; k >= 0; k--) { if (kinds[k] === 'choiceStart') return k; if (kinds[k] !== 'opt' && kinds[k] !== 'choiceEnd') return i; }
  return i;
}
function blockEndOf(s) { let e = s + 1; while (e < lines.length && kinds[e] !== 'choiceEnd') e++; return Math.min(e, lines.length - 1); }
function refsTo(name) {
  const out = [];
  kinds.forEach((k, i) => { if (targetOf(i) === name) out.push(k === 'opt' ? blockStartOf(i) : i); });
  return [...new Set(out)];
}
const isTerminator = p => kinds[p] === 'choiceEnd' || (kinds[p] === 'cmd' && ['jump', 'chapter', 'end'].includes(parseCmd(lines[p]).name));

// 預覽用的畫面狀態（可辨認分支）：在某個標籤底下的句子，起點是「第一個跳到這個標籤的地方」的畫面，而不是檔案上一句的畫面
function stateAt(j) { return stateAtGuard(Math.min(j, lines.length), new Set()); }
function stateAtGuard(j, seen) {
  if (stateCache.has(j)) return JSON.parse(JSON.stringify(stateCache.get(j)));
  let L = -1;
  for (let i = j - 1; i >= 0; i--) if (kinds[i] === 'label') { L = i; break; }
  let V;
  if (L < 0) V = blankV();
  else if (seen.has(L)) V = blankV();                                         // 迴圈保護
  else {
    seen.add(L);
    let p = L - 1; while (p >= 0 && (kinds[p] === 'blank' || kinds[p] === 'comment')) p--;
    const falls = p >= 0 && !isTerminator(p);                                  // 上一段沒有跳走 → 直接接下來
    const refs = refsTo(labelName(lines[L])).filter(r => r < L || true);
    if (!falls && refs.length) V = stateAtGuard(Math.min(...refs), seen);      // 取最前面那個跳轉點當起點
    else V = stateAtGuard(L, seen);
    seen.delete(L);
  }
  for (let i = L + 1; i < j && i < lines.length; i++) if (kinds[i] === 'cmd') applyCmd(V, parseCmd(lines[i]));
  stateCache.set(j, JSON.parse(JSON.stringify(V)));
  return V;
}

function renderRefBar() {
  const bar = $('#refbar'); bar.textContent = '';
  const k = kinds[sel];
  if (k === undefined) return;
  const lm = labelMap();
  const add = (t, cls) => { const s = document.createElement('span'); s.textContent = t; if (cls) s.className = cls; bar.appendChild(s); };
  const link = (t, line) => { const b = document.createElement('button'); b.textContent = t; b.onclick = () => { sel = line; renderAll(); }; bar.appendChild(b); };
  if (k === 'label') {
    const name = labelName(lines[sel]), r = refsTo(name);
    add(`標籤「${name}」：`);
    if (!r.length) add('沒有任何地方跳到這裡（主線，或還沒接起來）', 'warn');
    else { add(`被 ${r.length} 處跳到 `); r.forEach(x => link(`第${x + 1}行`, x)); }
  } else {
    const t = targetOf(sel);
    if (!t) return;
    if (t.includes('/')) add(`→ 另一個章節：${t}`);
    else if (t in lm) { add(`→ 標籤「${t}」 `); link(`前往第${lm[t] + 1}行`, lm[t]); }
    else add(`⚠ 找不到標籤「${t}」，玩家選到這裡會卡住`, 'bad');
  }
}

// ----- 共用的小零件 -----
function modalBox() { const m = $('#edit-modal'), b = m.querySelector('.box'); b.textContent = ''; return { m, b }; }
function field(label, el) { const l = document.createElement('label'); l.className = 'fld'; l.append(document.createTextNode(label + ' '), el); return l; }
function mkSelect(items, value) {
  const s = document.createElement('select');
  items.forEach(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; s.appendChild(o); });
  s.value = value; return s;
}
function mkInput(value, ph, w) { const i = document.createElement('input'); i.type = 'text'; i.value = value || ''; if (ph) i.placeholder = ph; if (w) i.style.width = w; return i; }
function modalButtons(box, onOk, okText) {
  const msg = document.createElement('div'); msg.className = 'msg-err'; box.appendChild(msg);
  const btns = document.createElement('div'); btns.className = 'btns';
  const ok = document.createElement('button'); ok.textContent = okText || '確定';
  const no = document.createElement('button'); no.textContent = '取消';
  ok.onclick = () => { msg.textContent = ''; const err = onOk(); if (err) msg.textContent = err; };
  no.onclick = () => { closeEditModal(); };
  btns.append(ok, no); box.appendChild(btns);
  return msg;
}
function modalKeys(m, confirm) {
  m.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); confirm(); }
  };
}
const LABEL_OK = /^[^\s*@#<>\/\\]{1,40}$/;
// 流程指令預設插入位置：選取行的後面；選到選項區塊的話放在整個區塊後面
function flowInsertPos() { return (kinds[sel] === 'choiceStart' || kinds[sel] === 'opt' || kinds[sel] === 'choiceEnd') ? blockEndOf(blockStartOf(sel)) + 1 : Math.min(lines.length, sel + 1); }

// ----- 選項區塊 -----
function showChoiceModal(startIdx) {
  const isNew = startIdx == null;
  const { m, b } = modalBox();
  let s = startIdx, e = -1, opts = [];
  if (!isNew) {
    e = blockEndOf(s);
    for (let k = s + 1; k < e; k++) if (kinds[k] === 'opt') opts.push(parseOpt(lines[k]) || { text: lines[k].trim().replace(/^-\s*/, ''), target: '' });
  } else opts = [{ text: '', target: '' }, { text: '', target: '' }];
  const lm = labelMap(), names = Object.keys(lm);
  const h = document.createElement('h3'); h.textContent = isNew ? '新增選項區塊' : '編輯選項區塊'; b.appendChild(h);
  const hint = document.createElement('div'); hint.className = 'ctx';
  hint.textContent = '每個選項要寫：顯示給玩家看的文字，以及選了之後跳到哪個標籤。跳轉位置如果選「新增標籤」，編輯器會自動在選項區塊後面建立那一段劇情的空白版本。';
  b.appendChild(hint);
  const list = document.createElement('div'); list.className = 'opt-list'; b.appendChild(list);
  const rows = opts.map(o => {
    const known = o.target && names.includes(o.target);
    const mode = !o.target ? '' : known ? o.target : o.target.includes('/') ? '__other__' : '__new__';
    return { text: o.text, mode, custom: known ? '' : o.target };
  });
  const draw = () => {
    list.textContent = '';
    rows.forEach((r, i) => {
      const row = document.createElement('div'); row.className = 'opt-row';
      const tx = mkInput(r.text, `選項 ${i + 1} 的文字`); tx.oninput = () => { r.text = tx.value; };
      const sl = mkSelect([['', '（選擇跳轉位置）'], ...names.map(n => [n, `→ ${n}`]), ['__new__', '＋新增標籤…'], ['__other__', '→ 其他章節的標籤…']], r.mode);
      const cu = mkInput(r.custom, r.mode === '__other__' ? '章節id/標籤，例如 ch2/start' : '新標籤名稱（例如 look）', '150px');
      cu.oninput = () => { r.custom = cu.value; };
      const sync = () => { cu.hidden = !(r.mode === '__new__' || r.mode === '__other__'); cu.placeholder = r.mode === '__other__' ? '章節id/標籤，例如 ch2/start' : '新標籤名稱（例如 look）'; };
      sl.onchange = () => { r.mode = sl.value; sync(); }; sync();
      const up = document.createElement('button'); up.textContent = '↑'; up.disabled = i === 0; up.onclick = () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); };
      const dn = document.createElement('button'); dn.textContent = '↓'; dn.disabled = i === rows.length - 1; dn.onclick = () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); };
      const rm = document.createElement('button'); rm.textContent = '✕'; rm.title = '刪除這個選項'; rm.disabled = rows.length <= 1; rm.onclick = () => { rows.splice(i, 1); draw(); };
      row.append(tx, sl, cu, up, dn, rm); list.appendChild(row);
    });
  };
  draw();
  const add = document.createElement('button'); add.textContent = '＋新增選項'; add.onclick = () => { rows.push({ text: '', mode: '', custom: '' }); draw(); };
  b.appendChild(add);
  const merge = mkSelect([['', '（不接，之後自己寫）'], ...names.map(n => [n, `@jump ${n}`])], '');
  b.appendChild(field('新建立的段落結尾自動接到', merge));

  const confirm = () => {
    const out = [], news = [];
    for (const r of rows) {
      const text = r.text.trim();
      if (!text) return '有選項還沒填文字';
      let target = r.mode;
      if (r.mode === '__new__' || r.mode === '__other__') target = r.custom.trim();
      if (!target) return `選項「${text}」還沒選跳轉位置`;
      if (r.mode === '__new__') {
        if (!LABEL_OK.test(target)) return `標籤名稱「${target}」不能含空白或 * @ # < > / \\ 等符號`;
        if (names.includes(target)) { r.mode = target; }
        else if (news.some(n => n.name === target)) { /* 多個選項共用同一個新標籤：只建立一次 */ }
        else news.push({ name: target, text });
      }
      if (r.mode === '__other__' && !target.includes('/')) return `「${target}」要寫成 章節id/標籤，例如 ch2/start`;
      out.push({ text, target });
    }
    const block = ['@choice', ...out.map(o => `- ${o.text} -> ${o.target}`), '@endchoice'];
    const stubs = [];
    news.forEach(n => { stubs.push('', `*${n.name}`, `（在這裡寫「${n.text}」之後的劇情）`); if (merge.value) stubs.push(`@jump ${merge.value}`); });
    closeEditModal();
    mutate(() => {
      if (isNew) { const at = flowInsertPos(); lines.splice(at, 0, ...block, ...stubs); sel = at; }
      else { lines.splice(s, e - s + 1, ...block, ...stubs); sel = s; }
    });
    return '';
  };
  modalButtons(b, confirm, isNew ? '建立' : '確定');
  modalKeys(m, confirm);
  m.hidden = false;
}

// ----- 其他流程指令：跳轉、旗標、條件、結局、換章節 -----
const FLOW_TITLES = { jump: '跳轉（@jump）', set: '設定旗標（@set）', if: '條件跳轉（@if）', ending: '結局（@ending）', chapter: '換章節（@chapter）' };
function showFlowModal(kind, i) {
  const isNew = i == null;
  const { m, b } = modalBox();
  const names = Object.keys(labelMap());
  const cur = isNew ? { name: kind, args: [] } : parseCmd(lines[i]);
  const h = document.createElement('h3'); h.textContent = (isNew ? '新增：' : '編輯：') + FLOW_TITLES[kind]; b.appendChild(h);
  const note = document.createElement('div'); note.className = 'ctx'; b.appendChild(note);
  const targetSel = (value, withOther) => {
    const known = value && names.includes(value);
    const s = mkSelect([['', '（選擇標籤）'], ...names.map(n => [n, `→ ${n}`]), ['__other__', '→ 其他章節的標籤…']], known ? value : value ? '__other__' : '');
    const c = mkInput(known ? '' : value, '章節id/標籤，例如 ch2/start', '170px');
    const sync = () => { c.hidden = s.value !== '__other__'; }; s.onchange = sync; sync();
    return { s, c, get: () => (s.value === '__other__' ? c.value.trim() : s.value) };
  };
  let build;
  if (kind === 'jump') {
    note.textContent = '跳到同一章節裡的某個標籤；一般用在選項分支走完之後，匯合回主線。';
    const t = targetSel(cur.args[0] || '');
    b.appendChild(field('跳到', t.s)); b.appendChild(t.c);
    build = () => { const v = t.get(); return v ? `@jump ${v}` : null; };
  } else if (kind === 'set') {
    note.textContent = '記錄玩家的選擇，之後用「條件跳轉」判斷。例如好感度 love += 1。';
    const mm = (!isNew && lines[i].trim().match(/^@set\s+(\w+)\s*(\+=|-=|=)\s*(.+)$/)) || [];
    const key = mkInput(mm[1] || '', '旗標名稱（英文，例如 trust）', '150px');
    const op = mkSelect([['=', '＝（設為）'], ['+=', '＋＝（增加）'], ['-=', '－＝（減少）']], mm[2] || '=');
    const val = mkInput(mm[3] || '1', '值（數字或文字）', '110px');
    b.append(field('旗標', key), field('動作', op), field('值', val));
    build = () => (/^\w+$/.test(key.value.trim()) && val.value.trim() ? `@set ${key.value.trim()}${op.value}${val.value.trim()}` : null);
  } else if (kind === 'if') {
    note.textContent = '如果條件成立就跳到指定標籤；不成立就繼續往下讀。沒有「否則」，要用下一行的 @jump 處理。';
    const f = (!isNew && parseIf(lines[i])) || {};
    const key = mkInput(f.key || '', '旗標名稱', '130px');
    const op = mkSelect(['==', '!=', '>=', '<=', '>', '<'].map(x => [x, x]), f.op || '>=');
    const val = mkInput(f.val || '1', '值', '90px');
    const t = targetSel(f.target || '');
    b.append(field('如果', key), field('', op), field('', val), field('就跳到', t.s)); b.appendChild(t.c);
    build = () => (/^\w+$/.test(key.value.trim()) && val.value.trim() && t.get() ? `@if ${key.value.trim()} ${op.value} ${val.value.trim()} -> ${t.get()}` : null);
  } else if (kind === 'ending') {
    note.textContent = '記錄玩家達成的結局（會出現在標題畫面的「結局列表」），並顯示結局橫幅，玩家點擊後繼續往下。';
    const nm = mkInput(cur.args.join(' '), '結局名稱，例如 平安抵達', '220px');
    b.appendChild(field('結局名稱', nm));
    build = () => (nm.value.trim() ? `@ending ${nm.value.trim()}` : null);
  } else if (kind === 'chapter') {
    note.textContent = '直接跳到另一章（也可以指定那一章的標籤）。不寫的話，章節結尾會自動接下一章。';
    const ids = (cfg.chapters || []).map(c => [c.id, `${c.id}　${c.title}`]);
    const ch = mkSelect(ids, cur.args[0] || (ids[0] && ids[0][0]) || '');
    const lb = mkInput(cur.args[1] || '', '標籤（可留空）', '130px');
    b.append(field('章節', ch), field('標籤', lb));
    build = () => `@chapter ${ch.value}${lb.value.trim() ? ' ' + lb.value.trim() : ''}`;
  }
  const confirm = () => {
    const text = build();
    if (!text) return '還有欄位沒填好';
    closeEditModal();
    if (isNew) mutate(() => { const at = flowInsertPos(); lines.splice(at, 0, text); sel = at; });
    else mutate(() => { lines[i] = text; });
    return '';
  };
  modalButtons(b, confirm, isNew ? '插入' : '確定');
  modalKeys(m, confirm);
  m.hidden = false;
}

// ----- 標籤：新增、改名（連同所有引用一起改）-----
function addLabel(at0, from) {
  const name = (prompt('新標籤的名稱（不能含空白或 * @ # < > / \\）：') || '').trim();
  if (!name) return;
  if (!LABEL_OK.test(name)) { alert('標籤名稱不能含空白或 * @ # < > / \\ 等符號'); return; }
  if (name in labelMap()) { alert('已經有這個標籤了'); return; }
  let note = '';
  mutate(() => {
    let at = at0 === undefined ? flowInsertPos() : at0;
    if (from) {                                             // 從來源段落自動接一行 @jump 到新段落
      let last = from.end; while (last >= from.start && (kinds[last] === 'blank' || kinds[last] === 'comment')) last--;
      if (last >= (from.label === null ? from.start : from.start + 1) && !isTerminator(last)) { lines.splice(last + 1, 0, `@jump ${name}`); at++; note = `，並在「${from.name}」結尾加了 @jump ${name}`; }
      else note = last >= (from.label === null ? from.start : from.start + 1) ? `（「${from.name}」已經是跳轉、選項或結局結尾，沒有自動接線，請自己加）` : `（「${from.name}」還是空的，沒有自動接線）`;
    }
    lines.splice(at, 0, '', `*${name}`); sel = at + 1;
  });
  if (from) status(`已新增段落「${name}」${note}。還沒存檔，按儲存才會寫進檔案`, 'ok');
  refreshOutline();
}
// 其他章節有沒有引用這一章的這個標籤（@jump 章/標籤、-> 章/標籤、@chapter 章 標籤）：只檢查、列出，不會去改別的章節檔
async function outsideRefs(label) {
  const hits = [];
  for (const c of (cfg && cfg.chapters) || []) {
    if (c.id === chapterId) continue;
    let text; try { text = (await api('/api/chapter/' + encodeURIComponent(c.id))).text.replace(/\r\n/g, '\n'); } catch (e) { continue; }
    text.split('\n').forEach((l, n) => {
      const t = l.trim();
      if (t.includes(chapterId + '/' + label) || new RegExp('^@chapter\\s+' + chapterId + '\\s+' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$').test(t)) hits.push(`${c.id} 第 ${n + 1} 行：${t}`);
    });
  }
  return hits;
}
async function renameLabel(i) {
  const old = labelName(lines[i]);
  const nn = (prompt(`把標籤「${old}」改名為（所有跳轉到它的地方會一起更新）：`, old) || '').trim();
  if (!nn || nn === old) return;
  if (!LABEL_OK.test(nn)) { alert('標籤名稱不能含空白或 * @ # < > / \\ 等符號'); return; }
  if (nn in labelMap()) { alert('已經有這個標籤了'); return; }
  const out = await outsideRefs(old);
  if (out.length && !confirm(`其他章節有 ${out.length} 處引用「${old}」，改名後那些地方會找不到標籤（我不會去改別的章節檔）：\n\n${out.slice(0, 8).join('\n')}${out.length > 8 ? '\n…' : ''}\n\n還是要改名嗎？`)) return;
  let n = 0;
  mutate(() => {
    lines[i] = '*' + nn;
    kinds.forEach((k, x) => {
      if (targetOf(x) !== old) return;
      if (k === 'opt') { const o = parseOpt(lines[x]); lines[x] = `- ${o.text} -> ${nn}`; }
      else if (parseCmd(lines[x]).name === 'jump') lines[x] = `@jump ${nn}`;
      else lines[x] = lines[x].replace(/->\s*\S+\s*$/, `-> ${nn}`);
      n++;
    });
  });
  status(`標籤已改名，同步更新 ${n} 處跳轉（還沒存檔，按儲存才會寫進檔案）`, 'ok');
  refreshOutline();
}
function addFlow(kind) {
  if (kind === 'choice') showChoiceModal(null);
  else if (kind === 'label') addLabel();
  else showFlowModal(kind, null);
}

// ---------- 匯入原稿：把小說文字自動轉成劇情行 ----------
// 支援的格式（可混用）：
//   1. 說話者單獨一行，空一行，下一行是台詞：      林詩涵 ⏎ ⏎ 台詞…
//   2. 名稱：台詞（全形或半形冒號）
//   3. 其餘的段落一律當旁白；【…】整行當作者備註（轉成註解，不會顯示）
// 每一行依句子自動拆成不超過指定字數；說話者對應到 chars.json 的角色，沒有的可以順便建立
const NOVEL_BAD_NAME = /[。，、！？!?,.…：:;；「」『』“”"'（）()\[\]【】—\-]/;
function analyzeNovel(raw) {
  const cand = {};                                                    // 名稱 → 出現次數
  const isNameLine = i => {
    const l = raw[i];
    if (!l || l.length > 12 || NOVEL_BAD_NAME.test(l) || raw[i + 1] !== '') return false;
    let j = i + 1; while (j < raw.length && raw[j] === '') j++;
    return j < raw.length;
  };
  raw.forEach((l, i) => {
    if (isNameLine(i)) cand[l] = (cand[l] || 0) + 1;
    const m = l.match(/^([^：:「」]{1,12})[：:]\s*(.+)$/);
    if (m && !NOVEL_BAD_NAME.test(m[1])) cand[m[1]] = (cand[m[1]] || 0) + 1;
  });
  return cand;
}
// spk：名稱 → 角色 id（'' = 不是說話者、'__n' = 旁白式台詞：不顯示名字）
function convertNovel(raw, spk, o) {
  const out = [];
  const blank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };
  const wrap = t => { t = t.replace(/^[「『“"（(]+/, '').replace(/[」』”")）]+$/, ''); return o.q ? o.q[0] + t + o.q[1] : t; };
  const speech = (id, text) => splitText(wrap(text), o.max).forEach(c => out.push(id && id !== '__n' ? `${id}：${c}` : c));
  const isSpk = n => spk[n] !== undefined && spk[n] !== '';
  let i = 0;
  while (i < raw.length) {
    const l = raw[i];
    if (!l) { blank(); i++; continue; }
    if (/^【.*】$/.test(l)) { blank(); out.push('# ' + l); blank(); i++; continue; }
    if (o.plain) { splitText(l, o.max).forEach(c => out.push(c)); i++; continue; }   // 純照換行：每個換行就是一行，太長自動拆到下一行
    if (isSpk(l) && raw[i + 1] === '') {                          // 格式 1：名字單獨一行
      let j = i + 1; while (j < raw.length && raw[j] === '') j++;
      if (j < raw.length) { speech(spk[l], raw[j]); blank(); i = j + 1; continue; }
    }
    const m = l.match(/^([^：:「」]{1,12})[：:]\s*(.+)$/);        // 格式 2：名稱：台詞
    if (m && isSpk(m[1])) { speech(spk[m[1]], m[2]); blank(); i++; continue; }
    splitText(l, o.max).forEach(c => out.push(c));                  // 旁白
    i++;
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}
// 輸入台詞用的小工具列：一鍵插入引號、刪節號等（游標在哪就插在哪；有選取文字時，「」會把選取的字包起來）
function quoteBar(ta) {
  const bar = document.createElement('div'); bar.className = 'quote-bar';
  const put = (t, title, text, after) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = t; b.title = title;
    b.onmousedown = e => e.preventDefault();                  // 不要讓輸入框失去游標
    b.onclick = () => {
      const a = ta.selectionStart, z = ta.selectionEnd, sel = ta.value.slice(a, z);
      const ins = after ? text + sel + after : text;
      ta.setRangeText(ins, a, z, 'end');
      if (after && !sel) ta.setSelectionRange(a + text.length, a + text.length);   // 沒選字：游標停在一對引號中間
      ta.focus(); ta.dispatchEvent(new Event('input', { bubbles: true }));
    };
    bar.appendChild(b);
  };
  put('「」', '插入一對「」（有選字就包住選取的字）', '「', '」');
  put('「', '插入上引號「', '「'); put('」', '插入下引號」', '」');
  put('『』', '插入一對『』（引號裡的引號）', '『', '』');
  put('……', '插入刪節號', '……'); put('。', '插入句號', '。'); put('！', '插入驚嘆號', '！'); put('？', '插入問號', '？');
  return bar;
}
const NOVEL_QUOTES = { '「」': ['「', '」'], '（）': ['（', '）'], '()': ['(', ')'], none: null };
function showImportNovel() {
  if (editIdx != null || !textGuard()) return;
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = '匯入原稿（把小說文字轉成劇情）'; b.appendChild(h);
  const hint = document.createElement('div'); hint.className = 'ctx';
  hint.textContent = '把小說段落整段貼進來。「說話者單獨一行、空一行、下一行是台詞」和「名稱：台詞」兩種格式會自動辨認成對白，其他都當旁白；每行會依句子自動拆短。下面可以確認誰是說話者、對應哪個角色，並預覽結果。';
  b.appendChild(hint);
  const src = document.createElement('textarea'); src.rows = 9; src.placeholder = '在這裡貼上小說原稿…'; src.spellcheck = false; b.append(quoteBar(src), src);

  const mapBox = document.createElement('div'); mapBox.className = 'map-box'; b.appendChild(mapBox);
  const opt = document.createElement('div'); opt.className = 'form-row'; b.appendChild(opt);
  const max = document.createElement('input'); max.type = 'number'; max.min = 20; max.max = 80; max.value = 50; max.style.width = '56px';
  const q = mkSelect([['「」', '「…」'], ['（）', '（…）'], ['()', '(…)'], ['none', '不加外框']], '「」');
  const where = mkSelect([['after', '選取那一行的後面'], ['end', '整章的最後面']], 'after');
  const plain = document.createElement('input'); plain.type = 'checkbox';
  opt.append(field('每行最多', max), field('台詞外框', q), field('插入位置', where), field('只照換行拆行（不辨認說話者）', plain));
  const info = document.createElement('div'); info.className = 'cnt-line'; b.appendChild(info);
  const prev = document.createElement('textarea'); prev.rows = 9; prev.className = 'prevta'; prev.spellcheck = false; prev.placeholder = '轉換結果預覽（可以直接修改；改了上面的選項會重新產生）'; b.append(quoteBar(prev), prev);

  const state = {};                                                   // 名稱 → { on, id, newId }
  let raw = [], cand = {};
  const knownId = name => Object.keys(chars).find(k => chars[k].name === name || k === name) || '';
  const spkMap = () => {
    const s = {};
    Object.keys(cand).forEach(n => { const st = state[n]; if (st && st.on) s[n] = st.id === '__new__' ? (st.newId || '') : st.id; });
    return s;
  };
  const options = () => ({ max: Math.max(20, Math.min(80, Number(max.value) || 50)), q: NOVEL_QUOTES[q.value], plain: plain.checked });
  const refreshPreview = () => {
    const out = convertNovel(raw, spkMap(), options());
    prev.value = out.join('\n');
    info.textContent = raw.some(Boolean) ? `轉成 ${out.filter(l => l && !l.startsWith('#')).length} 行台詞／旁白（含空行與備註共 ${out.length} 行）` : '';
  };
  const refreshMap = () => {
    raw = src.value.replace(/\r/g, '').split('\n').map(s => s.trim());
    cand = plain.checked ? {} : analyzeNovel(raw);
    mapBox.textContent = '';
    const names = Object.keys(cand);
    if (names.length) { const t = document.createElement('div'); t.className = 'group-title'; t.textContent = '偵測到可能的說話者'; mapBox.appendChild(t); }
    names.forEach(n => {
      const known = knownId(n);
      if (!state[n]) state[n] = { on: !!known || cand[n] >= 2, id: known || '__new__', newId: '' };
      const st = state[n];
      const row = document.createElement('div'); row.className = 'form-row';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = st.on;
      const lb = document.createElement('span'); lb.textContent = `${n}（${cand[n]} 次）`; lb.style.minWidth = '110px';
      const sl = mkSelect([...Object.keys(chars).map(k => [k, `角色：${chars[k].name}（${k}）`]), ['__n', '旁白（只加外框，不顯示名字）'], ['__new__', '＋新增角色…']], st.id in chars || st.id === '__n' ? st.id : '__new__');
      const ni = mkInput(st.newId, '新角色 id（英文，例如 mika）', '190px');
      const sync = () => { ni.hidden = !(st.on && st.id === '__new__'); sl.disabled = !st.on; };
      cb.onchange = () => { st.on = cb.checked; sync(); refreshPreview(); };
      sl.onchange = () => { st.id = sl.value; sync(); refreshPreview(); };
      ni.oninput = () => { st.newId = ni.value.trim(); refreshPreview(); };
      sync(); row.append(cb, lb, sl, ni); mapBox.appendChild(row);
    });
    refreshPreview();
  };
  let tmr = null;
  src.oninput = () => { clearTimeout(tmr); tmr = setTimeout(refreshMap, 250); };
  max.oninput = refreshPreview; q.onchange = refreshPreview; plain.onchange = refreshMap;

  const confirm = async () => {
    const lines2 = prev.value.split('\n');
    if (!raw.some(Boolean) || !lines2.some(Boolean)) return '請先貼上原稿';
    const sm = spkMap();
    // 需要新增的角色
    const news = [];
    for (const n of Object.keys(sm)) {
      if (state[n].id !== '__new__') continue;
      const id = sm[n];
      if (!/^[A-Za-z][A-Za-z0-9_]{0,29}$/.test(id)) return `「${n}」要新增成角色，請填角色 id（英文字母開頭，只能英文、數字、底線）`;
      if (id in chars || news.some(x => x.id === id)) return `角色 id「${id}」已經被使用，請換一個`;
      if (n.includes('：') || n.includes(':') || n.length > 12) return `角色名稱「${n}」不能超過 12 字或含冒號`;
      news.push({ id, name: n });
    }
    for (const c of news) {
      try { await api('/api/chars/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id, name: c.name, color: '#' + ['ffd6a5', 'a9c9ff', 'ffb3c1', 'b8e0b0', 'd9b8ff'][Object.keys(chars).length % 5] }) }); }
      catch (e) { return `新增角色「${c.name}」失敗：${e.message}`; }
      chars = await api('/chars.json');
    }
    if (news.length) reloadPreview();
    closeEditModal();
    mutate(() => {
      const at = where.value === 'end' ? lines.length : Math.min(lines.length, sel + 1);
      // 插入前後各留一個空行，和前後的劇情分開
      const block = [...(at > 0 && lines[at - 1].trim() ? [''] : []), ...lines2, ...(at < lines.length && lines[at].trim() ? [''] : [])];
      lines.splice(at, 0, ...block);
      sel = at + (block[0] === '' ? 1 : 0);
    });
    status(`已匯入原稿：${lines2.filter(Boolean).length} 行${news.length ? `，新增角色 ${news.map(c => c.name).join('、')}` : ''}`, 'ok');
    return '';
  };
  const msg = document.createElement('div'); msg.className = 'msg-err'; b.appendChild(msg);
  const btns = document.createElement('div'); btns.className = 'btns';
  const ok = document.createElement('button'); ok.textContent = '插入到劇情';
  const no = document.createElement('button'); no.textContent = '取消';
  ok.onclick = async () => { msg.textContent = ''; const e = await confirm(); if (e) msg.textContent = e; };
  no.onclick = () => closeEditModal();
  btns.append(ok, no); b.appendChild(btns);
  m.onkeydown = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ok.click(); } };
  m.hidden = false;
  src.focus();
}

// ---------- 編輯台詞文字（彈出視窗）----------
// 把一段文字依句子拆成多行：換行一定拆開；每行超過 max 字時再依句號、逗號拆，並把太短的相鄰句子合併到不超過 max
function splitText(text, max) {
  const out = [];
  for (const para of text.split(/\r?\n/)) {
    const p = para.trim();
    if (!p) continue;
    if (!max || p.length <= max) { out.push(p); continue; }
    const sents = p.match(/[^。！？!?…]+[。！？!?…]*[」』）)]*|[^。！？!?…]+$/g) || [p];
    let cur = '';
    for (const s of sents) {
      if ((cur + s).length <= max) { cur += s; continue; }
      if (cur) { out.push(cur); cur = ''; }
      if (s.length <= max) { cur = s; continue; }
      const parts = s.match(/[^，、；,;：:]+[，、；,;：:]*/g) || [s];      // 單句太長：在逗號、頓號後斷開
      for (const q of parts) {
        if ((cur + q).length <= max) cur += q;
        else {
          if (cur) { out.push(cur); cur = ''; }
          if (q.length <= max) cur = q;
          else for (let k = 0; k < q.length; k += max) out.push(q.slice(k, k + max));
        }
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}
const sayLabel = i => { const s = sayInfo(lines[i] || ''); return (s.who ? chars[s.who].name + '：' : '') + s.text; };

function startEdit(i) {
  if (i == null || i < 0 || i >= lines.length || kinds[i] === 'blank') return;
  const k = kinds[i];
  sel = i;
  if (isTextKind(k) && !textGuard(k)) { renderAll(); return; }
  if (k === 'choiceStart' || k === 'opt' || k === 'choiceEnd') { renderAll(); showChoiceModal(blockStartOf(i)); return; }
  if (k === 'label') { renderAll(); renameLabel(i); return; }
  if (k === 'cmd') { const c = parseCmd(lines[i]); if (FLOW_TITLES[c.name]) { renderAll(); showFlowModal(c.name, i); return; } }
  editIdx = i; editNew = false; sel = i; renderAll(); showEditModal(i);
}
function closeEditModal() { $('#edit-modal').hidden = true; colorPv = null; }
function cancelEdit() {
  if (editIdx == null) return;
  const wasNew = editNew;
  editIdx = null; editNew = false; closeEditModal();
  if (wasNew) undo(); else renderAll();     // 新增到一半取消 → 整個還原
}
// 把編輯結果（一行或多行）換進去
function applyEdit(i, newLines) {
  const wasNew = editNew;
  editIdx = null; editNew = false; closeEditModal();
  if (!newLines.length) { if (wasNew) undo(); else renderAll(); return; }          // 全空 → 新增的當作取消，既有的不動
  if (!wasNew && newLines.length === 1 && newLines[0] === lines[i]) { classify(); renderAll(); return; }
  if (wasNew) { lines.splice(i, 1, ...newLines); classify(); sel = i; renderAll(); }   // 新增的行：復原一次就整個消失
  else { mutate(() => { lines.splice(i, 1, ...newLines); sel = i; }); }
}
function showEditModal(i) {
  const modal = $('#edit-modal'), box = modal.querySelector('.box');
  const k = kinds[i], isSay = k === 'say' || (k === 'blank' && editNew);
  box.textContent = '';
  const h = document.createElement('h3'); h.textContent = (editNew ? '新增台詞' : isSay ? '編輯台詞' : '編輯這一行') + `（第 ${i + 1} 行）`;
  box.appendChild(h);

  // 前後文：讓你知道這句在哪裡
  const ctx = (label, idxs) => {
    const items = idxs.filter(x => x >= 0 && x < lines.length && kinds[x] === 'say' && x !== i);
    if (!items.length) return;
    const d = document.createElement('div'); d.className = 'ctx';
    d.textContent = label + items.map(sayLabel).join(' / ');
    box.appendChild(d);
  };
  const before = []; for (let x = i - 1; x >= 0 && before.length < 2; x--) if (kinds[x] === 'say') before.unshift(x);
  const after = []; for (let x = i + 1; x < lines.length && after.length < 1; x++) if (kinds[x] === 'say') after.push(x);
  ctx('前面：', before);

  let sp = null, auto = null, max = null;
  const s0 = isSay ? sayInfo(lines[i] || '') : { who: null, text: (lines[i] || '').trim() };
  const row = document.createElement('div'); row.className = 'form-row';
  if (isSay) {
    sp = document.createElement('select');
    const o0 = document.createElement('option'); o0.value = ''; o0.textContent = '旁白（沒有說話者）'; sp.appendChild(o0);
    Object.keys(chars).forEach(key => { const o = document.createElement('option'); o.value = key; o.textContent = chars[key].name; sp.appendChild(o); });
    sp.value = s0.who || '';
    const lb = document.createElement('label'); lb.textContent = '說話者 '; lb.appendChild(sp);
    auto = document.createElement('input'); auto.type = 'checkbox'; auto.checked = true;
    const lb2 = document.createElement('label'); lb2.append(auto, document.createTextNode(' 太長的句子自動拆成多行，每行最多 '));
    max = document.createElement('input'); max.type = 'number'; max.min = 20; max.max = 80; max.value = 50; max.style.width = '56px';
    lb2.append(max, document.createTextNode(' 字'));
    row.append(lb, lb2);
    box.appendChild(row);
    box.appendChild(speakerColorRow(sp, () => ta.value));
  }

  const ta = document.createElement('textarea');
  ta.value = s0.text; ta.rows = isSay ? 9 : 3; ta.spellcheck = false;
  ta.placeholder = isSay ? '在這裡輸入或貼上台詞。換行 = 分成不同行；太長的句子會依句號、逗號自動拆開。' : '指令或文字（單行）';
  if (isSay) box.appendChild(quoteBar(ta));
  box.appendChild(ta);

  const info = document.createElement('div'); info.className = 'cnt-line'; box.appendChild(info);
  const prev = document.createElement('div'); prev.className = 'prev'; box.appendChild(prev);
  ctx('後面：', after);

  const result = () => {
    if (!isSay) return [ta.value.replace(/[\r\n]+/g, ' ').trim()].filter(Boolean);
    const m = auto.checked ? Math.max(20, Math.min(80, Number(max.value) || 50)) : 0;
    return splitText(ta.value, m);
  };
  const compose = t => (sp && sp.value ? `${sp.value}：${t}` : t);
  const refresh = () => {
    const r = result();
    info.textContent = isSay ? `共 ${ta.value.replace(/\s/g, '').length} 字 → 會變成 ${r.length} 行` : '';
    prev.textContent = '';
    if (isSay && r.length > 1) r.forEach((t, n) => {
      const d = document.createElement('div'); d.className = 'pl' + (t.length > 50 ? ' over' : '');
      d.textContent = `${n + 1}. ${t}`; prev.appendChild(d);
    });
  };
  ta.oninput = refresh; if (auto) { auto.onchange = refresh; max.oninput = refresh; }
  refresh();

  const btns = document.createElement('div'); btns.className = 'btns';
  const ok = document.createElement('button'); ok.textContent = '確定（Ctrl+Enter）';
  const no = document.createElement('button'); no.textContent = '取消（Esc）';
  const confirm = () => applyEdit(i, result().map(t => (isSay ? compose(t) : t)));
  ok.onclick = confirm; no.onclick = cancelEdit;
  btns.append(ok, no); box.appendChild(btns);
  modal.onkeydown = e => {
    e.stopPropagation();                                     // 不要讓編輯器的快捷鍵（Ctrl+Z、Enter…）在視窗裡生效
    if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); confirm(); }
  };
  modal.hidden = false;
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}
// 在選取的那一行後面新增一句台詞（預設沿用目前這句的說話者）
function addSay() {
  if (editIdx != null || !textGuard()) return;
  const j = displayIndex(sel);
  const cur = j < lines.length && kinds[j] === 'say' ? sayInfo(lines[j]) : { who: null };
  const at = Math.min(lines.length, sel + 1);
  undoStack.push({ lines: lines.slice(), sel });
  lines.splice(at, 0, cur.who ? `${cur.who}：` : '');
  classify(); sel = at; editIdx = at; editNew = true; renderAll(); showEditModal(at);
}
function deleteSelected() {
  if (editIdx != null || !lines.length || !textGuard(kinds[sel])) return;
  mutate(() => { lines.splice(sel, 1); sel = Math.max(0, Math.min(sel, lines.length - 1)); });
}

// 長按左邊的一行（約 0.4 秒）→ 拖到兩行之間放開，插入到那個位置（不是互換）；按 Esc 取消
function holdToDrag(e, from, row) {
  if (e.button !== 0 || editIdx != null || e.target.closest('button')) return;
  const box = $('#lines'), sx = e.clientX, sy = e.clientY;
  let on = false, target = null, x = sx, y = sy, raf = 0;
  // target = 要插入的縫隙編號（0 = 第一行前面，n = 最後一行後面）：游標在一行的上半就插在它前面，下半就插在它後面
  const rowAt = () => {
    const el = document.elementFromPoint(x, y), r = el && el.closest('#lines .ln');
    if (!r) return null;
    const b = r.getBoundingClientRect();
    return Number(r.dataset.i) + (y > b.top + b.height / 2 ? 1 : 0);
  };
  const mark = () => {
    box.querySelectorAll('.ins-before,.ins-after').forEach(r => r.classList.remove('ins-before', 'ins-after'));
    if (target == null || target === from || target === from + 1) return;   // 放回原位 = 沒有移動
    const r = box.querySelector(`.ln[data-i="${target}"]`);
    if (r) r.classList.add('ins-before');
    else { const l = box.querySelector(`.ln[data-i="${target - 1}"]`); if (l) l.classList.add('ins-after'); }
  };
  const tick = () => {                                   // 拖到清單上下緣時自動捲動
    if (!on) return;
    const b = box.getBoundingClientRect();
    if (y < b.top + 30) box.scrollTop -= 12; else if (y > b.bottom - 30) box.scrollTop += 12;
    target = rowAt(); mark(); raf = requestAnimationFrame(tick);
  };
  const stop = () => {
    clearTimeout(timer); cancelAnimationFrame(raf);
    document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', cancel); document.removeEventListener('keydown', key, true);
    box.classList.remove('dragging'); row.classList.remove('drag-src'); box.querySelectorAll('.ins-before,.ins-after').forEach(r => r.classList.remove('ins-before', 'ins-after'));
  };
  const timer = setTimeout(() => {
    on = true; box.classList.add('dragging'); row.classList.add('drag-src');
    getSelection().removeAllRanges(); status('拖到要放的兩行之間再放開（Esc 取消）');
    raf = requestAnimationFrame(tick);
  }, 400);
  const move = ev => {
    x = ev.clientX; y = ev.clientY;
    if (!on && Math.hypot(x - sx, y - sy) > 6) stop();   // 還沒長按就移動：當作一般點選 / 捲動
    else if (on) { target = rowAt(); mark(); }
  };
  const up = ev => {
    if (on) { x = ev.clientX; y = ev.clientY; target = rowAt(); }
    const was = on, to = target; stop();
    if (!was) return;
    const swallow = ev => ev.stopImmediatePropagation();   // 放開時瀏覽器會補一個 click，不要當成點選
    row.addEventListener('click', swallow, true); setTimeout(() => row.removeEventListener('click', swallow, true), 50);
    if (to == null || to === from || to === from + 1) { status(''); return; }
    const dest = to > from ? to - 1 : to;                  // 先抽掉原本那行，所以後面的縫隙要往前算一格
    mutate(() => { const [ln] = lines.splice(from, 1); lines.splice(dest, 0, ln); sel = dest; });
    status(`已把第 ${from + 1} 行移到第 ${dest + 1} 行`, 'ok');
  };
  const cancel = () => { stop(); };
  const key = ev => { if (on && ev.key === 'Escape') { ev.stopPropagation(); ev.preventDefault(); stop(); status(''); } };
  document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', cancel); document.addEventListener('keydown', key, true);
}

function renderLines() {
  const box = $('#lines'), keepTop = box.scrollTop;
  box.textContent = '';
  const j = displayIndex(sel), lmap = labelMap();
  lines.forEach((l, i) => {
    const k = kinds[i];
    const row = document.createElement('div');
    row.className = 'ln ' + (k === 'choiceStart' || k === 'choiceEnd' || k === 'opt' ? 'choice' : k) + (i === sel ? ' sel' : '') + (i === j ? ' disp' : '');
    const tg = targetOf(i);
    if (tg && !tg.includes('/') && !(tg in lmap)) row.className += ' badref';
    if (k === 'blank') { box.appendChild(row); row.onclick = () => { sel = i; renderAll(); }; row.dataset.i = i; row.onpointerdown = e => holdToDrag(e, i, row); return; }
    const no = document.createElement('span'); no.className = 'no'; no.textContent = i + 1;
    const body = document.createElement('span'); body.className = 'body';
    if (k === 'say') {
      const s = sayInfo(l);
      if (s.who) { const n = document.createElement('span'); n.className = 'nm'; n.textContent = chars[s.who].name; if (/^#[0-9a-f]{6}$/i.test(chars[s.who].color || '')) n.style.color = chars[s.who].color; body.appendChild(n); }
      body.appendChild(document.createTextNode(s.text));
    } else body.textContent = l.trim();
    row.append(no, body);
    if (k === 'cmd') {
      const d = document.createElement('button'); d.className = 'del'; d.textContent = '✕'; d.title = '刪除這行指令';
      d.onclick = e => { e.stopPropagation(); deleteLine(i); };
      row.appendChild(d);
    }
    row.onclick = () => { sel = i; renderAll(); };
    row.ondblclick = () => startEdit(i);
    row.dataset.i = i; row.onpointerdown = e => holdToDrag(e, i, row);
    box.appendChild(row);
  });
  box.scrollTop = keepTop;
  const el = box.querySelector('.ln.sel') || box.querySelector('.ln.disp');
  if (el) el.scrollIntoView({ block: 'nearest' });
}

function chip(label, value, actions) {
  const c = document.createElement('span'); c.className = 'chip' + (value ? '' : ' empty');
  const k = document.createElement('span'); k.className = 'k'; k.textContent = label;
  c.append(k, document.createTextNode(value || '（無）'));
  (value ? actions || [] : []).forEach(([t, title, fn]) => { const b = document.createElement('button'); b.textContent = t; b.title = title; b.onclick = fn; c.appendChild(b); });
  return c;
}
function renderChips() {
  const j = displayIndex(sel), V = stateAt(j), box = $('#chips');
  box.textContent = '';
  $('#pv-line').textContent = j < lines.length ? `（第 ${j + 1} 行）` : '（已到檔案結尾，沒有台詞）';
  box.appendChild(chip('背景', V.bg, [['✕', '關掉背景（沒有背景圖）', () => apply(`@bg off${bgMode ? ' ' + bgMode : ''}`, c => c.name === 'bg')]]));
  box.appendChild(chip('CG', V.cg && (V.cgFx ? `${V.cg}（運鏡：${(CG_FX.find(x => x[0] === V.cgFx.dir) || [])[1] || V.cgFx.dir}，${V.cgFx.sec} 秒）` : V.cg), [['✕', '收起 CG', () => apply('@cg off', c => c.name === 'cg')]]));
  box.appendChild(chip('直式插圖', V.pic && `${V.pic.name}（${POS_NAME[V.pic.pos] || V.pic.pos}）${V.pic.prev ? '，左邊是 ' + V.pic.prev : ''}`, [...(V.pic && V.pic.prev ? [['✕左', `只刪左邊那張（${V.pic.prev}），右邊的移到中間`, () => apply('@pic off left', c => c.name === 'pic' && c.args[0] === 'off')],
      ['✕右', `只刪右邊那張（${V.pic.name}），左邊的移到中間`, () => apply('@pic off right', c => c.name === 'pic' && c.args[0] === 'off')]] : []),
    ['✕', V.pic && V.pic.prev ? '兩張都收起' : '收起插圖', () => apply('@pic off', c => c.name === 'pic')]]));
  box.appendChild(chip('音樂', V.bgm, [['✕', '停止音樂', () => apply('@bgm off', c => c.name === 'bgm')]]));
  (V.loops || []).forEach(n => box.appendChild(chip('循環音效', n, [['✕', '讓這個循環音效從這一句開始停止', () => stopLoopAt(n)]])));
  const vc = voiceAt(j);
  box.appendChild(chip('語音', vc && vc.name, [['✕', '移除這一句的語音', () => deleteLine(vc.line)]]));
  for (const p of POS) {
    const sp = V.spr[p];
    const idx = POS.indexOf(p);
    const acts = sp ? [
      ...(idx > 0 ? [['◀', '往左移', () => showSprite(sp.c, sp.e, POS[idx - 1])]] : []),
      ...(idx < 2 ? [['▶', '往右移', () => showSprite(sp.c, sp.e, POS[idx + 1])]] : []),
      ['✕', '移除這個立繪', () => hideSprite(p)]] : [];
    box.appendChild(chip('立繪·' + POS_NAME[p], sp && `${(chars[sp.c] || {}).name || sp.c}／${sp.e}`, acts));
  }
}

// ---------- 預覽 ----------
function fitPreview() {
  const wrap = $('#pv-wrap'), k = (wrap.clientWidth || wrap.parentElement.clientWidth) / 1216;
  $('#pv').style.transform = `scale(${k})`;
  wrap.style.height = '';   // 高度由 CSS 的 aspect-ratio 依目前寬度決定，不再另外算
}
function previewMsg(V) {
  const j = displayIndex(sel), msg = { type: 'render', V };
  if (j < lines.length && kinds[j] === 'choiceStart') {
    msg.choice = [];
    for (let k = j + 1; k < lines.length && kinds[k] !== 'choiceEnd'; k++) {
      if (kinds[k] === 'opt') msg.choice.push(lines[k].trim().replace(/^-\s*/, '').replace(/\s*->.*$/, ''));
    }
  } else if (j < lines.length) msg.say = sayInfo(lines[j]);
  return msg;
}
function sendPreview() {
  if (!pvReady) return;
  $('#pv').contentWindow.postMessage(previewMsg(stateAt(displayIndex(sel))), location.origin);
}
let colorPv = null;     // 改名字顏色時，確認用的預覽畫面：{ win, send() }
addEventListener('message', e => {
  if (e.origin === location.origin && e.data && e.data.type === 'ready' && colorPv && e.source === colorPv.win) { colorPv.send(); return; }
  if (e.origin === location.origin && e.data && e.data.type === 'ready') { pvReady = true; fitPreview(); sendPreview(); }
});
addEventListener('resize', fitPreview);
// 欄位寬度變動（捲軸出現、內容變多）時也要重算預覽高度，否則對話框下方會被截掉
try { new ResizeObserver(() => fitPreview()).observe($('#pv-wrap')); } catch (e) {}

// ---------- 素材面板 ----------
const TABS = [['bg', '背景'], ['cg', 'CG／插圖'], ['chars', '立繪'], ['bgm', '音樂'], ['se', '音效'], ['voice', '語音']];
let player = null, playingName = null;
function stopPlayer() { if (player) { player.pause(); player = null; playingName = null; } }
function previewAudio(dir, name, btn) {
  const same = playingName === dir + name;
  stopPlayer();
  document.querySelectorAll('.row button.play').forEach(b => { b.textContent = '▶'; });
  if (same) return;
  player = new Audio(url(dir, name)); player.volume = 0.6; playingName = dir + name;
  player.play().catch(() => {});
  btn.textContent = '■';
  player.onended = () => { btn.textContent = '▶'; playingName = null; };
}
// 點素材縮圖：跳出小視窗看清楚的原圖（只看，不會寫進劇情）
// 編輯台詞視窗裡的「名字顏色」：顏色是這個角色共用的（存在 chars.json），改了這個角色所有台詞的名字都會跟著變。
// 選好顏色後，下面會出現這一句套用新顏色的預覽畫面，看過沒問題按「儲存顏色」才會存檔；選到「旁白」時不顯示
function speakerColorRow(sp, getText) {
  const wrap = document.createElement('div');
  const row = document.createElement('div'); row.className = 'form-row color-pick';
  const c = document.createElement('input'); c.type = 'color';
  const hex = document.createElement('code');
  const sample = document.createElement('span'); sample.className = 'color-sample';
  const hint = document.createElement('span'); hint.className = 'cnt-line'; hint.textContent = '改了會套用到這個角色所有的台詞';
  row.append(document.createTextNode('名字顏色 '), c, hex, sample, hint);
  // 確認區：預覽畫面 + 儲存 / 取消
  const pend = document.createElement('div'); pend.className = 'color-pend'; pend.hidden = true;
  const cap = document.createElement('div'); cap.className = 'ctx';
  const pw = document.createElement('div'); pw.className = 'img-pv-wrap';
  const fr = document.createElement('iframe'); fr.className = 'img-pv'; fr.title = '名字顏色預覽'; pw.appendChild(fr);
  const btns = document.createElement('div'); btns.className = 'btns';
  const okb = document.createElement('button'); okb.textContent = '儲存顏色';
  const nob = document.createElement('button'); nob.textContent = '取消，不改';
  btns.append(okb, nob); pend.append(cap, pw, btns);
  wrap.append(row, pend);
  let cur = '#ffffff';
  const show = col => { c.value = col; hex.textContent = col; sample.style.color = col; };
  const closePend = () => { pend.hidden = true; colorPv = null; fr.removeAttribute('src'); };
  const update = () => {
    const key = sp.value;
    wrap.hidden = !key || !chars[key];
    closePend();
    if (wrap.hidden) return;
    cur = /^#[0-9a-f]{6}$/i.test(chars[key].color || '') ? chars[key].color.toLowerCase() : '#ffffff';
    sample.textContent = chars[key].name; show(cur);
  };
  const send = () => {
    const j = displayIndex(sel), V = stateAt(j), msg = previewMsg(V);
    msg.say = { who: sp.value, text: (getText().split('\n')[0] || '').trim() || '（這一句的台詞）' };
    msg.choice = undefined; msg.nameColor = c.value;
    fr.contentWindow.postMessage(msg, location.origin);
  };
  c.oninput = () => { hex.textContent = c.value; sample.style.color = c.value; };      // 拖曳時只更新旁邊的範例
  c.onchange = () => {
    const key = sp.value;
    if (!key || c.value === cur) { closePend(); return; }
    cap.textContent = `預覽：「${chars[key].name}」的名字顏色 ${cur} → ${c.value}。確認沒問題再按「儲存顏色」；這個角色所有台詞的名字都會跟著變，並直接存進 chars.json。`;
    pend.hidden = false;
    pw.style.height = Math.round(832 * pw.clientWidth / 1216) + 'px'; fr.style.transform = `scale(${pw.clientWidth / 1216})`;
    colorPv = { win: null, send };
    fr.onload = () => { colorPv.win = fr.contentWindow; };
    if (fr.getAttribute('src')) send(); else { fr.src = '/index.html?editor=1&t=' + Date.now(); colorPv.win = fr.contentWindow; }
  };
  nob.onclick = () => { show(cur); closePend(); };
  okb.onclick = async () => {
    const key = sp.value, name = (chars[key] || {}).name, next = c.value;
    try {
      await api('/api/chars/color', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, color: next }) });
      chars = await api('/chars.json'); reloadPreview(); update(); renderLines();   // 左邊的台詞清單也換成新顏色
      status(`已把「${name}」的名字顏色改成 ${next}`, 'ok');
    } catch (e) { status('改顏色失敗：' + e.message, 'err'); }
  };
  sp.addEventListener('change', update); update();
  return wrap;
}
function showImgViewer(dir, name, size) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `${name}（${(size / 1024).toFixed(0)} KB）`; b.appendChild(h);
  const im = document.createElement('img'); im.className = 'img-view'; im.alt = name; im.src = url(dir, name);
  im.onclick = closeEditModal;
  b.appendChild(im);
  const info = document.createElement('div'); info.className = 'cnt-line'; b.appendChild(info);
  im.onload = () => { info.textContent = `${im.naturalWidth} × ${im.naturalHeight}　　點圖片、按 Esc 或「關閉」就會關掉`; };
  const btns = document.createElement('div'); btns.className = 'btns';
  const no = document.createElement('button'); no.textContent = '關閉'; no.onclick = closeEditModal;
  btns.appendChild(no); b.appendChild(btns);
  modalKeys(m, closeEditModal);
  m.hidden = false; no.focus();
}
// 刪除素材：先列出哪些章節用到它，讓使用者確認；檔案只是搬到 tools/editor_trash/，不會真的消失
async function confirmDeleteAsset(dir, name, size) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `刪除「${name}」？`; b.appendChild(h);
  const isImg = /\.(webp|png|jpe?g|svg|gif)$/i.test(name);
  if (isImg) {
    const im = document.createElement('img'); im.className = 'img-view'; im.alt = name; im.src = url(dir, name); b.appendChild(im);
  }
  const info = document.createElement('div'); info.className = 'cnt-line'; info.textContent = `assets/${dir}/${name}（${size >= 1048576 ? (size / 1048576).toFixed(2) + ' MB' : (size / 1024).toFixed(0) + ' KB'}）　檢查中…`; b.appendChild(info);
  const note = document.createElement('div'); note.className = 'muted'; note.textContent = '不會真的消失：檔案會搬到 tools/editor_trash/，想救回來就手動搬回原本的資料夾。'; b.appendChild(note);
  let refs = [];
  try { refs = (await api(`/api/asset/refs?dir=${dir}&name=${encodeURIComponent(name)}`)).refs; }
  catch (e) { info.textContent = '檢查失敗：' + e.message; }
  if (refs.length) { info.textContent = `⚠ 這個檔案還在被使用：${refs.join('、')}。刪掉後，那些地方會找不到檔案。`; info.style.color = '#ff9a9a'; }
  else if (!info.textContent.startsWith('檢查失敗')) { info.textContent = '沒有任何章節或設定檔用到它，可以放心刪除。'; info.style.color = ''; }
  const msg = modalButtons(b, () => {
    api('/api/asset/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir, name }) })
      .then(async () => { closeEditModal(); assets = await api('/api/assets'); renderAssets(); status(`已刪除：${name}（可到 tools/editor_trash/ 找回）`, 'ok'); })
      .catch(e => { msg.textContent = '刪除失敗：' + e.message; });
  }, refs.length ? '仍要刪除' : '確定刪除');
  modalKeys(m, closeEditModal);
  m.hidden = false;
}
// 刪除「已登記」的立繪：從 chars.json 拿掉這個表情，可選擇連圖檔一起搬進 tools/editor_trash/
async function confirmDeleteSprite(char, expr, file, size) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `刪除立繪：${chars[char].name} / ${expr}`; b.appendChild(h);
  const im = document.createElement('img'); im.className = 'img-view'; im.alt = file; im.src = url('chars', file); b.appendChild(im);
  const info = document.createElement('div'); info.className = 'cnt-line'; info.textContent = `登記在 chars.json：${char} → ${expr} → ${file}　檢查中…`; b.appendChild(info);
  const lbl = document.createElement('label'); lbl.style.display = 'block'; lbl.style.margin = '8px 0';
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
  const cbt = document.createElement('span'); cbt.textContent = ' 連圖檔一起刪除（搬到 tools/editor_trash/，可以手動搬回來）';
  lbl.append(cb, cbt); b.appendChild(lbl);
  const note = document.createElement('div'); note.className = 'muted'; b.appendChild(note);
  let ref = { uses: [], shared: [] };
  try { ref = await api(`/api/chars/sprite/refs?char=${encodeURIComponent(char)}&expr=${encodeURIComponent(expr)}`); }
  catch (e) { info.textContent = '檢查失敗：' + e.message; }
  if (!info.textContent.startsWith('檢查失敗')) {
    if (ref.uses.length) {
      const sh = ref.uses.slice(0, 8).join('、') + (ref.uses.length > 8 ? `…等 ${ref.uses.length} 處` : '');
      info.textContent = `⚠ 還有 ${ref.uses.length} 句 @show 在用這個表情：${sh}。刪掉後，那些地方的立繪會顯示不出來（要自己改掉那些 @show）。`; info.style.color = '#ff9a9a';
    } else { info.textContent = '沒有任何章節的 @show 用到這個表情，可以放心刪除。'; info.style.color = ''; }
    if (ref.shared.length) { cb.checked = false; cb.disabled = true; note.textContent = `這張圖也被別的表情登記著（${ref.shared.join('、')}），所以只會取消這個表情的登記，圖檔會留著。`; }
    else if (!ref.exists) { cb.checked = false; cb.disabled = true; note.textContent = '圖檔本來就不在 assets/chars 裡，只會取消登記。'; }
    else note.textContent = '不勾的話，只取消登記；圖檔留在 assets/chars，會出現在「尚未登記的立繪檔案」，之後可以重新登記。';
  }
  const msg = modalButtons(b, () => {
    api('/api/chars/sprite/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char, expr, trash: cb.checked && !cb.disabled }) })
      .then(async () => {
        closeEditModal(); chars = await api('/chars.json'); assets = await api('/api/assets'); reloadPreview();
        status(`已刪除立繪：${chars[char].name} / ${expr}` + (cb.checked && !cb.disabled ? '（圖檔在 tools/editor_trash/）' : '（圖檔還在 assets/chars）'), 'ok'); renderAll();
      })
      .catch(e => { msg.textContent = '刪除失敗：' + e.message; });
  }, ref.uses.length ? '仍要刪除' : '確定刪除');
  modalKeys(m, closeEditModal);
  m.hidden = false;
}
// 運鏡預覽：用和遊戲一樣的動畫先播給你看，滿意再按「加入」才會寫進劇情
// 運鏡的路線（和 engine.js 的 cgPlan 一樣）：圖片照「移動方向的那一邊」鋪滿畫面（至少多出 1.2 倍的距離可以移動），從圖片的一端一路移到另一端。
// 例如 up = 從圖片最底下開始往上移，但不會移到最上面；right = 從最左邊開始往右移，但不會移到最右邊
function cgPlan(iw, ih, dir) {
  const W = 1216, H = 832, vert = dir === 'up' || dir === 'down';
  const c = vert ? Math.max(W / iw, 1.2 * H / ih) : Math.max(H / ih, 1.2 * W / iw);
  const t = 60;                                          // 只走全程的 60%：起點貼著圖片邊緣，終點停在離另一端還有 40% 的地方
  const [a, b] = { up: ['50% 100%', `50% ${100 - t}%`], down: ['50% 0%', `50% ${t}%`], right: ['0% 50%', `${t}% 50%`], left: ['100% 50%', `${100 - t}% 50%`] }[dir];
  return { size: `${iw * c}px ${ih * c}px`, from: a, to: b, vert, w: iw * c, h: ih * c, endPct: Number(b.split(' ')[1].replace('%', '')) };   // vert / w / h / endPct：上下移動結束後縮成直式 CG 要用
}

function previewCgMotion(name) {
  const { m, b } = modalBox();
  if (!cgFx) cgFx = 'up';
  const h = document.createElement('h3'); h.textContent = `運鏡預覽：${name}`; b.appendChild(h);
  const row = document.createElement('div'); row.className = 'form-row';
  const s = mkSelect(CG_FX, cgFx);
  const sec = document.createElement('input'); sec.type = 'number'; sec.min = 1; sec.max = 60; sec.step = 1; sec.value = cgSec; sec.style.width = '56px';
  row.append(s, sec, document.createTextNode('秒')); b.appendChild(row);
  const W = 640, k = W / 1216;
  const view = document.createElement('div'); view.className = 'cg-motion-view'; view.style.cssText = `width:${W}px;height:${Math.round(832 * k)}px;overflow:hidden;position:relative;background:#111;margin:8px auto;border:1px solid var(--line)`;
  const inner = document.createElement('div'); inner.style.cssText = `position:absolute;left:0;top:0;width:1216px;height:832px;transform-origin:0 0;transform:scale(${k})`;
  const img = document.createElement('div'); img.style.cssText = `position:absolute;inset:0;background:url("${url('cg', name)}") center/cover`;
  const nat = new Image(); nat.onload = () => play(); nat.src = url('cg', name);
  const pic = document.createElement('div'); pic.style.cssText = `position:absolute;inset:0;opacity:0;background:rgba(0,0,0,.6) url("${url('cg', name)}") center/contain no-repeat`;
  inner.append(img, pic); view.appendChild(inner); b.appendChild(view);
  let an = null, fade = [];
  const play = () => {
    if (an) an.cancel(); an = null; fade.forEach(f => f.cancel()); fade = [];
    cgFx = s.value; cgSec = Math.max(1, Math.min(60, Number(sec.value) || 8));
    img.style.backgroundSize = 'cover'; img.style.backgroundPosition = 'center';
    if (cgFx && nat.naturalWidth) {
      const p = cgPlan(nat.naturalWidth, nat.naturalHeight, cgFx);
      img.style.backgroundSize = p.size;
      img.style.backgroundRepeat = 'no-repeat';
      an = img.animate([{ backgroundPosition: p.from }, { backgroundPosition: p.to }], { duration: cgSec * 1000, easing: 'linear', direction: 'alternate', iterations: Infinity });   // 來回重複移動
    }
  };
  s.onchange = play; sec.onchange = play;
  const note = document.createElement('div'); note.className = 'muted'; note.textContent = '預覽框就是遊戲畫面（縮小）。可以改方向、秒數，改完會自動重播；圖會來回重複移動，直到換圖或收起。滿意按「加入」，不要就按「取消」。'; b.appendChild(note);
  const msg = modalButtons(b, () => { play(); closeEditModal(); setCg(name); renderAssets(); }, '加入');
  const re = document.createElement('button'); re.textContent = '⟲ 重播'; re.onclick = play; b.querySelector('.btns').prepend(re);
  b.querySelector('.btns').lastChild.onclick = () => { closeEditModal(); renderAssets(); };
  modalKeys(m, () => { play(); closeEditModal(); setCg(name); renderAssets(); });
  m.hidden = false; play();
}
function imgCard(dir, name, size, buttons, curName, tall) {
  const c = document.createElement('div'); c.className = 'card' + (curName === name ? ' cur' : '');
  const th = document.createElement('div'); th.className = 'th' + (tall ? ' tall' : '');
  th.style.backgroundImage = `url("${url(dir, name)}")`;
  th.title = `${name}（${(size / 1024).toFixed(0)} KB）`;
  th.onclick = buttons[0][1];
  const cap = document.createElement('div'); cap.className = 'cap'; cap.textContent = name;
  c.append(th, cap);
  if (buttons.length > 1 || buttons[0][0]) {
    const acts = document.createElement('div'); acts.className = 'acts';
    buttons.forEach(([t, fn]) => { if (!t) return; const b = document.createElement('button'); b.textContent = t; b.onclick = fn; acts.appendChild(b); });
    c.appendChild(acts);
  }
  return c;
}
function renderTabs() {
  const box = $('#tabs'); box.textContent = '';
  const sel_ = document.createElement('select'); sel_.id = 'tab-sel'; sel_.title = '素材類別';
  TABS.forEach(([k, label]) => { const o = document.createElement('option'); o.value = k; o.textContent = label; sel_.appendChild(o); });
  sel_.value = tab;
  sel_.onchange = () => { tab = sel_.value; stopPlayer(); renderAssets(); };
  box.appendChild(sel_);
}
// 素材排序：最新加入在前（預設）／最舊加入在前／檔名；選擇會記住
let assetSort = 'new';
try { assetSort = localStorage.getItem('assetSort') || 'new'; } catch (e) {}
const sortAssets = list => list.slice().sort((a, b) => assetSort === 'name' ? a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }) : (assetSort === 'old' ? 1 : -1) * ((a.mtime || 0) - (b.mtime || 0)) || a.name.localeCompare(b.name));
function renderAssets() {
  const box = $('#assets'), top = box.scrollTop; box.textContent = '';
  const V = stateAt(displayIndex(sel));
  const isImg = n => /\.(webp|png|jpe?g|svg|gif)$/i.test(n);
  if (tab === 'bg' || tab === 'cg') {
    // 鑑賞模式的縮圖（thumbs/ 裡、外面另有同名正式版的圖）不列出來，免得套用到模糊的版本；檔案還在。
    // thumbs/ 裡沒有正式版的圖是放在那裡的原圖，照樣列出
    const stem = n => n.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
    const full = new Set((assets[tab] || []).filter(a => !a.name.startsWith('thumbs/')).map(a => stem(a.name)));
    const list = sortAssets((assets[tab] || []).filter(a => isImg(a.name) && !(tab === 'cg' && a.name.startsWith('thumbs/') && full.has(stem(a.name)))));
    if (!list.length) { box.innerHTML = '<div class="empty">這個資料夾還沒有圖片</div>'; return; }
    if (tab === 'bg') {
      const offRow = document.createElement('div'); offRow.className = 'row';
      offRow.innerHTML = '<span class="nm">關掉背景（@bg off）：從選取的這一句開始沒有背景圖</span>';
      const ob = document.createElement('button'); ob.textContent = '套用';
      ob.onclick = () => apply(`@bg off${bgMode ? ' ' + bgMode : ''}`, c => c.name === 'bg');
      offRow.appendChild(ob); box.appendChild(offRow);
      const bar = document.createElement('div'); bar.className = 'row';
      const lb = document.createElement('span'); lb.className = 'nm'; lb.textContent = '換背景時的轉場';
      const s = document.createElement('select');
      [['', '淡入淡出（預設）'], ['cut', '直接切換'], ['black', '變黑再亮']].forEach(([v, n]) => { const o = document.createElement('option'); o.value = v; o.textContent = n; s.appendChild(o); });
      s.value = bgMode; s.onchange = () => { bgMode = s.value; };
      bar.append(lb, s); box.appendChild(bar);
    }
    if (tab === 'cg') {
      const bar = document.createElement('div'); bar.className = 'row';
      const lb = document.createElement('span'); lb.className = 'nm'; lb.textContent = '「當 CG」時的運鏡（從圖片的一端開始，慢慢往另一端移，不會移到底）';
      const s = mkSelect(CG_FX, cgFx); s.onchange = () => { cgFx = s.value; };
      const sec = document.createElement('input'); sec.type = 'number'; sec.min = 1; sec.max = 60; sec.step = 1; sec.value = cgSec; sec.style.width = '56px'; sec.title = '運鏡花幾秒（預設 8）';
      sec.oninput = () => { cgSec = Math.max(1, Math.min(60, Number(sec.value) || 8)); };
      bar.append(lb, s, sec, document.createTextNode('秒')); box.appendChild(bar);
    }
    const g = document.createElement('div'); g.className = 'grid';
    list.forEach(a => {
      if (tab === 'bg') g.appendChild(imgCard('bg', a.name, a.size, [['', () => showImgViewer('bg', a.name, a.size)], ['套用', () => setBg(a.name)], ['刪除', () => confirmDeleteAsset('bg', a.name, a.size)]], V.bg));
      else g.appendChild(imgCard('cg', a.name, a.size, [['', () => showImgViewer('cg', a.name, a.size)], ['當 CG', () => (cgFx ? previewCgMotion(a.name) : setCg(a.name))], ['預覽運鏡', () => previewCgMotion(a.name)], ['直式插圖', () => setPic(a.name, 'center')], ['疊上新插圖', () => pushPic(a.name)], ['刪除', () => confirmDeleteAsset('cg', a.name, a.size)]], V.cg || (V.pic && V.pic.name)));
    });
    box.appendChild(g);
  } else if (tab === 'chars') {
    // 讓立繪消失：左 / 中 / 右各一顆，加上「全部」。這一句畫面上沒有立繪的位置，按鈕會變灰
    const bar = document.createElement('div'); bar.className = 'row';
    const lb = document.createElement('span'); lb.className = 'nm'; lb.textContent = '讓立繪消失（寫入 @hide）';
    bar.appendChild(lb);
    POS.forEach(p => {
      const b = document.createElement('button'); b.textContent = POS_NAME[p]; b.disabled = !V.spr[p];
      b.title = V.spr[p] ? `讓${POS_NAME[p]}邊的立繪消失` : `${POS_NAME[p]}邊目前沒有立繪`; b.onclick = () => hideSprite(p);
      bar.appendChild(b);
    });
    const all = document.createElement('button'); all.textContent = '全部'; all.disabled = !POS.some(p => V.spr[p]);
    all.title = '讓所有立繪消失（@hide all）'; all.onclick = hideAll;
    bar.appendChild(all); box.appendChild(bar);
    const keys = Object.keys(chars);
    let any = false;
    keys.forEach(key => {
      const sp = chars[key].sprites || {}, names = Object.keys(sp);
      const t = document.createElement('div'); t.className = 'group-title'; t.textContent = `${chars[key].name}（${key}）`;
      const eb = document.createElement('button'); eb.textContent = '改名／改 id'; eb.title = '改這個角色的顯示名稱或 id（改 id 會同步改所有章節）'; eb.onclick = () => showEditChar(key);
      const db = document.createElement('button'); db.textContent = '刪除角色'; db.onclick = () => confirmDeleteChar(key);
      t.append(' ', eb, db);
      if (!names.length) {
        const nt = document.createElement('div'); nt.className = 'muted'; nt.textContent = '還沒有登記立繪';
        box.append(t, nt); return;
      }
      any = true;
      const g = document.createElement('div'); g.className = 'grid';
      names.forEach(e => {
        const size = ((assets.chars || []).find(a => a.name === sp[e]) || {}).size || 0;
        const cur = POS.some(p => V.spr[p] && V.spr[p].c === key && V.spr[p].e === e) ? sp[e] : null;
        const c = imgCard('chars', sp[e], size, [['', () => showImgViewer('chars', sp[e], size)], [`放${POS_NAME[curPos()]}`, () => showSprite(key, e, curPos())], ['刪除', () => confirmDeleteSprite(key, e, sp[e], size)]], cur, true);
        c.querySelector('.cap').textContent = `${e}（${sp[e]}）`;
        g.appendChild(c);
      });
      box.append(t, g);
    });
    // 放在 assets/chars 但還沒登記到 chars.json 的圖片：在這裡直接登記
    const used = new Set();
    keys.forEach(k => Object.values(chars[k].sprites || {}).forEach(f => used.add(f)));
    const loose = sortAssets((assets.chars || []).filter(a => isImg(a.name) && !used.has(a.name)));
    if (loose.length) {
      const t = document.createElement('div'); t.className = 'group-title'; t.textContent = '尚未登記的立繪檔案（選角色、取表情名稱後按「登記」）';
      const g = document.createElement('div'); g.className = 'grid';
      loose.forEach(a => g.appendChild(looseCard(a, keys)));
      box.append(t, g);
    } else if (!any) { const em = document.createElement('div'); em.className = 'empty'; em.innerHTML = 'assets/chars 裡還沒有立繪圖片。<br>把 PNG 放進去，這裡就會出現，可以直接登記。'; box.appendChild(em); }
    box.appendChild(newCharForm());
  } else {
    const dir = tab, list = sortAssets(assets[dir] || []);
    box.appendChild(importBar(dir));
    if (dir === 'bgm') {
      const fr = document.createElement('div'); fr.className = 'row';
      const fl = document.createElement('span'); fl.className = 'nm'; fl.textContent = '漸變秒數（淡入 / 淡出）；留空 = 預設（停止 1.5 秒、換歌 1 秒）';
      const fi = document.createElement('input'); fi.type = 'number'; fi.min = 0; fi.max = 30; fi.step = 0.5; fi.value = bgmFade; fi.placeholder = '預設'; fi.style.width = '70px';
      fi.oninput = () => { bgmFade = fi.value === '' ? '' : String(Math.max(0, Math.min(30, Number(fi.value) || 0))); };
      fr.append(fl, fi); box.appendChild(fr);
    }
    if (dir === 'bgm') {
      const off = document.createElement('div'); off.className = 'row';
      off.innerHTML = '<span class="nm">停止音樂（@bgm off）</span>';
      const b = document.createElement('button'); b.textContent = '套用'; b.onclick = () => apply(`@bgm off${bgmFade !== '' ? ' ' + bgmFade : ''}`, c => c.name === 'bgm');
      off.appendChild(b); box.appendChild(off);
    }
    if (dir === 'se') {
      const nt = document.createElement('div'); nt.className = 'muted'; nt.style.margin = '2px 2px 8px';
      nt.textContent = '「套用」= 播一次；「循環」= 一直重複播放（環境音）；「停止」= 從選取的這一句開始，只停止這個音效（不管是循環的，還是播很長還沒播完的）。預覽下方的「循環音效」標籤按 ✕ 也能停。可以和背景音樂同時播。';
      box.appendChild(nt);
      const fr = document.createElement('div'); fr.className = 'row';
      const fl = document.createElement('span'); fl.className = 'nm'; fl.textContent = '循環音效的淡入／淡出秒數（留空 = 預設：淡入 0.8 秒、停止 1 秒）';
      const fi = document.createElement('input'); fi.type = 'number'; fi.min = 0; fi.max = 30; fi.step = 0.5; fi.value = seFade; fi.placeholder = '預設'; fi.style.width = '70px';
      fi.oninput = () => { seFade = fi.value === '' ? '' : String(Math.max(0, Math.min(30, Number(fi.value) || 0))); };
      fr.append(fl, fi); box.appendChild(fr);
      const offAll = document.createElement('div'); offAll.className = 'row';
      offAll.innerHTML = '<span class="nm">停止全部循環音效（@se off）</span>';
      const ob = document.createElement('button'); ob.textContent = '停止'; ob.onclick = () => mutate(() => { const j = displayIndex(sel); lines.splice(j, 0, `@se off${seFade !== '' ? ' ' + seFade : ''}`); sel = j + 1; });
      offAll.appendChild(ob); box.appendChild(offAll);
    }
    if (dir === 'voice') {
      const nt = document.createElement('div'); nt.className = 'muted'; nt.style.margin = '2px 2px 8px';
      nt.textContent = '先選好左邊的那一句台詞，再按「套用」，會在這一句前面寫入 @voice 檔名；玩家點下一句時語音會自動停止。';
      box.appendChild(nt);
      const off = document.createElement('div'); off.className = 'row';
      off.innerHTML = '<span class="nm">這一句不要語音／提前停止（@voice off）</span>';
      const b = document.createElement('button'); b.textContent = '套用'; b.onclick = () => apply('@voice off', c => c.name === 'voice');
      off.appendChild(b); box.appendChild(off);
    }
    const curVoice = dir === 'voice' ? (voiceAt(displayIndex(sel)) || {}).name : null;
    if (!list.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = dir === 'voice' ? '還沒有語音檔。按上面的「＋匯入」，或把檔案放進 assets/voice/。' : '這個資料夾還沒有檔案'; box.appendChild(d); }
    list.forEach(a => {
      const r = document.createElement('div'); r.className = 'row' + ((dir === 'bgm' && V.bgm === a.name) || (dir === 'voice' && curVoice === a.name) ? ' cur' : '');
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = dir === 'voice' ? `${a.name}（${(a.size / 1024).toFixed(0)} KB）` : `${a.name}（${(a.size / 1024 / 1024).toFixed(2)} MB）`;
      const p = document.createElement('button'); p.className = 'play'; p.textContent = '▶'; p.title = '試聽'; p.onclick = () => previewAudio(dir, a.name, p);
      const ap = document.createElement('button'); ap.textContent = '套用'; ap.title = dir === 'se' ? '播放一次' : ''; ap.onclick = () => (dir === 'bgm' ? setBgm(a.name) : dir === 'voice' ? setVoice(a.name) : addSe(a.name));
      r.append(nm, p, ap);
      const dl = document.createElement('button'); dl.textContent = '刪除'; dl.onclick = () => confirmDeleteAsset(dir, a.name, a.size);
      if (dir !== 'se') r.appendChild(dl);
      if (dir === 'se') {
        const lp = document.createElement('button'); lp.textContent = '循環'; lp.title = '一直重複播放，直到停止'; lp.onclick = () => loopSe(a.name); r.appendChild(lp);
        const sp = document.createElement('button'); sp.textContent = '停止'; sp.title = '從選取的這一句開始，只停止這個音效（循環或還在播放的都會停）'; sp.onclick = () => stopLoopAt(a.name); r.append(sp, dl);
      }
      box.appendChild(r);
    });
  }
  box.scrollTop = top;
}

function reloadPreview() { pvReady = false; $('#pv').src = '/index.html?editor=1&t=' + Date.now(); }   // 預覽要重新載入才讀得到新的 chars.json

// 新增角色：id、名稱、名字顏色
function newCharForm() {
  const box = document.createElement('div');
  const t = document.createElement('div'); t.className = 'group-title'; t.textContent = '＋新增角色';
  const r = document.createElement('div'); r.className = 'form-row';
  const id = document.createElement('input'); id.type = 'text'; id.placeholder = '角色 id（英文）'; id.title = '劇情與設定檔用的代號，只能英文字母、數字、底線，例如 mika';
  const nm = document.createElement('input'); nm.type = 'text'; nm.placeholder = '顯示名稱'; nm.maxLength = 12; nm.title = '對話框上顯示的名字（最多 12 字、不可含冒號）';
  const col = document.createElement('input'); col.type = 'color'; col.value = '#ffd6a5'; col.title = '名字的顏色';
  const b = document.createElement('button'); b.textContent = '新增';
  b.onclick = async () => {
    try {
      await api('/api/chars/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id.value.trim(), name: nm.value, color: col.value }) });
      chars = await api('/chars.json'); reloadPreview();
      status(`已新增角色：${nm.value}`, 'ok'); renderAll();
    } catch (e) { status('新增角色失敗：' + e.message, 'err'); alert('新增角色失敗：' + e.message); }
  };
  r.append(id, nm, col, b);
  const hint = document.createElement('div'); hint.className = 'muted'; hint.textContent = '新增後，到上面「尚未登記的立繪檔案」就能替這個角色登記立繪；寫台詞時也能選這個說話者。';
  box.append(t, r, hint);
  return box;
}

// 尚未登記的立繪：選角色 + 表情名稱，寫進 chars.json
function looseCard(a, keys) {
  const c = imgCard('chars', a.name, a.size, [['', () => {}]], null, true);
  const sel = document.createElement('select');
  keys.forEach(k => { const o = document.createElement('option'); o.value = k; o.textContent = chars[k].name; sel.appendChild(o); });
  const guess = a.name.replace(/\.[^.]+$/, '').replace(/^.*?[_\-]/, '') || 'normal';
  const inp = document.createElement('input'); inp.value = guess; inp.placeholder = '表情名稱'; inp.title = '表情名稱，例如 normal、smile（不可有空格）';
  const btn = document.createElement('button'); btn.textContent = '登記';
  btn.onclick = async () => {
    try {
      await api('/api/chars/sprite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ char: sel.value, expr: inp.value, file: a.name }) });
      chars = await api('/chars.json'); assets = await api('/api/assets');
      reloadPreview();
      status(`已登記：${chars[sel.value].name} / ${inp.value}`, 'ok'); renderAll();
    } catch (e) { status('登記失敗：' + e.message, 'err'); alert('登記失敗：' + e.message); }
  };
  const acts = document.createElement('div'); acts.className = 'acts'; acts.style.flexDirection = 'column';
  const del = document.createElement('button'); del.textContent = '刪除'; del.onclick = () => confirmDeleteAsset('chars', a.name, a.size);
  acts.append(sel, inp, btn, del); c.appendChild(acts);
  return c;
}

// ---------- 匯入音訊 ----------
const AUDIO_RE = /\.(mp3|ogg|wav|m4a)$/i;
async function uploadAudio(dir, files) {
  const list = [...files].filter(f => AUDIO_RE.test(f.name));
  if (!list.length) { status('請選擇 mp3 / ogg / wav / m4a 音訊檔', 'err'); alert('請選擇 mp3 / ogg / wav / m4a 音訊檔'); return; }
  let ok = 0; const errs = [];
  for (const f of list) {
    status(`匯入中：${f.name}（${(f.size / 1024 / 1024).toFixed(1)} MB）…`);
    try {
      await api(`/api/upload?dir=${dir}&name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
      ok++;
      if (dir === 'voice' && f.size > 1024 * 1024) errs.push(`「${f.name}」有 ${(f.size / 1024 / 1024).toFixed(1)} MB，語音偏大，建議壓成 64kbps 的單聲道 MP3`);
      if (dir === 'bgm' && f.size > 5 * 1024 * 1024) errs.push(`「${f.name}」有 ${(f.size / 1024 / 1024).toFixed(1)} MB，偏大，建議壓成 128kbps 的 MP3，可以加快載入`);
    } catch (e) { errs.push(`「${f.name}」匯入失敗：${e.message}`); }
  }
  assets = await api('/api/assets');
  renderAssets();
  status(`已匯入 ${ok} 個檔案` + (errs.length ? '（有提醒）' : ''), errs.some(m => m.includes('失敗')) ? 'err' : 'ok');
  if (errs.length) alert(errs.join('\n'));
}
function importBar(dir) {
  const bar = document.createElement('div'); bar.className = 'row import';
  const lb = document.createElement('span'); lb.className = 'nm';
  lb.textContent = `匯入新的${dir === 'bgm' ? '音樂' : dir === 'se' ? '音效' : '語音'}（選檔案，或把檔案拖進這一欄）`;
  const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.accept = '.mp3,.ogg,.wav,.m4a,audio/*'; inp.hidden = true;
  inp.onchange = () => { const fs = [...inp.files]; inp.value = ''; if (fs.length) uploadAudio(dir, fs); };
  const b = document.createElement('button'); b.textContent = '＋匯入'; b.onclick = () => inp.click();
  bar.append(lb, b, inp);
  return bar;
}
(() => {
  const box = $('#assets');
  box.addEventListener('dragover', e => { if (tab === 'bgm' || tab === 'se' || tab === 'voice') { e.preventDefault(); box.classList.add('drop'); } });
  box.addEventListener('dragleave', () => box.classList.remove('drop'));
  box.addEventListener('drop', e => {
    box.classList.remove('drop');
    if (tab !== 'bgm' && tab !== 'se' && tab !== 'voice') return;
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) uploadAudio(tab, e.dataTransfer.files);
  });
})();

// ---------- 從這一句試玩 ----------
let playWin = null;
function parseFlags(text) {
  const f = {};
  for (const part of text.split(/[,，;；\s]+/).filter(Boolean)) {
    const m = part.match(/^(\w+)=(.*)$/);
    if (m) f[m[1]] = /^-?\d+(\.\d+)?$/.test(m[2]) ? Number(m[2]) : m[2];
  }
  return f;
}
function fitPlay() {
  const wrap = $('#play-wrap'); if (!wrap) return;
  const k = Math.min((innerWidth * 0.92) / 1216, (innerHeight - 175) / 832, 1);
  $('#play-frame').style.transform = `scale(${k})`;
  wrap.style.width = Math.round(1216 * k) + 'px'; wrap.style.height = Math.round(832 * k) + 'px';
}
function startPlaytest() {
  if (editIdx != null) return;
  const j = /^@(marquee|title)\b/.test(lines[sel] || '') ? sel : displayIndex(sel);     // 選 @marquee／@title 那一行：從動畫開始播
  if (j >= lines.length) { alert('選取的這一行之後沒有台詞可以試玩。請先選一句台詞或選項。'); return; }
  playLine = j;
  const m = $('#play-modal'); m.hidden = false;
  $('#play-title').textContent = `從第 ${j + 1} 行開始試玩（${chapterId}）：${(sayLabel(j) || lines[j]).slice(0, 24)}`;
  $('#play-end').textContent = '';
  fitPlay(); launchPlay();
}
let playLine = 0;
function launchPlay() {
  const f = $('#play-frame');
  playWin = null;
  f.src = '/index.html?playtest=1&t=' + Date.now();     // 重新載入 = 從頭開始，也會停掉上一次的音樂
}
function closePlaytest() {
  $('#play-modal').hidden = true;
  playWin = null;
  $('#play-frame').src = 'about:blank';                 // 卸載遊戲，音樂就會停止
}
function onPlayReady(source) {
  const j = playLine;
  playWin = source;
  source.postMessage({ type: 'playtest', chapter: chapterId, text: joinText(), line: j, V: stateAt(j), flags: parseFlags($('#play-flags').value) }, location.origin);
}
addEventListener('message', e => {
  if (e.origin !== location.origin || !e.data) return;
  const f = $('#play-frame');
  if (f && e.source === f.contentWindow) {
    if (e.data.type === 'ready') onPlayReady(e.source);
    else if (e.data.type === 'done') $('#play-end').textContent = '試玩結束（劇情走到結尾）。可以按「重新開始」再試一次。';
  }
});
$('#btn-play').onclick = startPlaytest;
$('#play-restart').onclick = launchPlay;
$('#play-close').onclick = closePlaytest;
addEventListener('resize', fitPlay);
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#play-modal').hidden) { e.preventDefault(); closePlaytest(); } }, true);

// ---------- 劇情結構總覽 ----------
// 把章節切成「段落」（開頭 + 每個標籤一段），畫出段落之間怎麼連：選項、跳轉、條件、自然接下去、結局、換章節
function buildGraph() {
  const secs = [];
  let cur = { name: '（開頭）', start: 0, label: null };
  kinds.forEach((k, i) => { if (k === 'label') { cur.end = i - 1; secs.push(cur); cur = { name: labelName(lines[i]), start: i, label: i }; } });
  cur.end = lines.length - 1; secs.push(cur);
  const byName = {}; secs.forEach(s => { byName[s.name] = s; });
  for (const s of secs) {
    s.says = 0; s.first = -1; s.edges = []; s.ends = []; s.chapters = []; s.content = false; let last = -1;
    for (let i = s.start; i <= s.end; i++) {
      const k = kinds[i];
      if (k === 'say') { s.says++; if (s.first < 0) s.first = i; }
      if (k !== 'blank' && k !== 'comment' && k !== 'label') { s.content = true; last = i; }
      if (k === 'opt') { const o = parseOpt(lines[i]); if (o) s.edges.push({ to: o.target, label: o.text, kind: 'choice', line: i }); }
      else if (k === 'cmd') {
        const c = parseCmd(lines[i]);
        if (c.name === 'jump' && c.args[0]) s.edges.push({ to: c.args[0], label: '', kind: 'jump', line: i });
        else if (c.name === 'if') { const f = parseIf(lines[i]); if (f) s.edges.push({ to: f.target, label: `${f.key} ${f.op} ${f.val}`, kind: 'if', line: i }); }
        else if (c.name === 'chapter') s.chapters.push({ id: c.args[0], line: i });
        else if (c.name === 'ending') s.ends.push({ name: c.args.join(' '), line: i });
        else if (c.name === 'end') s.ends.push({ name: '結束', line: i });
      }
    }
    if (s.first < 0) { for (let i = s.start; i <= s.end; i++) if (kinds[i] === 'choiceStart' || kinds[i] === 'cmd') { s.first = i; break; } }
    s.terminal = last >= 0 && isTerminator(last);
  }
  // 自然接下去（上一段沒有跳走，直接讀下一段）
  secs.forEach((s, n) => { if (n + 1 < secs.length && s.content && !s.terminal) s.edges.push({ to: secs[n + 1].name, label: '', kind: 'next', line: s.end }); });
  return { secs: secs.filter((s, n) => s.content || n > 0), byName };
}
function refreshOutline() { if (!$('#outline-modal').hidden) showOutline(); }
// 在總覽新增段落：放在目前選取那一段的後面（沒有選取就放章末），並在那一段結尾自動加 @jump 接過去（已經是跳轉／選項／結局結尾就不加）；改名／新增都只改編輯器內容，按儲存才寫進檔案
// 刪除段落：整段（從 *標籤 到下一個標籤之前）從編輯器移除；指向它的跳轉不會被刪，會變成紅色的「找不到標籤」。可 Ctrl+Z 復原，按儲存才寫進檔案
async function deleteSection(sec) {
  const name = sec.name, cnt = Math.max(0, sec.end - sec.start + 1);
  const mine = refsTo(name);
  const out = await outsideRefs(name);
  const msg = `刪除段落「${name}」（第 ${sec.start + 1}–${sec.end + 1} 行，共 ${cnt} 行）？\n`
    + (mine.length ? `\n這一章有 ${mine.length} 處跳轉指向它，刪掉後那些跳轉會找不到標籤（不會自動刪除，總覽裡會顯示成紅色）。` : '\n沒有任何跳轉指向它。')
    + (out.length ? `\n其他章節還有 ${out.length} 處引用它：\n${out.slice(0, 6).join('\n')}${out.length > 6 ? '\n…' : ''}` : '')
    + '\n\n刪除後可以用 Ctrl+Z 復原；按「儲存」才會真的寫進檔案。';
  if (!confirm(msg)) return;
  mutate(() => { lines.splice(sec.start, cnt); sel = Math.max(0, Math.min(sec.start, lines.length - 1)); });
  status(`已刪除段落「${name}」（${cnt} 行）${mine.length ? `；還有 ${mine.length} 處跳轉指向它，請處理` : ''}。還沒存檔，按儲存才會寫進檔案`, mine.length ? 'err' : 'ok');
  refreshOutline();
}
function addOutlineSection() {
  const { secs } = buildGraph();
  const s = secs.find(x => sel >= x.start && sel <= x.end);
  addLabel(s ? s.end + 1 : lines.length, s || null);
}
function showOutline() {
  const { secs, byName } = buildGraph();
  const W = 200, H = 70, GX = 110, GY = 26, PAD = 24;
  const names = new Set(secs.map(s => s.name));
  // 入度（用來標示「沒有人跳到」的段落）與 BFS 分層
  const indeg = {}; secs.forEach(s => { indeg[s.name] = 0; });
  secs.forEach(s => s.edges.forEach(e => { if (indeg[e.to] !== undefined) indeg[e.to]++; }));
  const level = {}; const q = [];
  const startName = secs[0] && secs[0].name;
  if (startName) { level[startName] = 0; q.push(startName); }
  while (q.length) {
    const n = q.shift();
    byName[n].edges.forEach(e => { if (names.has(e.to) && level[e.to] === undefined) { level[e.to] = level[n] + 1; q.push(e.to); } });
  }
  let maxL = Math.max(0, ...Object.values(level));
  secs.forEach(s => { if (level[s.name] === undefined) level[s.name] = maxL + 1; });       // 沒連到的放最後一欄
  const cols = {}; secs.forEach(s => { (cols[level[s.name]] = cols[level[s.name]] || []).push(s); });
  const pos = {};
  Object.keys(cols).map(Number).sort((a, b) => a - b).forEach(l => cols[l].forEach((s, r) => { pos[s.name] = { x: PAD + l * (W + GX), y: PAD + r * (H + GY) }; }));
  // 找不到的目標，畫成紅色虛線的「缺少」節點
  const missing = [...new Set(secs.flatMap(s => s.edges.map(e => e.to)).filter(t => !names.has(t) && !t.includes('/')))];
  const lastCol = Math.max(...Object.keys(cols).map(Number), 0) + 1;
  missing.forEach((n, r) => { pos['?' + n] = { x: PAD + lastCol * (W + GX), y: PAD + r * (H + GY) }; });
  const widthN = Math.max(...Object.values(pos).map(p => p.x + W), 400) + PAD;
  const heightN = Math.max(...Object.values(pos).map(p => p.y + H), 200) + PAD;

  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); Object.entries(attrs || {}).forEach(([k, v]) => e.setAttribute(k, v)); if (parent) parent.appendChild(e); return e; };
  const svg = mk('svg', { width: widthN, height: heightN, viewBox: `0 0 ${widthN} ${heightN}` });
  const defs = mk('defs', {}, svg);
  [['choice', '#d9a6ff'], ['jump', '#9aa6c0'], ['if', '#ffb86b'], ['next', '#6b7690'], ['chap', '#6fd6a0']].forEach(([k, c]) => {
    const mr = mk('marker', { id: 'ar-' + k, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, defs);
    mk('path', { d: 'M0,0 L10,5 L0,10 z', fill: c }, mr);
  });
  const COL = { choice: '#d9a6ff', jump: '#9aa6c0', if: '#ffb86b', next: '#6b7690' };
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const gEdges = mk('g', {}, svg), gNodes = mk('g', {}, svg);
  let ci = 0;
  secs.forEach(s => {
    const a = pos[s.name];
    s.edges.forEach(e => {
      const bn = names.has(e.to) ? e.to : e.to.includes('/') ? null : '?' + e.to;
      if (!bn) return;
      const b = pos[bn]; if (!b) return;
      const back = b.x <= a.x;
      const sx = a.x + W, sy = a.y + H / 2 + (ci++ % 3 - 1) * 6, tx = b.x, ty = b.y + H / 2;
      const d = back ? `M ${a.x + W / 2} ${a.y + H} C ${a.x + W / 2} ${a.y + H + 70}, ${b.x + W / 2} ${b.y + H + 70}, ${b.x + W / 2} ${b.y + H}`
        : `M ${sx} ${sy} C ${sx + GX * 0.6} ${sy}, ${tx - GX * 0.6} ${ty}, ${tx} ${ty}`;
      mk('path', { d, fill: 'none', stroke: COL[e.kind], 'stroke-width': e.kind === 'choice' ? 2.2 : 1.6, 'stroke-dasharray': e.kind === 'next' ? '5 4' : e.kind === 'if' ? '2 3' : '', 'marker-end': `url(#ar-${e.kind})`, opacity: .9 }, gEdges);
      const label = e.label ? trunc(e.label, 12) : '';
      if (label) {
        const mx = back ? (a.x + b.x) / 2 + W / 2 : (sx + tx) / 2, my = back ? Math.max(a.y, b.y) + H + 52 : (sy + ty) / 2;
        const w = label.length * 13 + 12;
        mk('rect', { x: mx - w / 2, y: my - 11, width: w, height: 20, rx: 6, fill: '#10131c', stroke: COL[e.kind], 'stroke-width': .8 }, gEdges);
        const tt = mk('text', { x: mx, y: my + 4, 'text-anchor': 'middle', 'font-size': 12, fill: COL[e.kind] }, gEdges); tt.textContent = label;
      }
    });
  });
  const dispS = displayIndex(sel);
  secs.forEach(s => {
    const p = pos[s.name];
    const isCur = sel >= s.start && sel <= s.end;
    const ending = s.ends.length > 0, orphan = s.name !== secs[0].name && indeg[s.name] === 0 && secs[0].name !== s.name && s.label !== null;
    const g = mk('g', { transform: `translate(${p.x},${p.y})`, style: 'cursor:pointer' }, gNodes);
    mk('rect', { width: W, height: H, rx: 10, fill: isCur ? '#243253' : '#171c29', stroke: isCur ? '#7aa7ff' : ending ? '#6fd6a0' : orphan ? '#ff9a9a' : '#2a3247', 'stroke-width': isCur ? 2.4 : 1.6, 'stroke-dasharray': orphan ? '5 4' : '' }, g);
    const t1 = mk('text', { x: 12, y: 22, 'font-size': 14, 'font-weight': 700, fill: s.label === null ? '#ffb86b' : '#e8ecf5' }, g); t1.textContent = trunc(s.name, 16) + (s.label === null ? '' : '');
    const first = s.first >= 0 && kinds[s.first] === 'say' ? sayLabel(s.first) : s.first >= 0 ? '（選項／指令）' : '（空）';
    const t2 = mk('text', { x: 12, y: 42, 'font-size': 12, fill: '#8d97ad' }, g); t2.textContent = trunc(first, 15);
    const badges = [`${s.says} 句`, ...s.ends.map(e => '🏁 ' + trunc(e.name, 6)), ...s.chapters.map(c => '→ ' + c.id), ...(orphan ? ['沒人跳到'] : [])].join('　');
    const t3 = mk('text', { x: 12, y: 60, 'font-size': 11, fill: ending ? '#6fd6a0' : orphan ? '#ff9a9a' : '#6b7690' }, g); t3.textContent = trunc(badges, 22);
    const tip = mk('title', {}, g); tip.textContent = `${s.name}（第 ${s.start + 1}–${s.end + 1} 行）\n${first}`;
    g.onclick = () => { sel = s.first >= 0 ? s.first : s.start; $('#outline-modal').hidden = true; renderAll(); };
    if (s.label !== null) {                                            // 開頭段落沒有標籤，不能改名
      const rn = mk('g', { transform: `translate(${W - 26},4)`, style: 'cursor:pointer' }, g);
      mk('rect', { width: 22, height: 20, rx: 5, fill: '#10131c', stroke: '#4a5575' }, rn);
      const ic = mk('text', { x: 11, y: 15, 'text-anchor': 'middle', 'font-size': 12, fill: '#9fb4e8' }, rn); ic.textContent = '✎';
      const rt = mk('title', {}, rn); rt.textContent = '改名（所有跳轉一起更新）';
      rn.onclick = ev => { ev.stopPropagation(); renameLabel(s.label); };
      const dl = mk('g', { transform: `translate(${W - 52},4)`, style: 'cursor:pointer' }, g);
      mk('rect', { width: 22, height: 20, rx: 5, fill: '#10131c', stroke: '#6b3a40' }, dl);
      const di = mk('text', { x: 11, y: 15, 'text-anchor': 'middle', 'font-size': 12, fill: '#ff9a9a' }, dl); di.textContent = '🗑';
      const dt = mk('title', {}, dl); dt.textContent = '刪除這個段落（可復原）';
      dl.onclick = ev => { ev.stopPropagation(); deleteSection(s); };
    }
  });
  missing.forEach(n => {
    const p = pos['?' + n];
    const g = mk('g', { transform: `translate(${p.x},${p.y})` }, gNodes);
    mk('rect', { width: W, height: H, rx: 10, fill: '#2a1518', stroke: '#ff7b7b', 'stroke-width': 1.6, 'stroke-dasharray': '5 4' }, g);
    const t1 = mk('text', { x: 12, y: 28, 'font-size': 14, 'font-weight': 700, fill: '#ff9a9a' }, g); t1.textContent = '⚠ ' + trunc(n, 14);
    const t2 = mk('text', { x: 12, y: 50, 'font-size': 12, fill: '#ff9a9a' }, g); t2.textContent = '找不到這個標籤';
  });
  const box = $('#outline-body'); box.textContent = ''; box.appendChild(svg);
  const info = $('#outline-info');
  info.textContent = `共 ${secs.length} 個段落。` + (missing.length ? `⚠ ${missing.length} 個跳轉目標找不到。` : '') + '點方塊跳到那一段的第一句；方塊右上角 ✎ 改名、🗑 刪除。改完要按「儲存」才會寫進檔案。';
  $('#outline-modal').hidden = false;
}
$('#btn-outline').onclick = showOutline;
$('#outline-add').onclick = addOutlineSection;
$('#outline-close').onclick = () => { $('#outline-modal').hidden = true; };
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#outline-modal').hidden) { e.preventDefault(); $('#outline-modal').hidden = true; } }, true);

// ---------- 載入 / 儲存 ----------
function status(msg, cls) { const s = $('#status'); s.textContent = msg; s.className = cls || ''; }
async function api(path, opt) {
  const r = await fetch(path, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.status);
  return d;
}
async function openChapter(id, resume) {
  const d = await api('/api/chapter/' + encodeURIComponent(id));
  chapterId = id; editIdx = null; editNew = false;
  const text = d.text.replace(/\r\n/g, '\n');
  trailingNL = text.endsWith('\n');
  lines = (trailingNL ? text.slice(0, -1) : text).split('\n');
  savedText = joinText();
  undoStack.length = 0; classify();
  sel = Math.max(0, lines.findIndex((_, i) => kinds[i] === 'say'));
  const lp = resume && lastPos();
  if (lp && lp.id === id) sel = findLastLine(lp);
  $('#chapter').value = id;
  status('已載入 ' + id + '.txt' + (lp && lp.id === id ? `（回到上次編輯的第 ${sel + 1} 行）` : ''));
  renderAll();
}
// ---------- 儲存前檢查：句子中間的句號 ----------
// 句號只能在一句話的最後（後面可以接 」』） 這類收尾引號）；放在句子中間的 。 必須先改掉才能儲存（沒有「照樣儲存」）
const MID_PERIOD = /。(?=[」』）)”’"'\s]*[^」』）)”’"'\s])/g;
function periodIssues() {
  const out = [];
  lines.forEach((l, i) => {
    if (kinds[i] !== 'say') return;
    const t = sayInfo(l).text;
    MID_PERIOD.lastIndex = 0;
    const pos = []; let m; while ((m = MID_PERIOD.exec(t))) pos.push(m.index);
    if (!pos.length) return;
    let shown = t;
    [...pos].reverse().forEach(p => { shown = shown.slice(0, p) + '【。】' + shown.slice(p + 1); });
    out.push({ line: i, count: pos.length, shown });
  });
  return out;
}
function showPeriodWarning(issues) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `⚠ 有 ${issues.length} 行的句號放在句子中間，要改完才能儲存`; b.appendChild(h);
  const p = document.createElement('div'); p.className = 'ctx';
  p.textContent = '句號「。」只能放在一句話的最後。下面每一行的【。】是放在中間的句號，請刪掉它（或改成逗號，／拆成兩行），改完再儲存。';
  b.appendChild(p);
  const box = document.createElement('div'); box.style.cssText = 'max-height:46vh;overflow:auto;margin:8px 0';
  issues.forEach(i => {
    const row = document.createElement('div'); row.className = 'row';
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = `第 ${i.line + 1} 行（${i.count} 處）：${i.shown.length > 70 ? i.shown.slice(0, 70) + '…' : i.shown}`;
    const go = document.createElement('button'); go.textContent = '跳到這一行';
    go.onclick = () => { closeEditModal(); sel = i.line; renderAll(); };
    row.append(nm, go); box.appendChild(row);
  });
  b.appendChild(box);
  const btns = document.createElement('div'); btns.className = 'btns';
  const first = document.createElement('button'); first.textContent = '跳到第一處並關閉';
  first.onclick = () => { closeEditModal(); sel = issues[0].line; renderAll(); };
  const all = document.createElement('button'); all.textContent = `全部改成逗點「，」（${issues.reduce((n, i) => n + i.count, 0)} 處）`;
  all.onclick = () => {                                   // 把這些行中間的 。 全換成 ，（句尾的句號不動），改完再按儲存
    if (!textGuard()) return;
    const n = issues.reduce((s, i) => s + i.count, 0);
    mutate(() => { issues.forEach(i => { lines[i.line] = lines[i.line].replace(MID_PERIOD, '，'); }); sel = issues[0].line; });
    closeEditModal(); status(`已把 ${n} 處中間的句號改成逗點，可以按儲存了（Ctrl+Z 可復原）`, 'ok');
  };
  btns.append(all, first); b.appendChild(btns);
  m.onkeydown = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); } };
  m.hidden = false;
}

// ---------- 儲存前檢查：章節結尾還有東西沒關掉 ----------
// 章節結束時如果背景、CG、插圖、立繪、音樂、循環音效還開著，會一直留到下一章（例如上一章的 CG 蓋住下一章的背景）。
// 按儲存時檢查一次，有的話跳出視窗提醒，可以一鍵在章節最後補上關閉指令
const NOEND_KEY = 'gal_editor_noend';
const noEndList = () => { try { return JSON.parse(localStorage.getItem(NOEND_KEY) || '[]'); } catch (e) { return []; } };
function endIssues() {
  const V = stateAt(lines.length), out = [];
  const spr = POS.filter(p => V.spr[p]).map(p => `${POS_NAME[p]}邊 ${(chars[V.spr[p].c] || {}).name || V.spr[p].c}／${V.spr[p].e}`);
  if (spr.length) out.push({ text: `立繪：${spr.join('、')}`, fix: '@hide all' });
  if (V.cg) out.push({ text: `CG：${V.cg}`, fix: '@cg off' });
  if (V.pic) out.push({ text: `直式插圖：${V.pic.name}`, fix: '@pic off' });
  if (V.bg) out.push({ text: `背景：${V.bg}`, fix: '@bg off' });
  if (V.bgm) out.push({ text: `背景音樂：${V.bgm}`, fix: '@bgm off 3' });
  if ((V.loops || []).length) out.push({ text: `循環音效：${V.loops.join('、')}`, fix: '@se off 3' });
  return out;
}
// 補上的指令放在章節最後；如果最後一行是 @chapter / @jump / @end 這類「離開」指令，就放在它前面（放在後面不會被執行）
function appendEndFixes(fixes) {
  let L = lines.length - 1;
  while (L >= 0 && (kinds[L] === 'blank' || kinds[L] === 'comment')) L--;
  const leaves = L >= 0 && kinds[L] === 'cmd' && ['chapter', 'jump', 'end'].includes(parseCmd(lines[L]).name);
  const block = ['', '# 章節結尾：關掉還在顯示、播放的東西（由編輯器的儲存提醒加入）', ...fixes];
  mutate(() => { const at = leaves ? L : lines.length; lines.splice(at, 0, ...block); sel = at + 1; });
}
function showEndWarning(issues) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = '⚠ 這一章結束時，還有東西沒關掉'; b.appendChild(h);
  const p = document.createElement('div'); p.className = 'ctx';
  p.textContent = '章節結束時下面這些還開著，會一直留到下一章，可能蓋住下一章的畫面或繼續播放（例如上一章的 CG 蓋住下一章的背景）。如果你是故意讓它延續到下一章，可以直接儲存。';
  b.appendChild(p);
  const ul = document.createElement('ul'); ul.style.margin = '6px 0 6px 18px';
  issues.forEach(i => { const li = document.createElement('li'); li.textContent = i.text + `　→ 建議加上 ${i.fix}`; ul.appendChild(li); });
  b.appendChild(ul);
  const cb = document.createElement('input'); cb.type = 'checkbox';
  const lb = document.createElement('label'); lb.className = 'fld'; lb.append(cb, document.createTextNode(' 這一章以後儲存時不再提醒'));
  b.appendChild(lb);
  const rememberIfChecked = () => { if (cb.checked) { const l = noEndList(); if (!l.includes(chapterId)) { l.push(chapterId); try { localStorage.setItem(NOEND_KEY, JSON.stringify(l)); } catch (e) {} } } };
  const btns = document.createElement('div'); btns.className = 'btns';
  const fix = document.createElement('button'); fix.textContent = '自動在章節最後加上關閉指令並儲存';
  const keep = document.createElement('button'); keep.textContent = '照樣儲存（我是故意的）';
  const no = document.createElement('button'); no.textContent = '取消，我自己處理';
  fix.onclick = () => { rememberIfChecked(); closeEditModal(); appendEndFixes(issues.map(i => i.fix)); save(true); };
  keep.onclick = () => { rememberIfChecked(); closeEditModal(); save(true); };
  no.onclick = () => closeEditModal();
  btns.append(fix, keep, no); b.appendChild(btns);
  m.onkeydown = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); } };
  m.hidden = false;
}
async function save(force) {
  if (!chapterId) return;
  const per = periodIssues();                                   // 句子中間的句號：一定要改完才能儲存（連「照樣儲存」也擋）
  if (per.length) { showPeriodWarning(per); return; }
  const skipRef = refSkipOnce; refSkipOnce = false;
  if (!skipRef && force !== true) {                              // 引用檢查：不認得的說話者、找不到的標籤 / 素材 / 立繪表情（可以選擇仍要儲存）
    const ri = refIssues();
    if (ri.length) { showRefWarning(ri); return; }
  }
  if (force !== true && !noEndList().includes(chapterId)) {      // 按鈕的 click 事件也會傳進來，所以要明確比對 true
    const issues = endIssues();
    if (issues.length) { showEndWarning(issues); return; }
  }
  try {
    const text = joinText();
    await api('/api/chapter/' + encodeURIComponent(chapterId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    savedText = text; updateDirty(); notifyWriter([chapterId]);
    status('已儲存 ' + new Date().toLocaleTimeString(), 'ok');
  } catch (e) { status('儲存失敗：' + e.message, 'err'); alert('儲存失敗：' + e.message); }
}

// ---------- 角色：改名 / 改 id / 刪除 ----------
async function afterCharChange(rewritten) {
  chars = await api('/chars.json'); assets = await api('/api/assets');
  if (rewritten) { const keep = sel; await openChapter(chapterId); sel = Math.min(keep, lines.length - 1); notifyWriter('all'); }
  reloadPreview(); renderAll();
}
// 章節檔被編輯器改過（儲存、全章取代、角色改 id）→ 通知寫作工具：那邊沒有未同步修改的草稿會自動換成最新內容
function notifyWriter(ids) {
  try { localStorage.setItem('chapter_saved', JSON.stringify({ chapters: ids, ts: Date.now() })); } catch (e) {}
}
function charRefText(r) {
  const n = r.say + r.cmd + r.byName;
  if (!n) return { text: '沒有任何章節用到這個角色。', warn: false, n };
  return { text: `共 ${n} 行用到它（${r.say} 行台詞、${r.cmd} 行 @show/@hide${r.byName ? `、${r.byName} 行用顯示名稱當說話者` : ''}）：${r.chapters.join('、')}`, warn: true, n };
}
async function showEditChar(key) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `改名／改 id：${chars[key].name}（${key}）`; b.appendChild(h);
  const idI = mkInput(key, 'id', '200px'), nmI = mkInput(chars[key].name, '顯示名稱', '200px'); nmI.maxLength = 12;
  b.append(field('角色 id（劇情裡「id：台詞」、@show 用的代號）', idI), field('顯示名稱（對話框上的名字，最多 12 字，不可含冒號）', nmI));
  const info = document.createElement('div'); info.className = 'cnt-line'; info.textContent = '檢查哪些章節用到這個角色…'; b.appendChild(info);
  const note = document.createElement('div'); note.className = 'muted';
  note.textContent = '改 id：所有章節裡的「舊id：台詞」「@show 舊id」「@hide 舊id」會一起改成新的（有變動的章節檔自動備份）。改顯示名稱：如果有台詞直接寫顯示名稱當說話者，也會一起改。';
  b.appendChild(note);
  let r = { say: 0, cmd: 0, byName: 0, chapters: [] };
  try { r = await api('/api/chars/refs?id=' + encodeURIComponent(key)); const t = charRefText(r); info.textContent = t.text; } catch (e) { info.textContent = '檢查失敗：' + e.message; }
  const msg = modalButtons(b, async () => {
    const newId = idI.value.trim(), name = nmI.value.trim();
    if (newId === key && name === chars[key].name) { closeEditModal(); return; }
    const n = r.say + r.cmd + r.byName;
    if (n && isDirty()) return '目前這一章還有沒存的修改，而改名會直接改章節檔。請先按「儲存」再來改。';
    try {
      const res = await api('/api/chars/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, newId, name }) });
      closeEditModal(); await afterCharChange(n > 0);
      status(`已更新角色：${name}（${newId}）` + (res.msg && res.msg !== '沒有變更' ? `；章節已同步：${res.msg}` : ''), 'ok');
    } catch (e) { msg.textContent = '失敗：' + e.message; }
  }, '儲存變更');
  modalKeys(m, () => {});
  m.hidden = false;
}
async function confirmDeleteChar(key) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `刪除角色：${chars[key].name}（${key}）`; b.appendChild(h);
  const info = document.createElement('div'); info.className = 'cnt-line'; info.textContent = '檢查哪些章節用到這個角色…'; b.appendChild(info);
  const names = Object.keys(chars[key].sprites || {});
  const note = document.createElement('div'); note.className = 'muted';
  note.textContent = `只會從 chars.json 拿掉這個角色（舊檔自動備份）。${names.length ? `它登記的 ${names.length} 張立繪圖檔不會被刪，會回到「尚未登記的立繪檔案」。` : ''}章節裡的引用不會自動改。`;
  b.appendChild(note);
  let r = null;
  try { r = await api('/api/chars/refs?id=' + encodeURIComponent(key)); const t = charRefText(r); info.textContent = t.warn ? `⚠ ${t.text}。刪掉後這些行的說話者會變成不認得的名字（遊戲會當旁白），@show 的立繪也顯示不出來。` : t.text; if (t.warn) info.style.color = '#ff9a9a'; }
  catch (e) { info.textContent = '檢查失敗：' + e.message; }
  const used = r && (r.say + r.cmd + r.byName) > 0;
  const msg = modalButtons(b, async () => {
    try {
      await api('/api/chars/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key }) });
      closeEditModal(); await afterCharChange(false); status(`已刪除角色：${key}`, 'ok');
    } catch (e) { msg.textContent = '刪除失敗：' + e.message; }
  }, used ? '仍要刪除' : '確定刪除');
  modalKeys(m, closeEditModal);
  m.hidden = false;
}

// ---------- 全章搜尋與取代 ----------
async function loadAllChapters() {
  const out = {};
  await Promise.all(cfg.chapters.map(async c => {
    if (c.id === chapterId) { out[c.id] = lines.slice(); return; }          // 目前這章用編輯器裡的（含還沒存的修改）
    try { const d = await api('/api/chapter/' + encodeURIComponent(c.id)); out[c.id] = d.text.replace(/\r\n/g, '\n').split('\n'); } catch (e) { out[c.id] = null; }
  }));
  return out;
}
// （匯出給 AI 審稿已搬到寫作工具）
const isTextLine = l => { const t = l.trim(); return !!t && !/^[@*#]/.test(t) && !/^-\s.*->/.test(t); };   // 取代只動台詞與旁白，不碰指令、標籤、選項、註解
async function gotoLine(id, i) {
  if (id !== chapterId) {
    if (isDirty() && !confirm('目前的修改還沒有儲存，確定要切換章節嗎？（未存的修改會消失）')) return;
    try { await openChapter(id); } catch (e) { status('載入失敗：' + e.message, 'err'); return; }
  }
  sel = Math.max(0, Math.min(i, lines.length - 1)); closeEditModal(); renderAll();
}
async function showGlobalSearch() {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = '全章搜尋與取代'; b.appendChild(h);
  const q = mkInput('', '要找的文字，例如角色名、一句台詞、@bg 檔名', '260px');
  const only = document.createElement('input'); only.type = 'checkbox';
  const r1 = document.createElement('div'); r1.className = 'form-row'; r1.append(q, (() => { const l = document.createElement('label'); l.append(only, document.createTextNode(' 只找台詞與旁白（不含指令）')); return l; })());
  const rp = mkInput('', '取代成（可留空 = 刪掉）', '260px');
  const rb = document.createElement('button'); rb.textContent = '全部取代';
  const r2 = document.createElement('div'); r2.className = 'form-row'; r2.append(rp, rb);
  const note = document.createElement('div'); note.className = 'muted';
  note.textContent = '取代只會動台詞與旁白；指令、標籤、選項、註解都不會被取代。目前這一章的取代可用 Ctrl+Z 復原（要再按儲存）；其他章節會直接寫入檔案（舊檔自動備份）。點結果的一行可以跳過去。';
  const info = document.createElement('div'); info.className = 'cnt-line'; info.textContent = '讀取全部章節中…';
  const res = document.createElement('div'); res.style.cssText = 'max-height:42vh;overflow:auto;margin:6px 0';
  const close = document.createElement('div'); close.className = 'btns';
  const cb = document.createElement('button'); cb.textContent = '關閉'; cb.onclick = closeEditModal; close.appendChild(cb);
  b.append(r1, r2, note, info, res, close);
  m.onkeydown = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); } };
  m.hidden = false; q.focus();
  let data = await loadAllChapters();
  const matches = () => {
    const key = q.value, out = [];
    if (!key) return out;
    cfg.chapters.forEach(c => (data[c.id] || []).forEach((l, i) => { if (l.includes(key) && (!only.checked || isTextLine(l))) out.push({ id: c.id, i, l }); }));
    return out;
  };
  const draw = () => {
    res.textContent = '';
    const ms = matches(), key = q.value;
    if (!key) { info.textContent = `已讀取 ${cfg.chapters.length} 章。輸入要找的文字。`; return; }
    const rc = cfg.chapters.reduce((n, c) => n + (data[c.id] || []).filter(l => isTextLine(l) && l.includes(key)).length, 0);
    info.textContent = `找到 ${ms.length} 行（${new Set(ms.map(x => x.id)).size} 章）；其中台詞與旁白 ${rc} 行可以取代`;
    rb.disabled = !rc;
    let last = '';
    ms.slice(0, 400).forEach(x => {
      if (x.id !== last) { last = x.id; const t = document.createElement('div'); t.className = 'group-title'; const ch = cfg.chapters.find(c => c.id === x.id); t.textContent = `${x.id}　${ch ? ch.title : ''}`; res.appendChild(t); }
      const row = document.createElement('div'); row.className = 'row';
      const nm = document.createElement('span'); nm.className = 'nm';
      nm.append(document.createTextNode(`第 ${x.i + 1} 行：`));
      x.l.split(key).forEach((part, pi) => { if (pi) { const mk = document.createElement('mark'); mk.textContent = key; nm.appendChild(mk); } nm.appendChild(document.createTextNode(part)); });
      const go = document.createElement('button'); go.textContent = '跳到這一行'; go.onclick = () => gotoLine(x.id, x.i);
      row.append(nm, go); res.appendChild(row);
    });
    if (ms.length > 400) { const more = document.createElement('div'); more.className = 'muted'; more.textContent = `還有 ${ms.length - 400} 行沒列出，請把搜尋字再寫長一點。`; res.appendChild(more); }
  };
  q.oninput = draw; only.onchange = draw;
  rb.onclick = async () => {
    const key = q.value, to = rp.value;
    if (!key || key === to || !textGuard()) return;
    const per = cfg.chapters.map(c => ({ id: c.id, n: (data[c.id] || []).filter(l => isTextLine(l) && l.includes(key)).length })).filter(x => x.n);
    const total = per.reduce((n, x) => n + x.n, 0);
    if (!total) return;
    const others = per.filter(x => x.id !== chapterId);
    if (!confirm(`把「${key}」換成「${to}」？\n\n${per.map(x => `${x.id}：${x.n} 行`).join('\n')}\n\n` + (others.length ? `其中 ${others.map(x => x.id).join('、')} 會直接寫入檔案（舊檔自動備份）。\n` : '') + (per.some(x => x.id === chapterId) ? '目前這一章的取代可以 Ctrl+Z 復原，之後再按儲存。' : ''))) return;
    info.textContent = '取代中…';
    try {
      for (const x of per) {
        const nl = data[x.id].map(l => isTextLine(l) ? l.split(key).join(to) : l);
        if (x.id === chapterId) mutate(() => { lines = nl; sel = Math.min(sel, lines.length - 1); });
        else await api('/api/chapter/' + encodeURIComponent(x.id), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: nl.join('\n') }) });
        data[x.id] = nl;
      }
      if (others.length) notifyWriter(others.map(x => x.id));
      status(`已取代 ${total} 行（${per.map(x => x.id).join('、')}）` + (per.some(x => x.id === chapterId) ? '；目前這章記得按儲存' : ''), 'ok');
    } catch (e) { alert('取代到一半失敗：' + e.message + '\n已經寫入的章節不會自動還原，舊檔在 tools/editor_backups/。'); }
    draw();
  };
  draw();
}

// ---------- 章節：新增 / 管理 ----------
function fillChapterSelect() {
  const s = $('#chapter'); s.textContent = '';
  cfg.chapters.forEach(c => { const o = document.createElement('option'); o.value = c.id; o.textContent = `${c.id}　${c.title}`; s.appendChild(o); });
  if (chapterId) s.value = chapterId;
}
async function newChapter() {
  if (isDirty() && !confirm('目前的修改還沒有儲存，確定要離開這個章節去新增嗎？（未存的修改會消失）')) return;
  const used = new Set(cfg.chapters.map(c => c.id));
  let n = cfg.chapters.length; while (used.has('ch' + n)) n++;
  const id = prompt('新章節的 id（英文字母開頭，可含數字、底線、連字號，例如 ch3）：', 'ch' + n);
  if (!id) return;
  const title = prompt('新章節的標題：', '第 ' + n + ' 章');
  if (!title) return;
  try {
    await api('/api/chapter/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id.trim(), title }) });
    cfg = await api('/chapters/index.json');
    await openChapter(id.trim());
    fillChapterSelect();
    status(`已建立章節 ${id.trim()}`, 'ok');
  } catch (e) { status('新增章節失敗：' + e.message, 'err'); alert('新增章節失敗：' + e.message); }
}
function openChapterManager() {
  const list = cfg.chapters.map(c => ({ id: c.id, title: c.title }));
  const box = $('#ch-list');
  const draw = () => {
    box.textContent = '';
    list.forEach((c, i) => {
      const r = document.createElement('div'); r.className = 'row';
      const id = document.createElement('span'); id.className = 'id'; id.textContent = c.id;
      const inp = document.createElement('input'); inp.value = c.title; inp.oninput = () => { c.title = inp.value; };
      const up = document.createElement('button'); up.textContent = '↑'; up.disabled = i === 0; up.onclick = () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; draw(); };
      const dn = document.createElement('button'); dn.textContent = '↓'; dn.disabled = i === list.length - 1; dn.onclick = () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; draw(); };
      r.append(id, inp, up, dn); box.appendChild(r);
    });
  };
  draw();
  $('#ch-save').onclick = async () => {
    try {
      await api('/api/chapters/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chapters: list }) });
      cfg = await api('/chapters/index.json'); fillChapterSelect();
      $('#modal').hidden = true; status('章節順序與標題已儲存', 'ok');
    } catch (e) { alert('儲存失敗：' + e.message); }
  };
  $('#ch-cancel').onclick = () => { $('#modal').hidden = true; };
  $('#modal').hidden = false;
}

// ---------- 左邊劇情清單的右鍵選單：編輯、新增、刪除、匯入原稿、流程指令 ----------
const ctxMenu = document.createElement('div'); ctxMenu.id = 'ctx-menu'; ctxMenu.hidden = true; document.body.appendChild(ctxMenu);
const closeCtx = () => { ctxMenu.hidden = true; };
function showCtx(x, y) {
  const canEdit = lines.length && kinds[sel] && kinds[sel] !== 'blank';
  const items = [
    ['編輯（Enter / F2）', () => startEdit(sel), !canEdit || (textLocked && isTextKind(kinds[sel]))], ['＋台詞', addSay, textLocked], ['刪除', deleteSelected, !lines.length || (textLocked && isTextKind(kinds[sel]))], ['匯入原稿…', showImportNovel, textLocked], null,
    ['標籤與流程　▸', null, false, [...$('#add-cmd').options].filter(o => o.value).map(o => [o.textContent, () => addFlow(o.value)])],   // 子選單：游標停在上面一下子才展開（點一下也會立刻展開）
  ];
  ctxMenu.textContent = '';
  items.forEach(it => {
    if (!it) { ctxMenu.appendChild(Object.assign(document.createElement('div'), { className: 'sep' })); return; }
    const b = document.createElement('button'); b.textContent = it[0]; b.disabled = !!it[2];
    if (it[3]) {
      const sub = document.createElement('div'); sub.className = 'ctx-sub'; sub.hidden = true;
      it[3].forEach(s2 => { const sb = document.createElement('button'); sb.textContent = s2[0]; sb.onclick = () => { closeCtx(); s2[1](); }; sub.appendChild(sb); });
      const wrap = document.createElement('div'); wrap.className = 'ctx-has-sub'; wrap.append(b, sub);
      let t = 0;
      const open = () => {
        sub.hidden = false; sub.style.left = '100%'; sub.style.right = 'auto';
        const r = sub.getBoundingClientRect();
        if (r.right > innerWidth - 4) { sub.style.left = 'auto'; sub.style.right = '100%'; }
        if (r.bottom > innerHeight - 4) sub.style.top = Math.max(-r.top + 4, innerHeight - 4 - r.bottom) + 'px';
      };
      wrap.onmouseenter = () => { clearTimeout(t); t = setTimeout(open, 450); };
      wrap.onmouseleave = () => { clearTimeout(t); sub.hidden = true; };
      b.onclick = () => { clearTimeout(t); open(); };
      ctxMenu.appendChild(wrap);
      return;
    }
    b.onclick = () => { closeCtx(); it[1](); };
    ctxMenu.appendChild(b);
  });
  ctxMenu.hidden = false;
  ctxMenu.style.left = Math.max(4, Math.min(x, innerWidth - ctxMenu.offsetWidth - 4)) + 'px';
  ctxMenu.style.top = Math.max(4, Math.min(y, innerHeight - ctxMenu.offsetHeight - 4)) + 'px';
}
$('#lines').addEventListener('contextmenu', e => {
  e.preventDefault();
  if (editIdx != null) return;
  const row = e.target.closest('.ln');
  if (row && Number(row.dataset.i) !== sel) { sel = Number(row.dataset.i); renderAll(); }
  showCtx(e.clientX, e.clientY);
});
document.addEventListener('pointerdown', e => { if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeCtx(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !ctxMenu.hidden) { closeCtx(); e.stopPropagation(); } }, true);
addEventListener('blur', closeCtx); $('#lines').addEventListener('scroll', closeCtx);

// ---------- 事件 ----------
$('#btn-edit').onclick = () => startEdit(sel);
$('#btn-import').onclick = showImportNovel;
$('#sort-sel').value = assetSort;
$('#sort-sel').onchange = e => { assetSort = e.target.value; try { localStorage.setItem('assetSort', assetSort); } catch (x) {} renderAssets(); };
$('#add-cmd').onchange = e => { const v = e.target.value; e.target.value = ''; if (v) addFlow(v); };
$('#btn-add').onclick = addSay;
$('#btn-del').onclick = deleteSelected;
$('#btn-newch').onclick = newChapter;
$('#btn-chs').onclick = openChapterManager;
$('#btn-lock').onclick = () => { textLocked = !textLocked; try { localStorage.setItem('textLocked', textLocked ? '1' : '0'); } catch (e) {} applyLock(); status(textLocked ? '文字已鎖定' : '文字已解鎖，可以直接改台詞', 'ok'); };
applyLock();
$('#btn-save').onclick = save;
$('#btn-undo').onclick = undo;

// ---------- 與寫作工具連動（同一個網址 127.0.0.1:8010，所以共用瀏覽器的 localStorage）----------
// 送出：把目前這一章寫成寫作工具的草稿（草稿名 = 章節 id），並記下「這份草稿對應哪一章」
// 取回：寫作工具按「送回場景編輯器」會放到 writer_outbox，這裡套用（可復原，不會自動存檔）
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
function sendToWriter() {
  if (!chapterId) return;
  const docs = lsGet('writer_docs', {}) || {};
  const text = joinText();
  if (chapterId in docs && docs[chapterId] !== text && !confirm(`寫作工具裡已經有一份「${chapterId}」草稿，而且內容不一樣。\n要用目前編輯器的內容覆蓋它嗎？（寫作工具那邊還沒送回來的修改會消失）`)) return;
  docs[chapterId] = text;
  const meta = lsGet('writer_meta', {}) || {};
  meta[chapterId] = { chapter: chapterId, ts: Date.now(), base: text };
  if (!lsSet('writer_docs', docs) || !lsSet('writer_meta', meta) || !lsSet('writer_cur', chapterId)) { status('送出失敗：瀏覽器不讓寫入儲存空間', 'err'); return; }
  window.open('/tools/writer/writer.html', 'galwriter');
  status(`已開啟寫作工具（草稿「${chapterId}」）。在那邊改完按 Ctrl+S 就會直接同步回來`, 'ok');
}
function fromWriter() {
  const o = lsGet('writer_outbox', null);
  if (!o || typeof o.text !== 'string') { status('寫作工具還沒有送回任何東西（請在寫作工具按「送回場景編輯器」）', 'err'); return; }
  if (o.chapter !== chapterId) { status(`寫作工具送回的是「${o.chapter}」，請先把上面的章節切到它`, 'err'); return; }
  const text = o.text.replace(/\r\n/g, '\n');
  const nl = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  if (nl.join('\n') === lines.join('\n')) { status('寫作工具送回的內容和目前編輯器一樣，沒有需要套用的', 'ok'); try { localStorage.removeItem('writer_outbox'); } catch (e) {} return; }
  // 第二道保險：寫作工具只能改文字。@指令、*標籤、選項的 -> 目標必須和目前編輯器完全一樣，否則拒絕套用
  const lockKey = l => /^@/.test(l) ? 'c:' + l : /^\*[^\s*]/.test(l) ? 'l:' + l : /^-\s.*->/.test(l) ? 'o:' + ((l.match(/->\s*(\S+)\s*$/) || [])[1] || '') : null;
  const lk = a => a.map(lockKey).filter(x => x !== null);
  const a1 = lk(lines), a2 = lk(nl);
  if (a1.length !== a2.length || a1.some((v, i) => v !== a2[i])) {
    status('拒絕套用：送回的內容裡，程式部分（@指令、*標籤、選項目標）和編輯器目前的不一樣。若你送出後在編輯器改過指令，請重新「送到寫作工具」', 'err'); return;
  }
  const unk = {};
  nl.forEach((l, i) => {
    const m = !/^[@*#]/.test(l) && !/^-\s.*->/.test(l) && l.match(/^([^：:\s]{1,12}|[A-Za-z]\w{12,29})[：:]/);
    if (m && !Object.keys(chars).some(k => k === m[1] || chars[k].name === m[1]) && m[1] !== '__n') (unk[m[1]] = unk[m[1]] || []).push(i + 1);
  });
  const unkNames = Object.keys(unk);
  if (unkNames.length && !confirm('這些名字不在角色名單裡（遊戲會把整行當旁白，不會顯示角色名）：\n' + unkNames.map(n => `・「${n}」：第 ${unk[n].slice(0, 6).join('、')} 行`).join('\n') + '\n\n請確認有沒有打錯。仍要套用嗎？')) return;
  showDiffModal({
    title: `套用寫作工具送回的「${chapterId}」？`, a: lines, b: nl, okText: '套用',
    note: '下面是這次會改變的地方（紅 = 現在編輯器裡的、綠 = 寫作工具送回的）。套用後可以用 Ctrl+Z 復原，還要按「儲存」才會寫進檔案。',
    onOk: () => {
      mutate(() => { lines = nl; sel = Math.min(sel, lines.length - 1); });
      try { localStorage.removeItem('writer_outbox'); } catch (e) {}
      status('已套用寫作工具的內容，檢查沒問題就按「儲存」（Ctrl+Z 可復原）', 'ok');
    }
  });
}

// ---------- 行差異（LCS）與差異視窗 ----------
function diffLines(a, b) {
  let st = 0; while (st < a.length && st < b.length && a[st] === b[st]) st++;
  let ea = a.length, eb = b.length; while (ea > st && eb > st && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(st, ea), B = b.slice(st, eb), n = A.length, m = B.length, ops = [];
  for (let i = 0; i < st; i++) ops.push({ t: '=', l: a[i], a: i, b: i });
  if (n * m > 4e6) { A.forEach((l, i) => ops.push({ t: '-', l, a: st + i })); B.forEach((l, j) => ops.push({ t: '+', l, b: st + j })); }
  else {
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { ops.push({ t: '=', l: A[i], a: st + i, b: st + j }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', l: A[i], a: st + i }); i++; }
      else { ops.push({ t: '+', l: B[j], b: st + j }); j++; }
    }
    while (i < n) { ops.push({ t: '-', l: A[i], a: st + i }); i++; }
    while (j < m) { ops.push({ t: '+', l: B[j], b: st + j }); j++; }
  }
  for (let k = ea; k < a.length; k++) ops.push({ t: '=', l: a[k], a: k, b: eb + (k - ea) });
  return ops;
}
function renderDiff(box, a, b) {
  const ops = diffLines(a, b), add = ops.filter(o => o.t === '+').length, del = ops.filter(o => o.t === '-').length;
  const sum = document.createElement('div'); sum.className = 'cnt-line';
  sum.textContent = add || del ? `新增 ${add} 行、刪除 ${del} 行（一行被改動 = 刪 1 行加 1 行）` : '沒有任何差異';
  box.appendChild(sum);
  const list = document.createElement('div'); list.className = 'diff-box';
  const near = new Array(ops.length).fill(false);
  ops.forEach((o, i) => { if (o.t !== '=') for (let k = Math.max(0, i - 1); k <= Math.min(ops.length - 1, i + 1); k++) near[k] = true; });
  let gap = false;
  ops.forEach((o, i) => {
    if (!near[i]) { gap = true; return; }
    if (gap) { const g = document.createElement('div'); g.className = 'dl gap'; g.textContent = '⋯'; list.appendChild(g); gap = false; }
    const d = document.createElement('div'); d.className = 'dl ' + (o.t === '+' ? 'add' : o.t === '-' ? 'del' : 'eq');
    const no = document.createElement('span'); no.className = 'no'; no.textContent = (o.t === '+' ? o.b : o.a) + 1;
    const tx = document.createElement('span'); tx.className = 'tx'; tx.textContent = (o.t === '+' ? '＋ ' : o.t === '-' ? '－ ' : '　 ') + (o.l === '' ? '（空行）' : o.l);
    d.append(no, tx); list.appendChild(d);
  });
  if (gap) { const g = document.createElement('div'); g.className = 'dl gap'; g.textContent = '⋯'; list.appendChild(g); }
  box.appendChild(list);
  return add + del;
}
function showDiffModal({ title, a, b, okText, onOk, note }) {
  const { m, b: box } = modalBox();
  const h = document.createElement('h3'); h.textContent = title; box.appendChild(h);
  if (note) { const p = document.createElement('div'); p.className = 'ctx'; p.textContent = note; box.appendChild(p); }
  renderDiff(box, a, b);
  modalButtons(box, () => { closeEditModal(); onOk(); }, okText || '確定');
  modalKeys(m, () => { closeEditModal(); onOk(); });
  m.hidden = false;
}

// ---------- 儲存前檢查：引用是否存在 ----------
// 不認得的說話者、找不到的標籤 / 章節 / 素材檔 / 立繪表情。這些不會擋住儲存（可以選「仍要儲存」或「以後這章不再提醒這幾項」）
const NOREF_KEY = 'gal_editor_noref';
const noRefSet = () => { try { return new Set(JSON.parse(localStorage.getItem(NOREF_KEY) || '[]')); } catch (e) { return new Set(); } };
let refSkipOnce = false;
function refIssues() {
  const map = new Map(), labels = labelMap(), chIds = new Set(cfg.chapters.map(c => c.id));
  const add = (key, text, i) => { if (noRefSet().has(chapterId + '|' + key)) return; if (!map.has(key)) map.set(key, { key, text, lines: [] }); map.get(key).lines.push(i); };
  const hasAsset = (dir, name) => (assets[dir] || []).some(a => a.name === name);
  const known = id => Object.keys(chars).some(k => k === id || chars[k].name === id);
  const chkTarget = (tg, i) => {
    if (!tg) return;
    if (tg.includes('/')) { const [c] = tg.split('/'); if (!chIds.has(c)) add(`chap|${c}`, `跳轉到不存在的章節「${c}」`, i); }
    else if (!(tg in labels)) add(`lab|${tg}`, `找不到標籤「${tg}」`, i);
  };
  lines.forEach((l, i) => {
    const k = kinds[i], t = l.trim();
    if (k === 'say') {
      const m = t.match(/^([^：:\s「」@*#]{1,12}|[A-Za-z]\w{12,29})[：:]/);
      if (m && m[1] !== '__n' && !known(m[1])) add(`spk|${m[1]}`, `說話者「${m[1]}」不在角色名單裡（遊戲會把整行當旁白，不會顯示角色名）`, i);
    } else if (k === 'opt') chkTarget(targetOf(i), i);
    else if (k === 'cmd') {
      const c = parseCmd(l), a = c.args;
      if (['bg', 'cg', 'bgm', 'se', 'voice', 'pic'].includes(c.name) && a[0] && a[0] !== 'off') {
        const dir = c.name === 'pic' ? 'cg' : c.name;
        if (!hasAsset(dir, a[0])) add(`as|${dir}|${a[0]}`, `@${c.name} 用到的檔案不存在：assets/${dir}/${a[0]}`, i);
      } else if (c.name === 'show' && a[0]) {
        if (!chars[a[0]]) add(`char|${a[0]}`, `@show 用到不存在的角色「${a[0]}」`, i);
        else if (a[1] && !(chars[a[0]].sprites || {})[a[1]]) add(`spr|${a[0]}|${a[1]}`, `「${chars[a[0]].name}」沒有登記「${a[1]}」這個表情的立繪`, i);
      } else if (c.name === 'jump') chkTarget(a[0], i);
      else if (c.name === 'if') chkTarget((parseIf(l) || {}).target, i);
      else if (c.name === 'chapter' && a[0] && !chIds.has(a[0])) add(`chap|${a[0]}`, `@chapter 換到不存在的章節「${a[0]}」`, i);
    }
  });
  return [...map.values()];
}
function showRefWarning(issues) {
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = `⚠ 有 ${issues.length} 項引用找不到對象`; b.appendChild(h);
  const p = document.createElement('div'); p.className = 'ctx';
  p.textContent = '這些不會擋住儲存，但遊戲跑到那裡可能會出錯或顯示不出來。如果是故意的（例如素材還沒放進來），可以「仍要儲存」，或選「略過這幾項」以後這一章不再提醒。';
  b.appendChild(p);
  const box = document.createElement('div'); box.style.cssText = 'max-height:46vh;overflow:auto;margin:8px 0';
  issues.forEach(it => {
    const row = document.createElement('div'); row.className = 'row';
    const nm = document.createElement('span'); nm.className = 'nm';
    nm.textContent = `${it.text}　（第 ${it.lines.slice(0, 6).map(x => x + 1).join('、')} 行${it.lines.length > 6 ? '…' : ''}）`;
    const go = document.createElement('button'); go.textContent = '跳到這一行';
    go.onclick = () => { closeEditModal(); sel = it.lines[0]; renderAll(); };
    row.append(nm, go); box.appendChild(row);
  });
  b.appendChild(box);
  const btns = document.createElement('div'); btns.className = 'btns';
  const keep = document.createElement('button'); keep.textContent = '仍要儲存';
  const mute = document.createElement('button'); mute.textContent = '略過這幾項，以後這章不再提醒';
  const no = document.createElement('button'); no.textContent = '取消，我去處理';
  keep.onclick = () => { closeEditModal(); refSkipOnce = true; save(); };
  mute.onclick = () => {
    const set = noRefSet(); issues.forEach(it => set.add(chapterId + '|' + it.key));
    try { localStorage.setItem(NOREF_KEY, JSON.stringify([...set])); } catch (e) {}
    closeEditModal(); refSkipOnce = true; save();
  };
  no.onclick = () => closeEditModal();
  btns.append(keep, mute, no); b.appendChild(btns);
  m.onkeydown = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeEditModal(); } };
  m.hidden = false;
}
// 開啟寫作工具：開之前先確認這章有沒有存檔（沒存的話問要不要先存）
async function ensureSavedBeforeWriter() {
  if (!isDirty()) return true;
  if (!confirm('這一章還有沒存的修改。\n要先儲存再開啟寫作工具嗎？\n\n確定 = 先儲存再開啟\n取消 = 先不開啟')) return false;
  await save();
  if (isDirty()) { status('這一章還沒有儲存成功，所以沒有開啟寫作工具', 'err'); return false; }
  return true;
}
// 把所有章節一次搬到寫作工具（每章一份草稿，草稿名 = 章節 id，之後在寫作工具按 Ctrl+S 逐章同步回檔案）
async function sendAllToWriter() {
  if (!cfg || !cfg.chapters.length) return;
  if (!(await ensureSavedBeforeWriter())) return;
  const norm = s => String(s).replace(/\r\n/g, '\n').replace(/\n+$/, '');
  let all;
  try { all = await Promise.all(cfg.chapters.map(async c => [c.id, (await api('/api/chapter/' + encodeURIComponent(c.id))).text.replace(/\r\n/g, '\n')])); }
  catch (e) { status('讀取章節失敗：' + e.message, 'err'); return; }
  const docs = lsGet('writer_docs', {}) || {}, meta = lsGet('writer_meta', {}) || {};
  const diff = all.filter(([id, t]) => id in docs && norm(docs[id]) !== norm(t)).map(([id]) => id);
  const skip = new Set();
  if (diff.length && !confirm(`寫作工具裡這些草稿的內容和章節檔不一樣（可能有你在那邊還沒同步的修改）：\n${diff.map(i => '・' + i).join('\n')}\n\n確定 = 用章節檔的內容覆蓋它們\n取消 = 這幾份保留不動，只送其他章節`)) diff.forEach(i => skip.add(i));
  let n = 0;
  all.forEach(([id, t]) => { if (skip.has(id)) return; docs[id] = t; meta[id] = { chapter: id, ts: Date.now(), base: t }; n++; });
  const cur = chapterId && chapterId in docs ? chapterId : all[0][0];
  if (!lsSet('writer_docs', docs) || !lsSet('writer_meta', meta) || !lsSet('writer_cur', cur)) { status('送出失敗：瀏覽器不讓寫入儲存空間', 'err'); return; }
  window.open('/tools/writer/writer.html', 'galwriter');
  status(`已把 ${n} 個章節放進寫作工具${skip.size ? `（保留了 ${skip.size} 份原本的草稿）` : ''}。在那邊改完按 Ctrl+S 會逐章同步回來`, 'ok');
}
$('#btn-allwriter').onclick = sendAllToWriter;
$('#btn-gsearch').onclick = showGlobalSearch;
$('#btn-fromwriter').onclick = fromWriter;
addEventListener('storage', e => {
  if (e.key === 'chapter_synced' && e.newValue) {            // 寫作工具按 Ctrl+S 已直接把章節存進檔案
    try {
      const o = JSON.parse(e.newValue);
      if (o.chapter === chapterId) {
        if (!isDirty()) openChapter(chapterId, true).then(() => status(`寫作工具剛把「${o.chapter}」存進檔案，已自動重新載入`, 'ok')).catch(err => status('重新載入失敗：' + err.message, 'err'));
        else status(`⚠ 寫作工具剛把「${o.chapter}」存進檔案，但這裡有還沒存的修改；現在按儲存會蓋掉寫作工具的內容，請先處理`, 'err');
      } else status(`寫作工具剛同步了「${o.chapter}」`, 'ok');
    } catch (x) {}
    return;
  }
  if (e.key !== 'writer_outbox' || !e.newValue) return;
  try { const o = JSON.parse(e.newValue); status(`寫作工具送回了「${o.chapter}」。現在改在寫作工具按 Ctrl+S 就會直接同步，不需要再取回`, 'ok'); } catch (x) {}
});
$('#chapter').onchange = async e => {
  if (isDirty() && !confirm('目前的修改還沒有儲存，確定要切換章節嗎？（未存的修改會消失）')) { e.target.value = chapterId; return; }
  try { await openChapter(e.target.value); } catch (err) { status('載入失敗：' + err.message, 'err'); }
};
document.querySelectorAll('input[name=pos]').forEach(r => r.onchange = renderAssets);
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); showGlobalSearch(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  if (['SELECT', 'INPUT', 'TEXTAREA'].includes((e.target || {}).tagName)) return;
  if ((e.key === 'Enter' && e.target.tagName !== 'BUTTON') || e.key === 'F2') { e.preventDefault(); startEdit(sel); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    let i = sel + d;
    while (i >= 0 && i < lines.length && kinds[i] === 'blank') i += d;
    if (i >= 0 && i < lines.length) { sel = i; renderAll(); }
  }
});
// ---------- 整行複製 / 貼上（Ctrl+C、Ctrl+V）----------
// 用瀏覽器的 copy / paste 事件，內容走系統剪貼簿，所以能跨章節貼上；在輸入框裡、有反白文字或開著視窗時維持瀏覽器原本的行為
const lineKeysBlocked = e => ['SELECT', 'INPUT', 'TEXTAREA'].includes((e.target || {}).tagName) || e.target.isContentEditable || editIdx != null ||
  ['#modal', '#edit-modal', '#play-modal', '#outline-modal'].some(q => !$(q).hidden);
addEventListener('copy', e => {
  if (lineKeysBlocked(e) || !lines.length || String(getSelection())) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', lines[sel]);
  status(`已複製第 ${sel + 1} 行`, 'ok');
});
addEventListener('paste', e => {
  if (lineKeysBlocked(e) || !chapterId) return;
  const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!text.trim()) return;
  e.preventDefault();
  const add = text.split('\n');
  // 文字鎖定時只能貼指令行；含台詞或旁白就擋下（以 # 開頭的是註解，也算文字）
  if (add.some(l => l.trim() && !/^[@*-]/.test(l.trim())) && !textGuard('say')) return;
  const at = lines.length ? sel + 1 : 0;
  mutate(() => { lines.splice(at, 0, ...add); sel = at + add.length - 1; });
  status(`已貼到第 ${at + 1} 行`, 'ok');
});
addEventListener('beforeunload', e => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });

(async function init() {
  try {
    cfg = await api('/chapters/index.json');
    chars = await api('/chars.json');
    assets = await api('/api/assets');
  } catch (e) { status('初始化失敗：' + e.message + '（請用「啟動編輯器.bat」開啟）', 'err'); return; }
  fillChapterSelect();
  $('#pv').src = '/index.html?editor=1';
  renderTabs();
  const lp = lastPos(), first = lp && cfg.chapters.some(c => c.id === lp.id) ? lp.id : cfg.chapters[0].id;
  try { await openChapter(first, true); } catch (e) { status('載入失敗：' + e.message, 'err'); }
  fitPreview();
})();
})();
