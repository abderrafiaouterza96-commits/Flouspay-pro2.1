// FlousPay v12.0 — store.js
// Repository layer. The only module the UI/engines use to touch IndexedDB.
// All WebCrypto sealing runs BEFORE opening any IndexedDB transaction.
// All mutating operations acquire db.js's shared `withWriteLock` (via internal *Impl helpers to avoid non-reentrant deadlocks).
import {
  db, withWriteLock, uid, COLLECTIONS, META_KEYS, MAX_AUTO_BACKUPS, SYNC_TABLES, SYNC_KV_KEYS,
  ROW_TABLES, COUNTER_FIELDS, TOMBSTONE_RETENTION_MS, pkOf, isProtectedKey, planArchiveRows,
  envelopeRowId,
} from "./db.js";
import {
  getSessionKey, sealRecord, openRecord, encryptPayload, decryptPayload, isEncrypted, isLockEnabled,
  SecurityError, encryptBytes, decryptBytes, receiptAad, b64e, b64d, isRecoveryVerified,
  enableLock, disableLock, upgradeLegacyPin,
} from "./crypto.js";
export { uid, isProtectedKey, withWriteLock };

const J = JSON.stringify;
const snaps = new WeakMap();
let epoch = 0, lastSnap = { epoch: 0, sig: {}, kv: {} };
const snapOf = (S) => { const sn = (S && snaps.get(S)) || lastSnap; return sn.epoch === epoch ? sn : { epoch, sig: {}, kv: {} }; };

function notifyLocalWrite(detail) {
  try {
    if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
      globalThis.dispatchEvent(new CustomEvent("flouspay:local-write", { detail }));
    }
  } catch { /* ignore in minimal runtimes */ }
}

/* ------------------------------ key policy ------------------------------ */
export const isClearKey = (k) => isProtectedKey(k) || String(k).startsWith("legacy.") || k === "ui";

async function writeKey() {
  const k = getSessionKey();
  if (k) return k;
  if (await isLockEnabled()) throw new SecurityError("NO_SESSION");
  return null;
}
function readKey() { const k = getSessionKey(); if (!k) throw new SecurityError("NO_SESSION"); return k; }
const keepFor = (table) => [pkOf(table), "updatedAt", "deletedAt", "dev"];
const ctx = (table, row) => `${table}:${row[pkOf(table)]}`;

const seal = (table, row, k) => {
  if (table === "receipts") {
    if (typeof row.blob !== "string" || row.alg !== "A256GCM") throw new SecurityError("RECEIPT_NOT_ENCRYPTED");
    return row;
  }
  return k ? sealRecord(row, k, { keep: keepFor(table), context: ctx(table, row) }) : row;
};
const unseal = (table, row, k) => (row && row._enc ? openRecord(row, k, { context: ctx(table, row) }) : row);

function unwrapKvPlain(plain) {
  return plain && typeof plain === "object" && plain._fpKv === 1 ? plain.v : plain;
}
async function sealKvValue(key, value, k, updatedAt, dev) {
  if (!k || isClearKey(key)) return value;
  const payload = updatedAt > 0 ? { _fpKv: 1, v: value, updatedAt, dev: dev ?? null } : value;
  return encryptPayload(payload, k, "kv:" + key);
}

/* ------------------------------ device id, clock, sync flag ------------------------------ */
const K_DEV = "sync.deviceId", K_SYNC = "sync.config", K_MIG2 = "migration.v2", K_MIG3 = "migration.v3", K_CLOCK = "sync.clock";
const hex = (u8) => Array.from(u8).map((x) => x.toString(16).padStart(2, "0")).join("");

export async function getDeviceId() {
  const r = await db.kv.get(K_DEV);
  if (r && typeof r.value === "string" && r.value) return r.value;
  return db.transaction("rw", db.kv, async () => {
    const again = await db.kv.get(K_DEV);
    if (again && typeof again.value === "string" && again.value) return again.value;
    const id = "dev_" + hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    await db.kv.put({ key: K_DEV, value: id, createdAt: Date.now() });
    return id;
  });
}

