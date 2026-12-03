// FlousPay v12.0 — ui/i18n.js
// Multilingual localization (ar, ma, fr, en, es, zh), RTL/LTR mirroring, category names, and currency formatting.
import { DEFAULT_CATEGORIES } from "../constants.js";
import { kvGet, kvSet } from "../store.js";

let dict = null;
let currentLang = "ar";
let currentCur = "MAD";
let customCats = [];

export const SUPPORTED_LANGS = [
  { code: "ar", name: "العربية الفصحى", short: "AR", dir: "rtl", numLoc: "en-US", dateLoc: "ar", speechLoc: "ar-SA" },
  { code: "ma", name: "الدارجة المغربية", short: "MA", dir: "rtl", numLoc: "en-US", dateLoc: "ar-MA", speechLoc: "ar-MA" },
  { code: "fr", name: "Français", short: "FR", dir: "ltr", numLoc: "fr-FR", dateLoc: "fr-FR", speechLoc: "fr-FR" },
  { code: "en", name: "English", short: "EN", dir: "ltr", numLoc: "en-US", dateLoc: "en", speechLoc: "en-US" },
  { code: "es", name: "Español", short: "ES", dir: "ltr", numLoc: "es-ES", dateLoc: "es-ES", speechLoc: "es-ES" },
  { code: "zh", name: "中文", short: "ZH", dir: "ltr", numLoc: "zh-CN", dateLoc: "zh-CN", speechLoc: "zh-CN" },
];

export function setLocaleDictionary(json) {
  dict = json;
}

export async function loadLocales(url = "./locales.json") {
  if (dict) return dict;
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load locales.json");
  dict = await res.json();
  return dict;
}

export async function initLangFromDb() {
  const ui = await kvGet("ui", {});
  const code = ui && typeof ui.lang === "string" && SUPPORTED_LANGS.some((l) => l.code === ui.lang) ? ui.lang : "ar";
  currentLang = code;
  return code;
}

export function getLang() {
  return currentLang;
}

export function getLangMeta(code = currentLang) {
  return SUPPORTED_LANGS.find((l) => l.code === code) || SUPPORTED_LANGS[0];
}

export const isRtl = (code = currentLang) => getLangMeta(code).dir === "rtl";

export async function setLang(code) {
  if (!SUPPORTED_LANGS.some((l) => l.code === code)) return;
  currentLang = code;
  const ui = (await kvGet("ui", {})) || {};
  await kvSet("ui", { ...ui, lang: code });
  applyDomI18n();
}

export function syncI18nContext({ currency, custom } = {}) {
  if (currency) currentCur = currency;
  if (Array.isArray(custom)) customCats = custom;
}

export function curLabel(cur = currentCur) {
  return cur === "MAD" && (currentLang === "ar" || currentLang === "ma") ? "درهم" : (cur || "MAD");
}

export function t(key, vars = {}) {
  const strings = (dict && dict.strings) || {};
  const fb = currentLang === "ma" ? "ar" : "en";
  let val =
    (strings[currentLang] && strings[currentLang][key]) ??
    (strings[fb] && strings[fb][key]) ??
    (strings.en && strings.en[key]) ??
    (strings.ar && strings.ar[key]) ??
    key;
  val = String(val).replace(/\{c\}/g, curLabel(vars.c || currentCur));
  for (const [k, v] of Object.entries(vars)) {
    val = val.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
  }
  return val;
}

export function catName(catKey) {
  const cu = customCats.find((c) => c.key === catKey);
  if (cu) {
    if (currentLang === "ar" || currentLang === "ma") return cu.ar || cu.fr || cu.key;
    if (currentLang === "en" && cu.en) return cu.en;
    return cu.fr || cu.en || cu.ar || cu.key;
  }
  const catMap = (dict && dict.cats) || {};
  const entry = catMap[catKey];
  if (entry) {
    return entry[currentLang] || (currentLang === "ma" ? entry.ar : entry.en) || entry.fr || catKey;
  }
  const def = DEFAULT_CATEGORIES.find((c) => c.key === catKey);
  return def ? def.key : catKey;
}

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function fmt(n, cur = currentCur, maxFrac = 2) {
  const meta = getLangMeta();
  return `${(+n || 0).toLocaleString(meta.numLoc, { maximumFractionDigits: maxFrac })} ${curLabel(cur)}`;
}

