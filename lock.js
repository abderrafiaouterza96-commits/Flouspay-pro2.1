// FlousPay v12.0 — lock.js
// UI & session lock controller bridging crypto.js + store.js with the lock overlay, legacy upgrade flow,
// mandatory Recovery Key setup/verification modal, WebAuthn biometrics, and background auto-lock.
import {
  PIN_LENGTH, SecurityError, isLockEnabled, isUnlocked, lockSession, unlockWithPin,
  changeSecret, getLockoutStatus, createRecoveryKey, hasRecoveryKey, isRecoveryVerified,
  verifyRecoveryKey, recoverWithKey, bioSupported, bioStatus, bioRegister, bioRemove, bioUnlock,
  hasLegacyPin, hasLegacyPin as _hasLegacy, nd, isValidSecret,
} from "./crypto.js";
import { activateVaultLock, upgradeLegacyVaultPin, deactivateVaultLock } from "./store.js";

const DEFAULT_AUTOLOCK_MS = 60000;
let pinBuffer = "";
let usePasswordMode = false;
let hiddenAt = 0;
let lockoutTimer = null;
let autoLockTimer = null;
let onUnlockedCallback = null;
let tFn = (k) => k;
let toastFn = (m) => console.log(m);

const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

export function formatRemainingMs(ms) {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s >= 60) {
    const m = Math.floor(s / 60), rem = s % 60;
    return `${m}m ${rem}s`;
  }
  return `${s}s`;
}

function renderDots() {
  const el = $("lkD");
  if (!el) return;
  el.innerHTML = Array.from({ length: PIN_LENGTH }, (_, i) => `<i class="${i < pinBuffer.length ? "on" : ""}"></i>`).join("");
}

function updateModeUi() {
  const pwBox = $("lkPwWrap"), kp = $("kp"), dots = $("lkD"), modeBtn = $("lkModeBtn");
  if (!pwBox || !kp || !dots || !modeBtn) return;
  pwBox.hidden = !usePasswordMode;
  kp.hidden = usePasswordMode;
  dots.hidden = usePasswordMode;
  modeBtn.textContent = tFn(usePasswordMode ? "usePinPad" : "usePassword");
  if (usePasswordMode && $("lkPw")) {
    $("lkPw").value = "";
    $("lkPw").focus();
  }
}

function clearLockoutTimer() {
  if (lockoutTimer) { clearInterval(lockoutTimer); lockoutTimer = null; }
}

async function refreshLockoutBanner() {
  clearLockoutTimer();
  const st = await getLockoutStatus().catch(() => ({ locked: false, remainingMs: 0 }));
  const msg = $("lkM");
  if (!st.locked || !msg) return false;
  const tick = async () => {
    const cur = await getLockoutStatus().catch(() => ({ locked: false, remainingMs: 0 }));
    if (!cur.locked) {
      clearLockoutTimer();
      if ($("lkM")) $("lkM").textContent = "";
      return;
    }
    if ($("lkM")) $("lkM").textContent = tFn("pinWait").replace("#", formatRemainingMs(cur.remainingMs));
  };
  await tick();
  lockoutTimer = setInterval(tick, 1000);
  lockoutTimer?.unref?.();
  return true;
}

export async function showLockScreen({ tryBio = true } = {}) {
  const overlay = $("lock");
  if (!overlay) return;
  document.body.classList.add("locked");
  overlay.hidden = false;
  pinBuffer = "";
  renderDots();
  updateModeUi();
  if ($("lkM")) $("lkM").textContent = "";

  const blocked = await refreshLockoutBanner();
  const [sup, bst] = await Promise.all([bioSupported(), bioStatus()]);
  const bioBtn = $("lkB");
  if (bioBtn) {
    const showBio = !!(sup && bst.registered);
    bioBtn.hidden = !showBio;
    if (showBio && tryBio && !blocked) {
      tryBioUnlock().catch(() => {});
    }
  }
}

export function hideLockScreen() {
  clearLockoutTimer();
  const overlay = $("lock");
  if (overlay) overlay.hidden = true;
  document.body.classList.remove("locked");
  pinBuffer = "";
  if ($("lkPw")) $("lkPw").value = "";
  renderDots();
}

async function handleUnlockSuccess() {
  hideLockScreen();
  if (typeof onUnlockedCallback === "function") await onUnlockedCallback();
}