let lastStamp = 0;
async function stampNow() {
  if (lastStamp === 0) {
    const row = await db.kv.get(K_CLOCK);
    if (row && typeof row.value === "number" && row.value > lastStamp) lastStamp = row.value;
  }
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

export async function getSyncConfig() { const r = await db.kv.get(K_SYNC); return { enabled: false, ...((r && r.value) || {}) }; }
export const isSyncEnabled = async () => !!(await getSyncConfig()).enabled;

async function setSyncEnabledImpl(on) {
  if (on) {
    if (!(await isLockEnabled())) throw new SecurityError("LOCK_REQUIRED");
    if (!(await isRecoveryVerified())) throw new SecurityError("RECOVERY_NOT_VERIFIED");
  }
  const cfg = await getSyncConfig();
  await db.kv.put({ key: K_SYNC, value: { ...cfg, enabled: !!on, changedAt: Date.now() } });
  return !!on;
}
export const setSyncEnabled = (on) => withWriteLock(() => setSyncEnabledImpl(on));

/* ------------------------------ key/value ------------------------------ */
export async function kvGet(key, fallback = undefined) {
  const r = await db.kv.get(key);
  if (!r) return fallback;
  if (isEncrypted(r.value)) {
    const dec = await decryptPayload(r.value, readKey(), "kv:" + key);
    return unwrapKvPlain(dec);
  }
  return r.value;
}
export const kvSet = (key, value) => withWriteLock(() => writeBatchImpl({ kv: { [key]: value } }));
export const kvDelete = (key) => withWriteLock(() => db.kv.delete(key));

/* ------------------------------ row-level API ------------------------------ */
export async function readTable(name, { includeDeleted = false } = {}) {
  let rows = await db.table(name).toArray();
  if (!includeDeleted) rows = rows.filter((r) => !r.deletedAt);
  const k = rows.some((r) => r._enc) ? readKey() : null;
  return Promise.all(rows.map((r) => unseal(name, r, k)));
}

async function removeRows(table, ids, { syncOn, now, dev }) {
  if (!ids.length) return;
  if (!syncOn) { await db.table(table).bulkDelete(ids); return; }
  const key = pkOf(table), cur = await db.table(table).bulkGet(ids), tombs = [];
  cur.forEach((r, i) => {
    if (!r || r.deletedAt) return;
    const up = Math.max(now, (r.updatedAt || 0) + 1);
    if (table === "receipts") {
      // Keep metadata needed for remote Storage deletion; drop local plaintext-unrelated blob only after delete/sync if safe
      const cloudDelPending = !!(r.cloud && r.cloud.state === "confirmed");
      tombs.push({ id: ids[i], owner: r.owner, updatedAt: up, deletedAt: now, dev, cloudDelPending, blob: null, mime: r.mime });
    } else {
      tombs.push({ [key]: ids[i], updatedAt: up, deletedAt: now, dev });
    }
  });
  if (tombs.length) await db.table(table).bulkPut(tombs);
}

async function writeBatchImpl({ put = {}, remove = {}, kv = {} } = {}) {
  const needKey = Object.values(put).some((a) => a.length) || Object.keys(kv).some((k) => !isClearKey(k));
  const k = needKey ? await writeKey() : null;
  const touches = Object.values(put).some((a) => a.length) || Object.values(remove).some((a) => a.length) || Object.keys(kv).some((key) => !isProtectedKey(key));
  const dev = touches ? await getDeviceId() : undefined;
  const syncOn = touches ? await isSyncEnabled() : false;
  const now = await stampNow(), sealed = {};
  let maxStamp = now;
  for (const [t, rows] of Object.entries(put)) {
    const key = pkOf(t);
    for (const r of rows) { if (!r[key]) { if (key === "id") r.id = uid(); else throw new Error(`${t}: missing ${key}`); } }
    const prev = rows.length ? await db.table(t).bulkGet(rows.map((r) => r[key])) : [];
    sealed[t] = await Promise.all(rows.map((r, i) => {
      const cleanRow = { ...r };
      delete cleanRow._legacyTimestampDrift;
      cleanRow.updatedAt = Math.max(now, ((prev[i] && prev[i].updatedAt) || 0) + 1);
      cleanRow.dev = dev;
      if (cleanRow.updatedAt > maxStamp) maxStamp = cleanRow.updatedAt;
      return seal(t, cleanRow, k);
    }));
  }
  const kvKeys = Object.keys(kv);
  const prevKv = kvKeys.length ? await db.kv.bulkGet(kvKeys) : [];
  const kvRows = await Promise.all(kvKeys.map(async (key, i) => {
    const value = kv[key];
    const row = { key };
    if (!isProtectedKey(key)) {
      const up = Math.max(now, ((prevKv[i] && prevKv[i].updatedAt) || 0) + 1);
      if (up > maxStamp) maxStamp = up;
      row.updatedAt = up;
      row.dev = dev;
      row.value = await sealKvValue(key, value, k, up, dev);
    } else {
      row.value = k && !isClearKey(key) ? await encryptPayload(value, k, "kv:" + key) : value;
    }
    return row;
  }));
  lastStamp = Math.max(lastStamp, maxStamp);
  await db.transaction("rw", db.tables, async () => {
    for (const [t, rows] of Object.entries(sealed)) if (rows.length) await db.table(t).bulkPut(rows);
    for (const [t, ids] of Object.entries(remove)) await removeRows(t, ids, { syncOn, now, dev });
    if (kvRows.length) await db.kv.bulkPut(kvRows);
    if (touches) await db.kv.put({ key: K_CLOCK, value: lastStamp });
  });
  if (touches) notifyLocalWrite({ tables: Object.keys(put).concat(Object.keys(remove)), kv: kvKeys.filter((x) => !isProtectedKey(x)) });
}
export const writeBatch = (ops) => withWriteLock(() => writeBatchImpl(ops));
export const writeBatchUnlocked = writeBatchImpl;

/* ------------------------------ archive & v3 migration finalizers ------------------------------ */
const getMig2 = async () => ((await db.kv.get(K_MIG2)) || {}).value || {};
const putMig2 = async (patch) => db.kv.put({ key: K_MIG2, value: { ...(await getMig2()), ...patch } });
const getMig3 = async () => ((await db.kv.get(K_MIG3)) || {}).value || {};
const putMig3 = async (patch) => db.kv.put({ key: K_MIG3, value: { ...(await getMig3()), ...patch } });
const cmpMonth = (a, b) => String(a.month).localeCompare(String(b.month));

async function legacyArchiveRows() { return (await getMig2()).archiveDone ? [] : db.archive.toArray(); }

export async function readArchive() {
  const rows = (await db.archives.toArray()).filter((r) => !r.deletedAt);
  const legacy = await legacyArchiveRows();
  const k = rows.some((r) => r._enc) || legacy.some((r) => r._enc) ? readKey() : null;
  const out = new Map();
  for (const r of rows) out.set(r.month, await unseal("archives", r, k));
  for (const r of legacy) {
    const o = r._enc ? await openRecord(r, k, { context: "archive" }) : r;
    const { _aid, ...rest } = o;
    if (!out.has(rest.month)) out.set(rest.month ?? `legacy-${_aid}`, rest);
  }
  return [...out.values()].sort(cmpMonth);
}

async function finalizeArchiveImpl() {
  if ((await getMig2()).archiveDone) return { status: "already" };
  const legacy = await db.archive.toArray();
  const k = legacy.some((r) => r._enc) ? readKey() : await writeKey();
  const plain = [];
  for (const r of legacy) plain.push({ ...(r._enc ? await openRecord(r, k, { context: "archive" }) : r), _aid: r._aid });
  const existing = new Map();
  for (const r of await db.archives.toArray()) existing.set(r.month, r.deletedAt ? null : r._enc ? await unseal("archives", r, k) : r);
  const plan = planArchiveRows(plain, existing);
  const dev = await getDeviceId(), now = await stampNow();
  const rows = await Promise.all(plan.map((p) => seal("archives", { ...p.row, updatedAt: now, dev }, k)));
  await db.transaction("rw", db.tables, async () => {
    if (rows.length) await db.archives.bulkPut(rows);
    for (const p of plan) if (!(await db.archives.get(p.key))) throw new Error("archive finalize verification failed: " + p.key);
    await putMig2({ archiveDone: true, archiveDoneAt: Date.now() });
    await db.kv.put({ key: K_CLOCK, value: lastStamp });
  });
  return { status: "done", converted: plan.length, legacyRows: legacy.length };
}
export const finalizeArchiveMigration = () => withWriteLock(finalizeArchiveImpl);

async function finalizeV3Impl() {
  const m = await getMig3();
  if (m.done) return { status: "already" };
  const k = await writeKey();
  const dev = await getDeviceId(), now = await stampNow();
  const accKv = await db.kv.get("fin.accounts");
  const envKv = await db.kv.get("fin.envelopes");
  const accToPut = [], envToPut = [];

  if (!m.accountsDone && accKv && accKv.value !== undefined) {
    const val = isEncrypted(accKv.value) ? unwrapKvPlain(await decryptPayload(accKv.value, readKey(), "kv:fin.accounts")) : accKv.value;
    if (Array.isArray(val)) {
      const existing = new Set((await db.accounts.toArray()).map((r) => r.id));
      for (const a of val) {
        if (!a || !a.id || existing.has(a.id)) continue;
        const row = { ...a, updatedAt: now, dev };
        accToPut.push(await seal("accounts", row, k));
      }
    }
  }
  if (!m.envelopesDone && envKv && envKv.value !== undefined) {
    const val = isEncrypted(envKv.value) ? unwrapKvPlain(await decryptPayload(envKv.value, readKey(), "kv:fin.envelopes")) : envKv.value;
    if (val && typeof val === "object") {
      const existing = new Set((await db.envelopes.toArray()).map((r) => r.id));
      for (const [month, cats] of Object.entries(val)) {
        if (!/^\d{4}-\d{2}$/.test(month) || !cats || typeof cats !== "object") continue;
        for (const [cat, assigned] of Object.entries(cats)) {
          const id = envelopeRowId(month, cat);
          if (existing.has(id)) continue;
          const row = { id, month, cat, assigned: +assigned || 0, updatedAt: now, dev };
          envToPut.push(await seal("envelopes", row, k));
        }
      }
    }
  }
  await db.transaction("rw", db.tables, async () => {
    if (accToPut.length) await db.accounts.bulkPut(accToPut);
    if (envToPut.length) await db.envelopes.bulkPut(envToPut);
    await putMig3({ accountsDone: true, envelopesDone: true, done: true, doneAt: Date.now() });
    await db.kv.put({ key: K_CLOCK, value: lastStamp });
  });
  return { status: "done", accounts: accToPut.length, envelopes: envToPut.length };
}
export const finalizeV3Migration = () => withWriteLock(finalizeV3Impl);

/** Re-seals any legacy v1 encrypted rows whose outer `updatedAt` drifted during `upgradeToV2` without a DEK. */
async function reconcileLegacyTimestampsImpl() {
  const k = getSessionKey();
  if (!k) return { fixed: 0 };
  const dev = await getDeviceId();
  let fixed = 0;
  for (const t of Object.values(COLLECTIONS)) {
    const drifted = (await db.table(t).toArray()).filter((r) => !r.deletedAt && r._enc && r._legacyTimestampDrift);
    if (!drifted.length) continue;
    const resealed = await Promise.all(drifted.map(async (r) => {
      const plain = await unseal(t, r, k);
      const next = { ...plain, updatedAt: r.updatedAt, dev: r.dev || dev };
      return seal(t, next, k);
    }));
    await db.table(t).bulkPut(resealed);
    fixed += resealed.length;
  }
  return { fixed };
}
export const reconcileLegacyTimestamps = () => withWriteLock(reconcileLegacyTimestampsImpl);

/* ------------------------- v11.1-shaped full state ------------------------- */
export async function loadState() {
  try { await withWriteLock(async () => { await finalizeArchiveImpl(); await finalizeV3Impl(); }); }
  catch (e) { console.warn("[store] finalize deferred", e && e.code ? e.code : e); }
  const S = {}, snap = { epoch, sig: {}, kv: {} };
  for (const [lk, table] of Object.entries(COLLECTIONS)) {
    S[lk] = await readTable(table);
    snap.sig[table] = new Map(S[lk].map((r) => [r.id, J(r)]));
  }
  S.archive = await readArchive();
  snap.sig.archives = new Map(S.archive.map((r) => [r.month, J(r)]));
  for (const m of META_KEYS) { S[m] = await kvGet(m); snap.kv[m] = J(S[m]); }
  snaps.set(S, snap); lastSnap = snap;
  return S;
}

const hash32 = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

export const saveState = (S) => withWriteLock(() => saveStateImpl(S));
async function saveStateImpl(S) {
  const k = await writeKey(), dev = await getDeviceId(), syncOn = await isSyncEnabled(), now = await stampNow();
  const snap = snapOf(S), plan = {};
  let maxStamp = now;
  for (const [lk, table] of Object.entries(COLLECTIONS)) {
    const items = (S[lk] || []).map((x) => (x && x.id ? x : Object.assign(x, { id: uid() })));
    const prev = snap.sig[table] || new Map();
    const ids = new Set(items.map((r) => r.id));
    const changed = items.filter((r) => prev.get(r.id) !== J(r));
    const prevRows = changed.length ? await db.table(table).bulkGet(changed.map((r) => r.id)) : [];
    const cf = COUNTER_FIELDS[table];
    for (let i = 0; i < changed.length; i++) {
      const r = changed[i], prevDisk = prevRows[i];
      if (cf && prev.has(r.id)) {
        const p = JSON.parse(prev.get(r.id));
        if (p[cf[1]] !== undefined && r[cf[0]] !== p[cf[0]] && r[cf[1]] === p[cf[1]]) r[cf[1]] = p[cf[1]] + ((+r[cf[0]] || 0) - (+p[cf[0]] || 0));
      }
      r.updatedAt = Math.max(now, ((prevDisk && prevDisk.updatedAt) || 0) + 1);
      r.dev = dev;
      if (r.updatedAt > maxStamp) maxStamp = r.updatedAt;
    }
    plan[table] = { changed: await Promise.all(changed.map((r) => seal(table, r, k))), removed: [...prev.keys()].filter((id) => !ids.has(id)), next: new Map(items.map((r) => [r.id, J(r)])) };
  }
  const aitems = new Map();
  (S.archive || []).forEach((a) => { if (!a || typeof a !== "object") return; if (!a.month) a.month = "legacy-" + hash32(J(a)); aitems.set(a.month, a); });
  const aprev = snap.sig.archives || new Map();
  const achanged = [...aitems.values()].filter((r) => aprev.get(r.month) !== J(r));
  const aprevRows = achanged.length ? await db.archives.bulkGet(achanged.map((r) => r.month)) : [];
  for (let i = 0; i < achanged.length; i++) {
    const r = achanged[i], prevDisk = aprevRows[i];
    r.updatedAt = Math.max(now, ((prevDisk && prevDisk.updatedAt) || 0) + 1);
    r.dev = dev;
    if (r.updatedAt > maxStamp) maxStamp = r.updatedAt;
  }
  plan.archives = { changed: await Promise.all(achanged.map((r) => seal("archives", r, k))), removed: [...aprev.keys()].filter((m) => !aitems.has(m)), next: new Map([...aitems].map(([m, r]) => [m, J(r)])) };

  const kvRows = [], kvNext = {};
  for (const m of META_KEYS) {
    if (S[m] === undefined) continue;
    const j = J(S[m]);
    if (m in snap.kv && snap.kv[m] === j) continue;
    const prevDisk = await db.kv.get(m);
    const up = Math.max(now, ((prevDisk && prevDisk.updatedAt) || 0) + 1);
    if (up > maxStamp) maxStamp = up;
    kvRows.push({ key: m, value: await sealKvValue(m, S[m], k, up, dev), updatedAt: up, dev });
    kvNext[m] = j;
  }
  lastStamp = Math.max(lastStamp, maxStamp);
  await db.transaction("rw", db.tables, async () => {
    for (const [t, p] of Object.entries(plan)) {
      if (p.changed.length) await db.table(t).bulkPut(p.changed);
      await removeRows(t, p.removed, { syncOn, now, dev });
    }
    if (kvRows.length) await db.kv.bulkPut(kvRows);
    await db.kv.put({ key: K_CLOCK, value: lastStamp });
  });
  const next = { epoch, sig: { ...snap.sig }, kv: { ...snap.kv, ...kvNext } };
  for (const [t, p] of Object.entries(plan)) next.sig[t] = p.next;
  snaps.set(S, next); lastSnap = next;
  notifyLocalWrite({ tables: Object.keys(plan), kv: kvRows.map((x) => x.key) });
}

/* ------------------------------ tombstones ------------------------------ */
async function ackTombstonesImpl(table, ids, ackedAt = Date.now()) {
  if (!ROW_TABLES.includes(table)) throw new Error("not a row table: " + table);
  if (!ids.length) return [];
  const key = pkOf(table);
  return db.transaction("rw", db.table(table), async () => {
    const rows = (await db.table(table).bulkGet(ids)).filter((r) => r && r.deletedAt);
    if (rows.length) await db.table(table).bulkPut(rows.map((r) => ({ ...r, ackedAt })));
    return rows.map((r) => r[key]);
  });
}
export const ackTombstones = (table, ids, ackedAt = Date.now()) => withWriteLock(() => ackTombstonesImpl(table, ids, ackedAt));

async function purgeTombstonesImpl({ now = Date.now(), retentionMs = TOMBSTONE_RETENTION_MS } = {}) {
  const syncOn = await isSyncEnabled(), out = {};
  await db.transaction("rw", db.tables, async () => {
    for (const t of ROW_TABLES) {
      const key = pkOf(t), rows = await db.table(t).toArray();
      const ids = rows.filter((r) => {
        if (!r.deletedAt || r.deletedAt > now - retentionMs) return false;
        if (!syncOn) return true;
        if (t === "receipts" && r.cloudDelPending) return false;
        return r.ackedAt >= r.deletedAt;
      }).map((r) => r[key]);
      if (ids.length) await db.table(t).bulkDelete(ids);
      out[t] = ids.length;
    }
  });
  return out;
}
export const purgeTombstones = (opts = {}) => withWriteLock(() => purgeTombstonesImpl(opts));

/* ------------------------------ encrypted receipt images ------------------------------ */
export const RECEIPT_MAX_DIM = 560;
export const RECEIPT_JPEG_QUALITY = 0.55;
const DEFAULT_OWNER = "local";
const sha256Hex = async (u8) => hex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", u8)));

export function dataUrlToBytes(dataUrl) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ""));
  if (!m) return null;
  return { mime: m[1].toLowerCase(), bytes: b64d(m[2]) };
}
export const bytesToDataUrl = (bytes, mime = "image/jpeg") => `data:${mime};base64,${b64e(bytes)}`;

