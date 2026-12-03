// FlousPay v12.0 — ui/dashboard.js
// Preserves v11.1 Budget dashboard layout & ergonomics over finance.js + store.js (Smart Split, Zero-Based Envelopes, Forecast, Swipe, Receipts).
import { BUDGET_GROUPS, BUDGET_MODES, DEFAULT_CATEGORIES } from "../constants.js";
import {
  overview, addTransaction, addTransactionWithReceipt, splitExpense, updateTransaction, deleteTransaction,
  searchTransactions, assignEnvelope, closeMonth, deleteArchive, setLegacyIncome, allCategories,
  todayStr, monthOf, addMonths, newOpId, r2,
} from "../finance.js";
import { compressReceipt, getReceiptDataUrl } from "../store.js";
import { t, catName, esc, fmt, weekdayName, dayTxt, dailyTitle, isRtl } from "./i18n.js";
import { renderPieChart, renderSankeyChart, renderYearlyChart } from "./charts.js";
import { toast, showImagePreview, fillCategorySelects } from "./modals.js";
import { renderAccountsStrip } from "./accounts.js";
import { openReport } from "./report.js";

const $ = (id) => document.getElementById(id);

function whenText(k) {
  return k < 0 ? t("dLate").replace("#", -k) : k === 0 ? t("dToday") : k === 1 ? t("dTom") : t("dIn").replace("#", k);
}

