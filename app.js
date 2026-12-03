// FlousPay v12.0 — app.js
// Application composition root: IndexedDB open + pre-upgrade snapshot -> v11.1 migration -> E2EE lock gate ->
// Finance ledger load -> recurring catchup -> Voice + UI tabs render -> non-blocking Firebase sync + Service Worker.
import { openDb } from "./db.js";
import { migrateLegacy } from "./migrate.js";
import { kvGet, kvSet, isSyncEnabled } from "./store.js";
import {
  loadLedger, autoFixed, ensureCarryForward, addTransaction, allCategories, todayStr, monthOf,
} from "./finance.js";
import { isUnlocked } from "./crypto.js";
import { initLock } from "./lock.js";
import { parseVoiceItems, guessCategory } from "./voice.js";
import { initSync, startSync, syncNow, getSyncStatus } from "./sync.js";

import {
  loadLocales, initLangFromDb, setLang, syncI18nContext, t, catName, fmt,
  applyDomI18n, getLangMeta,
} from "./ui/i18n.js";
import { toast, wireCommonDialogs } from "./ui/modals.js";
import { wireAccountsHandlers } from "./ui/accounts.js";
import { renderDashboard, wireDashboardHandlers } from "./ui/dashboard.js";
import { renderDebtsTab, wireDebtsHandlers } from "./ui/debts.js";
import { renderFixedTab, wireFixedHandlers } from "./ui/fixed.js";
import { renderGoalsTab, wireGoalsHandlers } from "./ui/goals.js";
import { renderCalendarTab, wireCalendarHandlers } from "./ui/calendar.js";
import { renderSettingsTab, renderCloudPanel, wireSettingsHandlers } from "./ui/settings.js";
import { wireConflictsHandlers, refreshConflictBadge } from "./ui/conflicts.js";
import { maybeRunOnboarding } from "./ui/onboarding.js";

const $ = (id) => document.getElementById(id);

let ledger = null;
let selectedMonth = monthOf(todayStr());
let autoNotice = "";
let uiPrefs = {};

function updateThemeAndEyeUi() {
  const darkPref = uiPrefs.theme
    ? uiPrefs.theme === "dark"
    : typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme:dark)").matches;
  document.body.classList.toggle("hide", !!uiPrefs.hide);
  if (uiPrefs.theme) document.documentElement.dataset.theme = uiPrefs.theme;
  else delete document.documentElement.dataset.theme;
  if ($("bEye")) $("bEye").textContent = uiPrefs.hide ? "🙈" : "👁️";
  if ($("bTh")) $("bTh").textContent = darkPref ? "☀️" : "🌙";
}

function renderNotices() {
  const el = $("nt");
  if (!el) return;
  let html = "";
  if (autoNotice) {
    html += `<div class="al ok">${autoNotice}<button type="button" class="ic" data-dism="1" aria-label="close">✕</button></div>`;
  }
  if (ledger) {
    const hasData = ledger.tx.length || ledger.debts.length || ledger.lent.length || ledger.goals.length || ledger.fixed.length;
    const baseDay = uiPrefs.lastBak || uiPrefs.since || todayStr();
    const diffDays = Math.round((new Date(todayStr()) - new Date(baseDay)) / 864e5);
    if (hasData && diffDays >= 7 && uiPrefs.snz !== todayStr()) {
      html += `<div class="al">${t("bkMsg").replace("#", diffDays)}<div class="mi"><button type="button" class="btn" data-bk="1">${t("bkNow")}</button><button type="button" class="btn g" data-bkl="1">${t("bkLater")}</button></div></div>`;
    }
  }
  el.innerHTML = html;
}

function updateSyncBadge(status) {
  const btn = $("syn");
  if (!btn) return;
  const show = status && status !== "idle" && status !== "stopped" && status !== "signed-out";
  btn.hidden = !show;
  if (!show) return;
  const icon = { ok: "☁️", syncing: "🔄", listening: "☁️", offline: "📴", error: "⚠️", paused: "⏸️", locked: "🔒", "account-mismatch": "⚠️", "signed-in": "☁️" }[status] || "☁️";
  const lblKey = { ok: "cl_ok", syncing: "cl_sy", offline: "cl_off", error: "cl_err", "signed-in": "cl_idle", listening: "cl_idle" }[status] || "cl_paused";
  btn.innerHTML = `${icon} <span>${t(lblKey)}</span>`;
}

