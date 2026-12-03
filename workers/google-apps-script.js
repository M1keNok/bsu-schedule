/**
 * Google Apps Script Alternative: BSU Dropbox 1-Minute Poller
 * Paste into https://script.google.com -> Project Settings -> Script Properties:
 *   Add GITHUB_TOKEN = <your GitHub PAT>
 * Then Triggers -> Add Trigger -> checkDropboxAndSync -> Time-driven -> Minutes timer -> Every minute.
 */

const REPO = "M1keNok/bsu-schedule";

const DROPBOX_COURSES = {
  "1": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ACkK0WsKu-WA81W7FYHt3YA/1kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=971tfg0i&dl=1",
  "2": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/ANeggPvlbzFonxQ6QxDE0qQ/2kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=funb9d22&dl=1",
  "3": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AOtlH0FGL7cybx5XbUDT2IM/3kurs.doc?rlkey=yp9pp95tget8jo9oct0yppp7n&st=s92322wo&dl=1",
  "4": "https://www.dropbox.com/scl/fo/ltk4mvd0monarv8c9k70a/AA480GB96NvLPj1FCveHNO4/4kurs.docx?rlkey=yp9pp95tget8jo9oct0yppp7n&st=g9bhzpdc&dl=1",
};

function checkDropboxAndSync() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty("GITHUB_TOKEN");
  if (!token) throw new Error("Set GITHUB_TOKEN in Script Properties");

  const ts = Date.now();
  const requests = Object.keys(DROPBOX_COURSES).map((cid) => ({
    url: `${DROPBOX_COURSES[cid]}&_ts=${ts}`,
    method: "get",
    headers: { Range: "bytes=0-0", "Cache-Control": "no-cache" },
    followRedirects: true,
    muteHttpExceptions: true,
  }));

  const responses = UrlFetchApp.fetchAll(requests);
  const sigParts = [];
  Object.keys(DROPBOX_COURSES).forEach((cid, idx) => {
    const res = responses[idx];
    const code = res.getResponseCode();
    if (code === 200 || code === 206) {
      const headers = res.getAllHeaders();
      const etag = String(headers["ETag"] || headers["etag"] || "").replace(/"/g, "").trim();
      const cr = String(headers["Content-Range"] || headers["content-range"] || "");
      const size = cr.includes("/") ? cr.split("/").pop() : String(headers["Content-Length"] || headers["content-length"] || "0");
      sigParts.push(`${cid}:${etag}:${size}`);
    }
  });

  if (sigParts.length < 4) return;
  const currentSig = sigParts.join("|");
  const lastSig = props.getProperty("LAST_DISPATCH_SIG");

  if (currentSig === lastSig) return;

  const ghRes = UrlFetchApp.fetch(`https://api.github.com/repos/${REPO}/dispatches`, {
    method: "post",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
    contentType: "application/json",
    payload: JSON.stringify({ event_type: "sync-schedule" }),
    muteHttpExceptions: true,
  });

  if (ghRes.getResponseCode() === 204) {
    props.setProperty("LAST_DISPATCH_SIG", currentSig);
    Logger.log("Dispatched sync-schedule: " + currentSig);
  } else {
    Logger.log("Dispatch failed: " + ghRes.getResponseCode() + " " + ghRes.getContentText());
  }
}
