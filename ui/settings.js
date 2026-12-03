// FlousPay v12.0 — ui/settings.js
// Complete Settings tab: Cloud Sync & E2EE Onboarding, Budget Mode, Currencies & FX Rates, Split, Caps,
// 6-digit PIN/Password Lock, Recovery Key, Biometrics, Backups, Export/Import, Legacy v11.1 Cloud Import, Reset.
import { CURRENCIES, BUDGET_MODES, CAPS_EXCLUDED_CATEGORIES } from "../constants.js";
import {
  allCategories, updateSettings, setCategoryCap, setBudgetMode, setRollover,
  transactionsToCsv, resetAllLocalData, todayStr,
} from "../finance.js";
import { exportAll, importAll, createBackup, listBackups, restoreBackup, kvGet, kvSet } from "../store.js";
import { isValidSecret, nd, verifyRecoveryKey } from "../crypto.js";
import {
  getSecurityPanelState, activateVaultLock, deactivateVaultLock, changeSecret,
  bioRegister, bioRemove, promptRecoverySetup, showLockScreen,
} from "../lock.js";
import {
  getAuthState, getSyncStatus, signIn, signOutUser, enableSync, joinDevice, disableSync,
  syncNow, confirmAccountSwitch, importLegacyV11, deleteCloudVault, getConflicts,
  SWITCH_ACCOUNT_CONFIRMATION, WIPE_CLOUD_CONFIRMATION,
} from "../sync.js";
import { t, catName, curLabel, esc } from "./i18n.js";
import { toast, downloadOrCopy } from "./modals.js";
import { renderRatesSettings, saveRatesFromInputs } from "./accounts.js";
import { renderConflictsDialog, refreshConflictBadge } from "./conflicts.js";

const $ = (id) => document.getElementById(id);

export async function renderSettingsTab(L) {
  const st = L.settings;
  const codes = CURRENCIES.map((c) => c.code);

  // Main currency selector
  if ($("sCur")) {
    $("sCur").innerHTML = codes.map((c) => `<option value="${c}">${c}</option>`).join("") + `<option value="custom">${esc(t("sCurO"))}</option>`;
    const known = codes.includes(st.cur);
    $("sCur").value = known ? st.cur : "custom";
    if ($("sCurX")) $("sCurX").value = known ? "" : st.cur;
  }

  // Exchange rates
  renderRatesSettings($("ratesBox"), L);

  // Budget mode (Split vs Envelopes)
  if ($("bModeSplit") && $("bModeEnv")) {
    $("bModeSplit").classList.toggle("on", L.cfg.mode !== BUDGET_MODES.envelope);
    $("bModeEnv").classList.toggle("on", L.cfg.mode === BUDGET_MODES.envelope);
  }
  if ($("envRollover")) $("envRollover").checked = L.cfg.rollover !== false;

  // Smart Split inputs
  ["sA", "sB", "sC"].forEach((id, i) => { if ($(id)) $(id).value = (st.split || [60, 20, 20])[i]; });
  updateSplitSum();

  // Salary day
  if ($("sPd")) {
    if (!$("sPd").options.length) {
      $("sPd").innerHTML = Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("");
    }
    $("sPd").value = String(st.pd || 1);
  }

  // Category caps
  const capL = $("capL");
  if (capL) {
    const capCats = allCategories(L).filter((c) => !CAPS_EXCLUDED_CATEGORIES.includes(c.key));
    const caps = st.caps || {};
    capL.innerHTML = capCats.map((c) => `
      <div class="row">
        <span>${esc(catName(c.key))}</span>
        <span class="mi" style="margin:0">
          <input type="number" min="0" step="1" inputmode="decimal" data-cap="${esc(c.key)}" value="${caps[c.key] > 0 ? caps[c.key] : ""}" placeholder="0" style="width:100px">
          <span class="mu">${esc(curLabel(L.main))}</span>
        </span>
      </div>
    `).join("");
  }

  // Security & Lock section
  await renderSecurityPanel();

  // Cloud Sync section
  await renderCloudPanel();

  // Local Backups list
  await renderBackupsList();
}

function updateSplitSum() {
  const v = ["sA", "sB", "sC"].map((id) => +($(id)?.value || 0));
  const sum = v.reduce((a, b) => a + b, 0);
  if ($("spT")) {
    $("spT").textContent = `${sum}%`;
    $("spT").style.color = sum === 100 ? "var(--ok)" : "var(--er)";
  }
  return v;
}