async function attemptSecretUnlock(secret) {
  const msg = $("lkM"), dots = $("lkD");
  try {
    await unlockWithPin(secret);
    await handleUnlockSuccess();
    return true;
  } catch (e) {
    pinBuffer = "";
    renderDots();
    if ($("lkPw")) $("lkPw").value = "";
    if (dots) {
      dots.classList.add("shake");
      setTimeout(() => dots.classList.remove("shake"), 350);
    }
    if (e instanceof SecurityError && e.code === "LOCKED") {
      await refreshLockoutBanner();
    } else if (e instanceof SecurityError && e.code === "BAD_PIN") {
      if (e.locked) await refreshLockoutBanner();
      else if (msg) msg.textContent = tFn("pinWrong");
    } else if (e instanceof SecurityError && e.code === "BAD_FORMAT") {
      if (msg) msg.textContent = tFn("pinBad");
    } else if (msg) {
      msg.textContent = tFn("pinWrong");
    }
    return false;
  }
}

export async function tryBioUnlock() {
  const overlay = $("lock");
  if (!overlay || overlay.hidden) return false;
  try {
    await bioUnlock();
    await handleUnlockSuccess();
    return true;
  } catch (e) {
    if (e && e.code !== "BIO_CANCELLED" && $("lkM")) {
      $("lkM").textContent = tFn("bioErr");
    }
    return false;
  }
}

/** Shows the mandatory Recovery Key creation & verification dialog after enabling lock or migrating. */
export async function promptRecoverySetup(rawSecret) {
  const d = $("dRec");
  if (!d) return false;
  const rk = await createRecoveryKey(rawSecret);
  if ($("recKeyBox")) $("recKeyBox").textContent = rk;
  if ($("recVerifyWrap")) $("recVerifyWrap").hidden = true;
  if ($("recVerifyIn")) $("recVerifyIn").value = "";
  if ($("recErr")) $("recErr").textContent = "";
  d.showModal();

  return new Promise((resolve) => {
    const copyBtn = $("recCopyBtn"), savedBtn = $("recSavedBtn"), confirmBtn = $("recVerifyBtn");
    if (copyBtn) copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(rk); toastFn(tFn("recCopied")); } catch { toastFn(rk); }
    };
    if (savedBtn) savedBtn.onclick = () => {
      if ($("recVerifyWrap")) $("recVerifyWrap").hidden = false;
      if ($("recVerifyIn")) $("recVerifyIn").focus();
    };
    if (confirmBtn) confirmBtn.onclick = async () => {
      try {
        await verifyRecoveryKey($("recVerifyIn")?.value || "");
        d.close();
        toastFn(tFn("recVerified"));
        resolve(true);
      } catch {
        if ($("recErr")) $("recErr").textContent = tFn("pinWrong");
      }
    };
  });
}

/** Handles legacy v11.1 4-digit PIN upgrade modal cleanly on startup if needed. */
export async function maybeUpgradeLegacyPin() {
  if ((await isLockEnabled()) || !(await _hasLegacy())) return false;
  const d = $("dLegacyPin");
  if (!d) return false;
  if ($("legErr")) $("legErr").textContent = "";
  if ($("legOld")) $("legOld").value = "";
  if ($("legNew")) $("legNew").value = "";
  if ($("legCfm")) $("legCfm").value = "";
  d.showModal();

  return new Promise((resolve) => {
    const form = $("fLegacyPin");
    if (!form) return resolve(false);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const oldP = nd($("legOld")?.value || "");
      const s1 = nd($("legNew")?.value || "");
      const s2 = nd($("legCfm")?.value || "");
      if (!isValidSecret(s1)) { if ($("legErr")) $("legErr").textContent = tFn("pinBad"); return; }
      if (s1 !== s2) { if ($("legErr")) $("legErr").textContent = tFn("pinMis"); return; }
      try {
        await upgradeLegacyVaultPin(oldP, s1);
        d.close();
        toastFn(tFn("pinSet"));
        await promptRecoverySetup(s1);
        resolve(true);
      } catch (err) {
        if ($("legErr")) {
          $("legErr").textContent = err?.code === "LOCKED"
            ? tFn("pinWait").replace("#", formatRemainingMs(err.remainingMs || 30000))
            : tFn("pinWrong");
        }
      }
    };
  });
}

