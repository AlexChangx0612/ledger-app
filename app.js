'use strict';
const PENDING = '待補';
// 欄位順序與試算表「明細」相同
const F = { id: 0, term: 1, terms: 2, kind: 3, date: 4, month: 5, amount: 6, category: 7, note: 8, payment: 9, merchant: 10, total: 11, status: 12, source: 13 };
const $ = s => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ledger.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('ledger.' + k, JSON.stringify(v)); }
};
let conn, rows, config, version, queue, problems, book;
function load() { conn = store.get('conn', null); rows = store.get('rows', []); config = store.get('config', null); version = store.get('version', ''); queue = store.get('queue', []); problems = store.get('problems', []); book = store.get('book', ''); }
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
  n.append(...kids.flat().filter(x => x !== null && x !== undefined && x !== false));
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
  setRows(r.rows); config = r.config; problems = r.problems; version = r.version;
  store.set('config', config); store.set('problems', problems); store.set('version', version);
}
async function sync(loud) {
  if (!conn || off) return;
  if (busy) { again = again || !!loud; return; } // 正在同步時按的，結束後再跑一次
  busy = true; status = '同步中…'; paintStatus();
  const todo = queue.slice(), seen = new Set(todo.map(q => q.stamp)); let failed = false, wrote = 0;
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
        if (q.op === 'delete' && r.code === 'conflict') { alert(r.error + '。請看過新的內容再決定。'); return []; }
        return [{ ...x, err: (r.error || '試算表寫入的內容和這筆不同') + (r.code === 'conflict' ? '。要用這裡的內容請再按一次儲存，不要就放棄這次修改。' : ''), hold: r.code === 'conflict' || !!r.ok, bases: r.rows ? [fingerprint(r.rows)] : x.bases }];
      }));
    }
    const r = await call({ action: 'sync', version });
    if (off) return;
    if (!r.ok) throw new Error(r.error || '同步失敗');
    takeSync(r); store.set('last', Date.now()); status = '';
    if (queue.length ? loud : wrote || loud) toast(queue.length ? '還有 ' + queue.length + ' 筆沒送出' : wrote ? '已寫入試算表' : '已同步');
  } catch (e) {
    const net = e instanceof TypeError || e.name === 'AbortError' || e instanceof SyntaxError;
    failed = true; status = net ? '連不上試算表，稍後會自動再送' : e.message;
    if (loud) toast(status);
  } finally { busy = false; if (!$('#sheet').open) render(); }
  const tap = again; again = false;
  if (tap || (!failed && queue.some(q => !seen.has(q.stamp)))) sync(tap); // 送出途中又記的，接著送
}

