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
const FILE_OPT = { bg: /^(fade|cut|black)$/, cg: /^$/, pic: /^(left|center|right|above)$/, bgm: /^\d+(\.\d+)?$/, se: /^(loop|\d+(\.\d+)?)$/, voice: /^$/ };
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
  const d = line.trim().match(/^([^：:]{1,12})[：:]\s*(.*)$/);
  if (d) {
    const key = Object.keys(chars).find(k => k === d[1] || chars[k].name === d[1]);
    if (key) return { who: key, text: d[2] };
  }
  return { who: null, text: line.trim() };
}
const blankV = () => ({ bg: null, cg: null, pic: null, bgm: null, loops: [], spr: { left: null, center: null, right: null } });
function applyCmd(V, c) {
  const a = c.args;
  switch (c.name) {
    case 'bg': V.bg = !a[0] || a[0] === 'off' ? null : a[0]; break;
    case 'cg': V.cg = !a[0] || a[0] === 'off' ? null : a[0]; break;
    case 'pic': V.pic = !a[0] || a[0] === 'off' ? null : { name: a[0], pos: a[1] && a[1] !== 'above' ? a[1] : 'center', above: a.includes('above') }; break;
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

let bgMode = '';     // 背景轉場：'' = 淡入淡出（預設）、'cut' = 直接切換、'black' = 變黑再亮
const setBg = n => apply(`@bg ${n}${bgMode ? ' ' + bgMode : ''}`, c => c.name === 'bg');
const setCg = n => apply(`@cg ${n}`, c => c.name === 'cg');
const setPic = (n, pos) => apply(`@pic ${n}${pos && pos !== 'center' ? ' ' + pos : ''}`, c => c.name === 'pic');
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

function renderAll() {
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
function addLabel() {
  const name = (prompt('新標籤的名稱（不能含空白或 * @ # < > / \\）：') || '').trim();
  if (!name) return;
  if (!LABEL_OK.test(name)) { alert('標籤名稱不能含空白或 * @ # < > / \\ 等符號'); return; }
  if (name in labelMap()) { alert('已經有這個標籤了'); return; }
  mutate(() => { const at = flowInsertPos(); lines.splice(at, 0, '', `*${name}`); sel = at + 1; });
}
function renameLabel(i) {
  const old = labelName(lines[i]);
  const nn = (prompt(`把標籤「${old}」改名為（所有跳轉到它的地方會一起更新）：`, old) || '').trim();
  if (!nn || nn === old) return;
  if (!LABEL_OK.test(nn)) { alert('標籤名稱不能含空白或 * @ # < > / \\ 等符號'); return; }
  if (nn in labelMap()) { alert('已經有這個標籤了'); return; }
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
  status(`標籤已改名，同步更新 ${n} 處跳轉`, 'ok');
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
const NOVEL_QUOTES = { '「」': ['「', '」'], '（）': ['（', '）'], '()': ['(', ')'], none: null };
function showImportNovel() {
  if (editIdx != null) return;
  const { m, b } = modalBox();
  const h = document.createElement('h3'); h.textContent = '匯入原稿（把小說文字轉成劇情）'; b.appendChild(h);
  const hint = document.createElement('div'); hint.className = 'ctx';
  hint.textContent = '把小說段落整段貼進來。「說話者單獨一行、空一行、下一行是台詞」和「名稱：台詞」兩種格式會自動辨認成對白，其他都當旁白；每行會依句子自動拆短。下面可以確認誰是說話者、對應哪個角色，並預覽結果。';
  b.appendChild(hint);
  const src = document.createElement('textarea'); src.rows = 9; src.placeholder = '在這裡貼上小說原稿…'; src.spellcheck = false; b.appendChild(src);

  const mapBox = document.createElement('div'); mapBox.className = 'map-box'; b.appendChild(mapBox);
  const opt = document.createElement('div'); opt.className = 'form-row'; b.appendChild(opt);
  const max = document.createElement('input'); max.type = 'number'; max.min = 20; max.max = 80; max.value = 50; max.style.width = '56px';
  const q = mkSelect([['「」', '「…」'], ['（）', '（…）'], ['()', '(…)'], ['none', '不加外框']], '「」');
  const where = mkSelect([['after', '選取那一行的後面'], ['end', '整章的最後面']], 'after');
  opt.append(field('每行最多', max), field('台詞外框', q), field('插入位置', where));
  const info = document.createElement('div'); info.className = 'cnt-line'; b.appendChild(info);
  const prev = document.createElement('textarea'); prev.rows = 9; prev.className = 'prevta'; prev.spellcheck = false; prev.placeholder = '轉換結果預覽（可以直接修改；改了上面的選項會重新產生）'; b.appendChild(prev);

  const state = {};                                                   // 名稱 → { on, id, newId }
  let raw = [], cand = {};
  const knownId = name => Object.keys(chars).find(k => chars[k].name === name || k === name) || '';
  const spkMap = () => {
    const s = {};
    Object.keys(cand).forEach(n => { const st = state[n]; if (st && st.on) s[n] = st.id === '__new__' ? (st.newId || '') : st.id; });
    return s;
  };
  const options = () => ({ max: Math.max(20, Math.min(80, Number(max.value) || 50)), q: NOVEL_QUOTES[q.value] });
  const refreshPreview = () => {
    const out = convertNovel(raw, spkMap(), options());
    prev.value = out.join('\n');
    info.textContent = raw.some(Boolean) ? `轉成 ${out.filter(l => l && !l.startsWith('#')).length} 行台詞／旁白（含空行與備註共 ${out.length} 行）` : '';
  };
  const refreshMap = () => {
    raw = src.value.replace(/\r/g, '').split('\n').map(s => s.trim());
    cand = analyzeNovel(raw);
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
  max.oninput = refreshPreview; q.onchange = refreshPreview;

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
  if (k === 'choiceStart' || k === 'opt' || k === 'choiceEnd') { renderAll(); showChoiceModal(blockStartOf(i)); return; }
  if (k === 'label') { renderAll(); renameLabel(i); return; }
  if (k === 'cmd') { const c = parseCmd(lines[i]); if (FLOW_TITLES[c.name]) { renderAll(); showFlowModal(c.name, i); return; } }
  editIdx = i; editNew = false; sel = i; renderAll(); showEditModal(i);
}
function closeEditModal() { $('#edit-modal').hidden = true; }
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
  }

  const ta = document.createElement('textarea');
  ta.value = s0.text; ta.rows = isSay ? 9 : 3; ta.spellcheck = false;
  ta.placeholder = isSay ? '在這裡輸入或貼上台詞。換行 = 分成不同行；太長的句子會依句號、逗號自動拆開。' : '指令或文字（單行）';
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
  if (editIdx != null) return;
  const j = displayIndex(sel);
  const cur = j < lines.length && kinds[j] === 'say' ? sayInfo(lines[j]) : { who: null };
  const at = Math.min(lines.length, sel + 1);
  undoStack.push({ lines: lines.slice(), sel });
  lines.splice(at, 0, cur.who ? `${cur.who}：` : '');
  classify(); sel = at; editIdx = at; editNew = true; renderAll(); showEditModal(at);
}
function deleteSelected() {
  if (editIdx != null || !lines.length) return;
  mutate(() => { lines.splice(sel, 1); sel = Math.max(0, Math.min(sel, lines.length - 1)); });
}
function moveSelected(d) {
  if (editIdx != null) return;
  const to = sel + d;
  if (to < 0 || to >= lines.length) return;
  mutate(() => { [lines[sel], lines[to]] = [lines[to], lines[sel]]; sel = to; });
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
    if (k === 'blank') { box.appendChild(row); row.onclick = () => { sel = i; renderAll(); }; return; }
    const no = document.createElement('span'); no.className = 'no'; no.textContent = i + 1;
    const body = document.createElement('span'); body.className = 'body';
    if (k === 'say') {
      const s = sayInfo(l);
      if (s.who) { const n = document.createElement('span'); n.className = 'nm'; n.textContent = chars[s.who].name; body.appendChild(n); }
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
  box.appendChild(chip('CG', V.cg, [['✕', '收起 CG', () => apply('@cg off', c => c.name === 'cg')]]));
  box.appendChild(chip('直式插圖', V.pic && `${V.pic.name}（${POS_NAME[V.pic.pos] || V.pic.pos}）`, [['✕', '收起插圖', () => apply('@pic off', c => c.name === 'pic')]]));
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
  const wrap = $('#pv-wrap'), k = wrap.clientWidth / 1216;
  $('#pv').style.transform = `scale(${k})`;
  wrap.style.height = Math.round(832 * k) + 'px';
}
function sendPreview() {
  if (!pvReady) return;
  const j = displayIndex(sel), V = stateAt(j), msg = { type: 'render', V };
  if (j < lines.length && kinds[j] === 'choiceStart') {
    msg.choice = [];
    for (let k = j + 1; k < lines.length && kinds[k] !== 'choiceEnd'; k++) {
      if (kinds[k] === 'opt') msg.choice.push(lines[k].trim().replace(/^-\s*/, '').replace(/\s*->.*$/, ''));
    }
  } else if (j < lines.length) msg.say = sayInfo(lines[j]);
  $('#pv').contentWindow.postMessage(msg, location.origin);
}
addEventListener('message', e => {
  if (e.origin === location.origin && e.data && e.data.type === 'ready') { pvReady = true; fitPreview(); sendPreview(); }
});
addEventListener('resize', fitPreview);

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
  TABS.forEach(([k, label]) => {
    const b = document.createElement('button'); b.textContent = label; b.className = tab === k ? 'on' : '';
    b.onclick = () => { tab = k; stopPlayer(); renderTabs(); renderAssets(); };
    box.appendChild(b);
  });
}
function renderAssets() {
  const box = $('#assets'), top = box.scrollTop; box.textContent = '';
  const V = stateAt(displayIndex(sel));
  const isImg = n => /\.(webp|png|jpe?g|svg|gif)$/i.test(n);
  if (tab === 'bg' || tab === 'cg') {
    const list = (assets[tab] || []).filter(a => isImg(a.name));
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
    const g = document.createElement('div'); g.className = 'grid';
    list.forEach(a => {
      if (tab === 'bg') g.appendChild(imgCard('bg', a.name, a.size, [['', () => setBg(a.name)]], V.bg));
      else g.appendChild(imgCard('cg', a.name, a.size, [['', () => setCg(a.name)], ['當 CG', () => setCg(a.name)], ['直式插圖', () => setPic(a.name, 'center')]], V.cg || (V.pic && V.pic.name)));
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
      if (!names.length) return;
      any = true;
      const t = document.createElement('div'); t.className = 'group-title'; t.textContent = `${chars[key].name}（${key}）`;
      const g = document.createElement('div'); g.className = 'grid';
      names.forEach(e => {
        const size = ((assets.chars || []).find(a => a.name === sp[e]) || {}).size || 0;
        const cur = POS.some(p => V.spr[p] && V.spr[p].c === key && V.spr[p].e === e) ? sp[e] : null;
        const c = imgCard('chars', sp[e], size, [['', () => showSprite(key, e, curPos())], [`放${POS_NAME[curPos()]}`, () => showSprite(key, e, curPos())]], cur, true);
        c.querySelector('.cap').textContent = `${e}（${sp[e]}）`;
        g.appendChild(c);
      });
      box.append(t, g);
    });
    // 放在 assets/chars 但還沒登記到 chars.json 的圖片：在這裡直接登記
    const used = new Set();
    keys.forEach(k => Object.values(chars[k].sprites || {}).forEach(f => used.add(f)));
    const loose = (assets.chars || []).filter(a => isImg(a.name) && !used.has(a.name));
    if (loose.length) {
      const t = document.createElement('div'); t.className = 'group-title'; t.textContent = '尚未登記的立繪檔案（選角色、取表情名稱後按「登記」）';
      const g = document.createElement('div'); g.className = 'grid';
      loose.forEach(a => g.appendChild(looseCard(a, keys)));
      box.append(t, g);
    } else if (!any) box.innerHTML = '<div class="empty">assets/chars 裡還沒有立繪圖片。<br>把 PNG 放進去，這裡就會出現，可以直接登記。</div>';
    box.appendChild(newCharForm());
  } else {
    const dir = tab, list = assets[dir] || [];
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
      if (dir === 'se') {
        const lp = document.createElement('button'); lp.textContent = '循環'; lp.title = '一直重複播放，直到停止'; lp.onclick = () => loopSe(a.name); r.appendChild(lp);
        const sp = document.createElement('button'); sp.textContent = '停止'; sp.title = '從選取的這一句開始，只停止這個音效（循環或還在播放的都會停）'; sp.onclick = () => stopLoopAt(a.name); r.appendChild(sp);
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
  acts.append(sel, inp, btn); c.appendChild(acts);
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
  const j = displayIndex(sel);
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
  info.textContent = `共 ${secs.length} 個段落。` + (missing.length ? `⚠ ${missing.length} 個跳轉目標找不到。` : '') + '點任何一個方塊，會跳到那一段的第一句。';
  $('#outline-modal').hidden = false;
}
$('#btn-outline').onclick = showOutline;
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
async function openChapter(id) {
  const d = await api('/api/chapter/' + encodeURIComponent(id));
  chapterId = id; editIdx = null; editNew = false;
  const text = d.text.replace(/\r\n/g, '\n');
  trailingNL = text.endsWith('\n');
  lines = (trailingNL ? text.slice(0, -1) : text).split('\n');
  savedText = joinText();
  undoStack.length = 0; classify();
  sel = Math.max(0, lines.findIndex((_, i) => kinds[i] === 'say'));
  status('已載入 ' + id + '.txt');
  renderAll();
}
async function save() {
  if (!chapterId) return;
  try {
    const text = joinText();
    await api('/api/chapter/' + encodeURIComponent(chapterId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    savedText = text; updateDirty();
    status('已儲存 ' + new Date().toLocaleTimeString(), 'ok');
  } catch (e) { status('儲存失敗：' + e.message, 'err'); alert('儲存失敗：' + e.message); }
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

// ---------- 事件 ----------
$('#btn-edit').onclick = () => startEdit(sel);
$('#btn-import').onclick = showImportNovel;
$('#add-cmd').onchange = e => { const v = e.target.value; e.target.value = ''; if (v) addFlow(v); };
$('#btn-add').onclick = addSay;
$('#btn-del').onclick = deleteSelected;
$('#btn-up').onclick = () => moveSelected(-1);
$('#btn-down').onclick = () => moveSelected(1);
$('#btn-newch').onclick = newChapter;
$('#btn-chs').onclick = openChapterManager;
$('#btn-save').onclick = save;
$('#btn-undo').onclick = undo;
$('#chapter').onchange = async e => {
  if (isDirty() && !confirm('目前的修改還沒有儲存，確定要切換章節嗎？（未存的修改會消失）')) { e.target.value = chapterId; return; }
  try { await openChapter(e.target.value); } catch (err) { status('載入失敗：' + err.message, 'err'); }
};
document.querySelectorAll('input[name=pos]').forEach(r => r.onchange = renderAssets);
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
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
  try { await openChapter(cfg.chapters[0].id); } catch (e) { status('載入失敗：' + e.message, 'err'); }
  fitPreview();
})();
})();
