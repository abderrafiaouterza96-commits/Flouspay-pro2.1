// FlousPay v12.0 — ui/calendar.js
// Calendar spending heatmap grid with variable-spending daily limit, pinned debt due dates, and due-dates list.
import { daysInMonth, monthIncome, txMain, addMonths, todayStr, dayDiff, isDate } from "../finance.js";
import { t, esc, fmt, fmtShort, formatMonthYear, weekdayShort, isRtl } from "./i18n.js";

const $ = (id) => document.getElementById(id);

function whenText(k) {
  return k < 0 ? t("dLate").replace("#", -k) : k === 0 ? t("dToday") : k === 1 ? t("dTom") : t("dIn").replace("#", k);
}

export function renderCalendarTab(L, month) {
  const cal = $("cal");
  if (!cal) return;
  const y = +month.slice(0, 4), mo = +month.slice(5, 7) - 1;
  const dim = daysInMonth(month);
  const inc = monthIncome(L, month);
  const lim = inc > 0 ? inc / dim : 0;
  const td = todayStr();
  const rtl = isRtl();

  const by = {}, vr = {};
  let first = "";
  for (const x of L.tx) {
    if ((x.type || "expense") !== "expense" || !x.date) continue;
    if (!first || x.date < first) first = x.date;
    if (x.date.slice(0, 7) !== month) continue;
    const v = txMain(L, x);
    by[x.date] = (by[x.date] || 0) + v;
    if (!x.fx && !x.recurringId) vr[x.date] = (vr[x.date] || 0) + v;
  }

  const due = {};
  for (const d of L.debts) {
    if (d.due && d.due.slice(0, 7) === month && (d.total - d.paid) > 0.005) {
      (due[d.due] = due[d.due] || []).push(d.name);
    }
  }

  let h = `
    <div class="row" style="border:0;padding:0 0 8px">
      <button type="button" class="ic" data-cm="-1" aria-label="prev">${rtl ? "›" : "‹"}</button>
      <b>${esc(formatMonthYear(month))}</b>
      <button type="button" class="ic" data-cm="1" aria-label="next">${rtl ? "‹" : "›"}</button>
    </div>
    <div class="cg">
  `;
  for (let i = 0; i < 7; i++) h += `<div class="ch">${esc(weekdayShort(i))}</div>`;
  const offset = (new Date(y, mo, 1).getDay() + 6) % 7;
  for (let i = 0; i < offset; i++) h += "<div></div>";

  for (let d = 1; d <= dim; d++) {
    const k = `${month}-${String(d).padStart(2, "0")}`;
    const v = vr[k] || 0;
    let cls = "cd";
    if (k <= td && first && k >= first) {
      if (v === 0) cls += " ok";
      else if (lim > 0 && v > lim) cls += " bad";
    }
    if (k === td) cls += " td";
    if (due[k]) cls += " due";
    h += `<div class="${cls}"${due[k] ? ` title="${esc(due[k].join(", "))}"` : ""}><small>${d}${due[k] ? " 📌" : ""}</small><b class="nm">${by[k] ? esc(fmtShort(by[k])) : ""}</b></div>`;
  }

  h += `</div>
    <div class="mu" style="margin-top:8px">${esc(t("calCap"))} · ${lim > 0 ? `${esc(t("calLim"))}: <span class="nm">${esc(fmt(lim))}</span>` : esc(t("calNoInc"))}</div>
    <div class="lgd">
      <span><i class="ok"></i>${esc(t("lgNo"))}</span>
      <span><i class="bad"></i>${esc(t("lgOver"))}</span>
      <span>📌 ${esc(t("lgDue"))}</span>
    </div>`;
  cal.innerHTML = h;

  const ups = L.debts
    .filter((d) => (d.total - d.paid) > 0.005 && isDate(d.due))
    .map((d) => ({ d, k: dayDiff(td, d.due) }))
    .sort((a, b) => a.k - b.k);

  if ($("dueL")) {
    $("dueL").innerHTML = `<div class="card"><h2>${esc(t("dueH"))}</h2>` + (ups.length
      ? ups.map((o) => `
          <div class="row">
            <div><b>${esc(o.d.name)}</b><div class="mu">${esc(o.d.due)}</div></div>
            <div style="text-align:end">
              <span class="nm">${esc(fmt(o.d.total - o.d.paid, o.d.currency || L.main))}</span>
              <div class="mu"${o.k < 0 ? ' style="color:var(--er)"' : ""}>${esc(whenText(o.k))}</div>
            </div>
          </div>
        `).join("")
      : `<span class="mu">${esc(t("noDue"))}</span>`) + "</div>";
  }
}

export function wireCalendarHandlers({ getMonth, setMonth, onRefresh }) {
  $("cal")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cm]");
    if (!btn) return;
    const next = addMonths(getMonth(), +btn.dataset.cm);
    setMonth(next);
    if ($("mon")) $("mon").value = next;
    onRefresh();
  });
}