export async function refreshApp() {
  if (!isUnlocked() && (await import("./crypto.js").then((m) => m.isLockEnabled()))) return;
  ledger = await loadLedger();
  const quick = await kvGet("quick", []);
  ledger._quick = Array.isArray(quick) ? quick : [];
  syncI18nContext({ currency: ledger.main, custom: ledger.custom });

  renderDashboard(ledger, selectedMonth, { quickButtons: ledger._quick });
  renderDebtsTab(ledger);
  renderFixedTab(ledger);
  renderGoalsTab(ledger);
  renderCalendarTab(ledger, selectedMonth);
  await renderSettingsTab(ledger);
  renderNotices();
  await refreshConflictBadge();
}

function handleHashShortcut() {
  const h = location.hash.slice(1);
  if (h !== "add" && h !== "voice") return;
  try { history.replaceState(null, "", location.pathname + location.search); } catch { /* ignore */ }
  if (!$("lock")?.hidden || !$("ob")?.hidden) return;
  document.querySelector('.tabs button[data-t="b"]')?.click();
  if (h === "add") {
    $("bNew")?.click();
    setTimeout(() => $("eA")?.focus(), 180);
  } else {
    setTimeout(() => $("bMic")?.click(), 250);
  }
}

function wireGlobalControls() {
  // Navigation tabs
  $("tabs")?.addEventListener("click", (e) => {
    const k = e.target.dataset.t;
    if (!k) return;
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === k));
    document.querySelectorAll(".sec").forEach((s) => s.classList.toggle("on", s.id === "s-" + k));
  });

  // Top bar language menu
  $("bLg")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if ($("lgl")) $("lgl").hidden = !$("lgl").hidden;
  });
  $("lgl")?.addEventListener("click", async (e) => {
    const code = e.target.dataset.lg;
    if (!code) return;
    if ($("lgl")) $("lgl").hidden = true;
    await setLang(code);
    await refreshApp();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".lm") && $("lgl")) $("lgl").hidden = true;
  });

  // Eye blur & dark theme toggles
  $("bEye")?.addEventListener("click", async () => {
    uiPrefs = { ...((await kvGet("ui", {})) || {}), hide: !uiPrefs.hide };
    await kvSet("ui", uiPrefs);
    updateThemeAndEyeUi();
  });
  $("bTh")?.addEventListener("click", async () => {
    const currentlyDark = uiPrefs.theme ? uiPrefs.theme === "dark" : window.matchMedia?.("(prefers-color-scheme:dark)").matches;
    uiPrefs = { ...((await kvGet("ui", {})) || {}), theme: currentlyDark ? "light" : "dark" };
    await kvSet("ui", uiPrefs);
    updateThemeAndEyeUi();
  });

  // Notices dismiss / backup shortcut
  $("nt")?.addEventListener("click", async (e) => {
    const d = e.target.dataset;
    if (d.dism) { autoNotice = ""; renderNotices(); }
    else if (d.bk) $("bBak")?.click();
    else if (d.bkl) {
      uiPrefs = { ...((await kvGet("ui", {})) || {}), snz: todayStr() };
      await kvSet("ui", uiPrefs);
      renderNotices();
    }
  });

  // Voice FAB
  let activeRec = null;
  $("bMic")?.addEventListener("click", () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast(t("vNo")); return; }
    if (activeRec) { activeRec.stop(); return; }
    const rec = new SR();
    activeRec = rec;
    rec.lang = getLangMeta().speechLoc;
    rec.interimResults = false;
    rec.maxAlternatives = 3;
    $("bMic").classList.add("on");
    toast(t("vListen"));

    rec.onresult = async (e) => {
      const alts = Array.from(e.results[0]);
      let items = [], rawTxt = alts[0].transcript;
      for (const alt of alts) {
        const parsed = parseVoiceItems(alt.transcript);
        if (parsed.length) { items = parsed; rawTxt = alt.transcript; break; }
      }
      if (!items.length) { toast(`${t("vNoAmt")} (${rawTxt})`); return; }
      const cats = allCategories(ledger);
      const createdIds = [];
      let estimated = false;
      const summary = [];
      for (const it of items) {
        const g = guessCategory(it.txt, cats, catName);
        const cat = g || cats[0].key;
        if (!g) estimated = true;
        const tx = await addTransaction({
          type: "expense",
          amount: it.amount,
          cat,
          date: selectedMonth === monthOf(todayStr()) ? todayStr() : `${selectedMonth}-01`,
          note: it.txt.trim(),
        });
        createdIds.push(tx.id);
        summary.push(`${fmt(it.amount)} · ${catName(cat)}${g ? "" : "*"}`);
      }
      await refreshApp();
      toast(`✅ ${summary.join(" | ")}${estimated ? " * " + t("vGuess") : ""}`, {
        actionLabel: t("vUndo"),
        onAction: async () => {
          const { deleteTransaction } = await import("./finance.js");
          for (const id of createdIds) await deleteTransaction(id);
          await refreshApp();
        },
      });
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech") toast(t("vNoAmt"));
      else if (e.error !== "aborted") toast(`${t("vErr")} (${e.error})`);
    };
    rec.onend = () => { $("bMic")?.classList.remove("on"); activeRec = null; };
    try { rec.start(); } catch { $("bMic")?.classList.remove("on"); activeRec = null; }
  });

  $("syn")?.addEventListener("click", () => syncNow({ full: true }).catch(() => {}));
  window.addEventListener("hashchange", handleHashShortcut);
  window.addEventListener("flouspay:local-write", () => {
    refreshConflictBadge().catch(() => {});
  });
}

