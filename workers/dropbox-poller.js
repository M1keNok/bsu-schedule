/**
 * Cloudflare Worker: BSU Geography Schedule Dropbox Poller
 * Checks all 4 course files on Dropbox every 1 minute via Cron Trigger (* * * * *).
 *
 * Auth priority:
 *   1. GitHub App (GITHUB_APP_ID + GITHUB_APP_INSTALLATION_ID + GITHUB_APP_PRIVATE_KEY)
 *   2. Fallback PAT (GITHUB_TOKEN)
 *
 * Optional bindings / secrets:
 *   POLLER_KV          - Cloudflare KV namespace for global state (falls back to caches.default)
 *   TELEGRAM_BOT_TOKEN - Telegram bot token for failure/recovery alerts
 *   ADMIN_CHAT_ID      - Telegram chat ID to receive alerts
 *   GITHUB_REPO        - Optional, defaults to "M1keNok/bsu-schedule"
 */

const DEFAULT_REPO = "M1keNok/bsu-schedule";

const COURSES = {
  "1": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ACkK0WsKu-WA81W7FYHt3YA/1kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=971tfg0i&dl=1",
  "2": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ANeggPvlbzFonxQ6QxDE0qQ/2kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=funb9d22&dl=1",
  "3": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AOtlH0FGL7cybx5XbUDT2IM/3kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=s92322wo&dl=1",
  "4": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AA480GB96NvLPj1FCveHNO4/4kurs.docx?rlkey=yp9pp95tget8jo9oct0yppp7n&st=g9bhzpdc&dl=1",
};

const DEBOUNCE_TTL_SECONDS = 180;
const ALERT_COOLDOWN_SECONDS = 21600; // 6 hours
const HEALTH_TTL_SECONDS = 86400; // 24 hours
const HEALTH_HEARTBEAT_MS = 30 * 60 * 1000; // Refresh steady-state last_health every 30 min (~48 KV writes/day)

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function derLen(n) {
  if (n < 0x80) return [n];
  const out = [];
  let v = n;
  while (v > 0) {
    out.unshift(v & 0xff);
    v >>= 8;
  }
  return [0x80 | out.length, ...out];
}

