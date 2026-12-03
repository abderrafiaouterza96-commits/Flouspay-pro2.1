// FlousPay v12.0 — migrate.js
// Zero-data-loss import of v11.1 (localStorage: budget_mad_v1 / budget_ui / budget_sync_v1) into IndexedDB.
import { db, withWriteLock, uid, okId, LEGACY_KEYS, COLLECTIONS, META_KEYS } from "./db.js";

const FLAG = "migration.v11";
class Skip extends Error {}
const QD = () => [
  { id: "q1", nk: "n1", ic: "☕", amt: 12, cat: "مقهى وترفيه" },
  { id: "q2", nk: "n2", ic: "🚕", amt: 15, cat: "طرونسبور/مازوط" },
  { id: "q3", nk: "n3", ic: "📱", amt: 20, cat: "فواتير وتعبئة" },
];
const DEFAULT_SETTINGS = () => ({ cur: "MAD", split: [60, 20, 20], pd: 1, pay: 0, snow: false, lw: "cash", caps: {} });

export function normalizeLegacy(raw) {
  const s = Object.assign(
    { income: 0, exp: [], debts: [], fixed: [], applied: {}, goals: [], archive: [], custom: [], quick: QD(), wd: [], lent: [] },
    raw && typeof raw === "object" ? raw : {}
  );
  const fixCat = (x) => { if (x && x.cat === "النقدية") x.cat = "التقدية"; };
  (s.exp || []).forEach(fixCat);
  (s.fixed || []).forEach(fixCat);
  (s.archive || []).forEach((a) => {
    if (a && a.cats && a.cats["النقدية"] != null) {
      a.cats["التقدية"] = (a.cats["التقدية"] || 0) + a.cats["النقدية"];
      delete a.cats["النقدية"];
    }
  });
  for (const k of ["exp", "debts", "fixed", "goals", "archive", "custom", "wd", "lent"]) if (!Array.isArray(s[k])) s[k] = [];
  if (!Array.isArray(s.quick)) s.quick = QD();
  if (!s.applied || typeof s.applied !== "object" || Array.isArray(s.applied)) s.applied = {};
  const st = Object.assign(DEFAULT_SETTINGS(), s.settings || {});
  if (!Array.isArray(st.split) || st.split.length !== 3 || st.split.some((x) => !(x >= 0)) || st.split.reduce((a, b) => a + b, 0) !== 100) st.split = [60, 20, 20];
  st.pd = Math.min(31, Math.max(1, +st.pd || 1));
  if (!st.cur) st.cur = "MAD";
  if (!st.caps || typeof st.caps !== "object" || Array.isArray(st.caps)) st.caps = {};
  s.settings = st;
  return s;
}

function readLegacy() {
  const get = (k) => { try { return typeof localStorage !== "undefined" ? localStorage.getItem(k) : null; } catch { return null; } };
  return { data: get(LEGACY_KEYS.data), ui: get(LEGACY_KEYS.ui), sync: get(LEGACY_KEYS.sync) };
}
const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

export async function getMigrationStatus() {
  const row = await db.kv.get(FLAG);
  return row ? row.value : null;
}

export function hasPendingLegacyLocalStorage() {
  return readLegacy().data != null;
}

