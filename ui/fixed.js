// FlousPay v12.0 — ui/fixed.js
// Recurring fixed costs tab: create, edit, pause/resume, delete, and apply monthly recurring obligations.
import { DEFAULT_CATEGORIES, RECURRENCE } from "../constants.js";
import { saveRecurring, removeRecord, autoFixed, addTransaction, todayStr, monthOf } from "../finance.js";
import { t, catName, esc, fmt } from "./i18n.js";
import { fillCategorySelects, toast } from "./modals.js";

const $ = (id) => document.getElementById(id);

export function renderFixedTab(L) {
  fillCategorySelects(L, ["xC", "eXC"]);
  const activeAccounts = L.accounts.filter((a) => !a.archived);
  if ($("xW")) {
    const prev = $("xW").value;
    $("xW").innerHTML = activeAccounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.currency)})</option>`).join("");
    if (prev && activeAccounts.some((a) => a.id === prev)) $("xW").value = prev;
  }
  if ($("xFreq") && !$("xFreq").options.length) {
    $("xFreq").innerHTML = RECURRENCE.map((f) => `<option value="${f}"${f === "monthly" ? " selected" : ""}>${esc(t("freq_" + f))}</option>`).join("");
  }

  const xl = $("xl");
  if (xl) {
    xl.innerHTML = L.fixed.length ? L.fixed.map((r) => {
      const acc = L.accById.get(r.account);
      const cur = (acc && acc.currency) || L.main;
      return `
        <div class="row" style="${r.paused ? "opacity:.55" : ""}">
          <div>
            <b>${esc(r.name)}</b>
            <div class="mu">${esc(catName(r.cat))} · ${esc(t("freq_" + (r.freq || "monthly")))}${r.day > 0 ? " · 📅 " + esc(t("xDayT").replace("#", r.day)) : ""}</div>
          </div>
          <div style="display:flex;align-items:center;gap:2px">
            <span class="nm">${esc(fmt(r.amount, cur))}</span>
            <button type="button" class="btn d e" data-pf="${esc(r.id)}" title="pause/resume">${r.paused ? "▶️" : "⏸️"}</button>
            <button type="button" class="btn d e" data-ex="${esc(r.id)}" aria-label="edit">✏️</button>
            <button type="button" class="btn d" data-xf="${esc(r.id)}" aria-label="delete">✕</button>
          </div>
        </div>
      `;
    }).join("") : `<span class="mu">${esc(t("noX"))}</span>`;
  }
  if ($("xT")) $("xT").textContent = fmt(L.fixed.reduce((s, r) => s + (+r.amount || 0), 0));
}

export function wireFixedHandlers({ getLedger, getMonth, onRefresh }) {
  let editId = null;

  $("ff")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const day = Math.min(31, Math.max(0, Math.floor(+($("xD")?.value || 0))));
    const freq = $("xFreq")?.value || "monthly";
    await saveRecurring({
      name: $("xN")?.value.trim(),
      amount: +($("xA")?.value || 0),
      cat: $("xC")?.value || DEFAULT_CATEGORIES[0].key,
      account: $("xW")?.value,
      freq,
      ...(day > 0 ? { day } : {}),
    });
    e.target.reset();
    await onRefresh();
  });

  $("eXX")?.addEventListener("click", () => $("dEX")?.close());
  $("fEX")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = getLedger().fixed.find((x) => x.id === editId);
    if (!r) return;
    const day = Math.min(31, Math.max(0, Math.floor(+($("eXD")?.value || 0))));
    await saveRecurring({
      ...r,
      name: $("eXN")?.value.trim(),
      amount: +($("eXA")?.value || 0),
      cat: $("eXC")?.value,
      day: day || r.day,
    });
    $("dEX")?.close();
    await onRefresh();
  });

  $("s-x")?.addEventListener("click", async (e) => {
    const ex = e.target.closest("[data-ex]");
    if (ex) {
      const r = getLedger().fixed.find((x) => x.id === ex.dataset.ex);
      if (!r) return;
      editId = r.id;
      fillCategorySelects(getLedger(), ["eXC"]);
      if ($("eXN")) $("eXN").value = r.name;
      if ($("eXA")) $("eXA").value = r.amount;
      if ($("eXC")) $("eXC").value = r.cat;
      if ($("eXD")) $("eXD").value = r.day || "";
      $("dEX")?.showModal();
      return;
    }

    const pf = e.target.closest("[data-pf]");
    if (pf) {
      const r = getLedger().fixed.find((x) => x.id === pf.dataset.pf);
      if (!r) return;
      await saveRecurring({ ...r, paused: !r.paused });
      await onRefresh();
      return;
    }

    const xf = e.target.closest("[data-xf]");
    if (xf) {
      await removeRecord("recurring", xf.dataset.xf);
      await onRefresh();
    }
  });

  $("bApply")?.addEventListener("click", async () => {
    const L = getLedger();
    if (!L.fixed.length) { toast(t("addFirst")); return; }
    const m = getMonth();
    const active = L.fixed.filter((r) => !r.paused);
    const todo = active.filter((r) => r.last !== m);
    if (!todo.length && !confirm(t("again"))) return;
    const arr = todo.length ? todo : active;
    const d = m === monthOf(todayStr()) ? todayStr() : `${m}-01`;
    for (const r of arr) {
      await addTransaction({ type: "expense", amount: r.amount, cat: r.cat, account: r.account, date: d, note: r.name, fx: true, recurringId: r.id });
      await saveRecurring({ ...r, last: m, lastDue: d });
    }
    toast(t("applied").replace("#", arr.length));
    await onRefresh();
  });
}
