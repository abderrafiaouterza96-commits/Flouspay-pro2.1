// FlousPay v12.0 — finance.js
// Pure financial ledger engine + locked async database mutators over store.js.
import { db, uid, withWriteLock, envelopeRowId } from "./db.js";
import { kvGet, readTable, readArchive, writeBatchUnlocked as writeBatch, putReceiptUnlocked as putReceipt, getReceiptDataUrl, createBackup } from "./store.js";
import {
  CURRENCIES, CURRENCY_BY_CODE, DEFAULT_MAIN_CURRENCY, DEFAULT_SPLIT, ACCOUNT_TYPES, TX_TYPES,
  RECURRENCE, BUDGET_GROUPS, BUDGET_MODES, DEFAULT_CATEGORIES, CATEGORY_BY_KEY, SPECIAL_CATEGORIES,
  CUSTOM_CATEGORY_PALETTE, DEFAULT_ACCOUNT_IDS, LEGACY_WALLET_TO_ACCOUNT, LIMITS,
} from "./constants.js";

export class FinanceError extends Error {
  constructor(code, detail) { super(code); this.name = "FinanceError"; this.code = code; if (detail) Object.assign(this, detail); }
}

/* ================================ dates & numbers ================================ */
const p2 = (n) => String(n).padStart(2, "0");
const utc = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
export const r2 = (x, decimals = 2) => {
  const factor = 10 ** decimals;
  return Math.round((Number(x) + Number.EPSILON * (Number(x) < 0 ? -1 : 1)) * factor) / factor;
};
export const toMinor = (x, decimals = 2) => Math.round(Number(x || 0) * (10 ** decimals));
export const fromMinor = (n, decimals = 2) => Number(n || 0) / (10 ** decimals);
export const roundCurrency = (x, code) => r2(x, (CURRENCY_BY_CODE[code] && CURRENCY_BY_CODE[code].decimals) ?? 2);

