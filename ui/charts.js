// FlousPay v12.0 — ui/charts.js
// Preserves v11.1 SVG Donut Pie Chart, 3-column Income-Flow Sankey SVG, and 12-month Bar Chart using finance.js ledger data.
import { allCategories, groupOfCat, annualSummary, monthTotals, monthIncome } from "../finance.js";
import { BUDGET_GROUPS } from "../constants.js";
import { t, catName, esc, fmt, fmtShort } from "./i18n.js";

export function renderPieChart(container, L, month) {
  if (!container) return;
  const tot = monthTotals(L, month);
  if (!(tot.expense > 0)) {
    container.innerHTML = `<span class="mu">${esc(t("noExp"))}</span>`;
    return;
  }
  const cats = allCategories(L);
  const byCat = { ...tot.byCat };
  let off = 0;
  let svg = '<svg viewBox="0 0 36 36" role="img" aria-label="Pie">';
  let lg = '<div class="lg">';

  for (const c of cats) {
    const v = byCat[c.key];
    if (!(v > 0)) continue;
    delete byCat[c.key];
    const q = (v / tot.expense) * 100;
    svg += `<circle cx="18" cy="18" r="15.9155" fill="none" stroke="${c.color}" stroke-width="6" stroke-dasharray="${q} ${100 - q}" stroke-dashoffset="${-off}"/>`;
    off += q;
    lg += `<div><i style="background:${c.color}"></i><span>${esc(catName(c.key))}</span><b>${esc(fmt(v))} · ${q.toFixed(1)}%</b></div>`;
  }
  // Any unknown category fallback
  for (const [k, v] of Object.entries(byCat)) {
    if (!(v > 0)) continue;
    const q = (v / tot.expense) * 100;
    svg += `<circle cx="18" cy="18" r="15.9155" fill="none" stroke="#64748b" stroke-width="6" stroke-dasharray="${q} ${100 - q}" stroke-dashoffset="${-off}"/>`;
    off += q;
    lg += `<div><i style="background:#64748b"></i><span>${esc(catName(k))}</span><b>${esc(fmt(v))} · ${q.toFixed(1)}%</b></div>`;
  }
  container.innerHTML = `${svg}</svg>${lg}</div>`;
}

