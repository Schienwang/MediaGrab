// MAIN-world harvester for Instagram / Threads / TikTok / Douyin / Weibo / Facebook / X / Pinterest
// (own implementation).
// Approach (learned from a reference tool's ins module): the page's own GraphQL
// responses carry each post's `code` (shortcode) together with its
// `video_versions` renditions. Intercepting those responses lets us map
// shortcode -> renditions, so a click on one feed video downloads that
// post's video instead of listing every mp4 seen on the page.
// Runs at document_start in the page world; posts findings to the
// isolated content script via window.postMessage.
(() => {
  "use strict";
  if (window.__vdHarvest) return;
  window.__vdHarvest = true;


  function posterStemH(u) {
    try { return (new URL(u).pathname.split("/").pop() || "").replace(/\.[a-z0-9]+$/i, ""); }
    catch (_) { return ""; }
  }
  // IG ad media often has only a DASH manifest (separate video +
  // audio reps); parse BaseURLs so content can mux them.
  function codecOfH(str) {
    // video_versions carry no codec field; the CDN URL hides it in
    // the base64 efg param (JSON vencode_tag, e.g. …_vp9_…).
    let extra = "";
    const m = String(str || "").match(/[?&]efg=([^&]+)/);
    if (m) {
      try {
        let b64 = decodeURIComponent(m[1]).replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4) b64 += "=";
        extra = String(JSON.parse(atob(b64)).vencode_tag || "");
      } catch (_) {}
    }
    const t = (String(str || "") + " " + extra).toLowerCase();
    if (/vp09|(?:^|[^a-z0-9])vp9(?:[^a-z0-9]|$)/.test(t)) return "vp9";
    if (/av01|(?:^|[^a-z0-9])av1(?:[^a-z0-9]|$)/.test(t)) return "av1";
    if (/hvc1|hev1|(?:^|[^a-z0-9])(?:hevc|h265|h\.265)(?:[^a-z0-9]|$)/.test(t)) return "hevc";
    if (/avc1|avc3|(?:^|[^a-z0-9])(?:avc|h264|h\.264)(?:[^a-z0-9]|$)/.test(t)) return "h264";
    return null;
  }
  function dashRenditions(xml, poster) {
    const out = []; let audio = null;
    if (typeof xml !== "string" || !xml.includes("MPD")) return out;
    for (const set of xml.split(/<AdaptationSet[\s>]/).slice(1)) {
      const setHead = set.slice(0, set.indexOf(">"));
      const setMime = (setHead.match(/mimeType="([^"]+)"/) || [])[1] || "";
      const setCodecs = (setHead.match(/codecs="([^"]+)"/) || [])[1] || "";
      for (const rep of set.split(/<Representation[\s>]/).slice(1)) {
        const head = rep.slice(0, rep.indexOf(">"));
        const mime = (head.match(/mimeType="([^"]+)"/) || [])[1] || setMime;
        const base = rep.match(/<BaseURL>([^<]+)<\/BaseURL>/);
        if (!base) continue;
        const url = base[1].replace(/&amp;/g, "&").trim();
        if (!url.startsWith("http")) continue;
        const bandwidth = Number((head.match(/bandwidth="(\d+)"/) || [])[1]) || 0;
        if (mime.startsWith("audio")) {
          if (!audio || bandwidth > audio.bandwidth) audio = { url, bandwidth };
        } else if (mime.startsWith("video")) {
          out.push({ url, bandwidth, poster,
            codec: codecOfH((head.match(/codecs="([^"]+)"/) || [])[1] || setCodecs || url),
            width: Number((head.match(/width="(\d+)"/) || [])[1]) || 0,
            height: Number((head.match(/height="(\d+)"/) || [])[1]) || 0 });
        }
      }
    }
    for (const r of out) r.audioUrl = audio ? audio.url : null;
    const rank = (c) => (c === "h264" ? 0 : !c ? 1 : 2);
    return out.sort((a, b) => (rank(a.codec) - rank(b.codec)) ||
      (b.height - a.height) || (b.bandwidth - a.bandwidth));
  }

  function collect(obj, out, depth, inherited) {
    if (!obj || typeof obj !== "object" || depth > 24 || out.length > 400) return;
    if (Array.isArray(obj)) {
      for (const item of obj) collect(item, out, depth + 1, inherited);
      return;
    }
    const ownCode = obj.code || obj.shortcode || null;
    const code = ownCode || (inherited && inherited.code);
    const pk = obj.pk || obj.id || obj.media_id || obj.video_id || null; // no pk inheritance (carousel overwrite)
    const duration = Number(obj.video_duration || obj.duration ||
      obj.video_duration_in_sec || obj.duration_in_sec || 0) ||
      (inherited && inherited.duration) || 0;
    // Carousel children have no code of their own: tagging them with
    // the parent code alone made each overwrite the previous in the
    // content script's map (every click got the last video). Carry
    // the 1-based child index (matches ?img_index=) and poster URL.
    const index = ownCode ? null : (inherited && inherited.index) || null;
    const cands = obj.image_versions2 && obj.image_versions2.candidates;
    const poster = (Array.isArray(cands) && cands[0] && cands[0].url) ||
      obj.thumbnail_url || obj.display_url || obj.thumbnail_src ||
      obj.image_url || obj.poster_url || (inherited && inherited.poster) || null;
    const posterStems = [];
    if (Array.isArray(cands)) for (const cd of cands) {
      const s = cd && posterStemH(cd.url || "");
      if (s && s.length >= 6 && !posterStems.includes(s)) posterStems.push(s);
    }
    { const s = posterStemH(poster || "");
      if (s && s.length >= 6 && !posterStems.includes(s)) posterStems.push(s); }
    // Photo media (single or carousel child): largest
    // image_versions2 candidate is the original-ish rendition.
    // Video covers (media_type 2) are not post images.
    const isPhoto = obj.media_type === 1 ||
      (!obj.video_versions && !obj.video_dash_manifest && Array.isArray(cands) && cands.length);
    if (isPhoto && Array.isArray(cands) && cands.length) {
      const best = cands.filter((c) => c && typeof c.url === "string")
        .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
      if (best) out.push({ code: code || null, pk: pk ? String(pk) : null, index,
        images: [{ url: best.url, width: best.width || 0, height: best.height || 0 }] });
    }
    const versions = obj.video_versions;
    let renditions = [];
    if (Array.isArray(versions) && versions.length) {
      renditions = versions
        .filter((v) => v && typeof v.url === "string")
        .map((v) => ({ url: v.url, width: v.width || 0, height: v.height || 0, poster,
          codec: codecOfH(v.codec || v.codecs || v.video_codec || v.url),
          posterStems, duration, bandwidth: v.bandwidth || v.bitrate || 0 }));
    }
    const dashXml = [obj.video_dash_manifest, obj.dash_manifest, obj.dashManifest]
      .find((s) => typeof s === "string" && s.includes("MPD"));
    if (dashXml) {
      for (const dv of dashRenditions(dashXml, poster)) {
        dv.posterStems = posterStems; dv.duration = duration;
        if (!renditions.some((r) => r.url.split("?")[0] === dv.url.split("?")[0])) renditions.push(dv);
      }
    }
    if (renditions.length) {
      out.push({ code: code || null, pk: pk ? String(pk) : null, index, renditions });
      // Sponsored/ad media without code/pk: key by ad id / poster
      // stem so the clicked article matches by its cover image.
      const adId = obj.ad_id || obj.adid || (obj.sponsored_data && obj.sponsored_data.ad_id) ||
        (obj.injected && obj.injected.ad_id) || (inherited && inherited.adId) || null;
      if (adId) out.push({ key: "ad:" + adId, renditions });
      for (const stem of posterStems) out.push({ key: "poster:" + stem, renditions });
    }
    if (Array.isArray(obj.display_resources) && obj.display_resources.length && !obj.video_versions) {
      const best = obj.display_resources.filter((c) => c && typeof c.src === "string")
        .sort((a, b) => (b.config_width || 0) - (a.config_width || 0))[0];
      if (best) out.push({ code: code || null, pk: pk ? String(pk) : null, index,
        images: [{ url: best.src, width: best.config_width || 0, height: best.config_height || 0 }] });
    }
    const adIdDown = obj.ad_id || obj.adid ||
      (obj.sponsored_data && obj.sponsored_data.ad_id) ||
      (obj.injected && obj.injected.ad_id) || (inherited && inherited.adId) || null;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && v.length > 40 && v.length < 4000000 &&
          (v.includes("video_versions") || v.includes("MPD")) &&
          (v.trimStart().startsWith("{") || v.trimStart().startsWith("["))) {
        try { collect(JSON.parse(v), out, depth + 1, { code, pk: null, index, poster, duration, adId: adIdDown }); } catch (_) {}
      } else if (k === "carousel_media" && Array.isArray(v)) {
        v.forEach((child, i) => collect(child, out, depth + 1, { code, pk: null, index: i + 1, poster: null, duration: 0 }));
      } else {
        collect(v, out, depth + 1, { code, pk: null, index, poster, duration, adId: adIdDown });
      }
    }
  }


  // TikTok / Douyin: API responses (item_list, aweme detail, ...) carry
  // itemStruct/aweme objects whose video.playAddr + bitrateInfo are the
  // muxed, watermark-free renditions; downloadAddr is watermarked.
  // Format "dash" / /media-video-hvc1/ URLs are video-only.
  function ttUrls(addr) {
    if (!addr) return [];
    if (typeof addr === "string") return addr.startsWith("http") ? [addr] : [];
    if (Array.isArray(addr)) return addr.flatMap(ttUrls);
    if (typeof addr === "object") {
      for (const k of ["UrlList", "urlList", "url_list", "MainUrl", "mainUrl", "url", "Url"]) {
        if (addr[k]) { const u = ttUrls(addr[k]); if (u.length) return u; }
      }
    }
    return [];
  }
  function ttRenditions(video) {
    const out = [];
    const push = (urls, bitrate, width, height, sound, watermark, h265, gear) => {
      const list = (Array.isArray(urls) ? urls : [urls]).filter(
        (u) => u && u.startsWith("http") && !/^https:\/\/(www\.)?(tiktok|douyin)\.com\//.test(u));
      if (list.length) out.push({ url: list[0], urls: list, bitrate: bitrate || 0,
        width: width || 0, height: height || 0, sound, watermark: !!watermark, h265: !!h265, gear: gear || "" });
    };
    for (const b of video.bitrateInfo || video.bit_rate || []) {
      const addr = b.PlayAddr || b.playAddr || b.play_addr;
      const urls = ttUrls(addr);
      const dash = String(b.Format || b.format || "").toLowerCase() === "dash" ||
        /\/media-video(-hvc1)?\/?/i.test(urls[0] || "");
      push(urls, b.Bitrate || b.bitrate || b.bit_rate,
        (addr && (addr.Width || addr.width)) || b.width,
        (addr && (addr.Height || addr.height)) || b.height,
        !dash, false, b.is_h265 || /hvc1|265/.test(String(b.gear_name || "")), b.gear_name || "");
    }
    for (const key of ["playAddr", "play_addr", "play_addr_h264", "play_addr_265"]) {
      const urls = ttUrls(video[key]);
      push(urls, typeof video.bitrate === "number" ? video.bitrate : 0, video.width, video.height,
        !/\/media-video(-hvc1)?\/?/i.test(urls[0] || ""), false, key.endsWith("265"));
    }
    push(ttUrls(video.downloadAddr || video.download_addr), typeof video.bitrate === "number" ? video.bitrate : 0,
      video.width, video.height, true, true, false);
    const byKey = new Map();
    for (const r of out) {
      const key = r.height + "|" + r.sound + "|" + r.watermark;
      const prev = byKey.get(key);
      if (!prev) { byKey.set(key, r); continue; }
      const better = (r.bitrate > prev.bitrate && !(r.h265 && !prev.h265 && r.bitrate < prev.bitrate * 1.5)) ||
        (prev.h265 && !r.h265 && r.bitrate >= prev.bitrate * 0.6);
      const keep = better ? r : prev, drop = better ? prev : r;
      keep.urls = [...new Set([...keep.urls, ...drop.urls])];
      keep.url = keep.urls[0];
      byKey.set(key, keep);
    }
    return [...byKey.values()].sort((a, b) =>
      (a.watermark - b.watermark) || (b.sound - a.sound) || (b.height - a.height) || (b.bitrate - a.bitrate));
  }
  // Photo posts: TikTok imagePost.images[].imageURL.urlList,
  // Douyin 图文 images[].url_list. Grid cards for these get the
  // image button only (v53).
  function ttImages(item) {
    const out = [];
    const seen = new Set();
    const push = (addr, width, height) => {
      const urls = ttUrls(addr).filter(
        (u) => !/^https:\/\/(www\.)?(tiktok|douyin)\.com\//.test(u));
      if (!urls.length || seen.has(urls[0])) return;
      seen.add(urls[0]);
      out.push({ url: urls[0], fallback: urls[1] || urls[0],
        width: width || 0, height: height || 0 });
    };
    const ip = item && item.imagePost;
    if (ip && Array.isArray(ip.images)) {
      for (const im of ip.images) {
        if (im) push(im.imageURL || im.imageUrl || im,
          im.imageWidth || im.width, im.imageHeight || im.height);
      }
    }
    if (!out.length && item && item.aweme_id && Array.isArray(item.images)) {
      for (const im of item.images) {
        if (im) push(im.url_list || im, im.width, im.height);
      }
    }
    return out;
  }
  function collectTT(obj, out, depth) {
    if (!obj || typeof obj !== "object" || depth > 16 || out.length > 160) return;
    if (Array.isArray(obj)) { for (const i of obj) collectTT(i, out, depth + 1); return; }
    const id = obj.id || obj.aweme_id;
    const video = obj.video;
    if (id && video && typeof video === "object" &&
        (video.playAddr || video.bitrateInfo || video.play_addr || video.bit_rate)) {
      const renditions = ttRenditions(video);
      if (renditions.length) out.push({ id: String(id), renditions });
    }
    if (id && (obj.imagePost || (obj.aweme_id && Array.isArray(obj.images)))) {
      const images = ttImages(obj);
      if (images.length &&
          !out.some((x) => x.id === String(id) && x.images &&
            x.images.length >= images.length)) {
        out.push({ id: String(id), images });
      }
    }
    for (const v of Object.values(obj)) collectTT(v, out, depth + 1);
  }



  // TikTok/Douyin live: enter-room API carries
  // data.stream_url{flv_pull_url:{FULL_HD1,HD1,SD1,SD2},
  // hls_pull_url, hls_pull_url_map} + live_core_sdk_data
  // stream_data JSON. Forward entries to content (v55).
  const TT_GEAR = { FULL_HD1: ["Original",6], ORIGIN: ["Original",6],
    OD: ["Original",6], BD: ["Blu-ray",5], UHD: ["Blu-ray",5],
    HD1: ["Super HD",4], HD: ["Super HD",4], SD1: ["HD",3],
    SD: ["HD",3], MD: ["SD",2], SD2: ["SD",2],
    LD: ["Low",1] };
  // ao/AUDIO = audio-only rendition: never a video quality.
  // md = SD. Unknown codes hidden (Current fallback only when
  // no known gear exists). Mirrors content.js ttLiveGear.
  function ttGearOf(gear) {
    let key = String(gear || "").trim().toUpperCase();
    if (!key || /^(AO|AUDIO|AUDIO_ONLY|ONLY_AUDIO)$/.test(key)) {
      return null;
    }
    let fps = 0;
    const m = key.match(/^(.+?)_(30|60)$/);
    if (m && TT_GEAR[m[1]]) { key = m[1]; fps = Number(m[2]); }
    const g = TT_GEAR[key];
    if (!g) return null;
    return fps > 30 ? [g[0] + fps + "fps", g[1] + 0.5] : g;
  }
  function ttLiveEntry(su, id, user, poster) {
    const streams = [];
    const unknown = [];
    const norm = (u) => typeof u === "string"
      ? (u.startsWith("//") ? "https:" + u : u) : null;
    const pushGear = (gear, url, format, defaultSelect) => {
      if (!url || !url.startsWith("http") ||
          /[?&]only_audio=1(?:&|$)/.test(url)) return;
      if (/^(AO|AUDIO|AUDIO_ONLY|ONLY_AUDIO)$/i.test(
          String(gear || "").trim())) return;
      const g = ttGearOf(gear);
      (g ? streams : unknown).push({ url, format,
        name: g ? g[0] : "Current", rank: g ? g[1] : 3,
        bitrate: 0, defaultSelect: !!defaultSelect });
    };
    const pushMap = (map, format) => {
      if (!map || typeof map !== "object") return;
      for (const [gear, val] of Object.entries(map)) {
        const url = norm(typeof val === "string" ? val
          : val && (val.url || val.main_url));
        pushGear(gear, url, format,
          String(gear).toUpperCase() ===
          String(su.default_resolution || "").toUpperCase());
      }
    };
    pushMap(su.flv_pull_url || su.flvPullUrl, "flv");
    pushMap(su.hls_pull_url_map || su.hlsPullUrlMap, "hls");
    const hls = norm(su.hls_pull_url || su.hlsPullUrl);
    if (hls && hls.startsWith("http") &&
        !/[?&]only_audio=1(?:&|$)/.test(hls) &&
        !streams.some((x) => x.url === hls)) {
      streams.push({ url: hls, format: "hls", name: "Current",
        rank: 3, bitrate: 0, defaultSelect: true });
    }
    let sd = su.live_core_sdk_data && su.live_core_sdk_data.pull_data &&
      su.live_core_sdk_data.pull_data.stream_data;
    if (typeof sd === "string") {
      try { sd = JSON.parse(sd); } catch (_) { sd = null; }
    }
    const data = sd && sd.data;
    if (data && typeof data === "object") {
      for (const [gear, val] of Object.entries(data)) {
        const main = val && (val.main || val);
        if (!main || typeof main !== "object") continue;
        for (const [field, format] of [["flv","flv"],["hls","hls"]]) {
          const url = norm(main[field]);
          if (url && !streams.some((x) => x.url === url) &&
              !unknown.some((x) => x.url === url)) {
            pushGear(gear, url, format, false);
          }
        }
      }
    }
    const byGear = new Map();
    for (const st of streams.length ? streams : unknown.slice(0, 2)) {
      const prev = byGear.get(st.name);
      if (!prev) { byGear.set(st.name, { ...st, urls: [st.url] }); continue; }
      if (!prev.urls.includes(st.url)) prev.urls.push(st.url);
      if (prev.format !== "hls" && st.format === "hls") {
        prev.format = "hls"; prev.url = st.url;
      }
    }
    const list = [...byGear.values()].sort((a,b) => b.rank - a.rank);
    return list.length ? { id: id || "", user: user || "",
      poster: poster || "", streams: list } : null;
  }
  function collectTTLive(obj, out, depth, inherited) {
    if (!obj || typeof obj !== "object" || depth > 16 || out.length > 40) return;
    if (Array.isArray(obj)) {
      for (const i of obj) collectTTLive(i, out, depth + 1, inherited);
      return;
    }
    const id = String(obj.room_id || obj.roomId ||
      (obj.stream_url || obj.streamUrl ? obj.id : "") ||
      (inherited && inherited.id) || "");
    const user = String((obj.owner && (obj.owner.unique_id ||
      obj.owner.uniqueId)) || obj.unique_id || obj.uniqueId ||
      (inherited && inherited.user) || "");
    const poster = (typeof obj.cover === "string" ? obj.cover : "") ||
      obj.cover_url || obj.coverUrl ||
      (obj.cover && obj.cover.url_list && obj.cover.url_list[0]) ||
      (inherited && inherited.poster) || "";
    const su = obj.stream_url || obj.streamUrl;
    if (su && typeof su === "object") {
      const entry = ttLiveEntry(su, id, user, poster);
      if (entry && !out.some((x) => x.live.id === entry.id &&
          x.live.streams[0].url === entry.streams[0].url)) {
        out.push({ live: entry });
      }
    }
    for (const v of Object.values(obj)) {
      collectTTLive(v, out, depth + 1, { id, user, poster });
    }
  }

  // Xiaohongshu live (v58): room API fills
  // liveStream.roomData.roomInfo{pullConfig, deeplink} where
  // deeplink embeds flvUrl=https://live-source-play.xhscdn.com
  // /live/<stream>.flv (same basename .m3u8). Forward entries
  // to content. Mirrors content.js collectXhsLiveStreams.
  function xhsFormatH(url) {
    const path = String(url || "").split("?")[0].toLowerCase();
    if (path.endsWith(".flv")) return "flv";
    if (path.endsWith(".m3u8")) return "hls";
    return null;
  }
  function xhsNormH(u) {
    if (typeof u !== "string") return null;
    let x = u.trim().replace(/\\u002F/gi, "/").replace(/\\\//g, "/");
    if (x.startsWith("//")) x = "https:" + x;
    if (x.startsWith("http://")) x = "https://" + x.slice(7);
    return /^https:\/\//.test(x) ? x : null;
  }
  function xhsUrlsFromTextH(text) {
    const out = [];
    const push = (u) => {
      const url = xhsNormH(u);
      if (url && xhsFormatH(url) && !out.includes(url)) out.push(url);
    };
    let t = String(text || "");
    for (let i = 0; i < 2; i++) {
      for (const m of t.matchAll(
          /(?:flvUrl|hlsUrl|m3u8Url|flv_url|hls_url)=([^&\s"'<>]+)/g)) {
        let v = m[1];
        try { v = decodeURIComponent(v); } catch (_) {}
        push(v);
      }
      for (const m of t.matchAll(
          /https?:\\?\/\\?\/[^\s"'<>\\]+\.(?:flv|m3u8)(?:\?[^\s"'<>\\]*)?/gi)) {
        push(m[0]);
      }
      let dec = t;
      try { dec = decodeURIComponent(t); } catch (_) {}
      if (dec === t) break;
      t = dec;
    }
    return out;
  }
  const XHS_NAME_H = [
    [/原画|origin|od\b/i, "Original", 6], [/蓝光|bd\b|uhd/i, "Blu-ray", 5],
    [/超清|hd\b/i, "Super HD", 4], [/高清|sd\b/i, "HD", 3],
    [/标清|md\b/i, "SD", 2], [/流畅|ld\b/i, "Low", 1],
  ];
  function collectXHSLive(obj, out, depth, inherited) {
    if (!obj || typeof obj !== "object" || depth > 16 ||
        out.length > 40) return;
    if (Array.isArray(obj)) {
      for (const i of obj) collectXHSLive(i, out, depth + 1, inherited);
      return;
    }
    const id = String(obj.roomId || obj.room_id || obj.liveId ||
      obj.live_id || (obj.pullConfig || obj.deeplink ? obj.id : "") ||
      (inherited && inherited.id) || "");
    const poster = (typeof obj.roomCover === "string"
        ? obj.roomCover : "") ||
      (typeof obj.cover === "string" ? obj.cover : "") ||
      obj.coverUrl || (inherited && inherited.poster) || "";
    const raw = [];
    const pushUrl = (u, nameRaw, bitrate, def) => {
      const url = xhsNormH(u);
      const format = url && xhsFormatH(url);
      if (!format) return;
      let name = "Current", rank = 3;
      for (const [re, n, r] of XHS_NAME_H) {
        if (re.test(String(nameRaw || ""))) { name = n; rank = r; break; }
      }
      const prev = raw.find((x) => x.url === url);
      if (prev) {
        if (rank > prev.rank || prev.name === "Current") {
          prev.name = name; prev.rank = rank;
        }
        if (bitrate) prev.bitrate = Number(bitrate) || prev.bitrate;
        if (def) prev.defaultSelect = true;
        return;
      }
      raw.push({ url, format, name, rank,
        bitrate: Number(bitrate) || 0, defaultSelect: !!def,
        synthesized: false });
    };
    let pc = obj.pullConfig;
    if (typeof pc === "string") {
      for (const u of xhsUrlsFromTextH(pc)) pushUrl(u, "");
      try { pc = JSON.parse(pc); } catch (_) { pc = null; }
    }
    const scanPc = (o, d) => {
      if (!o || typeof o !== "object" || d > 8) return;
      const nameRaw = o.name || o.quality || o.definition ||
        o.label || o.gear || "";
      for (const k of ["flvUrl", "hlsUrl", "m3u8Url", "flv_url",
          "hls_url", "url", "pullUrl", "playUrl", "streamUrl"]) {
        if (typeof o[k] === "string") {
          pushUrl(o[k], nameRaw, o.bitrate || o.bitRate,
            o.defaultSelect || o.isDefault || o.default);
        }
      }
      for (const v of Object.values(o)) scanPc(v, d + 1);
    };
    if (pc && typeof pc === "object") scanPc(pc, 0);
    if (typeof obj.deeplink === "string") {
      for (const u of xhsUrlsFromTextH(obj.deeplink)) {
        pushUrl(u, "", 0, true);
      }
    }
    for (const k of ["flvUrl", "hlsUrl", "m3u8Url", "flv_url",
        "hls_url"]) {
      if (typeof obj[k] === "string") {
        pushUrl(obj[k], obj.name || obj.quality || "",
          obj.bitrate, true);
      }
    }
    if (raw.length) {
      const streams = [];
      const add = (st) => {
        if (!streams.some((x) => x.url.split("?")[0] ===
            st.url.split("?")[0])) streams.push(st);
      };
      for (const st of raw) add(st);
      for (const st of raw.slice()) {
        const m = st.url.match(
          /^(https:\/\/live-source-play\.xhscdn\.com\/live\/[^/?#]+)\.(flv|m3u8)(\?.*)?$/i);
        if (!m) continue;
        const other = m[2].toLowerCase() === "flv" ? "m3u8" : "flv";
        add({ ...st, url: m[1] + "." + other,
          format: other === "flv" ? "flv" : "hls",
          synthesized: true, defaultSelect: false });
      }
      streams.sort((a, b) => (b.rank - a.rank) ||
        ((a.synthesized ? 1 : 0) - (b.synthesized ? 1 : 0)) ||
        (a.format === "hls" ? -1 : 1));
      for (const st of streams) st.urls = [st.url];
      const entry = { id, poster, streams };
      if (!out.some((x) => x.live.id === entry.id &&
          x.live.streams[0].url === entry.streams[0].url)) {
        out.push({ live: entry });
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "pullConfig") continue;
      collectXHSLive(v, out, depth + 1, { id, poster });
    }
  }

  // Weibo: feed/detail API mblogs carry page_info.media_info with
  // playback_list mp4 renditions; mix_media_info holds video items.
  function wbRenditions(mi) {
    if (!mi || typeof mi !== "object") return [];
    const out = [];
    const push = (url, label, bitrate, size) => {
      let u = typeof url === "string" ? url : null;
      if (u && u.startsWith("//")) u = "https:" + u;
      if (!u || !u.startsWith("http") || /\.m3u8(\?|$)/i.test(u)) return;
      if (out.some((r) => r.url === u)) return;
      const m = String(label || "").match(/(\d{3,4})\s*p/i) || u.match(/label=mp4_(\d{3,4})/);
      out.push({ url: u, label: label || (m ? m[1] + "p" : ""), height: m ? Number(m[1]) : 0,
        bitrate: Number(bitrate) || 0, size: Number(size) || 0, sound: true });
    };
    for (const e of mi.playback_list || []) {
      const pi = e && e.play_info;
      if (!pi || !pi.url || (pi.mime && pi.mime !== "video/mp4")) continue;
      if (e.meta && e.meta.type === 3) continue;
      push(pi.url, (e.meta && (e.meta.quality_label || e.meta.label)) || pi.quality_label, pi.bitrate, pi.size);
    }
    push(mi.mp4_720p_mp4, "720p");
    push(mi.mp4_hd_url || mi.stream_url_hd, "480p");
    push(mi.mp4_sd_url || mi.stream_url, "360p");
    const byLabel = new Map();
    for (const r of out) {
      const k = r.label || r.url, prev = byLabel.get(k);
      if (!prev || r.bitrate > prev.bitrate || r.size > prev.size) byLabel.set(k, r);
    }
    return [...byLabel.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
  }
  function collectWB(obj, out, depth) {
    if (!obj || typeof obj !== "object" || depth > 16 || out.length > 120) return;
    if (Array.isArray(obj)) { for (const i of obj) collectWB(i, out, depth + 1); return; }
    const ids = [obj.mid, obj.id, obj.idstr, obj.mblogid].filter(Boolean).map(String);
    const infos = [];
    if (obj.page_info && obj.page_info.media_info) infos.push(obj.page_info.media_info);
    const items = obj.mix_media_info && obj.mix_media_info.items;
    if (Array.isArray(items)) for (const it of items) {
      if (it && it.type === "video" && it.data && it.data.media_info) infos.push(it.data.media_info);
    }
    if (ids.length) {
      const pics = [];
      const picInfos = obj.pic_infos || (obj.page_info && obj.page_info.pic_infos);
      if (picInfos && typeof picInfos === "object") {
        for (const info of Object.values(picInfos)) {
          const u = info && ((info.large && info.large.url) ||
            (info.mw2000 && info.mw2000.url) || (info.original && info.original.url) ||
            (info.bmiddle && info.bmiddle.url));
          if (u) pics.push({ url: u.startsWith("//") ? "https:" + u : u,
            width: (info.large && info.large.width) || 0,
            height: (info.large && info.large.height) || 0 });
        }
      }
      for (const pic of obj.pics || []) {
        const u = pic && ((pic.large && pic.large.url) || pic.url);
        if (u) pics.push({ url: u.startsWith("//") ? "https:" + u : u, width: 0, height: 0 });
      }
      const uniq = [...new Map(pics.map((x) => [x.url, x])).values()];
      if (uniq.length) for (const id of ids) out.push({ id, images: uniq });
    }
    if (ids.length && infos.length) {
      const renditions = [...new Map(infos.flatMap(wbRenditions).map((r) => [r.url, r])).values()];
      if (renditions.length) for (const id of ids) out.push({ id, renditions });
    }
    for (const v of Object.values(obj)) collectWB(v, out, depth + 1);
  }


  // Facebook: GraphQL video objects carry progressive_urls /
  // browser_native_hd_url / playable_url keyed by video_id.
  function fbRenditionsH(obj, poster) {
    const out = [];
    const push = (url, label) => {
      if (typeof url !== "string" || !url.startsWith("http")) return;
      if (out.some((r) => r.url === url)) return;
      const m = String(label || "").match(/(\d{3,4})\s*p/i);
      out.push({ url, label: label || "", height: m ? Number(m[1]) : (label === "HD" ? 720 : label === "SD" ? 360 : 0), poster: poster || null, sound: true });
    };
    const frag = obj.videoDeliveryResponseFragment;
    const prog = obj.progressive_urls || (frag && frag.progressive_urls) ||
      (frag && frag.videoDeliveryResponseResult && frag.videoDeliveryResponseResult.progressive_urls);
    if (Array.isArray(prog)) for (const e of prog) {
      if (e) push(e.progressive_url || e.url || e.uri, (e.metadata && e.metadata.quality) || e.quality || "");
    }
    push(obj.browser_native_hd_url || obj.playable_url_quality_hd || obj.hd_src, "HD");
    push(obj.browser_native_sd_url || obj.playable_url || obj.sd_src, "SD");
    return out.sort((a, b) => b.height - a.height);
  }
  function collectFBH(obj, out, depth, inherited) {
    if (!obj || typeof obj !== "object" || depth > 18 || out.length > 120) return;
    if (Array.isArray(obj)) { for (const i of obj) collectFBH(i, out, depth + 1, inherited); return; }
    const poster = (obj.preferred_thumbnail && obj.preferred_thumbnail.image && obj.preferred_thumbnail.image.uri) ||
      (obj.thumbnail && obj.thumbnail.uri) || (inherited && inherited.poster) || null;
    const ownId = obj.video_id ? String(obj.video_id)
      : ((obj.__typename === "Video" || obj.__isMedia === "Video") && obj.id ? String(obj.id) : null);
    const shareId = typeof obj.shareable_url === "string"
      ? (obj.shareable_url.match(/\/(?:reel|videos?)\/(\d{6,})/) || [])[1] : null;
    const id = ownId || shareId || (inherited && inherited.id) || null;
    const storyId = obj.top_level_post_id || obj.post_id || obj.story_fbid ||
      ((obj.__typename === "Story" || obj.__typename === "FeedUnit") && obj.id ? obj.id : null) ||
      (inherited && inherited.storyId) || null;
    const renditions = fbRenditionsH(obj, poster);
    if (obj.__typename === "Photo" && obj.image && typeof obj.image.uri === "string") {
      const key = storyId ? "story:" + storyId : (obj.id ? String(obj.id) : null);
      if (key && !out.some((x) => x.id === key && x.images &&
          x.images.some((i) => i.url === obj.image.uri))) {
        out.push({ id: key, images: [{ url: obj.image.uri,
          width: obj.image.width || 0, height: obj.image.height || 0 }] });
      }
    }
    if (renditions.length && id) out.push({ id, renditions });
    if (renditions.length && storyId && String(storyId) !== String(id)) {
      out.push({ id: "story:" + storyId, renditions });
    }
    for (const v of Object.values(obj)) collectFBH(v, out, depth + 1, { id, poster, storyId });
  }


  // X/Twitter: GraphQL timeline/detail responses carry tweet
  // rest_id/legacy.id_str -> extended_entities.media[].video_info
  // .variants + media_url_https poster (a reference tool x module approach).
  // Timeline items without a /status/ link (promoted/card) are then
  // matched in content by poster / playing-file pathname.
  function xExternalDomainH(u) {
    if (typeof u !== "string" || !/^https?:\/\//.test(u)) return null;
    let host;
    try { host = new URL(u).hostname.toLowerCase().replace(/^www\./, ""); }
    catch (_) { return null; }
    if (/(^|\.)(x|twitter|twimg)\.com$/.test(host) || host === "t.co") return null;
    return host;
  }
  function xCardInfoH(bv) {
    const variants = [];
    let poster = "", external = null;
    if (!bv || typeof bv !== "object") return { variants, poster, external };
    for (const [k, val] of Object.entries(bv)) {
      const str = val && typeof val === "object"
        ? (val.string_value || val.url || "") : (typeof val === "string" ? val : "");
      const img = val && val.image_value && val.image_value.url;
      if (img && /thumb|image|poster/i.test(k) && !poster) poster = img;
      if (!str || !/^https?:\/\//.test(str)) continue;
      const path = str.split(/[?#]/)[0].toLowerCase();
      if (/player|stream|video|amplify/i.test(k) &&
          (path.endsWith(".m3u8") || path.endsWith(".mp4") || /video\.twimg\.com/.test(str))) {
        variants.push({ url: str,
          content_type: path.endsWith(".m3u8") ? "application/x-mpegURL" : "video/mp4",
          bitrate: 0 });
      } else if (/card_url|app_url|destination|player_url|website_url/i.test(k)) {
        external = external || xExternalDomainH(str);
      }
    }
    return { variants, poster, external };
  }
  function collectXH(obj, out, depth, inheritedId) {
    if (!obj || typeof obj !== "object" || depth > 24 || out.length > 400) return;
    if (Array.isArray(obj)) { for (const i of obj) collectXH(i, out, depth + 1, inheritedId); return; }
    const legacy = obj.legacy && typeof obj.legacy === "object" ? obj.legacy : null;
    const tweetId = (legacy && legacy.id_str) ||
      (obj.rest_id && (legacy || obj.core) ? String(obj.rest_id) : null) ||
      (obj.id_str && (obj.extended_entities || obj.entities) ? String(obj.id_str) : null) ||
      inheritedId || null;
    const pushMedia = (media) => {
      if (!media || !media.variants.length) return;
      const item = { id: tweetId ? String(tweetId) : null, media };
      if (!out.some((x) => x.id === item.id && x.media &&
          (x.media.mediaKey || x.media.poster || x.media.variants[0].url) ===
          (media.mediaKey || media.poster || media.variants[0].url))) {
        out.push(item);
      }
    };
    const mediaOf = (m) => {
      if (!m || !m.video_info || !Array.isArray(m.video_info.variants) ||
          !m.video_info.variants.length) return null;
      const media = {
        poster: m.media_url_https || m.media_url || "",
        variants: m.video_info.variants.filter((x) => x && x.url)
          .map((x) => ({ url: x.url, content_type: x.content_type || "", bitrate: x.bitrate || 0 })),
        duration: (m.video_info.duration_millis || 0) / 1000,
        mediaKey: m.media_key || m.id_str || "",
      };
      return media.variants.length ? media : null;
    };
    const lists = [];
    for (const src of [obj, legacy]) {
      if (!src) continue;
      if (src.extended_entities && Array.isArray(src.extended_entities.media)) lists.push(src.extended_entities.media);
      else if (src.entities && Array.isArray(src.entities.media)) lists.push(src.entities.media);
    }
    if (obj.media_entities && typeof obj.media_entities === "object") {
      lists.push(Object.values(obj.media_entities));
    }
    const seen = new Set();
    for (const list of lists) for (const m of list) {
      if (m && (m.type === "photo" || (!m.video_info && m.media_url_https))) {
        const url = m.media_url_https || m.media_url;
        if (url && !out.some((x) => x.images && x.images.some((i) => i.url === url))) {
          out.push({ id: tweetId ? String(tweetId) : null,
            images: [{ url, width: (m.original_info && m.original_info.width) || 0,
              height: (m.original_info && m.original_info.height) || 0 }] });
        }
        continue;
      }
      const media = mediaOf(m);
      if (!media) continue;
      const k = media.mediaKey || media.poster || media.variants[0].url;
      if (seen.has(k)) continue;
      seen.add(k);
      pushMedia(media);
    }
    if (obj.video_info && Array.isArray(obj.video_info.variants)) {
      pushMedia(mediaOf({
        video_info: obj.video_info,
        media_url_https: obj.media_url_https || obj.thumbnail_url || obj.poster_url || "",
        media_key: obj.media_key || "",
        id_str: obj.id_str || "",
      }));
    }
    // Cards: card / card.legacy, binding_values in either place,
    // unified_card JSON inheriting the tweet id, player stream
    // URLs, and external destinations (youtube.com ads).
    const cards = [obj.card, legacy && legacy.card].filter((c) => c && typeof c === "object");
    const promoted = obj.promoted_metadata || obj.promotedMetadata ||
      (legacy && (legacy.promoted_metadata || legacy.promotedMetadata));
    for (const card of cards) {
      const bvs = [card.binding_values, card.legacy && card.legacy.binding_values]
        .filter((b) => b && typeof b === "object");
      let cardExternal = xExternalDomainH(card.url || (card.legacy && card.legacy.url) || "");
      for (const bv of bvs) {
        const info = xCardInfoH(bv);
        cardExternal = cardExternal || info.external;
        if (info.variants.length) {
          pushMedia({ poster: info.poster, variants: info.variants, duration: 0, mediaKey: "" });
        }
        const uc = bv.unified_card && bv.unified_card.string_value;
        if (typeof uc === "string" && (uc.includes("media_entities") || uc.includes("video_info"))) {
          try { collectXH(JSON.parse(uc), out, depth + 1, tweetId); } catch (_) {}
        }
      }
      if (cardExternal && (promoted || cards.length)) {
        const item = { id: tweetId ? String(tweetId) : null, external: cardExternal };
        if (!out.some((x) => x.id === item.id && x.external === cardExternal)) out.push(item);
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      // Quoted/retweeted/user subtrees are other tweets/people:
      // they must key by their own id, never inherit this one.
      const inherit = /quoted|retweeted|user_results|user_mentions/.test(k) ? null : tweetId;
      collectXH(v, out, depth + 1, inherit);
    }
  }

  // Pinterest: pin JSON (__PWS_DATA__ / API) carries pin id with
  // videos.video_list renditions (V_720P mp4, V_HLSV3_* m3u8) and
  // images.orig cover. Keyed by pin id so a grid click downloads
  // the clicked pin, not every video on the page.
  function pinRenditionsH(obj, poster) {
    const out = [];
    const lists = [];
    if (obj && obj.videos && obj.videos.video_list) lists.push(obj.videos.video_list);
    if (obj && obj.video_list) lists.push(obj.video_list);
    for (const list of lists) {
      if (!list || typeof list !== "object") continue;
      for (const [key, e] of Object.entries(list)) {
        if (!e || typeof e.url !== "string" || !e.url.startsWith("http")) continue;
        const hls = /\.m3u8(\?|$)/i.test(e.url) || /HLS/i.test(key);
        if (!hls && !/\.mp4(\?|$)/i.test(e.url)) continue;
        if (out.some((r) => r.url === e.url)) continue;
        const m = key.match(/(\d{3,4})\s*P/i);
        out.push({ url: e.url, hls,
          height: e.height || (m ? Number(m[1]) : 0),
          width: e.width || 0, duration: e.duration || 0,
          poster: poster || null, sound: true });
      }
    }
    return out.sort((a, b) => (a.hls - b.hls) || (b.height - a.height));
  }
  function pinPosterH(obj) {
    const imgs = obj && obj.images;
    if (imgs && typeof imgs === "object") {
      for (const k of ["orig", "736x", "564x", "474x", "236x"]) {
        if (imgs[k] && typeof imgs[k].url === "string") return imgs[k].url;
      }
      for (const v of Object.values(imgs)) {
        if (v && typeof v.url === "string") return v.url;
      }
    }
    return (obj && (obj.image_url || obj.thumbnail_url || obj.cover_image_url)) || null;
  }
  function collectPinH(obj, out, depth, inherited) {
    if (!obj || typeof obj !== "object" || depth > 20 || out.length > 200) return;
    if (Array.isArray(obj)) { for (const i of obj) collectPinH(i, out, depth + 1, inherited); return; }
    const hasVideo = !!((obj.videos && obj.videos.video_list) || obj.video_list);
    const ownId = (obj.type === "pin" || obj.pin_id || hasVideo || (obj.images && obj.images.orig))
      ? (obj.pin_id || obj.entityId || obj.id) : null;
    const id = ownId ? String(ownId) : (inherited && inherited.id) || null;
    const poster = pinPosterH(obj) || (inherited && inherited.poster) || null;
    const renditions = pinRenditionsH(obj, poster);
    const orig = obj.images && obj.images.orig && obj.images.orig.url;
    if (typeof orig === "string" && orig.startsWith("http") && id &&
        !out.some((x) => x.id === id && x.images)) {
      out.push({ id, images: [{ url: orig,
        width: obj.images.orig.width || 0, height: obj.images.orig.height || 0 }] });
    }
    if (renditions.length && id &&
        !out.some((x) => x.id === id && x.renditions.length >= renditions.length)) {
      out.push({ id, renditions });
    }
    for (const v of Object.values(obj)) collectPinH(v, out, depth + 1, { id, poster });
  }

  function postImages(source, items) {
    const imgs = (items || []).filter((x) => x && x.images && x.images.length);
    if (imgs.length) window.postMessage({ __vd: "images", source, items: imgs }, location.origin);
    return (items || []).filter((x) => !(x && x.images && !x.renditions && !x.media));
  }
  function handleData(data, flags) {
    if (!data || typeof data !== "object") return;
    if (flags.isIG) {
      const out = [];
      collect(data, out, 0);
      const rest = postImages("instagram", out);
      if (rest.length) window.postMessage({ __vd: "media", items: rest }, location.origin);
    }
    if (flags.isTT) {
      const out = [];
      collectTT(data, out, 0);
      collectTTLive(data, out, 0);
      if (out.length) window.postMessage({ __vd: "tiktok", items: out }, location.origin);
    }
    if (flags.isFB) {
      const out = [];
      collectFBH(data, out, 0);
      const rest = postImages("facebook", out);
      if (rest.length) window.postMessage({ __vd: "facebook", items: rest }, location.origin);
    }
    if (flags.isWB) {
      const out = [];
      collectWB(data, out, 0);
      const rest = postImages("weibo", out);
      if (rest.length) window.postMessage({ __vd: "weibo", items: rest }, location.origin);
    }
    if (flags.isX) {
      const out = [];
      collectXH(data, out, 0);
      const rest = postImages("x", out);
      if (rest.length) window.postMessage({ __vd: "x", items: rest }, location.origin);
    }
    if (flags.isXHS) {
      const out = [];
      collectXHSLive(data, out, 0);
      if (out.length) window.postMessage({ __vd: "xiaohongshu", items: out }, location.origin);
    }
    if (flags.isPin) {
      const out = [];
      collectPinH(data, out, 0);
      const rest = postImages("pinterest", out);
      if (rest.length) window.postMessage({ __vd: "pinterest", items: rest }, location.origin);
    }
  }
  function flagsFor(text) {
    return {
      // Any JSON carrying renditions, whatever the endpoint/field
      // names around them (ads use different wrappers than posts).
      isIG: text.includes("video_versions") || text.includes("image_versions2") ||
        text.includes("display_resources") || text.includes("dash_manifest") ||
        text.includes("video_dash_manifest") || text.includes("<MPD"),
      isTT: text.includes("playAddr") || text.includes("bitrateInfo") ||
        text.includes("aweme_detail") || text.includes("play_addr") ||
        text.includes("imagePost") || text.includes("stream_url") ||
        text.includes("flv_pull_url") || text.includes("hls_pull_url") ||
        text.includes("live_core_sdk_data"),
      isWB: (text.includes("media_info") && (text.includes("playback_list") || text.includes("mp4_hd_url") || text.includes("mp4_sd_url"))) || text.includes("pic_infos"),
      isFB: text.includes("browser_native_") || text.includes("playable_url") || text.includes("progressive_urls") ||
        (text.includes("\"Photo\"") && text.includes("image")),
      isX: (text.includes("video_info") && text.includes("variants")) ||
        text.includes("unified_card") || text.includes("binding_values") ||
        text.includes("player_stream") || text.includes("promoted_metadata") ||
        text.includes("amplify_video") || text.includes("media_url_https"),
      isPin: text.includes("pinimg") && (text.includes("video_list") || text.includes("\"orig\"")),
      isXHS: text.includes("pullConfig") || text.includes("flvUrl") ||
        text.includes("live-source-play") ||
        (text.includes("roomInfo") && text.includes("deeplink")),
    };
  }
  function handleText(text) {
    if (!text || typeof text !== "string" || text.length > 16000000) return;
    const flags = flagsFor(text);
    if (!flags.isIG && !flags.isTT && !flags.isWB && !flags.isFB && !flags.isX && !flags.isPin && !flags.isXHS) return;
    // Strip anti-hijack prefixes: for (;;); {...}
    let body = text.trim();
    if (body.startsWith("for (;;);")) body = body.slice(9).trim();
    if (body.startsWith(")]}'")) body = body.slice(body.indexOf("\n") + 1).trim();
    // Whole-body JSON (object or array) first.
    if (body.startsWith("{") || body.startsWith("[")) {
      try { handleData(JSON.parse(body), flags); return; } catch (_) {}
    }
    // Newline-delimited JSON chunks (GraphQL streams).
    for (const chunk of body.split("\n")) {
      let s = chunk.trim();
      if (s.startsWith("for (;;);")) s = s.slice(9).trim();
      if (!s.startsWith("{") && !s.startsWith("[")) continue;
      try { handleData(JSON.parse(s), flags); } catch (_) { /* not JSON */ }
    }
  }

  // Reels/SSR: data may be in embedded script JSON, never fetched.
  function scanScripts() {
    for (const s of document.querySelectorAll("script")) {
      const t = s.textContent || "";
      // TikTok/Douyin SSR blob (explore grid items incl.
      // imagePost): parse each element once, not every 3s tick.
      if ((s.id === "__UNIVERSAL_DATA_FOR_REHYDRATION__" ||
           s.id === "SIGI_STATE" || s.id === "RENDER_DATA") &&
          !s.__vdTTScanned && t) {
        s.__vdTTScanned = true;
        handleText(t);
        continue;
      }
      if (t.includes("video_versions") || t.includes("image_versions2") || t.includes("display_resources") || t.includes("video_url") || t.includes("dash_manifest") ||
          t.includes("<MPD") || t.includes("browser_native_") || t.includes("playable_url") ||
          t.includes("video_info") || t.includes("unified_card") || t.includes("binding_values") ||
          (t.includes("pinimg") && (t.includes("video_list") || t.includes("\"orig\""))) ||
          t.includes("pullConfig") || t.includes("flvUrl")) {
        const i = Math.min(...["{", "["].map((ch) => { const j = t.indexOf(ch); return j < 0 ? 1e9 : j; }));
        if (i < 1e9) handleText(t.slice(i));
      }
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scanScripts);
  else scanScripts();
  setInterval(scanScripts, 3000);

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      p.then((res) => {
        try {
          const type = res.headers.get("content-type") || "";
          const len = Number(res.headers.get("content-length")) || 0;
          // Ad/feed payloads are not always labelled JSON; take
          // anything textual and let handleText's markers filter.
          if (!/^(video|audio|image|font)\//.test(type) && len < 16000000) {
            res.clone().text().then(handleText).catch(() => {});
          }
        } catch (_) {}
      }).catch(() => {});
      return p;
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    this.__vdUrl = args[1];
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      try {
        if (!this.responseType || this.responseType === "text") handleText(this.responseText);
        else if (this.responseType === "json" && this.response) {
          const s = JSON.stringify(this.response);
          handleData(this.response, flagsFor(s));
        }
      } catch (_) {}
    });
    return origSend.apply(this, args);
  };
})();
