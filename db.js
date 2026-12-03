// FlousPay v12.0 — db.js
// IndexedDB layer (local vendored Dexie 4.0.8 ESM, zero-build).
// Sequential schema versions with verified SHA-256 pre-upgrade snapshot before any Dexie schema upgrade.
import Dexie from "./vendor/dexie.min.mjs";

export { Dexie };
export const DB_NAME = "flouspay";
export const MAX_AUTO_BACKUPS = 8;
export const TOMBSTONE_RETENTION_MS = 30 * 864e5; // tombstones live at least 30 days

// v11.1 localStorage keys (read-only for the migration)
export const LEGACY_KEYS = { data: "budget_mad_v1", ui: "budget_ui", sync: "budget_sync_v1" };

// v11.1 property name -> v12 table name
export const COLLECTIONS = {
  exp: "expenses",
  debts: "debts",
  lent: "lent",
  fixed: "fixed",
  goals: "goals",
  wd: "withdrawals",
};
export const META_KEYS = ["income", "settings", "applied", "custom", "quick"];

/* ---------------- sync & migration constants ---------------- */
export const SYNC_TABLES = [...Object.values(COLLECTIONS), "archives", "accounts", "envelopes"];
export const ROW_TABLES = [...SYNC_TABLES, "receipts"];
export const SYNC_KV_KEYS = ["income", "settings", "applied", "custom", "quick", "fin.accounts", "fin.envelopes", "fin.cfg"];
export const COUNTER_FIELDS = { debts: ["paid", "paidBase"], lent: ["paid", "paidBase"], goals: ["saved", "savedBase"] };
export const pkOf = (table) => (table === "archives" ? "month" : "id");

/** kv keys that are never wiped by restore/import, never exported/backed up and never synchronised. */
export const isProtectedKey = (k) => {
  const s = String(k);
  return s.startsWith("sec.") || s.startsWith("migration.") || s.startsWith("sync.");
};

/* ---------------- cross-module write lock (single queue + Web Locks) ---------------- */
// Placed in db.js so crypto.js, migrate.js, store.js, finance.js, and sync.js share one lock with zero circular imports.
let lockChain = Promise.resolve();
export function withWriteLock(fn) {
  const run = () => (globalThis.navigator && navigator.locks ? navigator.locks.request("flouspay-write", fn) : fn());
  const p = lockChain.then(run, run);
  lockChain = p.catch(() => {});
  return p;
}

/* ---------------- IDs & deterministic keys ---------------- */
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (u8) => {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
};

/** Safe, deterministic Firestore-compatible ID for (month, category) envelope cells. */
export const envelopeRowId = (month, cat) => `env_${String(month)}_${b64u(te.encode(String(cat))).slice(0, 140)}`;
export const parseEnvelopeRowId = (id) => {
  const m = /^env_(\d{4}-\d{2})_([A-Za-z0-9_-]+)$/.exec(String(id || ""));
  if (!m) return null;
  try { return { month: m[1], cat: td.decode(unb64u(m[2])) }; } catch { return null; }
};

export const okId = (i) =>
  typeof i === "string" && i.length > 0 && i.length < 200 && !i.includes("/") &&
  i !== "." && i !== ".." && !/^__.*__$/.test(i);

/** CSPRNG ID generator (no Math.random). */
export const uid = () => {
  const buf = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const hex = Array.from(buf).map((x) => x.toString(16).padStart(2, "0")).join("");
  return Date.now().toString(36) + hex;
};

const STABLE = (s) => {
  if (Array.isArray(s)) return "[" + s.map(STABLE).join(",") + "]";
  if (s && typeof s === "object") return "{" + Object.keys(s).sort().filter((k) => s[k] !== undefined).map((k) => JSON.stringify(k) + ":" + STABLE(s[k])).join(",") + "}";
  const j = JSON.stringify(s); return j === undefined ? "null" : j;
};
const sameRow = (a, b) => {
  const strip = ({ updatedAt, deletedAt, dev, ackedAt, ...r }) => STABLE(r);
  return strip(a) === strip(b);
};

