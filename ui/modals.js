// FlousPay v12.0 — ui/modals.js
// Toast notifications, confetti celebration, image viewer, fallback copy dialog, Quick-Add editor, and New Category dialog.
import { addCustomCategory, saveQuickButtons, allCategories } from "../finance.js";
import { BUDGET_GROUPS } from "../constants.js";
import { t, catName, esc } from "./i18n.js";

const $ = (id) => document.getElementById(id);

let toastHandle = null;
export function toast(msg, { actionLabel, onAction, ms = 6000 } = {}) {
  const el = $("toast");
  if (!el) return;
  el.innerHTML = esc(msg);
  if (actionLabel && typeof onAction === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = actionLabel;
    btn.onclick = async () => {
      el.hidden = true;
      await onAction();
    };
    el.appendChild(btn);
  }
  el.hidden = false;
  clearTimeout(toastHandle);
  toastHandle = setTimeout(() => { el.hidden = true; }, ms);
}

export function celebrate(msg) {
  toast(msg);
  if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion:reduce)").matches) return;
  const c = document.createElement("canvas");
  c.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:40";
  c.width = innerWidth;
  c.height = innerHeight;
  document.body.appendChild(c);
  const g = c.getContext("2d");
  const cols = ["#10b981", "#f5c542", "#d4a017", "#34d399", "#ef4444", "#3b82f6", "#a855f7"];
  const Q = Array.from({ length: 140 }, () => ({
    x: Math.random() * c.width,
    y: -20 - Math.random() * c.height * 0.4,
    vx: (Math.random() - 0.5) * 4,
    vy: 2 + Math.random() * 4,
    r: 4 + Math.random() * 5,
    a: Math.random() * 6,
    c: cols[(Math.random() * cols.length) | 0],
  }));
  let n = 0;
  (function frame() {
    g.clearRect(0, 0, c.width, c.height);
    for (const p of Q) {
      p.x += p.vx;
      p.y += p.vy;
      p.a += 0.15;
      g.save();
      g.translate(p.x, p.y);
      g.rotate(p.a);
      g.fillStyle = p.c;
      g.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 0.6);
      g.restore();
    }
    if (++n < 150) requestAnimationFrame(frame);
    else c.remove();
  })();
}

export function downloadOrCopy(filename, text, mime) {
  try {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: mime }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return true;
  } catch {
    if ($("dm")) $("dm").textContent = `${t("copy")} ${filename}`;
    if ($("ta")) $("ta").value = text;
    $("dlg")?.showModal();
    return false;
  }
}

export function showImagePreview(dataUrl) {
  if (!dataUrl || !$("dI") || !$("dIm")) return;
  $("dIm").src = dataUrl;
  $("dI").showModal();
}

export function fillCategorySelects(L, selectIds) {
  const cats = allCategories(L);
  for (const id of selectIds) {
    const s = $(id);
    if (!s) continue;
    const prev = s.value;
    s.innerHTML = cats.map((c) => `<option value="${esc(c.key)}">${esc(c.icon || "")} ${esc(catName(c.key))}</option>`).join("");
    if (prev && cats.some((c) => c.key === prev)) s.value = prev;
  }
}

export function wireCommonDialogs({ getLedger, onRefresh }) {
  $("dIc")?.addEventListener("click", () => $("dI").close());
  $("dc")?.addEventListener("click", () => $("dlg").close());
  $("ncX")?.addEventListener("click", () => $("dNC").close());

  let targetSelectId = "eC";
  document.body.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-nc]");
    if (!btn) return;
    targetSelectId = btn.dataset.nc || "eC";
    $("fNC")?.reset();
    const sel = $("ncG");
    if (sel) {
      const L = getLedger();
      const sp = L.settings.split || [60, 20, 20];
      sel.innerHTML = BUDGET_GROUPS.map(
        (g, i) => `<option value="${g.id}">${esc(t("g_" + g.legacy))} ${sp[i]}%</option>`
      ).join("");
    }
    $("dNC")?.showModal();
  });

  $("fNC")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ar = $("ncAr")?.value.trim() || "";
    const fr = $("ncFr")?.value.trim() || "";
    const group = $("ncG")?.value || "personal";
    try {
      const created = await addCustomCategory({ ar, fr, group });
      $("dNC").close();
      await onRefresh();
      const s = $(targetSelectId);
      if (s) s.value = created.key;
    } catch (err) {
      if (err?.code === "DUPLICATE_CATEGORY") alert(t("dup"));
      else alert(err?.message || "Error");
    }
  });

  // Quick-add button editor dialog
  let qw = [];
  const renderQuickRows = () => {
    const cats = allCategories(getLedger());
    const box = $("qL");
    if (!box) return;
    box.innerHTML = qw.map((q, i) => `
      <div class="qr">
        <input class="qn" value="${esc(q.name != null ? q.name : t(q.nk))}" aria-label="${esc(t("qName"))}">
        <input class="qa" type="number" min="0.01" step="0.01" inputmode="decimal" value="${q.amt || ""}" aria-label="${esc(t("amtS"))}">
        <select class="qc">${cats.map((c) => `<option value="${esc(c.key)}"${c.key === q.cat ? " selected" : ""}>${esc(catName(c.key))}</option>`).join("")}</select>
        <button type="button" class="btn d" data-qd="${i}">✕</button>
      </div>
    `).join("");
  };
  const syncQuickInputs = () => {
    document.querySelectorAll("#qL .qr").forEach((r, i) => {
      if (!qw[i]) return;
      qw[i].name = r.querySelector(".qn")?.value.trim() || "";
      delete qw[i].nk;
      qw[i].amt = +(r.querySelector(".qa")?.value) || 0;
      qw[i].cat = r.querySelector(".qc")?.value || qw[i].cat;
    });
  };
  $("bQE")?.addEventListener("click", () => {
    const L = getLedger();
    // Read from current quick buttons loaded into ui cache or kv
    qw = (L._quick || []).map((q) => ({ ...q }));
    renderQuickRows();
    $("dQ")?.showModal();
  });
  $("qL")?.addEventListener("click", (e) => {
    const idx = e.target.dataset.qd;
    if (idx == null) return;
    syncQuickInputs();
    qw.splice(+idx, 1);
    renderQuickRows();
  });
  $("qAdd")?.addEventListener("click", () => {
    syncQuickInputs();
    qw.push({ id: "q_" + Date.now(), name: t("qDef"), amt: 10, cat: "التقدية" });
    renderQuickRows();
  });
  $("qX")?.addEventListener("click", () => $("dQ").close());
  $("fQ")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    syncQuickInputs();
    await saveQuickButtons(qw);
    $("dQ").close();
    await onRefresh();
  });
}