async function renderSecurityPanel() {
  const sec = await getSecurityPanelState();
  if ($("pinS")) $("pinS").textContent = sec.lockedOn ? t("pinIs") : "";
  if ($("pCurW")) $("pCurW").hidden = !sec.lockedOn;
  if ($("pOn")) $("pOn").hidden = sec.lockedOn;
  if ($("pChg")) $("pChg").hidden = !sec.lockedOn;
  if ($("pOff")) $("pOff").hidden = !sec.lockedOn;
  if ($("recActions")) $("recActions").hidden = !sec.lockedOn;
  if ($("recVerifyBadge")) {
    $("recVerifyBadge").textContent = sec.recVerified ? t("recVerified") : (sec.recHas ? "⚠️" : "");
  }
  if ($("bioW")) $("bioW").hidden = !(sec.lockedOn && sec.bioSup);
  if ($("bioCk")) $("bioCk").checked = !!sec.bioSt.registered;
}

export async function renderCloudPanel() {
  const box = $("clB");
  if (!box) return;
  const [auth, sync, openConfs] = await Promise.all([
    getAuthState().catch(() => ({ user: null, status: "idle" })),
    getSyncStatus().catch(() => ({ syncEnabled: false })),
    getConflicts({ status: "open" }).catch(() => []),
  ]);

  let html = "";
  if (!auth.user) {
    html += `<button type="button" class="btn" data-cl="in" style="width:100%">${esc(t("cl_in"))}</button>`;
  } else {
    html += `
      <div class="row" style="border:0;padding:0 0 8px;justify-content:flex-start;gap:10px">
        <div style="min-width:0">
          <b>${esc(auth.user.displayName || "Google Account")}</b>
          <div class="mu" dir="ltr" style="word-break:break-all">${esc(auth.user.email || auth.user.uid)}</div>
        </div>
      </div>
    `;
    if (auth.bound && auth.bound.uid !== auth.user.uid) {
      html += `
        <div class="al late">
          ${esc(t("cl_mismatch"))}
          <div class="mi"><button type="button" class="btn" data-cl="switch">${esc(t("cl_switchConfirm"))}</button></div>
        </div>
      `;
    } else if (!sync.syncEnabled) {
      html += `
        <div class="bar" style="margin:0 0 8px">
          <button type="button" class="btn" data-cl="enable">${esc(t("cl_enableSync"))}</button>
          <button type="button" class="btn g" data-cl="join">${esc(t("cl_joinDevice"))}</button>
        </div>
      `;
    } else {
      html += `
        <div class="bar" style="margin:0 0 8px">
          <button type="button" class="btn" data-cl="now">${esc(t("cl_now"))}</button>
          <button type="button" class="btn g" data-cl="disable">${esc(t("cl_disableSync"))}</button>
          <button type="button" class="btn g" id="bOpenConflicts" data-cl="conflicts">${esc(t("confH"))} (${openConfs.length})</button>
        </div>
      `;
    }
    html += `
      <div class="bar" style="margin:0">
        <button type="button" class="btn g" data-cl="legacy">${esc(t("cl_importLegacy"))}</button>
        <button type="button" class="btn g" data-cl="out">${esc(t("cl_out"))}</button>
        <button type="button" class="btn d" data-cl="wipe">${esc(t("cl_deleteVault"))}</button>
      </div>
    `;
  }
  box.innerHTML = html;
}

async function renderBackupsList() {
  const el = $("bkList");
  if (!el) return;
  const list = await listBackups();
  el.innerHTML = list.slice(0, 6).map((b) => `
    <div class="row">
      <div>
        <b>${esc(b.reason || b.kind)}</b>
        <div class="mu">${esc(new Date(b.createdAt).toLocaleString())} · ${(b.bytes / 1024).toFixed(1)} KB</div>
      </div>
      ${b.kind !== "legacy" ? `<button type="button" class="btn g" data-bkid="${b.id}">${esc(t("bkRestore"))}</button>` : ""}
    </div>
  `).join("") || `<span class="mu">${esc(t("none"))}</span>`;
}

