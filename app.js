'use strict';
const PENDING = '待補';
// 欄位順序與試算表「明細」相同
const F = { id: 0, term: 1, terms: 2, kind: 3, date: 4, month: 5, amount: 6, category: 7, note: 8, payment: 9, merchant: 10, total: 11, status: 12, source: 13 };
const $ = s => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ledger.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('ledger.' + k, JSON.stringify(v)); }
};
let conn, rows, config, version, queue, problems, book, checks, checkable; // checkable：試算表端是不是已經有對帳功能
function load() { conn = store.get('conn', null); rows = store.get('rows', []); config = store.get('config', null); version = store.get('version', ''); queue = store.get('queue', []); problems = store.get('problems', []); book = store.get('book', ''); checks = store.get('checks', {}); checkable = store.get('checkable', false); }
load();
let tab = 'month', status = '', busy = false, again = false, off = false;
const today = () => { const d = new Date(); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
let month = today().slice(0, 7);

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (k === 'class') n.className = v; else if (k === 'value') n.value = v; else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false));
  return n;
}
const fmt = n => (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const monthName = m => m.slice(0, 4) + ' 年 ' + Number(m.slice(5)) + ' 月';
const shift = (m, k) => monthText(monthIndex(m) + k);
const cardOf = name => (config ? config.cards : []).find(c => c.name === name);
const sum = list => money(list.reduce((s, r) => s + r[F.amount], 0));
const emoji = s => (ICON.exec(s || '') || ['·'])[0];
let toastTimer;
function toast(t) { const n = $('#toast'); n.textContent = t; n.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => n.classList.remove('on'), 3500); }

// ---- 資料：已確認的列 + 還沒送出的變更 ----
const groupOf = (list, id) => list.filter(r => r[F.id] === id).sort((a, b) => a[F.term] - b[F.term]);
function apply(list, q) {
  const old = groupOf(list, q.id), out = list.filter(r => r[F.id] !== q.id);
  if (q.op === 'delete') return out;
  try { return out.concat(nextRows(old, q.entry, cardOf(q.entry.payment))); } catch { return list; }
}
const current = () => queue.reduce(apply, rows);
const waiting = id => queue.some(q => q.id === id);

// ---- 每月固定（訂閱、會費） ----
// 備註結尾有「（每月）」就是固定支出。之後每個月各記一筆，編號是「第一筆的編號_m年月」，所以重送、兩支手機同時開都不會重複。
// 只看最後一筆有沒有這個記號：拿掉就是停止
const EVERY = '（每月）', every = r => r[F.note].endsWith(EVERY), bare = t => t.endsWith(EVERY) ? t.slice(0, -EVERY.length) : t, label = r => bare(r[F.note]) || plain(r[F.category]) || '未填';
const rootOf = id => id.replace(/_m20\d{4}$/, ''), period = r => { const m = /_m(20\d\d)(\d\d)$/.exec(r[F.id]); return m ? m[1] + '-' + m[2] : r[F.date].slice(0, 7); };
const inOrder = l => l.sort((a, b) => (a[F.id] !== rootOf(a[F.id])) - (b[F.id] !== rootOf(b[F.id])) || period(a).localeCompare(period(b)));
const seriesOf = (list, id) => inOrder(list.filter(r => r[F.terms] === 1 && rootOf(r[F.id]) === rootOf(id)));
function regulars(list) {
  const g = {}; for (const r of list) if (r[F.terms] === 1 && r[F.kind] === '支出') (g[rootOf(r[F.id])] ||= []).push(r);
  return Object.values(g).map(inOrder).filter(l => { const r = l[l.length - 1]; return every(r) && r[F.status] !== PENDING; });
}
const daysIn = m => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate();
const toEntry = r => ({ id: r[F.id], kind: r[F.kind], date: r[F.date], amount: r[F.total], category: r[F.category], note: r[F.note], payment: r[F.payment], merchant: r[F.merchant], terms: r[F.terms], source: r[F.source], month: r[F.month], status: r[F.status] });
// 最後一筆之後的第 k 個月。31 號的項目遇到小月記在月底，下個月再回到 31 號
function nthNext(l, k) {
  const r = l[l.length - 1], m = shift(period(r), k), day = x => Number(x[F.date].slice(8)), d = day(r) === daysIn(r[F.date].slice(0, 7)) ? Math.max(...l.map(day)) : day(r), date = m + '-' + String(Math.min(d, daysIn(m))).padStart(2, '0');
  return { ...toEntry(r), id: rootOf(r[F.id]) + '_m' + m.replace('-', ''), date, month: billingMonth(date, cardOf(r[F.payment])), source: '每月' };
}
function dues(l) { const out = []; for (let k = 1; k <= 60; k++) { const e = nthNext(l, k); if (e.date > today()) break; out.push(e); } return out; }
const tried = new Set();
// 剛和試算表同步完才補，才不會用舊資料多記
function addDue() {
  if ($('#sheet').open && !$('#sheet').leaving) return; // 正在改帳時先不動
  const made = regulars(current()).flatMap(dues).filter(e => !tried.has(e.id));
  for (const e of made) { enqueue({ op: 'save', id: e.id, entry: e, bases: ['[]'], auto: true }); tried.add(e.id); }
  if (made.length) toast('自動記了每月固定：' + made.slice(0, 3).map(e => (bare(e.note) || plain(e.category)) + ' ' + fmt(e.amount)).join('、') + (made.length > 3 ? '等 ' + made.length + ' 筆' : ''));
}

// ---- 對帳 ----
// 每張卡每個月一份：銀行帳單金額 bank，和打過勾的帳 ok（編號#期次 → 打勾當時的金額；金額後來改了就要重新對）。
// 先存手機，再送試算表；試算表程式還沒更新時就只存在手機
const billKey = (card, m) => card + '|' + m, rowKey = r => r[F.id] + '#' + r[F.term], checkOf = (card, m) => checks[billKey(card, m)] || { card, month: m, bank: null, ok: {} };
const unsent = () => checkable ? Object.values(checks).filter(c => c.dirty) : [];
function setChecks(next) { store.set('checks', next); checks = next; }
function setCheck(card, m, change) {
  try { setChecks({ ...checks, [billKey(card, m)]: { ...checkOf(card, m), ...change, dirty: true, stamp: Date.now() + Math.random() } }); } catch { toast('手機存不進去，請清出一些空間再試'); return; }
  clearTimeout(setCheck.t); if (checkable) setCheck.t = setTimeout(sync, 2000); // 連續打勾時，停下來才一起送
}
const billRows = (card, m) => current().filter(r => r[F.payment] === card && r[F.month] === m && r[F.kind] === '支出');
// 這張卡這個月的帳單從哪天算到哪天
function periodOf(card, m) {
  const days = [-1, 0, 1].flatMap(k => { const x = shift(m, k); return Array.from({ length: daysIn(x) }, (_, i) => x + '-' + String(i + 1).padStart(2, '0')); }).filter(d => billingMonth(d, card) === m);
  return [days[0], days[days.length - 1]];
}
const md = d => Number(d.slice(5, 7)) + '/' + Number(d.slice(8));
function billState(name, m) {
  const l = billRows(name, m), c = checkOf(name, m), ticked = l.filter(r => c.ok[rowKey(r)] === r[F.amount]).length, [from, to] = periodOf(cardOf(name), m);
  return { l, c, ticked, from, to, total: sum(l), diff: c.bank === null ? null : money(c.bank - sum(l)), open: today() <= to };
}
// 差額剛好等於某一筆時，直接指出來
function clue(name, m, s) {
  const say = r => '「' + label(r) + '」' + md(r[F.date]) + ' ' + fmt(r[F.amount]);
  if (s.diff > 0) {
    const all = current(), near = all.find(r => r[F.payment] === name && r[F.amount] === s.diff && Math.abs(monthIndex(r[F.month]) - monthIndex(m)) === 1), lone = all.find(r => r[F.status] === PENDING && !r[F.payment] && r[F.amount] === s.diff);
    return near ? say(near) + ' 記在 ' + Number(near[F.month].slice(5)) + ' 月，金額剛好一樣，可能要改算這個月。' : lone ? say(lone) + ' 還沒選卡片，金額剛好一樣。' : s.open ? '這一期算到 ' + md(s.to) + '，也可能漏記一筆。' : '可能漏記一筆。';
  }
  const twin = s.l.find((r, i) => r[F.amount] === -s.diff && s.l.some((x, k) => k !== i && x[F.amount] === r[F.amount] && x[F.date] === r[F.date])), same = twin || s.l.find(r => r[F.amount] === -s.diff && s.c.ok[rowKey(r)] !== r[F.amount]);
  return twin ? say(twin) + ' 有兩筆一樣的，可能重複記了。' : same ? say(same) + ' 金額剛好一樣，看看銀行帳單有沒有這筆。' : '可能多記，或有幾筆銀行還沒入帳。看看還沒打勾的。';
}