export async function compressReceipt(blob) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, RECEIPT_MAX_DIM / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const cv = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); g.drawImage(bmp, 0, 0, w, h);
  const out = cv.convertToBlob ? await cv.convertToBlob({ type: "image/jpeg", quality: RECEIPT_JPEG_QUALITY })
    : await new Promise((ok) => cv.toBlob(ok, "image/jpeg", RECEIPT_JPEG_QUALITY));
  return new Uint8Array(await out.arrayBuffer());
}

async function buildReceiptRow(txId, bytes, { owner = DEFAULT_OWNER, mime = "image/jpeg", cloud } = {}) {
  const key = readKey();
  const packed = await encryptBytes(bytes, key, receiptAad(owner, txId));
  return { id: txId, owner, mime, alg: "A256GCM", size: bytes.length, blob: b64e(packed), digest: await sha256Hex(packed), cloud: cloud || { state: "none" } };
}
async function putReceiptImpl(txId, bytes, opts = {}) {
  const row = await buildReceiptRow(txId, bytes, opts);
  await writeBatchImpl({ put: { receipts: [row] } });
  return txId;
}
export const putReceipt = (txId, bytes, opts = {}) => withWriteLock(() => putReceiptImpl(txId, bytes, opts));
export const putReceiptUnlocked = putReceiptImpl;