/* ---------------- schema upgrades ---------------- */
export function planArchiveRows(oldRows, existing = new Map()) {
  const taken = new Map(existing), out = [];
  for (const a of [...oldRows].sort((x, y) => (x._aid || 0) - (y._aid || 0))) {
    const { _aid, ...rest } = a;
    const base = okId(rest.month) ? rest.month : `legacy-${_aid}`;
    for (const key of [base, `${base}#${_aid}`]) {
      const row = { ...rest, month: key, ...(key !== rest.month ? { origMonth: rest.month } : {}) };
      const cur = taken.get(key);
      if (cur === undefined) { out.push({ key, row }); taken.set(key, row); break; }
      if (cur === null || sameRow(cur, row)) break;
    }
  }
  return out;
}

/** v1 -> v2. Pure IndexedDB work only (no WebCrypto inside a transaction). Idempotent. */
export async function upgradeToV2(tx) {
  const now = Date.now();
  for (const t of Object.values(COLLECTIONS)) {
    await tx.table(t).toCollection().modify((r) => {
      if (!(r.updatedAt > 0)) {
        r.updatedAt = now;
        if (r._enc) r._legacyTimestampDrift = true;
      }
    });
  }
  await tx.table("kv").toCollection().modify((r) => { if (SYNC_KV_KEYS.includes(r.key) && !(r.updatedAt > 0)) r.updatedAt = now; });
  const old = await tx.table("archive").toArray();
  const plain = old.filter((a) => a && !a._enc);
  const encrypted = old.length - plain.length;
  const existing = new Map();
  for (const r of await tx.table("archives").toArray()) existing.set(r.month, r.deletedAt ? null : r);
  const plan = planArchiveRows(plain, existing);
  if (plan.length) await tx.table("archives").bulkPut(plan.map((p) => ({ ...p.row, updatedAt: now })));
  for (const p of plan) if (!(await tx.table("archives").get(p.key))) throw new Error("archive migration verification failed: " + p.key);
  const prev = (await tx.table("kv").get("migration.v2"))?.value || {};
  await tx.table("kv").put({
    key: "migration.v2",
    value: { ...prev, schema: true, at: prev.at || now, archiveEncryptedPending: encrypted, archiveDone: encrypted === 0 && old.length === plain.length },
  });
}

const isEncryptedShape = (v) => !!v && typeof v === "object" && v.v === 1 && v.alg === "A256GCM" && typeof v.iv === "string" && typeof v.ct === "string";

/** v2 -> v3. Normalizes plaintext fin.accounts & fin.envelopes into dedicated stores; encrypted ones are deferred to store.finalizeV3Migration(). */
export async function upgradeToV3(tx) {
  const now = Date.now();
  const accKv = await tx.table("kv").get("fin.accounts");
  const envKv = await tx.table("kv").get("fin.envelopes");
  let accountsDone = true, envelopesDone = true;

  if (accKv && accKv.value !== undefined) {
    if (isEncryptedShape(accKv.value)) {
      accountsDone = false;
    } else if (Array.isArray(accKv.value)) {
      const existingIds = new Set((await tx.table("accounts").toArray()).map((r) => r.id));
      const toPut = accKv.value
        .filter((a) => a && okId(a.id) && !existingIds.has(a.id))
        .map((a) => ({ ...a, updatedAt: a.updatedAt > 0 ? a.updatedAt : (accKv.updatedAt || now), dev: a.dev || accKv.dev }));
      if (toPut.length) await tx.table("accounts").bulkPut(toPut);
    }
  }

  if (envKv && envKv.value !== undefined) {
    if (isEncryptedShape(envKv.value)) {
      envelopesDone = false;
    } else if (envKv.value && typeof envKv.value === "object") {
      const existingIds = new Set((await tx.table("envelopes").toArray()).map((r) => r.id));
      const toPut = [];
      for (const [month, cats] of Object.entries(envKv.value)) {
        if (!/^\d{4}-\d{2}$/.test(month) || !cats || typeof cats !== "object") continue;
        for (const [cat, assigned] of Object.entries(cats)) {
          const id = envelopeRowId(month, cat);
          if (!existingIds.has(id)) {
            toPut.push({ id, month, cat, assigned: +assigned || 0, updatedAt: envKv.updatedAt || now, dev: envKv.dev });
          }
        }
      }
      if (toPut.length) await tx.table("envelopes").bulkPut(toPut);
    }
  }

  const prev = (await tx.table("kv").get("migration.v3"))?.value || {};
  await tx.table("kv").put({
    key: "migration.v3",
    value: { ...prev, schema: true, at: prev.at || now, accountsDone, envelopesDone, done: accountsDone && envelopesDone },
  });
}