// ---- 連線 ----
async function call(body, to = conn) {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 40000);
  try {
    const res = await fetch(to.url, { method: 'POST', body: JSON.stringify({ ...body, token: to.token }), redirect: 'follow', signal: stop.signal });
    return JSON.parse(await res.text());
  } finally { clearTimeout(timer); }
}
function setQueue(change) { if (off) throw new Error('已在另一個分頁使用'); const next = change(queue); store.set('queue', next); queue = next; }
// 打開表單當下看到的內容；存的時候試算表若已經不是這樣，就是別處改過
function basesOf(id) {
    const old = queue.find(x => x.id === id);
    // bases：試算表上這筆現在可能的樣子。上一次可能已寫入、只是沒收到回覆，所以兩種都算
    return (old ? [...old.bases, ...(old.op === 'save' ? [fingerprint(groupOf(apply(rows, old), id))] : [])] : [fingerprint(groupOf(rows, id))]).slice(-20);
}
function enqueue(q) { setQueue(all => all.filter(x => x.id !== q.id).concat({ ...q, stamp: Date.now() + Math.random() })); } // 存不進手機會丟出錯誤，表單不會關
function setRows(r) { version = ''; store.set('version', ''); store.set('rows', r); rows = r; } // 清掉版本號，下次一定整份重新核對
function takeSync(r) {
  if (r.unchanged) return;
  checkable = Array.isArray(r.checks); store.set('checkable', checkable);
  if (checkable) setChecks(Object.fromEntries([...r.checks.map(c => [billKey(c.card, c.month), c]), ...Object.entries(checks).filter(x => x[1].dirty)])); // 還沒送出的以手機為準
  setRows(r.rows); config = r.config; problems = r.problems; version = r.version;
  store.set('config', config); store.set('problems', problems); store.set('version', version);
}
// 剛刷完卡打開 App：直接跳出那一筆，金額和卡片都帶好。每筆只跳一次；正在做別的事就不打斷
let came = Date.now();
function paidAt(id) { const t = /^ap(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\d{6}_/.exec(id); return t ? +new Date(t[1], t[2] - 1, t[3], t[4], t[5], t[6]) : 0; }
function greet() {
  if (off || document.hidden || Date.now() - came > 30000 || document.querySelector('dialog[open]') || find !== null) return;
  const met = store.get('met', []), age = r => Date.now() - paidAt(r[F.id]);
  const r = current().filter(r => r[F.status] === PENDING && !met.includes(r[F.id]) && age(r) < 6 * 3600e3).sort((a, b) => age(a) - age(b))[0];
  if (!r) return;
  try { store.set('met', met.concat(r[F.id]).slice(-50)); } catch { return; } // 記不住就不跳，免得每次打開都跳同一筆
  openForm(r[F.id]);
}
async function sync(loud) {
  if (!conn || off) return;
  if (busy) { again = again || !!loud; return; } // 正在同步時按的，結束後再跑一次
  busy = true; status = '同步中…'; paintStatus();
  const todo = queue.slice(), seen = new Set(todo.map(q => q.stamp)); let failed = false, wrote = 0, ok = false;
  try {
    for (const q of todo) {
      if (q.hold) continue; // 有衝突，等使用者決定
      const r = await call(q.op === 'delete' ? { action: 'delete', id: q.id, bases: q.bases } : { action: 'save', entry: q.entry, bases: q.bases });
      if (r.code === 'auth') throw new Error('密鑰不正確，請到設定重新連線');
      if (r.code === 'busy') throw new Error(r.error);
      if (off) return;
      if (q.op === 'save' && r.deleted) { r.ok = false; r.code = 'conflict'; r.error = '這筆已經在別的地方刪除'; }
      const want = q.op === 'delete' ? '[]' : fingerprint(groupOf(apply(rows, q), q.id));
      const good = r.ok && r.id === q.id && ((q.op === 'delete' && r.deleted) || (Array.isArray(r.rows) && fingerprint(r.rows) === want)); // 每一期、每一格都相同才算寫入
      if (r.rows || r.deleted) setRows(rows.filter(x => x[F.id] !== q.id).concat(r.rows || []));
      setQueue(all => all.flatMap(x => {
        if (x.stamp !== q.stamp) return [x]; // 送出期間又改過：保留新的那份
        if (good) { wrote++; return []; }
        if (q.auto && r.code === 'conflict') return []; // 自動記的：別支手機已經記過或刪掉了，以試算表為準
        if (q.op === 'delete' && r.code === 'conflict') { alert(r.error + '。請看過新的內容再決定。'); return []; }
        return [{ ...x, err: (r.error || '試算表寫入的內容和這筆不同') + (r.code === 'conflict' ? '。要用這裡的內容請再按一次儲存，不要就放棄這次修改。' : ''), hold: r.code === 'conflict' || !!r.ok, bases: r.rows ? [fingerprint(r.rows)] : x.bases }];
      }));
    }
    const r = await call({ action: 'sync', version });
    if (off) return;
    if (!r.ok) throw new Error(r.error || '同步失敗');
    takeSync(r);
    for (const c of unsent()) {
      const k = await call({ action: 'check', item: { card: c.card, month: c.month, bank: c.bank, ok: c.ok } }), key = billKey(c.card, c.month); if (off) return;
      if (!k.ok) throw new Error(k.error || '對帳沒存進試算表');
      if (checks[key] && checks[key].stamp === c.stamp) setChecks({ ...checks, [key]: { ...checks[key], dirty: false } });
    }
    store.set('last', Date.now()); status = '';
    if (queue.length ? loud : wrote || loud) toast(queue.length ? '還有 ' + queue.length + ' 筆沒送出' : wrote ? '已寫入試算表' : '已同步');
    addDue();
    ok = true;
  } catch (e) {
    const net = e instanceof TypeError || e.name === 'AbortError' || e instanceof SyntaxError;
    failed = true; status = net ? '連不上試算表，稍後會自動再送' : e.message;
    if (loud) toast(status);
  } finally { busy = false; if (!$('#sheet').open) refresh(); if (ok) greet(); }
  const tap = again; again = false;
  if (tap || (!failed && (queue.some(q => !seen.has(q.stamp)) || unsent().length))) sync(tap); // 送出途中又記的，接著送
}

// ---- 畫面 ----
function icon(name, cls) {
  const NS = 'http://www.w3.org/2000/svg', n = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', class: 'svg ' + (cls || ''), 'aria-hidden': 'true' })) n.setAttribute(k, v);
  for (const [t, at] of ICONS[name]) { const c = document.createElementNS(NS, t); for (const [k, v] of Object.entries(at)) c.setAttribute(k, v); n.append(c); }
  return n;
}
// 類別的圖示：看名稱裡的字；認不得的就用名稱自己帶的表情符號
const LOOK = [[/餐|食|飯/, 'utensils'], [/飲|咖啡|茶/, 'cup-soda'], [/雜/, 'package'], [/裝|衣|服/, 'shirt'], [/交通|車|油/, 'car'], [/娛樂|遊戲|影/, 'gamepad-2'],
  [/電信|網路|手機/, 'smartphone'], [/保險/, 'shield-check'], [/稅/, 'landmark'], [/報帳|公司/, 'briefcase-business'], [/奢侈|精品/, 'gem'], [/薪/, 'banknote'], [/利息/, 'percent'],
  [/獎|紅包|禮/, 'gift'], [/股|投資/, 'chart-line'], [/房|水電|家/, 'house'], [/醫|藥|健康/, 'heart-pulse'], [/旅|機票/, 'plane'], [/書|學|課/, 'book-open'], [/寵/, 'paw-print'], [/孩|嬰/, 'baby'], [/運動|健身/, 'dumbbell'], [/訂閱/, 'refresh-cw'], [/其他/, 'ellipsis']];
const look = name => LOOK.find(l => l[0].test(plain(name || '')));
function catIcon(name, cls) {
  const l = look(name), own = emoji(name);
  return el('span', { class: 'ic ' + (cls || ''), 'aria-hidden': 'true' }, !name ? icon('circle-alert') : l ? icon(l[1]) : own !== '·' && own !== '🏷️' ? own : icon('tag'));
}
// 每張卡一種卡面顏色，依設定裡的順序
const FACES = [['#69727f', '#22262d'], ['#cda75e', '#7d5c24'], ['#3f6fb5', '#17305a'], ['#2f9aa0', '#114a50'], ['#7b62c4', '#352766'], ['#b0455f', '#551a2b'], ['#d0713f', '#76330f'], ['#5aa7d6', '#1f5681'], ['#a3a9b2', '#5d646e'], ['#b85a98', '#5b2449']];
const faceOf = name => { const l = config.cards.filter(c => c.close), i = l.findIndex(c => c.name === name); return i < 0 ? null : FACES[i % FACES.length]; };
const payGlyph = name => /現金/.test(name) ? 'banknote' : /轉帳|銀行/.test(name) ? 'landmark' : name ? 'wallet' : 'circle-alert';
// 卡面：自己挑過的優先，沒挑過就用卡名自動找；圖直接向銀行網站讀
const face = name => { const c = config && config.cards.find(x => x.name === name), own = store.get('faces', {})[name]; if (!c || !c.close && !c.wallet) return null; return own !== undefined ? FACE_LIST.find(f => f[2] === own) || null : (face.memo[name + '|' + c.wallet] ??= [autoFace(plain(name), c.wallet)])[0]; };
face.memo = {};
const artImg = {};
function loadArt(url) { return artImg[url] ||= new Promise((ok, no) => { const i = new Image(); i.referrerPolicy = 'no-referrer'; i.onload = () => { artImg[url].img = i; ok(i); }; i.onerror = () => { delete artImg[url]; no(new Error('卡面載入失敗')); }; i.src = url; }); }
// 先畫底色卡片，圖到了再換上；讀不到就維持底色。直式卡就直著放
function cardArt(f, colors, h, cls = '') {
  const box = el('span', { class: 'art ' + cls, 'aria-hidden': 'true', style: '--h:' + h + 'px;--a:' + colors[0] + ';--b:' + colors[1] }, el('i', { class: 'emv' })); if (!f) return box;
  const paint = i => { const [x, y, w, k] = f[3], W = i.naturalWidth, H = i.naturalHeight, c = document.createElement('canvas'), tall = w * W < k * H, ch = tall ? h * 1.18 : h, cw = ch * (tall ? .63 : 1.586), d = Math.min(3, devicePixelRatio || 2); c.width = cw * d; c.height = ch * d; c.style.cssText = 'width:' + cw + 'px;height:' + ch + 'px'; const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(i, x * W, y * H, w * W, k * H, 0, 0, c.width, c.height); box.replaceChildren(c); box.classList.add('on'); box.classList.toggle('tall', tall); };
  const p = loadArt(f[2]); if (p.img) paint(p.img); else p.then(paint, () => {}); return box;
}
function payIcon(name) {
  const f = faceOf(name);
  return f ? cardArt(face(name), f, 25, 'mini') : el('span', { class: 'ic', 'aria-hidden': 'true' }, icon(payGlyph(name)));
}
const sq = name => el('span', { class: 'sq', 'aria-hidden': 'true' }, icon(name));
// 插在皮夾裡的那張卡；現金、轉帳沒有卡面，放一張金色的票
const tuck = (name, h) => { const f = faceOf(name), a = face(name); return f || a ? cardArt(a, f || FACES[0], h, 'tuck') : el('span', { class: 'art tuck note', 'aria-hidden': 'true' }, icon(payGlyph(name))); };
const btn = (attrs, ...kids) => el('button', { type: 'button', ...attrs }, ...kids);
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const EASE = 'cubic-bezier(.32,.72,0,1)', SPRING = 'linear(0, .075, .246, .451, .647, .812, .935, 1.017, 1.063, 1.082, 1.082, 1.07, 1.054, 1.037, 1.022, 1.01, 1.001, .996, .994, .993, .994, .995, .996, .998, .999, 1)';
const move = (n, frames, ms, easing = EASE, more) => calm() || !n ? null : n.animate(frames, { duration: ms, easing, ...more });
// 輕微震動：iPhone 網頁沒有正式的震動功能，借用系統開關被切換時的回饋；不支援的機型就沒有
const tick = (() => { const box = el('label', { style: 'display:none', 'aria-hidden': 'true' }, el('input', { type: 'checkbox', switch: true, tabindex: -1 })); document.head.append(box); return () => { try { box.click(); } catch { /* 沒有就算了 */ } }; })();
// 手指按下的地方亮起來
document.addEventListener('pointerdown', ev => {
  const n = ev.target.closest('.pill button, button.pill, .tabs, .add, .main, .tile'); if (!n || calm()) return;
  const r = n.getBoundingClientRect(), d = el('i', { class: 'shine', style: 'left:' + (ev.clientX - r.left) + 'px;top:' + (ev.clientY - r.top) + 'px' }); n.append(d); setTimeout(() => d.remove(), 650);
}, { passive: true });

// 沒有這行，iPhone 上 :active 的按下效果不會出現
document.addEventListener('touchstart', () => {}, { passive: true });
// 水滴：一顆玻璃按鈕從另一顆分出來（born 是新按鈕），或併回去
function drip(from, to, born) {
  if (calm() || !from.width || !to.width) return;
  const goo = $('#goo'), at = r => ({ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }), still = born ? from : to, a = el('i'), b = el('i'); Object.assign(a.style, at(still)); Object.assign(b.style, at(to)); goo.getAnimations().forEach(x => x.cancel()); goo.replaceChildren(a, b);
  const dx = from.left + from.width / 2 - to.left - to.width / 2, dy = from.top + from.height / 2 - to.top - to.height / 2, s = Math.min(1, from.width / to.width);
  move(b, [{ transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ',1)' }, { transform: 'translate(' + dx * .45 + 'px,' + dy * .45 + 'px) scale(' + (s + .35) + ',.86)', offset: .4 }, { transform: 'none' }], 520, 'cubic-bezier(.45, 0, .25, 1)');
  const end = move(goo, [{ opacity: 1 }, { opacity: 1, offset: .74 }, { opacity: 0 }], 680); if (born) move(born, [{ opacity: 0 }, { opacity: 0, offset: .6 }, { opacity: 1 }], 680); end.onfinish = () => { if (goo.firstChild === a) goo.replaceChildren(); };
}
// 由下往上滑出的頁面；可以按住上緣往下拉關閉。origin：從哪個按鈕展開出來
function openSheet(dlg, body, onclose, origin) {
  if (dlg.leaving) { dlg.leaving.cancel(); dlg.leaving = null; dlg.classList.remove('leaving'); }
  document.documentElement.style.setProperty('--cy', scrollY + innerHeight / 2 + 'px');
  dlg.classList.toggle('morph', !!origin && !calm()); dlg.origin = origin;
  dlg.replaceChildren(body); body.tabIndex = -1; if (!dlg.open) dlg.showModal(); body.focus({ preventScroll: true }); dlg.onclose = onclose || null; dlg.scrollTop = 0;
  if (origin && !calm()) {
    dlg.animate([{ clipPath: hole(dlg, origin), backgroundColor: origin.row ? 'var(--sheet)' : 'var(--tint)' }, { backgroundColor: 'var(--sheet)', offset: .45 }, { clipPath: 'inset(0px 0px 0px 0px round 34px 34px 0px 0px)', backgroundColor: 'var(--sheet)' }], { duration: 460, easing: EASE });
    body.animate([{ opacity: 0, transform: 'translateY(26px) scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 340, delay: 90, easing: EASE, fill: 'backwards' });
  }
  const top = body.querySelector('.top'); let y0 = null, dy = 0;
  top.addEventListener('pointerdown', ev => { if (!ev.target.closest('button')) { y0 = ev.clientY; dy = 0; top.setPointerCapture(ev.pointerId); } });
  top.addEventListener('pointermove', ev => { if (y0 !== null) { dy = ev.clientY - y0; if (dy < 0) dy = -Math.sqrt(-dy); dlg.style.transform = 'translateY(' + dy + 'px)'; } });
  const end = () => { if (y0 === null) return; y0 = null; dlg.style.transform = ''; if (dy > 130) closeSheet(dlg, dy); else if (dy) move(dlg, [{ transform: 'translateY(' + dy + 'px)' }, { transform: 'none' }], 480, SPRING); };
  top.addEventListener('pointerup', end); top.addEventListener('pointercancel', end);
}
// 整張頁面縮成按鈕大小的那個洞
function hole(dlg, b) { const w = dlg.offsetWidth, h = dlg.offsetHeight, x = (innerWidth - w) / 2, y = innerHeight - h; return 'inset(' + Math.max(0, b.top - y) + 'px ' + Math.max(0, x + w - b.right) + 'px ' + Math.max(0, y + h - b.bottom) + 'px ' + Math.max(0, b.left - x) + 'px round ' + (b.row ? 14 : 31) + 'px)'; }
function closeSheet(dlg, from = 0) {
  if (!dlg.open || dlg.leaving) return;
  if (calm()) { dlg.close(); return; }
  const back = dlg.origin && !from, a = dlg.animate(back ? [{ clipPath: 'inset(0px 0px 0px 0px round 34px 34px 0px 0px)', opacity: 1 }, { opacity: 1, offset: .75 }, { clipPath: hole(dlg, dlg.origin), opacity: 0 }] : [{ transform: 'translateY(' + from + 'px)' }, { transform: 'translateY(100%)' }], { duration: back ? 340 : 280, easing: EASE, fill: 'forwards' });
  dlg.leaving = a; dlg.classList.add('leaving');
  a.onfinish = () => { dlg.leaving = null; dlg.classList.remove('leaving'); dlg.close(); a.cancel(); if (back && !dlg.origin.row) document.querySelectorAll('.add').forEach(n => move(n, [{ scale: .94 }, { scale: 1 }], 520, SPRING)); };
}
const sheetTop = (dlg, title, action, err, back = '取消') => el('div', { class: 'top' }, el('i', { class: 'grab' }), el('div', { class: 'toprow' }, btn({ class: 'link', onclick: () => closeSheet(dlg) }, back), el('strong', {}, title), action), err);

const pop = q => move($(q), [{ scale: .8, opacity: .3 }, { scale: 1, opacity: 1 }], 560, SPRING);
const TABS = [['month', '帳單', 'receipt-text'], ['plans', '固定', 'layers'], ['year', '年度', 'chart-no-axes-column'], ['setup', '設定', 'settings']];
let split = 'card', only = null, find = null; // 帳單頁：看各卡或各類別；only：明細只看哪一個
let fresh = null, drawn = [], barKey = '', shownTotal = '';
const ready = () => !!(conn && config);
const timed = () => ready() && (tab === 'month' || tab === 'year');
// 換頁：往哪邊走，內容就從哪邊進來
function enter(dir) { const v = $('#view'); v.classList.remove('enter'); void v.offsetWidth; v.classList.add('enter'); clearTimeout(enter.t); enter.t = setTimeout(() => v.classList.remove('enter'), 1100); move(v, [{ opacity: 0, transform: 'translateX(' + dir * 44 + 'px)' }, { opacity: 1, transform: 'none' }], 420); }
function go(t) { if (t !== tab) unfolded = ''; const d = TABS.findIndex(x => x[0] === t) - TABS.findIndex(x => x[0] === tab); if (d) tick(); tab = t; only = find = null; render(); scrollTo(0, 0); enter(Math.sign(d) * .5); }
function step(k) { month = shift(month, tab === 'year' ? 12 * k : k); only = find = null; tick(); render(); enter(Math.sign(k)); }
function backToNow() { const d = today().slice(0, 7) < month ? -1 : 1; month = today().slice(0, 7); only = find = null; tick(); render(); enter(d); }
// 資料沒變就不重畫，背景同步時畫面不會閃
function refresh() { const now = [rows, config, problems, queue, off, today(), checks]; if (tab === 'setup' || now.some((x, i) => x !== drawn[i])) render(); else paintStatus(); }
function render() {
  drawn = [rows, config, problems, queue, off, today(), checks];
  const bar = $('#bar'), tabs = $('#tabs'), view = $('#view');
  if (off) { barKey = ''; tabs.replaceChildren(); bar.replaceChildren(); view.replaceChildren(empty('layers', '記帳正在另一個分頁使用', '同一時間只能在一個地方記，免得互相蓋掉。', btn({ class: 'main', onclick: () => takeOver(true) }, '改在這裡使用'))); return; }
  const title = !ready() ? '' : { month: monthName(month), plans: '固定支出', year: month.slice(0, 4) + ' 年', setup: '設定' }[tab];
  const now = today().slice(0, tab === 'year' ? 4 : 7), away = timed() && month.slice(0, now.length) !== now, key = [ready(), timed(), tab === 'year', away].join();
  if (key !== barKey || !bar.firstChild) { // 按鈕留著不重做，按下的彈性才不會斷掉
    const same = barKey.split(',', 3).join() === key.split(',', 3).join(), old = same && bar.querySelector('.now'), oldAt = old && old.getBoundingClientRect(); barKey = key;
    bar.replaceChildren(...(ready() ? [el('strong', { 'aria-hidden': 'true' }), el('i', { class: 'spin', hidden: !busy }),
      el('span', { class: 'side end' }, away && btn({ class: 'pill now', onclick: backToNow }, tab === 'year' ? '今年' : '本月'), timed() && el('span', { class: 'pill two' }, btn({ 'aria-label': '上一個', onclick: () => step(-1) }, icon('chevron-left')), btn({ 'aria-label': '下一個', onclick: () => step(1) }, icon('chevron-right'))), addBtn('small', !timed()))] : []));
    const two = bar.querySelector('.two'), now2 = bar.querySelector('.now'); if (two && same) { const r = two.getBoundingClientRect(); if (now2 && !oldAt) drip(r, now2.getBoundingClientRect(), now2); else if (!now2 && oldAt) drip(oldAt, r); }
  }
  if (bar.firstChild) bar.firstChild.textContent = title;
  drawTabs(tabs);
  const typing = document.activeElement && document.activeElement.id === 'find';
  view.replaceChildren(...(!ready() ? welcomeView() : [el('h1', {}, title), ...{ month: monthView, plans: plansView, year: yearView, setup: setupView }[tab]()].filter(Boolean)));
  if (typing && $('#find')) $('#find').focus({ preventScroll: true });
  dock(); paintStatus(); if ($('#bill').open && !$('#bill').leaving) $('#bill').paint();
}
// 記一筆：帳單頁放在總額下面；往下捲或在別頁時，縮到右上角
const addBtn = (cls, text) => btn({ class: 'add ' + cls, 'aria-label': '記一筆', onclick: ev => { tick(); openForm(null, ev.currentTarget.getBoundingClientRect()); } }, icon('square-pen'), text && el('span', {}, '記一筆'));
function dock() { const big = $('.add.big'); $('#bar').classList.toggle('home', !!big && big.getBoundingClientRect().bottom > $('#bar').offsetHeight); }
// 分頁列：玻璃鏡片滑到選到的那格；也可以按住左右拖
function drawTabs(tabs) {
  if (!ready()) { tabs.replaceChildren(); return; }
  if (!tabs.firstChild) {
    const lens = el('i', { class: 'lens' }), row = el('div', { class: 'tabs' }, lens, TABS.map(([k, t, i]) => btn({ 'data-tab': k, onclick: () => { if (!dragged) go(k); } }, icon(i), el('span', {}, t))));
    let x0 = null, dragged = false, over = 0;
    const cell = ev => { const r = row.getBoundingClientRect(), w = (r.width - 8) / TABS.length; return [w, Math.max(0, Math.min(TABS.length - 1, (ev.clientX - r.left - 4) / w - .5))]; };
    row.addEventListener('pointerdown', ev => { x0 = ev.clientX; dragged = false; });
    row.addEventListener('pointermove', ev => {
      if (x0 === null || (!dragged && Math.abs(ev.clientX - x0) < 8)) return;
      if (!dragged) { dragged = true; row.setPointerCapture(ev.pointerId); row.classList.add('held'); }
      const at = cell(ev)[1]; lens.style.setProperty('--i', at); if (Math.round(at) !== over) { over = Math.round(at); tick(); } mark(over);
    });
    const mark = n => row.querySelectorAll('button').forEach((b, i) => b.classList.toggle('hot', i === n));
    const end = ev => { if (x0 === null) return; x0 = null; row.classList.remove('held'); mark(-1); if (dragged) { if (ev.type === 'pointerup' && TABS[over][0] !== tab) go(TABS[over][0]); else drawTabs(tabs); setTimeout(() => { dragged = false; }, 0); } };
    row.addEventListener('pointerup', end); row.addEventListener('pointercancel', end);
    tabs.replaceChildren(row);
  }
  const n = TABS.findIndex(x => x[0] === tab), lens = tabs.querySelector('.lens');
  if (lens.dataset.at !== undefined && lens.dataset.at !== String(n)) move(lens, [{ scale: '1 1' }, { scale: '1.22 .9', offset: .3 }, { scale: '1 1' }], 520);
  lens.dataset.at = n; lens.style.setProperty('--i', n);
  tabs.querySelectorAll('[data-tab]').forEach(b => { if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
}
// 捲動：上方浮出標題；往下看時分頁列縮小讓出畫面
let lastY = 0;
addEventListener('scroll', () => { const y = Math.max(0, scrollY); $('#bar').classList.toggle('on', y > 16); dock(); if (Math.abs(y - lastY) > 10) { $('#tabs').classList.toggle('min', y > lastY && y > 90); lastY = y; } }, { passive: true });
// 左右滑：換月份或年份，內容跟著手指走
{ const v = $('#view'); let x0 = null, y0 = 0, dx = 0, on = false;
  v.addEventListener('pointerdown', ev => { x0 = null; if (timed() && ev.isPrimary && ev.clientX > 24 && !ev.target.closest('.scroll')) { x0 = ev.clientX; y0 = ev.clientY; dx = 0; on = false; } });
  v.addEventListener('pointermove', ev => { if (x0 === null) return; dx = ev.clientX - x0; if (!on) { if (Math.abs(ev.clientY - y0) > 12) { x0 = null; return; } if (Math.abs(dx) < 14) return; on = true; v.setPointerCapture(ev.pointerId); v.style.transition = 'none'; } v.style.transform = 'translateX(' + dx * .55 + 'px)'; v.style.opacity = 1 - Math.min(.55, Math.abs(dx) / 420); });
  const end = ev => { if (x0 === null) return; x0 = null; if (!on) return; const at = v.style.transform, o = v.style.opacity; v.style.transform = v.style.opacity = v.style.transition = '';
    if (ev.type === 'pointerup' && Math.abs(dx) > 70) step(dx < 0 ? 1 : -1); else move(v, [{ transform: at, opacity: o }, { transform: 'none', opacity: 1 }], 480, SPRING);
    addEventListener('click', stop, { capture: true, once: true }); setTimeout(() => removeEventListener('click', stop, { capture: true }), 50); };
  const stop = ev => { ev.stopPropagation(); ev.preventDefault(); };
  v.addEventListener('pointerup', end); v.addEventListener('pointercancel', end); }
// 金額逐位滾動：只有變掉的數字會動
function rolling(text) {
  const old = shownTotal, up = parseFloat(text.replace(/[$,]/g, '')) >= parseFloat((old || '0').replace(/[$,]/g, '')); shownTotal = text;
  return [...text].map((c, i) => { const n = el('span', { 'aria-hidden': 'true' }, c), was = old[old.length - text.length + i]; if (old && was !== c) queueMicrotask(() => move(n, [{ transform: 'translateY(' + (up ? '' : '-') + '.55em) scale(.8)', opacity: 0, filter: 'blur(7px)' }, { transform: 'none', opacity: 1, filter: 'blur(0)' }], 520, SPRING, { delay: i * 26, fill: 'backwards' })); return n; });
}
const empty = (i, title, text, more) => el('div', { class: 'empty' }, icon(i), el('strong', {}, title), el('p', {}, text), more);
function statusText() {
  const bad = queue.filter(q => q.err).length;
  if (bad) return bad + ' 筆送不出去，點這裡處理';
  if (queue.length) return queue.length + ' 筆已存在手機，等待送出' + (status && !busy ? '（' + status + '）' : '');
  return busy ? '' : status;
}
const notice = (attrs, i, t) => btn({ class: 'row notice', ...attrs }, icon(i, 'lead'), el('span', { class: 'mid' }, t), icon('chevron-right', 'chev'));
function statusBox() { const t = statusText(); return notice({ id: 'status', hidden: !t, onclick: () => { const b = queue.find(q => q.err); if (b && b.op === 'save') openForm(b.id); else sync(true); } }, queue.some(q => q.err) || !queue.length ? 'circle-alert' : 'cloud-upload', t); }
function paintStatus() { const n = $('#status'); if (n) n.replaceWith(statusBox()); const s = $('#bar .spin'); if (s) s.hidden = !busy; }
const notices = (...more) => el('div', { class: 'card notices' }, statusBox(), ...more);
const segAt = {}; // 記得上次停在哪格，重畫時從那裡滑過去
function seg(opts, on, pick, off) {
  const id = opts.map(o => o[0]).join(), n = opts.findIndex(o => o[0] === on), was = segAt[id], thumb = el('i', { class: 'thumb', style: '--n:' + opts.length + ';--i:' + n }); segAt[id] = n;
  if (was !== undefined && was !== n) queueMicrotask(() => move(thumb, [{ transform: 'translateX(' + was * 100 + '%)' }, { transform: 'translateX(' + n * 100 + '%)' }], 480, SPRING));
  return el('div', { class: 'seg' }, thumb, opts.map(([k, t]) => btn({ 'aria-pressed': String(on === k), disabled: off, onclick: () => { if (k !== on) tick(); pick(k); } }, t)));
}

function entryRow(r) {
  const pend = r[F.status] === PENDING, inc = r[F.kind] === '收入';
  const age = fresh && fresh.id === r[F.id] ? Date.now() - fresh.at : 9e9; // 剛記好的那筆亮一下
  return btn({ class: 'row line' + (age < 2600 ? ' fresh' : ''), style: age < 2600 ? 'animation-delay:-' + age + 'ms' : null, 'aria-label': [label(r), plain(r[F.category]), r[F.payment] ? plain(r[F.payment]) : inc ? '收入' : '還沒選卡片', r[F.amount] ? fmt(r[F.amount]) : '待填', r[F.terms] > 1 && '第 ' + r[F.term] + '/' + r[F.terms] + ' 期', every(r) && '每月固定', pend && '待補', waiting(r[F.id]) && '待送'].filter(Boolean).join('，'), onclick: ev => { const b = ev.currentTarget.getBoundingClientRect(); openForm(r[F.id], { left: b.left, right: b.right, top: b.top, bottom: b.bottom, row: true }); } }, catIcon(r[F.category]),
    el('span', { class: 'mid' }, el('span', { class: 't f' }, el('span', {}, label(r)), every(r) && el('span', { class: 'tag' }, '每月'), r[F.terms] > 1 && el('span', { class: 'tag num' }, '第 ' + r[F.term] + '/' + r[F.terms] + ' 期'), pend && el('span', { class: 'tag wait' }, '待補'), waiting(r[F.id]) && el('span', { class: 'tag wait' }, '待送'))), !inc && payIcon(r[F.payment]),
    el('span', { class: 'amt num' + (inc || r[F.amount] < 0 ? ' in' : '') }, r[F.amount] ? (inc ? '+' : '') + fmt(r[F.amount]) : '待填'));
}
// 各卡／各類別的金額與佔比。onpick：點一項只看那一項的明細
function shares(list, onpick) {
  const card = split === 'card', key = card ? F.payment : F.category, names = [...new Set(list.map(r => r[key]))], all = sum(list);
  const parts = names.map(n => [n, sum(list.filter(r => r[key] === n))]).filter(x => x[1]).sort((a, b) => b[1] - a[1]);
  return el('div', { class: 'shares' }, seg([['card', '各卡'], ['cat', '類別']], split, k => { split = k; only = null; render(); }), el('div', { class: 'slots' },
  parts.map(([n, v]) => { const own = card && (cardOf(n) || {}).close > 0, kids = [card && el('span', { class: 'peek' }, tuck(n, 126)), el('span', { class: 'front' }, !card && catIcon(n), el('span', { class: 'who' }, el('span', { class: 't' }, plain(n) || '還沒選'), el('span', { class: 'pct num' }, all > 0 && v > 0 ? (v / all < .01 ? '<1' : Math.round(v / all * 100)) + '%' : '')), el('span', { class: 'amt num' }, fmt(v)), own ? billNote(n) : card && el('span', { class: 's' }, '看明細'))];
    return btn(own ? { class: 'slot', onclick: ev => openBill(n, ev.currentTarget.getBoundingClientRect()) } : { class: 'slot', 'aria-pressed': String(!!only && only[0] === key && only[1] === n), onclick: () => onpick(key, n) }, ...kids); })));
}
function billNote(name) { const s = billState(name, month); return el('span', { class: 's num' + (s.diff ? ' off' : s.diff === 0 ? ' done' : '') }, s.diff === 0 && icon('check'), s.diff === 0 ? '和銀行一致' : s.diff ? '和銀行差 ' + fmt(Math.abs(s.diff)) : s.open ? '算到 ' + md(s.to) : '已結帳，點開對帳'); }
// 一張卡一個月的帳單：填銀行金額、逐筆打勾
function openBill(name, at) {
  const dlg = $('#bill'), m = month, body = el('div', { class: 'form' }), box = el('div'), err = el('p', { class: 'err', role: 'alert' }), span = el('p', { class: 'sub num' }), total = el('p', { class: 'total num' });
  const bank = el('input', { inputmode: 'decimal', 'aria-label': '銀行帳單金額', placeholder: '填帳單上的金額', autocomplete: 'off', enterkeyhint: 'done', onkeydown: ev => { if (ev.key === 'Enter') bank.blur(); }, onchange: () => {
    const t = bank.value.trim(), v = t ? calc(t) : null; err.textContent = t && v === null ? '金額看不懂，請只打數字。' : ''; if (err.textContent) return;
    setCheck(name, m, { bank: v }); tick(); render();
  } });
  dlg.paint = () => {
    if (!cardOf(name)) { closeSheet(dlg); return; }
    const s = billState(name, m), left = s.l.filter(r => s.c.ok[rowKey(r)] !== r[F.amount]), put = (l, on) => { const ok = {}; for (const r of s.l) if (l.includes(r) ? on : !left.includes(r)) ok[rowKey(r)] = r[F.amount]; setCheck(name, m, { ok }); tick(); render(); };
    if (document.activeElement !== bank) bank.value = s.c.bank === null ? '' : s.c.bank.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const typing = document.activeElement === bank, at = dlg.scrollTop; span.textContent = Number(m.slice(5)) + ' 月帳單　' + md(s.from) + '～' + md(s.to); total.textContent = fmt(s.total);
    box.replaceChildren(...[
      el('div', { class: 'card gap' }, el('label', { class: 'field' }, '銀行帳單', bank), el('div', { class: 'field' }, '已打勾', el('span', { class: 'count num' }, s.ticked + ' / ' + s.l.length + ' 筆'), left.length > 0 && btn({ class: 'link', onclick: () => put(left, true) }, '全部打勾'))),
      s.diff === null ? el('p', { class: 'hint' }, '填這一期的新增消費，不含上期沒繳的。') : el('div', { class: 'verdict' + (s.diff ? '' : ' ok'), role: 'status' }, icon(s.diff ? 'circle-alert' : 'check', 'lead'), el('div', { class: 'mid' }, el('strong', { class: 'num' }, !s.diff ? '和銀行帳單一致' : s.diff > 0 ? '記帳比銀行少 ' + fmt(s.diff) : '記帳比銀行多 ' + fmt(-s.diff)), s.diff ? el('p', { class: 'num' }, clue(name, m, s)) : null, s.diff > 0 && btn({ class: 'link', onclick: ev => openForm(null, ev.currentTarget.getBoundingClientRect(), { payment: name, amount: s.diff, date: s.open ? today() : s.to }) }, '補記這 ' + fmt(s.diff)))),
      s.l.length ? el('div', { class: 'card gap checks' }, s.l.sort((a, b) => a[F.date].localeCompare(b[F.date])).map(r => { const on = s.c.ok[rowKey(r)] === r[F.amount]; return el('div', { class: 'row check' + (on ? ' on' : '') },
        btn({ class: 'box', role: 'checkbox', 'aria-checked': String(on), 'aria-label': '核對 ' + label(r) + ' ' + fmt(r[F.amount]), onclick: () => put([r], !on) }, el('i', {}, icon('check'))),
        btn({ class: 'what', 'aria-label': '修改 ' + label(r), onclick: ev => { const b = ev.currentTarget.getBoundingClientRect(); openForm(r[F.id], { left: b.left, right: b.right, top: b.top, bottom: b.bottom, row: true }); } }, el('span', { class: 'mid' }, el('span', { class: 't f' }, el('span', {}, label(r)), r[F.terms] > 1 && el('span', { class: 'tag num' }, '第 ' + r[F.term] + '/' + r[F.terms] + ' 期'), r[F.status] === PENDING && el('span', { class: 'tag wait' }, '待補')), el('span', { class: 's num' }, md(r[F.date]))), el('span', { class: 'amt num' + (r[F.amount] < 0 ? ' in' : '') }, r[F.amount] ? fmt(r[F.amount]) : '待填'))); })) : empty('receipt-text', '這一期還沒有帳', '刷了這張卡，記下來就會出現在這裡。'),
      !checkable && el('p', { class: 'hint' }, '對帳紀錄目前只存在這支手機。更新試算表的程式後，會自動存進去。')].filter(Boolean));
    if (typing) bank.focus({ preventScroll: true }); dlg.scrollTop = at;
  };
  body.append(sheetTop(dlg, plain(name), el('span'), err, '關閉'), el('div', { class: 'purse' }, el('div', { class: 'peek' }, tuck(name, 230)), el('div', { class: 'front' }, span, total)), box);
  dlg.paint(); openSheet(dlg, body, render, { left: at.left, right: at.right, top: at.top, bottom: at.bottom, row: true });
}
const dayName = d => Number(d.slice(5, 7)) + ' 月 ' + Number(d.slice(8)) + ' 日　週' + '日一二三四五六'[new Date(d + 'T00:00:00Z').getUTCDay()];
const headline = (total, ...sub) => el('div', { class: 'headline' }, el('p', { class: 'total num', style: '--len:' + fmt(total).length, role: 'img', 'aria-label': fmt(total) }, rolling(fmt(total))), el('p', { class: 'sub num' }, sub.filter(Boolean).join('　')));
const flow = (inc, spent) => inc ? ['收入 ' + fmt(inc), '結餘 ' + fmt(money(inc - spent))] : [];
// 窄螢幕上下排；iPhone Duo 內屏、iPad 這種寬螢幕左右排
const cols = (a, b) => el('div', { class: 'cols' }, el('div', {}, a), el('div', {}, b));
const near = d => d === today() ? '今天' : d === new Date(Date.parse(today() + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10) ? '昨天' : '';
function dayList(l, year) {
  let d = ''; return el('div', { class: 'card lines' }, l.flatMap(r => { const head = r[F.date] !== d; d = r[F.date]; return [head && el('h3', {}, (near(d) ? near(d) + '　' : '') + (year ? d.slice(0, 4) + '/' : '') + Number(d.slice(5, 7)) + '/' + Number(d.slice(8)) + ' 週' + '日一二三四五六'[new Date(d + 'T00:00:00Z').getUTCDay()]), entryRow(r)]; }));
}
function hits(all, q) { const words = q.split(/\s+/); return all.filter(r => { const t = [r[F.note], r[F.category], r[F.payment], r[F.merchant], r[F.amount], fmt(r[F.amount]), r[F.date]].join(' ').toLowerCase(); return words.every(w => t.includes(w)); }).sort((a, b) => b[F.date].localeCompare(a[F.date])); }
// 明細標題列：放大鏡會長成搜尋框，收起來時縮回放大鏡
function listHead(count, paint) {
  if (find === null) return el('div', { class: 'h', id: 'list' }, el('h2', {}, '明細'), only ? btn({ class: 'pill', 'aria-label': '取消只看' + (plain(only[1]) || '還沒選'), onclick: () => { only = null; render(); } }, plain(only[1]) || '還沒選', icon('x')) : count,
    btn({ class: 'pill look', 'aria-label': '搜尋明細', onclick: ev => { const w = ev.currentTarget.getBoundingClientRect(); find = ''; only = null; tick(); render(); const f = $('.finder'), r = f.getBoundingClientRect(); move(f, [{ clipPath: 'inset(0 0 0 ' + (r.width - w.width) + 'px round 22px)' }, { clipPath: 'inset(0 0 0 0 round 22px)' }], 460, SPRING); $('#find').focus({ preventScroll: true }); $('#list').scrollIntoView({ behavior: calm() ? 'auto' : 'smooth' }); } }, icon('search')));
  const box = el('input', { id: 'find', type: 'search', 'aria-label': '搜尋明細', placeholder: '備註、類別、卡片、金額', enterkeyhint: 'search', autocomplete: 'off', value: find, oninput: () => { find = box.value; paint(); }, onkeydown: ev => { if (ev.key === 'Enter') box.blur(); } });
  return el('div', { id: 'list' }, el('div', { class: 'h' }, el('label', { class: 'pill finder' }, icon('search'), box), btn({ class: 'link', onclick: () => { find = null; tick(); render(); pop('.look'); } }, '取消')), el('p', { class: 'found' }, count));
}
function monthView() {
  const all = current(), list = all.filter(r => r[F.month] === month).sort((a, b) => b[F.date].localeCompare(a[F.date]));
  const out = list.filter(r => r[F.kind] === '支出'), inc = sum(list.filter(r => r[F.kind] === '收入')), spent = sum(out), pend = all.filter(r => r[F.status] === PENDING);
  const shown = only ? out.filter(r => r[only[0]] === only[1]) : list, box = el('div', { class: 'entries' });
  // 搜尋時找全部月份；打字只重畫清單，鍵盤不會收起來
  const paint = () => { const q = (find || '').trim().toLowerCase(), l = q ? hits(all, q) : shown; count.textContent = q ? l.length + ' 筆，' + fmt(sum(l.filter(r => r[F.kind] === '支出'))) : l.length + ' 筆'; box.replaceChildren(...(l.length ? [dayList(l.slice(0, 300), !!q), l.length > 300 && el('p', { class: 'hint' }, '只列出最近 300 筆，多打幾個字可以縮小範圍。')].filter(Boolean) : [empty('search', '找不到「' + (find || '').trim() + '」', '可以找備註、類別、卡片、商家或金額。')])); };
  const count = el('span', { class: 'sub num', role: 'status' });
  if (all.length) paint();
  return [headline(spent, '帳單支出', ...flow(inc, spent)), addBtn('big', true), cols([
    notices(problems.length > 0 && notice({ onclick: () => alert('試算表裡有看不懂或不完整的資料，這些可能沒算進統計：\n\n' + problems.slice(0, 15).join('\n')) }, 'circle-alert', '試算表有 ' + problems.length + ' 個問題，點這裡看'),
      pend.length > 0 && notice({ onclick: () => openForm(pend[0][F.id]) }, 'credit-card', pend.length + ' 筆 Apple Pay 還沒選類別，點這裡補')),
    !list.length && empty('receipt-text', '這個月還沒有帳', '按上面的「記一筆」開始。'),
    out.length > 0 && shares(out, (k, n) => { only = only && only[0] === k && only[1] === n ? null : [k, n]; render(); if (only) pop('#list .pill'); if (only) $('#list').scrollIntoView({ behavior: calm() ? 'auto' : 'smooth' }); })
  ], all.length > 0 && (list.length > 0 || find !== null) && [listHead(count, paint), box])];
}
function plansView() {
  const now = today().slice(0, 7), g = {}, rows = current(), split = rows.filter(r => r[F.terms] > 1), fixed = regulars(rows).map(l => ({ l, r: l[l.length - 1], next: nthNext(l, 1) })).sort((a, b) => a.next.date.localeCompare(b.next.date));
  // 還沒到日子的每月固定只在這裡預估，不寫進帳本
  const all = [...split, ...fixed.flatMap(x => [...x.l.filter(every), ...Array.from({ length: 13 }, (_, i) => { const e = nthNext(x.l, i + 1); return nextRows([], e, cardOf(e.payment))[0]; })])];
  for (const r of split) (g[r[F.id]] ||= []).push(r);
  const plans = Object.values(g).map(p => { p.sort((a, b) => a[F.term] - b[F.term]); const left = p.filter(r => r[F.month] > now); return { p, left, cur: p.find(r => r[F.month] === now) || (left.length ? p[0] : p[p.length - 1]) }; })
    .sort((a, b) => (b.left.length > 0) - (a.left.length > 0) || b.p[0][F.date].localeCompare(a.p[0][F.date]));
  const months = Array.from({ length: 12 }, (_, i) => shift(now, i)).map(m => [m, all.filter(r => r[F.month] === m)]).filter(x => x[1].length), later = sum(split.filter(r => r[F.month] > now)), head = (t, more) => el('div', { class: 'h' }, el('h2', {}, t), more && el('span', { class: 'sub num' }, more));
  if (!plans.length && !fixed.length) return [notices(), empty('layers', '還沒有固定支出', '記一筆時，在「分期／固定」選期數，或選「每月固定」給訂閱、會費用。')];
  return [headline(sum(all.filter(r => r[F.month] === now)), '這個月的固定支出', later ? '分期之後還有 ' + fmt(later) : ''), notices(), cols([
    fixed.length > 0 && [head('每月固定', '每月 ' + fmt(sum(fixed.map(x => x.r)))), el('div', { class: 'card' }, fixed.map(({ r, next }) => btn({ class: 'row', onclick: () => openForm(r[F.id]) }, catIcon(r[F.category]), el('span', { class: 'mid' }, el('span', { class: 't' }, label(r)), el('span', { class: 's num' }, '下次 ' + Number(next.date.slice(5, 7)) + '/' + Number(next.date.slice(8)) + '・' + plain(r[F.payment]))), el('span', { class: 'amt num' }, fmt(r[F.amount])))))],
    plans.length > 0 && [fixed.length > 0 && head('分期'), plans.map(x => { const r = x.cur, last = x.p[x.p.length - 1]; return btn({ class: 'card plan', onclick: () => openForm(r[F.id]) },
      el('span', { class: 'row' }, catIcon(r[F.category]), el('span', { class: 'mid' }, el('span', { class: 't f' }, el('span', {}, label(r)), el('span', { class: 'tag num' }, '第 ' + r[F.term] + '/' + r[F.terms] + ' 期')), el('span', { class: 's' }, plain(r[F.payment]))), el('span', { class: 'amt num' }, fmt(r[F.amount]))),
      el('span', { class: 'track', 'aria-hidden': 'true' }, Array.from({ length: r[F.terms] }, (_, i) => el('i', { class: i < r[F.term] ? 'on' : '' }))),
      el('span', { class: 'foot num' }, el('span', {}, '到 ' + monthName(last[F.month])), el('span', {}, x.left.length ? '之後還有 ' + fmt(sum(x.left)) : '最後一期'))); })]].filter(Boolean),
    months.length > 0 && [head('每月要繳'), el('div', { class: 'card' }, months.map(([m, l]) => btn({ class: 'row', onclick: () => { month = m; go('month'); } }, el('span', { class: 'mid' }, el('span', { class: 't' }, monthName(m)), el('span', { class: 's num' }, l.map(r => label(r) + (r[F.terms] > 1 ? ' ' + r[F.term] + '/' + r[F.terms] : '')).join('、'))), el('span', { class: 'amt num' }, fmt(sum(l))), icon('chevron-right', 'chev')))),
      fixed.length > 0 && el('p', { class: 'hint' }, '每月固定的先照上次金額估，到扣款日才會自動記進帳單。')])];
}
function yearView() {
  const y = month.slice(0, 4), list = current().filter(r => r[F.month].startsWith(y)), out = list.filter(r => r[F.kind] === '支出'), inc = list.filter(r => r[F.kind] === '收入');
  if (!list.length) return [headline(0, '全年支出'), notices(), empty('chart-no-axes-column', '這一年還沒有帳', '用右上角的箭頭看其他年份。')];
  const byMonth = Array.from({ length: 12 }, (_, i) => { const m = y + '-' + String(i + 1).padStart(2, '0'); return [m, sum(out.filter(r => r[F.month] === m))]; }), top = Math.max(1, ...byMonth.map(x => x[1])), now = today().slice(0, 7);
  const used = list.map(r => r[F.month]).sort(), ms = byMonth.map(x => x[0]).filter(m => m >= used[0] && m <= used[used.length - 1]), card = split === 'card';
  return [headline(sum(out), '全年支出', ...flow(sum(inc), sum(out))), notices(), cols([
    out.length > 0 && el('div', { class: 'card chart' }, byMonth.map(([m, v]) => btn({ class: m === now ? 'now' : '', 'aria-label': Number(m.slice(5)) + ' 月 ' + fmt(v), onclick: () => { month = m; go('month'); } }, el('i', { style: '--v:' + Math.max(0, v / top) }), el('span', { class: 'num' }, Number(m.slice(5))))))],
    [out.length > 0 && el('div', { class: 'card trends' }, el('div', { class: 'pad' }, seg([['card', '各卡'], ['cat', '類別']], split, k => { split = k; opened = ''; render(); })), trends(out, card ? F.payment : F.category, ms)),
      inc.length > 0 && [el('div', { class: 'h' }, el('h2', {}, '收入')), el('div', { class: 'card trends' }, trends(inc, F.category, ms))]].filter(Boolean))];
}
// 一列一張卡或一個類別：小長條看趨勢（各列用自己的比例），點開列出每個月的金額，再點月份就看那個月的明細
let opened = '';
const whole = n => fmt(Math.round(n));
function trends(l, key, ms) {
  const now = today().slice(0, 7), pay = key === F.payment, all = sum(l), names = [...new Set(l.map(r => r[key]))].map(n => { const mine = l.filter(r => r[key] === n); return [n, sum(mine), ms.map(m => sum(mine.filter(r => r[F.month] === m)))]; }).sort((a, b) => b[1] - a[1]);
  return names.flatMap(([n, total, by]) => {
    const id = key + n + l[0][F.kind], on = opened === id, top = Math.max(1, ...by), part = v => Math.max(0, v / top * 100) + '%', name = plain(n) || '還沒選';
    return [btn({ class: 'row', 'aria-expanded': String(on), 'aria-label': name + '，全年 ' + whole(total) + '，' + (on ? '收起' : '看每個月'), onclick: () => { opened = on ? '' : id; tick(); render(); if (!on) move($('.months'), [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], 320); } },
      pay ? payIcon(n) : catIcon(n), el('span', { class: 'mid' }, el('span', { class: 't' }, name), el('span', { class: 'bars', 'aria-hidden': 'true' }, by.map((v, i) => el('i', { class: ms[i] === now ? 'now' : '', style: 'height:' + part(v) })))),
      el('span', { class: 'sums num' }, el('b', {}, whole(total)), el('span', {}, all > 0 && total > 0 ? (total / all < .01 ? '<1' : Math.round(total / all * 100)) + '%' : '')), icon('chevron-right', 'chev')),
    on && el('div', { class: 'months' }, ms.map((m, i) => btn({ disabled: !l.some(r => r[key] === n && r[F.month] === m), 'aria-label': Number(m.slice(5)) + ' 月 ' + whole(by[i]) + '，看明細', onclick: () => { month = m; go('month'); if (l[0][F.kind] === '支出') { split = pay ? 'card' : 'cat'; only = [key, n]; render(); } } }, el('span', { class: 'num' }, Number(m.slice(5)) + ' 月'), el('span', { class: 'lane' }, el('i', { class: m === now ? 'now' : '', style: 'width:' + part(by[i]) })), el('span', { class: 'num' }, by[i] ? whole(by[i]) : '–'))))];
  }).filter(Boolean);
}

// ---- 設定 ----
function connectBox(done) {
  const box = el('textarea', { id: 'code', 'aria-label': '連線碼', placeholder: 'https://script.google.com/…/exec#密鑰', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }), err = el('p', { class: 'err', role: 'alert' });
  const connect = async () => {
    const m = /^(https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec|http:\/\/localhost:\d+\/exec)#(\w{32,})$/.exec(box.value.replace(/\s/g, ''));
    if (!m) { err.textContent = '連線碼不完整，請整段複製再貼一次。'; return; }
    if (busy) { err.textContent = '正在同步，請過幾秒再按一次。'; return; }
    const to = { url: m[1], token: m[2] }; busy = true; err.textContent = '連線中…';
    try { const r = await call({ action: 'sync' }, to); if (!r.ok) throw new Error(r.error);
      if (queue.length && book && r.book !== book) throw new Error('還有 ' + queue.length + ' 筆沒送到原本的試算表，先同步完或匯出備份並處理掉，才能換另一本。');
      if (book && r.book !== book) setChecks({});
      book = r.book; store.set('book', book); conn = to; store.set('conn', conn); takeSync(r); busy = false; if (done) done(); go('month'); toast('已連線，' + rows.length + ' 列'); if (queue.length) sync(); }
    catch (e) { busy = false; err.textContent = e instanceof TypeError || e instanceof SyntaxError || e.name === 'AbortError' ? '連不上，請檢查網路和連線碼。' : e.message; }
  };
  return [box, err, btn({ class: 'main wide', onclick: connect }, '連線')];
}
const welcomeView = () => [el('div', { class: 'welcome' }, el('img', { src: 'icon-180.png', alt: '', width: 88, height: 88 }), el('h1', {}, '連接你的試算表'), el('p', { class: 'sub' }, '貼上連線碼。帳只存在你自己的 Google 試算表。'), ...connectBox())];
const catGrid = (list, on, pick, add) => el('div', { class: 'chips cats' }, list.map(n => btn({ class: 'chip cat', 'aria-pressed': String(on === n), onclick: () => pick(n) }, catIcon(n, 'big'), el('span', {}, plain(n)))), btn({ class: 'chip cat new', onclick: add }, el('span', { class: 'ic big' }, icon('plus')), el('span', {}, '新增')));
// 設定頁平常只有四列，點開哪列才看裡面；一次只開一列
let unfolded = '';
function setupView() {
  const last = store.get('last', 0), chev = () => icon('chevron-right', 'chev'), dlg = $('#conf');
  const line = (mark, t, sub, onclick, more) => btn({ class: 'row', onclick }, mark, el('span', { class: 'mid' }, el('span', { class: 't' }, t), sub && el('span', { class: 's' }, sub)), more);
  const fold = (id, mark, t, sub, body) => { const on = unfolded === id; return [
    btn({ class: 'row fold', 'aria-expanded': String(on), onclick: () => { unfolded = on ? '' : id; tick(); render(); if (!on) move($('.inside'), [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], 320); } }, mark, el('span', { class: 'mid' }, el('span', { class: 't' }, t), el('span', { class: 's' }, sub)), chev()),
    on && el('div', { class: 'inside' }, body())]; };
  const cats = (k, l, i) => fold(k, sq(i), '修改' + k + '類別', l.length + ' 個', () => el('div', { class: 'pad' }, catGrid(l, null, n => openConf(k, { name: n }), () => openConf(k))));
  return [el('p', { class: 'intro' }, '帳都在你自己的 Google 試算表裡'), notices(), cols([
    el('div', { class: 'card' },
      fold('sync', sq('refresh-cw'), '同步與備份', last ? '上次同步 ' + new Date(last).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '還沒同步過', () => [
        line(sq('refresh-cw'), '立即同步', '', () => sync(true)),
        line(sq('share'), '匯出備份', 'CSV，' + current().length + ' 列' + (queue.length ? '，含 ' + queue.length + ' 筆待送' : ''), exportCsv),
        line(sq('link'), '更換連線', '', () => openSheet(dlg, el('div', { class: 'form' }, sheetTop(dlg, '更換連線', el('span')), ...connectBox(() => closeSheet(dlg)))), chev())]),
      fold('card', sq('credit-card'), '修改付款方式', config.cards.length + ' 個', () => [config.cards.map(c => line(payIcon(c.name), plain(c.name), closeText(c.close, c.early), () => openConf('card', c), chev())), btn({ class: 'row link', onclick: () => openConf('card') }, el('span', { class: 'lead' }, icon('plus')), '新增信用卡或付款方式')]))],
    el('div', { class: 'card' }, cats('支出', config.expense, 'tag'), cats('收入', config.income, 'banknote')))];
}
// 結帳日規則用白話講
function closeText(d, early) {
  if (!d) return '照日期算當月';
  if (early) return d === 1 ? '整個月都算當月' : d + ' 號起算當月，1～' + (d - 1) + ' 號算上個月';
  return d === 31 ? '整個月都算當月' : '1～' + d + ' 號算當月，' + (d + 1) + ' 號起算下個月';
}
// 新增或修改卡片、類別。list：card／支出／收入；old：要改的那個；done(name)：新增成功後
function openConf(list, old, done, wallet) {
  const dlg = $('#conf'), isCard = list === 'card', what = isCard ? '付款方式' : list + '類別', edit = !!old;
  const name = el('input', { 'aria-label': '名稱', maxlength: 30, placeholder: isCard ? '例如 國泰CUBE卡' : '例如 🐶 寵物', value: edit ? plain(old.name) : '', disabled: edit, autocomplete: 'off' });
  const wal = el('input', { 'aria-label': 'Apple Pay 卡名', maxlength: 60, placeholder: '沒有就空白', value: edit ? old.wallet : wallet || '', autocomplete: 'off' });
  const day = el('input', { 'aria-label': '結帳日', inputmode: 'numeric', maxlength: 2, placeholder: '沒有就空白', value: edit && old.close ? old.close : '', autocomplete: 'off', oninput: () => draw() });
  let pick = edit && isCard ? store.get('faces', {})[old.name] : undefined, t = 0; const look = el('div');
  function showFace() {
    const l = findFaces(plain(name.value), wal.value), auto = autoFace(plain(name.value), wal.value), now = pick === undefined ? auto : FACE_LIST.find(f => f[2] === pick) || null;
    const opts = [...new Set([now, auto, ...l.map(x => x[1])].filter(Boolean))].slice(0, 14), title = now ? now[1].split('|')[0] : opts.length ? '下面挑一張像的' : name.value.trim() ? '目錄裡沒有這張卡，先用底色' : '打卡名就會自動找卡面', color = (edit && faceOf(old.name)) || FACES[config.cards.filter(c => c.close).length % FACES.length];
    look.replaceChildren(el('div', { class: 'facebox' }, cardArt(now, color, 126, 'big'), el('p', { class: 'sub', role: 'status' }, title)), ...(opts.length > 1 || opts.length && !now || pick === '' ? [el('div', { class: 'faces' }, opts.map(f => btn({ 'aria-pressed': String(f === now), 'aria-label': f[1].split('|')[0], onclick: () => { pick = f === auto ? undefined : f[2]; tick(); showFace(); } }, cardArt(f, color, 44))), btn({ class: 'none', 'aria-pressed': String(!now), onclick: () => { pick = ''; tick(); showFace(); } }, '不用')) ] : []));
  }
  if (isCard) for (const n of [name, wal]) n.addEventListener('input', () => { clearTimeout(t); t = setTimeout(showFace, 250); });
  let mode = edit && old.close ? (old.early ? 'a' : 'c') : ''; const ways = d => [['a', d, true], d > 1 && ['b', d - 1, false], ['c', d, false]].filter(Boolean), chosen = () => ways(close()).find(w => w[0] === mode); const rule = el('div'), err = el('p', { class: 'err', role: 'alert' });
  const close = () => /^([1-9]|[12]\d|3[01])$/.test(day.value.trim()) ? Number(day.value) : 0;
  function draw() { const d = close(); rule.replaceChildren(...(d ? [el('h3', {}, d + ' 號前後刷的，算哪個月的帳？'), el('div', { class: 'card' }, ways(d).map(([m, n, early]) => el('button', { type: 'button', class: 'row pick', 'aria-pressed': String(mode === m), onclick: () => { mode = m; err.textContent = ''; draw(); } }, el('span', { class: 'mid' }, closeText(n, early)), icon('check', 'tick'))))] : [])); }
  async function send(op) {
    err.textContent = '';
    const item = { name: edit ? old.name : withIcon(name.value, isCard ? '💳' : '🏷️ ') };
    if (op !== 'remove') {
      if (!plain(item.name)) { err.textContent = '請輸入名稱。'; return; }
      if (isCard) {
        if (day.value.trim() && !close()) { err.textContent = '結帳日要在 1 到 31 之間。'; return; }
        if (close() && !chosen()) { err.textContent = '請選上面哪一種算法。'; return; }
        const way = close() ? chosen() : ['', 0, false]; Object.assign(item, { wallet: cleanText(wal.value, 60), close: way[1], early: way[2] }); // 結帳日當天算下一期＝前一天為界
      }
    } else if (current().some(r => isCard ? r[F.payment] === old.name : r[F.kind] === list && r[F.category] === old.name)) { err.textContent = '已經有帳用到「' + plain(old.name) + '」，不能刪除。'; return; }
    else if (!confirm('刪除「' + plain(old.name) + '」？')) return;
    buttons.forEach(b => { b.disabled = true; }); err.textContent = '寫入試算表中…';
    try {
      while (busy) await new Promise(r => setTimeout(r, 200)); // 等進行中的同步結束，免得舊設定蓋回來
      busy = true; let r;
      try { r = await call({ action: 'config', op, list, item }); } finally { busy = false; }
      if (!r.ok) throw new Error(r.error === '不認得的動作' ? '試算表端的程式還是舊版，要先更新才能用這個功能。' : r.error);
      if (isCard) { const m = store.get('faces', {}), k = r.name || item.name; delete m[k]; if (op !== 'remove' && pick !== undefined) m[k] = pick; try { store.set('faces', m); } catch { /* 只影響卡面 */ } }
      config = r.config; version = ''; store.set('config', config); store.set('version', '');
      closeSheet(dlg); if (!$('#sheet').open) render(); toast(op === 'remove' ? '已刪除' : edit ? '已修改' : '已新增「' + plain(item.name) + '」'); if (done) done(item.name); sync();
    } catch (e) { buttons.forEach(b => { b.disabled = false; }); err.textContent = e instanceof TypeError || e instanceof SyntaxError || e.name === 'AbortError' ? '連不上試算表。新增設定需要網路，請稍後再按一次。' : e.message; }
  }
  const ok = !edit || isCard ? btn({ class: 'main', onclick: () => send(edit ? 'edit' : 'add') }, edit ? '儲存' : '新增') : el('span');
  const del = edit && btn({ class: 'row remove', onclick: () => send('remove') }, '刪除'), buttons = [ok, del].filter(b => b && b.tagName === 'BUTTON');
  openSheet(dlg, el('div', { class: 'form' }, sheetTop(dlg, (edit ? '' : '新增') + what, ok, err),
    isCard && look, !isCard && edit && el('div', { class: 'hero' }, catIcon(old.name, 'huge')),
    el('div', { class: 'card' }, el('label', { class: 'field' }, '名稱', name), isCard && el('label', { class: 'field' }, 'Apple Pay 卡名', wal), isCard && el('label', { class: 'field' }, '結帳日', day)),
    isCard && el('p', { class: 'hint' }, 'Apple Pay 卡名要和「錢包」裡顯示的完全一樣，刷卡才會自動認得。現金、轉帳這類不用填結帳日。'), !isCard && !edit && el('p', { class: 'hint' }, '常見的類別會自動配圖示。想用自己的，就在名稱前加一個表情符號。'), rule,
    edit && el('p', { class: 'hint' }, '名稱不能改，因為之前的帳是用這個名稱記的。' + (isCard ? '改結帳日只影響之後記的帳。' : '')), del && el('div', { class: 'card' }, del)));
  draw(); if (isCard) showFace(); if (!edit) name.focus();
}
async function exportCsv() {
  const head = ['編號', '期次', '總期數', '收支', '日期', '帳單月份', '金額', '類別', '備註', '付款方式', '商家', '總額', '狀態', '來源'];
  const csv = '\uFEFF' + [head, ...current().map(r => r.slice(0, 14))].map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  const file = new File([csv], '記帳_' + today() + '.csv', { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); } catch { /* 使用者取消 */ } return; }
  const a = el('a', { href: URL.createObjectURL(file), download: file.name }); a.click(); URL.revokeObjectURL(a.href);
}

// ---- 記一筆／修改 ----
// 「120+65」這種也看得懂；看不懂回傳 null，不用猜的
function calc(t) {
  const s = String(t).replace(/[\s$]/g, '').replace(/[−–]/g, '-').replace(/＋/g, '+').replace(/[+-]$/, ''), part = s.match(/[+-]?[^+-]+/g); if (!part || part.join('') !== s) return null;
  let n = 0; for (const x of part) { const v = parseAmount(x.replace(/^\+/, '')); if (v === null) return null; n += v; } return money(n);
}
// 最近四個月記過兩次以上的，常記的排前面；卡片用最近一次的
function habits() {
  const from = new Date(Date.parse(today() + 'T00:00:00Z') - 120 * 864e5).toISOString().slice(0, 10), g = {};
  for (const r of current()) if (r[F.kind] === '支出' && r[F.terms] === 1 && r[F.amount] > 0 && r[F.date] >= from && r[F.status] !== PENDING && !every(r) && r[F.source] !== '每月' && config.expense.includes(r[F.category]) && cardOf(r[F.payment])) (g[r[F.note] + '|' + r[F.category]] ||= []).push(r);
  return Object.values(g).filter(l => l.length > 1).sort((a, b) => b.length - a.length).slice(0, 8).map(l => l.sort((a, b) => a[F.date].localeCompare(b[F.date])).pop());
}
function openForm(id, origin, preset) {
  if (!conn || !config) { toast('先連接試算表'); return; }
  const g = id ? groupOf(current(), id) : [], f = g[0], queued = id && queue.find(q => q.id === id && q.op === 'save');
  const partial = !!f && f[F.source] === '匯入' && g.length !== f[F.terms];
  const e = f ? { id, kind: f[F.kind], amount: f[F.total], date: f[F.date], payment: f[F.payment], category: f[F.category], note: f[F.note], merchant: f[F.merchant], terms: f[F.terms], source: f[F.source], month: partial ? f[F.month] : shift(f[F.month], 1 - f[F.term]) } // 缺了前幾期也要推回第 1 期的月份
    : { id: 'a' + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), ''), kind: '支出', amount: 0, date: today(), payment: store.get('card', ''), category: '', note: '', merchant: '', terms: 1, source: 'App', month: '', ...preset };
  const auto = () => billingMonth(e.date, e.kind === '收入' ? null : cardOf(e.payment));
  if (e.month === auto() || (f && f[F.kind] === '支出' && !f[F.payment])) e.month = '';
  const bases = basesOf(e.id);
  const unknown = f && f[F.status] === PENDING && !f[F.payment] ? /（卡片：(.+)）$/.exec(e.note) : null; // Apple Pay 用了還沒設定的卡
  if (unknown) { e.note = e.note.slice(0, unknown.index); const hit = config.cards.find(c => c.wallet === unknown[1]); if (hit) { e.payment = hit.name; e.month = ''; } }
  e.note = bare(e.note);
  // 每月固定：開或關都記在這一串的最後一筆
  const line = f && f[F.terms] === 1 && f[F.kind] === '支出' ? seriesOf(current(), e.id) : [], tail = line[line.length - 1], isTail = !tail || tail[F.id] === e.id, was = !!tail && tail[F.status] !== PENDING && every(tail); let fixed = was;
  const catchUp = v => fixed ? dues(isTail ? [...line.slice(0, -1), nextRows([], { ...e, amount: v }, cardOf(e.payment))[0]] : line) : [];
  let refund = e.amount < 0, custom = ![1, 3, 6, 12, 24].includes(e.terms), more = !!f;
  const dlg = $('#sheet'), body = el('div', { class: 'form' }); dlg.setAttribute('aria-label', f ? '修改' : '記一筆');
  const amount = el('input', { inputmode: 'none', 'aria-label': '金額', placeholder: '0', autocomplete: 'off', value: e.amount ? String(Math.abs(e.amount)) : '', disabled: partial, oninput: () => { summary(); fit(); } });
  const fit = () => { const n = Math.max(1, amount.value.length), room = amount.parentElement.clientWidth - 78 - eq.offsetWidth; amount.style.width = n + .4 + 'ch'; amount.style.fontSize = room > 0 ? 'min(3.4rem, ' + Math.max(18, room / n / .62) + 'px)' : ''; }; // 算式越長字越小，不會被切掉
  const note = el('input', { 'aria-label': '備註', placeholder: '例如 午餐', maxlength: 190, value: e.note, enterkeyhint: 'done' });
  const date = el('input', { type: 'date', 'aria-label': '日期', value: e.date, disabled: partial, onchange: () => { if (date.value) { e.date = date.value; e.month = ''; draw(); } } });
  const err = el('p', { class: 'err', role: 'alert' }), info = el('p', { class: 'hint num', 'aria-live': 'polite' }), rest = el('div');
  const value = () => { const n = calc(amount.value); return n ? money(Math.abs(n) * ((refund || n < 0) && e.kind === '支出' ? -1 : 1)) : 0; };
  const add = (list, key, wallet) => openConf(list, null, n => { e[key] = n; if (key === 'payment') e.month = ''; draw(); }, wallet);
  // 整列都可以點，打開的是 iPhone 內建的選單；看得到的圖示和名稱畫在底下
  const choose = (label, key, list, text, make, off) => {
    const now = e[key], names = now && !list.includes(now) ? [...list, now] : list;
    const sel = el('select', { 'aria-label': label, disabled: off, onchange: () => { if (sel.value === '+') { draw(); make(); return; } e[key] = sel.value; if (key === 'payment') e.month = ''; tick(); draw(); if (key === 'payment') move(purse.querySelector('.tuck'), [{ transform: 'translateY(100%)' }, { transform: 'none' }], 620, SPRING); else move(rest.querySelector('.choose .ic'), [{ scale: .8 }, { scale: 1 }], 560, SPRING); } },
      !now && el('option', { value: '', selected: true, disabled: true }, '請選擇'), names.map(n => el('option', { value: n, selected: n === now }, text(n))), !off && el('option', { value: '+' }, '＋ 新增' + label));
    const shown = el('span', { class: 'pic' + (now ? '' : ' none') }, now ? plain(now) : key === 'payment' ? '選付款方式' : '請選擇');
    return key === 'payment' ? el('label', { class: 'choose', 'data-key': key }, el('span', { class: 'peek', 'aria-hidden': 'true' }, now ? tuck(now, 230) : el('span', { class: 'art tuck blank' }, icon('plus'))), el('span', { class: 'front who', 'aria-hidden': 'true' }, shown, !off && el('span', { class: 'swap' }, now ? '換一張' : '選擇', icon('chevron-right'))), sel)
      : el('label', { class: 'tile choose', 'data-key': key }, now ? catIcon(now) : el('span', { class: 'ic', 'aria-hidden': 'true' }, icon('tag')), el('span', { class: 'mid', 'aria-hidden': 'true' }, el('small', {}, label), shown), sel);
  };
  function summary() {
    const v = value(); eq.textContent = v && /\d\s*[+−-]/.test(amount.value) ? '＝ ' + fmt(v) : '';
    if (partial) { info.textContent = '這是搬過來的分期，只有第 ' + f[F.term] + '～' + g[g.length - 1][F.term] + ' 期，只能改類別和備註。'; return; }
    if (!v) { info.textContent = ''; return; }
    const ask = (!f || f[F.status] === PENDING) && e.kind === '支出' && !fixed && e.terms === 1 && v >= config.threshold ? '滿 ' + fmt(config.threshold) + '，有分期就在' + (more ? '上面' : '「更多」') + '選期數。' : '';
    const x = expandEntry({ ...e, amount: v }, cardOf(e.payment)), a = x[0], b = x[x.length - 1], due = catchUp(v);
    info.textContent = ask + (e.terms > 1 ? '第 1 期 ' + fmt(a.amount) + (a.amount !== b.amount ? '，之後每期 ' + fmt(b.amount) : '，每期相同') + '，' + monthName(a.month) + '～' + monthName(b.month) : '算入 ' + monthName(a.month) + (e.kind === '收入' ? '' : '帳單')) + (fixed ? '。之後每月 ' + Number((isTail ? e.date : tail[F.date]).slice(8)) + ' 號自動記一筆' + (due.length ? '，並補記 ' + due.map(d => Number(d.date.slice(5, 7)) + '/' + Number(d.date.slice(8))).join('、') : '') + '。' : was ? '。之後不再自動記。' : '');
  }
  function draw() {
    const inc = e.kind === '收入', base = auto();
    kind.replaceChildren(seg([['支出', '支出'], ['收入', '收入']], e.kind, k => { if (e.kind !== k) { e.kind = k; e.category = ''; e.month = ''; e.terms = 1; custom = fixed = false; draw(); } }, partial));
    const opts = [...new Set([shift(base, -2), shift(base, -1), base, shift(base, 1), shift(base, 2), e.month || base])].sort();
    const sel = el('select', { 'aria-label': '帳單月份', onchange: () => { e.month = sel.value === base ? '' : sel.value; summary(); } }, opts.map(m => el('option', { value: m, selected: m === (e.month || base) }, monthName(m) + (m === base ? '・自動' : ''))));
    const terms = el('select', { 'aria-label': '分期', onchange: () => { custom = terms.value === 'x'; fixed = terms.value === 'm'; e.terms = custom ? (e.terms > 1 ? e.terms : 2) : Number(terms.value) || 1; draw(); } }, [['1', '一次付清'], ['m', '每月固定'], ...[3, 6, 12, 24].map(n => [String(n), n + ' 期']), ['x', '自訂']].map(([v, t]) => el('option', { value: v, selected: custom ? v === 'x' : fixed ? v === 'm' : v === String(e.terms) }, t)));
    const many = custom && el('input', { type: 'number', 'aria-label': '期數', inputmode: 'numeric', min: 2, max: 60, value: e.terms, oninput: ev => { e.terms = Number(ev.target.value) || 0; if (Number.isInteger(e.terms) && e.terms > 0 && e.terms <= 60) summary(); } });
    const back = el('input', { type: 'checkbox', switch: true, role: 'switch', 'aria-label': '退款', onchange: () => { refund = back.checked; summary(); } }); back.checked = refund;
    pay.replaceChildren(...(inc ? [] : [choose('付款方式', 'payment', config.cards.map(c => c.name), plain, () => add('card', 'payment'), partial)]));
    rest.replaceChildren(...[
      unknown && !e.payment && !config.cards.some(c => c.wallet === unknown[1]) && el('div', { class: 'card notices' }, btn({ class: 'row notice', onclick: () => add('card', 'payment', unknown[1]) }, icon('credit-card', 'lead'), el('span', { class: 'mid' }, el('span', { class: 't' }, '新增這張卡'), el('span', { class: 's' }, '還沒設定：' + unknown[1])), icon('chevron-right', 'chev'))),
      el('div', { class: 'tiles' }, choose('類別', 'category', inc ? config.income : config.expense, n => n, () => add(e.kind, 'category')), el('label', { class: 'tile' }, el('span', { class: 'mid' }, el('small', {}, '備註'), note))),
      !more && el('div', { class: 'card gap' }, btn({ class: 'field more', onclick: () => { more = true; keys.hidden = true; tick(); draw(); move(rest.querySelector('.extra'), [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], 320); } }, el('span', { class: 'mid t' }, (e.date === today() ? '今天' : md(e.date)) + (inc ? '' : '，' + (fixed ? '每月固定' : e.terms > 1 ? e.terms + ' 期' : '一次付清')) + (refund && !inc ? '，退款' : '')), el('span', { class: 'sub' }, '更多'), icon('chevron-right', 'chev'))),
      more && el('div', { class: 'card gap extra' }, el('label', { class: 'field' }, '日期', date), !inc && !partial && el('label', { class: 'field pop' }, '分期／固定', terms), many && el('label', { class: 'field' }, '期數', many), !partial && el('label', { class: 'field pop' }, e.terms > 1 ? '第 1 期算入' : '算入', sel), !inc && !partial && el('label', { class: 'field' }, '退款', back)),
      info].filter(Boolean));
    paintChips(); summary();
  }
  const pay = el('div'), kind = el('div', { class: 'kinds' }), eq = el('p', { class: 'eq num', 'aria-live': 'polite' }), purse = el('div', { class: 'purse' }, pay, el('label', { class: 'money front' }, el('span', {}, '$'), amount, eq));
  // 常記的：點一下帶入類別、卡片、備註
  const often = f || preset ? [] : habits(), chips = el('div', { class: 'habits' });
  const paintChips = () => chips.replaceChildren(...(e.kind === '支出' ? often : []).map(r => btn({ class: 'habit', 'aria-pressed': String(e.category === r[F.category] && note.value === r[F.note]), onclick: () => { e.category = r[F.category]; e.payment = r[F.payment]; e.month = ''; note.value = r[F.note]; tick(); draw(); } }, catIcon(r[F.category]), label(r))));
  // 數字鍵盤：只有打金額時出現；打備註時讓給 iPhone 的鍵盤
  const press = k => {
    let t = amount.value.replace(/−/g, '-'); const last = t.split(/[+-]/).pop();
    if (k === '<') t = t.slice(0, -1); else if (k === '+' || k === '-') { if (!t) return; t = t.replace(/[+-]$/, '') + k; } else if (k === '.') { if (last.includes('.')) return; t += last ? '.' : '0.'; }
    else if (/\.\d\d$/.test(last) || last.replace(/\D/g, '').length > 8) return; else t = last === '0' ? t.slice(0, -1) + k : t + k;
    amount.value = t.replace(/-/g, '−'); err.textContent = ''; tick(); summary(); fit();
  };
  const key = (k, face, name) => btn({ 'aria-label': name, class: name ? 'op' : '', onclick: () => press(k) }, face || k);
  const keys = el('div', { class: 'keys', hidden: !!f, onpointerdown: ev => ev.preventDefault() }, key('7'), key('8'), key('9'), key('<', icon('delete'), '刪除一個數字'), key('4'), key('5'), key('6'), key('-', icon('minus'), '減'), key('1'), key('2'), key('3'), key('+', icon('plus'), '加'), key('.'), key('0'), btn({ class: 'main', onclick: () => save() }, f ? '儲存' : '記下來'));
  body.addEventListener('focusin', ev => { if (ev.target === amount) keys.hidden = false; else if (ev.target.matches('input:not([type=checkbox]):not([type=date])')) keys.hidden = true; });
  const close = () => closeSheet(dlg);
  const mark = (r, on) => enqueue({ op: 'save', id: r[F.id], entry: { ...toEntry(r), note: bare(r[F.note]) + (on ? EVERY : '') }, bases: basesOf(r[F.id]) });
  const save = () => {
    const v = value(), bad = !v ? (amount.value.trim() ? '金額看不懂，請只打數字，例如 1234 或 120+65。' : '請輸入金額。') : e.kind === '支出' && !cardOf(e.payment) ? '請選付款方式。' : !e.category ? '請選類別。' : !Number.isInteger(e.terms) || e.terms < 1 || e.terms > 60 ? '期數要在 1 到 60 之間。' : '';
    if (bad) { err.textContent = bad; return; }
    const due = was && isTail ? [] : catchUp(v), text = bare(cleanText(note.value)); if (fixed && !was && due.length && !confirm('從 ' + e.date.slice(5).replace('-', '/') + ' 到今天，還會補記 ' + due.length + ' 筆「' + (text || plain(e.category)) + '」。之前已經自己記過的話會重複，要繼續嗎？')) return;
    const entry = { ...e, amount: v, note: text + ((isTail ? fixed : every(f)) ? EVERY : ''), payment: e.kind === '收入' ? '' : e.payment, status: '', month: partial ? f[F.month] : e.month || auto() };
    try { if (!isTail && fixed !== was) mark(tail, fixed); enqueue({ op: 'save', id: e.id, entry, bases }); } catch { err.textContent = '手機存不進去，這筆還沒記。請清出一些空間再試。'; return; }
    try { if (!f && e.kind === '支出') store.set('card', e.payment); } catch { /* 只是記住上次用的卡，存不了沒關係 */ }
    fresh = { id: e.id, at: Date.now() + 250 }; tick();
    if (!f) month = entry.month; if (!f && tab !== 'month') tab = 'month';
    close(); render(); toast((f ? '修改' : fmt(v)) + ' 已存在手機，正在寫入試算表…'); sync();
  };
  const del = () => { if (!confirm(e.terms > 1 ? '刪除這筆分期的全部期數？' : was && isTail ? '刪除這筆？之後也不會再自動記。' : '刪除這筆？')) return; const prev = isTail && line[line.length - 2]; try { if (prev && every(prev)) mark(prev, false); enqueue({ op: 'delete', id: e.id, bases }); } catch { err.textContent = '手機存不進去，還沒刪除。'; return; } close(); render(); toast('正在從試算表刪除…'); sync(); };
  body.append(sheetTop(dlg, kind, btn({ class: 'main', onclick: save }, f ? '儲存' : '記下來'), err), purse, chips, rest);
  if (f) body.append(el('div', { class: 'card gap' }, btn({ class: 'row remove', onclick: del }, e.terms > 1 ? '刪除這筆分期' : '刪除這筆')));
  body.append(keys);
  if (queued && queued.err) body.insertBefore(el('div', { class: 'card notices' }, el('div', { class: 'row notice' }, icon('circle-alert', 'lead'), el('span', { class: 'mid' }, queued.err)), btn({ class: 'row remove', onclick: () => { if (!confirm('放棄這次沒送出去的內容？')) return; setQueue(all => all.filter(x => x.id !== id)); close(); render(); sync(); } }, '放棄這次修改')), purse);
  openSheet(dlg, body, render, origin); fit(); draw(); if (!f) amount.focus();
}

// 同一時間只讓一個分頁運作，免得兩邊互相蓋掉待送的帳
function takeOver(steal, tries = 5) {
  if (!navigator.locks) { render(); sync(); return; }
  navigator.locks.request('ledger', steal ? { steal: true } : { ifAvailable: true }, lock => {
    if (!lock && tries) { setTimeout(takeOver, 300, false, tries - 1); return undefined; } // 剛重新整理時，舊頁面可能還沒放手
    off = !lock; if (lock) load();
    render(); if (!lock) return undefined;
    sync(); return new Promise(() => {});
  }).catch(() => { off = true; for (const d of ['#sheet', '#bill']) if ($(d).open) $(d).close(); render(); });
}
takeOver(false);
addEventListener('online', () => sync());
setInterval(() => { if ((queue.length || unsent().length) && !document.hidden) sync(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { came = Date.now(); if (!$('#sheet').open) refresh(); sync(); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