export async function getReceipt(txId) {
  const r = await db.receipts.get(txId);
  if (!r || r.deletedAt || !r.blob) return null;
  const packed = b64d(r.blob);
  if (r.digest && (await sha256Hex(packed)) !== r.digest) throw new SecurityError("RECEIPT_TAMPERED");
  return { bytes: await decryptBytes(packed, readKey(), receiptAad(r.owner, txId)), mime: r.mime };
}
export async function getReceiptDataUrl(expense) {
  if (expense && expense.receiptRef) { const r = await getReceipt(expense.receiptRef); return r ? bytesToDataUrl(r.bytes, r.mime) : null; }
  return expense && typeof expense.img === "string" && expense.img ? expense.img : null;
}

async function setReceiptCloudStateImpl(txId, cloud) {
  const r = await db.receipts.get(txId);
  if (!r) throw new Error("receipt not found");
  const next = { ...r, cloud: { ...(r.cloud || {}), ...cloud } };
  if (cloud && cloud.cloudDelPending === false) next.cloudDelPending = false;
  await db.receipts.put(next);
}
export const setReceiptCloudState = (txId, cloud) => withWriteLock(() => setReceiptCloudStateImpl(txId, cloud));

async function purgeReceiptBlobImpl(txId) {
  const r = await db.receipts.get(txId);
  if (!r) return false;
  if (!r.cloud || r.cloud.state !== "confirmed") throw new SecurityError("RECEIPT_NOT_CONFIRMED");
  await db.receipts.put({ ...r, blob: null, localPurgedAt: Date.now() });
  return true;
}
export const purgeReceiptBlob = (txId) => withWriteLock(() => purgeReceiptBlobImpl(txId));

