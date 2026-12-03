// FlousPay v12.0 — crypto.js
// Zero-knowledge cryptography layer (AES-GCM-256 + PBKDF2-SHA256 + HKDF-SHA256 + WebAuthn).
// Decoupled from store.js (reads/writes db.kv directly via db.js; shares withWriteLock from db.js).
import { db, withWriteLock, SYNC_TABLES, ROW_TABLES, isProtectedKey } from "./db.js";

export const KDF_ITERATIONS = 100000;
export const PIN_LENGTH = 6;
export const FREE_ATTEMPTS = 3;
export const BASE_LOCK_MS = 30000;
export const MAX_LOCK_MS = 86400000;
const ROLLBACK_TOLERANCE_MS = 60000;

const K_RING = "sec.keyring", K_LOCK = "sec.lockout", K_BIO = "sec.bio", K_REC = "sec.recovery", K_SYNC = "sync.config";

const subtle = globalThis.crypto && globalThis.crypto.subtle;
const te = new TextEncoder(), td = new TextDecoder();
const rnd = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

// Direct kv access to avoid circular dependency with store.js
const kvRead = async (k, fb = null) => { const r = await db.kv.get(k); return r ? r.value : fb; };
const kvPut = (k, value) => db.kv.put({ key: k, value });
const kvDel = (k) => db.kv.delete(k);

export class SecurityError extends Error {
  constructor(code, detail) { super(code); this.name = "SecurityError"; this.code = code; if (detail) Object.assign(this, detail); }
}
const need = () => { if (!subtle) throw new SecurityError("NO_WEBCRYPTO"); };
export const cryptoAvailable = () => !!subtle;

/* ------------------------------ encoding ------------------------------ */
export const b64e = (buf) => {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
export const b64d = (s) => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
const b64u = (buf) => b64e(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/* ------------------- PIN normalisation ------------------- */
export const nd = (v) =>
  String(v == null ? "" : v).trim()
    .replace(/[\u0660-\u0669]/g, (c) => c.charCodeAt(0) - 1632)
    .replace(/[\u06F0-\u06F9]/g, (c) => c.charCodeAt(0) - 1776);
const normSecret = (s) => nd(s).normalize("NFKC");
export const isValidSecret = (raw) => {
  const s = normSecret(raw);
  return /^\d+$/.test(s) ? s.length === PIN_LENGTH : s.length >= 8 && s.length <= 128;
};
const checkFormat = (raw) => { const s = normSecret(raw); if (!isValidSecret(s)) throw new SecurityError("BAD_FORMAT"); return s; };

/* --------------------------- primitives --------------------------- */
const aad = (label) => te.encode("flouspay/" + label + "/v1");

async function deriveKek(secret, salt, iterations) {
  const base = await subtle.importKey("raw", te.encode(secret), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
}
async function hkdfWrapKey(bytes, label) {
  const ikm = await subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: te.encode("flouspay-hkdf-salt-v1"), info: aad(label) },
    ikm, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]
  );
}
async function wrapDek(dek, wrapKey, label) {
  const iv = rnd(12);
  const wrapped = await subtle.wrapKey("raw", dek, wrapKey, { name: "AES-GCM", iv, additionalData: aad(label) });
  return { iv: b64e(iv), wrapped: b64e(wrapped) };
}
const unwrapDek = (rec, wrapKey, label, extractable) =>
  subtle.unwrapKey("raw", b64d(rec.wrapped), wrapKey, { name: "AES-GCM", iv: b64d(rec.iv), additionalData: aad(label) },
    { name: "AES-GCM", length: 256 }, !!extractable, ["encrypt", "decrypt"]);

