// FlousPay v12.0 — sync.js
// Zero-knowledge encrypted multi-device synchronization over Firebase Auth + Cloud Firestore + Cloud Storage (SDK 10.14.1).
// Guarantees:
//  * Normalized row tables (expenses, debts, lent, fixed, goals, withdrawals, archives, accounts, envelopes) + KV (settings, custom, quick, fin.cfg).
//  * Only recovery-key-wrapped DEK blob ever leaves the device.
//  * Replay/rollback protection on BOTH row collections and KV entries (verified inside decrypted payload).
//  * Monotonic pull cursor never advances past quarantined/failed documents; batch apply executes inside a single IDB transaction.
//  * True conflict preservation: BOTH conflicting versions saved in uncapped `db.conflicts` table with explicit user `resolveConflict()`.
//  * Receipt deletion propagates to Firebase Storage and tombstones purge cleanly after cross-device acknowledgement.
import { db, SYNC_TABLES, SYNC_KV_KEYS, pkOf, okId } from "./db.js";
import {
  isLockEnabled, isRecoveryVerified, isUnlocked, getSessionKey, exportRecoveryBlob, importRecoveryBlob, joinWithRecoveryKey,
  openRecord, encryptPayload, decryptPayload, isEncrypted, decryptBytes, receiptAad, b64e, b64d,
} from "./crypto.js";
import { normalizeLegacy } from "./migrate.js";
import * as S from "./store.js";
import * as F from "./finance.js";