async function rebindReceiptOwnerImpl(txId, newOwner) {
  const cur = await getReceipt(txId);
  if (!cur) throw new Error("receipt not available locally");
  await writeBatchImpl({ put: { receipts: [await buildReceiptRow(txId, cur.bytes, { owner: newOwner, mime: cur.mime })] } });
}
export const rebindReceiptOwner = (txId, newOwner) => withWriteLock(() => rebindReceiptOwnerImpl(txId, newOwner));

async function migrateReceiptsImpl() {
  if (!(await isLockEnabled())) return { status: "skipped", reason: "no-lock", migrated: 0, failed: [] };
  readKey();
  const rows = (await readTable("expenses")).filter((r) => typeof r.img === "string" && r.img && !r.receiptRef);
  if (!rows.length) return { status: "nothing", migrated: 0, failed: [] };
  const backupId = await createBackupImpl("pre-receipt-migration", "migration");
  let migrated = 0; const failed = [];
  for (const r of rows) {
    try {
      const parsed = dataUrlToBytes(r.img);
      if (!parsed) throw new Error("not a base64 image");
      const row = await buildReceiptRow(r.id, parsed.bytes, { mime: parsed.mime });
      const back = await decryptBytes(b64d(row.blob), readKey(), receiptAad(row.owner, r.id));
      if ((await sha256Hex(back)) !== (await sha256Hex(parsed.bytes))) throw new Error("round-trip mismatch");
      const { img, ...rest } = r;
      await writeBatchImpl({ put: { receipts: [row], expenses: [{ ...rest, receiptRef: r.id }] } });
      migrated++;
    } catch (e) { failed.push({ id: r.id, error: String(e && e.message ? e.message : e) }); }
  }
  return { status: "done", migrated, failed, backupId };
}
export const migrateReceiptsToRefs = () => withWriteLock(migrateReceiptsImpl);