/* ------------------------- data encryption ------------------------- */
export async function encryptPayload(obj, cryptoKey, context = "") {
  need();
  const iv = rnd(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(String(context)) }, cryptoKey, te.encode(JSON.stringify(obj)));
  return { v: 1, alg: "A256GCM", iv: b64e(iv), ct: b64e(ct) };
}
export async function decryptPayload(cipherObj, cryptoKey, context = "") {
  need();
  if (!isEncrypted(cipherObj)) throw new SecurityError("NOT_ENCRYPTED");
  try {
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: b64d(cipherObj.iv), additionalData: te.encode(String(context)) }, cryptoKey, b64d(cipherObj.ct));
    return JSON.parse(td.decode(pt));
  } catch { throw new SecurityError("DECRYPT_FAILED"); }
}
export const isEncrypted = (x) => !!x && typeof x === "object" && x.v === 1 && x.alg === "A256GCM" && typeof x.iv === "string" && typeof x.ct === "string";

export async function sealRecord(record, key, { keep = ["id", "updatedAt"], context = "" } = {}) {
  const out = {};
  for (const k of keep) if (record[k] !== undefined) out[k] = record[k];
  out._enc = await encryptPayload(record, key, context);
  return out;
}
export async function openRecord(row, key, { context = "" } = {}) {
  return row && row._enc ? decryptPayload(row._enc, key, context) : row;
}

/* ---------------------- session (in memory only) ---------------------- */
let sessionKey = null;
export const getSessionKey = () => sessionKey;
export const lockSession = () => { sessionKey = null; };
export const isUnlocked = () => !!sessionKey;

/* ---------------- persistent brute-force protection ---------------- */
const freshLock = () => ({ fails: 0, lockedUntil: 0, lockMs: 0, lastSeen: 0, pending: false });
const delayFor = (f) => (f <= FREE_ATTEMPTS ? 0 : Math.min(BASE_LOCK_MS * 2 ** (f - FREE_ATTEMPTS - 1), MAX_LOCK_MS));
const readLock = async () => Object.assign(freshLock(), (await kvRead(K_LOCK, null)) || {});
const putLock = (row) => kvPut(K_LOCK, row);
function applyDelay(row, now) { const ms = delayFor(row.fails); if (ms > 0) { row.lockedUntil = now + ms; row.lockMs = ms; } }

async function beginAttempt() {
  const r = await db.transaction("rw", db.kv, async () => {
    const row = await readLock(), now = Date.now();
    if (row.lockedUntil && row.lastSeen && now < row.lastSeen - ROLLBACK_TOLERANCE_MS) row.lockedUntil = now + (row.lockMs || BASE_LOCK_MS);
    if (row.pending) { applyDelay(row, now); row.pending = false; }
    row.lastSeen = now;
    if (row.lockedUntil > now) { await putLock(row); return { ok: false, remainingMs: row.lockedUntil - now, fails: row.fails }; }
    row.fails += 1; row.pending = true;
    await putLock(row);
    return { ok: true };
  });
  if (!r.ok) throw new SecurityError("LOCKED", { remainingMs: r.remainingMs, fails: r.fails });
}
const registerFailure = () => db.transaction("rw", db.kv, async () => {
  const row = await readLock(), now = Date.now();
  row.pending = false; row.lastSeen = now; applyDelay(row, now);
  await putLock(row);
});
const clearLockout = () => putLock(freshLock());

export async function getLockoutStatus() {
  const row = await readLock(), now = Date.now();
  const remainingMs = Math.max(0, row.lockedUntil - now);
  return { fails: row.fails, locked: remainingMs > 0, remainingMs, lockedUntil: row.lockedUntil, nextDelayMs: delayFor(row.fails + 1) };
}

/* ------------------------------ keyring ------------------------------ */
const getRing = () => kvRead(K_RING, null);
export const isLockEnabled = async () => !!(await getRing());

async function buildRing(secret, dek, iterations) {
  const salt = rnd(16);
  const kek = await deriveKek(secret, salt, iterations);
  const w = await wrapDek(dek, kek, "pin");
  return { ring: { v: 1, kdf: { name: "PBKDF2", hash: "SHA-256", iter: iterations, salt: b64e(salt) }, ...w, updatedAt: Date.now() }, kek };
}

