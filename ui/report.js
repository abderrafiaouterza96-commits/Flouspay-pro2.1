// FlousPay v12.0 — ui/report.js
// Printable Monthly PDF Financial Report (#rp) using finance.js analytics.
import { monthTotals, monthIncome, monthlyStats, smartSplit, todayStr, monthOf, r2 } from "../finance.js";
import { BUDGET_GROUPS } from "../constants.js";
import { t, catName, esc, fmt, weekdayName, formatMonthYear } from "./i18n.js";

const $ = (id) => document.getElementById(id);

export function buildReportHtml(L, month) {
  const list = L.tx
    .filter((x) => (x.type || "expense") === "expense" && monthOf(x.date) === month)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const arch = L.archive.find((a) => a.month === month);
  const inc = arch ? +arch.income : monthIncome(L, month);
  const tot = monthTotals(L, month);
  const spent = tot.expense;
  const rem = r2(inc - spent);
  const p = inc > 0 ? (spent / inc) * 100 : 0;
  const st = monthlyStats(L, month, todayStr());
  const sp = smartSplit(L, month);
  const rows = Object.keys(tot.byCat).sort((a, b) => tot.byCat[b] - tot.byCat[a]);
  const top = list.slice().sort((a, b) => b.amount - a.amount).slice(0, 5);
  const owed = L.debts.reduce((a, d) => a + Math.max((+d.total || 0) - (+d.paid || 0), 0), 0);
  const lent = L.lent.reduce((a, d) => a + Math.max((+d.total || 0) - (+d.paid || 0), 0), 0);
  const lbls = { necessities: "r1", debts_savings: "r2", personal: "r3" };
  const tr = (a, b) => `<tr><td>${a}</td><td>${b}</td></tr>`;

  return `
    <div class="rh">
      <img src="icon-192.png" width="44" height="44" alt="">
      <div><div class="rt">FlousPay · ${esc(t("rpT"))}</div><div>${esc(formatMonthYear(month))}</div></div>
    </div>
    <div class="rk">
      <div><small>${esc(t("sI"))}</small><b>${esc(fmt(inc))}</b></div>
      <div><small>${esc(t("sE"))}</small><b>${esc(fmt(spent))}</b></div>
      <div><small>${esc(t("sR"))}</small><b style="color:${rem < 0 ? "#dc2626" : "#047857"}">${esc(fmt(rem))}</b></div>
      <div><small>${esc(t("use"))}</small><b>${p.toFixed(0)}%</b></div>
    </div>
    <h3>${esc(t("rule"))} ${(L.settings.split || [60, 20, 20]).join("/")}</h3>
    <table>${sp.groups.map((g) => tr(`${esc(t(lbls[g.id]))} ${g.pct}%`, `${esc(fmt(g.spent))}${inc > 0 ? " / " + esc(fmt(g.budget)) : ""}`)).join("")}</table>
    <h3>${esc(t("rpCat"))}</h3>
    <table>${rows.map((k) => tr(esc(catName(k)), `${esc(fmt(tot.byCat[k]))} · ${spent > 0 ? ((tot.byCat[k] / spent) * 100).toFixed(1) : "0.0"}%`)).join("")}</table>
    <h3>${esc(t("stH"))}</h3>
    <table>${st.count ? tr(esc(t("stBig")), `${esc(fmt(st.biggest.mainAmount))} · ${esc(catName(st.biggest.cat))}`) + tr(esc(t("stDay")), esc(weekdayName(st.topWeekday))) + tr(esc(t("stAvg")), esc(fmt(st.dailyAvg))) : ""}</table>
    <h3>${esc(t("rpTop"))}</h3>
    <table>${top.map((x) => tr(`${esc(x.date)} · ${esc(catName(x.cat))}${x.note ? " · " + esc(x.note) : ""}`, esc(fmt(x.amount)))).join("")}</table>
    <h3>${esc(t("rpDebt"))}</h3>
    <table>${tr(esc(t("rpOwe")), esc(fmt(owed))) + tr(esc(t("rpLent")), esc(fmt(lent)))}</table>
    <h3>${esc(t("rpAll"))}</h3>
    <table>${list.map((x) => tr(`${esc(x.date)} · ${esc(catName(x.cat))}${x.note ? " · " + esc(x.note) : ""}`, esc(fmt(x.amount)))).join("")}</table>
    <div class="rf">${esc(t("rpGen"))} ${esc(todayStr())} · FlousPay v12.0</div>
  `;
}

export function openReport(L, month) {
  const rp = $("rp");
  if (!rp) return;
  rp.innerHTML = buildReportHtml(L, month);
  setTimeout(() => { try { window.print(); } catch { /* ignore */ } }, 200);
}
