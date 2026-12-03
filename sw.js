// FlousPay v12.0 Service Worker — 100% cold offline boot with vendored Dexie and strict local asset precache.
const VERSION = "flouspay-v12.0-r1";
const NET_TIMEOUT_MS = 4000;
const CDN_TIMEOUT_MS = 10000;
const CORE = VERSION + "-core";
const CDN = VERSION + "-cdn";

const LOCAL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.json",
  "./privacy.html",
  "./icon-192.png",
  "./icon-512.png",
  "./locales.json",
  "./vendor/dexie.min.mjs",
  "./constants.js",
  "./db.js",
  "./crypto.js",
  "./migrate.js",
  "./store.js",
  "./finance.js",
  "./voice.js",
  "./lock.js",
  "./sync.js",
  "./app.js",
  "./step1-check.html",
  "./ui/i18n.js",
  "./ui/charts.js",
  "./ui/modals.js",
  "./ui/accounts.js",
  "./ui/dashboard.js",
  "./ui/debts.js",
  "./ui/fixed.js",
  "./ui/goals.js",
  "./ui/calendar.js",
  "./ui/conflicts.js",
  "./ui/settings.js",
  "./ui/report.js",
  "./ui/onboarding.js",
];

// Best-effort precache of optional remote Firebase ESM SDK modules (app still runs offline if CDN fails).
const CDN_ASSETS = [
  "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js",
  "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js",
  "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js",
  "https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js",
];
const CDN_HOSTS = ["www.gstatic.com"];

function fetchWithTimeout(req, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(req, { signal: ctl.signal }).finally(() => clearTimeout(t));
}

async function precacheStrict(name, urls) {
  const cache = await caches.open(name);
  // Fail install if any critical same-origin asset fails so stale partial installs cannot occur
  await Promise.all(
    urls.map(async (u) => {
      const res = await fetch(new Request(u, { cache: "reload" }));
      if (!res || !res.ok) throw new Error(`precache failed for ${u}: ${res ? res.status : "no response"}`);
      await cache.put(u, res);
    })
  );
}

async function precacheOptional(name, urls) {
  const cache = await caches.open(name);
  await Promise.all(
    urls.map((u) =>
      cache.add(new Request(u, { mode: "cors" })).catch((e) => console.warn("[sw] optional CDN precache miss", u, e))
    )
  );
}

self.addEventListener("install", (e) => {
  e.waitUntil(
    Promise.all([precacheStrict(CORE, LOCAL_ASSETS), precacheOptional(CDN, CDN_ASSETS)])
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CORE && k !== CDN).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Firebase versioned CDN scripts: cache-first when present
  if (url.origin !== self.location.origin) {
    if (!CDN_HOSTS.includes(url.hostname)) return;
    e.respondWith(
      caches.open(CDN).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetchWithTimeout(req, CDN_TIMEOUT_MS);
        if (res && (res.ok || res.type === "opaque")) c.put(req, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  // Same-origin app assets: network-first with timeout -> cache fallback -> app shell for navigation
  e.respondWith(
    fetchWithTimeout(req, NET_TIMEOUT_MS)
      .then((res) => {
        if (res && res.ok && res.type === "basic") {
          caches.open(CORE).then((c) => c.put(req, res.clone())).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: true }).then(
          (hit) => hit || (req.mode === "navigate" ? caches.match("./index.html") : Response.error())
        )
      )
  );
});