async function inlineReceiptsImpl() {
  const rows = (await readTable("expenses")).filter((r) => r.receiptRef);
  let n = 0;
  for (const r of rows) {
    const rc = await getReceipt(r.receiptRef);
    if (!rc) throw new SecurityError("RECEIPT_UNAVAILABLE");
    const { receiptRef, ...rest } = r;
    await writeBatchImpl({ put: { expenses: [{ ...rest, img: bytesToDataUrl(rc.bytes, rc.mime) }] }, remove: { receipts: [receiptRef] } });
    n++;
  }
  return n;
}

/* ------------------- encrypt / decrypt everything at rest ------------------- */
async function convertAllImpl(toEncrypted) {
  const k = readKey();
  const counts = {}, put = {}, kvRows = [];
  if (!toEncrypted) counts.receiptsInlined = await inlineReceiptsImpl();
  const todo = (r) => !r.deletedAt && (toEncrypted ? !r._enc : !!r._enc);
  for (const table of SYNC_TABLES) {
    const rows = (await db.table(table).toArray()).filter(todo);
    put[table] = await Promise.all(rows.map((r) => (toEncrypted ? seal(table, r, k) : unseal(table, r, k).then((o) => ({ ...o, updatedAt: r.updatedAt, dev: r.dev })))));
    counts[table] = rows.length;
  }
  const arch = (await db.archive.toArray()).filter((r) => (toEncrypted ? !r._enc : !!r._enc));
  const archNew = await Promise.all(arch.map((r) => (toEncrypted ? sealRecord(r, k, { keep: [], context: "archive" }) : openRecord(r, k, { context: "archive" }))));
  counts.archive = arch.length;
  for (const r of await db.kv.toArray()) {
    if (isClearKey(r.key)) continue;
    if (toEncrypted && !isEncrypted(r.value)) kvRows.push({ ...r, value: await sealKvValue(r.key, r.value, k, r.updatedAt, r.dev) });
    if (!toEncrypted && isEncrypted(r.value)) kvRows.push({ ...r, value: unwrapKvPlain(await decryptPayload(r.value, k, "kv:" + r.key)) });
  }
  counts.kv = kvRows.length;
  await db.transaction("rw", db.tables, async () => {
    for (const [t, rows] of Object.entries(put)) if (rows.length) await db.table(t).bulkPut(rows);
    if (arch.length) { await db.archive.bulkDelete(arch.map((r) => r._aid)); await db.archive.bulkAdd(archNew); }
    if (kvRows.length) await db.kv.bulkPut(kvRows);
  });
  return counts;
}
export const encryptAllRecords = () => withWriteLock(() => convertAllImpl(true));
export const decryptAllRecords = () => withWriteLock(() => convertAllImpl(false));

