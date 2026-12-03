// FlousPay v12.0 — constants.js
// Static configuration shared by every module. No logic, no imports.
export const APP_VERSION = "12.0.0";
export const DEFAULT_MAIN_CURRENCY = "MAD";

/* ---------------- currencies ----------------
 * `rate` = value of ONE unit of the currency expressed in MAD (MAD = 1).
 * Rough starting values (consistent with SAR/AED dollar pegs), NOT live quotes:
 * the user can override them in the app (finance.js -> setRates) and each transaction freezes its own rate. */
export const CURRENCIES = Object.freeze([
  { code: "MAD", symbol: "DH", ar: "درهم", decimals: 2, rate: 1 },
  { code: "EUR", symbol: "€", ar: "يورو", decimals: 2, rate: 10.8 },
  { code: "USD", symbol: "$", ar: "دولار", decimals: 2, rate: 9.4 },
  { code: "SAR", symbol: "ر.س", ar: "ريال سعودي", decimals: 2, rate: 2.5 },
  { code: "AED", symbol: "د.إ", ar: "درهم إماراتي", decimals: 2, rate: 2.56 },
  { code: "GBP", symbol: "£", ar: "جنيه إسترليني", decimals: 2, rate: 12.5 },
  { code: "CNY", symbol: "¥", ar: "يوان", decimals: 2, rate: 1.3 },
]);
export const CURRENCY_BY_CODE = Object.freeze(Object.fromEntries(CURRENCIES.map((c) => [c.code, c])));

/* ---------------- accounts & transactions ---------------- */
// liability: a negative balance means money owed (counted in net worth as a liability, not as an asset).
export const ACCOUNT_TYPES = Object.freeze([
  { id: "bank", icon: "🏦", liability: false, color: "#0ea5e9" },
  { id: "cash", icon: "💵", liability: false, color: "#0f766e" },
  { id: "virtual", icon: "📱", liability: false, color: "#14b8a6" },
  { id: "credit_card", icon: "💳", liability: true, color: "#ef4444" },
  { id: "savings", icon: "🐖", liability: false, color: "#a855f7" },
]);
export const ACCOUNT_TYPE_IDS = Object.freeze(ACCOUNT_TYPES.map((a) => a.id));
export const TX_TYPES = Object.freeze({ expense: "expense", income: "income", transfer: "transfer" });
export const RECURRENCE = Object.freeze(["weekly", "monthly", "quarterly", "yearly"]);
export const BUDGET_MODES = Object.freeze({ split: "split", envelope: "envelope" });

// Accounts created automatically; they also receive v11.1 data (wallet "cash" -> acc_cash, "card" -> acc_bank).
export const DEFAULT_ACCOUNT_IDS = Object.freeze({ cash: "acc_cash", bank: "acc_bank" });
export const LEGACY_WALLET_TO_ACCOUNT = Object.freeze({ cash: "acc_cash", card: "acc_bank" });

/* ---------------- budget groups & categories ---------------- */
// `legacy` = the v11.1 short code (nec / sav / per); `pct` = default Smart Split share.
export const BUDGET_GROUPS = Object.freeze([
  { id: "necessities", legacy: "nec", pct: 60, color: "#0ea5e9", icon: "🏠" },
  { id: "debts_savings", legacy: "sav", pct: 20, color: "#a855f7", icon: "🐖" },
  { id: "personal", legacy: "per", pct: 20, color: "#f59e0b", icon: "🎉" },
]);
export const DEFAULT_SPLIT = Object.freeze([60, 20, 20]);

// `key` is the v11.1 Arabic key — it stays the stored value so existing data keeps matching.
// `id` is a stable slug for locales.json (e.g. "cat.food"). Order = v11.1 order.
export const DEFAULT_CATEGORIES = Object.freeze([
  { key: "التقدية", id: "food", group: "necessities", color: "#0f766e", icon: "🛒" },
  { key: "الكراء", id: "rent", group: "necessities", color: "#6366f1", icon: "🏠" },
  { key: "السلف", id: "loans", group: "debts_savings", color: "#a855f7", icon: "🤝" },
  { key: "فواتير وتعبئة", id: "bills_topup", group: "necessities", color: "#f59e0b", icon: "🧾" },
  { key: "طرونسبور/مازوط", id: "transport_fuel", group: "necessities", color: "#0ea5e9", icon: "🚕" },
  { key: "صحة", id: "health", group: "necessities", color: "#ef4444", icon: "💊" },
  { key: "مناسبات", id: "events", group: "personal", color: "#ec4899", icon: "🎁" },
  { key: "مقهى وترفيه", id: "cafe_fun", group: "personal", color: "#8b5cf6", icon: "☕" },
  { key: "تسديد ديون", id: "debt_payment", group: "debts_savings", color: "#64748b", icon: "💸" },
  { key: "ادخار", id: "saving", group: "debts_savings", color: "#10b981", icon: "🐖" },
  { key: "الكراء/السلف", id: "rent_loans", group: "necessities", color: "#818cf8", icon: "🏘️" },
]);
export const CATEGORY_BY_KEY = Object.freeze(Object.fromEntries(DEFAULT_CATEGORIES.map((c) => [c.key, c])));
export const SPECIAL_CATEGORIES = Object.freeze({ debt: "تسديد ديون", savings: "ادخار", lend: "السلف" });
export const CAPS_EXCLUDED_CATEGORIES = Object.freeze(["الكراء/السلف", "ادخار"]);

/* ---------------- colour palettes ---------------- */
export const CUSTOM_CATEGORY_PALETTE = Object.freeze(["#14b8a6", "#f97316", "#84cc16", "#06b6d4", "#d946ef", "#a16207", "#e11d48", "#4f46e5"]);
export const CHART_PALETTE = Object.freeze(["#0f766e", "#6366f1", "#a855f7", "#f59e0b", "#0ea5e9", "#ef4444", "#ec4899", "#8b5cf6", "#64748b", "#10b981", "#818cf8", "#14b8a6", "#f97316", "#84cc16", "#06b6d4"]);
export const ACCOUNT_COLORS = Object.freeze(["#0ea5e9", "#0f766e", "#ef4444", "#a855f7", "#f59e0b", "#10b981", "#6366f1", "#ec4899"]);
export const BRAND = Object.freeze({ primary: "#047857", primaryDark: "#065f46", gold: "#d4a017", background: "#f4f6f5", ok: "#16a34a", warn: "#eab308", danger: "#dc2626" });

/* ---------------- limits ---------------- */
export const LIMITS = Object.freeze({ maxCatchUp: 12, maxDebtMonths: 1200, maxEnvelopeMonths: 120, rollbackToleranceDays: 1 });