async function onUnlockedStartup() {
  uiPrefs = (await kvGet("ui", {})) || {};
  if (!uiPrefs.since) {
    uiPrefs = { ...uiPrefs, since: todayStr() };
    await kvSet("ui", uiPrefs);
  }
  updateThemeAndEyeUi();

  await ensureCarryForward().catch(() => {});
  const autoRes = await autoFixed().catch(() => ({ names: [] }));
  if (autoRes.names && autoRes.names.length) {
    autoNotice = `${t("afN").replace("#", autoRes.names.length)} ${autoRes.names.join(", ")}`;
  }

  await refreshApp();
  await maybeRunOnboarding({ L: ledger, onComplete: refreshApp });
  handleHashShortcut();

  // Start sync if previously enabled
  if (await isSyncEnabled()) {
    startSync().catch(() => {});
  }
}

export async function boot() {
  if ($("mon")) $("mon").value = selectedMonth;
  if ($("eD")) $("eD").value = todayStr();

  await openDb();
  await migrateLegacy();
  await loadLocales("./locales.json");
  await initLangFromDb();
  uiPrefs = (await kvGet("ui", {})) || {};
  updateThemeAndEyeUi();
  applyDomI18n();

  wireGlobalControls();
  wireCommonDialogs({ getLedger: () => ledger, onRefresh: refreshApp });
  wireAccountsHandlers({ getLedger: () => ledger, onRefresh: refreshApp });
  wireDashboardHandlers({
    getLedger: () => ledger,
    getMonth: () => selectedMonth,
    setMonth: (m) => { selectedMonth = m; },
    onRefresh: refreshApp,
  });
  wireDebtsHandlers({ getLedger: () => ledger, onRefresh: refreshApp });
  wireFixedHandlers({ getLedger: () => ledger, getMonth: () => selectedMonth, onRefresh: refreshApp });
  wireGoalsHandlers({ onRefresh: refreshApp });
  wireCalendarHandlers({
    getMonth: () => selectedMonth,
    setMonth: (m) => { selectedMonth = m; },
    onRefresh: refreshApp,
  });
  wireConflictsHandlers({ onRefresh: refreshApp });
  wireSettingsHandlers({ getLedger: () => ledger, onRefresh: refreshApp, afterDataReset: onUnlockedStartup });

  const lockRes = await initLock({ t, toast, onUnlocked: onUnlockedStartup });
  if (!lockRes.locked) {
    await onUnlockedStartup();
  }

  // Non-blocking background cloud initialization (offline-safe)
  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    initSync({
      onStatus: (s) => {
        updateSyncBadge(s);
        if (s === "signed-in" || s === "signed-out" || s === "account-mismatch") {
          renderCloudPanel().catch(() => {});
        }
      },
      onEvent: (ev) => {
        if (ev.type === "cycle" && (ev.pulled > 0 || ev.conflicts > 0)) {
          refreshApp().catch(() => {});
        }
        if (ev.type === "conflict" || ev.type === "conflict-resolved") {
          refreshConflictBadge().catch(() => {});
        }
      },
    }).then(async () => {
      const st = await getSyncStatus().catch(() => null);
      if (st) updateSyncBadge(st.status);
    }).catch(() => {});
  }

  // Service worker registration (https/localhost only)
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
  }
}

if (typeof window !== "undefined" && !window.__FLOUSPAY_NO_AUTOBOOT__) {
  boot().catch((e) => console.error("[FlousPay boot error]", e));
}
