// 用卡名和 Apple Pay 卡名，從卡面目錄找出是哪一張卡
const BANKS = { 美國運通: 'AMERICANEXPRESS|AMEX|AE|美國運通', 中信: 'CTBC|中國信託|中信', 富邦: '台北富邦|北富銀|富邦', 國泰世華: '國泰世華|國泰(?!航空)', 台新: '台新', 玉山: '玉山|ESUN|E\\.SUN', 永豐: '永豐', 滙豐: '匯豐|HSBC', 聯邦: '聯邦', 遠東: '遠東商銀|遠東(?!SOGO)|遠銀', 兆豐: '兆豐', 凱基: '凱基|KGI', 其他: '星展|DBS|渣打|第一銀行|一銀|華南|彰銀|彰化銀行|合庫|台灣企銀|台中銀|新光銀|陽信|王道|樂天|將來|元大|上海商銀|安泰' };
const TIER = /無限|世界|商務御璽|鈦金商務|御璽|鈦金|白金|晶緻|極緻/g;
function faceKey(s) {
  s = String(s || '').normalize('NFKC').toUpperCase().replace(/滙/g, '匯').replace(/臺/g, '台').replace(/LINEPAY/g, 'LINE PAY').replace(/華航/g, '中華航空').replace(/長榮(?!航空)/g, '長榮航空');
  let bank = ''; for (const b in BANKS) { const r = new RegExp(BANKS[b], 'g'); if (r.test(s) && !(b === '美國運通' && /[A-Z]AE|AE[A-Z]/.test(s))) { bank = b; s = s.replace(r, ' '); break; } }
  const tier = new Set(s.match(TIER) || []), main = new Set();
  s = s.replace(TIER, ' ').replace(/信用卡|聯名|悠遊|一卡通|購物|銀行|卡/g, ' '); if (/[A-Z]{3}/.test(s)) s = s.replace(/現金回饋/g, ' ');
  for (const w of s.match(/[A-Z0-9+]+|[\u3400-\u9fff]+/g) || []) if (/^[A-Z0-9+]/.test(w) || w.length < 2) main.add(w); else for (let i = 0; i < w.length - 1; i++) main.add(w.slice(i, i + 2));
  return { bank, tier, main };
}
function faceSim(a, b) { // a：目錄裡的卡；b：使用者打的
  const both = (x, y) => [...x].filter(v => y.has(v)).length, m = both(a.main, b.main), t = both(a.tier, b.tier);
  if (!m && (a.main.size || b.main.size)) return 0; // 只有「世界卡」這種等級一樣，不算同一張
  const s = 2 * (2 * m + t) / (2 * (a.main.size + b.main.size) + a.tier.size + b.tier.size || 1);
  return a.tier.size && b.tier.size && !t ? s * .7 : s;
}
let faceIndex = null;
// 回傳由像到不像的 [分數, 卡面]。分數 .62 以上才會自動採用，寧可不放也不放錯
function findFaces(name, wallet) {
  faceIndex ||= FACE_LIST.map(f => ({ f, keys: f[1].split('|').map(n => ({ ...faceKey(n), bank: f[0] })) }));
  const n = faceKey(name), w = faceKey(wallet), bank = w.bank || n.bank, best = (keys, q) => Math.max(...keys.map(k => faceSim(k, q)));
  if (!n.main.size && !n.tier.size && !w.main.size && !w.tier.size) return bank ? faceIndex.filter(x => x.f[0] === bank).map(x => [0, x.f]) : [];
  return faceIndex.map(({ f, keys }) => { if (bank && f[0] !== bank) return [0, f];
    const a = best(keys, n), b = wallet ? best(keys, w) : 0; let s = Math.max(a, b) + Math.min(a, b) * .3 + (b > a ? .02 : 0) + faceSim(keys[0], n) * .01; // 錢包卡名是銀行取的，同分時優先
    if (/DEBIT|金融卡/i.test(f[1]) && !/DEBIT|金融/i.test(name + wallet)) s *= .8;
    if (!bank && !n.main.size && !w.main.size) s *= .4; else if (!bank && s < .8) s *= .7; // 沒寫哪家銀行，要更像才算
    return [s, f]; }).filter(x => x[0] > .2).sort((x, y) => y[0] - x[0]);
}
// 前兩名同分表示光看名稱分不出是哪一款（例如 LINE Pay 卡有十幾款），留給使用者自己選
function autoFace(name, wallet) { const [x, y] = findFaces(name, wallet); return x && x[0] >= .62 && !(y && x[0] - y[0] < 1e-6) ? x[1] : null; }
if (typeof module !== 'undefined') module.exports = { findFaces, autoFace };
