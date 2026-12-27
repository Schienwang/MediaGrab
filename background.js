// Detected streams are kept in chrome.storage.session so they survive
// service-worker restarts (an in-memory map is wiped when the worker sleeps).
const KEY = "foundByTab";

async function load() {
  const data = await chrome.storage.session.get(KEY);
  return data[KEY] || {};
}
async function save(found) {
  await chrome.storage.session.set({ [KEY]: found });
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

function classify(d) {
  const path = d.url.split("?")[0].toLowerCase();
  const type = headerValue(d.responseHeaders, "content-type").toLowerCase();
  let host = "";
  try { host = new URL(d.url).hostname.toLowerCase(); } catch (e) {}
  if (
    path.endsWith(".m3u8") || /pull-hls/.test(host) ||
    type.includes("application/vnd.apple.mpegurl") ||
    type.includes("application/x-mpegurl") ||
    type.includes("audio/mpegurl")
  ) {
    return "m3u8";
  }
  if (path.endsWith(".flv") || /pull-flv/.test(host) ||
      type.includes("video/x-flv")) {
    return "flv"; // Kuaishou live stream (recorded, not saved whole)
  }
  if (/\.(mp3|m4a|aac|ogg|opus)$/.test(path) || type.startsWith("audio/")) {
    const len = parseInt(headerValue(d.responseHeaders, "content-length")) || 0;
    if (len && len < 200000) return null;
    return "audio";
  }
  if (path.endsWith(".mp4") || type.startsWith("video/mp4")) {
    // Skip placeholders / previews: use the full size when the server
    // tells us (Content-Range total on a 206, else Content-Length).
    const range = headerValue(d.responseHeaders, "content-range");
    const total = range.includes("/") ? parseInt(range.split("/")[1]) : NaN;
    const len = parseInt(headerValue(d.responseHeaders, "content-length")) || 0;
    const size = Number.isFinite(total) ? total : len;
    // DASH reps (IG ads) are fetched in bytestart ranges; the
    // Content-Range total is the full rep size, but some segment
    // responses report only the chunk. Keep smaller mp4s from
    // Meta CDNs so ad video/audio reps are detected at all.
    const isMetaCdn = /fbcdn\.net|cdninstagram\.com|video\.twimg\.com/.test(d.url);
    if (size && size < (isMetaCdn ? 200000 : 1000000)) return null;
    return "mp4";
  }
  return null;
}

chrome.webRequest.onHeadersReceived.addListener(
  async (d) => {
    if (d.tabId < 0 || d.statusCode >= 400) return;
    const kind = classify(d);
    if (!kind) return;
    const found = await load();
    const tab = found[d.tabId] || { m3u8: [], mp4: [], audio: [], flv: [] };
    if (!tab[kind]) tab[kind] = [];
    const range = headerValue(d.responseHeaders, "content-range");
    const total = range.includes("/") ? parseInt(range.split("/")[1]) : NaN;
    const size = Number.isFinite(total) ? total : (parseInt(headerValue(d.responseHeaders, "content-length")) || 0);
    // Dedupe by canonical URL: same IG file arrives with different
    // bytestart/byteend range params and must count once.
    let canon = d.url;
    try { const x = new URL(d.url); x.searchParams.delete("bytestart"); x.searchParams.delete("byteend"); canon = x.href; } catch (e) {}
    const existing = tab[kind].find((x) => (x.url || x) === canon);
    if (existing) {
      // Refresh time on every segment fetch: recency matching was
      // using first-seen time, so a playing ad looked stale.
      existing.time = Date.now();
      if (size > (existing.size || 0)) existing.size = size;
      found[d.tabId] = tab; await save(found);
    } else {
      tab[kind].push({ url: canon, size, time: Date.now() });
      tab[kind] = tab[kind].slice(-60);
      found[d.tabId] = tab;
      await save(found);
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener(async (id) => {
  const found = await load();
  if (found[id]) {
    delete found[id];
    await save(found);
  }
});

// A fresh page load means the old page's streams no longer apply.
chrome.tabs.onUpdated.addListener(async (id, info) => {
  if (info.status !== "loading" || !info.url) return;
  const found = await load();
  if (found[id]) {
    delete found[id];
    await save(found);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === "getFound") {
    load().then((found) => reply(found[sender.tab.id] || { m3u8: [], mp4: [], audio: [], flv: [] }));
    return true; // async reply
  }
  if (msg.type === "download" && msg.url) {
    let u = msg.url;
    try { const x = new URL(u); x.searchParams.delete("bytestart"); x.searchParams.delete("byteend"); u = x.href; } catch (e) {}
    chrome.downloads.download({ url: u, saveAs: true, filename: msg.filename || undefined });
  }
});

// CORS-free fetch proxy over a long-lived Port, chunked (512KB).
// Only used when content-script direct fetch fails (e.g. syndication
// JSON); large media goes direct. Chunking avoids one giant base64
// sendMessage reply killing/restarting the service worker.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "proxyFetch") return;
  let activeReader = null, portGone = false;
  port.onDisconnect.addListener(() => {
    portGone = true;
    // Content side stopped (deadline/stop/stall): stop pulling
    // the live stream instead of reading until stopAfterMs.
    if (activeReader) activeReader.cancel().catch(() => {});
  });
  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.url) return;
    let ruleId = null;
    let pending = new Uint8Array(0);
    const send = (bytes) => {
      let bin = "";
      for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
      try { port.postMessage({ type: "chunk", base64: btoa(bin) }); } catch (e) {}
    };
    // v56: never lose buffered bytes on error — flush whatever
    // arrived before reporting the failure, so a live recording
    // that drops at 27/30s keeps its partial data.
    const flushPending = () => {
      if (pending.length && !portGone) send(pending);
      pending = new Uint8Array(0);
    };
    try {
      // Douyin/TikTok CDNs 403 without a site Referer; fetch() cannot
      // set it (forbidden header), so a session DNR rule rewrites it
      // for this one host during the proxy fetch.
      // v62: X syndication requires Origin platform.twitter.com;
      // msg.origin overrides the page referer/origin pair.
      const hdrOrigin = msg.origin || (msg.referer ? msg.referer.replace(/\/$/, "") : null);
      const hdrReferer = msg.origin ? msg.origin + "/" : msg.referer;
      if (hdrReferer && chrome.declarativeNetRequest) {
        try {
          ruleId = 900000 + Math.floor(Math.random() * 90000);
          // Never let rule setup hang a live fetch (v60).
          await Promise.race([
            chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [ruleId],
            addRules: [{
              id: ruleId, priority: 1,
              action: { type: "modifyHeaders", requestHeaders: [
                { header: "referer", operation: "set", value: hdrReferer },
                { header: "origin", operation: "set", value: hdrOrigin },
              ] },
              condition: { urlFilter: "||" + new URL(msg.url).hostname + "/", resourceTypes: ["xmlhttprequest", "other"] },
            }],
            }),
            new Promise((_, reject) => setTimeout(
              () => reject(new Error("Referer rule timed out")), 5000)),
          ]);
        } catch (_) { ruleId = null; }
      }
      // Hard deadline (v60): timeoutMs from the content side
      // caps connect AND body read; stopAfterMs is the live
      // recording deadline. Whichever comes first wins, so a
      // hung connection cannot outlive the recording.
      const hardMs = [msg.timeoutMs, msg.stopAfterMs]
        .filter((x) => x !== null && x !== undefined && x >= 0);
      const hardStopAt = hardMs.length
        ? Date.now() + Math.min(...hardMs) : 0;
      const headers = msg.range ? { Range: `bytes=${msg.range.offset}-${msg.range.offset + msg.range.length - 1}` } : undefined;
      const ctrl = new AbortController();
      const connectMs = hardStopAt
        ? Math.max(0, Math.min(45000, hardStopAt - Date.now())) : 45000;
      const timer = setTimeout(() => ctrl.abort(), connectMs);
      let res;
      try {
        res = await Promise.race([
          fetch(msg.url, { headers, signal: ctrl.signal }),
          new Promise((_, reject) => setTimeout(
            () => reject(new Error("Download timed out")), connectMs)),
        ]);
      } finally { clearTimeout(timer); }
      if (!res.ok) { port.postMessage({ type: "error", error: "HTTP " + res.status }); return; }
      const reader = res.body.getReader();
      activeReader = reader;
      const stopAt = hardStopAt;
      // Live streams flush in small chunks so little is buffered
      // (and losable) here when the connection drops.
      const chunkSize = stopAt ? 65536 : 524288;
      let lastData = Date.now(), readPending = null;
      for (;;) {
        if (portGone) break;
        if (stopAt && Date.now() >= stopAt) {
          try { await Promise.race([reader.cancel().catch(() => {}), new Promise((r) => setTimeout(r, 500))]); } catch (e) {}
          break;
        }
        if (stopAt && Date.now() - lastData > 12000) {
          try { await Promise.race([reader.cancel().catch(() => {}), new Promise((r) => setTimeout(r, 500))]); } catch (e) {}
          throw new Error("Live stream dropped (no data for a while)");
        }
        // Race the read against a tick: reader.read() alone can
        // hang past the deadline / forever on a dead connection.
        if (!readPending) readPending = reader.read();
        const r = await Promise.race([
          readPending.then((v) => ({ v }), (e) => ({ e })),
          new Promise((resolve) => setTimeout(() => resolve(null), 500)),
        ]);
        if (!r) continue;
        readPending = null;
        if (r.e) throw r.e;
        const { done, value } = r.v;
        if (done) break;
        lastData = Date.now();
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending); merged.set(value, pending.length);
        pending = merged;
        while (pending.length >= chunkSize) { send(pending.subarray(0, chunkSize)); pending = pending.slice(chunkSize); }
      }
      flushPending();
      const cr = res.headers.get("content-range") || "";
      const tot = cr.includes("/") ? parseInt(cr.split("/")[1]) : NaN;
      try {
        port.postMessage({ type: "done", status: res.status,
          total: Number.isFinite(tot) ? tot : null });
      } catch (e) {}
    } catch (err) {
      flushPending(); // partial live data first, error second
      try { port.postMessage({ type: "error", error: String(err && err.message || err) }); } catch (_) {}
    } finally {
      activeReader = null;
      if (ruleId && chrome.declarativeNetRequest) {
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }
    }
  });
});