export function newOpId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return "op" + b64;
}
export const opTxId = (opId) => (opId ? "op-" + String(opId).slice(0, 150).replace(/\//g, "_") : undefined);

export const todayStr = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
export const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
export const monthOf = (d) => String(d || "").slice(0, 7);
export const addMonths = (m, n) => { const d = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}`; };
export const daysInMonth = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
export const clampDay = (m, day) => `${m}-${p2(Math.min(Math.max(1, Math.floor(+day || 1)), daysInMonth(m)))}`;
export const endOfMonth = (m) => `${m}-${p2(daysInMonth(m))}`;
export const addDays = (d, n) => { const t = new Date(utc(d) + n * 864e5); return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`; };
export const dayDiff = (a, b) => Math.round((utc(b) - utc(a)) / 864e5);
const weekday = (d) => new Date(utc(d)).getUTCDay();
export const monthRange = (a, b) => { const o = []; for (let m = a; m <= b && o.length < 600; m = addMonths(m, 1)) o.push(m); return o; };
const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
const remainingOf = (d) => Math.max((+d.total || 0) - (+d.paid || 0), 0);
const txType = (t) => t.type || TX_TYPES.expense;
const typeInfo = (id) => ACCOUNT_TYPES.find((a) => a.id === id) || ACCOUNT_TYPES[0];

export const normalizeText = (s) =>
  String(s || "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");

/* ================================ derived counters ================================ */
const CNT = {
  debts: { f: "paid", b: "paidBase", link: "debtId", match: () => true },
  lent: { f: "paid", b: "paidBase", link: "lentId", match: (t) => t.kind === "lent_repayment" },
  goals: { f: "saved", b: "savedBase", link: "goalId", match: () => true },
};

function appliedOf(L, t, kind, rec) {
  if (Number.isFinite(t.applied)) return +t.applied;
  const v = txMain(L, t);
  return r2(kind === "debts" ? v * rateRel(L, L.main, rec.currency || L.main) : v);
}

export function deriveCounters(L, kind, records) {
  const c = CNT[kind], by = new Map();
  for (const t of L.tx) { const id = t[c.link]; if (id && c.match(t)) { if (!by.has(id)) by.set(id, []); by.get(id).push(t); } }
  return records.map((rec) => {
    if (!rec || typeof rec !== "object") return rec;
    const lin = by.get(rec.id) || [], sumLin = sum(lin, (t) => appliedOf(L, t, kind, rec));
    const base = Number.isFinite(rec[c.b]) ? rec[c.b] : r2((+rec[c.f] || 0) - sumLin);
    const totalPaid = Math.max(0, r2(base + sumLin));
    const target = Number.isFinite(rec.total) ? +rec.total : null;
    const overpaid = target != null ? Math.max(0, r2(totalPaid - target)) : 0;
    return {
      ...rec,
      [c.b]: base,
      [c.f]: totalPaid,
      ...(overpaid > 0.005 ? { overpayment: true, overpaid } : { overpayment: false, overpaid: 0 }),
    };
  });
}

/* ================================ ledger (pure) ================================ */
export function buildLedger({ tx = [], debts = [], lent = [], fixed = [], goals = [], wd = [], accounts = [], settings = {}, cfg = {}, envelopes = {}, custom = [], legacyIncome = 0, archive = [] } = {}) {
  const st = { cur: DEFAULT_MAIN_CURRENCY, split: [...DEFAULT_SPLIT], pd: 1, pay: 0, snow: false, lw: "cash", caps: {}, ...settings };
  if (!st.cur) st.cur = DEFAULT_MAIN_CURRENCY;
  const c = { mode: BUDGET_MODES.split, rollover: true, rates: {}, incomeMigrated: false, ...cfg };
  const rates = { ...Object.fromEntries(CURRENCIES.map((x) => [x.code, x.rate])), ...c.rates };
  const L = { tx, debts, lent, fixed, goals, wd, accounts, settings: st, cfg: c, rates, envelopes, custom, legacyIncome: +legacyIncome || 0, archive, main: st.cur };
  L.accById = new Map(accounts.map((a) => [a.id, a]));
  L.debts = deriveCounters(L, "debts", debts);
  L.lent = deriveCounters(L, "lent", lent);
  L.goals = deriveCounters(L, "goals", goals);
  L.ix = { expense: {}, income: {}, incomeCount: {}, nonOp: {}, savTransfer: {} };
  for (const t of tx) {
    if (!t.date) continue;
    const m = monthOf(t.date), v = txMain(L, t), type = txType(t), ix = L.ix;
    if (type === "expense") { const e = (ix.expense[m] ||= {}); e[t.cat] = (e[t.cat] || 0) + v; }
    else if (type === "income") {
      if (t.nonOperating) ix.nonOp[m] = (ix.nonOp[m] || 0) + v;
      else { ix.income[m] = (ix.income[m] || 0) + v; ix.incomeCount[m] = (ix.incomeCount[m] || 0) + 1; }
    } else if (type === "transfer" && t.goalId) ix.savTransfer[m] = (ix.savTransfer[m] || 0) + v;
  }
  return L;
}

/* ---------- currency ---------- */
export const rateOf = (L, code) => (L.rates[code] > 0 ? L.rates[code] : 1);
export const rateRel = (L, from, to) => (from === to ? 1 : rateOf(L, from) / rateOf(L, to));
export const convert = (L, amount, from, to) => amount * rateRel(L, from, to);
export const toMain = (L, amount, cur) => amount * rateRel(L, cur || L.main, L.main);
const accId = (L, t) => t.account || LEGACY_WALLET_TO_ACCOUNT[t.w] || DEFAULT_ACCOUNT_IDS.bank;
const accCur = (L, id) => (L.accById.get(id) || {}).currency || L.main;

export function txMain(L, t) {
  const cur = accCur(L, accId(L, t));
  return t.amount * (t.rate > 0 ? t.rate : rateRel(L, cur, L.main));
}

/* ---------- categories ---------- */
export function allCategories(L) {
  return [
    ...DEFAULT_CATEGORIES,
    ...(L.custom || []).map((c, i) => ({
      key: c.key, id: c.key, ar: c.ar, fr: c.fr, en: c.en,
      group: c.group || c.grp || "personal",
      color: c.color || CUSTOM_CATEGORY_PALETTE[i % CUSTOM_CATEGORY_PALETTE.length],
      icon: c.icon || "🏷️",
      custom: true,
    })),
  ];
}
export const groupOfCat = (L, key) => {
  const found = CATEGORY_BY_KEY[key] || (L.custom || []).find((c) => c.key === key);
  return (found && (found.group || found.grp)) || "personal";
};

/* ================================ balances & net worth ================================ */
export function balances(L, { asOf = todayStr() } = {}) {
  const b = {};
  for (const a of L.accounts) b[a.id] = +a.openingBalance || 0;
  const add = (id, v) => { b[id] = (b[id] || 0) + v; };
  for (const t of L.tx) {
    if (!t.date || t.date > asOf) continue;
    const type = txType(t), id = accId(L, t);
    if (type === "expense") add(id, -t.amount);
    else if (type === "income") add(id, t.amount);
    else if (type === "transfer" && t.toAccount) {
      add(id, -t.amount);
      add(t.toAccount, t.toAmount ?? t.amount * rateRel(L, accCur(L, id), accCur(L, t.toAccount)));
    }
  }
  for (const k of Object.keys(b)) b[k] = r2(b[k]);
  return b;
}

export function accountsView(L, opts) {
  const b = balances(L, opts);
  const views = L.accounts.map((a) => ({
    ...a,
    balance: b[a.id] ?? 0,
    balanceMain: r2(toMain(L, b[a.id] ?? 0, a.currency)),
  }));
  // Include any orphaned account balances from missing/un-synced account records so funds never vanish silently
  for (const [id, bal] of Object.entries(b)) {
    if (!L.accById.has(id) && Math.abs(bal) > 0.0001) {
      views.push({ id, name: id, type: "bank", currency: L.main, openingBalance: 0, orphan: true, balance: bal, balanceMain: r2(bal) });
    }
  }
  return views;
}
export const totalBalanceMain = (L, opts) => r2(sum(accountsView(L, opts), (a) => a.balanceMain));

const recordDay = (rec) => {
  if (isDate(rec.date)) return rec.date;
  if (rec.createdAt > 0) return todayStr(new Date(rec.createdAt));
  return null;
};

/** Net worth = assets + money lent − debts − credit-card balances owed. Excludes post-asOf debts/lent and backdates payments accurately. */
export function netWorth(L, { asOf = todayStr(), now = todayStr() } = {}) {
  let assets = 0, cardDebt = 0;
  for (const a of accountsView(L, { asOf })) {
    if (typeInfo(a.type).liability && a.balanceMain < 0) cardDebt += -a.balanceMain;
    else assets += a.balanceMain;
  }
  const activeDebtIds = new Set();
  const activeLentIds = new Set();
  let debts = 0, lent = 0;
  for (const d of L.debts) {
    const cd = recordDay(d);
    if (asOf < now && cd && cd > asOf) continue;
    activeDebtIds.add(d.id);
    debts += toMain(L, remainingOf(d), d.currency);
  }
  for (const l of L.lent) {
    const cd = recordDay(l);
    if (asOf < now && cd && cd > asOf) continue;
    activeLentIds.add(l.id);
    lent += toMain(L, remainingOf(l), l.currency);
  }
  if (asOf < now) {
    for (const t of L.tx) {
      if (!t.date || t.date <= asOf) continue;
      const v = txMain(L, t);
      if (txType(t) === "expense" && (t.kind === "debt_payment" || t.cat === SPECIAL_CATEGORIES.debt)) {
        if (!t.debtId || activeDebtIds.has(t.debtId)) debts += v;
      }
      if (t.kind === "lent_repayment" && (!t.lentId || activeLentIds.has(t.lentId))) lent += v;
      if (t.kind === "lend" && (!t.lentId || activeLentIds.has(t.lentId))) lent -= v;
    }
  }
  debts = Math.max(0, debts); lent = Math.max(0, lent);
  return { asOf, assets: r2(assets), lent: r2(lent), debts: r2(debts), cardDebt: r2(cardDebt), netWorth: r2(assets + lent - debts - cardDebt) };
}

/* ================================ month totals & budgets ================================ */
export function monthTotals(L, month) {
  const byCat = {}, byGroup = {};
  let expense = 0;
  for (const [cat, v] of Object.entries(L.ix.expense[month] || {})) {
    byCat[cat] = r2(v); expense += v;
    const g = groupOfCat(L, cat); byGroup[g] = (byGroup[g] || 0) + v;
  }
  for (const g of Object.keys(byGroup)) byGroup[g] = r2(byGroup[g]);
  const income = L.ix.income[month] || 0;
  return { month, income: r2(income), incomeCount: L.ix.incomeCount[month] || 0, expense: r2(expense), net: r2(income - expense), byCat, byGroup, repayments: r2(L.ix.nonOp[month] || 0), savingsTransfers: r2(L.ix.savTransfer[month] || 0) };
}

export function monthIncome(L, month) {
  if (L.ix.incomeCount[month]) return r2(L.ix.income[month]);
  return !L.cfg.incomeMigrated && L.legacyIncome > 0 ? L.legacyIncome : 0;
}

export function smartSplit(L, month) {
  const inc = monthIncome(L, month), tot = monthTotals(L, month), split = L.settings.split;
  const groups = BUDGET_GROUPS.map((g, i) => {
    const budget = r2((inc * split[i]) / 100);
    const spent = r2((tot.byGroup[g.id] || 0) + (g.id === "debts_savings" ? tot.savingsTransfers : 0));
    const ratio = budget > 0 ? spent / budget : null;
    return { id: g.id, legacy: g.legacy, color: g.color, pct: split[i], budget, spent, remaining: r2(budget - spent), ratio, status: ratio == null ? "none" : ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "ok" };
  });
  return { month, mode: BUDGET_MODES.split, income: inc, groups };
}

export function envelopeState(L, month) {
  const keys = Object.keys(L.envelopes).sort();
  let first = keys.length && keys[0] < month ? keys[0] : month;
  if (monthRange(first, month).length > LIMITS.maxEnvelopeMonths) first = addMonths(month, -(LIMITS.maxEnvelopeMonths - 1));
  const cats = new Set(allCategories(L).map((c) => c.key));
  for (const m of Object.values(L.envelopes)) for (const c of Object.keys(m)) cats.add(c);
  for (const m of monthRange(first, month)) for (const c of Object.keys(L.ix.expense[m] || {})) cats.add(c);
  const carry = {}, rollover = L.cfg.rollover !== false;
  let ready = 0, rows = [];
  for (const m of monthRange(first, month)) {
    const asg = L.envelopes[m] || {};
    ready += monthIncome(L, m) - sum(Object.values(asg), (x) => +x || 0);
    const cur = [...cats].map((cat) => {
      const rolloverIn = rollover ? carry[cat] || 0 : 0, assigned = +asg[cat] || 0, spent = (L.ix.expense[m] || {})[cat] || 0;
      const available = rolloverIn + assigned - spent;
      carry[cat] = available;
      return { cat, group: groupOfCat(L, cat), rolloverIn: r2(rolloverIn), assigned: r2(assigned), spent: r2(spent), available: r2(available) };
    });
    if (m === month) rows = cur;
  }
  const totals = { rolloverIn: r2(sum(rows, (r) => r.rolloverIn)), assigned: r2(sum(rows, (r) => r.assigned)), spent: r2(sum(rows, (r) => r.spent)), available: r2(sum(rows, (r) => r.available)) };
  return { month, mode: BUDGET_MODES.envelope, rollover, readyToAssign: r2(ready), rows, totals };
}

export function categoryCapsStatus(L, month) {
  const caps = L.settings.caps || {}, tot = monthTotals(L, month);
  const out = [];
  for (const [cat, capVal] of Object.entries(caps)) {
    const cap = +capVal || 0;
    if (!(cap > 0)) continue;
    const spent = tot.byCat[cat] || 0;
    const ratio = spent / cap;
    out.push({
      cat,
      cap: r2(cap),
      spent: r2(spent),
      remaining: r2(cap - spent),
      pct: r2(ratio * 100),
      status: ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "ok",
    });
  }
  return out.sort((a, b) => b.pct - a.pct);
}

/* ================================ recurring bills ================================ */
const ruleAccount = (L, r) => r.account || LEGACY_WALLET_TO_ACCOUNT[r.w || "card"];
export function lastGenerated(r, now) {
  if (r.lastDue) return r.lastDue;
  if (r.last) return clampDay(r.last, r.day || 1);
  if (r.start) return addDays(r.start, -1);
  return (r.freq || "monthly") === "weekly" ? addDays(now, -1) : addDays(`${monthOf(now)}-01`, -1);
}
export function occurrences(rule, after, upTo, max = 400) {
  const out = [], freq = rule.freq || "monthly";
  const lo = rule.start && addDays(rule.start, -1) > after ? addDays(rule.start, -1) : after;
  const hi = rule.end && rule.end < upTo ? rule.end : upTo;
  if (lo >= hi) return out;
  if (freq === "weekly") {
    const wd = rule.weekday ?? (rule.start ? weekday(rule.start) : 1);
    let d = addDays(lo, 1); d = addDays(d, (wd - weekday(d) + 7) % 7);
    for (; d <= hi && out.length < max; d = addDays(d, 7)) out.push(d);
    return out;
  }
  const step = freq === "monthly" ? 1 : freq === "quarterly" ? 3 : 12;
  const anchor = rule.month ?? (rule.start ? +rule.start.slice(5, 7) : 1);
  const day = rule.day ?? (rule.start ? +rule.start.slice(8) : 1);
  for (let m = monthOf(lo); m <= monthOf(hi) && out.length < max; m = addMonths(m, 1)) {
    if ((((+m.slice(5, 7) - anchor) % step) + step) % step !== 0) continue;
    const d = clampDay(m, day);
    if (d > lo && d <= hi) out.push(d);
  }
  return out;
}
const ruleMain = (L, r) => toMain(L, r.amount, accCur(L, ruleAccount(L, r)));

/* ================================ debts: snowball & alerts ================================ */
const dateAfterMonths = (now, n) => clampDay(addMonths(monthOf(now), n), +now.slice(8, 10));
export function getDebtFreeDate(L, { monthlyPayment = L.settings.pay, strategy, now = todayStr() } = {}) {
  const P = Math.max(0, +monthlyPayment || 0);
  strategy = strategy || (L.settings.snow ? "snowball" : "listed");
  const ds = L.debts.map((d) => ({ id: d.id, name: d.name, bal: toMain(L, remainingOf(d), d.currency), apr: +d.apr || 0, min: +d.minPay || 0, free: null }))
    .filter((d) => d.bal > 0.005);
  const base = { strategy, monthlyPayment: P, totalRemaining: r2(sum(ds, (d) => d.bal)) };
  if (!ds.length) return { ...base, feasible: true, months: 0, date: now, interestPaid: 0, schedule: [] };
  if (P <= 0 && !ds.some((d) => d.min > 0)) return { ...base, feasible: false, reason: "NO_PAYMENT", months: null, date: null, interestPaid: 0, schedule: [] };
  const start = ds.map((d) => ({ id: d.id, name: d.name, remaining: r2(d.bal) }));
  const order = () => {
    const a = ds.filter((d) => d.bal > 0.005);
    if (strategy === "snowball") a.sort((x, y) => x.bal - y.bal);
    else if (strategy === "avalanche") a.sort((x, y) => y.apr - x.apr || x.bal - y.bal);
    return a;
  };
  let m = 0, interest = 0;
  while (ds.some((d) => d.bal > 0.005) && m < LIMITS.maxDebtMonths) {
    m++;
    let pool = P;
    for (const d of ds) if (d.bal > 0.005) { const i = (d.bal * d.apr) / 1200; d.bal += i; interest += i; }
    for (const d of ds) if (d.bal > 0.005 && d.min > 0) { const pay = Math.min(d.min, d.bal); d.bal -= pay; pool -= pay; }
    for (const d of order()) { if (pool <= 0.005) break; const pay = Math.min(pool, d.bal); d.bal -= pay; pool -= pay; }
    for (const d of ds) if (d.bal <= 0.005 && d.free == null) { d.bal = 0; d.free = m; }
  }
  const feasible = ds.every((d) => d.free != null);
  const schedule = ds.map((d, i) => ({ ...start[i], payoffMonth: d.free, payoffDate: d.free ? dateAfterMonths(now, d.free) : null }))
    .sort((a, b) => (a.payoffMonth ?? 1e9) - (b.payoffMonth ?? 1e9));
  return { ...base, feasible, months: feasible ? m : null, date: feasible ? dateAfterMonths(now, m) : null, interestPaid: r2(interest), schedule, ...(feasible ? {} : { reason: "NEVER_PAID_OFF" }) };
}

export function dueAlerts(L, now = todayStr(), horizonDays = 3) {
  const out = [];
  for (const d of L.debts) {
    const rem = remainingOf(d);
    if (!(rem > 0) || !isDate(d.due)) continue;
    const diff = dayDiff(now, d.due);
    if (diff <= horizonDays) {
      out.push({
        id: d.id, name: d.name, due: d.due, remaining: r2(rem), currency: d.currency || L.main,
        daysDelta: diff, status: diff < 0 ? "overdue" : diff === 0 ? "today" : diff === 1 ? "tomorrow" : "soon",
      });
    }
  }
  return out.sort((a, b) => a.daysDelta - b.daysDelta);
}

/* ================================ analytics & search ================================ */
export function safeDailyBudget(L, month, now = todayStr()) {
  const cur = monthOf(now), dim = daysInMonth(month), PD = Math.min(31, Math.max(1, +L.settings.pd || 1));
  const inc = monthIncome(L, month), tot = monthTotals(L, month);
  let days = month === cur ? dim - +now.slice(8) + 1 : month > cur ? dim : 0;
  let remaining = inc - tot.expense;
  if (PD > 1 && month === cur) {
    let start = clampDay(cur, PD), next;
    if (now >= start) next = clampDay(addMonths(cur, 1), PD); else { next = start; start = clampDay(addMonths(cur, -1), PD); }
    days = Math.max(1, dayDiff(now, next));
    remaining = inc - sum(L.tx.filter((t) => txType(t) === "expense" && t.date >= start && t.date <= now), (t) => txMain(L, t));
  }
  if (L.cfg.mode === BUDGET_MODES.envelope) remaining = envelopeState(L, month).totals.available;
  return { month, days, remaining: r2(remaining), perDay: days ? r2(Math.max(remaining, 0) / days) : null, over: remaining < 0 };
}

export function forecast(L, month, now = todayStr()) {
  if (month !== monthOf(now)) return { applicable: false, month };
  const el = +now.slice(8), dim = daysInMonth(month), tot = monthTotals(L, month), inc = monthIncome(L, month);
  const variable = sum(L.tx.filter((t) => txType(t) === "expense" && monthOf(t.date || "") === month && !t.fx && !t.recurringId), (t) => txMain(L, t));
  const avg = variable / el;
  const pending = sum(L.fixed.filter((r) => !r.paused), (r) => occurrences(r, lastGenerated(r, now), endOfMonth(month)).length * ruleMain(L, r));
  const projected = tot.expense + avg * (dim - el) + pending;
  return { applicable: true, month, income: inc, spent: tot.expense, variableSpent: r2(variable), avgDaily: r2(avg), pendingBills: r2(pending), projected: r2(projected), diff: r2(inc - projected), status: inc <= 0 ? "no_income" : inc - projected >= 0 ? "surplus" : "deficit" };
}

const delta = (cur, prev) => ({ cur: r2(cur), prev: r2(prev), diff: r2(cur - prev), pct: prev ? r2(((cur - prev) / Math.abs(prev)) * 100) : null });
export function compareMonths(L, month, prev = addMonths(month, -1), { asOfDay = null } = {}) {
  const a = monthTotals(L, month), b = monthTotals(L, prev);
  const cats = [...new Set([...Object.keys(a.byCat), ...Object.keys(b.byCat)])];
  let samePeriodPrev = b.expense;
  if (asOfDay != null) {
    const cap = p2(Math.min(31, Math.max(1, +asOfDay || 1)));
    samePeriodPrev = r2(sum(L.tx.filter((t) => txType(t) === "expense" && monthOf(t.date) === prev && String(t.date).slice(8, 10) <= cap), (t) => txMain(L, t)));
  }
  return {
    month, prev,
    income: delta(monthIncome(L, month), monthIncome(L, prev)),
    expense: delta(a.expense, b.expense),
    samePeriodExpense: delta(a.expense, samePeriodPrev),
    net: delta(a.net, b.net),
    byCat: cats.map((cat) => ({ cat, ...delta(a.byCat[cat] || 0, b.byCat[cat] || 0) })).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)),
  };
}