function pemToPkcs8Der(rawPem) {
  const pem = String(rawPem || "").replace(/\\n/g, "\n").trim();
  const isPkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const cleanB64 = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const keyBytes = base64ToBytes(cleanB64);
  if (!isPkcs1) return keyBytes;

  // Wrap PKCS#1 RSAPrivateKey in PKCS#8 PrivateKeyInfo DER
  const version = [0x02, 0x01, 0x00];
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const privOctHeader = [0x04, ...derLen(keyBytes.length)];
  const bodyLen = version.length + algId.length + privOctHeader.length + keyBytes.length;
  const seqHeader = [0x30, ...derLen(bodyLen)];

  const out = new Uint8Array(seqHeader.length + bodyLen);
  let offset = 0;
  for (const part of [seqHeader, version, algId, privOctHeader, keyBytes]) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function createGitHubAppJwt(appId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const headerB64 = bytesToBase64Url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payloadB64 = bytesToBase64Url(enc.encode(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: String(appId),
  })));
  const signingInput = `${headerB64}.${payloadB64}`;

  const pkcs8Der = pemToPkcs8Der(privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Der.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

function createStateStore(env) {
  const kv = env.POLLER_KV;
  if (kv) {
    return {
      kvBound: true,
      async get(key) {
        try {
          const raw = await kv.get(key);
          if (!raw) return null;
          return JSON.parse(raw);
        } catch (err) {
          console.error("KV get failed:", key, err?.message || err);
          return null;
        }
      },
      async put(key, value, ttlSeconds) {
        try {
          const opts = ttlSeconds ? { expirationTtl: Math.max(60, ttlSeconds) } : undefined;
          await kv.put(key, JSON.stringify(value), opts);
        } catch (err) {
          console.error("KV put failed:", key, err?.message || err);
        }
      },
    };
  }

  const cache = caches.default;
  const toUrl = (key) => `https://dropbox-poller.internal/${encodeURIComponent(key)}`;
  return {
    kvBound: false,
    async get(key) {
      const resp = await cache.match(toUrl(key));
      if (!resp) return null;
      return await resp.json().catch(() => null);
    },
    async put(key, value, ttlSeconds = 300) {
      await cache.put(
        toUrl(key),
        new Response(JSON.stringify(value), {
          headers: {
            "Cache-Control": `max-age=${Math.max(60, ttlSeconds)}`,
            "Content-Type": "application/json",
          },
        })
      );
    },
  };
}

async function getGitHubAuthToken(env, store, forceRefresh = false) {
  if (env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY) {
    if (!forceRefresh) {
      const cached = await store.get("gh_app_token");
      if (cached?.token && cached?.expiresAt && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
        return { token: cached.token, mode: "github-app" };
      }
    }

    const jwt = await createGitHubAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
    const res = await fetch(
      `https://api.github.com/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${jwt}`,
          "Accept": "application/vnd.github+json",
          "User-Agent": "BSU-Schedule-CF-Poller/2.0",
        },
      }
    );
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`GitHub App token exchange failed: ${res.status} ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const expiresAt = data.expires_at ? Date.parse(data.expires_at) : (Date.now() + 55 * 60 * 1000);
    const ttl = Math.max(120, Math.floor((expiresAt - Date.now()) / 1000) - 120);
    await store.put("gh_app_token", { token: data.token, expiresAt }, ttl);
    return { token: data.token, mode: "github-app" };
  }

  if (env.GITHUB_TOKEN) {
    return { token: env.GITHUB_TOKEN, mode: "pat" };
  }

  return { token: null, mode: "none", error: "No GitHub credentials configured (set GitHub App secrets or GITHUB_TOKEN)" };
}

async function fetchDropboxCourseMeta(cid, baseUrl) {
  const ts = Date.now();
  const res = await fetch(`${baseUrl}&_ts=${ts}`, {
    method: "GET",
    redirect: "follow",
    headers: {
      "Range": "bytes=0-0",
      "User-Agent": "BSU-Schedule-CF-Poller/2.0",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    },
  });
  if (!res.ok && res.status !== 206) {
    if (res.body) await res.body.cancel().catch(() => {});
    return { cid, error: `HTTP ${res.status}`, etag: "", size: 0 };
  }
  const cr = res.headers.get("content-range") || "";
  let size = 0;
  if (cr.includes("/")) {
    const parsed = parseInt(cr.split("/").pop(), 10);
    if (!Number.isNaN(parsed)) size = parsed;
  }
  if (!size) {
    const cl = parseInt(res.headers.get("content-length") || "0", 10);
    if (!Number.isNaN(cl)) size = cl;
  }
  const etag = (res.headers.get("etag") || "").replace(/"/g, "").trim();
  if (res.body) await res.body.cancel().catch(() => {});
  return { cid, etag, size };
}

async function fetchSavedState(repo, authToken, onUnauthorized = null) {
  let githubReadWarning = null;
  let tokenToUse = authToken;
  if (tokenToUse) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}/contents/dropbox_state.json`, {
          headers: {
            "Authorization": `Bearer ${tokenToUse}`,
            "Accept": "application/vnd.github.raw+json",
            "User-Agent": "BSU-Schedule-CF-Poller/2.0",
            "Cache-Control": "no-cache",
          },
        });
        if (res.ok) {
          return { state: await res.json(), source: "github-api", githubReadWarning: null };
        }
        if (res.status === 401 && attempt === 0 && onUnauthorized) {
          const freshToken = await onUnauthorized().catch(() => null);
          if (freshToken) {
            tokenToUse = freshToken;
            continue;
          }
        }
        githubReadWarning = `GitHub contents HTTP ${res.status}`;
        break;
      } catch (err) {
        githubReadWarning = `GitHub contents error: ${err?.message || err}`;
        break;
      }
    }
  }

  // Public fallback so Dropbox inspection continues even if GitHub API is degraded
  const fallbackUrls = [
    `https://m1kenok.github.io/bsu-schedule/dropbox_state.json?_ts=${Date.now()}`,
    `https://raw.githubusercontent.com/${repo}/main/dropbox_state.json?_ts=${Date.now()}`,
  ];
  for (const url of fallbackUrls) {
    try {
      const r = await fetch(url, { headers: { "Cache-Control": "no-cache" } });
      if (r.ok) {
        return { state: await r.json(), source: "public-fallback", githubReadWarning };
      }
    } catch {}
  }

  throw new Error(githubReadWarning || "Failed to fetch dropbox_state.json from GitHub and public fallbacks");
}

function computeSignature(coursesMap) {
  return Object.keys(COURSES)
    .sort()
    .map((cid) => `${cid}:${coursesMap[cid]?.etag || ""}:${coursesMap[cid]?.size || 0}`)
    .join("|");
}