async function guardedUnwrap(rawSecret, extractable) {
  need();
  const ring = await getRing();
  if (!ring) throw new SecurityError("NO_LOCK");
  const secret = checkFormat(rawSecret);
  await beginAttempt();
  let dek;
  try { dek = await unwrapDek(ring, await deriveKek(secret, b64d(ring.kdf.salt), ring.kdf.iter), "pin", extractable); }
  catch { await registerFailure(); throw new SecurityError("BAD_PIN", await getLockoutStatus()); }
  await clearLockout();
  return { dek, ring };
}

async function anyEncryptedDataExists() {
  for (const t of ROW_TABLES) {
    if (t === "receipts") {
      if ((await db.table("receipts").filter((r) => !r.deletedAt && !!r.blob).count()) > 0) return true;
      continue;
    }
    if ((await db.table(t).filter((r) => !!r._enc).count()) > 0) return true;
  }
  if ((await db.table("archive").filter((r) => !!r._enc).count()) > 0) return true;
  if ((await db.kv.filter((r) => !isProtectedKey(r.key) && isEncrypted(r.value)).count()) > 0) return true;
  return false;
}

async function hasAnyLocalFinancialData() {
  for (const t of [...SYNC_TABLES, "receipts", "archive"]) {
    if ((await db.table(t).filter((r) => !r.deletedAt).count()) > 0) return true;
  }
  return false;
}

async function enableLockImpl(rawSecret, { iter = KDF_ITERATIONS, onActivated } = {}) {
  need();
  if (await getRing()) throw new SecurityError("ALREADY_ENABLED");
  const secret = checkFormat(rawSecret);
  const dek = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const { ring, kek } = await buildRing(secret, dek, iter);
  const unlockedKey = await unwrapDek(ring, kek, "pin", false);
  await kvPut(K_RING, ring);
  await clearLockout();
  sessionKey = unlockedKey;
  if (typeof onActivated === "function") {
    try {
      await onActivated(unlockedKey);
    } catch (e) {
      await kvDel(K_RING).catch(() => {});
      sessionKey = null;
      throw e;
    }
  }
  return sessionKey;
}

export const enableLock = (rawSecret, opts = {}) => withWriteLock(() => enableLockImpl(rawSecret, opts));

export async function unlockWithPin(rawSecret) {
  const { dek } = await guardedUnwrap(rawSecret, false);
  return (sessionKey = dek);
}

export const changeSecret = (oldSecret, newSecret, { iter } = {}) => withWriteLock(async () => {
  const { dek, ring } = await guardedUnwrap(oldSecret, true);
  const next = checkFormat(newSecret);
  const { ring: nr, kek } = await buildRing(next, dek, iter || ring.kdf.iter);
  const nextSession = await unwrapDek(nr, kek, "pin", false);
  await kvPut(K_RING, nr);
  return (sessionKey = nextSession);
});

/**
 * Removes the lock after verifying:
 * 1) caller confirmed decryption AND sync is disabled,
 * 2) ZERO encrypted records remain in ANY table (including receipts, archives, kv),
 * 3) current PIN/password matches.
 * Optionally accepts `beforeDisable` (runs decryption cleanly under the same write lock before verification).
 */
export const disableLock = (rawSecret, { confirmedDataDecrypted = false, beforeDisable } = {}) => withWriteLock(async () => {
  const syncCfg = await kvRead(K_SYNC, null);
  if (syncCfg && syncCfg.enabled) throw new SecurityError("SYNC_ACTIVE");
  if (typeof beforeDisable === "function") {
    await guardedUnwrap(rawSecret, false).then(({ dek }) => { sessionKey = dek; });
    await beforeDisable(sessionKey);
  } else {
    if (!confirmedDataDecrypted) throw new SecurityError("DATA_STILL_ENCRYPTED");
    await guardedUnwrap(rawSecret, false);
  }
  if (await anyEncryptedDataExists()) throw new SecurityError("DATA_STILL_ENCRYPTED");
  await db.transaction("rw", db.kv, () => Promise.all([K_RING, K_BIO, K_REC, K_LOCK].map((k) => db.kv.delete(k))));
  sessionKey = null;
});

