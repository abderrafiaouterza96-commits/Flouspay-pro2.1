// FlousPay v12.0 — ui/accounts.js
// Account cards, net worth breakdown, internal transfer, actual-balance reconciliation, and multi-currency rates.
import { ACCOUNT_TYPES, CURRENCIES, BUDGET_MODES } from "../constants.js";
import {
  accountsView, netWorth, addAccount, addTransfer, reconcileAccount, archiveAccount, setRates, r2, todayStr,
} from "../finance.js";
import { t, esc, fmt } from "./i18n.js";
import { toast } from "./modals.js";

const $ = (id) => document.getElementById(id);

export function accountIcon(type) {
  return (ACCOUNT_TYPES.find((a) => a.id === type) || ACCOUNT_TYPES[0]).icon;
}

export function renderAccountsStrip(container, L, month) {
  if (!container) return;
  const active = accountsView(L, { asOf: todayStr() }).filter((a) => !a.archived);
  const nw = netWorth(L);
  const transferOpts = active.map((a) => `<option value="${esc(a.id)}">${accountIcon(a.type)} ${esc(a.name)} (${esc(a.currency)})</option>`).join("");

  container.innerHTML = `
    <div class="row" style="border:0;padding:0 0 8px">
      <h2 style="margin:0">${esc(t("wH"))}</h2>
      <span class="mu"><span class="nm"><b>${esc(fmt(nw.netWorth))}</b></span> · ${esc(t("accNetWorth"))}</span>
    </div>
    <div class="acc-grid">
      ${active.map((a) => `
        <div class="acc-card" style="border-inline-start-color:${esc(a.color || "#047857")}">
          <div class="row" style="border:0;padding:0">
            <span class="mu">${accountIcon(a.type)} ${esc(a.name)}</span>
            <button type="button" class="btn d" data-reconcile="${esc(a.id)}" title="${esc(t("accReconcile"))}" aria-label="${esc(t("accReconcile"))}">⚖️</button>
          </div>
          <b class="nm" style="color:${a.balance < 0 ? "var(--er)" : "inherit"}">${esc(fmt(a.balance, a.currency))}</b>
          ${a.currency !== L.main ? `<div class="mu nm">≈ ${esc(fmt(a.balanceMain, L.main))}</div>` : ""}
        </div>
      `).join("")}
    </div>
    ${active.length >= 2 ? `
      <div class="mi wr" style="margin-top:6px">
        <select id="trFrom" aria-label="${esc(t("wal"))}">${transferOpts}</select>
        <select id="trTo" aria-label="${esc(t("toWal"))}">${transferOpts}</select>
        <input id="trAmt" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="${esc(t("wdPh"))}">
        <button type="button" class="btn g" id="bQuickTransfer">${esc(t("wdB"))}</button>
      </div>
    ` : ""}
    <div class="mi" style="margin-top:6px;justify-content:space-between">
      <button type="button" class="btn g" id="bManageAccs">${esc(t("accAdd"))}</button>
      <span class="mu nm">${esc(t("accAssets"))}: ${esc(fmt(nw.assets + nw.lent))} · ${esc(t("accLiabilities"))}: ${esc(fmt(nw.debts + nw.cardDebt))}</span>
    </div>
  `;

  // Default transfer from bank -> cash if present
  const trFrom = $("trFrom"), trTo = $("trTo");
  if (trFrom && trTo && active.length >= 2) {
    if (active.some((a) => a.id === "acc_bank")) trFrom.value = "acc_bank";
    if (active.some((a) => a.id === "acc_cash")) trTo.value = "acc_cash";
    else trTo.value = active.find((a) => a.id !== trFrom.value)?.id || active[1].id;
  }
}

export function wireAccountsHandlers({ getLedger, onRefresh }) {
  $("wl")?.addEventListener("click", async (e) => {
    const recBtn = e.target.closest("[data-reconcile]");
    if (recBtn) {
      const id = recBtn.dataset.reconcile;
      const L = getLedger();
      const acc = L.accById.get(id);
      if (!acc) return;
      const cur = accountsView(L).find((a) => a.id === id)?.balance ?? 0;
      const raw = prompt(`${t("accReconcile")} — ${acc.name} (${acc.currency})`, String(cur));
      if (raw == null) return;
      const val = Number(raw);
      if (!Number.isFinite(val)) return;
      await reconcileAccount(id, val);
      toast("✅");
      await onRefresh();
      return;
    }

    if (e.target.id === "bQuickTransfer") {
      const from = $("trFrom")?.value;
      const to = $("trTo")?.value;
      const amount = +($("trAmt")?.value || 0);
      if (!from || !to || from === to || !(amount > 0)) {
        toast(t("enter"));
        return;
      }
      await addTransfer({ from, to, amount, date: todayStr(), note: t("txTransfer") });
      if ($("trAmt")) $("trAmt").value = "";
      toast("✅");
      await onRefresh();
      return;
    }

    if (e.target.id === "bManageAccs") {
      openAccountDialog(getLedger, onRefresh);
    }
  });
}