async function sendTelegramAlert(env, store, alertKey, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.ADMIN_CHAT_ID) return false;
  const storageKey = `last_alert:${alertKey}`;
  const prev = await store.get(storageKey);
  if (prev?.ts && Date.now() - prev.ts < ALERT_COOLDOWN_SECONDS * 1000) {
    return false;
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.ADMIN_CHAT_ID,
        text,
        disable_web_page_preview: true,
      }),
    });
    if (res.ok) {
      await store.put(storageKey, { ts: Date.now() }, ALERT_COOLDOWN_SECONDS);
      return true;
    }
  } catch (err) {
    console.error("Telegram alert failed:", err?.message || err);
  }
  return false;
}

async function writeHealthIfNeeded(store, prevHealth, out) {
  const prevTs = prevHealth?.checkedAt ? Date.parse(prevHealth.checkedAt) : NaN;
  const stale = !prevHealth || Number.isNaN(prevTs) || (Date.now() - prevTs >= HEALTH_HEARTBEAT_MS);
  const changed = !prevHealth || prevHealth.ok !== out.ok || out.dispatched === true || out.trigger === "http";
  if (stale || changed) {
    await store.put("last_health", out, HEALTH_TTL_SECONDS);
  }
}

async function checkAndDispatch(env, trigger = "cron") {
  const repo = env.GITHUB_REPO || DEFAULT_REPO;
  const store = createStateStore(env);
  const prevHealth = await store.get("last_health");

  let auth;
  try {
    auth = await getGitHubAuthToken(env, store);
  } catch (err) {
    const errMsg = err?.message || String(err);
    const out = { ok: false, trigger, authMode: "error", kvBound: store.kvBound, error: errMsg, checkedAt: new Date().toISOString() };
    await writeHealthIfNeeded(store, prevHealth, out);
    await sendTelegramAlert(env, store, "github-auth", `🚨 BSU Poller: ошибка авторизации GitHub\n${errMsg}`).catch(() => {});
    return out;
  }

  if (!auth.token) {
    const out = { ok: false, trigger, authMode: auth.mode, kvBound: store.kvBound, error: auth.error, checkedAt: new Date().toISOString() };
    await writeHealthIfNeeded(store, prevHealth, out);
    await sendTelegramAlert(env, store, "github-auth", `🚨 BSU Poller: ${auth.error}`).catch(() => {});
    return out;
  }

  try {
    const onUnauthorized = auth.mode === "github-app"
      ? async () => {
          const refreshed = await getGitHubAuthToken(env, store, true);
          if (refreshed?.token) auth.token = refreshed.token;
          return refreshed?.token || null;
        }
      : null;

    const [dropboxEntries, savedResult] = await Promise.all([
      Promise.all(Object.entries(COURSES).map(([cid, url]) => fetchDropboxCourseMeta(cid, url))),
      fetchSavedState(repo, auth.token, onUnauthorized),
    ]);

    const dropboxErrors = dropboxEntries.filter((e) => e.error);
    if (dropboxErrors.length === Object.keys(COURSES).length) {
      const errMsg = `All Dropbox checks failed: ${dropboxErrors.map((e) => `${e.cid}:${e.error}`).join(", ")}`;
      const out = { ok: false, trigger, authMode: auth.mode, kvBound: store.kvBound, error: errMsg, checkedAt: new Date().toISOString() };
      await writeHealthIfNeeded(store, prevHealth, out);
      await sendTelegramAlert(env, store, "dropbox-down", `🚨 BSU Poller: Dropbox недоступен\n${errMsg}`).catch(() => {});
      return out;
    }

    const savedCourses = savedResult.state?.courses || {};
    const currentMap = {};
    const changed = [];

    for (const item of dropboxEntries) {
      if (item.error) continue;
      currentMap[item.cid] = { etag: item.etag, size: item.size };
      const prev = savedCourses[item.cid] || {};
      if (!prev.etag || (item.etag && item.etag !== prev.etag) || (item.size && prev.size && item.size !== prev.size)) {
        changed.push({ cid: item.cid, oldEtag: prev.etag, newEtag: item.etag, oldSize: prev.size, newSize: item.size });
      }
    }

    if (savedResult.githubReadWarning) {
      const prevWarn = await store.get("read_warn_streak");
      const isRecent = prevWarn?.ts && (Date.now() - prevWarn.ts < 5 * 60 * 1000);
      const streak = isRecent ? (prevWarn.count || 0) + 1 : 1;
      await store.put("read_warn_streak", { count: streak, ts: Date.now(), warn: savedResult.githubReadWarning }, 600);
      if (streak >= 3) {
        await sendTelegramAlert(
          env,
          store,
          "github-read-warn",
          `⚠️ BSU Poller: чтение GitHub API сбоит уже ${streak} раз подряд (${savedResult.githubReadWarning}), работает публичный фолбэк.`
        ).catch(() => {});
      }
    }

    if (changed.length === 0) {
      const out = {
        ok: true,
        trigger,
        authMode: auth.mode,
        kvBound: store.kvBound,
        stateSource: savedResult.source,
        changed: [],
        dispatched: false,
        status: "up-to-date",
        checkedAt: new Date().toISOString(),
      };
      await writeHealthIfNeeded(store, prevHealth, out);
      if (prevHealth && prevHealth.ok === false) {
        await sendTelegramAlert(env, store, "recovered", "✅ BSU Poller восстановил работу и успешно проверяет Dropbox.").catch(() => {});
      }
      return out;
    }

    const sig = computeSignature(currentMap);
    const cachedDispatch = await store.get("last_dispatch");
    if (cachedDispatch && cachedDispatch.sig === sig) {
      const out = {
        ok: true,
        trigger,
        authMode: auth.mode,
        kvBound: store.kvBound,
        changed,
        dispatched: false,
        status: "debounced-already-dispatched",
        checkedAt: new Date().toISOString(),
      };
      await writeHealthIfNeeded(store, prevHealth, out);
      return out;
    }

    const dispatchRes = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${auth.token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "BSU-Schedule-CF-Poller/2.0",
      },
      body: JSON.stringify({ event_type: "sync-schedule" }),
    });

    if (dispatchRes.status !== 204) {
      const body = await dispatchRes.text();
      const errMsg = `Dispatch failed: ${dispatchRes.status} ${body.slice(0, 200)}`;
      const out = { ok: false, trigger, authMode: auth.mode, kvBound: store.kvBound, changed, dispatched: false, error: errMsg, checkedAt: new Date().toISOString() };
      await writeHealthIfNeeded(store, prevHealth, out);
      await sendTelegramAlert(env, store, "github-dispatch", `🚨 BSU Poller: не удалось запустить GitHub Actions\n${errMsg}`).catch(() => {});
      return out;
    }

    await store.put("last_dispatch", { sig, ts: Date.now() }, DEBOUNCE_TTL_SECONDS);
    const out = {
      ok: true,
      trigger,
      authMode: auth.mode,
      kvBound: store.kvBound,
      changed,
      dispatched: true,
      status: "dispatched",
      checkedAt: new Date().toISOString(),
    };
    await writeHealthIfNeeded(store, prevHealth, out);
    if (prevHealth && prevHealth.ok === false) {
      await sendTelegramAlert(env, store, "recovered", "✅ BSU Poller восстановил работу и запустил обновление расписания.").catch(() => {});
    }
    return out;
  } catch (err) {
    const errMsg = err?.message || String(err);
    const out = { ok: false, trigger, authMode: auth.mode, kvBound: store.kvBound, error: errMsg, checkedAt: new Date().toISOString() };
    await writeHealthIfNeeded(store, prevHealth, out);
    await sendTelegramAlert(env, store, "unexpected", `🚨 BSU Poller: сбой проверки\n${errMsg}`).catch(() => {});
    return out;
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      checkAndDispatch(env, "cron")
        .then((res) => console.log("BSU Poller result:", JSON.stringify(res)))
        .catch((err) => console.error("BSU Poller error:", err?.message || err))
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      try {
        const store = createStateStore(env);
        const lastRun = await store.get("last_health");
        const authMode = (env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY)
          ? "github-app"
          : (env.GITHUB_TOKEN ? "pat" : "none");
        const ok = lastRun ? Boolean(lastRun.ok) : authMode !== "none";
        return new Response(
          JSON.stringify({
            ok,
            authMode,
            kvBound: store.kvBound,
            repo: env.GITHUB_REPO || DEFAULT_REPO,
            lastRun,
            nowUtc: new Date().toISOString(),
          }, null, 2),
          {
            status: ok ? 200 : 503,
            headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2),
          { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } }
        );
      }
    }

    try {
      const result = await checkAndDispatch(env, "http");
      return new Response(JSON.stringify(result, null, 2), {
        status: result.ok ? 200 : 500,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
};