/* ------------------------------ recovery key ------------------------------ */
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function b32e(u8) {
  let bits = 0, acc = 0, out = "";
  for (const b of u8) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { out += B32[(acc >> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) out += B32[(acc << (5 - bits)) & 31];
  return out;
}
function b32d(s) {
  const clean = s.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  let bits = 0, acc = 0; const out = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch); if (v < 0) throw new SecurityError("BAD_RECOVERY_KEY");
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { out.push((acc >> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
}

export const createRecoveryKey = (rawSecret) => withWriteLock(async () => {
  const { dek } = await guardedUnwrap(rawSecret, true);
  const bytes = rnd(16);
  const w = await wrapDek(dek, await hkdfWrapKey(bytes, "recovery"), "recovery");
  const prev = await kvRead(K_REC, null);
  await kvPut(K_REC, { v: 1, ...w, createdAt: Date.now(), verifiedAt: null, keyVersion: ((prev && prev.keyVersion) || 0) + 1 });
  return b32e(bytes).match(/.{1,4}/g).join("-");
});

export const hasRecoveryKey = async () => !!(await kvRead(K_REC, null));

export const recoverWithKey = (recoveryKey, newSecret) => withWriteLock(async () => {
  need();
  const rec = await kvRead(K_REC, null);
  if (!rec) throw new SecurityError("NO_RECOVERY_KEY");
  const next = checkFormat(newSecret);
  const bytes = b32d(String(recoveryKey));
  if (bytes.length < 16) throw new SecurityError("BAD_RECOVERY_KEY");
  let dek;
  try { dek = await unwrapDek(rec, await hkdfWrapKey(bytes.slice(0, 16), "recovery"), "recovery", true); }
  catch { throw new SecurityError("BAD_RECOVERY_KEY"); }
  const { ring: nr, kek } = await buildRing(next, dek, (await getRing())?.kdf.iter || KDF_ITERATIONS);
  const nextSession = await unwrapDek(nr, kek, "pin", false);
  await kvPut(K_RING, nr);
  await clearLockout();
  return (sessionKey = nextSession);
});

/* ------------------ recovery blob ------------------ */
const BLOB_TYPE = "flouspay-recovery-blob";
const BLOB_FIELDS = ["type", "v", "alg", "kdf", "createdAt", "iv", "wrapped"];
const blobAad = (createdAt) => te.encode(`flouspay/recoveryblob/v1|A256GCM|HKDF-SHA256|${createdAt}`);

function parseBlob(input) {
  let o;
  try { o = typeof input === "string" ? JSON.parse(input) : input; } catch { throw new SecurityError("BAD_BLOB"); }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new SecurityError("BAD_BLOB");
  const keys = Object.keys(o);
  if (keys.length !== BLOB_FIELDS.length || !BLOB_FIELDS.every((k) => keys.includes(k))) throw new SecurityError("BAD_BLOB");
  if (o.type !== BLOB_TYPE || o.v !== 1 || o.alg !== "A256GCM" || o.kdf !== "HKDF-SHA256" || !Number.isSafeInteger(o.createdAt) || o.createdAt <= 0) throw new SecurityError("BAD_BLOB");
  if (typeof o.iv !== "string" || typeof o.wrapped !== "string") throw new SecurityError("BAD_BLOB");
  let iv, w;
  try { iv = b64d(o.iv); w = b64d(o.wrapped); } catch { throw new SecurityError("BAD_BLOB"); }
  if (iv.length !== 12 || w.length !== 48) throw new SecurityError("BAD_BLOB");
  return { o, iv, w };
}
async function blobWrapKey(recoveryKey) {
  const bytes = b32d(String(recoveryKey));
  if (bytes.length < 16) throw new SecurityError("BAD_RECOVERY_KEY");
  return hkdfWrapKey(bytes.slice(0, 16), "recoveryblob");
}
async function localRecoveryDek(recoveryKey, extractable) {
  const rec = await kvRead(K_REC, null);
  if (!rec) throw new SecurityError("NO_RECOVERY_KEY");
  const bytes = b32d(String(recoveryKey));
  if (bytes.length < 16) throw new SecurityError("BAD_RECOVERY_KEY");
  try { return await unwrapDek(rec, await hkdfWrapKey(bytes.slice(0, 16), "recovery"), "recovery", extractable); }
  catch { throw new SecurityError("BAD_RECOVERY_KEY"); }
}
async function markRecoveryVerified() {
  const rec = await kvRead(K_REC, null);
  if (rec && !rec.verifiedAt) await kvPut(K_REC, { ...rec, verifiedAt: Date.now() });
}
export async function isRecoveryVerified() { const rec = await kvRead(K_REC, null); return !!(rec && rec.verifiedAt); }
export async function getRecoveryInfo() {
  const rec = await kvRead(K_REC, null);
  return rec ? { createdAt: rec.createdAt || null, verifiedAt: rec.verifiedAt || null, keyVersion: rec.keyVersion || 1 } : null;
}

export async function verifyRecoveryKey(recoveryKey) {
  need();
  await localRecoveryDek(recoveryKey, false);
  await markRecoveryVerified();
  return true;
}

export async function exportRecoveryBlob(recoveryKey) {
  need();
  if (!sessionKey) throw new SecurityError("NO_SESSION");
  const dek = await localRecoveryDek(recoveryKey, true);
  const createdAt = Date.now(), iv = rnd(12);
  const wrapped = await subtle.wrapKey("raw", dek, await blobWrapKey(recoveryKey), { name: "AES-GCM", iv, additionalData: blobAad(createdAt) });
  const blob = JSON.stringify({ type: BLOB_TYPE, v: 1, alg: "A256GCM", kdf: "HKDF-SHA256", createdAt, iv: b64e(iv), wrapped: b64e(wrapped) });
  await importRecoveryBlob(blob, recoveryKey);
  await markRecoveryVerified();
  return blob;
}

export async function importRecoveryBlob(blob, recoveryKey) {
  need();
  const { o, iv, w } = parseBlob(blob);
  const wk = await blobWrapKey(recoveryKey);
  try {
    return await subtle.unwrapKey("raw", w, wk, { name: "AES-GCM", iv, additionalData: blobAad(o.createdAt) }, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  } catch { throw new SecurityError("BLOB_AUTH_FAILED"); }
}

/**
 * Joins an existing cloud vault with its Recovery Key and wraps the DEK under this device's new secret.
 * Allows replacing a fresh/empty local lock when `replaceEmptyLocal: true` AND zero local financial rows exist.
 */
export const joinWithRecoveryKey = (blob, recoveryKey, newSecret, { iter = KDF_ITERATIONS, replaceEmptyLocal = false } = {}) => withWriteLock(async () => {
  need();
  const next = checkFormat(newSecret);
  const hasExisting = (await getRing()) || (await kvRead(K_REC, null));
  if (hasExisting) {
    if (!replaceEmptyLocal || (await hasAnyLocalFinancialData())) throw new SecurityError("ALREADY_ENABLED");
  }
  const dek = await importRecoveryBlob(blob, recoveryKey);
  const { ring, kek } = await buildRing(next, dek, iter);
  const rb = b32d(String(recoveryKey)).slice(0, 16);
  const rec = { v: 1, ...(await wrapDek(dek, await hkdfWrapKey(rb, "recovery"), "recovery")), createdAt: Date.now(), verifiedAt: Date.now(), keyVersion: 1 };
  const key = await unwrapDek(ring, kek, "pin", false);
  await db.transaction("rw", db.kv, async () => {
    if (!replaceEmptyLocal && ((await db.kv.get(K_RING)) || (await db.kv.get(K_REC)))) throw new SecurityError("ALREADY_ENABLED");
    await db.kv.bulkPut([{ key: K_RING, value: ring }, { key: K_REC, value: rec }]);
    if (replaceEmptyLocal) await db.kv.delete(K_BIO);
  });
  await clearLockout();
  return (sessionKey = key);
});

/* ------------------------------ binary encryption (receipt images) ------------------------------ */
export function receiptAad(userId, txId) {
  const ok = (x) => typeof x === "string" && x.length > 0 && x.length < 200 && !x.includes("|");
  if (!ok(userId) || !ok(txId)) throw new SecurityError("BAD_AAD");
  return `flouspay/receipt/v1|${userId}|${txId}`;
}
function toU8(b) {
  if (b instanceof Uint8Array) return b;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  throw new SecurityError("BAD_BYTES");
}
export async function encryptBytes(bytes, cryptoKey, aadStr = "") {
  need();
  const pt = toU8(bytes), iv = rnd(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(String(aadStr)) }, cryptoKey, pt));
  const out = new Uint8Array(13 + ct.length);
  out[0] = 1; out.set(iv, 1); out.set(ct, 13);
  return out;
}
export async function decryptBytes(packed, cryptoKey, aadStr = "") {
  need();
  const u = toU8(packed);
  if (u.length < 13 + 16 || u[0] !== 1) throw new SecurityError("BAD_CIPHERTEXT");
  try { return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: u.slice(1, 13), additionalData: te.encode(String(aadStr)) }, cryptoKey, u.slice(13))); }
  catch { throw new SecurityError("DECRYPT_FAILED"); }
}