/** Atomic vault lock activation: enables lock, encrypts all existing rows, finalizes archive/v3, migrates inline receipts. */
export async function activateVaultLock(rawSecret, { iter } = {}) {
  return enableLock(rawSecret, {
    iter,
    onActivated: async () => {
      await convertAllImpl(true);
      await finalizeArchiveImpl();
      await finalizeV3Impl();
      await migrateReceiptsImpl();
    },
  });
}

/** Atomic legacy 4-digit PIN upgrade + full vault encryption. */
export async function upgradeLegacyVaultPin(legacyPin, newSecret, opts = {}) {
  return upgradeLegacyPin(legacyPin, newSecret, {
    ...opts,
    onActivated: async () => {
      await convertAllImpl(true);
      await finalizeArchiveImpl();
      await finalizeV3Impl();
      await migrateReceiptsImpl();
    },
  });
}

/** Atomic vault lock deactivation: inlines receipts, decrypts every record, verifies zero encrypted rows remain, removes keyring. */
export async function deactivateVaultLock(rawSecret) {
  return disableLock(rawSecret, {
    beforeDisable: async () => {
      await convertAllImpl(false);
    },
  });
}

/* ------------------------------ backups & restore ------------------------------ */
async function pruneAutoBackups() {
  const autos = await db.backups.where("kind").equals("auto").sortBy("createdAt");
  const extra = autos.slice(0, Math.max(0, autos.length - MAX_AUTO_BACKUPS));
  if (extra.length) await db.backups.bulkDelete(extra.map((b) => b.id));
}

async function rawSnapshot() {
  const data = {};
  for (const t of db.tables) {
    if (t.name === "backups") continue;
    const rows = await t.toArray();
    data[t.name] = t.name === "kv" ? rows.filter((r) => !isProtectedKey(r.key)) : rows;
  }
  return data;
}
async function createBackupImpl(reason = "manual", kind = "manual") {
  const id = await db.backups.add({ createdAt: Date.now(), reason, kind, data: J(await rawSnapshot()) });
  if (kind === "auto") await pruneAutoBackups();
  return id;
}
export const createBackup = (reason = "manual", kind = "manual") => withWriteLock(() => createBackupImpl(reason, kind));
export const listBackups = () =>
  db.backups.orderBy("createdAt").reverse().toArray().then((a) => a.map(({ data, ...m }) => ({ ...m, bytes: data ? data.length : 0 })));

export async function exportAll() {
  const data = {};
  for (const t of db.tables) {
    if (t.name === "backups" || t.name === "archive" || t.name === "archives" || t.name === "receipts" || t.name === "conflicts") continue;
    const rows = (await t.toArray()).filter((r) => !r.deletedAt);
    const k = rows.some((r) => r._enc || (t.name === "kv" && isEncrypted(r.value))) ? readKey() : null;
    if (t.name === "kv") {
      data.kv = [];
      for (const r of rows) if (!isProtectedKey(r.key)) data.kv.push({ key: r.key, value: isEncrypted(r.value) ? unwrapKvPlain(await decryptPayload(r.value, k, "kv:" + r.key)) : r.value });
    } else data[t.name] = await Promise.all(rows.map((r) => unseal(t.name, r, k)));
  }
  data.archive = await readArchive();
  if (Array.isArray(data.expenses)) {
    for (const e of data.expenses) if (e.receiptRef) { const img = await getReceiptDataUrl(e); delete e.receiptRef; if (img) e.img = img; }
  }
  return { app: "FlousPay", format: 1, plaintext: true, schema: db.verno, exportedAt: new Date().toISOString(), data };
}