function openAccountDialog(getLedger, onRefresh) {
  const d = $("dAcc");
  if (!d) return;
  const L = getLedger();
  const typeSel = $("accType");
  if (typeSel) {
    typeSel.innerHTML = ACCOUNT_TYPES.map(
      (a) => `<option value="${a.id}">${esc(t("acc_" + a.id))}</option>`
    ).join("");
  }
  const curSel = $("accCur");
  if (curSel) {
    const codes = [...new Set([L.main, ...CURRENCIES.map((c) => c.code)])];
    curSel.innerHTML = codes.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    curSel.value = L.main;
  }
  renderAccountListModal(L);
  d.showModal();

  const form = $("fAcc");
  if (form && !form.dataset.wired) {
    form.dataset.wired = "1";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await addAccount({
          name: $("accName")?.value.trim(),
          type: $("accType")?.value || "bank",
          currency: $("accCur")?.value || "MAD",
          openingBalance: +($("accBal")?.value || 0),
        });
        form.reset();
        await onRefresh();
        renderAccountListModal(getLedger());
      } catch (err) {
        alert(err?.message || "Error");
      }
    });
  }
  const closeBtn = $("accClose");
  if (closeBtn && !closeBtn.dataset.wired) {
    closeBtn.dataset.wired = "1";
    closeBtn.addEventListener("click", () => d.close());
  }
  const listEl = $("accList");
  if (listEl && !listEl.dataset.wired) {
    listEl.dataset.wired = "1";
    listEl.addEventListener("click", async (e) => {
      const arc = e.target.closest("[data-arcacc]");
      if (!arc) return;
      const id = arc.dataset.arcacc;
      const archived = arc.dataset.next === "1";
      await archiveAccount(id, archived);
      await onRefresh();
      renderAccountListModal(getLedger());
    });
  }
}

function renderAccountListModal(L) {
  const listEl = $("accList");
  if (!listEl) return;
  const views = accountsView(L);
  listEl.innerHTML = views.map((a) => `
    <div class="row">
      <div>
        <b>${accountIcon(a.type)} ${esc(a.name)}</b>
        <div class="mu">${esc(a.currency)} · ${esc(fmt(a.balance, a.currency))}${a.archived ? " (Archived)" : ""}</div>
      </div>
      <button type="button" class="btn g" data-arcacc="${esc(a.id)}" data-next="${a.archived ? "0" : "1"}">${a.archived ? "↩️" : "🗄️"}</button>
    </div>
  `).join("");
}

export function renderRatesSettings(container, L) {
  if (!container) return;
  const foreign = CURRENCIES.filter((c) => c.code !== L.main);
  container.innerHTML = `
    <div class="mu" style="margin-bottom:6px">${esc(t("ratesH"))} (${esc(L.main)})</div>
    ${foreign.map((c) => {
      const rel = r2((L.rates[c.code] || c.rate) / (L.rates[L.main] || 1), 4);
      return `
        <div class="row">
          <span><b>${esc(c.code)}</b> (${esc(c.symbol)})</span>
          <input type="number" min="0.0001" step="0.0001" data-rate="${esc(c.code)}" value="${rel}" style="width:120px" dir="ltr">
        </div>
      `;
    }).join("")}
    <button type="button" class="btn g" id="bSaveRates" style="margin-top:8px;width:100%">${esc(t("ratesSave"))}</button>
  `;
}

export async function saveRatesFromInputs(L) {
  const mainBase = L.rates[L.main] || 1;
  const patch = {};
  document.querySelectorAll("[data-rate]").forEach((inp) => {
    const v = +inp.value;
    if (v > 0) patch[inp.dataset.rate] = v * mainBase;
  });
  await setRates(patch);
  toast("✅");
}
