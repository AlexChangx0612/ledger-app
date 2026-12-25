// 帳單月份與分期規則。App 與試算表端共用同一份（build.sh 會併入 Code.gs）。
function monthIndex(ym) { const p = ym.split('-').map(Number); return p[0] * 12 + p[1] - 1; }
function monthText(i) { return Math.floor(i / 12) + '-' + String(i % 12 + 1).padStart(2, '0'); }
function money(n) { return Math.round(n * 100) / 100; }

// card = {close: 結帳日, early: true 表示結帳日前算上個月, false 表示結帳日後算下個月}
function billingMonth(date, card) {
  const p = date.split('-').map(Number);
  let i = p[0] * 12 + p[1] - 1;
  if (card && card.close) {
    if (card.early) { if (p[2] < card.close) i--; } else if (p[2] > card.close) i++;
  }
  return monthText(i);
}

// 一筆交易展開成每期一列；除不盡的餘數放第一期
function expandEntry(e, card) {
  const n = e.terms || 1;
  const start = monthIndex(e.month || billingMonth(e.date, e.kind === '收入' ? null : card));
  const per = n === 1 ? e.amount : Math.trunc(e.amount / n);
  const rows = [];
  for (let k = 1; k <= n; k++) rows.push({ term: k, month: monthText(start + k - 1), amount: k === 1 ? money(e.amount - per * (n - 1)) : per });
  return rows;
}

// 開頭的 = 或 + 會被試算表當成公式，換成全形
function cleanText(x, max) { return String(x === undefined || x === null ? '' : x).trim().replace(/^=/, '＝').replace(/^\+/, '＋').slice(0, max || 200).trim(); }

// 一筆交易目前的內容（不含來源、更新時間），用來判斷有沒有被別處改過、有沒有完整寫入
function fingerprint(rows) { return JSON.stringify(rows.map(r => r.slice(0, 13)).sort((a, b) => a[1] - b[1])); }

// 新增或修改後應該有的列。old：這筆原本的列（依期次排好，可為空）
function nextRows(old, e, card) {
  const f = old[0], whole = f && old.length === f[2], imported = f && f[13] === '匯入';
  if (f && (whole || imported) && f[3] === e.kind && f[4] === e.date && f[11] === e.amount && f[2] === e.terms && f[9] === e.payment && (!e.month || e.month === f[5]))
    return old.map(r => { const n = r.slice(); n[7] = e.category; n[8] = e.note; n[12] = e.status || ''; return n; }); // 只改類別、備註：月份與金額不動
  if (imported && !whole) throw new Error('搬過來的分期不完整，只能改類別和備註，或整筆刪除');
  return expandEntry(e, card).map(p => [e.id, p.term, e.terms, e.kind, e.date, p.month, p.amount, e.category, e.note, e.payment, e.merchant || '', e.amount, e.status || '', e.source || 'App', '']);
}

// 只接受 1234、1,234、1234.5、-80；其他寫法（12,50、1.234,56）回傳 null，不用猜的
function parseAmount(t) {
  const s = String(t === undefined || t === null ? '' : t).replace(/\s/g, '');
  return /^-?(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(s) ? Number(s.replace(/,/g, '')) : null;
}

// 名稱前面的圖示與文字分開看，「餐費」和「☕️ 餐費」算同一個
const ICON = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D]+/u;
function plain(s) { return String(s).replace(ICON, '').trim(); }
function withIcon(name, icon) { const t = cleanText(name, 30); return ICON.test(t) ? t : icon + t; }