/** Initializes lock listeners and enforces the gate if a local lock is already active. */
export async function initLock({ t, toast, onUnlocked } = {}) {
  if (typeof t === "function") tFn = t;
  if (typeof toast === "function") toastFn = toast;
  onUnlockedCallback = onUnlocked || null;

  const kp = $("kp"), pwForm = $("fLkPw"), modeBtn = $("lkModeBtn"), bioBtn = $("lkB"), forgotBtn = $("lkF");
  if (kp && !kp.dataset.wired) {
    kp.dataset.wired = "1";
    kp.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-k]");
      if (!btn) return;
      const k = btn.dataset.k;
      const st = await getLockoutStatus().catch(() => ({ locked: false }));
      if (st.locked) { await refreshLockoutBanner(); return; }
      if (k === "b") pinBuffer = pinBuffer.slice(0, -1);
      else if (pinBuffer.length < PIN_LENGTH) pinBuffer += k;
      renderDots();
      if (pinBuffer.length === PIN_LENGTH) {
        const candidate = pinBuffer;
        await attemptSecretUnlock(candidate);
      }
    });
  }

  if (pwForm && !pwForm.dataset.wired) {
    pwForm.dataset.wired = "1";
    pwForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      await attemptSecretUnlock($("lkPw")?.value || "");
    });
  }

  if (modeBtn && !modeBtn.dataset.wired) {
    modeBtn.dataset.wired = "1";
    modeBtn.addEventListener("click", () => {
      usePasswordMode = !usePasswordMode;
      updateModeUi();
    });
  }

  if (bioBtn && !bioBtn.dataset.wired) {
    bioBtn.dataset.wired = "1";
    bioBtn.addEventListener("click", () => tryBioUnlock());
  }

  if (forgotBtn && !forgotBtn.dataset.wired) {
    forgotBtn.dataset.wired = "1";
    forgotBtn.addEventListener("click", () => openRecoveryUnlockDialog());
  }

  if (typeof document !== "undefined" && !document.body.dataset.lockVisWired) {
    document.body.dataset.lockVisWired = "1";
    document.addEventListener("visibilitychange", async () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if ((await isLockEnabled()) && isUnlocked() && hiddenAt && Date.now() - hiddenAt > DEFAULT_AUTOLOCK_MS) {
        lockSession();
        await showLockScreen({ tryBio: true });
      }
      hiddenAt = 0;
    });
    const bumpIdle = () => {
      if (autoLockTimer) clearTimeout(autoLockTimer);
      autoLockTimer = setTimeout(async () => {
        if ((await isLockEnabled()) && isUnlocked()) {
          lockSession();
          await showLockScreen({ tryBio: false });
        }
      }, 10 * 60000);
      autoLockTimer?.unref?.();
    };
    ["pointerdown", "keydown"].forEach((ev) => document.addEventListener(ev, bumpIdle, { passive: true }));
    bumpIdle();
  }

  if (await isLockEnabled()) {
    if (!isUnlocked()) {
      await showLockScreen({ tryBio: true });
      return { locked: true };
    }
    return { locked: false };
  }

  if (await hasLegacyPin()) {
    await maybeUpgradeLegacyPin();
    return { locked: (await isLockEnabled()) && !isUnlocked() };
  }

  return { locked: false };
}

export function openRecoveryUnlockDialog() {
  const d = $("dRecover");
  if (!d) return;
  if ($("recUKey")) $("recUKey").value = "";
  if ($("recUNew")) $("recUNew").value = "";
  if ($("recUCfm")) $("recUCfm").value = "";
  if ($("recUErr")) $("recUErr").textContent = "";
  d.showModal();
  const form = $("fRecover");
  if (form && !form.dataset.wired) {
    form.dataset.wired = "1";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const rk = ($("recUKey")?.value || "").trim();
      const s1 = nd($("recUNew")?.value || "");
      const s2 = nd($("recUCfm")?.value || "");
      if (!isValidSecret(s1)) { if ($("recUErr")) $("recUErr").textContent = tFn("pinBad"); return; }
      if (s1 !== s2) { if ($("recUErr")) $("recUErr").textContent = tFn("pinMis"); return; }
      try {
        await recoverWithKey(rk, s1);
        d.close();
        toastFn(tFn("pinSet"));
        await handleUnlockSuccess();
      } catch {
        if ($("recUErr")) $("recUErr").textContent = tFn("pinWrong");
      }
    });
  }
  const closeBtn = $("recUX");
  if (closeBtn && !closeBtn.dataset.wired) {
    closeBtn.dataset.wired = "1";
    closeBtn.addEventListener("click", () => d.close());
  }
}

export async function getSecurityPanelState() {
  const [lockedOn, recHas, recVerified, bioSup, bioSt] = await Promise.all([
    isLockEnabled(), hasRecoveryKey(), isRecoveryVerified(), bioSupported(), bioStatus(),
  ]);
  return { lockedOn, recHas, recVerified, bioSup, bioSt };
}

export {
  activateVaultLock,
  deactivateVaultLock,
  changeSecret,
  bioRegister,
  bioRemove,
  createRecoveryKey,
  verifyRecoveryKey,
};