/** Sync-safe replacement: creates tombstones for dropped rows when sync is enabled instead of blindly clearing tables. */
async function replaceAll(data) {
  const now = await stampNow();
  const syncOn = await isSyncEnabled();
  const dev = await getDeviceId();
  let maxStamp = now;

  const tombstonesByTable = {};
  if (syncOn) {
    for (const tName of ROW_TABLES) {
      const pk = pkOf(tName);
      const existing = await db.table(tName).toArray();
      const incomingIds = new Set((Array.isArray(data[tName]) ? data[tName] : []).map((r) => r && r[pk]).filter(Boolean));
      const droppedIds = existing.filter((r) => !r.deletedAt && !incomingIds.has(r[pk])).map((r) => r[pk]);
      if (droppedIds.length) tombstonesByTable[tName] = droppedIds;
    }
  }

  // Compute monotonic timestamps relative to any existing rows so restored rows are never older than synced history
  const stampedByTable = {};
  for (const t of db.tables) {
    if (t.name === "backups" || t.name === "kv" || t.name === "conflicts") continue;
    const rows = Array.isArray(data[t.name]) ? data[t.name] : [];
    if (t.name === "archive") { stampedByTable[t.name] = rows; continue; }
    const pk = pkOf(t.name);
    const prevRows = rows.length ? await t.bulkGet(rows.map((r) => r && r[pk]).filter(Boolean)) : [];
    const prevMap = new Map(prevRows.filter(Boolean).map((r) => [r[pk], r]));
    stampedByTable[t.name] = rows.map((r) => {
      if (!r || typeof r !== "object") return r;
      const p = prevMap.get(r[pk]);
      const up = Math.max(now, r.updatedAt || 0, ((p && p.updatedAt) || 0) + 1);
      if (up > maxStamp) maxStamp = up;
      return { ...r, updatedAt: up, dev: r.dev || dev };
    });
  }
  lastStamp = Math.max(lastStamp, maxStamp);

  await db.transaction("rw", db.tables, async () => {
    for (const t of db.tables) {
      if (t.name === "backups" || t.name === "conflicts") continue;
      if (t.name === "kv") {
        const old = (await t.toCollection().primaryKeys()).filter((key) => !isProtectedKey(key));
        const prevKv = old.length ? await t.bulkGet(old) : [];
        const prevMap = new Map(prevKv.filter(Boolean).map((r) => [r.key, r]));
        if (old.length) await t.bulkDelete(old);
        const rows = (Array.isArray(data.kv) ? data.kv : []).filter((r) => r && !isProtectedKey(r.key))
          .map((r) => {
            const p = prevMap.get(r.key);
            const up = SYNC_KV_KEYS.includes(r.key) ? Math.max(now, r.updatedAt || 0, ((p && p.updatedAt) || 0) + 1) : r.updatedAt;
            return SYNC_KV_KEYS.includes(r.key) ? { ...r, updatedAt: up, dev: r.dev || dev } : r;
          });
        if (rows.length) await t.bulkPut(rows);
        continue;
      }
      if (!syncOn) {
        await t.clear();
        const rows = stampedByTable[t.name] || [];
        if (rows.length) await t.bulkAdd(rows);
      } else {
        const rows = stampedByTable[t.name] || [];
        if (rows.length) await t.bulkPut(rows);
        if (tombstonesByTable[t.name] && tombstonesByTable[t.name].length) {
          await removeRows(t.name, tombstonesByTable[t.name], { syncOn: true, now, dev });
        }
      }
    }
    await putMig2({ archiveDone: Array.isArray(data.archives) && !(data.archive || []).some((r) => r && r._enc) });
    await putMig3({ done: Array.isArray(data.accounts) && data.accounts.length > 0 });
    await db.kv.put({ key: K_CLOCK, value: lastStamp });
  });
  epoch++; lastSnap = { epoch, sig: {}, kv: {} };
  notifyLocalWrite({ tables: Object.keys(stampedByTable), restore: true });
}

export const restoreBackup = (id) => withWriteLock(() => restoreBackupImpl(id));
async function restoreBackupImpl(id) {
  const b = await db.backups.get(id);
  if (!b) throw new Error("backup not found");
  if (b.kind === "legacy") throw new Error("legacy raw backups are restored through migrate.js");
  await createBackupImpl(`pre-restore-of-${id}`, "auto");
  await replaceAll(JSON.parse(b.data));
  if (getSessionKey()) await convertAllImpl(true);
  await finalizeArchiveImpl();
  await finalizeV3Impl();
  if (getSessionKey()) await migrateReceiptsImpl();
}

export const importAll = (file) => withWriteLock(() => importAllImpl(file));
async function importAllImpl(file) {
  const obj = typeof file === "string" ? JSON.parse(file) : file;
  if (!obj || obj.app !== "FlousPay" || !obj.data) throw new Error("not a FlousPay export");
  await writeKey();
  await createBackupImpl("pre-import", "auto");
  const data = { ...obj.data };
  if (Array.isArray(data.archive)) {
    data.archives = planArchiveRows(data.archive.filter((a) => a && typeof a === "object").map((a, i) => ({ ...a, _aid: i + 1 }))).map((p) => p.row);
    data.archive = [];
  }
  await replaceAll(data);
  if (getSessionKey()) {
    await convertAllImpl(true);
    await finalizeArchiveImpl();
    await finalizeV3Impl();
    await migrateReceiptsImpl();
  }
}