export function wireSettingsHandlers({ getLedger, onRefresh, afterDataReset }) {
  $("sCur")?.addEventListener("change", async (e) => {
    if (e.target.value !== "custom") {
      await updateSettings({ cur: e.target.value });
      await onRefresh();
    } else $("sCurX")?.focus();
  });
  $("sCurX")?.addEventListener("change", async (e) => {
    const v = e.target.value.trim().slice(0, 6);
    if (!v) return;
    await updateSettings({ cur: v });
    await onRefresh();
  });

  $("ratesBox")?.addEventListener("click", async (e) => {
    if (e.target.id === "bSaveRates") {
      await saveRatesFromInputs(getLedger());
      await onRefresh();
    }
  });

  $("bModeSplit")?.addEventListener("click", async () => { await setBudgetMode(BUDGET_MODES.split); await onRefresh(); });
  $("bModeEnv")?.addEventListener("click", async () => { await setBudgetMode(BUDGET_MODES.envelope); await onRefresh(); });
  $("envRollover")?.addEventListener("change", async (e) => { await setRollover(e.target.checked); await onRefresh(); });

  ["sA", "sB", "sC"].forEach((id) => $(id)?.addEventListener("input", updateSplitSum));
  $("spB")?.addEventListener("click", async () => {
    const sp = updateSplitSum();
    if (sp.reduce((a, b) => a + b, 0) !== 100) { alert(t("spErr")); return; }
    await updateSettings({ split: sp });
    toast(t("spOk"));
    await onRefresh();
  });

  $("sPd")?.addEventListener("change", async (e) => {
    await updateSettings({ pd: +e.target.value || 1 });
    await onRefresh();
  });

  $("capL")?.addEventListener("change", async (e) => {
    const cat = e.target.dataset.cap;
    if (!cat) return;
    await setCategoryCap(cat, Math.max(0, +e.target.value || 0));
    await onRefresh();
  });

  // Security & Lock actions
  $("pOn")?.addEventListener("click", async () => {
    const s1 = nd($("pN")?.value || "");
    const s2 = nd($("pC")?.value || "");
    if (!isValidSecret(s1)) { alert(t("pinBad")); return; }
    if (s1 !== s2) { alert(t("pinMis")); return; }
    try {
      await activateVaultLock(s1);
      ["pCur", "pN", "pC"].forEach((id) => { if ($(id)) $(id).value = ""; });
      toast(t("pinSet"));
      await promptRecoverySetup(s1);
      await renderSecurityPanel();
      await onRefresh();
    } catch (err) {
      alert(err?.code || err?.message || "Error");
    }
  });

  $("pChg")?.addEventListener("click", async () => {
    const oldS = nd($("pCur")?.value || "");
    const s1 = nd($("pN")?.value || "");
    const s2 = nd($("pC")?.value || "");
    if (!isValidSecret(s1)) { alert(t("pinBad")); return; }
    if (s1 !== s2) { alert(t("pinMis")); return; }
    try {
      await changeSecret(oldS, s1);
      ["pCur", "pN", "pC"].forEach((id) => { if ($(id)) $(id).value = ""; });
      toast(t("pinSet"));
      await renderSecurityPanel();
    } catch {
      alert(t("pinWrong"));
    }
  });

  $("pOff")?.addEventListener("click", async () => {
    const cur = nd($("pCur")?.value || "");
    try {
      await deactivateVaultLock(cur);
      ["pCur", "pN", "pC"].forEach((id) => { if ($(id)) $(id).value = ""; });
      toast(t("pinGone"));
      await renderSecurityPanel();
      await onRefresh();
    } catch (err) {
      if (err?.code === "SYNC_ACTIVE") alert("Disable cloud sync first.");
      else alert(t("pinWrong"));
    }
  });

  $("bLockNow")?.addEventListener("click", async () => {
    const { lockSession } = await import("../crypto.js");
    lockSession();
    await showLockScreen({ tryBio: false });
  });

  $("bGenRec")?.addEventListener("click", async () => {
    const cur = prompt(t("pinCur"));
    if (!cur) return;
    try {
      await promptRecoverySetup(cur);
      await renderSecurityPanel();
    } catch {
      alert(t("pinWrong"));
    }
  });

  $("bioCk")?.addEventListener("change", async (e) => {
    const chk = e.target;
    if (!chk.checked) {
      await bioRemove();
      toast(t("bioOff"));
      return;
    }
    const cur = prompt(t("pinCur"));
    if (!cur) { chk.checked = false; return; }
    try {
      await bioRegister(cur, { allowGate: true });
      toast(t("bioOn"));
    } catch (err) {
      chk.checked = false;
      alert(err?.code === "BAD_PIN" ? t("pinWrong") : t("bioErr"));
    }
  });

  // Cloud actions
  $("clB")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-cl]");
    if (!btn) return;
    const act = btn.dataset.cl;
    try {
      if (act === "in") await signIn();
      else if (act === "out") await signOutUser();
      else if (act === "now") { await syncNow({ full: true }); toast("✅"); }
      else if (act === "disable") { await disableSync(); toast("✅"); }
      else if (act === "conflicts") { await renderConflictsDialog(); $("dConf")?.showModal(); }
      else if (act === "enable") {
        const rk = prompt(t("recVerifyPrompt"));
        if (!rk) return;
        await verifyRecoveryKey(rk);
        await enableSync({ recoveryKey: rk });
        toast("✅");
      } else if (act === "join") {
        const rk = prompt(t("recEnterHint"));
        if (!rk) return;
        const sec = prompt(t("pinNew"));
        if (!sec) return;
        await joinDevice({ recoveryKey: rk, newSecret: sec });
        toast("✅");
      } else if (act === "switch") {
        const ack = prompt(t("cl_switchConfirm"));
        if (ack !== SWITCH_ACCOUNT_CONFIRMATION) return;
        const rk = prompt(t("recEnterHint"));
        if (!rk) return;
        await confirmAccountSwitch({ acknowledge: ack, recoveryKey: rk });
        toast("✅");
      } else if (act === "legacy") {
        const rep = await importLegacyV11({ confirm: true });
        toast(`Imported ${rep.imported?.expenses || 0} expenses`);
      } else if (act === "wipe") {
        const typed = prompt(t("cl_deleteVaultPrompt"));
        if (typed !== WIPE_CLOUD_CONFIRMATION) return;
        await deleteCloudVault({ confirm: typed });
        toast("✅");
      }
      await renderCloudPanel();
      await refreshConflictBadge();
      await onRefresh();
    } catch (err) {
      alert(err?.code || err?.message || "Sync error");
    }
  });

  // Data export / import / backup / reset
  $("bCsv")?.addEventListener("click", () => {
    const csv = transactionsToCsv(getLedger(), undefined, { header: t("csvH"), translateCat: catName });
    downloadOrCopy(`flouspay-expenses-${todayStr()}.csv`, csv, "text/csv");
  });

  $("bBak")?.addEventListener("click", async () => {
    const data = await exportAll();
    downloadOrCopy(`flouspay-backup-${todayStr()}.json`, JSON.stringify(data, null, 1), "application/json");
    const ui = (await kvGet("ui", {})) || {};
    await kvSet("ui", { ...ui, lastBak: todayStr() });
    await onRefresh();
  });

  $("bRes")?.addEventListener("click", () => $("fRes")?.click());
  $("fRes")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const txt = await file.text();
      const obj = JSON.parse(txt);
      if (!confirm(t("restQ"))) return;
      if (obj && obj.app === "FlousPay" && obj.data) {
        await importAll(obj);
      } else if (obj && Array.isArray(obj.exp) && Array.isArray(obj.debts)) {
        // Wrap legacy v11.1 JSON export cleanly
        const legacyWrap = {
          app: "FlousPay",
          format: 1,
          data: {
            expenses: obj.exp || [],
            debts: obj.debts || [],
            lent: obj.lent || [],
            fixed: obj.fixed || [],
            goals: obj.goals || [],
            withdrawals: obj.wd || [],
            archive: obj.archive || [],
            kv: [
              { key: "income", value: obj.income || 0 },
              { key: "settings", value: obj.settings || {} },
              { key: "custom", value: obj.custom || [] },
              { key: "quick", value: obj.quick || [] },
              { key: "applied", value: obj.applied || {} },
            ],
          },
        };
        await importAll(legacyWrap);
      } else {
        throw new Error("bad");
      }
      toast("✅");
      await onRefresh();
    } catch {
      alert(t("bad"));
    }
  });

  $("bCreateBak")?.addEventListener("click", async () => {
    await createBackup("manual-user", "manual");
    toast("✅");
    await renderBackupsList();
  });

  $("bkList")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-bkid]");
    if (!btn) return;
    if (!confirm(t("restQ"))) return;
    await restoreBackup(+btn.dataset.bkid);
    toast("✅");
    await onRefresh();
  });

  $("bRst")?.addEventListener("click", async () => {
    if (!confirm(t("rstQ")) || !confirm(t("rstQ2"))) return;
    await resetAllLocalData();
    toast(t("rstD"));
    if (typeof afterDataReset === "function") await afterDataReset();
    else await onRefresh();
  });
}