export const SCHEMA = [
  {
    n: 1,
    stores: {
      kv: "key",
      expenses: "id, date, cat, w, updatedAt",
      debts: "id, updatedAt",
      lent: "id, updatedAt",
      fixed: "id, updatedAt",
      goals: "id, updatedAt",
      withdrawals: "id, date, updatedAt",
      archive: "++_aid",
      backups: "++id, createdAt, reason, kind",
    },
  },
  {
    n: 2,
    stores: {
      expenses: "id, date, cat, w, updatedAt, deletedAt",
      debts: "id, updatedAt, deletedAt",
      lent: "id, updatedAt, deletedAt",
      fixed: "id, updatedAt, deletedAt",
      goals: "id, updatedAt, deletedAt",
      withdrawals: "id, date, updatedAt, deletedAt",
      archives: "month, updatedAt, deletedAt",
      receipts: "id, updatedAt, deletedAt",
    },
    upgrade: upgradeToV2,
  },
  {
    n: 3,
    stores: {
      expenses: "id, date, type, account, cat, w, updatedAt, deletedAt",
      accounts: "id, updatedAt, deletedAt",
      envelopes: "id, month, updatedAt, deletedAt",
      conflicts: "++cid, id, coll, status, at",
    },
    upgrade: upgradeToV3,
  },
];
export const SCHEMA_VERSION = SCHEMA[SCHEMA.length - 1].n;

export const db = new Dexie(DB_NAME);

for (const v of SCHEMA) {
  const ver = db.version(v.n).stores(v.stores);
  if (v.upgrade) {
    ver.upgrade(async (tx) => {
      await snapshotInUpgrade(tx, `pre-schema-v${v.n}`);
      await v.upgrade(tx);
    });
  }
}

async function snapshotInUpgrade(tx, reason) {
  try {
    if ((await tx.table("backups").where("reason").equals(reason).count()) > 0) return;
    const data = {};
    for (const t of tx.db.tables) {
      if (t.name === "backups") continue;
      try {
        const rows = await tx.table(t.name).toArray();
        data[t.name] = t.name === "kv" ? rows.filter((r) => !isProtectedKey(r.key)) : rows;
      } catch { /* table is new */ }
    }
    await tx.table("backups").add({ createdAt: Date.now(), reason, kind: "auto", data: JSON.stringify(data) });
  } catch (e) {
    console.warn("[db] in-upgrade snapshot failed", e);
  }
}

db.on("versionchange", () => {
  db.close();
  if (typeof dispatchEvent === "function") dispatchEvent(new CustomEvent("flouspay:db-versionchange"));
});

/* ---------------- verified pre-upgrade snapshot ---------------- */
export class MigrationError extends Error {
  constructor(code, detail) { super(code); this.name = "MigrationError"; this.code = code; if (detail) Object.assign(this, detail); }
}
const sha256Hex = async (str) =>
  Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(str)))).map((x) => x.toString(16).padStart(2, "0")).join("");

const idbP = (req) => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
const idbDone = (tx) => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = () => no(tx.error); tx.onabort = () => no(tx.error || new Error("aborted")); });