export function renderSankeyChart(container, L, month) {
  if (!container) return;
  const tot = monthTotals(L, month);
  const inc = monthIncome(L, month);
  const cats = allCategories(L);
  const pal = Object.fromEntries(cats.map((c) => [c.key, c.color]));

  const groupLabels = { necessities: "nec", debts_savings: "sv", personal: "pe" };
  const gv = BUDGET_GROUPS.map((g) => {
    const catList = Object.entries(tot.byCat)
      .filter(([k, v]) => v > 0 && groupOfCat(L, k) === g.id)
      .map(([k, v]) => ({ k, v }));
    return {
      col: g.color,
      lb: t(groupLabels[g.id] || "pe"),
      v: catList.reduce((a, c) => a + c.v, 0),
      cats: catList,
    };
  }).filter((g) => g.v > 0);

  const rem = Math.max(inc - gv.reduce((a, g) => a + g.v, 0), 0);
  const mid = gv.concat(rem > 0 ? [{ col: "#10b981", lb: t("sR"), v: rem, cats: [] }] : []);
  const T = mid.reduce((a, g) => a + g.v, 0);

  if (!(T > 0) || !gv.length) {
    container.innerHTML = `<span class="mu">${esc(t("skNo"))}</span>`;
    return;
  }

  const right = [];
  gv.forEach((g, gi) => g.cats.forEach((c) => right.push({ k: c.k, v: c.v, gi })));
  const G = 6, Hh = 250, top = 16, n = Math.max(mid.length, right.length);
  const s1 = (Hh - G * Math.max(0, n - 1)) / T;
  const X1 = 4, X2 = 132, X3 = 254, W = 10;

  let y = top;
  mid.forEach((g) => { g.y = y; g.h = g.v * s1; y += g.h + G; });
  y = top;
  right.forEach((r) => { r.y = y; r.h = r.v * s1; y += r.h + G; });

  const band = (xa, ya, xb, yb, h, c) => {
    const xm = (xa + xb) / 2;
    return `<path d="M${xa} ${ya}C${xm} ${ya},${xm} ${yb},${xb} ${yb}V${yb + h}C${xm} ${yb + h},${xm} ${ya + h},${xa} ${ya + h}Z" fill="${c}" opacity=".35"/>`;
  };

  let p = "", nd = "", tx = "", c1 = top;
  mid.forEach((g) => { p += band(X1 + W, c1, X2, g.y, g.h, g.col); c1 += g.h; });
  const cu = mid.map((g) => g.y);
  right.forEach((r) => { p += band(X2 + W, cu[r.gi], X3, r.y, r.h, mid[r.gi].col); cu[r.gi] += r.h; });

  nd += `<rect x="${X1}" y="${top}" width="${W}" height="${Math.max(1, T * s1)}" fill="#047857"/>`;
  tx += `<text x="${X1 + W + 4}" y="${top + 12}">${esc(t("sI"))} ${esc(fmtShort(inc))}</text>`;

  let ly = -9, H = top + Hh + 6;
  mid.forEach((g) => {
    nd += `<rect x="${X2}" y="${g.y}" width="${W}" height="${g.h}" fill="${g.col}"/>`;
    ly = Math.max(g.y + g.h / 2 + 3, ly + 11);
    tx += `<text x="${X2 + W + 4}" y="${ly}">${esc(g.lb)} ${esc(fmtShort(g.v))}</text>`;
  });
  H = Math.max(H, ly + 8);
  ly = -9;
  right.forEach((r) => {
    nd += `<rect x="${X3}" y="${r.y}" width="${W}" height="${r.h}" fill="${pal[r.k] || "#64748b"}"/>`;
    let nm = catName(r.k);
    if (nm.length > 11) nm = nm.slice(0, 10) + "…";
    ly = Math.max(r.y + r.h / 2 + 3, ly + 11);
    tx += `<text x="${X3 + W + 4}" y="${ly}">${esc(nm)} ${esc(fmtShort(r.v))}</text>`;
  });
  H = Math.max(H, ly + 8);

  container.innerHTML = `<svg class="sk" viewBox="0 0 360 ${H}" style="width:100%;height:auto;direction:ltr" role="img">${p}${nd}${tx}</svg>`;
}

export function renderYearlyChart(container, L, month) {
  if (!container) return;
  const year = String(month || "").slice(0, 4);
  const mp = annualSummary(L, year);
  const ks = Object.keys(mp);
  const head = `<h2>${esc(t("yrH"))} ${esc(year)}</h2>`;
  if (!ks.length) {
    container.innerHTML = `${head}<span class="mu">${esc(t("yrNo"))}</span>`;
    return;
  }
  const mx = Math.max(1, ...ks.map((k) => Math.max(mp[k].spent, mp[k].saved)));
  const H = 120, base = 134, bw = 11;
  let b = "", lb = "";
  for (let i = 1; i <= 12; i++) {
    const x = (i - 1) * 30 + 4;
    const d = mp[i];
    if (d) {
      const a = (d.spent / mx) * H, c = (d.saved / mx) * H;
      b += `<rect x="${x}" y="${base - a}" width="${bw}" height="${a}" rx="2" fill="#f97316"/>`;
      b += `<rect x="${x + bw + 1}" y="${base - c}" width="${bw}" height="${c}" rx="2" fill="#10b981"/>`;
    }
    lb += `<text x="${x + bw}" y="${base + 13}" text-anchor="middle">${i}</text>`;
  }
  container.innerHTML =
    `${head}<svg class="sk" viewBox="0 0 364 152" style="width:100%;height:auto;direction:ltr" role="img">` +
    `<text x="2" y="9">${esc(fmtShort(mx))}</text><line x1="0" x2="364" y1="${base}" y2="${base}" stroke="var(--br)"/>${b}${lb}</svg>` +
    `<div class="lgd"><span><i style="background:#f97316"></i>${esc(t("yrS"))}</span><span><i style="background:#10b981"></i>${esc(t("yrV"))}</span></div>`;
}
