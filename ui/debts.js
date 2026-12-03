// FlousPay v12.0 — ui/debts.js
// Debts ("I owe") and Receivables ("Owed to me") tab with Debt-Free Simulator (Snowball/Avalanche), opId-guarded payments, and confetti.
import {
  getDebtFreeDate, addDebt, updateDebt, recordDebtPayment, lendMoney, recordLentRepayment,
  removeRecord, updateSettings, newOpId,
} from "../finance.js";
import { t, esc, fmt, formatLongDate } from "./i18n.js";
import { celebrate, toast } from "./modals.js";

const $ = (id) => document.getElementById(id);
let debtMode = "owe";

export function renderDebtsTab(L) {
  const lent = debtMode === "lent";
  const list = lent ? L.lent : L.debts;
  const rem = (d) => Math.max((+d.total || 0) - (+d.paid || 0), 0);
  const pm = +L.settings.pay || 0;

  document.querySelectorAll("#dm button").forEach((b) => b.classList.toggle("on", b.dataset.dm === debtMode));
  if ($("hD")) $("hD").textContent = t(lent ? "addL" : "addD");
  if ($("lT")) $("lT").textContent = t(lent ? "lT" : "dT");
  if ($("lP")) $("lP").textContent = t(lent ? "lP" : "dP");
  if ($("bAd")) $("bAd").textContent = t(lent ? "addLb" : "addDb");
  if ($("dDuW")) $("dDuW").hidden = lent;
  if ($("dPW")) $("dPW").hidden = lent;

  const totalRem = list.reduce((a, d) => a + rem(d), 0);
  const df = getDebtFreeDate(L);
  const schedMap = new Map((df.schedule || []).map((s) => [s.id, s]));

  if ($("dtop")) {
    $("dtop").innerHTML = lent
      ? `<div class="card"><h2>🟢 ${esc(t("lTot"))}</h2><b class="nm" style="font-size:1.4rem">${esc(fmt(totalRem))}</b></div>`
      : `<div class="card df">
          <h2>🏁 ${esc(t("dfH"))}</h2>
          ${!L.debts.length
            ? `<span class="mu">${esc(t("noDebt"))}</span>`
            : totalRem <= 0.005
              ? `<div class="big">${esc(t("dfDone"))}</div>`
              : df.feasible && df.date
                ? `<div class="big nm">${esc(formatLongDate(new Date(df.date + "T00:00:00")))}</div>
                   <div class="mu">${esc(t("dfIn").replace("#", df.months))} · ${esc(t("remain"))}: <span class="nm">${esc(fmt(df.totalRemaining))}</span></div>`
                : `<div class="mu">${esc(t("dfNeed"))}</div>`
          }
          <div class="mi">
            <span class="mu">${esc(t("dfPayL"))}</span>
            <input id="dfP" type="number" min="0" step="1" inputmode="decimal" style="width:110px;flex:none" value="${pm || ""}">
          </div>
          <label class="sw"><input type="checkbox" id="snow" ${L.settings.snow ? "checked" : ""}> ${esc(t("snow"))}</label>
        </div>`;
  }

  const ordered = list.slice();
  if (!lent && L.settings.snow) ordered.sort((a, b) => (rem(a) <= 0) - (rem(b) <= 0) || rem(a) - rem(b));

  let firstSnow = true;
  if ($("dl")) {
    $("dl").innerHTML = ordered.length ? ordered.map((d) => {
      const r = rem(d);
      const q = d.total ? Math.min(((+d.paid || 0) / d.total) * 100, 100) : 0;
      const sch = schedMap.get(d.id);
      let snowHint = "";
      if (!lent && L.settings.snow && r > 0) {
        snowHint = `<div class="mu">${firstSnow ? t("snowF") + " · " : ""}${sch && sch.payoffDate ? t("dfEnd") + " " + formatLongDate(new Date(sch.payoffDate + "T00:00:00")) : ""}</div>`;
        firstSnow = false;
      }
      return `
        <div class="card">
          <div class="row" style="border:0;padding:0">
            <b>${lent ? "🟢" : "🔴"} ${esc(d.name)}</b>
            <button type="button" class="btn d" data-${lent ? "xl" : "xd"}="${esc(d.id)}">${esc(t("del"))}</button>
          </div>
          ${d.note ? `<div class="mu">📅 ${esc(d.note)}</div>` : ""}
          ${snowHint}
          <div class="pb"><i style="width:${q}%;background:${q >= 100 ? "var(--ok)" : "var(--pr)"}"></i></div>
          <div class="row" style="border:0">
            <span>${esc(t(lent ? "lRem" : "remain"))}: <b>${esc(fmt(r, d.currency || L.main))}</b></span>
            <span class="mu">${q.toFixed(0)}% ${esc(t("of"))} ${esc(fmt(d.total, d.currency || L.main))}</span>
          </div>
          ${r <= 0.005 ? `<div class="mu">✅ ${esc(t(lent ? "lDone" : "paid"))}</div>` : ""}
          <div class="mi">
            <input type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="${esc(t(lent ? "lPh" : "payPh"))}" id="p${esc(d.id)}">
            <button type="button" class="btn" data-${lent ? "rcv" : "pay"}="${esc(d.id)}">${esc(t(lent ? "lRecv" : "pay"))}</button>
          </div>
          ${lent ? "" : `
            <div class="mi">
              <span class="mu">${esc(t("ifPay"))}</span>
              <input type="number" min="1" inputmode="decimal" data-calc="${esc(d.id)}">
              <span class="mu" id="c${esc(d.id)}">→ ${esc(t("enter"))}</span>
            </div>
            <div class="mi">
              <span class="mu">${esc(t("dDue"))}</span>
              <input type="date" style="width:auto;flex:1" value="${esc(d.due || "")}" data-due="${esc(d.id)}">
            </div>
          `}
        </div>
      `;
    }).join("") : `<div class="card mu">${esc(t(lent ? "lNone" : "noDebt"))}</div>`;
  }
}