/* ------------------------- biometrics (WebAuthn) ------------------------- */
export async function bioSupported() {
  try {
    return !!(globalThis.isSecureContext && globalThis.PublicKeyCredential && navigator.credentials &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()));
  } catch { return false; }
}
export async function bioStatus() { const r = await kvRead(K_BIO, null); return { registered: !!r, mode: r ? r.mode : null }; }
export const bioRemove = () => withWriteLock(() => kvDel(K_BIO));

async function assertion(credId, extensions) {
  const challenge = rnd(32);
  let r;
  try {
    r = await navigator.credentials.get({ publicKey: { challenge, allowCredentials: [{ type: "public-key", id: credId, transports: ["internal"] }], userVerification: "required", timeout: 60000, extensions } });
  } catch (e) { throw new SecurityError(e && e.name === "NotAllowedError" ? "BIO_CANCELLED" : "BIO_FAILED"); }
  if (!r) throw new SecurityError("BIO_FAILED");
  let cd; try { cd = JSON.parse(td.decode(r.response.clientDataJSON)); } catch { throw new SecurityError("BIO_FAILED"); }
  if (cd.type !== "webauthn.get" || cd.challenge !== b64u(challenge) || cd.origin !== location.origin || b64e(r.rawId) !== b64e(credId)) throw new SecurityError("BIO_FAILED");
  return r;
}
async function prfSecret(credId, prfSalt) {
  const r = await assertion(credId, { prf: { eval: { first: prfSalt } } });
  const first = r.getClientExtensionResults?.().prf?.results?.first;
  return first ? new Uint8Array(first) : null;
}

