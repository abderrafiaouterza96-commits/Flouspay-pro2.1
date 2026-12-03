// FlousPay v12.0 — ui/goals.js
// Savings goals / jars with optional linked savings account, opId contributions, and celebration confetti.
import { addGoal, contributeToGoal, removeRecord, goalProgress, newOpId, todayStr } from "../finance.js";
import { t, esc, fmt } from "./i18n.js";
import { celebrate, toast } from "./modals.js";

const $ = (id) => document.getElementById(id);

export function renderGoalsTab(L) {
  const savAccs = L.accounts.filter((a) => !a.archived);
  if ($("gAcc")) {
    const prev = $("gAcc").value;
    $("gAcc").innerHTML = `<option value="">—</option>` + savAccs.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.currency)})</option>`).join("");
    if (prev) $("gAcc").value = prev;
  }

  const gl = $("gl");
  if (!gl) return;
  gl.innerHTML = L.goals.length ? L.goals.map((g) => {
    const p = goalProgress(g);
    const linked = g.account ? L.accById.get(g.account) : null;
    return `
      <div class="card">
        <div class="row" style="border:0;padding:0">
          <b>${esc(g.name)}${linked ? ` <span class="mu">(${esc(linked.name)})</span>` : ""}</b>
          <button type="button" class="btn d" data-xg="${esc(g.id)}">${esc(t("del"))}</button>
        </div>
        <div class="pb"><i style="width:${p.pct}%;background:${p.pct >= 100 ? "var(--ok)" : "var(--pr)"}"></i></div>
        <div class="row" style="border:0">
          <span class="nm">${esc(fmt(p.saved))} / ${esc(fmt(p.target))}</span>
          <span class="mu">${p.pct.toFixed(0)}%</span>
        </div>
        <div class="mi">
          <input type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="${esc(t("amtPh"))}" id="g${esc(g.id)}">
          <button type="button" class="btn" data-dep="${esc(g.id)}">${esc(t("dep"))}</button>
        </div>
      </div>
    `;
  }).join("") : `<div class="card mu">${esc(t("noG"))}</div>`;
}

export function wireGoalsHandlers({ onRefresh }) {
  $("fg")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("gN")?.value.trim() || "";
    const target = +($("gT")?.value || 0);
    const saved = +($("gS")?.value || 0);
    const account = $("gAcc")?.value || undefined;
    if (!name || !(target > 0)) return;
    await addGoal({ name, target, saved, account });
    e.target.reset();
    await onRefresh();
  });

  $("s-g")?.addEventListener("click", async (e) => {
    const xg = e.target.closest("[data-xg]");
    if (xg) {
      if (!confirm(t("delG"))) return;
      await removeRecord("goal", xg.dataset.xg);
      await onRefresh();
      return;
    }

    const dep = e.target.closest("[data-dep]");
    if (dep) {
      const id = dep.dataset.dep;
      const v = +($("g" + id)?.value || 0);
      if (!(v > 0)) return;
      const res = await contributeToGoal(id, v, { date: todayStr(), opId: newOpId() });
      const p = goalProgress(res.goal);
      if (p.pct >= 100) celebrate("🎉 " + res.goal.name);
      else toast("✅");
      await onRefresh();
    }
  });
}