export function wireDebtsHandlers({ getLedger, onRefresh }) {
  $("fd")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("dN")?.value.trim() || "";
    const total = +($("dT")?.value || 0);
    const paid = Math.min(+($("dP")?.value || 0), total);
    const note = $("dO")?.value.trim() || "";
    const due = $("dDu")?.value || "";
    if (!name || !(total > 0)) return;
    if (debtMode === "lent") {
      await lendMoney({ name, amount: total, note, due, opId: newOpId() });
    } else {
      await addDebt({ name, total, paid, note, due });
    }
    e.target.reset();
    if ($("dP")) $("dP").value = "0";
    await onRefresh();
  });

  $("s-d")?.addEventListener("click", async (e) => {
    const dmBtn = e.target.closest("[data-dm]");
    if (dmBtn) { debtMode = dmBtn.dataset.dm; renderDebtsTab(getLedger()); return; }

    const xd = e.target.closest("[data-xd]");
    if (xd) {
      if (!confirm(t("delD"))) return;
      await removeRecord("debt", xd.dataset.xd);
      await onRefresh();
      return;
    }

    const xl = e.target.closest("[data-xl]");
    if (xl) {
      if (!confirm(t("delL"))) return;
      await removeRecord("lent", xl.dataset.xl);
      await onRefresh();
      return;
    }

    const payBtn = e.target.closest("[data-pay]");
    if (payBtn) {
      const id = payBtn.dataset.pay;
      const v = +($("p" + id)?.value || 0);
      if (!(v > 0)) return;
      const res = await recordDebtPayment(id, v, { opId: newOpId() });
      if (res.settled) celebrate(t("dCong").replace("#", res.debt.name));
      else toast("✅");
      await onRefresh();
      return;
    }

    const rcvBtn = e.target.closest("[data-rcv]");
    if (rcvBtn) {
      const id = rcvBtn.dataset.rcv;
      const v = +($("p" + id)?.value || 0);
      if (!(v > 0)) return;
      const res = await recordLentRepayment(id, v, { opId: newOpId() });
      if ((res.lent.total - res.lent.paid) <= 0.005) celebrate(t("lCong").replace("#", res.lent.name));
      else toast("✅");
      await onRefresh();
    }
  });

  $("s-d")?.addEventListener("input", (e) => {
    const id = e.target.dataset.calc;
    if (!id) return;
    const d = getLedger().debts.find((x) => x.id === id);
    if (!d) return;
    const r = Math.max(d.total - d.paid, 0);
    const v = +e.target.value;
    const out = $("c" + id);
    if (out) out.textContent = r <= 0 ? t("paid") : v > 0 ? `→ ${Math.ceil(r / v)} ${t("mths")}` : `→ ${t("enter")}`;
  });

  $("s-d")?.addEventListener("change", async (e) => {
    if (e.target.id === "dfP") {
      await updateSettings({ pay: Math.max(0, +e.target.value || 0) });
      await onRefresh();
    } else if (e.target.id === "snow") {
      await updateSettings({ snow: !!e.target.checked });
      await onRefresh();
    } else if (e.target.dataset.due) {
      await updateDebt(e.target.dataset.due, { due: e.target.value || "" });
      await onRefresh();
    }
  });
}