export const nativeBackend = {
  async open() {
    if (typeof indexedDB === "undefined") return null;
    return new Promise((ok, no) => {
      const req = indexedDB.open(DB_NAME);
      let fresh = false;
      req.onupgradeneeded = (e) => { if (e.oldVersion === 0) { fresh = true; req.transaction.abort(); } };
      req.onsuccess = () => ok(req.result);
      req.onerror = () => (fresh ? ok(null) : no(req.error));
      req.onblocked = () => no(new MigrationError("DB_BLOCKED"));
    });
  },
  async probe() {
    const h = await this.open();
    if (!h) return { exists: false, dexieVersion: 0 };
    const v = h.version / 10; h.close();
    return { exists: true, dexieVersion: v };
  },
  async dumpAll({ includeProtected = false } = {}) {
    const h = await this.open();
    if (!h) return { data: {}, counts: {} };
    try {
      const names = [...h.objectStoreNames].filter((n) => n !== "backups");
      const data = {}, counts = {};
      if (names.length) {
        const tx = h.transaction(names, "readonly");
        for (const n of names) {
          let rows = await idbP(tx.objectStore(n).getAll());
          if (n === "kv" && !includeProtected) rows = rows.filter((r) => !isProtectedKey(r.key));
          data[n] = rows; counts[n] = rows.length;
        }
        await idbDone(tx);
      }
      return { data, counts };
    } finally { h.close(); }
  },
  async latestBackup(reason) {
    const h = await this.open();
    if (!h || ![...h.objectStoreNames].includes("backups")) { h && h.close(); return null; }
    try {
      const all = await idbP(h.transaction("backups", "readonly").objectStore("backups").getAll());
      const m = all.filter((b) => b.reason === reason).sort((a, b) => b.createdAt - a.createdAt)[0];
      return m ? { id: m.id, sha256: m.sha256 || null } : null;
    } finally { h.close(); }
  },
  async addBackup(rec) {
    const h = await this.open();
    try {
      const tx = h.transaction("backups", "readwrite");
      const id = await idbP(tx.objectStore("backups").add(rec));
      await idbDone(tx);
      return id;
    } finally { h.close(); }
  },
  async getBackup(id) {
    const h = await this.open();
    try { return await idbP(h.transaction("backups", "readonly").objectStore("backups").get(id)); } finally { h.close(); }
  },
};

export async function preUpgradeSnapshot({ backend = nativeBackend, targetVersion = SCHEMA_VERSION } = {}) {
  const reason = `pre-schema-v${targetVersion}`;
  const probe = await backend.probe();
  if (!probe.exists || probe.dexieVersion >= targetVersion) return { status: "skipped", reason };
  const { data, counts } = await backend.dumpAll();
  const json = JSON.stringify(data), sha256 = await sha256Hex(json);
  const prior = await backend.latestBackup(reason);
  if (prior && prior.sha256 === sha256) {
    const b = await backend.getBackup(prior.id);
    if (b && b.data && (await sha256Hex(b.data)) === sha256) return { status: "reused", id: prior.id, reason, counts };
  }
  const id = await backend.addBackup({ createdAt: Date.now(), reason, kind: "migration", sha256, counts, data: json });
  const back = await backend.getBackup(id);
  if (!back || back.sha256 !== sha256 || typeof back.data !== "string" || (await sha256Hex(back.data)) !== sha256) throw new MigrationError("SNAPSHOT_VERIFY_FAILED", { reason });
  const parsed = JSON.parse(back.data);
  for (const [t, n] of Object.entries(counts)) if ((parsed[t] || []).length !== n) throw new MigrationError("SNAPSHOT_VERIFY_FAILED", { reason, table: t });
  const live = (await backend.dumpAll()).counts;
  for (const [t, n] of Object.entries(counts)) if (live[t] !== n) throw new MigrationError("SNAPSHOT_STALE", { reason, table: t });
  return { status: "created", id, reason, counts };
}

export const rescueDump = (backend = nativeBackend) => backend.dumpAll({ includeProtected: true });

export async function openDb({ backend } = {}) {
  let snapshot;
  try { snapshot = await preUpgradeSnapshot({ backend: backend || nativeBackend }); }
  catch (e) { throw e instanceof MigrationError ? e : new MigrationError("SNAPSHOT_FAILED", { cause: e }); }
  try { await db.open(); }
  catch (e) {
    throw new MigrationError("UPGRADE_FAILED", { cause: e, snapshot, recovery: "original data untouched; use rescueDump() or restore the pre-upgrade snapshot" });
  }
  let persisted = false;
  try { persisted = !!(navigator.storage && (await navigator.storage.persist())); } catch { /* ignore */ }
  return { version: db.verno, persisted, snapshot };
}