export function monthlyStats(L, month, now = todayStr()) {
  const cur = monthOf(now), dim = daysInMonth(month);
  const el = month === cur ? +now.slice(8, 10) : month < cur ? dim : 0;
  const list = L.tx.filter((t) => txType(t) === "expense" && monthOf(t.date) === month);
  const total = sum(list, (t) => txMain(L, t));
  let biggest = null;
  const byWeekday = [0, 0, 0, 0, 0, 0, 0];
  for (const t of list) {
    const v = txMain(L, t);
    if (!biggest || v > biggest.mainAmount) biggest = { ...t, mainAmount: r2(v) };
    if (isDate(t.date)) byWeekday[weekday(t.date)] += v;
  }
  const maxWdVal = Math.max(...byWeekday);
  return {
    month, count: list.length, total: r2(total), biggest,
    topWeekday: maxWdVal > 0 ? byWeekday.indexOf(maxWdVal) : -1,
    topWeekdayAmount: r2(maxWdVal),
    dailyAvg: el > 0 ? r2(total / el) : 0,
  };
}

export function weeklyReport(L, asOf = todayStr()) {
  const from = addDays(asOf, -6);
  const txs = L.tx.filter((t) => t.date && t.date >= from && t.date <= asOf);
  let income = 0, expense = 0;
  const byCat = {}, byDay = {};
  for (let i = 0; i < 7; i++) byDay[addDays(from, i)] = 0;
  for (const t of txs) {
    const v = txMain(L, t), ty = txType(t);
    if (ty === "expense") { expense += v; byCat[t.cat] = (byCat[t.cat] || 0) + v; byDay[t.date] = (byDay[t.date] || 0) + v; }
    else if (ty === "income" && !t.nonOperating) income += v;
  }
  for (const k of Object.keys(byCat)) byCat[k] = r2(byCat[k]);
  for (const k of Object.keys(byDay)) byDay[k] = r2(byDay[k]);
  return { from, to: asOf, income: r2(income), expense: r2(expense), net: r2(income - expense), byCat, byDay, count: txs.length };
}