/* ============================== configuration ============================== */
export const FIREBASE_VERSION = "10.14.1";
const FB_BASE = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/`;
export const FIREBASE_CONFIG = Object.freeze({
  apiKey: "AIzaSyDwHyesJLUy1_wj-zOsM4ByeSAM7BqNfKM",
  authDomain: "flouspay-ffe15.firebaseapp.com",
  projectId: "flouspay-ffe15",
  storageBucket: "flouspay-ffe15.firebasestorage.app",
  messagingSenderId: "992883145139",
  appId: "1:992883145139:web:e3cbb19d9ef9d73e6df3c6",
  measurementId: "G-4DXB0FGVY6",
});

export const TABLES = Object.freeze(["expenses", "debts", "lent", "fixed", "goals", "withdrawals", "archives", "accounts", "envelopes"]);
export const KV_KEYS = Object.freeze(["settings", "custom", "quick", "fin.cfg"]);
const COLLS = Object.freeze([...TABLES, "kv"]);
const FORBIDDEN_KV = /^(sec|migration|legacy|sync)\.|^ui$/;
const OVERLAP_MS = 120000;
const MAX_DOC_BYTES = 900000;
const MAX_RECEIPT_BYTES = 2000000;
const MAX_FUTURE_MS = 7 * 864e5;
const PAYMENT_KINDS = new Set(["debt_payment", "lent_repayment", "goal_contribution"]);
export const SWITCH_ACCOUNT_CONFIRMATION = "SWITCH ACCOUNT";
export const WIPE_CLOUD_CONFIRMATION = "DELETE CLOUD VAULT";
export const REAUTH_NOTICE =
  "Signing in again with Google only proves your identity to Google. It cannot recover a forgotten PIN and it cannot decrypt your data: " +
  "only your Recovery Key can unlock your encrypted vault on a new or reset device. Keep the Recovery Key safe — nobody (including us) can restore it.";

for (const t of TABLES) if (!SYNC_TABLES.includes(t)) throw new Error("sync.js: table not sync-eligible in db.js: " + t);
for (const k of KV_KEYS) if (!SYNC_KV_KEYS.includes(k) || FORBIDDEN_KV.test(k)) throw new Error("sync.js: forbidden kv key: " + k);

export class SyncError extends Error {
  constructor(code, detail) { super(code); this.name = "SyncError"; this.code = code; if (detail) Object.assign(this, detail); }
}

/* ============================== paths & field allow-lists ============================== */
const UID_RE = /^[A-Za-z0-9]{6,128}$/;
const OPID_RE = /^[A-Za-z0-9_-]{16,120}$/;
const base = (uid) => `users/${uid}/v12/meta`;
export const paths = {
  keyring: (uid) => `${base(uid)}/keyring/current`,
  coll: (uid, c) => `${base(uid)}/${c}`,
  doc: (uid, c, id) => `${base(uid)}/${c}/${id}`,
  device: (uid, d) => `${base(uid)}/devices/${d}`,
  devices: (uid) => `${base(uid)}/devices`,
  receipt: (uid, txId) => `users/${uid}/v12/receipts/${txId}.enc`,
};
const ALLOWED = {
  live: ["k", "updatedAt", "dev", "_enc", "ver", "st", "sv", "by"],
  tomb: ["k", "updatedAt", "dev", "deletedAt", "ver", "st", "sv", "by"],
  kv: ["k", "value", "updatedAt", "dev", "ver", "st", "sv", "by"],
  keyring: ["blob", "createdAt", "ver", "st", "sv", "by"],
  device: ["dev", "lastSeen", "through", "sv"],
};
const checkKeys = (obj, kind) => {
  const bad = Object.keys(obj).filter((k) => !ALLOWED[kind].includes(k));
  if (bad.length) throw new SyncError("FORBIDDEN_FIELD", { fields: bad, kind });
};
const SERVER_TIME = Symbol.for("flouspay.serverTime");

/* ============================== helpers ============================== */
const stable = (s) => {
  if (Array.isArray(s)) return "[" + s.map(stable).join(",") + "]";
  if (s && typeof s === "object") return "{" + Object.keys(s).sort().filter((k) => s[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stable(s[k])).join(",") + "}";
  const j = JSON.stringify(s); return j === undefined ? "null" : j;
};
const sameContent = (a, b) => {
  const strip = ({ updatedAt, dev, deletedAt, ackedAt, ...r }) => stable(r);
  return strip(a) === strip(b);
};
const sha256Hex = async (u8) => Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", u8))).map((x) => x.toString(16).padStart(2, "0")).join("");
const b64url = (u8) => b64e(u8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rid = (n = 16) => b64url(globalThis.crypto.getRandomValues(new Uint8Array(n)));
export const newOpId = () => "op" + rid(16);

export function cmpStamp(a, b) {
  const x = a.updatedAt || 0, y = b.updatedAt || 0;
  if (x !== y) return x < y ? -1 : 1;
  const d1 = String(a.dev ?? ""), d2 = String(b.dev ?? "");
  return d1 === d2 ? 0 : d1 < d2 ? -1 : 1;
}

export function decideConflict(local, remote, { equal = false } = {}) {
  const lt = !!local.deletedAt, rt = !!remote.deletedAt;
  if (lt && rt) return { winner: "remote", conflict: false, reason: "both-deleted" };
  if (!lt && !rt && equal) return { winner: "remote", conflict: false, reason: "identical-content" };
  if (rt && !lt) return { winner: "remote", conflict: true, reason: "remote-deleted-vs-local-edit" };
  if (lt && !rt) return { winner: "local", conflict: true, reason: "local-deleted-vs-remote-edit" };
  const c = cmpStamp(local, remote);
  return { winner: c > 0 ? "local" : "remote", conflict: true, reason: c === 0 ? "same-stamp" : "concurrent-edit" };
}

/* ============================== outbound / inbound validation ============================== */
export function buildOutbound(coll, row, { by } = {}) {
  if (!COLLS.includes(coll)) throw new SyncError("COLLECTION_NOT_ALLOWED", { coll });
  if (coll === "kv") {
    if (!KV_KEYS.includes(row.key) || FORBIDDEN_KV.test(row.key)) throw new SyncError("KV_KEY_NOT_ALLOWED", { key: row.key });
    if (!isEncrypted(row.value)) throw new SyncError("PLAINTEXT_BLOCKED", { coll, id: row.key });
    if (!(row.updatedAt > 0)) throw new SyncError("MISSING_UPDATEDAT", { coll, id: row.key });
    const d = { k: row.key, value: row.value, updatedAt: row.updatedAt, dev: row.dev ?? null, sv: 1, by: by ?? null };
    checkKeys({ ...d, ver: 0, st: 0 }, "kv"); capSize(d, coll, row.key); return d;
  }
  const id = row[pkOf(coll)];
  if (!okId(id)) throw new SyncError("BAD_ID", { coll });
  if (!(row.updatedAt > 0)) throw new SyncError("MISSING_UPDATEDAT", { coll, id });
  let d;
  if (row.deletedAt) d = { k: id, updatedAt: row.updatedAt, dev: row.dev ?? null, deletedAt: row.deletedAt, sv: 1, by: by ?? null };
  else {
    if (!row._enc || !isEncrypted(row._enc)) throw new SyncError("PLAINTEXT_BLOCKED", { coll, id });
    d = { k: id, updatedAt: row.updatedAt, dev: row.dev ?? null, _enc: row._enc, sv: 1, by: by ?? null };
  }
  checkKeys({ ...d, ver: 0, st: 0 }, row.deletedAt ? "tomb" : "live"); capSize(d, coll, id); return d;
}
function capSize(d, coll, id) { if (JSON.stringify(d).length > MAX_DOC_BYTES) throw new SyncError("DOC_TOO_LARGE", { coll, id }); }

export async function verifyInbound(coll, id, d, key, now = Date.now()) {
  const bad = (code) => new SyncError(code, { coll, id });
  if (!d || typeof d !== "object" || d.k !== id) throw bad("BAD_DOC");
  if (!Number.isSafeInteger(d.ver) || d.ver < 1) throw bad("BAD_VERSION");
  if (!(d.updatedAt > 0) || d.updatedAt > now + MAX_FUTURE_MS) throw bad("BAD_TIMESTAMP");
  if (JSON.stringify(d).length > MAX_DOC_BYTES * 1.2) throw bad("DOC_TOO_LARGE");
  if (coll === "kv") {
    if (!KV_KEYS.includes(id)) throw bad("KV_KEY_NOT_ALLOWED");
    checkKeys(d, "kv"); if (!isEncrypted(d.value)) throw bad("PLAINTEXT_BLOCKED");
    let dec;
    try { dec = await decryptPayload(d.value, key, "kv:" + id); } catch { throw bad("DECRYPT_FAILED"); }
    // Verify inner integrity metadata when wrapped with _fpKv envelope
    if (dec && typeof dec === "object" && dec._fpKv === 1) {
      if (dec.updatedAt !== d.updatedAt) throw bad("METADATA_MISMATCH");
      if ((dec.dev ?? null) !== (d.dev ?? null)) throw bad("METADATA_MISMATCH");
      dec = dec.v;
    }
    return { row: { key: id, value: d.value, updatedAt: d.updatedAt, dev: d.dev ?? undefined }, plain: dec };
  }
  if (!TABLES.includes(coll) || !okId(id)) throw bad("BAD_DOC");
  const pk = pkOf(coll);
  if (d.deletedAt) {
    checkKeys(d, "tomb"); if (!(d.deletedAt > 0) || d._enc) throw bad("BAD_TOMBSTONE");
    return { row: { [pk]: id, updatedAt: d.updatedAt, dev: d.dev ?? undefined, deletedAt: d.deletedAt } };
  }
  checkKeys(d, "live"); if (!isEncrypted(d._enc)) throw bad("PLAINTEXT_BLOCKED");
  const row = { [pk]: id, updatedAt: d.updatedAt, dev: d.dev ?? undefined, _enc: d._enc };
  let plain;
  try { plain = await openRecord(row, key, { context: `${coll}:${id}` }); } catch { throw bad("DECRYPT_FAILED"); }
  if (plain[pk] !== undefined && plain[pk] !== id) throw bad("ID_MISMATCH");
  if (plain.updatedAt !== undefined && plain.updatedAt !== d.updatedAt) throw bad("METADATA_MISMATCH");
  if (plain.dev !== undefined && (plain.dev ?? null) !== (d.dev ?? null)) throw bad("METADATA_MISMATCH");
  return { row, plain };
}

/* ============================== engine state ============================== */
const E = {
  cloud: null, user: null, unsubAuth: null, listeners: [], timer: null, localWriteUnsub: null,
  pushTimer: null, chain: Promise.resolve(), onEvent: null, onStatus: null, status: "idle",
  events: [], inbox: [], draining: null, warned: new Set(),
};
function emit(type, data = {}) { const ev = { type, at: Date.now(), ...data }; E.events.push(ev); if (E.events.length > 500) E.events.shift(); try { E.onEvent && E.onEvent(ev); } catch { /* ignore */ } return ev; }
function setStatus(s, detail) { E.status = s; try { E.onStatus && E.onStatus(s, detail); } catch { /* ignore */ } }
export const getEvents = () => [...E.events];
const serial = (fn) => { const run = () => fn(); const p = E.chain.then(run, run); E.chain = p.catch(() => {}); return p; };

const KEYS = {
  account: "sync.account",
  st: (uid, c) => `sync.st.${uid}.${c}`,
  meta: (uid) => `sync.meta.${uid}`,
};
const kvRead = async (k, fb) => { const r = await db.kv.get(k); return r ? r.value : fb; };
const kvWrite = (k, value) => db.kv.put({ key: k, value });
const loadSt = async (uid, c) => (await kvRead(KEYS.st(uid, c), null)) || { cur: 0, rec: {} };
const loadMeta = async (uid) => ({ init: null, quarantine: [], receiptDl: {}, legacyImport: null, vaultChecked: false, ...(await kvRead(KEYS.meta(uid), {})) });
const saveMeta = (uid, m) => kvWrite(KEYS.meta(uid), m);
const getAccount = () => kvRead(KEYS.account, null);

async function quarantine(uid, coll, id, code) {
  const m = await loadMeta(uid);
  if (!m.quarantine.some((q) => q.coll === coll && q.id === id && q.code === code)) m.quarantine.push({ coll, id, code, at: Date.now() });
  m.quarantine = m.quarantine.slice(-200); await saveMeta(uid, m);
  emit("quarantine", { coll, id, code });
}

/* ============================== conflict preservation & user resolution ============================== */
/** Lists durable conflicts (uncapped, persisted in db.conflicts). Decrypts previews when unlocked. */
export async function getConflicts({ status } = {}) {
  const u = E.user && E.user.uid;
  let rows = await db.conflicts.orderBy("at").reverse().toArray();
  if (u) rows = rows.filter((r) => !r.uid || r.uid === u);
  if (status) rows = rows.filter((r) => r.status === status);
  const key = getSessionKey();
  if (!key) return rows;
  return Promise.all(rows.map(async (r) => {
    let localPlain = null, remotePlain = null;
    try { localPlain = r.local ? await openLocal(r.coll, r.local, key) : null; } catch { /* keep sealed */ }
    try { remotePlain = r.remote ? await openLocal(r.coll, r.remote, key) : null; } catch { /* keep sealed */ }
    return { ...r, localPlain, remotePlain };
  }));
}

/**
 * Explicit user decision for a preserved conflict:
 *  - "keep-local" : writes local version with strictly newer timestamp so it overwrites cloud on next push
 *  - "keep-remote": writes remote version with strictly newer timestamp (or adopts remote if synced cleanly)
 *  - "keep-both"  : keeps current record AND inserts the losing live version as a new distinct id (only for live vs live!)
 */
export const resolveConflict = (cid, choice) => serial(async () => {
  const key = getSessionKey();
  if (!key) throw new SyncError("LOCKED");
  const c = await db.conflicts.get(cid);
  if (!c) throw new SyncError("CONFLICT_NOT_FOUND");
  if (!["keep-local", "keep-remote", "keep-both"].includes(choice)) throw new SyncError("BAD_CHOICE");
  const coll = c.coll;
  if (choice === "keep-both") {
    if (!c.local || !c.remote || c.local.deletedAt || c.remote.deletedAt || coll === "kv" || coll === "archives") {
      throw new SyncError("CANNOT_KEEP_BOTH");
    }
    const localP = await openLocal(coll, c.local, key);
    const remoteP = await openLocal(coll, c.remote, key);
    const active = c.kept === "local" ? localP : remoteP;
    const extra = c.kept === "local" ? remoteP : localP;
    const copy = { ...extra, id: F.newOpId ? "dup-" + F.newOpId() : S.uid() };
    delete copy.updatedAt; delete copy.dev;
    await S.writeBatch({ put: { [coll]: [active, copy] } });
  } else {
    const chosenRow = choice === "keep-local" ? c.local : c.remote;
    if (!chosenRow) throw new SyncError("MISSING_VERSION");
    if (chosenRow.deletedAt) {
      await S.writeBatch({ remove: { [coll]: [c.id] } });
    } else if (coll === "kv") {
      const plain = await openLocal("kv", chosenRow, key);
      await S.writeBatch({ kv: { [c.id]: plain } });
    } else {
      const plain = await openLocal(coll, chosenRow, key);
      await S.writeBatch({ put: { [coll]: [plain] } });
    }
  }
  await db.conflicts.update(cid, { status: "resolved", resolvedChoice: choice, resolvedAt: Date.now() });
  emit("conflict-resolved", { cid, coll, id: c.id, choice });
  return true;
});

export async function dismissConflict(cidOrIndex) {
  let cid = cidOrIndex;
  const byId = await db.conflicts.get(cid);
  if (byId) {
    await db.conflicts.update(cid, { status: "dismissed", dismissedAt: Date.now() });
    return true;
  }
  const all = await getConflicts();
  const row = all[cidOrIndex];
  if (row && row.cid != null) {
    await db.conflicts.update(row.cid, { status: "dismissed", dismissedAt: Date.now() });
    return true;
  }
  return false;
}

/* ============================== UID isolation ============================== */
function requireUid() {
  const u = E.user && E.user.uid;
  if (!u || !UID_RE.test(u)) throw new SyncError("NOT_SIGNED_IN");
  return u;
}
function scoped(cloud, uid) {
  const chk = (p) => { if (typeof p !== "string" || !p.startsWith(`users/${uid}/`) || p.includes("..")) throw new SyncError("UID_ISOLATION_VIOLATION", { path: p }); return p; };
  return {
    auth: cloud.auth,
    fs: {
      SERVER_TIME,
      get: async (p) => cloud.fs.get(chk(p)),
      set: async (p, d, o) => cloud.fs.set(chk(p), d, o),
      del: cloud.fs.del ? async (p) => cloud.fs.del(chk(p)) : undefined,
      query: async (p, s) => cloud.fs.query(chk(p), s),
      list: async (p) => cloud.fs.list(chk(p)),
      listen: (p, s, a, b) => cloud.fs.listen(chk(p), s, a, b),
      transact: async (fn) => cloud.fs.transact((tx) => fn({ get: async (p) => tx.get(chk(p)), set: (p, d) => tx.set(chk(p), d) })),
    },
    storage: {
      put: async (p, ...a) => cloud.storage.put(chk(p), ...a),
      get: async (p, ...a) => cloud.storage.get(chk(p), ...a),
      meta: async (p) => cloud.storage.meta(chk(p)),
      del: cloud.storage.del ? async (p) => cloud.storage.del(chk(p)) : async () => false,
    },
    legacy: {
      list: async (p) => cloud.fs.list(chk(p)),
      get: async (p) => cloud.fs.get(chk(p)),
    },
  };
}
const C = () => scoped(E.cloud, requireUid());

async function assertBound(uid) {
  const acc = await getAccount();
  if (!acc) throw new SyncError("NOT_BOUND");
  if (acc.uid !== uid) throw new SyncError("ACCOUNT_MISMATCH", { boundUid: acc.uid, currentUid: uid });
  return acc;
}
async function guard({ needEnabled = true } = {}) {
  if (!E.cloud) throw new SyncError("NOT_INITIALISED");
  const uid = requireUid();
  if (!(await isLockEnabled())) throw new SyncError("LOCK_DISABLED");
  if (!isUnlocked()) throw new SyncError("LOCKED");
  if (needEnabled && !(await S.isSyncEnabled())) throw new SyncError("SYNC_DISABLED");
  await assertBound(uid);
  return uid;
}

/* ============================== local access ============================== */
const getLocal = (coll, id) => (coll === "kv" ? db.kv.get(id) : db.table(coll).get(id));
const idOf = (coll, row) => (coll === "kv" ? row.key : row[pkOf(coll)]);
const isDirty = (row, rec) => !rec || row.updatedAt !== rec.u || (row.dev ?? null) !== (rec.d ?? null);
async function openLocal(coll, row, key) {
  if (!row || row.deletedAt) return null;
  if (coll === "kv") {
    const dec = await decryptPayload(row.value, key, "kv:" + row.key);
    return dec && typeof dec === "object" && dec._fpKv === 1 ? dec.v : dec;
  }
  if (!row._enc) return row;
  return openRecord(row, key, { context: `${coll}:${row[pkOf(coll)]}` });
}

/* ============================== pull (atomic & cursor-safe) ============================== */
async function applyDocs(uid, coll, docs, { full = false } = {}) {
  const key = getSessionKey();
  if (!key) throw new SyncError("LOCKED");
  const out = { applied: 0, conflicts: 0, quarantined: 0 };

  await S.withWriteLock(async () => {
    const st = await loadSt(uid, coll);
    const sorted = [...docs].sort((a, b) => (a.data.st || 0) - (b.data.st || 0) || (a.id < b.id ? -1 : 1));
    const prepared = [];
    const quarantines = [];
    let cursorBlocked = false;

    // Step 1: Verify, decrypt, and pre-open local candidates OUTSIDE any IndexedDB transaction (WebCrypto cannot run inside IDB tx).
    for (const doc of sorted) {
      const id = doc.id, d = doc.data;
      let v;
      try {
        v = await verifyInbound(coll, id, d, key);
      } catch (e) {
        cursorBlocked = true; // NEVER advance cursor past a failed/quarantined document
        out.quarantined++;
        quarantines.push({ id, code: e.code || "INVALID" });
        continue;
      }
      const local = await getLocal(coll, id);
      let equal = false;
      if (local && !local.deletedAt && !v.row.deletedAt) {
        try {
          const localPlain = await openLocal(coll, local, key);
          equal = sameContent(localPlain, v.plain);
        } catch { equal = false; }
      }
      prepared.push({ doc, id, d, v, local, equal, advanceCur: !cursorBlocked });
    }

    // Step 2: Apply ALL verified updates, conflict logs, and cursor `st` inside ONE atomic IndexedDB transaction.
    const txTables = coll === "kv" ? [db.kv, db.conflicts] : [db.table(coll), db.kv, db.conflicts];
    const eventsToEmit = [];
    await db.transaction("rw", txTables, async () => {
      const putRows = [];
      const addConflicts = [];
      const putRow = (r) => putRows.push(r);

      for (const item of prepared) {
        const { id, d, v, local, equal, advanceCur } = item;
        if (advanceCur && d && typeof d.st === "number") st.cur = Math.max(st.cur, d.st);
        const rec = st.rec[id];

        if (rec && rec.ver >= d.ver) {
          if (rec.ver === d.ver && rec.st == null && typeof d.st === "number") rec.st = d.st;
          if (!(full && !local && !rec.purged && !rec.tomb)) continue;
          putRow(v.row);
          st.rec[id] = { ver: d.ver, u: v.row.updatedAt, d: v.row.dev ?? null, st: d.st ?? null, tomb: !!v.row.deletedAt };
          eventsToEmit.push(["restored-missing-local", { coll, id }]);
          out.applied++;
          continue;
        }

        const adopt = () => { st.rec[id] = { ver: d.ver, u: v.row.updatedAt, d: v.row.dev ?? null, st: d.st ?? null, tomb: !!v.row.deletedAt }; };
        const rollback = !!local && cmpStamp(v.row, local) < 0;

        if (!local || (!isDirty(local, rec) && !rollback)) {
          putRow(v.row); adopt(); out.applied++; continue;
        }
        if (rollback && !isDirty(local, rec)) {
          out.conflicts++;
          addConflicts.push({ uid, coll, id, reason: "rollback-rejected", kept: "local", local, remote: v.row, at: Date.now(), status: "open" });
          eventsToEmit.push(["conflict", { coll, id, reason: "rollback-rejected", kept: "local" }]);
          st.rec[id] = { ver: d.ver, u: -1, d: null };
          continue;
        }

        const dec = decideConflict(local, v.row, { equal });
        if (dec.conflict) {
          out.conflicts++;
          addConflicts.push({ uid, coll, id, reason: dec.reason, kept: dec.winner, local, remote: v.row, at: Date.now(), status: "open" });
          eventsToEmit.push(["conflict", { coll, id, reason: dec.reason, kept: dec.winner }]);
        }
        if (dec.winner === "remote") {
          putRow(v.row); adopt(); out.applied++;
        } else {
          st.rec[id] = { ...(rec || { u: -1, d: null }), ver: d.ver };
        }
      }

      if (putRows.length) await (coll === "kv" ? db.kv.bulkPut(putRows) : db.table(coll).bulkPut(putRows));
      if (addConflicts.length) await db.conflicts.bulkAdd(addConflicts);
      await db.kv.put({ key: KEYS.st(uid, coll), value: st });
    });

    for (const q of quarantines) await quarantine(uid, coll, q.id, q.code);
    for (const [ev, data] of eventsToEmit) emit(ev, data);
  });
  return out;
}

/* ============================== push (version-checked) ============================== */
async function pushOne(uid, coll, row, by, key, depth = 0) {
  const id = idOf(coll, row), path = paths.doc(uid, coll, id), cloud = C();
  const payload = buildOutbound(coll, row, { by });
  if (coll === "expenses" && !row.deletedAt && !E.warned.has(id)) {
    try { const p = await openLocal(coll, row, key); if (p && PAYMENT_KINDS.has(p.kind) && !String(p.id).startsWith("op-")) { E.warned.add(id); emit("payment-without-opid", { id }); } } catch { /* ignore */ }
  }
  const st = await loadSt(uid, coll), rec = st.rec[id], bv = rec ? rec.ver : 0;
  const res = await cloud.fs.transact(async (tx) => {
    const cur = await tx.get(path), cv = cur ? cur.ver : 0;
    if (cv === bv || !cur) { tx.set(path, { ...payload, ver: cv + 1, st: SERVER_TIME }); return { ok: true, ver: cv + 1 }; }
    return { conflict: cur };
  });
  if (res.ok) {
    await S.withWriteLock(async () => { const s2 = await loadSt(uid, coll); s2.rec[id] = { ver: res.ver, u: row.updatedAt, d: row.dev ?? null, st: null, tomb: !!row.deletedAt }; await kvWrite(KEYS.st(uid, coll), s2); });
    return "pushed";
  }
  if (depth >= 4) throw new SyncError("PUSH_CONFLICT_LOOP", { coll, id });
  const r = await applyDocs(uid, coll, [{ id, data: res.conflict }]);
  if (r.quarantined) return "quarantined";
  const now = await getLocal(coll, id);
  if (!now || !isDirty(now, (await loadSt(uid, coll)).rec[id])) return "merged-remote";
  return pushOne(uid, coll, now, by, key, depth + 1);
}

async function pushAll(uid) {
  const key = getSessionKey(), by = await S.getDeviceId(), out = { pushed: 0, skipped: 0, errors: [] };
  for (const coll of COLLS) {
    const st = await loadSt(uid, coll);
    const rows = coll === "kv" ? (await Promise.all(KV_KEYS.map((k) => db.kv.get(k)))).filter(Boolean) : await db.table(coll).toArray();
    for (const row of rows) {
      if (!isDirty(row, st.rec[idOf(coll, row)])) continue;
      try { const r = await pushOne(uid, coll, row, by, key); if (r === "pushed") out.pushed++; else out.skipped++; }
      catch (e) {
        if (e instanceof SyncError && ["PLAINTEXT_BLOCKED", "BAD_ID", "MISSING_UPDATEDAT", "DOC_TOO_LARGE", "FORBIDDEN_FIELD", "KV_KEY_NOT_ALLOWED"].includes(e.code)) { await quarantine(uid, coll, idOf(coll, row), e.code); out.skipped++; }
        else { out.errors.push({ coll, id: idOf(coll, row), code: e.code || String(e.message || e) }); if (isNetworkError(e)) break; }
      }
    }
  }
  return out;
}
const isNetworkError = (e) => !!e && (e.code === "unavailable" || e.code === "OFFLINE" || e.code === "deadline-exceeded" || e.code === "network-request-failed" || /offline|network/i.test(String(e.message)));

/* ============================== tombstone acknowledgement ============================== */
const ACK_MARGIN_MS = 1000;
async function probeServerTime(uid) {
  const dev = await S.getDeviceId(), cloud = C(), prev = (await cloud.fs.get(paths.device(uid, dev))) || {};
  const d = { dev, lastSeen: SERVER_TIME, through: prev.through || {}, sv: 1 }; checkKeys(d, "device");
  await cloud.fs.set(paths.device(uid, dev), d);
  const back = await cloud.fs.get(paths.device(uid, dev));
  if (!back || typeof back.lastSeen !== "number") throw new SyncError("NO_SERVER_TIME");
  return back.lastSeen;
}
async function publishDeviceProgress(uid, t0) {
  const dev = await S.getDeviceId(), d = { dev, lastSeen: SERVER_TIME, through: { "*": t0 }, sv: 1 }; checkKeys(d, "device");
  await C().fs.set(paths.device(uid, dev), d);
  return dev;
}
async function ackSafeTombstones(uid) {
  const cloud = C(), devs = await cloud.fs.list(paths.devices(uid)), acked = {};
  if (!devs.length) return acked;
  const minThrough = Math.min(...devs.map((x) => (x.data && x.data.through && x.data.through["*"]) ?? -1));
  for (const table of TABLES) {
    const st = await loadSt(uid, table), ids = [];
    for (const row of await db.table(table).toArray()) {
      const id = row[pkOf(table)], rec = st.rec[id];
      if (!row.deletedAt || !rec || rec.u !== row.updatedAt || rec.st == null) continue;
      if (minThrough >= rec.st + ACK_MARGIN_MS) ids.push(id);
    }
    if (ids.length) { await S.ackTombstones(table, ids); acked[table] = ids.length; }
  }
  // Ack receipts tombstones once their cloud Storage blob has been deleted AND all devices pulled past expense deletion time
  const expSt = await loadSt(uid, "expenses"), recIds = [];
  for (const r of await db.receipts.toArray()) {
    if (!r.deletedAt || r.cloudDelPending) continue;
    const rec = expSt.rec[r.id];
    const ready = !rec || (rec.st != null && minThrough >= rec.st + ACK_MARGIN_MS);
    if (ready) recIds.push(r.id);
  }
  if (recIds.length) { await S.ackTombstones("receipts", recIds); acked.receipts = recIds.length; }

  const purged = await S.purgeTombstones();
  for (const table of TABLES) {
    const st = await loadSt(uid, table); let ch = false;
    for (const [id, rec] of Object.entries(st.rec)) if (rec.tomb && !rec.purged && !(await db.table(table).get(id))) { rec.purged = true; ch = true; }
    if (ch) await kvWrite(KEYS.st(uid, table), st);
  }
  return { acked, purged };
}
export async function forgetDevice(deviceId) {
  const uid = await guard(); if (!okId(deviceId)) throw new SyncError("BAD_ID");
  await C().fs.set(paths.device(uid, deviceId), { dev: deviceId, lastSeen: SERVER_TIME, through: { "*": 9e15 }, sv: 1 });
  return true;
}

/* ============================== receipts (encrypted, persistent retry & cloud delete) ============================== */
const backoff = (n) => Math.min(3600e3, 5000 * 2 ** Math.min(n, 10));
async function uploadReceipt(uid, row) {
  const cloud = C(), txId = row.id, path = paths.receipt(uid, txId);
  if (row.owner !== uid) { await S.rebindReceiptOwner(txId, uid); row = await db.receipts.get(txId); }
  const packed = b64d(row.blob), digest = await sha256Hex(packed);
  if (row.digest && row.digest !== digest) throw new SyncError("RECEIPT_TAMPERED", { txId });
  if (packed.length > MAX_RECEIPT_BYTES) throw new SyncError("RECEIPT_TOO_LARGE", { txId });
  await decryptBytes(packed, getSessionKey(), receiptAad(uid, txId));
  const attempts = ((row.cloud && row.cloud.attempts) || 0) + 1;
  await S.setReceiptCloudState(txId, { state: "pending", attempts, lastTry: Date.now() });
  const m = await cloud.storage.meta(path);
  if (!m || m.size !== packed.length || (m.customMetadata || {}).digest !== digest) await cloud.storage.put(path, packed, { digest, sv: "1" });
  const back = await cloud.storage.get(path, MAX_RECEIPT_BYTES + 64);
  if ((await sha256Hex(back)) !== digest) throw new SyncError("RECEIPT_VERIFY_FAILED", { txId });
  await S.setReceiptCloudState(txId, { state: "confirmed", confirmedAt: Date.now(), attempts: 0, lastError: null, nextAt: 0 });
}
async function downloadReceipt(uid, txId) {
  const cloud = C(), path = paths.receipt(uid, txId), key = getSessionKey();
  const packed = await cloud.storage.get(path, MAX_RECEIPT_BYTES + 64);
  if (!packed || packed.length < 29 || packed.length > MAX_RECEIPT_BYTES) throw new SyncError("RECEIPT_BAD_SIZE", { txId });
  const digest = await sha256Hex(packed), m = await cloud.storage.meta(path);
  if (m && m.customMetadata && m.customMetadata.digest && m.customMetadata.digest !== digest) throw new SyncError("RECEIPT_TAMPERED", { txId });
  const plain = await decryptBytes(packed, key, receiptAad(uid, txId));
  const mime = plain[0] === 0xff && plain[1] === 0xd8 ? "image/jpeg" : plain[0] === 0x89 && plain[1] === 0x50 ? "image/png" : plain[0] === 0x52 && plain[1] === 0x49 ? "image/webp" : null;
  if (!mime) throw new SyncError("RECEIPT_NOT_AN_IMAGE", { txId });
  const dev = await S.getDeviceId();
  await S.withWriteLock(async () => {
    await db.receipts.put({ id: txId, owner: uid, mime, alg: "A256GCM", size: plain.length, blob: b64e(packed), digest, cloud: { state: "confirmed", confirmedAt: Date.now() }, updatedAt: Date.now(), dev });
  });
}

export async function processReceipts({ scanDownloads = true } = {}) {
  const uid = await guard(), out = { uploaded: 0, downloaded: 0, deleted: 0, failed: 0 }, now = Date.now();
  const cloud = C();

  // 1. Upload pending receipts AND delete tombstoned receipts from Storage
  for (const row of await db.receipts.toArray()) {
    if (row.deletedAt) {
      if (row.cloudDelPending !== false) {
        try {
          await cloud.storage.del(paths.receipt(uid, row.id));
          await S.withWriteLock(() => db.receipts.update(row.id, { cloudDelPending: false, cloudDeletedAt: Date.now() }));
          out.deleted++;
        } catch (e) {
          out.failed++;
        }
      }
      continue;
    }
    if (!row.blob || (row.cloud && row.cloud.state === "confirmed") || ((row.cloud && row.cloud.nextAt) || 0) > now) continue;
    const ex = await db.expenses.get(row.id);
    if (!ex || ex.deletedAt) continue;
    try { await uploadReceipt(uid, row); out.uploaded++; }
    catch (e) { out.failed++; const a = ((row.cloud && row.cloud.attempts) || 0) + 1; await S.setReceiptCloudState(row.id, { state: "pending", attempts: a, lastError: String(e.code || e.message || e).slice(0, 120), nextAt: Date.now() + backoff(a) }); }
  }

  // 2. Retry queued downloads independently of scanDownloads, plus scan expenses when scanDownloads is true
  const meta = await loadMeta(uid); let metaCh = false;
  const key = getSessionKey();
  const wantDownloadIds = new Set(Object.keys(meta.receiptDl || {}));

  if (scanDownloads) {
    for (const row of await db.expenses.toArray()) {
      if (row.deletedAt || !row._enc) continue;
      let p; try { p = await openRecord(row, key, { context: `expenses:${row.id}` }); } catch { continue; }
      if (p.receiptRef) wantDownloadIds.add(p.receiptRef);
    }
  }

  for (const receiptId of wantDownloadIds) {
    const have = await db.receipts.get(receiptId);
    if (have && (have.blob || have.deletedAt)) {
      if (meta.receiptDl[receiptId]) { delete meta.receiptDl[receiptId]; metaCh = true; }
      continue;
    }
    const q = meta.receiptDl[receiptId];
    if (q && q.nextAt > now) continue;
    try {
      await downloadReceipt(uid, receiptId);
      out.downloaded++;
      if (meta.receiptDl[receiptId]) { delete meta.receiptDl[receiptId]; metaCh = true; }
    } catch (e) {
      out.failed++;
      const a = ((q && q.attempts) || 0) + 1;
      meta.receiptDl[receiptId] = { attempts: a, nextAt: Date.now() + backoff(a), lastError: String(e.code || e.message || e).slice(0, 120) };
      metaCh = true;
    }
  }
  if (metaCh) await saveMeta(uid, meta);
  return out;
}
export async function retryReceiptsNow() {
  const uid = await guard();
  for (const r of await db.receipts.toArray()) if (r.cloud && r.cloud.state === "pending") await S.setReceiptCloudState(r.id, { nextAt: 0 });
  const m = await loadMeta(uid); m.receiptDl = {}; await saveMeta(uid, m);
  return processReceipts({ scanDownloads: true });
}

/* ============================== sync cycle ============================== */
const COUNTER_TABLES = new Set(["expenses", "debts", "lent", "goals"]);
async function cycle({ full = false } = {}) {
  let uid;
  try { uid = await guard(); } catch (e) { setStatus(e.code === "LOCKED" ? "locked" : e.code === "ACCOUNT_MISMATCH" ? "account-mismatch" : "paused", e.code); throw e; }
  setStatus("syncing");
  const res = { pulled: 0, conflicts: 0, quarantined: 0, pushed: 0, errors: [], receipts: null, counters: null };
  try {
    const cloud = C(), t0 = await probeServerTime(uid);
    let counterChanged = false, expensesChanged = false;
    for (const c of COLLS) {
      const st = await loadSt(uid, c), since = full ? 0 : Math.max(0, st.cur - OVERLAP_MS);
      const docs = await cloud.fs.query(paths.coll(uid, c), since);
      const r = await applyDocs(uid, c, docs, { full });
      res.pulled += r.applied; res.conflicts += r.conflicts; res.quarantined += r.quarantined;
      if (r.applied && COUNTER_TABLES.has(c)) counterChanged = true;
      if (r.applied && c === "expenses") expensesChanged = true;
    }
    if (counterChanged) res.counters = await F.reconcileCounters();
    const p = await pushAll(uid); res.pushed = p.pushed; res.errors.push(...p.errors);
    res.receipts = await processReceipts({ scanDownloads: full || expensesChanged });
    await publishDeviceProgress(uid, t0);
    res.tombstones = await ackSafeTombstones(uid);
    setStatus(res.errors.length ? "error" : "ok", res); emit("cycle", { pulled: res.pulled, pushed: res.pushed, conflicts: res.conflicts });
    return res;
  } catch (e) { setStatus(isNetworkError(e) ? "offline" : "error", e.code || e.message); throw e; }
}
export const syncNow = (o) => serial(() => cycle(o));

/* ============================== listeners & debounced local-write push ============================== */
export async function startSync({ pollIntervalMs = 300000, pushDebounceMs = 1500 } = {}) {
  const uid = await guard();
  stopSync(false);
  for (const c of COLLS) {
    const st = await loadSt(uid, c);
    const off = C().fs.listen(paths.coll(uid, c), Math.max(0, st.cur - OVERLAP_MS),
      (docs) => { E.inbox.push({ uid, c, docs }); drain(); },
      (err) => { emit("listener-error", { coll: c, code: err && err.code }); });
    E.listeners.push(off);
  }
  if (typeof globalThis.addEventListener === "function") {
    const onWrite = () => {
      if (E.pushTimer) clearTimeout(E.pushTimer);
      E.pushTimer = setTimeout(() => { syncNow({ full: false }).catch(() => {}); }, pushDebounceMs);
    };
    globalThis.addEventListener("flouspay:local-write", onWrite);
    E.localWriteUnsub = () => globalThis.removeEventListener("flouspay:local-write", onWrite);
  }
  if (pollIntervalMs > 0) E.timer = setInterval(() => { syncNow({ full: false }).catch(() => {}); }, pollIntervalMs);
  setStatus("listening");
  return syncNow({ full: false });
}
function drain() {
  if (E.draining) return E.draining;
  E.draining = serial(async () => {
    let counter = false;
    while (E.inbox.length) {
      const { uid, c, docs } = E.inbox.shift();
      if (!E.user || E.user.uid !== uid) continue;
      try { const r = await applyDocs(uid, c, docs); if (r.applied && COUNTER_TABLES.has(c)) counter = true; } catch (e) { emit("apply-error", { coll: c, code: e.code }); }
    }
    if (counter) { try { await F.reconcileCounters(); } catch { /* next cycle */ } }
  }).finally(() => { E.draining = null; });
  return E.draining;
}
export function stopSync(resetStatus = true) {
  for (const off of E.listeners) { try { off(); } catch { /* ignore */ } }
  E.listeners = [];
  if (E.timer) clearInterval(E.timer); E.timer = null;
  if (E.pushTimer) clearTimeout(E.pushTimer); E.pushTimer = null;
  if (E.localWriteUnsub) { E.localWriteUnsub(); E.localWriteUnsub = null; }
  E.inbox = [];
  if (resetStatus) setStatus("stopped");
}

/* ============================== keyring ============================== */
function checkBlobShape(blobStr) {
  let o; try { o = JSON.parse(blobStr); } catch { throw new SyncError("BAD_KEYRING_BLOB"); }
  const want = ["alg", "createdAt", "iv", "kdf", "type", "v", "wrapped"];
  if (!o || typeof o !== "object" || Object.keys(o).sort().join() !== want.join() || o.type !== "flouspay-recovery-blob") throw new SyncError("BAD_KEYRING_BLOB");
  return o;
}
async function sameVault(blob, recoveryKey) {
  const dek = await importRecoveryBlob(blob, recoveryKey);
  const probe = await encryptPayload({ p: rid(8) }, getSessionKey(), "sync-probe");
  try { await decryptPayload(probe, dek, "sync-probe"); } catch { throw new SyncError("VAULT_MISMATCH"); }
  return true;
}
export async function fetchKeyring() { const uid = requireUid(); const d = await C().fs.get(paths.keyring(uid)); return d && typeof d.blob === "string" ? d : null; }
async function ensureKeyring(uid, recoveryKey) {
  const cloud = C(), existing = await fetchKeyring();
  if (existing) { checkBlobShape(existing.blob); await sameVault(existing.blob, recoveryKey); return "existing"; }
  const blob = await exportRecoveryBlob(recoveryKey);
  checkBlobShape(blob);
  const by = await S.getDeviceId(), doc = { blob, createdAt: Date.now(), sv: 1, by }; checkKeys({ ...doc, ver: 1, st: 0 }, "keyring");
  const r = await cloud.fs.transact(async (tx) => { const cur = await tx.get(paths.keyring(uid)); if (cur) return { exists: cur }; tx.set(paths.keyring(uid), { ...doc, ver: 1, st: SERVER_TIME }); return { ok: true }; });
  if (r.exists) { await sameVault(r.exists.blob, recoveryKey); return "existing"; }
  return "created";
}

export const rotateCloudKeyring = (newRecoveryKey) => serial(async () => {
  const uid = await guard({ needEnabled: false });
  if (typeof newRecoveryKey !== "string" || !newRecoveryKey) throw new SyncError("RECOVERY_KEY_REQUIRED");
  const blob = await exportRecoveryBlob(newRecoveryKey);
  checkBlobShape(blob);
  const by = await S.getDeviceId(), doc = { blob, createdAt: Date.now(), sv: 1, by };
  checkKeys({ ...doc, ver: 1, st: 0 }, "keyring");
  await C().fs.transact(async (tx) => {
    const cur = await tx.get(paths.keyring(uid));
    const nextVer = (cur && Number.isSafeInteger(cur.ver) ? cur.ver : 0) + 1;
    tx.set(paths.keyring(uid), { ...doc, ver: nextVer, st: SERVER_TIME });
  });
  emit("keyring-rotated", { uid });
  return true;
});

/* ============================== enabling sync, joining, wiping cloud v12 ============================== */
async function prepareLocal() {
  const rep = {};
  rep.encrypted = await S.encryptAllRecords();
  rep.archive = await S.finalizeArchiveMigration();
  rep.v3 = await S.finalizeV3Migration();
  rep.reconciledLegacy = await S.reconcileLegacyTimestamps();
  rep.receipts = await S.migrateReceiptsToRefs();
  rep.counters = await F.reconcileCounters();
  return rep;
}
async function ensureInitBackup(uid) {
  const meta = await loadMeta(uid);
  if (meta.init) return meta.init.backupId;
  const id = await S.createBackup("pre-cloud-merge", "migration");
  if (!(await S.listBackups()).some((b) => b.id === id && b.bytes > 0)) throw new SyncError("BACKUP_NOT_VERIFIED");
  meta.init = { backupId: id, at: Date.now() }; await saveMeta(uid, meta);
  emit("backup-created", { id });
  return id;
}
async function initialMerge(uid) { return cycle({ full: true }); }

export const enableSync = ({ recoveryKey } = {}) => serial(async () => {
  if (!E.cloud) throw new SyncError("NOT_INITIALISED");
  const uid = requireUid();
  if (!(await isLockEnabled())) throw new SyncError("LOCK_REQUIRED");
  if (!isUnlocked()) throw new SyncError("LOCKED");
  if (!(await isRecoveryVerified())) throw new SyncError("RECOVERY_NOT_VERIFIED");
  const acc = await getAccount();
  if (acc && acc.uid !== uid) throw new SyncError("ACCOUNT_MISMATCH", { boundUid: acc.uid, currentUid: uid });
  if (typeof recoveryKey !== "string" || !recoveryKey) throw new SyncError("RECOVERY_KEY_REQUIRED");
  const keyring = await ensureKeyring(uid, recoveryKey);
  if (!acc) await kvWrite(KEYS.account, { uid, boundAt: Date.now(), prev: [] });
  await ensureInitBackup(uid);
  await S.setSyncEnabled(true);
  const prep = await prepareLocal();
  const merge = await initialMerge(uid);
  return { keyring, prep, merge };
});

export const joinDevice = ({ recoveryKey, newSecret, iter } = {}) => serial(async () => {
  if (!E.cloud) throw new SyncError("NOT_INITIALISED");
  const uid = requireUid(), kr = await fetchKeyring();
  if (!kr) throw new SyncError("NO_CLOUD_KEYRING");
  checkBlobShape(kr.blob);
  const acc = await getAccount(); if (acc && acc.uid !== uid) throw new SyncError("ACCOUNT_MISMATCH", { boundUid: acc.uid, currentUid: uid });
  await joinWithRecoveryKey(kr.blob, recoveryKey, newSecret, { ...(iter ? { iter } : {}), replaceEmptyLocal: true });
  if (!acc) await kvWrite(KEYS.account, { uid, boundAt: Date.now(), prev: [] });
  await ensureInitBackup(uid);
  await S.setSyncEnabled(true);
  const prep = await prepareLocal();
  return { joined: true, prep, merge: await initialMerge(uid) };
});

export async function disableSync() { stopSync(); await S.setSyncEnabled(false); return true; }

/** Permanently deletes ONLY this user's v12 cloud namespace (never touches v11.1 paths or local data). */
export const deleteCloudVault = ({ confirm } = {}) => serial(async () => {
  if (confirm !== WIPE_CLOUD_CONFIRMATION) throw new SyncError("CONFIRMATION_REQUIRED", { expected: WIPE_CLOUD_CONFIRMATION });
  const uid = await guard({ needEnabled: false });
  stopSync();
  const cloud = C();
  if (!cloud.fs.del) throw new SyncError("DELETE_UNSUPPORTED");
  let deletedDocs = 0, deletedReceipts = 0;
  for (const c of COLLS) {
    const docs = await cloud.fs.list(paths.coll(uid, c));
    for (const d of docs) {
      if (c === "expenses") {
        try { await cloud.storage.del(paths.receipt(uid, d.id)); deletedReceipts++; } catch { /* ignore */ }
      }
      await cloud.fs.del(paths.doc(uid, c, d.id));
      deletedDocs++;
    }
  }
  const devs = await cloud.fs.list(paths.devices(uid));
  for (const d of devs) { await cloud.fs.del(paths.device(uid, d.id)); deletedDocs++; }
  try { await cloud.fs.del(paths.keyring(uid)); deletedDocs++; } catch { /* ignore */ }
  await S.setSyncEnabled(false);
  emit("cloud-vault-deleted", { uid, deletedDocs, deletedReceipts });
  return { deletedDocs, deletedReceipts };
});

/* ============================== authentication ============================== */
export async function initSync({ cloud, onEvent, onStatus } = {}) {
  E.onEvent = onEvent || null; E.onStatus = onStatus || null;
  E.cloud = cloud || (await createFirebaseAdapter());
  if (E.unsubAuth) E.unsubAuth();
  E.unsubAuth = E.cloud.auth.onChange((u) => { handleAuth(u).catch((e) => emit("auth-error", { code: e.code })); });
  try { await E.cloud.auth.redirectResult(); } catch (e) { emit("auth-error", { code: e && e.code }); }
  return { notice: REAUTH_NOTICE };
}
async function handleAuth(user) {
  const prev = E.user; E.user = user && UID_RE.test(user.uid) ? user : null;
  if (!E.user) { stopSync(false); setStatus("signed-out"); return; }
  if (prev && prev.uid !== E.user.uid) { stopSync(false); E.warned.clear(); }
  const acc = await getAccount();
  if (acc && acc.uid !== E.user.uid) {
    stopSync(false); setStatus("account-mismatch", { boundUid: acc.uid, currentUid: E.user.uid });
    emit("account-mismatch", { boundUid: acc.uid, currentUid: E.user.uid, how: `Call confirmAccountSwitch({acknowledge:"${SWITCH_ACCOUNT_CONFIRMATION}", recoveryKey}) to continue with this account, or sign back in with the original one.` });
    return;
  }
  setStatus("signed-in");
}
export async function signIn() {
  if (!E.cloud) throw new SyncError("NOT_INITIALISED");
  try { await E.cloud.auth.signInPopup(); return { method: "popup" }; }
  catch (e) {
    const c = e && e.code;
    if (c === "auth/popup-blocked" || c === "auth/operation-not-supported-in-this-environment") { await E.cloud.auth.signInRedirect(); return { method: "redirect" }; }
    if (c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return { cancelled: true };
    throw e;
  }
}
export async function signOutUser() { stopSync(); await E.cloud.auth.signOut(); return true; }
export const getAuthState = async () => ({ user: E.user ? { uid: E.user.uid, email: E.user.email || null, displayName: E.user.displayName || null } : null, bound: await getAccount(), status: E.status, notice: REAUTH_NOTICE });

export const confirmAccountSwitch = ({ acknowledge, recoveryKey } = {}) => serial(async () => {
  const uid = requireUid();
  if (acknowledge !== SWITCH_ACCOUNT_CONFIRMATION) throw new SyncError("CONFIRMATION_REQUIRED", { expected: SWITCH_ACCOUNT_CONFIRMATION });
  const acc = await getAccount();
  if (!acc || acc.uid === uid) throw new SyncError("NO_SWITCH_NEEDED");
  stopSync(false);
  if (!(await isLockEnabled()) || !isUnlocked()) throw new SyncError("LOCKED");
  if (typeof recoveryKey !== "string" || !recoveryKey) throw new SyncError("RECOVERY_KEY_REQUIRED");
  await ensureKeyring(uid, recoveryKey);
  await kvWrite(KEYS.account, { uid, boundAt: Date.now(), prev: [...(acc.prev || []), acc.uid] });
  await ensureInitBackup(uid);
  await S.setSyncEnabled(true);
  await prepareLocal();
  emit("account-switched", { from: acc.uid, to: uid });
  return initialMerge(uid);
});

/* ============================== payment operations: opId mandatory ============================== */
const needOp = (o) => { if (!o || typeof o.opId !== "string" || !OPID_RE.test(o.opId)) throw new SyncError("OPID_REQUIRED"); };
export const recordDebtPayment = async (debtId, amount, o = {}) => { needOp(o); return F.recordDebtPayment(debtId, amount, o); };
export const recordLentRepayment = async (lentId, amount, o = {}) => { needOp(o); return F.recordLentRepayment(lentId, amount, o); };
export const contributeToGoal = async (goalId, amount, o = {}) => { needOp(o); return F.contributeToGoal(goalId, amount, o); };

/* ============================== legacy v11.1 import (read-only on cloud, normalized) ============================== */
const LEGACY_COLLS = [["expenses", "expenses"], ["debts", "debts"], ["lent", "lent"], ["fixed", "fixed"], ["goals", "goals"], ["withdrawals", "withdrawals"]];
const clean = (o) => { const r = JSON.parse(JSON.stringify(o)); delete r.__proto__; return r; };

export const importLegacyV11 = ({ confirm } = {}) => serial(async () => {
  if (confirm !== true) throw new SyncError("CONFIRMATION_REQUIRED");
  if (!E.cloud) throw new SyncError("NOT_INITIALISED");
  const uid = requireUid();
  if (!(await isLockEnabled())) throw new SyncError("LOCK_REQUIRED");
  if (!isUnlocked()) throw new SyncError("LOCKED");
  const acc = await getAccount(); if (acc && acc.uid !== uid) throw new SyncError("ACCOUNT_MISMATCH", { boundUid: acc.uid, currentUid: uid });
  const cloud = C(), rep = { imported: {}, skipped: {}, invalid: [], verified: false };
  const sources = {};
  for (const [coll, name] of LEGACY_COLLS) sources[coll] = await cloud.legacy.list(`users/${uid}/${name}`);
  const metaDoc = await cloud.legacy.get(`users/${uid}/meta/settings`);
  const backupId = await S.createBackup("pre-legacy-import", "migration");
  const put = {}; const expect = {};
  for (const [coll] of LEGACY_COLLS) {
    const have = new Set((await db.table(coll).toArray()).map((r) => r.id)), rows = [];
    rep.skipped[coll] = 0;
    for (const { id, data } of sources[coll]) {
      if (!okId(id) || !data || typeof data !== "object") { rep.invalid.push({ coll, id }); continue; }
      if (have.has(id)) { rep.skipped[coll]++; continue; }
      const row = clean({ ...data, id });
      if ((coll === "expenses" || coll === "fixed") && row.cat === "النقدية") row.cat = "التقدية";
      rows.push(row);
    }
    if (rows.length) { put[coll] = rows; expect[coll] = rows; }
    rep.imported[coll] = rows.length;
  }
  const kv = {}, archives = [];
  if (metaDoc) {
    const normMeta = normalizeLegacy(metaDoc);
    if (metaDoc.settings !== undefined && (await S.kvGet("settings")) === undefined) kv.settings = clean(normMeta.settings);
    if (metaDoc.quick !== undefined && (await S.kvGet("quick")) === undefined) kv.quick = clean(normMeta.quick);
    if (metaDoc.income !== undefined && (await S.kvGet("income")) === undefined) kv.income = clean(normMeta.income);
    if (Array.isArray(normMeta.custom)) {
      const local = (await S.kvGet("custom")) || [], seen = new Set(local.map((c) => c && c.key)), add = normMeta.custom.filter((c) => c && c.key && !seen.has(c.key));
      if (add.length) kv.custom = [...local, ...clean(add)];
    }
    if (Array.isArray(normMeta.archive)) {
      const haveM = new Set((await db.archives.toArray()).map((r) => r.month));
      for (const a of normMeta.archive) if (a && okId(a.month) && !haveM.has(a.month)) archives.push(clean(a));
      if (archives.length) { put.archives = archives; expect.archives = archives; }
    }
  }
  rep.imported.kv = Object.keys(kv).length; rep.imported.archives = archives.length;
  for (const [t, rows] of Object.entries(put)) for (let i = 0; i < rows.length; i += 200) await S.writeBatch({ put: { [t]: rows.slice(i, i + 200) } });
  if (Object.keys(kv).length) await S.writeBatch({ kv });

  const problems = [];
  for (const [t, rows] of Object.entries(expect)) {
    const got = new Map((await S.readTable(t)).map((r) => [t === "archives" ? r.month : r.id, r]));
    for (const src of rows) {
      const g = got.get(t === "archives" ? src.month : src.id);
      if (!g) { problems.push({ t, id: src.id ?? src.month, why: "missing" }); continue; }
      for (const [k, v] of Object.entries(src)) if (k !== "updatedAt" && stable(g[k]) !== stable(v)) { problems.push({ t, id: src.id ?? src.month, why: "field:" + k }); break; }
    }
  }
  for (const [k, v] of Object.entries(kv)) if (stable(await S.kvGet(k)) !== stable(v)) problems.push({ t: "kv", id: k, why: "mismatch" });
  rep.verified = problems.length === 0; rep.problems = problems; rep.backupId = backupId;
  const meta = await loadMeta(uid);
  meta.legacyImport = { status: rep.verified ? "verified" : "unverified", at: Date.now(), imported: rep.imported, backupId };
  await saveMeta(uid, meta);
  if (rep.verified) { try { await S.migrateReceiptsToRefs(); await F.reconcileCounters(); } catch { /* retried later */ } }
  emit("legacy-import", { verified: rep.verified, imported: rep.imported });
  return rep;
});

/* ============================== real Firebase adapter ============================== */
export async function createFirebaseAdapter() {
  const [appM, authM, fsM, stM] = await Promise.all(["firebase-app.js", "firebase-auth.js", "firebase-firestore.js", "firebase-storage.js"].map((f) => import(FB_BASE + f)));
  const app = appM.getApps().length ? appM.getApp() : appM.initializeApp(FIREBASE_CONFIG);
  const auth = authM.getAuth(app), fs = fsM.getFirestore(app), storage = stM.getStorage(app);
  const provider = new authM.GoogleAuthProvider(); provider.setCustomParameters({ prompt: "select_account" });
  const ms = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : v);
  const norm = (d) => { const o = { ...d }; if ("st" in o) o.st = ms(o.st) ?? null; if ("lastSeen" in o) o.lastSeen = ms(o.lastSeen) ?? null; return o; };
  const enc = (d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v === SERVER_TIME ? fsM.serverTimestamp() : v]));
  const user = (u) => (u ? { uid: u.uid, email: u.email, displayName: u.displayName } : null);
  const qSince = (p, since) => fsM.query(fsM.collection(fs, p), fsM.where("st", ">=", fsM.Timestamp.fromMillis(since)), fsM.orderBy("st"));
  const notFound = (e) => e && (e.code === "storage/object-not-found");
  return {
    auth: {
      onChange: (cb) => authM.onAuthStateChanged(auth, (u) => cb(user(u))),
      signInPopup: () => authM.signInWithPopup(auth, provider),
      signInRedirect: () => authM.signInWithRedirect(auth, provider),
      redirectResult: () => authM.getRedirectResult(auth),
      signOut: () => authM.signOut(auth),
    },
    fs: {
      get: async (p) => { const s = await fsM.getDoc(fsM.doc(fs, p)); return s.exists() ? norm(s.data()) : null; },
      set: (p, d, o) => fsM.setDoc(fsM.doc(fs, p), enc(d), o || {}),
      del: (p) => fsM.deleteDoc(fsM.doc(fs, p)),
      query: async (p, since) => (await fsM.getDocs(qSince(p, since))).docs.map((x) => ({ id: x.id, data: norm(x.data()) })),
      list: async (p) => (await fsM.getDocs(fsM.collection(fs, p))).docs.map((x) => ({ id: x.id, data: norm(x.data()) })),
      listen: (p, since, onDocs, onErr) => fsM.onSnapshot(qSince(p, since), (snap) => onDocs(snap.docChanges().filter((c) => c.type !== "removed" && !c.doc.metadata.hasPendingWrites).map((c) => ({ id: c.doc.id, data: norm(c.doc.data()) }))), onErr),
      transact: (fn) => fsM.runTransaction(fs, (t) => fn({ get: async (p) => { const s = await t.get(fsM.doc(fs, p)); return s.exists() ? norm(s.data()) : null; }, set: (p, d) => t.set(fsM.doc(fs, p), enc(d)) })),
    },
    storage: {
      put: (p, bytes, customMetadata) => stM.uploadBytes(stM.ref(storage, p), bytes, { contentType: "application/octet-stream", customMetadata }),
      get: async (p, max) => new Uint8Array(await stM.getBytes(stM.ref(storage, p), max)),
      meta: async (p) => { try { const m = await stM.getMetadata(stM.ref(storage, p)); return { size: m.size, customMetadata: m.customMetadata || {} }; } catch (e) { if (notFound(e)) return null; throw e; } },
      del: async (p) => { try { await stM.deleteObject(stM.ref(storage, p)); return true; } catch (e) { if (notFound(e)) return false; throw e; } },
    },
  };
}

/* ============================== status & test hooks ============================== */
export const getSyncStatus = async () => ({ status: E.status, signedIn: !!E.user, uid: E.user ? E.user.uid : null, bound: await getAccount(), syncEnabled: await S.isSyncEnabled(), notice: REAUTH_NOTICE });
export const __test = {
  SERVER_TIME, scoped, applyDocs, pushAll, paths, E, cur: null,
  reset() {
    stopSync(false);
    if (E.unsubAuth) E.unsubAuth();
    Object.assign(E, { cloud: null, user: null, unsubAuth: null, chain: Promise.resolve(), onEvent: null, onStatus: null, status: "idle", events: [], inbox: [], draining: null, warned: new Set() });
  },
};
