/**
 * Cloudflare Worker: BSU Geography Schedule Dropbox Poller
 * Checks all 4 course files on Dropbox every 1 minute via Cron Trigger (* * * * *).
 * Requires ZERO KV namespaces and ZERO paid plans (fits well inside Cloudflare Free Tier).
 *
 * Environment secrets / vars:
 *   GITHUB_TOKEN  - GitHub PAT with Actions / Contents write access (set via Cloudflare Secret)
 *   GITHUB_REPO   - Optional, defaults to "M1keNok/bsu-schedule"
 */

const DEFAULT_REPO = "M1keNok/bsu-schedule";

const COURSES = {
  "1": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ACkK0WsKu-WA81W7FYHt3YA/1kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=971tfg0i&dl=1",
  "2": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ANeggPvlbzFonxQ6QxDE0qQ/2kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=funb9d22&dl=1",
  "3": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AOtlH0FGL7cybx5XbUDT2IM/3kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=s92322wo&dl=1",
  "4": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AA480GB96NvLPj1FCveHNO4/4kurs.docx?rlkey=yp9pp95tget8jo9oct0yppp7n&st=g9bhzpdc&dl=1",
};

const DEBOUNCE_CACHE_URL = "https://dropbox-poller.internal/last-dispatch";
const DEBOUNCE_TTL_SECONDS = 180;

async function fetchDropboxCourseMeta(cid, baseUrl) {
  const ts = Date.now();
  const res = await fetch(`${baseUrl}&_ts=${ts}`, {
    method: "GET",
    redirect: "follow",
    headers: {
      "Range": "bytes=0-0",
      "User-Agent": "BSU-Schedule-CF-Poller/1.0",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    },
  });
  if (!res.ok && res.status !== 206) {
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

async function fetchSavedGitHubState(repo, token) {
  const url = `https://api.github.com/repos/${repo}/contents/dropbox_state.json`;
  const res = await fetch(url, {
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/vnd.github.raw+json",
      "User-Agent": "BSU-Schedule-CF-Poller/1.0",
      "Cache-Control": "no-cache",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub contents error: ${res.status}`);
  }
  return await res.json();
}

function computeSignature(coursesMap) {
  return Object.keys(COURSES)
    .sort()
    .map((cid) => `${cid}:${coursesMap[cid]?.etag || ""}:${coursesMap[cid]?.size || 0}`)
    .join("|");
}

async function checkAndDispatch(env) {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPO || DEFAULT_REPO;
  if (!token) {
    return { ok: false, error: "GITHUB_TOKEN secret is not configured" };
  }

  const [dropboxEntries, savedState] = await Promise.all([
    Promise.all(Object.entries(COURSES).map(([cid, url]) => fetchDropboxCourseMeta(cid, url))),
    fetchSavedGitHubState(repo, token),
  ]);

  const savedCourses = savedState?.courses || {};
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

  if (changed.length === 0) {
    return { ok: true, changed: [], dispatched: false, status: "up-to-date" };
  }

  const sig = computeSignature(currentMap);
  const cache = caches.default;
  const cachedResp = await cache.match(DEBOUNCE_CACHE_URL);
  if (cachedResp) {
    const cachedData = await cachedResp.json().catch(() => null);
    if (cachedData && cachedData.sig === sig) {
      return { ok: true, changed, dispatched: false, status: "debounced-already-dispatched" };
    }
  }

  const dispatchRes = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "BSU-Schedule-CF-Poller/1.0",
    },
    body: JSON.stringify({ event_type: "sync-schedule" }),
  });

  if (dispatchRes.status !== 204) {
    const body = await dispatchRes.text();
    return { ok: false, changed, dispatched: false, error: `Dispatch failed: ${dispatchRes.status} ${body}` };
  }

  await cache.put(
    DEBOUNCE_CACHE_URL,
    new Response(JSON.stringify({ sig, ts: Date.now() }), {
      headers: { "Cache-Control": `max-age=${DEBOUNCE_TTL_SECONDS}`, "Content-Type": "application/json" },
    })
  );

  return { ok: true, changed, dispatched: true, status: "dispatched" };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      checkAndDispatch(env)
        .then((res) => console.log("BSU Poller result:", JSON.stringify(res)))
        .catch((err) => console.error("BSU Poller error:", err?.message || err))
    );
  },

  async fetch(request, env) {
    try {
      const result = await checkAndDispatch(env);
      return new Response(JSON.stringify(result, null, 2), {
        status: result.ok ? 200 : 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
};