export const bioRegister = (rawSecret, { allowGate = false } = {}) => withWriteLock(async () => {
  need();
  if (!(await bioSupported())) throw new SecurityError("BIO_UNSUPPORTED");
  const { dek } = await guardedUnwrap(rawSecret, true);
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      challenge: rnd(32), rp: { name: "FlousPay" },
      user: { id: rnd(16), name: "flouspay", displayName: "FlousPay" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      timeout: 60000, attestation: "none", extensions: { prf: {} },
    } });
  } catch (e) { throw new SecurityError(e && e.name === "NotAllowedError" ? "BIO_CANCELLED" : "BIO_FAILED"); }
  if (!cred) throw new SecurityError("BIO_FAILED");
  const credId = new Uint8Array(cred.rawId), prfSalt = rnd(32);
  const prfExt = cred.getClientExtensionResults?.().prf;
  // Fix: only attempt PRF assertion if the authenticator explicitly confirmed prf.enabled === true
  const out = prfExt && prfExt.enabled === true ? await prfSecret(credId, prfSalt).catch(() => null) : null;
  let rec;
  if (out) {
    rec = { v: 1, mode: "prf", credId: b64e(credId), prfSalt: b64e(prfSalt), ...(await wrapDek(dek, await hkdfWrapKey(out, "bio"), "bio")) };
  } else if (allowGate) {
    const gateKey = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
    rec = { v: 1, mode: "gate", credId: b64e(credId), gateKey, ...(await wrapDek(dek, gateKey, "bio")) };
  } else throw new SecurityError("BIO_PRF_UNSUPPORTED");
  rec.createdAt = Date.now();
  await kvPut(K_BIO, rec);
  return { mode: rec.mode };
});