// ---- 畫面 ----
const TABS = [['month', '帳單'], ['plans', '分期'], ['add', '+'], ['year', '年度'], ['setup', '設定']];
function render() {
  if (off) { $('#tabs').replaceChildren(); $('#view').replaceChildren(el('div', { class: 'card empty', style: 'margin-top:40px' }, '記帳正在另一個分頁使用。', el('button', { type: 'button', class: 'main', onclick: () => takeOver(true) }, '改在這裡使用'))); return; }
  $('#tabs').replaceChildren(...TABS.map(([k, t]) => el('button', { type: 'button', class: k === 'add' && 'add', 'aria-label': k === 'add' ? '記一筆' : null, 'aria-current': tab === k ? 'page' : null, onclick: () => { if (k === 'add') return openForm(); tab = k; render(); scrollTo(0, 0); } }, t)));
  $('#view').replaceChildren(...(!conn || !config ? setupView() : { month: monthView, plans: plansView, year: yearView, setup: setupView }[tab]()));
}
function statusText() {
  const bad = queue.filter(q => q.err).length;
  if (bad) return bad + ' 筆送不出去，點這裡處理';
  if (queue.length) return queue.length + ' 筆已存在手機，等待送出' + (status ? '（' + status + '）' : '');
  return status;
}
function statusBox() { const t = statusText(); return el('button', { type: 'button', id: 'status', class: 'note', hidden: !t, onclick: () => { const b = queue.find(q => q.err); if (b && b.op === 'save') openForm(b.id); else sync(true); } }, t); }
function paintStatus() { const n = $('#status'); if (n) n.replaceWith(statusBox()); }
function stepper(label, back, next) { return el('div', { class: 'head' }, el('button', { type: 'button', class: 'arrow', 'aria-label': '上一個', onclick: back }, '‹'), el('h1', {}, label), el('button', { type: 'button', class: 'arrow', 'aria-label': '下一個', onclick: next }, '›')); }
function entryRow(r) {
  const pend = r[F.status] === PENDING;
  return el('button', { type: 'button', class: 'row', onclick: () => openForm(r[F.id]) },
    el('span', { class: 'emoji', 'aria-hidden': 'true' }, emoji(r[F.category])),
    el('span', { class: 'mid' }, el('span', { class: 't f' }, el('span', {}, r[F.note] || plain(r[F.category]) || '未填'), r[F.terms] > 1 && el('span', { class: 'tag num' }, '第 ' + r[F.term] + '/' + r[F.terms] + ' 期'), pend && el('span', { class: 'tag wait' }, '待補'), waiting(r[F.id]) && el('span', { class: 'tag wait' }, '待送')),
      el('span', { class: 's num' }, r[F.date].slice(5).replace('-', '/') + '　' + (r[F.payment] ? plain(r[F.payment]) : r[F.kind] === '收入' ? plain(r[F.category]) : '未選卡片'))),
    el('span', { class: 'amt num' + (r[F.kind] === '收入' ? ' in' : '') }, (r[F.kind] === '收入' ? '+' : '') + r[F.amount] ? fmt(r[F.amount]) : '待填'));
}
function breakdown(list, key, names) {
  const all = sum(list);
  return [...new Set([...names, ...list.map(r => r[key])])].map(n => [n, sum(list.filter(r => r[key] === n))]).filter(x => x[1]).sort((a, b) => b[1] - a[1])
    .map(([n, v]) => el('div', { class: 'row' }, el('span', { class: 'mid' }, el('span', { class: 't' }, n || '還沒選'), el('div', { class: 'bar' }, el('i', { style: 'width:' + Math.max(0, Math.min(100, all ? v / all * 100 : 0)) + '%' }))), el('span', { class: 'amt num' }, fmt(v))));
}
function monthView() {
  const all = current(), list = all.filter(r => r[F.month] === month).sort((a, b) => b[F.date].localeCompare(a[F.date]));
  const out = list.filter(r => r[F.kind] === '支出'), inc = sum(list.filter(r => r[F.kind] === '收入')), spent = sum(out);
  const pend = all.filter(r => r[F.status] === PENDING);
  return [
    stepper(monthName(month) + '帳單', () => { month = shift(month, -1); render(); }, () => { month = shift(month, 1); render(); }),
    el('p', { class: 'total num' }, fmt(spent)), el('p', { class: 'sub num' }, '支出　收入 ' + fmt(inc) + '　結餘 ' + fmt(money(inc - spent))),
    statusBox(),
    problems.length > 0 && el('button', { type: 'button', class: 'note', onclick: () => alert('試算表裡有看不懂或不完整的資料，這些可能沒算進統計：\n\n' + problems.slice(0, 15).join('\n')) }, '試算表有 ' + problems.length + ' 個問題，點這裡看'),
    pend.length > 0 && el('button', { type: 'button', class: 'note', onclick: () => openForm(pend[0][F.id]) }, pend.length + ' 筆 Apple Pay 還沒選類別，點這裡補'),
    list.length === 0 && el('div', { class: 'card empty', style: 'margin-top:20px' }, '這個月還沒有帳。按下面的 + 記一筆。'),
    out.length > 0 && [el('h2', {}, '各卡'), el('div', { class: 'card' }, breakdown(out, F.payment, config.cards.map(c => c.name))), el('h2', {}, '類別'), el('div', { class: 'card' }, breakdown(out, F.category, config.expense))],
    list.length > 0 && [el('h2', {}, '明細　' + list.length + ' 筆'), el('div', { class: 'card' }, list.map(entryRow))]
  ].flat(2).filter(Boolean);
}
function plansView() {
  const now = today().slice(0, 7), g = {};
  const all = current().filter(r => r[F.terms] > 1);
  for (const r of all) (g[r[F.id]] ||= []).push(r);
  const plans = Object.values(g).map(p => { p.sort((a, b) => a[F.term] - b[F.term]); const left = p.filter(r => r[F.month] > now); return { p, left, cur: p.find(r => r[F.month] === now) || (left.length ? p[0] : p[p.length - 1]) }; })
    .sort((a, b) => (b.left.length > 0) - (a.left.length > 0) || b.p[0][F.date].localeCompare(a.p[0][F.date]));
  const months = Array.from({ length: 12 }, (_, i) => shift(now, i)).map(m => [m, all.filter(r => r[F.month] === m)]).filter(x => x[1].length);
  const card = x => { const r = x.cur, last = x.p[x.p.length - 1]; return el('button', { type: 'button', class: 'row', onclick: () => openForm(r[F.id]) }, el('span', { class: 'emoji', 'aria-hidden': 'true' }, emoji(r[F.category])),
    el('span', { class: 'mid' }, el('span', { class: 't f' }, el('span', {}, r[F.note] || plain(r[F.category])), el('span', { class: 'tag num' }, '第 ' + r[F.term] + '/' + r[F.terms] + ' 期')), el('span', { class: 's num' }, plain(r[F.payment]) + '　到 ' + monthName(last[F.month])), el('div', { class: 'bar' }, el('i', { style: 'width:' + r[F.term] / r[F.terms] * 100 + '%' }))),
    el('span', { class: 'amt num', style: 'text-align:right' }, fmt(r[F.amount]), el('span', { class: 's' }, x.left.length ? '之後還有 ' + fmt(sum(x.left)) : '最後一期'))); };
  return [el('div', { class: 'head' }, el('h1', {}, '分期')), statusBox(),
    plans.length ? el('div', { class: 'card' }, plans.map(card)) : el('div', { class: 'card empty' }, '還沒有分期。記一筆時選期數，就會出現在這裡。'),
    months.length > 0 && el('h2', {}, '每月要繳的分期'),
    months.length > 0 && el('div', { class: 'card' }, months.map(([m, l]) => el('button', { type: 'button', class: 'row', onclick: () => { month = m; tab = 'month'; render(); scrollTo(0, 0); } }, el('span', { class: 'mid' }, el('span', { class: 't' }, monthName(m)), el('span', { class: 's num' }, l.map(r => (r[F.note] || plain(r[F.category])) + ' ' + r[F.term] + '/' + r[F.terms]).join('、'))), el('span', { class: 'amt num' }, fmt(sum(l))))))
  ].filter(Boolean);
}
function yearView() {
  const y = month.slice(0, 4), list = current().filter(r => r[F.month].startsWith(y));
  const ms = [...new Set(list.map(r => r[F.month]))].sort(); // 只列有帳的月份
  const line = (name, l, cls) => el('tr', { class: cls }, el('th', { scope: 'row' }, name), [...ms.map(m => sum(l.filter(r => r[F.month] === m))), sum(l)].map(v => el('td', { class: 'num' }, v ? v.toLocaleString('en-US') : '–')));
  const table = (title, key, names, l) => l.length ? [el('h2', {}, title), el('div', { class: 'card scroll', tabindex: 0 }, el('table', {}, el('tr', {}, el('th', {}, ''), ms.map(m => el('th', { scope: 'col' }, Number(m.slice(5)) + ' 月')), el('th', { scope: 'col' }, '合計')),
    [...new Set([...names, ...l.map(r => r[key])])].filter(n => l.some(r => r[key] === n)).map(n => line(n || '還沒選', l.filter(r => r[key] === n))), line('合計', l, 'sum')))] : [];
  const out = list.filter(r => r[F.kind] === '支出'), inc = list.filter(r => r[F.kind] === '收入'), go = k => () => { month = (Number(y) + k) + month.slice(4); render(); };
  return [stepper(y + ' 年', go(-1), go(1)), el('p', { class: 'total num' }, fmt(sum(out))), el('p', { class: 'sub num' }, '全年支出　收入 ' + fmt(sum(inc)) + '　結餘 ' + fmt(money(sum(inc) - sum(out)))),
    ...table('各卡', F.payment, config.cards.map(c => c.name), out), ...table('支出類別', F.category, config.expense, out), ...table('收入', F.category, config.income, inc), !list.length && el('div', { class: 'card empty', style: 'margin-top:20px' }, '這一年還沒有帳。')].filter(Boolean);
}
function setupView() {
  const box = el('textarea', { id: 'code', 'aria-label': '連線碼', placeholder: 'https://script.google.com/…/exec#密鑰', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }), err = el('p', { class: 'err', role: 'alert' });
  const connect = async () => {
    const m = /^(https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec|http:\/\/localhost:\d+\/exec)#(\w{32,})$/.exec(box.value.replace(/\s/g, ''));
    if (!m) { err.textContent = '連線碼不完整，請整段複製再貼一次。'; return; }
    if (busy) { err.textContent = '正在同步，請過幾秒再按一次。'; return; }
    const to = { url: m[1], token: m[2] }; busy = true; err.textContent = '連線中…';
    try { const r = await call({ action: 'sync' }, to); if (!r.ok) throw new Error(r.error);
      if (queue.length && book && r.book !== book) throw new Error('還有 ' + queue.length + ' 筆沒送到原本的試算表，先同步完或匯出備份並處理掉，才能換另一本。');
      book = r.book; store.set('book', book); conn = to; store.set('conn', conn); takeSync(r); busy = false; tab = 'month'; render(); toast('已連線，' + rows.length + ' 列'); if (queue.length) sync(); }
    catch (e) { busy = false; err.textContent = e instanceof TypeError || e instanceof SyntaxError || e.name === 'AbortError' ? '連不上，請檢查網路和連線碼。' : e.message; }
  };
  const last = store.get('last', 0);
  return [el('div', { class: 'head' }, el('h1', {}, conn && config ? '設定' : '連接你的試算表')), conn && config && statusBox(),
    conn && config && el('div', { class: 'card' }, el('button', { type: 'button', class: 'row', onclick: () => sync(true) }, el('span', { class: 'mid' }, '立即同步', el('span', { class: 's' }, last ? '上次成功 ' + new Date(last).toLocaleString('zh-TW') : '還沒同步過'))), el('button', { type: 'button', class: 'row', onclick: exportCsv }, el('span', { class: 'mid' }, '匯出 CSV 備份', el('span', { class: 's' }, current().length + ' 列' + (queue.length ? '，含 ' + queue.length + ' 筆待送' : ''))))),
    ...(conn && config ? [el('h2', {}, '信用卡與付款方式'), el('div', { class: 'card' }, config.cards.map(c => el('button', { type: 'button', class: 'row', onclick: () => openConf('card', c) }, el('span', { class: 'mid' }, el('span', { class: 't' }, c.name), el('span', { class: 's' }, closeText(c.close, c.early))), el('span', { class: 's', 'aria-hidden': 'true' }, '›'))), addRow('新增信用卡或付款方式', () => openConf('card'))),
      ...[['支出', config.expense], ['收入', config.income]].flatMap(([k, l]) => [el('h2', {}, k + '類別'), el('div', { class: 'chips' }, l.map(n => el('button', { type: 'button', class: 'chip', onclick: () => openConf(k, { name: n }) }, n)), el('button', { type: 'button', class: 'chip new', onclick: () => openConf(k) }, '＋ 新增'))])] : []),
    conn && config && el('h2', {}, '更換連線'), box, err, el('button', { type: 'button', class: 'main', style: 'margin-top:8px', onclick: connect }, '連線')].filter(Boolean);
}
const addRow = (t, act) => el('button', { type: 'button', class: 'row link', onclick: act }, '＋ ' + t);
// 結帳日規則用白話講
function closeText(d, early) {
  if (!d) return '照日期算當月';
  if (early) return d === 1 ? '整個月都算當月' : d + ' 號起算當月，1～' + (d - 1) + ' 號算上個月';
  return d === 31 ? '整個月都算當月' : '1～' + d + ' 號算當月，' + (d + 1) + ' 號起算下個月';
}
// 新增或修改卡片、類別。list：card／支出／收入；old：要改的那個；done(name)：新增成功後
function openConf(list, old, done, wallet) {
  const dlg = $('#conf'), isCard = list === 'card', what = isCard ? '付款方式' : list + '類別', edit = !!old;
  const name = el('input', { 'aria-label': '名稱', maxlength: 30, placeholder: isCard ? '例如 國泰CUBE卡' : '例如 🐶 寵物', value: edit ? old.name : '', disabled: edit, autocomplete: 'off' });
  const wal = el('input', { 'aria-label': 'Apple Pay 卡名', maxlength: 60, placeholder: '沒有就空白', value: edit ? old.wallet : wallet || '', autocomplete: 'off' });
  const day = el('input', { 'aria-label': '結帳日', inputmode: 'numeric', maxlength: 2, placeholder: '沒有就空白', value: edit && old.close ? old.close : '', autocomplete: 'off', oninput: () => draw() });
  let early = edit && old.close ? old.early : null; const rule = el('div'), err = el('p', { class: 'err', role: 'alert' });
  const close = () => /^([1-9]|[12]\d|3[01])$/.test(day.value.trim()) ? Number(day.value) : 0;
  function draw() { const d = close(); rule.replaceChildren(...(d ? [el('h2', {}, d + ' 號前後刷的，算哪個月的帳？'), el('div', { class: 'card' }, [true, false].map(v => el('button', { type: 'button', class: 'row pick', 'aria-pressed': String(early === v), onclick: () => { early = v; err.textContent = ''; draw(); } }, closeText(d, v))))] : [])); }
  async function send(op) {
    err.textContent = '';
    const item = { name: edit ? old.name : withIcon(name.value, isCard ? '💳' : '🏷️ ') };
    if (op !== 'remove') {
      if (!plain(item.name)) { err.textContent = '請輸入名稱。'; return; }
      if (isCard) {
        if (day.value.trim() && !close()) { err.textContent = '結帳日要在 1 到 31 之間。'; return; }
        if (close() && early === null) { err.textContent = '請選上面哪一種算法。'; return; }
        Object.assign(item, { wallet: cleanText(wal.value, 60), close: close(), early: close() ? early : false });
      }
    } else if (current().some(r => isCard ? r[F.payment] === old.name : r[F.kind] === list && r[F.category] === old.name)) { err.textContent = '已經有帳用到「' + plain(old.name) + '」，不能刪除。'; return; }
    else if (!confirm('刪除「' + plain(old.name) + '」？')) return;
    buttons.forEach(b => { b.disabled = true; }); err.textContent = '寫入試算表中…';
    try {
      while (busy) await new Promise(r => setTimeout(r, 200)); // 等進行中的同步結束，免得舊設定蓋回來
      busy = true; let r;
      try { r = await call({ action: 'config', op, list, item }); } finally { busy = false; }
      if (!r.ok) throw new Error(r.error === '不認得的動作' ? '試算表端的程式還是舊版，要先更新才能用這個功能。' : r.error);
      config = r.config; version = ''; store.set('config', config); store.set('version', '');
      dlg.close(); if (!$('#sheet').open) render(); toast(op === 'remove' ? '已刪除' : edit ? '已修改' : '已新增「' + plain(item.name) + '」'); if (done) done(item.name); sync();
    } catch (e) { buttons.forEach(b => { b.disabled = false; }); err.textContent = e instanceof TypeError || e instanceof SyntaxError || e.name === 'AbortError' ? '連不上試算表。新增設定需要網路，請稍後再按一次。' : e.message; }
  }
  const ok = (!edit || isCard) && el('button', { type: 'button', class: 'main', onclick: () => send(edit ? 'edit' : 'add') }, edit ? '儲存修改' : '新增');
  const del = edit && el('button', { type: 'button', class: 'link danger', onclick: () => send('remove') }, '刪除'), buttons = [ok, del].filter(Boolean);
  dlg.replaceChildren(el('div', { class: 'form' }, el('div', { class: 'top' }, el('button', { type: 'button', class: 'link', onclick: () => dlg.close() }, '取消'), el('strong', {}, (edit ? '' : '新增') + what), del || el('span', { class: 'link' })),
    el('div', { class: 'card' }, el('label', { class: 'field' }, '名稱', name), isCard && el('label', { class: 'field' }, 'Apple Pay 卡名', wal), isCard && el('label', { class: 'field' }, '結帳日', day)),
    isCard && el('p', { class: 'sub', style: 'margin-top:8px' }, 'Apple Pay 卡名要和「錢包」裡顯示的完全一樣，刷卡才會自動認得。現金、轉帳這類不用填結帳日。'), rule,
    edit && el('p', { class: 'sub', style: 'margin-top:12px' }, '名稱不能改，因為之前的帳是用這個名稱記的。' + (isCard ? '改結帳日只影響之後記的帳。' : '')), err, ok));
  draw(); dlg.showModal(); if (!edit) name.focus();
}
async function exportCsv() {
  const head = ['編號', '期次', '總期數', '收支', '日期', '帳單月份', '金額', '類別', '備註', '付款方式', '商家', '總額', '狀態', '來源'];
  const csv = '\uFEFF' + [head, ...current().map(r => r.slice(0, 14))].map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  const file = new File([csv], '記帳_' + today() + '.csv', { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); } catch { /* 使用者取消 */ } return; }
  const a = el('a', { href: URL.createObjectURL(file), download: file.name }); a.click(); URL.revokeObjectURL(a.href);
}