export const migrateLegacy = ({ dryRun = false } = {}) => withWriteLock(async () => {
  const warnings = [];
  const done = await getMigrationStatus();
  if (done && done.status === "done") return { status: "already", counts: done.counts, warnings };

  const raw = readLegacy();
  if (raw.data == null) {
    if (!dryRun) await db.kv.put({ key: FLAG, value: { status: "done", at: Date.now(), from: "fresh-install", counts: {} } });
    return { status: "fresh", counts: {}, warnings };
  }

  const parsed = parse(raw.data);
  if (parsed === undefined || parsed === null || typeof parsed !== "object") {
    if (!dryRun) await db.backups.add({ createdAt: Date.now(), reason: "legacy-corrupt", kind: "legacy", data: JSON.stringify(raw) });
    return { status: "error", warnings, error: "budget_mad_v1 is not valid JSON; raw copy saved in backups." };
  }

  const S = normalizeLegacy(parsed);
  const now = Date.now();
  const seen = new Set();
  const counts = {};
  const rows = {};
  for (const [lk, table] of Object.entries(COLLECTIONS)) {
    rows[table] = S[lk].map((x) => {
      const r = x && typeof x === "object" ? { ...x } : { value: x };
      if (!okId(r.id) || seen.has(r.id)) {
        if (r.id != null) warnings.push(`${table}: invalid or duplicate id "${String(r.id).slice(0, 40)}" replaced`);
        r.id = uid() + seen.size;
      }
      seen.add(r.id);
      if (!(r.updatedAt > 0)) r.updatedAt = now;
      return r;
    });
    counts[table] = rows[table].length;
  }
  counts.archive = S.archive.length;
  const archiveRows = [], taken = new Set();
  S.archive.forEach((a, i) => {
    const o = a && typeof a === "object" ? { ...a } : { value: a };
    const base = okId(o.month) ? o.month : `legacy-${i + 1}`;
    const key = taken.has(base) ? `${base}#${i + 1}` : base;
    taken.add(key);
    archiveRows.push({ ...o, month: key, ...(key !== o.month ? { origMonth: o.month } : {}), updatedAt: now });
  });

  if (dryRun) return { status: "dry-run", counts, warnings };

  const rawJson = JSON.stringify(raw);
  const prior = await db.backups.where("reason").equals("legacy-raw-v11.1").sortBy("createdAt");
  if (!prior.length || prior[prior.length - 1].data !== rawJson) await db.backups.add({ createdAt: Date.now(), reason: "legacy-raw-v11.1", kind: "legacy", data: rawJson });

  try {
    await db.transaction("rw", db.tables, async () => {
      const flag = await db.kv.get(FLAG);
      if (flag && flag.value && flag.value.status === "done") throw new Skip("already");
      let existing = (await db.archive.count()) + (await db.archives.count());
      for (const table of Object.values(COLLECTIONS)) existing += await db.table(table).count();
      if (existing > 0) throw new Skip("conflict");
      for (const table of Object.values(COLLECTIONS)) {
        await db.table(table).clear();
        await db.table(table).bulkAdd(rows[table]);
      }
      await db.archives.clear();
      await db.archives.bulkAdd(archiveRows);

      for (const k of META_KEYS) await db.kv.put({ key: k, value: S[k], updatedAt: now });
      const ui = parse(raw.ui);
      if (ui && typeof ui === "object") await db.kv.put({ key: "ui", value: ui });
      const sy = parse(raw.sync);
      if (sy && typeof sy === "object") await db.kv.put({ key: "legacy.sync", value: sy });

      for (const table of Object.values(COLLECTIONS)) {
        const n = await db.table(table).count();
        if (n !== counts[table]) throw new Error(`verification failed on ${table}: ${n} != ${counts[table]}`);
      }
      if ((await db.archives.count()) !== counts.archive) throw new Error("verification failed on archive");

      await db.kv.put({ key: FLAG, value: { status: "done", at: Date.now(), from: "v11.1", counts, warnings: warnings.length } });
    });
  } catch (e) {
    if (e instanceof Skip) {
      if (e.message === "already") return { status: "already", counts: ((await getMigrationStatus()) || {}).counts, warnings };
      return { status: "conflict", counts, warnings, error: "v12 data already exists without a migration flag; v11.1 import refused so nothing is overwritten." };
    }
    return { status: "error", counts, warnings, error: String(e && e.message ? e.message : e) };
  }
  return { status: "migrated", counts, warnings };
});

export async function purgeLegacyLocalStorage({ minDays = 14 } = {}) {
  const st = await getMigrationStatus();
  if (!st || st.status !== "done" || st.from !== "v11.1") return { purged: false, reason: "no verified v11.1 migration" };
  if (Date.now() - st.at < minDays * 864e5) return { purged: false, reason: `less than ${minDays} days since migration` };
  const hasBackup = (await db.backups.where("reason").equals("legacy-raw-v11.1").count()) > 0;
  if (!hasBackup) return { purged: false, reason: "legacy raw backup missing" };
  for (const k of Object.values(LEGACY_KEYS)) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
  return { purged: true };
}