export function searchTransactions(L, { month, query, cat, account, type, fromDate, toDate } = {}) {
  const q = normalizeText(query || "").trim();
  const catNameMap = new Map(allCategories(L).map((c) => [c.key, `${c.key} ${c.ar || ""} ${c.fr || ""} ${c.en || ""}`]));
  return L.tx.filter((t) => {
    if (month && monthOf(t.date) !== month) return false;
    if (fromDate && (!t.date || t.date < fromDate)) return false;
    if (toDate && (!t.date || t.date > toDate)) return false;
    if (cat && t.cat !== cat) return false;
    if (type && txType(t) !== type) return false;
    if (account && accId(L, t) !== account && t.toAccount !== account) return false;
    if (q) {
      const hay = normalizeText(`${catNameMap.get(t.cat) || t.cat || ""} ${t.note || ""} ${t.amount} ${t.date}`);
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function cashFlow(L, fromMonth, toMonth) {
  return monthRange(fromMonth, toMonth).map((m) => {
    const t = monthTotals(L, m);
    return { month: m, opening: totalBalanceMain(L, { asOf: endOfMonth(addMonths(m, -1)) }), inflow: t.income, repayments: t.repayments, outflow: t.expense,
      net: r2(t.income + t.repayments - t.expense), closing: totalBalanceMain(L, { asOf: endOfMonth(m) }) };
  });
}
export function netWorthSeries(L, fromMonth, toMonth, now = todayStr()) {
  return monthRange(fromMonth, toMonth).map((m) => ({ month: m, ...netWorth(L, { asOf: endOfMonth(m) < now ? endOfMonth(m) : now, now }) }));
}
export const goalProgress = (g) => ({ saved: +g.saved || 0, target: +g.target || 0, pct: g.target > 0 ? r2(Math.min(100, ((+g.saved || 0) / g.target) * 100)) : 0, remaining: r2(Math.max(0, (+g.target || 0) - (+g.saved || 0))) });

export function annualSummary(L, year) {
  const y = String(year), mp = {};
  for (const a of (L.archive || [])) {
    if (String(a.month || "").startsWith(y + "-")) {
      mp[+a.month.slice(5, 7)] = { month: a.month, spent: +a.spent || 0, income: +a.income || 0, saved: Math.max(0, (+a.income || 0) - (+a.spent || 0)), archived: true };
    }
  }
  for (let i = 1; i <= 12; i++) {
    if (mp[i]) continue;
    const m = `${y}-${p2(i)}`;
    const t = monthTotals(L, m), inc = monthIncome(L, m);
    if (t.expense > 0 || t.incomeCount > 0) mp[i] = { month: m, spent: t.expense, income: inc, saved: Math.max(0, r2(inc - t.expense)), archived: false };
  }
  return mp;
}

export function transactionsToCsv(L, rows = L.tx, { header = "Date,Type,Category,Amount,Account,Note", translateCat = (c) => c || "" } = {}) {
  const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const sorted = [...rows].sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  const lines = [header, ...sorted.map((x) => [
    x.date || "",
    txType(x),
    escCsv(translateCat(x.cat || "")),
    x.amount,
    escCsv((L.accById.get(accId(L, x)) || {}).name || accId(L, x)),
    escCsv(x.note || ""),
  ].join(","))];
  return "\uFEFF" + lines.join("\n");
}

export function overview(L, month, now = todayStr()) {
  const asOfDay = month === monthOf(now) ? +now.slice(8, 10) : null;
  return {
    month, mode: L.cfg.mode, main: L.main, accounts: accountsView(L, { asOf: now }), netWorth: netWorth(L, { asOf: now, now }),
    totals: monthTotals(L, month), income: monthIncome(L, month),
    budget: L.cfg.mode === BUDGET_MODES.envelope ? envelopeState(L, month) : smartSplit(L, month),
    caps: categoryCapsStatus(L, month),
    daily: safeDailyBudget(L, month, now), forecast: forecast(L, month, now), comparison: compareMonths(L, month, addMonths(month, -1), { asOfDay }),
    stats: monthlyStats(L, month, now), debtFree: getDebtFreeDate(L, { now }), dueAlerts: dueAlerts(L, now),
    goals: L.goals.map((g) => ({ ...g, ...goalProgress(g) })),
  };
}

/* ================================ I/O: loading (normalized + legacy fallback) ================================ */
const defaultAccounts = (cur) => [
  { id: DEFAULT_ACCOUNT_IDS.cash, name: "Cash", type: "cash", currency: cur, openingBalance: 0, color: "#0f766e", order: 0 },
  { id: DEFAULT_ACCOUNT_IDS.bank, name: "Bank", type: "bank", currency: cur, openingBalance: 0, color: "#0ea5e9", order: 1 },
];

async function readNormalizedAccounts() {
  const rows = await readTable("accounts");
  if (rows.length) return rows.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  const legacyAcc = await kvGet("fin.accounts", null);
  if (legacyAcc && legacyAcc.length) {
    await writeBatch({ put: { accounts: legacyAcc } });
    return legacyAcc;
  }
  return [];
}

async function readNormalizedEnvelopes() {
  const rows = await readTable("envelopes");
  if (rows.length) {
    const map = {};
    for (const r of rows) {
      if (!r || !r.month || !r.cat) continue;
      (map[r.month] ||= {})[r.cat] = +r.assigned || 0;
    }
    return map;
  }
  return (await kvGet("fin.envelopes", {})) || {};
}

async function _ensureDefaults() {
  const accs = await readNormalizedAccounts();
  if (accs && accs.length) return accs;
  const settings = await kvGet("settings", {});
  const fresh = defaultAccounts((settings && settings.cur) || DEFAULT_MAIN_CURRENCY);
  await writeBatch({ put: { accounts: fresh } });
  return fresh;
}
export const ensureDefaults = () => withWriteLock(_ensureDefaults);

async function loadCore() {
  const accounts = await _ensureDefaults();
  const [settings, cfg, custom] = await Promise.all([kvGet("settings", {}), kvGet("fin.cfg", {}), kvGet("custom", [])]);
  return buildLedger({ accounts, settings, cfg, custom });
}

async function _loadLedger(ensureFn = _ensureDefaults) {
  const accounts = await ensureFn();
  const [tx, debts, lent, fixed, goals, wd, archive, settings, cfg, envelopes, custom, legacyIncome] = await Promise.all([
    readTable("expenses"), readTable("debts"), readTable("lent"), readTable("fixed"), readTable("goals"), readTable("withdrawals"),
    readArchive(),
    kvGet("settings", {}), kvGet("fin.cfg", {}), readNormalizedEnvelopes(), kvGet("custom", []), kvGet("income", 0),
  ]);
  return buildLedger({ tx, debts, lent, fixed, goals, wd, accounts, settings, cfg, envelopes, custom, legacyIncome, archive });
}
export const loadLedger = () => _loadLedger(ensureDefaults);
export const getOverview = async (month = monthOf(todayStr()), now = todayStr()) => overview(await loadLedger(), month, now);
const defaultSpendAccount = (L) => {
  const pref = LEGACY_WALLET_TO_ACCOUNT[L.settings.lw];
  return (L.accById.get(pref) && pref) || (L.accounts.find((a) => !a.archived) || {}).id;
};

/* ================================ I/O: accounts ================================ */
async function _addAccount({ name, type = "bank", currency, openingBalance = 0, color, creditLimit } = {}) {
  const core = await loadCore();
  if (!name || !String(name).trim()) throw new FinanceError("BAD_NAME");
  if (!ACCOUNT_TYPES.some((a) => a.id === type)) throw new FinanceError("BAD_ACCOUNT_TYPE");
  const acc = { id: uid(), name: String(name).trim(), type, currency: currency || core.main, openingBalance: r2(+openingBalance || 0), color: color || typeInfo(type).color, order: core.accounts.length, ...(creditLimit > 0 ? { creditLimit: +creditLimit } : {}) };
  await writeBatch({ put: { accounts: [acc] } });
  return acc;
}
async function _updateAccount(id, patch) {
  const core = await loadCore(), acc = core.accById.get(id);
  if (!acc) throw new FinanceError("NO_ACCOUNT");
  if (patch.currency && patch.currency !== acc.currency && (await readTable("expenses")).some((t) => accId(core, t) === id || t.toAccount === id)) throw new FinanceError("CURRENCY_LOCKED");
  if (patch.type && !ACCOUNT_TYPES.some((a) => a.id === patch.type)) throw new FinanceError("BAD_ACCOUNT_TYPE");
  const next = { ...acc, ...patch, id };
  await writeBatch({ put: { accounts: [next] } });
  return next;
}
export const archiveAccount = (id, archived = true) => updateAccount(id, { archived });
async function _reconcileAccount(id, actualBalance, { asOf = todayStr() } = {}) {
  const L = await _loadLedger(), acc = L.accById.get(id);
  if (!acc) throw new FinanceError("NO_ACCOUNT");
  const opening = r2((+acc.openingBalance || 0) + (+actualBalance - (balances(L, { asOf })[id] ?? 0)));
  await _updateAccount(id, { openingBalance: opening });
  return opening;
}

/* ================================ I/O: transactions ================================ */
function normTx(L, t) {
  const type = t.type || TX_TYPES.expense;
  if (!Object.values(TX_TYPES).includes(type)) throw new FinanceError("BAD_TYPE");
  const amount = +t.amount;
  if (!Number.isFinite(amount) || amount <= 0) throw new FinanceError("BAD_AMOUNT");
  const date = t.date || todayStr();
  if (!isDate(date)) throw new FinanceError("BAD_DATE");
  const account = t.account || LEGACY_WALLET_TO_ACCOUNT[t.w] || defaultSpendAccount(L);
  if (!L.accById.has(account)) throw new FinanceError("NO_ACCOUNT");
  const out = { ...t, id: t.id || uid(), type, amount: r2(amount), date, account };
  const cur = accCur(L, account);
  if (type === "expense" || type === "income") {
    if (type === "expense" && !out.cat) out.cat = DEFAULT_CATEGORIES[0].key;
    if (cur !== L.main && !(out.rate > 0)) out.rate = rateRel(L, cur, L.main);
  } else {
    if (!out.toAccount || out.toAccount === account || !L.accById.has(out.toAccount)) throw new FinanceError("BAD_TRANSFER");
    out.toAmount = out.toAmount > 0 ? r2(+out.toAmount) : r2(amount * rateRel(L, cur, accCur(L, out.toAccount)));
    if (cur !== L.main && !(out.rate > 0)) out.rate = rateRel(L, cur, L.main);
  }
  return out;
}

async function _addTransaction(t) {
  const n = normTx(await loadCore(), t);
  await writeBatch({ put: { expenses: [n] } });
  return n;
}
export const addIncome = (t) => addTransaction({ ...t, type: TX_TYPES.income });
export const addTransfer = ({ from, to, ...rest }) => addTransaction({ ...rest, type: TX_TYPES.transfer, account: from, toAccount: to });

async function _addTransactionWithReceipt(t, { receiptBytes, mime = "image/jpeg", owner = "local" } = {}) {
  const n = normTx(await loadCore(), t);
  if (receiptBytes) {
    await putReceipt(n.id, receiptBytes, { mime, owner });
    n.receiptRef = n.id;
  }
  await writeBatch({ put: { expenses: [n] } });
  return n;
}

async function _splitExpense({ amount, cat, account, date = todayStr(), personName = "", note = "", opId, receiptBytes, owner = "local" } = {}) {
  const L = await loadCore();
  const total = +amount;
  if (!Number.isFinite(total) || total <= 0) throw new FinanceError("BAD_AMOUNT");
  const my = r2(total / 2), ot = r2(total - my);
  const acc = account || defaultSpendAccount(L), cur = accCur(L, acc);
  const useOpId = opId || newOpId();
  const existing = (await readTable("expenses", { includeDeleted: true })).find((x) => x.id === opTxId(useOpId));
  if (existing) {
    const lent = (await readTable("lent")).find((l) => l.id === existing.splitLentId);
    return { tx: existing, lent, duplicate: true };
  }
  const nm = String(personName || "").trim() || "Someone";
  const lentId = `lent-split-${useOpId}`;
  const lentRec = { id: lentId, name: nm, total: r2(toMain(L, ot, cur)), paid: 0, paidBase: 0, note: note || `${cat || ""} · ${total}`, due: "", date, createdAt: Date.now() };
  const tx = normTx(L, {
    id: opTxId(useOpId), type: "expense", amount: my, split: ot, splitLentId: lentId,
    cat: cat || DEFAULT_CATEGORIES[0].key, account: acc, date,
    note: note ? `${nm} · ${note}` : nm,
  });
  if (receiptBytes) {
    await putReceipt(tx.id, receiptBytes, { owner });
    tx.receiptRef = tx.id;
  }
  await writeBatch({ put: { expenses: [tx], lent: [lentRec] } });
  return { tx, lent: lentRec };
}

async function _updateTransaction(id, patch) {
  const core = await loadCore(), rows = await readTable("expenses"), old = rows.find((t) => t.id === id);
  if (!old) throw new FinanceError("NOT_FOUND");
  if ((old.debtId || old.lentId || old.goalId) && patch.amount != null && +patch.amount !== old.amount) throw new FinanceError("LINKED_TX_AMOUNT");
  const merged = { ...old, ...patch, id };
  if (merged.type === "transfer" && patch.toAmount == null && (patch.amount != null || patch.account != null || patch.toAccount != null)) delete merged.toAmount;
  const accountChanged = patch.account != null && patch.account !== old.account;
  if (accountChanged && patch.rate == null) delete merged.rate;
  const n = normTx(core, merged);

  const put = { expenses: [n] };
  if (accountChanged && (old.debtId || old.lentId || old.goalId)) {
    const [debts, lent, goals] = await Promise.all([readTable("debts"), readTable("lent"), readTable("goals")]);
    const oldCur = accCur(core, accId(core, old)), newCur = accCur(core, accId(core, n));
    if (oldCur !== newCur || patch.rate != null) {
      delete n.applied;
      const before = buildLedger({ tx: rows, debts, lent, goals, accounts: core.accounts, settings: core.settings, cfg: core.cfg });
      if (old.debtId) {
        const d = before.debts.find((x) => x.id === old.debtId);
        if (d) n.applied = r2(txMain(before, n) * rateRel(before, before.main, d.currency || before.main));
      } else if (old.lentId || old.goalId) {
        n.applied = r2(txMain(before, n));
      }
      const nextRows = rows.map((t) => (t.id === id ? n : t));
      const after = buildLedger({ tx: nextRows, debts: before.debts, lent: before.lent, goals: before.goals, accounts: core.accounts, settings: core.settings, cfg: core.cfg });
      if (old.debtId) { const d = after.debts.find((x) => x.id === old.debtId); if (d) put.debts = [d]; }
      if (old.lentId && old.kind === "lent_repayment") { const l = after.lent.find((x) => x.id === old.lentId); if (l) put.lent = [l]; }
      if (old.goalId) { const g = after.goals.find((x) => x.id === old.goalId); if (g) put.goals = [g]; }
    }
  }
  await writeBatch({ put });
  return n;
}

async function _deleteTransaction(id) {
  const core = await loadCore(), rows = await readTable("expenses"), old = rows.find((t) => t.id === id);
  if (!old) return false;
  const [debts, lent, goals] = await Promise.all([readTable("debts"), readTable("lent"), readTable("goals")]);
  const mk = (tx, d, l, g) => buildLedger({ tx, debts: d, lent: l, goals: g, accounts: core.accounts, settings: core.settings, cfg: core.cfg });
  const full = mk(rows, debts, lent, goals);
  const after = mk(rows.filter((t) => t.id !== id), full.debts, full.lent, full.goals);
  const put = {}, remove = { expenses: [id], ...(old.receiptRef ? { receipts: [old.receiptRef] } : {}) };
  if (old.debtId) { const d = after.debts.find((x) => x.id === old.debtId); if (d) put.debts = [d]; }
  if (old.lentId && old.kind === "lent_repayment") { const d = after.lent.find((x) => x.id === old.lentId); if (d) put.lent = [d]; }
  if (old.lentId && old.kind === "lend") {
    const hasRepayments = rows.some((t) => t.id !== id && t.lentId === old.lentId);
    if (hasRepayments) throw new FinanceError("LENT_HAS_REPAYMENTS");
    remove.lent = [old.lentId];
  }
  if (old.goalId) { const g = after.goals.find((x) => x.id === old.goalId); if (g) put.goals = [g]; }
  await writeBatch({ put, remove });
  return true;
}

/* ---------- variable income & carry-forward ---------- */
async function _ensureCarryForward({ toMonth = monthOf(todayStr()) } = {}) {
  const rows = await readTable("expenses"), ids = new Set(rows.map((t) => t.id)), series = new Map();
  for (const t of rows) {
    if (txType(t) !== "income" || !t.carry) continue;
    const base = t.carryOf || t.id, cur = series.get(base);
    if (!cur || t.date > cur.date) series.set(base, t);
  }
  const created = [];
  for (const [base, last] of series) {
    for (let m = addMonths(monthOf(last.date), 1); m <= toMonth; m = addMonths(m, 1)) {
      const id = `inc-${base}-${m}`;
      if (ids.has(id)) continue;
      created.push({ ...last, id, carry: true, carryOf: base, date: clampDay(m, +last.date.slice(8)) });
    }
  }
  if (created.length) await writeBatch({ put: { expenses: created } });
  return created;
}
async function _stopCarryForward(txId) {
  const rows = await readTable("expenses"), t = rows.find((x) => x.id === txId);
  if (!t) throw new FinanceError("NOT_FOUND");
  const base = t.carryOf || t.id, series = rows.filter((x) => x.carry && (x.id === base || x.carryOf === base)).map((x) => ({ ...x, carry: false }));
  await writeBatch({ put: { expenses: series } });
  return series.length;
}
async function _migrateLegacyIncome({ now = todayStr(), account } = {}) {
  const L = await _loadLedger();
  if (L.cfg.incomeMigrated || !(L.legacyIncome > 0)) return { created: 0 };
  const acc = account || DEFAULT_ACCOUNT_IDS.bank, cur = monthOf(now), arch = Object.fromEntries((await readArchive()).map((a) => [a.month, a.income]));
  const first = [...L.tx.map((t) => monthOf(t.date || cur)), ...Object.keys(arch), cur].sort()[0];
  const day = Math.min(31, Math.max(1, +L.settings.pd || 1)), put = [];
  for (const m of monthRange(first, cur)) {
    if (L.ix.incomeCount[m]) continue;
    const amount = m < cur && arch[m] != null ? +arch[m] : L.legacyIncome;
    if (amount > 0) put.push({ id: `inc-legacy-${m}`, type: "income", amount, date: clampDay(m, day), account: acc, note: "v11.1", carry: m === cur });
  }
  await writeBatch({ put: { expenses: put }, kv: { "fin.cfg": { ...L.cfg, incomeMigrated: true } } });
  return { created: put.length };
}
async function _importLegacyWithdrawals() {
  const L = await _loadLedger(), have = new Set(L.tx.map((t) => t.id));
  const put = L.wd.filter((w) => !have.has("wd-" + w.id)).map((w) => ({ id: "wd-" + w.id, type: "transfer", amount: +w.amount, date: w.date, account: DEFAULT_ACCOUNT_IDS.bank, toAccount: DEFAULT_ACCOUNT_IDS.cash, toAmount: +w.amount, note: "v11.1" }));
  if (put.length) await writeBatch({ put: { expenses: put } });
  return { created: put.length };
}

/* ================================ I/O: config, settings, archives & envelopes ================================ */
const writeCfg = async (patch) => { const c = await kvGet("fin.cfg", {}); await writeBatch({ kv: { "fin.cfg": { ...c, ...patch } } }); };
const _setBudgetMode = (mode) => { if (!Object.values(BUDGET_MODES).includes(mode)) throw new FinanceError("BAD_MODE"); return writeCfg({ mode }); };
const _setRollover = (on) => writeCfg({ rollover: !!on });
async function _setRates(partial) {
  const c = await kvGet("fin.cfg", {}), rates = { ...(c.rates || {}) };
  for (const [k, v] of Object.entries(partial)) { if (!(+v > 0)) throw new FinanceError("BAD_RATE", { code: k }); rates[k] = +v; }
  await writeBatch({ kv: { "fin.cfg": { ...c, rates, ratesUpdatedAt: Date.now() } } });
  return rates;
}

async function _assignEnvelope(month, cat, amount, { add = false } = {}) {
  const v = +amount;
  if (!Number.isFinite(v) || (!add && v < 0)) throw new FinanceError("BAD_AMOUNT");
  const id = envelopeRowId(month, cat);
  const existing = (await readTable("envelopes")).find((r) => r.id === id);
  const curVal = existing ? +existing.assigned || 0 : ((await kvGet("fin.envelopes", {}))[month] || {})[cat] || 0;
  const nextVal = r2((add ? curVal : 0) + v);
  await writeBatch({ put: { envelopes: [{ id, month, cat, assigned: nextVal }] } });
  return nextVal;
}

async function _moveEnvelope(month, fromCat, toCat, amount) {
  const v = +amount;
  if (!(v > 0) || fromCat === toCat) throw new FinanceError("BAD_AMOUNT");
  const L = await _loadLedger(), from = envelopeState(L, month).rows.find((r) => r.cat === fromCat);
  if (!from || from.available + 1e-9 < v) throw new FinanceError("INSUFFICIENT_ENVELOPE", { available: from ? from.available : 0 });
  const m = L.envelopes[month] || {};
  const fromAmt = r2((+m[fromCat] || 0) - v), toAmt = r2((+m[toCat] || 0) + v);
  await writeBatch({
    put: {
      envelopes: [
        { id: envelopeRowId(month, fromCat), month, cat: fromCat, assigned: fromAmt },
        { id: envelopeRowId(month, toCat), month, cat: toCat, assigned: toAmt },
      ],
    },
  });
}

async function _updateSettings(patch) {
  const cur = await kvGet("settings", {});
  const next = { ...cur, ...patch };
  if (next.split) {
    const sp = next.split.map((n) => +n || 0);
    if (sp.length !== 3 || sp.some((x) => x < 0) || sp.reduce((a, b) => a + b, 0) !== 100) throw new FinanceError("BAD_SPLIT");
    next.split = sp;
  }
  if (next.pd != null) next.pd = Math.min(31, Math.max(1, Math.floor(+next.pd) || 1));
  if (!next.cur) next.cur = DEFAULT_MAIN_CURRENCY;
  await writeBatch({ kv: { settings: next } });
  return next;
}

async function _setCategoryCap(cat, amount) {
  const v = +amount || 0;
  if (v < 0) throw new FinanceError("BAD_AMOUNT");
  const cur = await kvGet("settings", {});
  const caps = { ...(cur.caps || {}) };
  if (v > 0) caps[cat] = r2(v); else delete caps[cat];
  await writeBatch({ kv: { settings: { ...cur, caps } } });
  return caps;
}

async function _setLegacyIncome(amount) {
  const v = Math.max(0, +amount || 0);
  await writeBatch({ kv: { income: r2(v) } });
  return r2(v);
}

async function _addCustomCategory({ ar, fr, en, group = "personal", color, icon } = {}) {
  const a = String(ar || "").trim(), f = String(fr || ar || "").trim();
  if (!a && !f) throw new FinanceError("BAD_NAME");
  const custom = (await kvGet("custom", [])) || [];
  const names = new Set();
  for (const c of DEFAULT_CATEGORIES) { names.add(c.key.toLowerCase()); names.add(c.id.toLowerCase()); }
  for (const c of custom) { if (c.ar) names.add(c.ar.toLowerCase()); if (c.fr) names.add(c.fr.toLowerCase()); }
  if ((a && names.has(a.toLowerCase())) || (f && names.has(f.toLowerCase()))) throw new FinanceError("DUPLICATE_CATEGORY");
  const row = { key: "c_" + uid(), ar: a || f, fr: f || a, ...(en ? { en: String(en).trim() } : {}), group, ...(color ? { color } : {}), ...(icon ? { icon } : {}) };
  await writeBatch({ kv: { custom: [...custom, row] } });
  return row;
}

async function _deleteCustomCategory(key) {
  const custom = (await kvGet("custom", [])) || [];
  await writeBatch({ kv: { custom: custom.filter((c) => c.key !== key) } });
  return true;
}

async function _saveQuickButtons(list) {
  const clean = (Array.isArray(list) ? list : [])
    .filter((q) => q && (q.name || q.nk) && +q.amt > 0)
    .map((q) => ({ id: q.id || uid(), ...(q.name != null ? { name: String(q.name).trim() } : { nk: q.nk }), ...(q.ic ? { ic: q.ic } : {}), amt: r2(+q.amt), cat: q.cat || DEFAULT_CATEGORIES[0].key }));
  await writeBatch({ kv: { quick: clean } });
  return clean;
}

async function _closeMonth(month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ""))) throw new FinanceError("BAD_MONTH");
  const L = await _loadLedger();
  const tot = monthTotals(L, month);
  const inc = monthIncome(L, month);
  const split = smartSplit(L, month);
  const gMap = Object.fromEntries(split.groups.map((g) => [g.legacy, g.spent]));
  const rec = {
    month,
    income: inc,
    spent: tot.expense,
    nec: gMap.nec || 0,
    sav: gMap.sav || 0,
    per: gMap.per || 0,
    cats: tot.byCat,
    closedAt: Date.now(),
  };
  await writeBatch({ put: { archives: [rec] } });
  return rec;
}

async function _deleteArchive(month) {
  await writeBatch({ remove: { archives: [month] } });
  return true;
}

/* ================================ I/O: debts, lent, goals ================================ */
async function _addDebt({ name, total, paid = 0, due = "", apr = 0, minPay = 0, note = "", currency, date = todayStr() } = {}) {
  if (!name || !(+total > 0)) throw new FinanceError("BAD_DEBT");
  const d = { id: uid(), name: String(name).trim(), total: +total, paid: +paid || 0, paidBase: +paid || 0, due, apr: +apr || 0, minPay: +minPay || 0, note, date, createdAt: Date.now(), ...(currency ? { currency } : {}) };
  await writeBatch({ put: { debts: [d] } });
  return d;
}
async function _updateDebt(id, patch) {
  const rows = await readTable("debts"), d = rows.find((x) => x.id === id);
  if (!d) throw new FinanceError("NOT_FOUND");
  const next = { ...d, ...patch, id };
  await writeBatch({ put: { debts: [next] } });
  return next;
}

async function _recordDebtPayment(debtId, amount, { account, date = todayStr(), note, opId } = {}) {
  const L = await _loadLedger(), d = L.debts.find((x) => x.id === debtId);
  if (!d) throw new FinanceError("NOT_FOUND");
  const useOpId = opId || newOpId(), txId = opTxId(useOpId);
  const allTx = await readTable("expenses", { includeDeleted: true });
  const dup = allTx.find((x) => x.id === txId);
  if (dup) {
    if (dup.deletedAt) throw new FinanceError("OPID_ALREADY_USED_DELETED");
    return { debt: d, tx: dup, settled: remainingOf(d) <= 0.005, duplicate: true };
  }
  const a = Math.min(+amount, remainingOf(d));
  if (!(a > 0)) throw new FinanceError("NOTHING_DUE");
  const acc = account || defaultSpendAccount(L), cur = accCur(L, acc), debtCur = d.currency || L.main;
  const t = normTx(L, { id: txId, type: "expense", amount: convert(L, a, debtCur, cur), cat: SPECIAL_CATEGORIES.debt, account: acc, date, note: note || d.name, kind: "debt_payment", debtId, rate: rateRel(L, cur, L.main), applied: r2(a) });
  d.paid = r2((+d.paid || 0) + a);
  await writeBatch({ put: { debts: [d], expenses: [t] } });
  return { debt: d, tx: t, settled: remainingOf(d) <= 0.005 };
}

async function _lendMoney({ name, amount, account, date = todayStr(), due = "", note = "", opId } = {}) {
  const L = await _loadLedger();
  if (!name || !(+amount > 0)) throw new FinanceError("BAD_LENT");
  const useOpId = opId || newOpId(), txId = opTxId(useOpId);
  const allTx = await readTable("expenses", { includeDeleted: true });
  const dup = allTx.find((x) => x.id === txId);
  if (dup) {
    if (dup.deletedAt) throw new FinanceError("OPID_ALREADY_USED_DELETED");
    const rec = L.lent.find((x) => x.id === dup.lentId);
    return { lent: rec, tx: dup, duplicate: true };
  }
  const acc = account || defaultSpendAccount(L), cur = accCur(L, acc);
  const lentId = opId ? `lent-${useOpId}` : uid();
  const rec = { id: lentId, name: String(name).trim(), total: r2(toMain(L, +amount, cur)), paid: 0, paidBase: 0, note, due, date, createdAt: Date.now() };
  const t = normTx(L, { id: txId, type: "expense", amount: +amount, cat: SPECIAL_CATEGORIES.lend, account: acc, date, note: rec.name, kind: "lend", lentId: rec.id });
  await writeBatch({ put: { lent: [rec], expenses: [t] } });
  return { lent: rec, tx: t };
}
async function _updateLent(id, patch) {
  const rows = await readTable("lent"), l = rows.find((x) => x.id === id);
  if (!l) throw new FinanceError("NOT_FOUND");
  const next = { ...l, ...patch, id };
  await writeBatch({ put: { lent: [next] } });
  return next;
}

async function _recordLentRepayment(lentId, amount, { account, date = todayStr(), opId } = {}) {
  const L = await _loadLedger(), d = L.lent.find((x) => x.id === lentId);
  if (!d) throw new FinanceError("NOT_FOUND");
  const useOpId = opId || newOpId(), txId = opTxId(useOpId);
  const allTx = await readTable("expenses", { includeDeleted: true });
  const dup = allTx.find((x) => x.id === txId);
  if (dup) {
    if (dup.deletedAt) throw new FinanceError("OPID_ALREADY_USED_DELETED");
    return { lent: d, tx: dup, duplicate: true };
  }
  const a = Math.min(+amount, remainingOf(d));
  if (!(a > 0)) throw new FinanceError("NOTHING_DUE");
  const acc = account || defaultSpendAccount(L), cur = accCur(L, acc);
  const t = normTx(L, { id: txId, type: "income", nonOperating: true, amount: convert(L, a, L.main, cur), account: acc, date, note: d.name, kind: "lent_repayment", lentId, rate: rateRel(L, cur, L.main), applied: r2(a) });
  d.paid = r2((+d.paid || 0) + a);
  await writeBatch({ put: { lent: [d], expenses: [t] } });
  return { lent: d, tx: t };
}

async function _addGoal({ name, target, account, saved = 0, targetDate = "" } = {}) {
  const core = await loadCore();
  if (!name || !(+target > 0)) throw new FinanceError("BAD_GOAL");
  if (account && !core.accById.has(account)) throw new FinanceError("NO_ACCOUNT");
  const g = { id: uid(), name: String(name).trim(), target: +target, saved: +saved || 0, savedBase: +saved || 0, ...(account ? { account } : {}), ...(targetDate ? { targetDate } : {}) };
  await writeBatch({ put: { goals: [g] } });
  return g;
}
async function _updateGoal(id, patch) {
  const rows = await readTable("goals"), g = rows.find((x) => x.id === id);
  if (!g) throw new FinanceError("NOT_FOUND");
  const next = { ...g, ...patch, id };
  await writeBatch({ put: { goals: [next] } });
  return next;
}

async function _contributeToGoal(goalId, amount, { fromAccount, date = todayStr(), opId } = {}) {
  const L = await _loadLedger(), g = L.goals.find((x) => x.id === goalId);
  if (!g) throw new FinanceError("NOT_FOUND");
  const useOpId = opId || newOpId(), txId = opTxId(useOpId);
  const allTx = await readTable("expenses", { includeDeleted: true });
  const dup = allTx.find((x) => x.id === txId);
  if (dup) {
    if (dup.deletedAt) throw new FinanceError("OPID_ALREADY_USED_DELETED");
    return { goal: g, tx: dup, duplicate: true };
  }
  const from = fromAccount || defaultSpendAccount(L), base = { amount: +amount, date, account: from, note: g.name, cat: SPECIAL_CATEGORIES.savings, kind: "goal_contribution", goalId, id: txId };
  const t = normTx(L, g.account ? { ...base, type: "transfer", toAccount: g.account } : { ...base, type: "expense" });
  t.applied = r2(txMain(L, t)); g.saved = r2((+g.saved || 0) + t.applied);
  await writeBatch({ put: { goals: [g], expenses: [t] } });
  return { goal: g, tx: t };
}

async function _reconcileCounters() {
  const L = await _loadLedger(), raw = { debts: await readTable("debts"), lent: await readTable("lent"), goals: await readTable("goals") };
  const put = {}, counts = {};
  for (const kind of Object.keys(CNT)) {
    const c = CNT[kind], byId = new Map(L[kind].map((d) => [d.id, d])), rows = [];
    for (const r of raw[kind]) { const d = byId.get(r.id); if (d && (r[c.b] !== d[c.b] || (+r[c.f] || 0) !== d[c.f])) rows.push({ ...r, [c.b]: d[c.b], [c.f]: d[c.f], overpayment: d.overpayment, overpaid: d.overpaid }); }
    if (rows.length) put[kind] = rows;
    counts[kind] = rows.length;
  }
  const stamp = [];
  for (const t of L.tx) {
    if (Number.isFinite(t.applied)) continue;
    for (const kind of Object.keys(CNT)) {
      const c = CNT[kind], id = t[c.link];
      if (!id || !c.match(t)) continue;
      const rec = L[kind].find((x) => x.id === id);
      if (rec) { stamp.push({ ...t, applied: appliedOf(L, t, kind, rec) }); break; }
    }
  }
  if (stamp.length) put.expenses = stamp;
  counts.stamped = stamp.length;
  if (Object.keys(put).length) await writeBatch({ put });
  return counts;
}

const REMOVABLE = { debt: "debts", lent: "lent", goal: "goals", recurring: "fixed" };
async function _removeRecord(kind, id) {
  if (!REMOVABLE[kind]) throw new FinanceError("BAD_KIND");
  await writeBatch({ remove: { [REMOVABLE[kind]]: [id] } });
}

/* ================================ I/O: recurring bills ================================ */
async function _saveRecurring(rule) {
  const L = await loadCore();
  const freq = rule.freq || "monthly", amount = +rule.amount, start = rule.start || todayStr();
  if (!RECURRENCE.includes(freq)) throw new FinanceError("BAD_FREQUENCY");
  if (!rule.name || !(amount > 0)) throw new FinanceError("BAD_RULE");
  if (!isDate(start)) throw new FinanceError("BAD_DATE");
  const account = rule.account || LEGACY_WALLET_TO_ACCOUNT[rule.w] || defaultSpendAccount(L);
  if (!L.accById.has(account)) throw new FinanceError("NO_ACCOUNT");
  const out = { ...rule, id: rule.id || uid(), name: String(rule.name).trim(), amount, freq, start, account, cat: rule.cat || DEFAULT_CATEGORIES[0].key };
  if (freq === "weekly") out.weekday = Math.min(6, Math.max(0, Math.floor(rule.weekday ?? weekday(start))));
  else {
    out.day = Math.min(31, Math.max(1, Math.floor(rule.day ?? +start.slice(8))));
    if (freq !== "monthly") out.month = Math.min(12, Math.max(1, Math.floor(rule.month ?? +start.slice(5, 7))));
  }
  await writeBatch({ put: { fixed: [out] } });
  return out;
}

async function _autoFixed({ now = todayStr(), maxCatchUp = LIMITS.maxCatchUp } = {}) {
  const L = await _loadLedger(), txs = [], rules = [], names = [];
  let skipped = 0;
  for (const r of L.fixed) {
    if (r.paused) continue;
    let occ = occurrences(r, lastGenerated(r, now), now);
    if (!occ.length) continue;
    skipped += Math.max(0, occ.length - maxCatchUp); occ = occ.slice(-maxCatchUp);
    for (const d of occ) txs.push({ id: `rec-${r.id}-${d}`, type: "expense", amount: r.amount, cat: r.cat, account: ruleAccount(L, r), date: d, note: r.name, fx: true, auto: true, kind: "recurring", recurringId: r.id, caughtUp: d < now });
    rules.push({ ...r, lastDue: occ[occ.length - 1], last: monthOf(occ[occ.length - 1]) });
    names.push(r.name);
  }
  if (txs.length) await writeBatch({ put: { expenses: txs, fixed: rules } });
  return { created: txs, names, caughtUp: txs.filter((t) => t.caughtUp).length, skipped };
}

async function _resetAllLocalData() {
  const L = await _loadLedger();
  const remove = {
    expenses: L.tx.map((x) => x.id),
    debts: L.debts.map((x) => x.id),
    lent: L.lent.map((x) => x.id),
    fixed: L.fixed.map((x) => x.id),
    goals: L.goals.map((x) => x.id),
    withdrawals: L.wd.map((x) => x.id),
    archives: (L.archive || []).map((x) => x.month),
    receipts: (await db.receipts.toArray()).filter((r) => !r.deletedAt).map((r) => r.id),
  };
  await writeBatch({
    remove,
    kv: {
      income: 0,
      custom: [],
      settings: { cur: L.main, split: [...DEFAULT_SPLIT], pd: 1, pay: 0, snow: false, lw: "cash", caps: {} },
    },
  });
  return true;
}

/* ================================ write serialisation ================================ */
const locked = (fn) => (...a) => withWriteLock(() => fn(...a));
export const addAccount = locked(_addAccount);
export const updateAccount = locked(_updateAccount);
export const reconcileAccount = locked(_reconcileAccount);
export const addTransaction = locked(_addTransaction);
export const addTransactionWithReceipt = locked(_addTransactionWithReceipt);
export const splitExpense = locked(_splitExpense);
export const updateTransaction = locked(_updateTransaction);
export const deleteTransaction = locked(_deleteTransaction);
export const ensureCarryForward = locked(_ensureCarryForward);
export const stopCarryForward = locked(_stopCarryForward);
export const migrateLegacyIncome = locked(_migrateLegacyIncome);
export const importLegacyWithdrawals = locked(_importLegacyWithdrawals);
export const assignEnvelope = locked(_assignEnvelope);
export const moveEnvelope = locked(_moveEnvelope);
export const updateSettings = locked(_updateSettings);
export const setCategoryCap = locked(_setCategoryCap);
export const setLegacyIncome = locked(_setLegacyIncome);
export const addCustomCategory = locked(_addCustomCategory);
export const deleteCustomCategory = locked(_deleteCustomCategory);
export const saveQuickButtons = locked(_saveQuickButtons);
export const closeMonth = locked(_closeMonth);
export const deleteArchive = locked(_deleteArchive);
export const addDebt = locked(_addDebt);
export const updateDebt = locked(_updateDebt);
export const recordDebtPayment = locked(_recordDebtPayment);
export const lendMoney = locked(_lendMoney);
export const updateLent = locked(_updateLent);
export const recordLentRepayment = locked(_recordLentRepayment);
export const addGoal = locked(_addGoal);
export const updateGoal = locked(_updateGoal);
export const contributeToGoal = locked(_contributeToGoal);
export const removeRecord = locked(_removeRecord);
export const reconcileCounters = locked(_reconcileCounters);
export const saveRecurring = locked(_saveRecurring);
export const autoFixed = locked(_autoFixed);
export const setRates = locked(_setRates);
export const setBudgetMode = locked(_setBudgetMode);
export const setRollover = locked(_setRollover);
export const resetAllLocalData = locked(_resetAllLocalData);
export { getReceiptDataUrl };
