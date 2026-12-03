// FlousPay v12.0 — voice.js
// Multilingual number-word parser (AR/Darija/FR/EN/ES), multi-item speech splitter, and category guesser.
import { DEFAULT_CATEGORIES } from "./constants.js";
import { normalizeText } from "./finance.js";

const KEYWORDS = {
  "التقدية": ["تقدية", "تقضية", "نقدية", "courses", "alimentation", "food", "groceries", "supermarche", "comida", "compras", "سوق", "بقالة", "مواد غذائية", "买菜", "餐"],
  "الكراء": ["كرا", "كراء", "loyer", "rent", "alquiler", "房租"],
  "السلف": ["سلف", "credit", "loan", "prestamo", "贷款"],
  "فواتير وتعبئة": ["فاتورة", "فواتير", "تعبئة", "recharge", "facture", "bill", "topup", "top-up", "recarga", "factura", "话费", "充值", "كهرباء", "ماء", "انترنت", "internet"],
  "طرونسبور/مازوط": ["طرونسبور", "مازوط", "طاكسي", "تاكسي", "taxi", "bus", "transport", "essence", "carburant", "fuel", "gasoil", "gasolina", "petrol", "tramway", "train", "بنزين", "كازوال", "打车", "交通", "油"],
  "صحة": ["صحة", "دواء", "طبيب", "مستشفى", "pharmacie", "medecin", "sante", "health", "doctor", "medicine", "farmacia", "salud", "医", "药"],
  "مناسبات": ["مناسبة", "مناسبات", "عرس", "هدية", "cadeau", "gift", "evenement", "fete", "regalo", "evento", "礼"],
  "مقهى وترفيه": ["قهوة", "مقهى", "ترفيه", "سينما", "مطعم", "cafe", "coffee", "cinema", "loisir", "restaurant", "咖啡", "电影"],
  "تسديد ديون": ["دين", "ديون", "remboursement", "debt", "deuda", "还债"],
  "ادخار": ["ادخار", "حصالة", "epargne", "savings", "ahorro", "储蓄"],
};

const NL = [
  ["u", 1, "واحد وحده احد one un une uno una"],
  ["u", 2, "اثنين اثنان اثنتين اثنا اثني جوج two deux dos"],
  ["u", 3, "ثلاثه ثلاث تلاته تلات تلاثه ثلث تلت three trois tres"],
  ["u", 4, "اربعه اربع ربعه four quatre cuatro"],
  ["u", 5, "خمسه خمس five cinq cinco"],
  ["u", 6, "سته ست six seis"],
  ["u", 7, "سبعه سبع seven sept siete"],
  ["u", 8, "ثمانيه ثماني ثمان تمانيه تمنيه eight huit ocho"],
  ["u", 9, "تسعه تسع nine neuf nueve"],
  ["u", 10, "عشره عشر ten dix diez"],
  ["u", 11, "احدعش احداشر onze once eleven"],
  ["u", 12, "طناش اثناعش twelve douze doce"],
  ["u", 13, "تلطاش ثلاثطاش treize trece thirteen"],
  ["u", 14, "ربعطاش اربعطاش quatorze catorce fourteen"],
  ["u", 15, "خمسطاش خمستاش quinze quince fifteen"],
  ["u", 16, "سطاش ستطاش seize dieciseis sixteen"],
  ["u", 17, "سبعطاش diecisiete seventeen"],
  ["u", 18, "تمنطاش ثمنطاش dieciocho eighteen"],
  ["u", 19, "تسعطاش diecinueve nineteen"],
  ["u", 20, "عشرين عشرون vingt veinte twenty"],
  ["u", 21, "veintiuno veintiun"],
  ["u", 22, "veintidos"],
  ["u", 23, "veintitres"],
  ["u", 24, "veinticuatro"],
  ["u", 25, "veinticinco"],
  ["u", 26, "veintiseis"],
  ["u", 27, "veintisiete"],
  ["u", 28, "veintiocho"],
  ["u", 29, "veintinueve"],
  ["u", 30, "ثلاثين تلاتين تلتين treinta trente thirty"],
  ["u", 40, "اربعين ربعين quarante cuarenta forty"],
  ["u", 50, "خمسين cinquante cincuenta fifty"],
  ["u", 60, "ستين soixante sesenta sixty"],
  ["u", 70, "سبعين septante setenta seventy"],
  ["u", 80, "ثمانين تمانين تمنين huitante ochenta eighty"],
  ["u", 90, "تسعين nonante noventa ninety"],
  ["m", 100, "ميه مايه مائه مئه hundred cent cents cien ciento"],
  ["u", 200, "ميتين مئتين مايتين ميتان مئتان doscientos"],
  ["u", 300, "ثلاثميه ثلاثمايه ثلاثمائه تلتميه تلتمايه تلاتميه trescientos"],
  ["u", 400, "اربعميه اربعمايه اربعمائه ربعميه cuatrocientos"],
  ["u", 500, "خمسميه خمسمايه خمسمائه quinientos"],
  ["u", 600, "ستميه ستمايه ستمائه seiscientos"],
  ["u", 700, "سبعميه سبعمايه سبعمائه setecientos"],
  ["u", 800, "ثمانميه ثمانمايه ثمانمائه تمنميه تمانميه ochocientos"],
  ["u", 900, "تسعميه تسعمايه تسعمائه novecientos"],
  ["t", 0, "الف الاف mille thousand mil"],
  ["t", 2, "الفين الفان"],
];
const NW = {};
for (const [ty, v, s] of NL) for (const w of s.split(" ")) NW[w] = [ty, v];
const CJ = ["و", "et", "and", "y"];
const ONE = ["واحد", "وحده", "احد", "one", "un", "une", "uno", "una"];