export function fmtShort(n) {
  const meta = getLangMeta();
  return (+n || 0).toLocaleString(meta.numLoc, { maximumFractionDigits: 0 });
}

export function weekdayName(idx) {
  if (idx < 0 || idx > 6) return "—";
  const meta = getLangMeta();
  return new Date(2024, 0, 7 + idx).toLocaleDateString(meta.dateLoc, { weekday: "long" });
}

export function weekdayShort(monIndex0) {
  const meta = getLangMeta();
  return new Date(2024, 0, 1 + monIndex0).toLocaleDateString(meta.dateLoc, { weekday: "short" });
}

export function formatMonthYear(monthStr) {
  const [y, m] = String(monthStr || "").split("-").map(Number);
  if (!y || !m) return monthStr;
  return new Date(y, m - 1, 1).toLocaleDateString(getLangMeta().dateLoc, { month: "long", year: "numeric" });
}

export function formatLongDate(dateObj) {
  return dateObj.toLocaleDateString(getLangMeta().dateLoc, { day: "numeric", month: "long", year: "numeric" });
}

export function dayTxt(n) {
  if (currentLang === "fr") return n + (n > 1 ? " jours" : " jour");
  if (currentLang === "en") return n + (n > 1 ? " days" : " day");
  if (currentLang === "es") return n + (n > 1 ? " días" : " día");
  if (currentLang === "zh") return `${n} 天`;
  if (currentLang === "ma") return `${n} يوم`;
  return n === 1 ? "يوم واحد" : n === 2 ? "يومين" : n <= 10 ? `${n} أيام` : `${n} يوماً`;
}

export function dailyTitle(n) {
  if (currentLang === "fr") return `${t("daily")} (pour ${dayTxt(n)} ${n > 1 ? "restants" : "restant"} dans le mois)`;
  if (currentLang === "en") return `${t("daily")} (for ${dayTxt(n)} left in the month)`;
  if (currentLang === "es") return `${t("daily")} (para ${dayTxt(n)} que ${n > 1 ? "quedan" : "queda"} del mes)`;
  if (currentLang === "zh") return `${t("daily")}（本月还剩 ${dayTxt(n)}）`;
  if (currentLang === "ma") return `${t("daily")} (لـ ${dayTxt(n)} باقيين فالشهر)`;
  return `${t("daily")} (لـ ${dayTxt(n)} ${n === 1 ? "متبقٍّ" : n === 2 ? "متبقيين" : "متبقية"} في الشهر)`;
}

export function applyDomI18n() {
  if (typeof document === "undefined") return;
  const h = document.documentElement;
  const meta = getLangMeta();
  h.lang = meta.code;
  h.dir = meta.dir;
  document.querySelectorAll("[data-i]").forEach((el) => {
    el.textContent = t(el.dataset.i);
  });
  document.querySelectorAll("[data-p]").forEach((el) => {
    el.placeholder = t(el.dataset.p);
  });
  const lgc = document.getElementById("lgc");
  if (lgc) lgc.textContent = meta.short;
  const lgl = document.getElementById("lgl");
  if (lgl) {
    lgl.innerHTML = SUPPORTED_LANGS.map(
      (l) => `<button type="button" data-lg="${l.code}" class="${l.code === meta.code ? "on" : ""}">${esc(l.name)}</button>`
    ).join("");
  }
  const mic = document.getElementById("bMic");
  if (mic) mic.title = t("vMic");
}