export function renderDashboard(L, month, { quickButtons = [] } = {}) {
  const ov = overview(L, month, todayStr());
  const activeAccounts = L.accounts.filter((a) => !a.archived);

  // Due alerts
  if ($("al")) {
    $("al").innerHTML = ov.dueAlerts.map(
      (o) => `<div class="al${o.daysDelta < 0 ? " late" : ""}">⏰ <b>${esc(o.name)}</b> — ${esc(whenText(o.daysDelta))} · <span class="nm">${esc(fmt(o.remaining, o.currency))}</span></div>`
    ).join("");
  }

  // Monthly income field (legacy fallback or current income)
  const incInput = $("inc");
  if (incInput && document.activeElement !== incInput) {
    incInput.value = L.legacyIncome || "";
  }

  const inc = ov.income, spent = ov.totals.expense, rem = r2(inc - spent);
  if ($("sI")) $("sI").textContent = fmt(inc);
  if ($("sE")) $("sE").textContent = fmt(spent);
  if ($("sR")) {
    $("sR").textContent = fmt(rem);
    $("sR").style.color = rem < 0 ? "var(--er)" : "inherit";
  }

  // Accounts & Net Worth strip
  renderAccountsStrip($("wl"), L, month);

  // Spending ratio bar
  const p = inc > 0 ? (spent / inc) * 100 : spent > 0 ? 100 : 0;
  const col = p > 90 ? "var(--er)" : p >= 75 ? "var(--wa)" : "var(--ok)";
  if ($("pbar")) { $("pbar").style.width = `${Math.min(p, 100)}%`; $("pbar").style.background = col; }
  if ($("pct")) { $("pct").textContent = `${p.toFixed(0)}%`; $("pct").style.color = col; }
  if ($("pmsg")) $("pmsg").textContent = t(p > 90 ? "m3" : p >= 75 ? "m2" : "m1");

  // Safe daily budget
  if ($("daily")) {
    const d = ov.daily;
    $("daily").innerHTML = d.days
      ? `<div class="mu">${esc(dailyTitle(d.days))}</div><div class="nm" style="font-size:1.6rem;font-weight:700;color:${d.remaining > 0 ? "var(--ok)" : "var(--er)"}">${esc(fmt(d.perDay ?? 0))}</div><div class="mu">${esc(t("left"))} <span class="nm">${esc(fmt(d.remaining))}</span> ÷ ${esc(dayTxt(d.days))}</div>`
      : `<div class="mu">${esc(t("dailyNo"))}</div>`;
  }

  // Forecast
  if ($("fc")) {
    const f = ov.forecast;
    let h = `<h2>${esc(t("fcH"))}</h2>`;
    if (!f.applicable) h += `<span class="mu">${esc(t("fcPast"))}</span>`;
    else if (!(f.income > 0)) h += `<span class="mu">${esc(t("fcNo"))}</span>`;
    else {
      const fCol = f.diff >= 0 ? "var(--ok)" : -f.diff <= f.income * 0.1 ? "var(--or)" : "var(--er)";
      h += `<div class="row" style="border:0;padding:0"><span>${esc(t("fcAvg"))}</span><b class="nm">${esc(fmt(f.avgDaily))}</b></div>` +
        `<div class="row" style="border:0;padding:0"><span>${esc(t("fcProj"))}</span><b class="nm">${esc(fmt(f.projected))}</b></div>` +
        `<div style="margin-top:8px;padding:10px;border-radius:12px;background:var(--bg);border:1px solid ${fCol};color:${fCol};font-weight:700">${esc(t(f.diff >= 0 ? "fcOk" : "fcBad"))} <span class="nm">${esc(fmt(Math.abs(f.diff)))}</span></div>` +
        `<div class="mu" style="margin-top:6px">${esc(t("fcNote"))}</div>`;
    }
    $("fc").innerHTML = h;
  }

  // Month-over-month comparison
  if ($("mm")) {
    const cmp = ov.comparison;
    const isCur = month === monthOf(todayStr());
    const base = isCur ? cmp.samePeriodExpense.prev : cmp.expense.prev;
    let h = `<h2>${esc(t("mmH"))}</h2>`;
    if (!(cmp.expense.prev > 0)) h += `<span class="mu">${esc(t("mmNone"))}</span>`;
    else {
      const diff = spent - base;
      const pc = base > 0 ? (Math.abs(diff) / base) * 100 : 0;
      const same = base > 0 ? pc < 2 : diff === 0;
      const txt = base > 0 ? `${pc.toFixed(0)}% (${fmt(Math.abs(diff))})` : fmt(Math.abs(diff));
      const mCol = same ? "var(--mu)" : diff < 0 ? "var(--ok)" : pc > 20 ? "var(--er)" : "var(--or)";
      h += `<div class="row" style="border:0;padding:0"><span>${esc(t("mmThis"))}</span><b class="nm">${esc(fmt(spent))}</b></div>` +
        `<div class="row" style="border:0;padding:0"><span>${esc(t(isCur ? "mmLast" : "mmFull"))}</span><b class="nm">${esc(fmt(base))}</b></div>` +
        (isCur ? `<div class="row" style="border:0;padding:0"><span>${esc(t("mmFull"))}</span><b class="nm">${esc(fmt(cmp.expense.prev))}</b></div>` : "") +
        `<div style="margin-top:8px;padding:10px;border-radius:12px;background:var(--bg);border:1px solid ${mCol};color:${mCol};font-weight:700">${esc(t(same ? "mmSame" : diff < 0 ? "mmLess" : "mmMore").replace("#", txt))}</div>`;
    }
    $("mm").innerHTML = h;
  }

  // Monthly statistics
  if ($("st")) {
    const st = ov.stats;
    $("st").innerHTML = `<h2>${esc(t("stH"))}</h2>` + (!st.count
      ? `<span class="mu">${esc(t("noExp"))}</span>`
      : `<div class="grid">
          <div class="stat"><small>${esc(t("stBig"))}</small><b class="nm">${esc(fmt(st.biggest.mainAmount))}</b><small>${esc(catName(st.biggest.cat))}</small></div>
          <div class="stat"><small>${esc(t("stDay"))}</small><b>${esc(weekdayName(st.topWeekday))}</b><small class="nm">${esc(fmt(st.topWeekdayAmount))}</small></div>
          <div class="stat"><small>${esc(t("stAvg"))}</small><b class="nm">${esc(fmt(st.dailyAvg))}</b></div>
        </div>`);
  }

  // Yearly trend chart
  renderYearlyChart($("yc"), L, month);

  // Budget card: Smart Split vs Zero-Based Envelopes
  if ($("rule")) {
    if (L.cfg.mode === BUDGET_MODES.envelope) {
      const env = ov.budget;
      $("rule").innerHTML = `
        <div class="row" style="border:0;padding:0 0 6px"><h2 style="margin:0">${esc(t("modeEnv"))}</h2><b class="nm" style="color:${env.readyToAssign < 0 ? "var(--er)" : "var(--ok)"}">${esc(t("envReady"))}: ${esc(fmt(env.readyToAssign))}</b></div>
        ${env.rows.map((r) => `
          <div class="env-row">
            <div><b>${esc(catName(r.cat))}</b><div class="mu nm">${esc(t("use"))}: ${esc(fmt(r.spent))} · ${esc(t("envAvail"))}: <span style="color:${r.available < 0 ? "var(--er)" : "var(--ok)"}">${esc(fmt(r.available))}</span></div></div>
            <input type="number" min="0" step="1" data-envcat="${esc(r.cat)}" value="${r.assigned || ""}" placeholder="0" aria-label="${esc(catName(r.cat))}">
            <button type="button" class="btn g" data-envsave="${esc(r.cat)}">${esc(t("save"))}</button>
          </div>
        `).join("")}
      `;
    } else {
      const sp = ov.budget;
      const lbls = { necessities: "r1", debts_savings: "r2", personal: "r3" };
      $("rule").innerHTML = `<h2>${esc(t("rule"))} ${(L.settings.split || [60, 20, 20]).join("/")}</h2>` + (sp.income > 0
        ? sp.groups.map((g) => {
          const q = (g.ratio || 0) * 100;
          const gCol = g.status === "over" ? "var(--er)" : g.status === "warn" ? "var(--wa)" : "var(--ok)";
          return `<div class="row" style="border:0;padding:0"><span>${esc(t(lbls[g.id]))} ${g.pct}%</span><b class="nm" style="color:${gCol}">${esc(fmt(g.spent))} / ${esc(fmt(g.budget))}</b></div>` +
            `<div class="pb"><i style="width:${Math.min(q, 100)}%;background:${gCol}"></i></div>` +
            (g.spent > g.budget ? `<div class="mu" style="color:var(--er);margin-top:-4px">${esc(t("over"))} ${esc(fmt(g.spent - g.budget))}</div>` : "");
        }).join("")
        : `<span class="mu">${esc(t("ruleNo"))}</span>`);
    }
  }

  // Category caps card
  if ($("cp")) {
    $("cp").innerHTML = `<h2>${esc(t("capH"))}</h2>` + (!ov.caps.length
      ? `<span class="mu">${esc(t("capNo"))}</span>`
      : ov.caps.map((c) => {
        const cCol = c.status === "over" ? "var(--er)" : c.status === "warn" ? "var(--wa)" : "var(--ok)";
        return `<div class="row" style="border:0;padding:6px 0 0"><span>${esc(catName(c.cat))}</span><b class="nm" style="color:${cCol}">${esc(fmt(c.spent))} / ${esc(fmt(c.cap))}</b></div>` +
          `<div class="pb"><i style="width:${Math.min(c.pct, 100)}%;background:${cCol}"></i></div>` +
          (c.spent > c.cap ? `<div class="mu" style="color:var(--er);margin-top:-4px">${esc(t("over"))} ${esc(fmt(c.spent - c.cap))}</div>` : "");
      }).join(""));
  }

  // Quick add bar
  if ($("qb")) {
    $("qb").innerHTML = quickButtons.length
      ? quickButtons.map((q) => `<button type="button" class="btn g" data-qb="${esc(q.id)}">${esc((q.ic ? q.ic + " " : "") + (q.name != null ? q.name : t(q.nk)) + " " + q.amt)}</button>`).join("")
      : `<span class="mu">${esc(t("none"))}</span>`;
  }

  // Populate category filters + account selects in modals
  const qf = $("qF");
  if (qf) {
    const prev = qf.value;
    const cats = allCategories(L);
    qf.innerHTML = `<option value="">${esc(t("fAll"))}</option>` + cats.map((c) => `<option value="${esc(c.key)}">${esc(catName(c.key))}</option>`).join("");
    if (prev && cats.some((c) => c.key === prev)) qf.value = prev;
  }

  ["eW", "eEW", "eToW"].forEach((id) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = activeAccounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.currency)})</option>`).join("");
    if (prev && activeAccounts.some((a) => a.id === prev)) sel.value = prev;
  });

  fillCategorySelects(L, ["eC", "eEC"]);

  // Charts
  renderPieChart($("pie"), L, month);
  renderSankeyChart($("sk"), L, month);

  // Expenses / transactions list
  const listEl = $("el");
  if (listEl) {
    const matches = searchTransactions(L, {
      month,
      query: $("qS")?.value || "",
      cat: $("qF")?.value || "",
    });
    const monthHasAny = L.tx.some((x) => monthOf(x.date) === month);
    listEl.innerHTML = matches.length ? matches.map((x) => {
      const acc = L.accById.get(x.account);
      const cur = (acc && acc.currency) || L.main;
      const badge = x.type === "income" ? "💰 " : x.type === "transfer" ? "🔁 " : "";
      const title = x.type === "income" ? t("txIncome") : x.type === "transfer" ? t("txTransfer") : catName(x.cat);
      const hasReceipt = !!(x.receiptRef || x.img);
      const amtColor = x.type === "income" ? "var(--ok)" : "inherit";
      const amtPrefix = x.type === "income" ? "+" : "";
      return `
        <div class="sx">
          <div class="row" data-txid="${esc(x.id)}">
            <div>
              <b>${badge}${esc(title)}${x.split ? " ✂️" : ""}</b>
              <div class="mu">${esc(x.date)}${acc ? " · " + esc(acc.name) : ""}${x.note ? " · " + esc(x.note) : ""}</div>
            </div>
            <div style="display:flex;align-items:center;gap:4px">
              ${hasReceipt ? `<button type="button" class="btn g" data-im="${esc(x.id)}" aria-label="receipt" style="padding:3px 7px">🧾</button>` : ""}
              <span class="nm" style="color:${amtColor}">${amtPrefix}${esc(fmt(x.amount, cur))}</span>
              <button type="button" class="btn d e" data-ee="${esc(x.id)}" aria-label="edit">✏️</button>
              <button type="button" class="btn d" data-xe="${esc(x.id)}" aria-label="delete">✕</button>
            </div>
          </div>
        </div>
      `;
    }).join("") : `<span class="mu">${esc(t(monthHasAny ? "noMatch" : "none"))}</span>`;
  }

  // Month archives
  if ($("ar")) {
    $("ar").innerHTML = L.archive.length
      ? L.archive.slice().reverse().map((a) => `
          <div class="row">
            <div><b>${esc(a.month)}</b><div class="mu">${esc(t("nec"))} ${esc(fmt(a.nec))} · ${esc(t("sv"))} ${esc(fmt(a.sav))} · ${esc(t("pe"))} ${esc(fmt(a.per))}</div></div>
            <div style="text-align:end">
              <span class="nm">${esc(fmt(a.spent))}</span>
              <div class="mu">${esc(t("of"))} <span class="nm">${esc(fmt(a.income))}</span></div>
              <button type="button" class="btn d e" data-pdf="${esc(a.month)}" aria-label="pdf">📄</button>
              <button type="button" class="btn d" data-xa="${esc(a.month)}" aria-label="delete">✕</button>
            </div>
          </div>
        `).join("")
      : `<span class="mu">${esc(t("noArch"))}</span>`;
  }
}

export function wireDashboardHandlers({ getLedger, getMonth, setMonth, onRefresh }) {
  let receiptBytes = null;
  let receiptMime = "image/jpeg";

  $("mon")?.addEventListener("change", () => { setMonth($("mon").value); onRefresh(); });
  $("inc")?.addEventListener("change", async (e) => {
    await setLegacyIncome(+e.target.value || 0);
    await onRefresh();
  });
  $("qS")?.addEventListener("input", () => onRefresh());
  $("qF")?.addEventListener("change", () => onRefresh());

  // Add transaction dialog (#dAE)
  const syncTxDialogType = () => {
    const ty = $("eType")?.value || "expense";
    if ($("eCatWrap")) $("eCatWrap").hidden = ty !== "expense";
    if ($("eToWrap")) $("eToWrap").hidden = ty !== "transfer";
    if ($("eSpWrap")) $("eSpWrap").hidden = ty !== "expense";
  };
  $("eType")?.addEventListener("change", syncTxDialogType);
  $("eSp")?.addEventListener("change", () => { if ($("eSpW")) $("eSpW").hidden = !$("eSp").checked; });

  const resetReceiptPreview = () => {
    receiptBytes = null;
    if ($("eRp")) { $("eRp").hidden = true; $("eRp").src = ""; }
    if ($("eRx")) $("eRx").hidden = true;
    if ($("eR")) $("eR").value = "";
  };
  $("eRb")?.addEventListener("click", () => $("eR")?.click());
  $("eRx")?.addEventListener("click", resetReceiptPreview);
  $("eR")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    resetReceiptPreview();
    if (!file) return;
    try {
      receiptBytes = await compressReceipt(file);
      receiptMime = "image/jpeg";
      const url = URL.createObjectURL(new Blob([receiptBytes], { type: receiptMime }));
      if ($("eRp")) { $("eRp").src = url; $("eRp").hidden = false; }
      if ($("eRx")) $("eRx").hidden = false;
    } catch {
      toast(t("imgBad"));
    }
  });

  $("bNew")?.addEventListener("click", () => {
    if ($("eD")) $("eD").value = todayStr();
    if ($("eType")) $("eType").value = "expense";
    syncTxDialogType();
    $("dAE")?.showModal();
  });
  $("bNewIncome")?.addEventListener("click", () => {
    if ($("eD")) $("eD").value = todayStr();
    if ($("eType")) $("eType").value = "income";
    syncTxDialogType();
    $("dAE")?.showModal();
  });
  $("aeX")?.addEventListener("click", () => $("dAE")?.close());

  $("fe")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const type = $("eType")?.value || "expense";
    const amount = +($("eA")?.value || 0);
    const date = $("eD")?.value || todayStr();
    const cat = $("eC")?.value || DEFAULT_CATEGORIES[0].key;
    const account = $("eW")?.value;
    const toAccount = $("eToW")?.value;
    const note = $("eNote")?.value.trim() || "";

    try {
      if (type === "expense" && $("eSp")?.checked) {
        await splitExpense({
          amount, cat, account, date,
          personName: $("eSpN")?.value.trim() || t("splWd"),
          note,
          opId: newOpId(),
          receiptBytes,
        });
      } else if (receiptBytes && type === "expense") {
        await addTransactionWithReceipt({ type, amount, cat, account, date, note }, { receiptBytes, mime: receiptMime });
      } else if (type === "transfer") {
        await addTransaction({ type: "transfer", amount, account, toAccount, date, note: note || t("txTransfer") });
      } else {
        await addTransaction({ type, amount, cat: type === "expense" ? cat : undefined, account, date, note });
      }
      if ($("eA")) $("eA").value = "";
      if ($("eNote")) $("eNote").value = "";
      if ($("eSp")) $("eSp").checked = false;
      if ($("eSpW")) $("eSpW").hidden = true;
      if ($("eSpN")) $("eSpN").value = "";
      resetReceiptPreview();
      $("dAE")?.close();
      await onRefresh();
    } catch (err) {
      alert(err?.message || err?.code || "Error");
    }
  });

  // Quick-add & envelope save & transaction actions inside #s-b
  let editingTxId = null;
  const openEditTx = (id) => {
    const L = getLedger();
    const tx = L.tx.find((x) => x.id === id);
    if (!tx) return;
    editingTxId = id;
    fillCategorySelects(L, ["eEC"]);
    if ($("eEA")) $("eEA").value = tx.amount;
    if ($("eED")) $("eED").value = tx.date;
    if ($("eEC")) $("eEC").value = tx.cat || DEFAULT_CATEGORIES[0].key;
    if ($("eEW")) $("eEW").value = tx.account || "";
    if ($("eEN")) $("eEN").value = tx.note || "";
    $("dEE")?.showModal();
  };
  $("eEX")?.addEventListener("click", () => $("dEE")?.close());
  $("fEE")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!editingTxId) return;
    try {
      await updateTransaction(editingTxId, {
        amount: +($("eEA")?.value || 0),
        date: $("eED")?.value || todayStr(),
        cat: $("eEC")?.value,
        account: $("eEW")?.value || undefined,
        note: $("eEN")?.value.trim() || "",
      });
      $("dEE")?.close();
      await onRefresh();
    } catch (err) {
      alert(err?.message || err?.code || "Error");
    }
  });

  $("s-b")?.addEventListener("click", async (e) => {
    const qbBtn = e.target.closest("[data-qb]");
    if (qbBtn) {
      const L = getLedger();
      const q = (L._quick || []).find((x) => x.id === qbBtn.dataset.qb);
      if (!q) return;
      await addTransaction({
        type: "expense",
        amount: q.amt,
        cat: q.cat,
        date: getMonth() === monthOf(todayStr()) ? todayStr() : `${getMonth()}-01`,
        note: q.name != null ? q.name : t(q.nk),
      });
      await onRefresh();
      return;
    }

    const envBtn = e.target.closest("[data-envsave]");
    if (envBtn) {
      const cat = envBtn.dataset.envsave;
      const inp = envBtn.closest(".env-row")?.querySelector("input");
      await assignEnvelope(getMonth(), cat, +(inp?.value || 0));
      toast("✅");
      await onRefresh();
      return;
    }

    const ee = e.target.closest("[data-ee]");
    if (ee) { openEditTx(ee.dataset.ee); return; }

    const xe = e.target.closest("[data-xe]");
    if (xe) {
      const L = getLedger();
      const old = L.tx.find((x) => x.id === xe.dataset.xe);
      if (!old) return;
      try {
        await deleteTransaction(old.id);
        await onRefresh();
        toast(t("swDel"), {
          actionLabel: t("vUndo"),
          onAction: async () => { await addTransaction(old); await onRefresh(); },
        });
      } catch (err) {
        alert(err?.message || err?.code || "Error");
      }
      return;
    }

    const im = e.target.closest("[data-im]");
    if (im) {
      const L = getLedger();
      const tx = L.tx.find((x) => x.id === im.dataset.im);
      if (!tx) return;
      const url = await getReceiptDataUrl(tx);
      if (url) showImagePreview(url);
      else toast(t("imgBad"));
      return;
    }

    const pdf = e.target.closest("[data-pdf]");
    if (pdf) { openReport(getLedger(), pdf.dataset.pdf); return; }

    const xa = e.target.closest("[data-xa]");
    if (xa) {
      await deleteArchive(xa.dataset.xa);
      await onRefresh();
    }
  });

  $("bClose")?.addEventListener("click", async () => {
    const m = getMonth();
    if (!confirm(t("cq1") + m + t("cq2"))) return;
    await closeMonth(m);
    const nextM = addMonths(m, 1);
    setMonth(nextM);
    if ($("mon")) $("mon").value = nextM;
    await onRefresh();
    if (typeof window !== "undefined" && window.scrollTo) window.scrollTo(0, 0);
    toast(t("closed"));
  });

  $("bPdf")?.addEventListener("click", () => openReport(getLedger(), getMonth()));

  // Swipe gestures on expense rows (pointer touch/pen)
  const el = $("el");
  if (el && !el.dataset.swipeWired) {
    el.dataset.swipeWired = "1";
    let sw = null;
    const resetSwipe = (r) => {
      r.style.transition = "transform .2s";
      r.style.transform = "";
      setTimeout(() => { if (r.parentNode) r.parentNode.className = "sx"; }, 200);
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" || e.target.closest("button,img")) return;
      const r = e.target.closest(".sx>.row");
      if (r) sw = { r, x: e.clientX, y: e.clientY, dx: 0, id: e.pointerId, on: false };
    });
    el.addEventListener("pointermove", (e) => {
      if (!sw || e.pointerId !== sw.id) return;
      const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
      if (!sw.on) {
        if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }
        if (Math.abs(dx) < 10) return;
        sw.on = true;
        sw.r.style.transition = "none";
        try { sw.r.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      sw.dx = dx;
      sw.r.style.transform = `translateX(${dx}px)`;
      sw.r.parentNode.className = "sx " + (dx > 0 ? "r" : "l");
    });
    ["pointerup", "pointercancel"].forEach((ev) => {
      el.addEventListener(ev, async (e) => {
        if (!sw || e.pointerId !== sw.id) return;
        const { r, dx, on } = sw;
        sw = null;
        if (!on) return;
        resetSwipe(r);
        if (ev === "pointercancel") return;
        const id = r.dataset.txid;
        if (!id) return;
        const ltrSwap = isRtl() ? -dx : dx;
        if (ltrSwap > 90) openEditTx(id);
        else if (ltrSwap < -90) {
          const old = getLedger().tx.find((x) => x.id === id);
          if (!old) return;
          try {
            await deleteTransaction(id);
            await onRefresh();
            toast(t("swDel"), { actionLabel: t("vUndo"), onAction: async () => { await addTransaction(old); await onRefresh(); } });
          } catch { /* ignore */ }
        }
      });
    });
  }
}