export async function bioUnlock() {
  need();
  const rec = await kvRead(K_BIO, null);
  if (!rec) throw new SecurityError("BIO_NOT_REGISTERED");
  const credId = b64d(rec.credId);
  let wrapKey;
  if (rec.mode === "prf") {
    const out = await prfSecret(credId, b64d(rec.prfSalt));
    if (!out) throw new SecurityError("BIO_FAILED");
    wrapKey = await hkdfWrapKey(out, "bio");
  } else { await assertion(credId); wrapKey = rec.gateKey; }
  try { return (sessionKey = await unwrapDek(rec, wrapKey, "bio", false)); }
  catch { throw new SecurityError("BIO_FAILED"); }
}

/* --------------------- legacy v11.1 PIN (4 digits) --------------------- */
export async function hasLegacyPin() { const ui = await kvRead("ui", null); return !!(ui && ui.pin && ui.pin.s && ui.pin.h); }

async function legacyHash(pin, salt, fallback) {
  const d = salt + ":" + pin;
  if (!fallback && subtle) return Array.from(new Uint8Array(await subtle.digest("SHA-256", te.encode(d)))).map((x) => x.toString(16).padStart(2, "0")).join("");
  let h = 5381; for (const c of d) h = ((h << 5) + h + c.charCodeAt(0)) | 0; return "f" + h;
}

export async function verifyLegacyPin(rawPin) {
  const ui = await kvRead("ui", null);
  if (!ui || !ui.pin) throw new SecurityError("NO_LEGACY_PIN");
  const pin = nd(rawPin);
  if (!/^\d{4}$/.test(pin)) throw new SecurityError("BAD_FORMAT");
  await beginAttempt();
  const ok = (await legacyHash(pin, ui.pin.s, String(ui.pin.h).length < 20)) === ui.pin.h;
  if (!ok) { await registerFailure(); throw new SecurityError("BAD_PIN", await getLockoutStatus()); }
  await clearLockout();
  return true;
}

export const upgradeLegacyPin = (legacyPin, newSecret, { scrubLocalStorage = true, iter = KDF_ITERATIONS, onActivated } = {}) => withWriteLock(async () => {
  if (await getRing()) throw new SecurityError("ALREADY_ENABLED");
  checkFormat(newSecret);
  await verifyLegacyPin(legacyPin);
  const dek = await enableLockImpl(newSecret, { iter, onActivated });
  await db.transaction("rw", db.kv, async () => {
    const row = await db.kv.get("ui");
    if (row && row.value) {
      const v = { ...row.value };
      delete v.pin;
      delete v.bioId;
      v.pinMigrated = Date.now();
      await db.kv.put({ key: "ui", value: v });
    }
  });
  if (scrubLocalStorage) {
    try {
      const raw = localStorage.getItem("budget_ui");
      if (raw) { const o = JSON.parse(raw); delete o.pin; delete o.bioId; localStorage.setItem("budget_ui", JSON.stringify(o)); }
    } catch { /* ignore */ }
  }
  return dek;
});