// ---- 記一筆／修改 ----
function openForm(id) {
  if (!conn || !config) { toast('先連接試算表'); return; }
  const g = id ? groupOf(current(), id) : [], f = g[0], queued = id && queue.find(q => q.id === id && q.op === 'save');
  const partial = !!f && f[F.source] === '匯入' && g.length !== f[F.terms];
  const e = f ? { id, kind: f[F.kind], amount: f[F.total], date: f[F.date], payment: f[F.payment], category: f[F.category], note: f[F.note], merchant: f[F.merchant], terms: f[F.terms], source: f[F.source], month: partial ? f[F.month] : shift(f[F.month], 1 - f[F.term]) } // 缺了前幾期也要推回第 1 期的月份
    : { id: 'a' + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), ''), kind: '支出', amount: 0, date: today(), payment: store.get('card', ''), category: '', note: '', merchant: '', terms: 1, source: 'App', month: '' };
  const auto = () => billingMonth(e.date, e.kind === '收入' ? null : cardOf(e.payment));
  if (e.month === auto() || (f && f[F.kind] === '支出' && !f[F.payment])) e.month = '';
  const bases = basesOf(e.id);
  const unknown = f && f[F.status] === PENDING && !f[F.payment] ? /（卡片：(.+)）$/.exec(e.note) : null; // Apple Pay 用了還沒設定的卡
  if (unknown) { e.note = e.note.slice(0, unknown.index); const hit = config.cards.find(c => c.wallet === unknown[1]); if (hit) { e.payment = hit.name; e.month = ''; } }
  let refund = e.amount < 0, custom = ![1, 3, 6, 12, 24].includes(e.terms);
  const dlg = $('#sheet'), body = el('div', { class: 'form' });
  const amount = el('input', { inputmode: 'decimal', 'aria-label': '金額', placeholder: '0', autocomplete: 'off', value: e.amount ? String(Math.abs(e.amount)) : '', disabled: partial, oninput: () => summary() });
  const note = el('input', { 'aria-label': '備註', placeholder: '例如 午餐', maxlength: 200, value: e.note, enterkeyhint: 'done' });
  const date = el('input', { type: 'date', 'aria-label': '日期', value: e.date, disabled: partial, onchange: () => { if (date.value) { e.date = date.value; e.month = ''; draw(); } } });
  const err = el('p', { class: 'err', role: 'alert' }), info = el('p', { class: 'sub num', 'aria-live': 'polite', style: 'margin:12px 4px 0' }), rest = el('div');
  const value = () => { const n = parseAmount(amount.value.replace('$', '')); return n ? money(Math.abs(n) * ((refund || n < 0) && e.kind === '支出' ? -1 : 1)) : 0; };
  const chip = (t, on, act, off) => el('button', { type: 'button', class: 'chip', 'aria-pressed': String(on), disabled: off, onclick: act }, t);
  const addChip = (list, key, wallet) => el('button', { type: 'button', class: 'chip new', onclick: () => openConf(list, null, n => { e[key] = n; if (key === 'payment') e.month = ''; draw(); }, wallet) }, wallet ? '＋ 新增這張卡' : '＋ 新增');
  function summary() {
    const v = value();
    if (partial) { info.textContent = '這是搬過來的分期，只有第 ' + f[F.term] + '～' + g[g.length - 1][F.term] + ' 期，只能改類別和備註。'; return; }
    if (!v) { info.textContent = ''; return; }
    const ask = f && f[F.status] === PENDING && e.terms === 1 && v >= config.threshold ? '滿 ' + fmt(config.threshold) + '，有分期就在上面選期數。' : '';
    const x = expandEntry({ ...e, amount: v }, cardOf(e.payment)), a = x[0], b = x[x.length - 1];
    info.textContent = ask + (e.terms > 1 ? '第 1 期 ' + fmt(a.amount) + (a.amount !== b.amount ? '，之後每期 ' + fmt(b.amount) : '，每期相同') + '，' + monthName(a.month) + '～' + monthName(b.month) : '算入 ' + monthName(a.month) + (e.kind === '收入' ? '' : '帳單'));
  }
  function draw() {
    const inc = e.kind === '收入', set = (k, v) => () => { e[k] = v; if (k === 'payment') e.month = ''; draw(); }, base = auto();
    seg.replaceChildren(...['支出', '收入'].map(k => el('button', { type: 'button', 'aria-pressed': String(e.kind === k), disabled: partial, onclick: () => { if (e.kind !== k) { e.kind = k; e.category = ''; e.month = ''; e.terms = 1; custom = false; draw(); } } }, k)));
    refundBtn.hidden = inc || partial; refundBtn.setAttribute('aria-pressed', String(refund));
    const names = config.cards.map(c => c.name); if (e.payment && !names.includes(e.payment)) names.push(e.payment);
    const opts = [...new Set([shift(base, -2), shift(base, -1), base, shift(base, 1), shift(base, 2), e.month || base])].sort();
    const sel = el('select', { 'aria-label': '帳單月份', disabled: partial, onchange: () => { e.month = sel.value === base ? '' : sel.value; summary(); } }, opts.map(m => el('option', { value: m, selected: m === (e.month || base) }, monthName(m) + (m === base ? '（自動）' : ''))));
    rest.replaceChildren(...[
      unknown && !e.payment && !config.cards.some(c => c.wallet === unknown[1]) && el('div', { class: 'note' }, '這張卡還沒設定：' + unknown[1], el('div', { style: 'margin-top:8px' }, addChip('card', 'payment', unknown[1]))),
      !inc && [el('h2', {}, '付款方式'), el('div', { class: 'chips' }, names.map(n => chip(n, e.payment === n, set('payment', n), partial)), !partial && addChip('card', 'payment'))],
      el('h2', {}, '類別'), el('div', { class: 'chips' }, (inc ? config.income : config.expense).map(n => chip(n, e.category === n, set('category', n))), addChip(e.kind, 'category')),
      !inc && !partial && [el('h2', {}, '分期'), el('div', { class: 'chips' }, [1, 3, 6, 12, 24].map(n => chip(n === 1 ? '一次付清' : n + ' 期', !custom && e.terms === n, () => { custom = false; e.terms = n; draw(); })), chip('自訂', custom, () => { custom = true; if (e.terms === 1) e.terms = 2; draw(); })),
        custom && el('div', { class: 'card', style: 'margin-top:8px' }, el('label', { class: 'field' }, '期數', el('input', { type: 'number', inputmode: 'numeric', min: 2, max: 60, value: e.terms, oninput: ev => { e.terms = Number(ev.target.value) || 0; if (Number.isInteger(e.terms) && e.terms > 0 && e.terms <= 60) summary(); } })))],
      !partial && el('div', { class: 'card', style: 'margin-top:20px' }, el('label', { class: 'field' }, e.terms > 1 ? '第 1 期算入' : '算入', sel))].flat(2).filter(Boolean));
    summary();
  }
  const seg = el('div', { class: 'seg' }), refundBtn = el('button', { type: 'button', class: 'chip', style: 'background:var(--bg)', onclick: () => { refund = !refund; draw(); } }, '退款');
  const close = () => dlg.close();
  const save = () => {
    const v = value(), bad = !v ? (amount.value.trim() ? '金額看不懂，請只打數字，例如 1234 或 12.5。' : '請輸入金額。') : e.kind === '支出' && !cardOf(e.payment) ? '請選付款方式。' : !e.category ? '請選類別。' : !Number.isInteger(e.terms) || e.terms < 1 || e.terms > 60 ? '期數要在 1 到 60 之間。' : '';
    if (bad) { err.textContent = bad; err.scrollIntoView({ block: 'center' }); return; }
    const entry = { ...e, amount: v, note: cleanText(note.value), payment: e.kind === '收入' ? '' : e.payment, status: '', month: partial ? f[F.month] : e.month || auto() };
    try { enqueue({ op: 'save', id: e.id, entry, bases }); } catch { err.textContent = '手機存不進去，這筆還沒記。請清出一些空間再試。'; return; }
    try { if (!f && e.kind === '支出') store.set('card', e.payment); } catch { /* 只是記住上次用的卡，存不了沒關係 */ }
    if (!f) month = entry.month; if (tab === 'setup') tab = 'month';
    close(); render(); toast((f ? '修改' : fmt(v)) + ' 已存在手機，正在寫入試算表…'); sync();
  };
  const del = () => { if (!confirm(e.terms > 1 ? '刪除這筆分期的全部期數？' : '刪除這筆？')) return; try { enqueue({ op: 'delete', id: e.id, bases }); } catch { err.textContent = '手機存不進去，還沒刪除。'; return; } close(); render(); toast('正在從試算表刪除…'); sync(); };
  body.append(el('div', { class: 'top' }, el('button', { type: 'button', class: 'link', onclick: close }, '取消'), el('strong', {}, f ? '修改' : '記一筆'), f ? el('button', { type: 'button', class: 'link danger', onclick: del }, '刪除') : el('span', { class: 'link' })), seg,
    el('div', { class: 'money' }, el('span', {}, '$'), amount, refundBtn), el('div', { class: 'card' }, el('label', { class: 'field' }, '日期', date), el('label', { class: 'field' }, '備註', note)), rest, info, err, el('button', { type: 'button', class: 'main', onclick: save }, f ? '儲存修改' : '記下來'));
  draw();
  if (queued && queued.err) body.insertBefore(el('div', { class: 'note', style: 'margin:0 0 12px' }, queued.err, el('button', { type: 'button', class: 'link danger', style: 'display:block', onclick: () => { if (!confirm('放棄這次沒送出去的內容？')) return; setQueue(all => all.filter(x => x.id !== id)); close(); render(); sync(); } }, '放棄這次修改')), seg);
  dlg.replaceChildren(body); dlg.showModal(); dlg.onclose = render; dlg.scrollTop = 0; if (!f) amount.focus();
}

// 同一時間只讓一個分頁運作，免得兩邊互相蓋掉待送的帳
function takeOver(steal, tries = 5) {
  if (!navigator.locks) { render(); sync(); return; }
  navigator.locks.request('ledger', steal ? { steal: true } : { ifAvailable: true }, lock => {
    if (!lock && tries) { setTimeout(takeOver, 300, false, tries - 1); return undefined; } // 剛重新整理時，舊頁面可能還沒放手
    off = !lock; if (lock) load();
    render(); if (!lock) return undefined;
    sync(); return new Promise(() => {});
  }).catch(() => { off = true; if ($('#sheet').open) $('#sheet').close(); render(); });
}
takeOver(false);
addEventListener('online', () => sync());
setInterval(() => { if (queue.length && !document.hidden) sync(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (!$('#sheet').open) render(); sync(); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