export const normalizeDigits = (s) =>
  String(s || "")
    .replace(/[\u0660-\u0669]/g, (c) => c.charCodeAt(0) - 1632)
    .replace(/[\u06F0-\u06F9]/g, (c) => c.charCodeAt(0) - 1776)
    .replace(/٫/g, ".")
    .replace(/٬/g, "");

export function wordsToNumbers(txt) {
  const s = normalizeDigits(txt).replace(/(\d)\s*[,،]\s*(\d)/g, "$1.$2").replace(/quatre[\s-]+vingts?/gi, " huitante ");
  const tk = s.split(/[\s-]+/).filter(Boolean), o = [];
  let tot = 0, cur = 0, cnt = 0, run = false, dgt = false, one = "", cj = "";
  const fl = () => {
    if (run) o.push(cnt === 1 && one ? one : String(tot + cur));
    run = false; tot = cur = cnt = 0; dgt = false; one = "";
  };
  for (const raw of tk) {
    const w0 = raw.replace(/[,،;!?؟]+$/, ""), w = normalizeText(w0), isD = /^\d+(\.\d+)?$/.test(w);
    let e = NW[w];
    if (!e && !isD && w.length > 1 && w[0] === "و" && NW[w.slice(1)]) e = NW[w.slice(1)];
    if (isD) { if (run) fl(); cj = ""; run = true; dgt = true; cnt = 1; cur = +w; continue; }
    if (e) {
      const ty = e[0], v = e[1];
      if (run && dgt && ty === "t") { tot += cur * 1000; cur = 0; dgt = false; cnt++; cj = ""; continue; }
      if (run && dgt) fl();
      run = true; cj = ""; cnt++;
      if (ty === "u") { cur += v; if (cnt === 1 && ONE.includes(w)) one = w0; }
      else if (ty === "m") cur = (cur || 1) * 100;
      else { tot += (v || cur || 1) * 1000; if (!v) cur = 0; }
      continue;
    }
    if (run && !dgt && CJ.includes(w)) { cj = raw; continue; }
    fl(); if (cj) { o.push(cj); cj = ""; } o.push(raw);
  }
  fl(); if (cj) o.push(cj);
  return o.join(" ");
}

export function parseVoiceItems(txt) {
  const tk = wordsToNumbers(txt).split(/\s+/).filter(Boolean);
  const cl = (w) => w.replace(/[,،;!?؟]+$/, "");
  const isN = (w) => /^\d+(\.\d+)?$/.test(cl(w));
  const idx = tk.map((w, i) => (isN(w) ? i : -1)).filter((i) => i >= 0);
  const ch = [];
  if (!idx.length) return [];
  if (idx.length === 1) ch.push([tk.join(" "), +cl(tk[idx[0]])]);
  else if (idx[0] === 0) idx.forEach((p, k) => ch.push([tk.slice(p, k + 1 < idx.length ? idx[k + 1] : tk.length).join(" "), +cl(tk[p])]));
  else idx.forEach((p, k) => ch.push([tk.slice(k ? idx[k - 1] + 1 : 0, k === idx.length - 1 ? tk.length : p + 1).join(" "), +cl(tk[p])]));
  return ch.filter((c) => c[1] > 0).map((c) => ({ amount: c[1], txt: c[0].replace(/\s+(و|et|and|y)$/i, "").trim() }));
}

function lev(a, b) {
  const d = [];
  for (let i = 0; i <= a.length; i++) { d[i] = [i]; for (let j = 1; j <= b.length; j++) d[i][j] = i ? 0 : j; }
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

export function guessCategory(txt, categories = DEFAULT_CATEGORIES, catLabel = (k) => k) {
  const T = normalizeText(normalizeDigits(txt)), words = T.split(/[^\p{L}\p{N}]+/u).filter(Boolean), cands = [];
  let best = null, bl = 0;
  for (const c of categories) {
    const k = c.key;
    const aliases = [
      ...(KEYWORDS[k] || []),
      k, c.ar, c.fr, c.en, catLabel(k),
    ].filter(Boolean).map(normalizeText).filter((a) => a.length > 1 || /[\u4e00-\u9fff]/.test(a));
    for (const a of aliases) cands.push([k, a]);
  }
  for (const [k, a] of cands) { if (T.includes(a) && a.length > bl) { best = k; bl = a.length; } }
  if (best) return best;
  let bd = 9;
  for (const [k, a] of cands) {
    if (a.length < 4) continue;
    for (const w of words) {
      if (w.length < 4) continue;
      const d = lev(w, a);
      if (d <= (a.length >= 7 ? 2 : 1) && d < bd) { bd = d; best = k; }
    }
  }
  return best;
}
