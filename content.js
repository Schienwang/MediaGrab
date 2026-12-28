(() => {
  "use strict";

  // ---------- playlist parsing (also unit-tested under node) ----------

  function lines(text) {
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }

  function parseAttrs(s) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = m[2].replace(/^"|"$/g, "");
    return out;
  }

  // Master playlist -> highest-bandwidth variant URL, or null if not a master.
  function bestVariant(text, baseUrl) {
    if (!text.includes("#EXT-X-STREAM-INF")) return null;
    const ls = lines(text);
    let best = null;
    let bestBw = -1;
    for (let i = 0; i < ls.length; i++) {
      if (!ls[i].startsWith("#EXT-X-STREAM-INF")) continue;
      const attrs = parseAttrs(ls[i].slice(ls[i].indexOf(":") + 1));
      const bw = parseInt(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || 0);
      const next = ls.slice(i + 1).find((l) => !l.startsWith("#"));
      if (next && bw > bestBw) {
        bestBw = bw;
        best = new URL(next, baseUrl).href;
      }
    }
    return best;
  }

  // Media playlist -> { init, segments: [{url, key, range}], duration }
  // "length[@offset]" -> { length, offset|null }
  function parseByteRange(s) {
    if (!s) return null;
    const [len, off] = s.split("@");
    return { length: parseInt(len), offset: off === undefined ? null : parseInt(off) };
  }

  // Handles fMP4 init segments (#EXT-X-MAP), AES-128 keys (#EXT-X-KEY) and
  // byte-range segments (#EXT-X-BYTERANGE), where every segment is a slice
  // of one big file — ignoring the range downloads the whole file per segment.
  function parseMedia(text, baseUrl) {
    const ls = lines(text);
    let init = null; // { url, range }
    let key = null; // { method, uri, iv }
    let seq = 0;
    let duration = 0;
    let pendingRange = null;
    let pendingDur = 0;
    let prevRangeEnd = 0;
    let endList = false;
    const segments = [];
    for (const line of ls) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        seq = parseInt(line.split(":")[1]) || 0;
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const attrs = parseAttrs(line.slice(line.indexOf(":") + 1));
        if (attrs.URI) {
          const range = parseByteRange(attrs.BYTERANGE);
          if (range && range.offset === null) range.offset = 0;
          init = { url: new URL(attrs.URI, baseUrl).href, range };
        }
      } else if (line.startsWith("#EXT-X-KEY:")) {
        const attrs = parseAttrs(line.slice(line.indexOf(":") + 1));
        key =
          attrs.METHOD && attrs.METHOD !== "NONE"
            ? { method: attrs.METHOD, uri: attrs.URI ? new URL(attrs.URI, baseUrl).href : null, iv: attrs.IV || null }
            : null;
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRange = parseByteRange(line.slice("#EXT-X-BYTERANGE:".length));
      } else if (line.startsWith("#EXT-X-ENDLIST")) {
        endList = true;
      } else if (line.startsWith("#EXTINF:")) {
        pendingDur = parseFloat(line.slice("#EXTINF:".length)) || 0;
        duration += pendingDur;
      } else if (!line.startsWith("#")) {
        let range = pendingRange;
        pendingRange = null;
        if (range) {
          if (range.offset === null) range.offset = prevRangeEnd;
          prevRangeEnd = range.offset + range.length;
        }
        segments.push({ url: new URL(line, baseUrl).href, key, seq: seq++, range,
          duration: pendingDur });
        pendingDur = 0;
      }
    }
    // No #EXT-X-ENDLIST = live / sliding-window playlist (Twitch):
    // the segments listed right now are a snapshot we can save.
    return { init, segments, duration, endList, live: !endList };
  }

  function ivBytes(ivHex, seq) {
    if (ivHex) {
      const hex = ivHex.replace(/^0x/i, "").padStart(32, "0");
      const bytes = new Uint8Array(16);
      for (let i = 0; i < 16; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
      return bytes;
    }
    // Default IV is the media sequence number as a 128-bit big-endian integer.
    const bytes = new Uint8Array(16);
    let n = BigInt(seq);
    for (let i = 15; i >= 0 && n > 0n; i--) {
      bytes[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    return bytes;
  }

  async function decryptAes128(data, keyData, iv) {
    const cryptoKey = await crypto.subtle.importKey("raw", keyData, "AES-CBC", false, ["decrypt"]);
    return crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, data);
  }

  // Master playlist -> { variants: [{url, bandwidth, audioGroup}],
  //                      audioGroups: { groupId: url } }
  // X/Twitter serves video and audio as separate HLS renditions: the
  // variant carries AUDIO="audio-128000" pointing at an EXT-X-MEDIA
  // TYPE=AUDIO playlist. The syndication mp4 variants are video-only.
  function parseMaster(text, baseUrl) {
    const ls = lines(text);
    const variants = [];
    const audioGroups = {};
    for (let i = 0; i < ls.length; i++) {
      if (ls[i].startsWith("#EXT-X-MEDIA:")) {
        const attrs = parseAttrs(ls[i].slice(ls[i].indexOf(":") + 1));
        if (attrs.TYPE === "AUDIO" && attrs["GROUP-ID"] && attrs.URI) {
          audioGroups[attrs["GROUP-ID"]] = new URL(attrs.URI, baseUrl).href;
        }
      } else if (ls[i].startsWith("#EXT-X-STREAM-INF")) {
        const attrs = parseAttrs(ls[i].slice(ls[i].indexOf(":") + 1));
        const next = ls.slice(i + 1).find((l) => !l.startsWith("#"));
        if (next) {
          variants.push({
            url: new URL(next, baseUrl).href,
            bandwidth: parseInt(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || 0),
            audioGroup: attrs.AUDIO || null,
            resolution: attrs.RESOLUTION || null,
            codecs: attrs.CODECS || null,
            frameRate: parseFloat(attrs["FRAME-RATE"]) || null,
          });
        }
      }
    }
    return { variants, audioGroups };
  }

  // Does this HLS variant carry sound? Three shapes in the wild:
  //  1. Separate audio rendition (X): AUDIO="..." group -> we mux it.
  //  2. Muxed audio+video in one stream (Twitch live, Bluesky):
  //     no AUDIO group, but CODECS lists an audio codec
  //     (e.g. CODECS="avc1.640028,mp4a.40.2"). The old menu only
  //     checked shape 1, so every Twitch/Bluesky rendition was
  //     mislabelled 仅画面 even though the TS segments contain AAC.
  //  3. Confirmed video-only: CODECS lists only video codecs, or
  //     the master has separate audio groups this variant does not
  //     reference. Only then label 仅画面.
  // No CODECS and no audio groups at all: a plain HLS variant is
  // normally muxed, so assume 有声 rather than claim silence.
  const AUDIO_CODEC_RE = /^(mp4a|ac-3|ec-3|opus|mp3|aac)/i;
  const VIDEO_CODEC_RE = /^(avc1|avc3|hvc1|hev1|vp09|vp9|av01|mp4v)/i;
  function variantHasAudio(variant, audioGroups) {
    if (!variant) return false;
    if (variant.audioGroup && audioGroups && audioGroups[variant.audioGroup]) return true;
    const codecs = String(variant.codecs || "").split(",").map((c) => c.trim()).filter(Boolean);
    if (codecs.some((c) => AUDIO_CODEC_RE.test(c))) return true;
    if (codecs.length && codecs.every((c) => VIDEO_CODEC_RE.test(c))) return false;
    if (audioGroups && Object.keys(audioGroups).length) return false;
    return true;
  }

  // Menu entry for one HLS variant. `info` is the probed media
  // playlist ({live, duration, isFmp4}) or null if probing failed.
  function hlsVariantMenu(variant, audioGroups, info) {
    const sound = variantHasAudio(variant, audioGroups);
    let h = variant.resolution
      ? variant.resolution.split("x")[1] + "p"
      : Math.round((variant.bandwidth || 0) / 1000) + "kbps";
    // Twitch lists e.g. 720p60 and 720p30 as separate variants;
    // without fps the menu shows two identical 720p rows.
    if (variant.frameRate && variant.frameRate > 31) h += Math.round(variant.frameRate);
    // v59: TS segments are remuxed to mp4 on save (fMP4 saves
    // as mp4 directly), so the menu promises mp4 either way;
    // only an un-remuxable codec falls back to .ts with an
    // alert explaining IINA/VLC.
    const ext = info ? "mp4" : null;
    const live = !!(info && info.live);
    return {
      sound,
      live,
      group: sound ? "Video with audio" : "Video",
      label: `${ext ? ext + " " : ""}(${h})  ${sound ? "🔊 Audio" : "🔇 Video only"}${info && !info.isFmp4 ? " · TS to mp4" : ""}${live ? " · live clip" : ""}  ⬇`,
    };
  }


  // ---------- X/Twitter identification (pure, node-tested) ----------

  function statusIdFromHref(href) {
    const m = (href || "").match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  // Which tweet does this <video> belong to?
  // Detail page: the URL. Timeline: the article containing the video,
  // scored so the main tweet's timestamp link wins over quoted-tweet
  // links, media links (/video/1) help, and DOM proximity breaks ties.
  // A video inside a quoted tweet must resolve to the quoted tweet,
  // and vice versa — mixing those up downloads the wrong video.
  function findTweetId(v, pathname) {
    const fromPath = statusIdFromHref(pathname);
    if (fromPath) return fromPath;
    let art = v.closest && v.closest("article");
    if (!art) {
      // Feed item not wrapped in <article>: climb to a container that
      // holds a time/post link, but stop before containers holding
      // other videos (that would be a neighbouring post).
      let el = v.parentElement;
      for (let i = 0; i < 10 && el; i++, el = el.parentElement) {
        if (el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
        const a = el.querySelector && el.querySelector('a[href*="/status/"]');
        if (a) { art = el; break; }
      }
      if (!art) return null;
    }
    const wrap = v.closest('a[href*="/status/"]');
    if (wrap && art.contains(wrap)) {
      const id = statusIdFromHref(wrap.getAttribute("href"));
      if (id) return id;
    }
    const quotedOf = (node) => {
      const q = node.closest && node.closest('[data-testid="quoteTweet"], div[role="link"]');
      return q && art.contains(q) ? q : null;
    };
    const vQuote = quotedOf(v);
    const flat = [...art.querySelectorAll("*")];
    const indexOf = new Map(flat.map((el, i) => [el, i]));
    const vIndex = indexOf.get(v) || 0;
    let best = null;
    for (const a of art.querySelectorAll('a[href*="/status/"]')) {
      if (a.closest("article") !== art) continue; // nested article
      const href = a.getAttribute("href") || "";
      const id = statusIdFromHref(href);
      if (!id) continue;
      let score = 0;
      if (a.querySelector("time")) score += 1000; // timestamp = this tweet
      if (/\/(video|photo)\/\d+/.test(href)) score += 300; // media link
      const q = quotedOf(a);
      if (vQuote && q === vQuote) score += 500;
      else if (vQuote && !q) score -= 500;
      else if (!vQuote && q) score -= 500;
      score -= Math.min(400, Math.abs((indexOf.get(a) || 0) - vIndex) / 10);
      if (!best || score > best.score) best = { id, score };
    }
    if (best) return best.id;
    // Promoted/card items: article may hold no /status/ link; climb
    // ancestors while they hold only this one video.
    let el = art.parentElement;
    for (let i = 0; i < 8 && el; i++, el = el.parentElement) {
      if (el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
      const a = el.querySelector && el.querySelector('a[href*="/status/"]');
      if (a) {
        const id = statusIdFromHref(a.getAttribute("href"));
        if (id) return id;
      }
    }
    return null;
  }

  // Pick the media item matching the clicked video's poster. Poster URLs
  // (pbs.twimg.com/amplify_video_thumb/<id>/img/<stem>.jpg) share the id
  // and stem with media_url_https and the variant stream URLs.
  // Multiple medias + no poster match = ambiguous: return null (caller
  // alerts) instead of guessing the first one, unless allowFirst.
  function pickMedia(medias, poster, allowFirst) {
    if (!medias.length) return null;
    if (medias.length === 1) return medias[0];
    const tokens = (poster || "")
      .split(/[^A-Za-z0-9_-]+/)
      .filter((t) => t.length >= 8 && !["https", "twimg", "amplify_video_thumb", "ext_tw_video_thumb", "tweet_video_thumb"].includes(t));
    const matched = medias.find((m) => {
      const hay = [m.media_url_https || "", ...(m.video_info?.variants || []).map((x) => x.url || "")].join(" ");
      return tokens.some((t) => hay.includes(t));
    });
    if (matched) return matched;
    return allowFirst ? medias[0] : null;
  }


  // Syndication signature (v62): around 2026-12-18 X started
  // answering plain tweet-result requests with HTTP 403. The embed
  // widget now sends extra query params derived deterministically
  // from the tweet id, plus an Origin of platform.twitter.com
  // (set by the background proxy via DNR; fetch cannot set it).
  // Method learned from react-tweet PR #229 / ox-content PR #1705
  // reports; implemented here in our own code.
  function xSyndicationParams(id) {
    let seed = 9;
    for (const c of String(id)) seed = Math.imul(seed ^ c.charCodeAt(0), 9 ** 9);
    seed ^= seed >>> 9;
    const rand = () => {
      let h = (seed += 0x6d2b79f5);
      h = Math.imul(h ^ (h >>> 15), h | 1);
      h ^= h + Math.imul(h ^ (h >>> 7), h | 61);
      return ((h ^ (h >>> 14)) >>> 0) / 2 ** 32;
    };
    const byte = () => Math.floor(rand() * 256);
    const range = (lo, hi) => Number(((byte() * (hi - lo)) / 255 + lo).toFixed(2));
    const params = {};
    for (let i = 0; i < range(4, 10); i++) {
      const name = rand().toString(36).slice(2, 8);
      const digits = String(Number(id) * byte()).slice(-range(7, 15)).split("e")[0] || "-1";
      const reversed = [...digits].reverse().join("").replace(/0/g, "");
      params[name] = (Number(reversed) * Math.PI).toString(36).replace(".", "8");
    }
    return params;
  }
  function xSyndicationUrl(id) {
    const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
    const q = new URLSearchParams({ id: String(id), token, ...xSyndicationParams(id) });
    return "https://cdn.syndication.twimg.com/tweet-result?" + q.toString();
  }

  // X harvest (v34): timeline items sometimes carry no /status/ link
  // in the article (promoted/card/media-grid items), so findTweetId
  // returns null and the click died with Post not found, while other
  // tweets worked. a reference tool's x module runs MAIN-world and harvests
  // the page's GraphQL data: tweet rest_id/legacy.id_str ->
  // extended_entities.media[].video_info.variants (+ media_url_https
  // poster). We do the same (harvest.js) and match the click by
  // tweet id, else by poster / playing-file pathname, else
  // syndication. Unique match only — never another tweet's video.
  function xPosterKeys(u) {
    const keys = [];
    const str = String(u || "");
    const m = str.match(/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/(\d+)/);
    if (m) keys.push("thumb:" + m[1]);
    const stem = str.split(/[?#]/)[0].split("/").pop().replace(/\.[a-z0-9]+$/i, "");
    if (stem && stem.length >= 8) keys.push("stem:" + stem);
    return keys;
  }
  function xMediaOf(m) {
    if (!m || typeof m !== "object" || !m.video_info ||
        !Array.isArray(m.video_info.variants) || !m.video_info.variants.length) return null;
    return {
      poster: m.media_url_https || m.media_url || "",
      variants: m.video_info.variants.filter((x) => x && x.url)
        .map((x) => ({ url: x.url, content_type: x.content_type || "", bitrate: x.bitrate || 0 })),
      duration: (m.video_info.duration_millis || 0) / 1000,
      mediaKey: m.media_key || m.id_str || "",
    };
  }
  // External destination of a card/promoted item (e.g. a website
  // card pointing at youtube.com). Returns the bare domain or null.
  // twimg/x/twitter destinations are native, not external.
  function xExternalDomain(u) {
    if (typeof u !== "string" || !/^https?:\/\//.test(u)) return null;
    let host;
    try { host = new URL(u).hostname.toLowerCase().replace(/^www\./, ""); }
    catch (_) { return null; }
    if (/(^|\.)(x|twitter|twimg)\.com$/.test(host) || host === "t.co") return null;
    return host;
  }
  // Card binding_values: values are {string_value} / {image_value:{url}}.
  // Player cards carry the stream directly (player_stream_url /
  // player_url ending .m3u8/.mp4, amplify URLs); website cards only
  // carry card_url/app_url to an external site (the youtube.com ad).
  function xCardInfo(bv) {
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
        variants.push({
          url: str,
          content_type: path.endsWith(".m3u8") ? "application/x-mpegURL" : "video/mp4",
          bitrate: 0,
        });
      } else if (/card_url|app_url|destination|player_url|website_url/i.test(k)) {
        external = external || xExternalDomain(str);
      }
    }
    return { variants, poster, external };
  }
  // Walk GraphQL/legacy tweet objects; emit {id, media} per video,
  // plus {id, external} markers for cards with no native stream.
  // Tweet id only from tweet-shaped nodes (legacy.id_str, or rest_id
  // alongside legacy/core) so user rest_ids never key a video; the id
  // is inherited into card/unified_card subtrees (v34 parsed the card
  // standalone and lost it, so promoted videos never matched by id).
  function collectXItems(obj, out, depth, inheritedId) {
    out = out || []; depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 24 || out.length > 400) return out;
    if (Array.isArray(obj)) {
      for (const i of obj) collectXItems(i, out, depth + 1, inheritedId);
      return out;
    }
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
    const lists = [];
    for (const src of [obj, legacy]) {
      if (!src) continue;
      if (src.extended_entities && Array.isArray(src.extended_entities.media)) lists.push(src.extended_entities.media);
      else if (src.entities && Array.isArray(src.entities.media)) lists.push(src.entities.media);
    }
    if (obj.media_entities && typeof obj.media_entities === "object") {
      lists.push(Object.values(obj.media_entities));
    }
    const seenMedia = new Set();
    for (const list of lists) for (const m of list) {
      const media = xMediaOf(m);
      if (!media) continue;
      const k = media.mediaKey || media.poster || media.variants[0].url;
      if (seenMedia.has(k)) continue;
      seenMedia.add(k);
      pushMedia(media);
    }
    // Bare video_info node (card media, amplify objects).
    if (obj.video_info && Array.isArray(obj.video_info.variants)) {
      pushMedia(xMediaOf({
        video_info: obj.video_info,
        media_url_https: obj.media_url_https || obj.thumbnail_url || obj.poster_url || "",
        media_key: obj.media_key || "",
        id_str: obj.id_str || "",
      }));
    }
    // Cards live at card / card.legacy (a reference tool reads both);
    // binding_values likewise. Promoted metadata marks an ad.
    const cards = [obj.card, legacy && legacy.card].filter((c) => c && typeof c === "object");
    const promoted = obj.promoted_metadata || obj.promotedMetadata ||
      (legacy && (legacy.promoted_metadata || legacy.promotedMetadata));
    for (const card of cards) {
      const bvs = [card.binding_values, card.legacy && card.legacy.binding_values]
        .filter((b) => b && typeof b === "object");
      let cardExternal = xExternalDomain(card.url || (card.legacy && card.legacy.url) || "");
      for (const bv of bvs) {
        const info = xCardInfo(bv);
        cardExternal = cardExternal || info.external;
        if (info.variants.length) {
          pushMedia({ poster: info.poster, variants: info.variants, duration: 0, mediaKey: "" });
        }
        const uc = bv.unified_card && bv.unified_card.string_value;
        if (typeof uc === "string" && (uc.includes("media_entities") || uc.includes("video_info"))) {
          try { collectXItems(JSON.parse(uc), out, depth + 1, tweetId); } catch (_) {}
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
      collectXItems(v, out, depth + 1, inherit);
    }
    return out;
  }
  // Unique harvested media matching poster keys or playing file.
  function xMediaByPoster(items, poster) {
    const keys = xPosterKeys(poster);
    if (!keys.length) return null;
    const hits = [...new Map((items || [])
      .filter((it) => it && it.media &&
        xPosterKeys(it.media.poster).some((k) => keys.includes(k)))
      .map((it) => [it.media.mediaKey || it.media.poster, it])).values()];
    return hits.length === 1 ? hits[0] : null;
  }
  function xMediaBySrc(items, src) {
    if (!src || src.startsWith("blob:")) return null;
    const key = mediaPathKey(src);
    const hits = [...new Map((items || [])
      .filter((it) => it && it.media &&
        it.media.variants.some((x) => mediaPathKey(x.url) === key))
      .map((it) => [it.media.mediaKey || it.media.poster, it])).values()];
    return hits.length === 1 ? hits[0] : null;
  }
  // Unique harvested media whose duration matches the clicked
  // <video> (promoted/card items often have no poster/id match).
  function xMediaByDuration(items, duration) {
    if (!duration || !Number.isFinite(duration) || duration <= 0) return null;
    const tol = Math.max(1.2, duration * 0.03);
    const hits = [...new Map((items || [])
      .filter((it) => it && it.media && it.media.duration > 0 &&
        Math.abs(it.media.duration - duration) <= tol)
      .map((it) => [it.media.mediaKey || it.media.poster || it.media.variants[0].url, it])).values()];
    return hits.length === 1 ? hits[0] : null;
  }
  // Background-detected fallback for ads/cards whose stream never
  // appears in GraphQL/syndication: the player still fetches it, so
  // webRequest saw it. Match by poster thumb id in the stream URL
  // (amplify_video/<id>/... vs amplify_video_thumb/<id>/...), else
  // a unique recently-fetched stream group while this video plays,
  // else a unique mp4 plausible for the duration. Never guess
  // between two similar candidates.
  function xStreamGroupKey(u) {
    const m = String(u || "").match(/(?:amplify_video|ext_tw_video|tweet_video)\/(\d+)/);
    return m ? m[1] : mediaPathKey(u);
  }
  function xDetectedPick(found, opts) {
    const { poster, duration, now, playing } = opts || {};
    const t = now || Date.now();
    const m3u8 = dedupeCandidates((found && found.m3u8) || []);
    const mp4 = dedupeCandidates((found && found.mp4) || []);
    const thumbId = (String(poster || "").match(
      /(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/(\d+)/) || [])[1];
    if (thumbId) {
      const g = m3u8.filter((x) => xStreamGroupKey(x.url) === thumbId);
      if (g.length) return { kind: "m3u8", urls: g.map((x) => x.url) };
      const p = mp4.filter((x) => xStreamGroupKey(x.url) === thumbId);
      if (p.length === 1) return { kind: "mp4", url: p[0].url };
      if (p.length > 1) {
        const sorted = p.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
        if ((sorted[1].size || 0) < (sorted[0].size || 0) * 0.35) {
          return { kind: "mp4", url: sorted[0].url };
        }
      }
    }
    if (playing) {
      const recent = m3u8.filter((x) => x.time && t - x.time <= 20000);
      const groups = new Map();
      for (const x of recent) {
        const k = xStreamGroupKey(x.url);
        const g = groups.get(k) || { urls: [], latest: 0 };
        g.urls.push(x.url); g.latest = Math.max(g.latest, x.time || 0);
        groups.set(k, g);
      }
      const gs = [...groups.values()].sort((a, b) => b.latest - a.latest);
      if (gs.length === 1) return { kind: "m3u8", urls: gs[0].urls };
      if (gs.length > 1 && gs[0].latest - gs[1].latest >= 2500) {
        return { kind: "m3u8", urls: gs[0].urls };
      }
      const recentMp4 = pickRecentDetected(mp4, t) ||
        pickDetectedByDuration(mp4, duration, t);
      if (recentMp4) return { kind: "mp4", url: recentMp4.url };
    }
    return null;
  }

  // ---------- Instagram / Threads identification (pure, node-tested) ----------
  // a reference tool identifies a feed video by its post shortcode: article ->
  // /p/<code>/ or /reel/<code>/ link, then code -> video_versions from
  // the page's GraphQL data (harvest.js): shortcode -> media_id ->
  // video_versions. Poster filename
  // tokens do NOT match IG mp4 URLs (different CDN stems), which is
  // why the old generic menu listed every video on the page.

  function postCodeFromHref(href) {
    const m = (href || "").match(/\/(?:p|reel|reels|tv|post)\/([A-Za-z0-9_-]{5,})/);
    return m ? m[1] : null;
  }

  function findPostCode(v, pathname) {
    const fromPath = postCodeFromHref(pathname);
    if (fromPath) return fromPath;
    const wrap = v.closest && v.closest("a[href]");
    const wrapCode = wrap && postCodeFromHref(wrap.getAttribute("href"));
    if (wrapCode) return wrapCode;
    const art = v.closest && v.closest("article");
    if (!art) return null;
    let best = null;
    for (const a of art.querySelectorAll("a[href]")) {
      if (a.closest("article") !== art) continue;
      const code = postCodeFromHref(a.getAttribute("href"));
      if (!code) continue;
      let score = 0;
      if (a.querySelector && a.querySelector("time")) score += 1000;
      if (/\/(reel|reels)\//.test(a.getAttribute("href"))) score += 100;
      if (!best || score > best.score) best = { code, score };
    }
    return best ? best.code : null;
  }

  // Canonical form for dedupe: IG serves the same file with different
  // bytestart/byteend range params; those are one video, not many.
  function canonicalMediaUrl(u) {
    try {
      const x = new URL(u);
      x.searchParams.delete("bytestart");
      x.searchParams.delete("byteend");
      return x.href;
    } catch (_) { return u; }
  }
  // Same IG file, different signed query (oh/oe/bytestart): identity
  // is origin+pathname. Comparing full URLs made currentSrc matching
  // miss, and identification fell through to guessing.
  function mediaPathKey(u) {
    try { const x = new URL(u); return x.origin + x.pathname; } catch (_) { return u; }
  }
  function dedupeCandidates(list) {
    const byKey = new Map();
    for (const x of list) {
      const item = typeof x === "string" ? { url: x, size: 0 } : x;
      const key = canonicalMediaUrl(item.url);
      const prev = byKey.get(key);
      if (!prev) byKey.set(key, { ...item, url: key });
      else {
        // Keep max size AND latest detection time (recency matters).
        const keep = (item.size || 0) > (prev.size || 0) ? { ...item, url: key } : prev;
        keep.time = Math.max(prev.time || 0, item.time || 0) || keep.time;
        byKey.set(key, keep);
      }
    }
    return [...byKey.values()];
  }

  // Match detected mp4s to the clicked video: exact currentSrc first,
  // then long id tokens from poster/currentSrc appearing in the URL.
  function matchCandidates(list, poster, currentSrc) {
    const candidates = dedupeCandidates(list);
    const direct = [currentSrc].filter((s) => s && !s.startsWith("blob:"));
    let matched = candidates.filter((x) => direct.some((s) => mediaPathKey(s) === mediaPathKey(x.url)));
    if (matched.length) return matched;
    const tokens = [poster || "", currentSrc || ""]
      .flatMap((s) => s.split(/[^A-Za-z0-9_-]+/))
      .filter((t) => t.length >= 10 && /\d/.test(t));
    matched = candidates.filter((x) => tokens.some((t) => x.url.includes(t)));
    return matched;
  }


  // Direct mp4 on the element itself (ads/sponsored posts have no
  // post code; a reference tool simply skips those articles, we fall back to
  // the playing file). IG range params stripped = full file.
  function directMp4Url(src) {
    if (!src || src.startsWith("blob:")) return null;
    try {
      const u = new URL(src);
      if (!u.pathname.toLowerCase().endsWith(".mp4")) return null;
      return canonicalMediaUrl(src);
    } catch (_) { return null; }
  }
  // Harvested renditions whose URL is the file now playing.
  function renditionsBySrc(map, src) {
    const direct = directMp4Url(src);
    if (!direct) return null;
    const key = mediaPathKey(direct);
    const hits = [...new Set([...map.values()].filter(
      (r) => r && r.some((x) => mediaPathKey(x.url) === key)))];
    return hits.length === 1 ? hits[0] : null; // ambiguous: never guess
  }
  // Does this rendition list contain the file now playing?
  function renditionsContainSrc(renditions, src) {
    const direct = directMp4Url(src || "");
    if (!direct || !renditions) return false;
    const key = mediaPathKey(direct);
    return renditions.some((x) => mediaPathKey(x.url) === key);
  }


  // IG ads/sponsored posts: no post code in the article (a reference tool
  // gives those articles no button at all), the player is MSE
  // (blob: currentSrc), and the media often carries only a DASH
  // manifest (video_dash_manifest) instead of video_versions.
  // a reference tool parses that manifest into video variants + one audio
  // variant and muxes client-side; we do the same with mp4box.
  // IG downloads that only play in IINA, not QuickTime (v36 honest
  // cause): it IS clarity-related. Meta now encodes the top IG
  // renditions in VP9 / AV1 (sometimes HEVC) while lower renditions
  // may still be H.264; QuickTime has no VP9/AV1 decoder, IINA does.
  // v35 "prefer H.264" never fired for video_versions: those objects
  // carry no codec field and the CDN URL hides the codec inside the
  // base64 `efg` param (JSON with vencode_tag), so every rendition
  // was codec=null and sorting fell back to height = VP9 top pick.
  // Fix: decode efg/vencode_tag, and probe the actual mp4 header
  // (stsd sample entry) before showing the menu.
  function decodeEfgTag(str) {
    const m = String(str || "").match(/[?&]efg=([^&]+)/);
    if (!m) return "";
    try {
      let b64 = decodeURIComponent(m[1]).replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const json = JSON.parse(atob(b64));
      return String(json.vencode_tag || json.vencodeTag || "");
    } catch (_) { return ""; }
  }
  function codecOf(str) {
    const raw = String(str || "");
    const t = (raw + " " + decodeEfgTag(raw)).toLowerCase();
    // Token-boundary matches: a bare /av1/ hits random signed-URL
    // hashes. Sample-entry fourccs (avc1/hvc1/hev1/av01/vp09) and
    // vencode_tag tokens (…_vp9_…, …_av1_…, …_h264_…) are exact.
    if (/vp09|(?:^|[^a-z0-9])vp9(?:[^a-z0-9]|$)/.test(t)) return "vp9";
    if (/av01|(?:^|[^a-z0-9])av1(?:[^a-z0-9]|$)/.test(t)) return "av1";
    if (/hvc1|hev1|(?:^|[^a-z0-9])(?:hevc|h265|h\.265)(?:[^a-z0-9]|$)/.test(t)) return "hevc";
    if (/avc1|avc3|(?:^|[^a-z0-9])(?:avc|h264|h\.264)(?:[^a-z0-9]|$)/.test(t)) return "h264";
    return null;
  }
  // Parse an mp4 (or fMP4 init) header buffer: ftyp brands + stsd
  // sample-entry types. This is ground truth for the codec, unlike
  // URL guessing. Works on a head range as long as moov is in it
  // (Meta progressive/DASH files put moov first for streaming).
  function parseMp4Info(buffer) {
    const out = { brands: [], entries: [], videoCodec: null };
    if (!buffer || buffer.byteLength < 16) return out;
    const view = new DataView(buffer);
    const u8 = new Uint8Array(buffer);
    const typeAt = (off) => String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    const entryCodec = { avc1: "h264", avc3: "h264", hvc1: "hevc", hev1: "hevc",
      av01: "av1", vp09: "vp9" };
    const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
    const walk = (start, end, depth) => {
      let off = start;
      while (off + 8 <= end && off + 8 <= buffer.byteLength) {
        let size = view.getUint32(off);
        const type = typeAt(off + 4);
        let head = 8;
        if (size === 1) { // 64-bit largesize
          if (off + 16 > buffer.byteLength) break;
          size = Number(view.getBigUint64(off + 8)); head = 16;
        } else if (size === 0) size = end - off;
        if (size < head) break;
        const boxEnd = Math.min(off + size, end, buffer.byteLength);
        if (type === "ftyp" || type === "styp") {
          for (let i = off + head; i + 4 <= boxEnd; i += 4) {
            if (i === off + head + 4) continue; // minor_version
            out.brands.push(typeAt(i));
          }
        } else if (type === "stsd") {
          // version/flags(4) + entry_count(4), then size+type entries
          let e = off + head + 8;
          const count = e - 4 + 4 <= boxEnd ? view.getUint32(off + head + 4) : 0;
          for (let i = 0; i < count && e + 8 <= boxEnd; i++) {
            const esize = view.getUint32(e);
            const etype = typeAt(e + 4);
            out.entries.push(etype);
            if (!out.videoCodec && entryCodec[etype]) out.videoCodec = entryCodec[etype];
            if (esize < 8) break;
            e += esize;
          }
        } else if (containers.has(type) && depth < 8) {
          walk(off + head, boxEnd, depth + 1);
        }
        if (off + size <= off) break;
        off += size;
      }
    };
    walk(0, buffer.byteLength, 0);
    if (!out.entries.length) {
      // Tail slice (moov at end of file): scan for a plausible moov
      // box header and walk just that box.
      for (let i = 4; i + 4 <= buffer.byteLength; i++) {
        if (typeAt(i) !== "moov") continue;
        const size = view.getUint32(i - 4);
        if (size < 16 || i - 4 + size > buffer.byteLength + 8) continue;
        walk(i - 4, Math.min(i - 4 + size, buffer.byteLength), 0);
        if (out.entries.length) break;
      }
    }
    return out;
  }
  function codecRank(c) {
    return c === "h264" ? 0 : !c ? 1 : 2;
  }
  // Menu/default order: highest H.264 first, then unknown codec,
  // then HEVC/AV1 (labelled, still downloadable on purpose).
  // Meta lists the same rendition many times (different signed URLs,
  // same resolution+codec). Keep one per resolution+codec, highest
  // bandwidth wins; unknown height/codec stay distinct by file.
  function dedupeRenditions(renditions) {
    const best = new Map();
    for (const r of renditions || []) {
      if (!r || !r.url) continue;
      const key = (r.height || r.width) && r.codec
        ? (r.width || 0) + "x" + (r.height || 0) + "|" + r.codec
        : "url|" + mediaPathKey(r.url);
      const prev = best.get(key);
      if (!prev || (r.bandwidth || 0) > (prev.bandwidth || 0)) best.set(key, r);
    }
    return [...best.values()];
  }
  function sortIgRenditions(renditions) {
    return dedupeRenditions(renditions).sort((a, b) =>
      (codecRank(a.codec) - codecRank(b.codec)) ||
      ((b.height || 0) - (a.height || 0)) ||
      ((b.bandwidth || 0) - (a.bandwidth || 0)));
  }
  // Ground-truth codec probe: range-fetch the file head and read
  // the stsd sample entry. Cached per file; failures stay unknown.
  const codecProbeCache = new Map();
  async function probeRenditionCodec(r) {
    if (!r || r.codec) return r;
    const key = mediaPathKey(r.url);
    if (codecProbeCache.has(key)) { r.codec = codecProbeCache.get(key); return r; }
    try {
      const head = await Promise.race([
        proxyFetch(canonicalMediaUrl(r.url), { offset: 0, length: 524288 }),
        new Promise((_, rej) => setTimeout(() => rej(new Error("probe timeout")), 5000)),
      ]);
      const buf = head.status === 206 ? head.buffer
        : head.buffer.slice(0, 524288);
      r.codec = parseMp4Info(buf).videoCodec;
      if (!r.codec && head.total && head.total > buf.byteLength) {
        // moov at end of file: probe the tail too.
        const tailLen = Math.min(524288, head.total);
        const tail = await proxyFetch(canonicalMediaUrl(r.url),
          { offset: head.total - tailLen, length: tailLen });
        if (tail.status === 206) r.codec = parseMp4Info(tail.buffer).videoCodec;
      }
      r.codec = r.codec || codecOf(r.url);
    } catch (_) { r.codec = codecOf(r.url); }
    codecProbeCache.set(key, r.codec);
    return r;
  }
  async function probeRenditions(list) {
    await Promise.all((list || []).slice(0, 10).map((r) => probeRenditionCodec(r)));
    return list;
  }
  function codecLabel(r) {
    if (!r.codec) return "";
    const name = r.codec.toUpperCase();
    return r.codec === "h264" ? " " + name + " QuickTime OK"
      : " " + name + " no QuickTime / IINA OK";
  }
  function parseDashManifest(xml) {
    const out = { video: [], audio: null };
    if (typeof xml !== "string" || !xml.includes("MPD")) return out;
    const dec = (u) => u.replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();
    for (const set of xml.split(/<AdaptationSet[\s>]/).slice(1)) {
      const setHead = set.slice(0, set.indexOf(">"));
      const setMime = (setHead.match(/mimeType="([^"]+)"/) || [])[1] || "";
      const setCodecs = (setHead.match(/codecs="([^"]+)"/) || [])[1] || "";
      for (const rep of set.split(/<Representation[\s>]/).slice(1)) {
        const head = rep.slice(0, rep.indexOf(">"));
        const mime = (head.match(/mimeType="([^"]+)"/) || [])[1] || setMime;
        const base = rep.match(/<BaseURL>([^<]+)<\/BaseURL>/);
        if (!base) continue;
        const url = dec(base[1]);
        if (!url.startsWith("http")) continue;
        const bandwidth = Number((head.match(/bandwidth="(\d+)"/) || [])[1]) || 0;
        if (mime.startsWith("audio")) {
          if (!out.audio || bandwidth > out.audio.bandwidth) out.audio = { url, bandwidth };
        } else if (mime.startsWith("video")) {
          out.video.push({ url, bandwidth,
            codec: codecOf((head.match(/codecs="([^"]+)"/) || [])[1] || setCodecs || url),
            width: Number((head.match(/width="(\d+)"/) || [])[1]) || 0,
            height: Number((head.match(/height="(\d+)"/) || [])[1]) || 0 });
        }
      }
    }
    out.video = sortIgRenditions(out.video);
    return out;
  }
  // Detected mp4s (background webRequest) tied to harvested
  // renditions by pathname. v31 required exactly ONE harvested list
  // among ALL detected files — on a feed page many posts' files are
  // detected, so that almost never held and ads fell through to the
  // alert. Now: only recently-detected files count, and the list
  // whose file was detected most recently wins if it is clearly the
  // latest (or the only recent one).
  function matchDetectedToHarvest(detected, map, now, windowMs) {
    const win = windowMs || 45000;
    const t = now || Date.now();
    let recent = (detected || []).filter((x) => x && (x.url || x) &&
      (!x.time || t - x.time <= win));
    if (!recent.length) recent = (detected || []).filter((x) => x && (x.url || x));
    if (!recent.length) return null;
    const latestByPath = new Map();
    for (const x of recent) {
      const k = mediaPathKey(x.url || x);
      latestByPath.set(k, Math.max(latestByPath.get(k) || 0, x.time || 0));
    }
    const scored = [];
    for (const r of new Set(map.values())) {
      if (!r || !r.length) continue;
      let latest = 0, hit = false;
      for (const x of r) {
        const lt = latestByPath.get(mediaPathKey(x.url));
        if (lt !== undefined) { hit = true; latest = Math.max(latest, lt); }
        if (x.audioUrl) {
          const at = latestByPath.get(mediaPathKey(x.audioUrl));
          if (at !== undefined) { hit = true; latest = Math.max(latest, at); }
        }
      }
      if (hit) scored.push({ r, latest });
    }
    if (!scored.length) return null;
    scored.sort((a, b) => b.latest - a.latest);
    if (scored.length === 1) return scored[0].r;
    // Several lists have recent files (feed autoplay): only trust
    // the newest if it was fetched clearly after the runner-up.
    return scored[0].latest - scored[1].latest >= 2500 ? scored[0].r : null;
  }
  // MSE/blob player: the file being fetched right now is the one
  // playing. DASH ads fetch a video rep + a much smaller audio rep,
  // so two distinct paths is normal — pick the big one. Two similar
  // video-sized files = another post autoplaying too: ambiguous.
  function pickRecentDetected(detected, now, windowMs) {
    const win = windowMs || 20000;
    const recent = dedupeCandidates((detected || []).filter(
      (x) => x && x.time && now - x.time <= win));
    const byPath = new Map();
    for (const x of recent) {
      const k = mediaPathKey(x.url), prev = byPath.get(k);
      if (!prev || (x.time || 0) > (prev.time || 0)) byPath.set(k, x);
    }
    const paths = [...byPath.values()].sort((a, b) => (b.size || 0) - (a.size || 0));
    if (!paths.length) return null;
    if (paths.length === 1) return paths[0];
    const big = paths[0], second = paths[1];
    if ((big.size || 0) >= 1000000 && (second.size || 0) < (big.size || 0) * 0.35) return big;
    return null;
  }
  // Duration matching: the clicked <video>.duration is known even
  // for MSE ads. Harvested renditions carry the media duration;
  // a unique harvested list with (nearly) that duration — ideally
  // corroborated by a detected file size ~= bandwidth*duration —
  // is this video.
  function mediaDurationOf(obj) {
    if (!obj || typeof obj !== "object") return 0;
    for (const k of ["video_duration", "duration", "video_duration_in_sec",
                     "duration_in_sec", "duration_seconds", "videoDuration"]) {
      const n = Number(obj[k]);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  }
  function pickByDuration(map, duration, detected, now) {
    if (!duration || !Number.isFinite(duration) || duration <= 0) return null;
    const tol = Math.max(1.2, duration * 0.03);
    const hits = [];
    for (const r of new Set(map.values())) {
      if (!r || !r.length) continue;
      const d = r.map((x) => x.duration || 0).find((x) => x > 0) || 0;
      if (d && Math.abs(d - duration) <= tol) hits.push(r);
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1 && detected && detected.length) {
      // Corroborate by detected pathname (recent first).
      const byDetected = matchDetectedToHarvest(detected,
        new Map(hits.map((r, i) => [String(i), r])), now);
      if (byDetected) return byDetected;
      // Or by size: detected size ~= bandwidth * duration / 8.
      const sizes = (detected || []).map((x) => x.size || 0).filter((s) => s > 0);
      const sized = hits.filter((r) => r.some((x) => x.bandwidth &&
        sizes.some((s) => Math.abs(s - x.bandwidth * duration / 8) <
          Math.max(300000, x.bandwidth * duration / 8 * 0.3))));
      if (sized.length === 1) return sized[0];
    }
    return null;
  }
  // Detected-file duration plausibility: size/duration must look
  // like a video bitrate, and the file must be recent. Unique only.
  function pickDetectedByDuration(detected, duration, now, windowMs) {
    if (!duration || duration <= 0) return null;
    const win = windowMs || 30000;
    const recent = dedupeCandidates((detected || []).filter(
      (x) => x && x.time && now - x.time <= win && (x.size || 0) >= 300000));
    const plausible = recent.filter((x) => {
      const bps = x.size * 8 / duration;
      return bps >= 150000 && bps <= 30000000;
    });
    const byPath = new Map();
    for (const x of plausible) byPath.set(mediaPathKey(x.url), x);
    const paths = [...byPath.values()].sort((a, b) => (b.size || 0) - (a.size || 0));
    if (!paths.length) return null;
    if (paths.length === 1) return paths[0];
    // Video rep + small audio rep: big one wins (same rule as recent).
    if ((paths[1].size || 0) < (paths[0].size || 0) * 0.35) return paths[0];
    return null;
  }

  // Collect code -> renditions from any IG JSON blob (GraphQL, clips
  // connection edges[].node.media, embedded SSR scripts). code/pk may
  // sit on an ancestor of the video_versions object, so inherit it.
  // Carousel posts: children have no code of their own, only pk.
  // Keying them by the parent code made each child overwrite the
  // previous one, so every click downloaded the LAST video. a reference tool
  // iterates carousel_media children individually; we key each child
  // as "<code>#<index>" (1-based over all children, matching the
  // ?img_index= URL param) plus its own pk, and keep its poster URL
  // so the clicked slide can be matched by cover image too.
  function igPoster(obj) {
    const cands = obj && obj.image_versions2 && obj.image_versions2.candidates;
    if (Array.isArray(cands) && cands[0] && typeof cands[0].url === "string") return cands[0].url;
    for (const k of ["thumbnail_url", "display_url", "thumbnail_src", "image_url", "poster_url"]) {
      if (obj && typeof obj[k] === "string" && obj[k].startsWith("http")) return obj[k];
    }
    const img = obj && obj.image_versions2 && obj.image_versions2.additional_candidates;
    if (img) for (const v of Object.values(img)) {
      if (v && typeof v.url === "string") return v.url;
    }
    return null;
  }
  function igPosterStems(obj) {
    const stems = new Set();
    const cands = obj && obj.image_versions2 && obj.image_versions2.candidates;
    if (Array.isArray(cands)) for (const cd of cands) {
      const s = cd && posterStem(cd.url || "");
      if (s && s.length >= 6) stems.add(s);
    }
    const p = igPoster(obj);
    const s = p && posterStem(p);
    if (s && s.length >= 6) stems.add(s);
    return [...stems];
  }
  function collectIG(obj, out, depth, inherited) {
    out = out || new Map(); depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 24) return out;
    if (Array.isArray(obj)) { for (const i of obj) collectIG(i, out, depth + 1, inherited); return out; }
    const ownCode = obj.code || obj.shortcode || null;
    const code = ownCode || (inherited && inherited.code) || null;
    const pk = obj.pk || obj.id || obj.media_id || obj.video_id || null; // never inherit pk: parent pk key was overwritten by each carousel child
    const duration = mediaDurationOf(obj) || (inherited && inherited.duration) || 0;
    // Index only applies while inside a carousel child subtree; a
    // nested object with its own code starts fresh.
    const index = ownCode ? null : (inherited && inherited.index) || null;
    const poster = igPoster(obj) || (inherited && inherited.poster) || null;
    const key = code ? (index ? code + "#" + index : code) : null;
    const versions = obj.video_versions;
    let renditions = [];
    if (Array.isArray(versions) && versions.length) {
      renditions = versions.filter((x) => x && typeof x.url === "string")
        .map((x) => ({ url: x.url, width: x.width || 0, height: x.height || 0, poster, duration,
          codec: codecOf(x.codec || x.codecs || x.video_codec || x.url),
          bandwidth: x.bandwidth || x.bitrate || 0 }));
    }
    // Ad media may have ONLY a DASH manifest: video reps + separate
    // audio rep, muxed at download time via audioUrl.
    const dashXml = [obj.video_dash_manifest, obj.dash_manifest, obj.dashManifest]
      .find((s) => typeof s === "string" && s.includes("MPD"));
    if (dashXml) {
      const dash = parseDashManifest(dashXml);
      for (const dv of dash.video) {
        if (!renditions.some((r) => mediaPathKey(r.url) === mediaPathKey(dv.url))) {
          renditions.push({ url: dv.url, width: dv.width, height: dv.height, poster, duration,
            codec: dv.codec || null,
            bandwidth: dv.bandwidth || 0, audioUrl: dash.audio ? dash.audio.url : null });
        }
      }
    }
    if (renditions.length) {
      const stems = igPosterStems(obj);
      for (const r of renditions) if (!r.posterStems) r.posterStems = stems;
      if (key) out.set(key, renditions);
      if (pk) out.set("pk:" + pk, renditions);
      // Sponsored/ad media: no code, maybe no pk. Key by ad id and
      // by cover-image stem so the clicked article can be matched
      // by its poster even when currentSrc is a blob.
      const adId = obj.ad_id || obj.adid || (obj.sponsored_data && obj.sponsored_data.ad_id) ||
        (obj.injected && obj.injected.ad_id) ||
        (inherited && inherited.adId) || null;
      if (adId) out.set("ad:" + adId, renditions);
      for (const stem of stems) {
        if (!out.has("poster:" + stem)) out.set("poster:" + stem, renditions);
      }
      const stem = posterStem(poster || "");
      if (stem && stem.length >= 6 && !out.has("poster:" + stem)) out.set("poster:" + stem, renditions);
    }
    if (typeof obj.video_url === "string") {
      const r = [{ url: obj.video_url, width: 0, height: 0, poster }];
      if (key && !out.has(key)) out.set(key, r);
      if (pk && !out.has("pk:" + pk)) out.set("pk:" + pk, r);
      const stem = posterStem(poster || "");
      if (stem && stem.length >= 6 && !out.has("poster:" + stem)) out.set("poster:" + stem, r);
    }
    for (const [k, val] of Object.entries(obj)) {
      if (typeof val === "string" && val.length > 40 && val.length < 4000000 &&
          (val.includes("video_versions") || val.includes("MPD")) &&
          (val.trimStart().startsWith("{") || val.trimStart().startsWith("["))) {
        try { collectIG(JSON.parse(val), out, depth + 1, { code, pk: null, index, poster, duration }); } catch (_) {}
      } else if (k === "carousel_media" && Array.isArray(val)) {
        val.forEach((child, i) =>
          collectIG(child, out, depth + 1, { code, pk: null, index: i + 1, poster: null, duration: 0 }));
      } else {
        collectIG(val, out, depth + 1, { code, pk: null, index, poster, duration,
          adId: obj.ad_id || (obj.sponsored_data && obj.sponsored_data.ad_id) ||
            (obj.injected && obj.injected.ad_id) || (inherited && inherited.adId) || null });
      }
    }
    return out;
  }
  // Children of a carousel post: [{index, renditions}] sorted.
  function carouselChildren(map, code) {
    if (!code) return [];
    const out = [];
    for (const [k, r] of map) {
      const m = k.match(/^(.+)#(\d+)$/);
      if (m && m[1] === code && r && r.length) out.push({ index: Number(m[2]), renditions: r });
    }
    return out.sort((a, b) => a.index - b.index);
  }
  function posterStem(u) {
    try {
      const base = new URL(u).pathname.split("/").pop() || "";
      return base.replace(/\.[a-z0-9]+$/i, "");
    } catch (_) { return ""; }
  }
  // Pick the clicked carousel child's renditions: playing file first,
  // then cover image, then ?img_index=, then ordinal among the
  // article's <video> elements (nth video = nth video child).
  function pickCarouselRenditions(map, code, opts) {
    const children = carouselChildren(map, code);
    if (!children.length) return null;
    if (children.length === 1) return children[0].renditions;
    const { src, poster, imgIndex, slideIndex } = opts || {};
    const direct = directMp4Url(src || "");
    if (direct) {
      const key = mediaPathKey(direct);
      const hits = children.filter((ch) =>
        ch.renditions.some((x) => mediaPathKey(x.url) === key));
      if (hits.length === 1) return hits[0].renditions;
      if (hits.length > 1) return null;
    }
    const stem = posterStem(poster || "");
    if (stem) {
      const hit = children.find((ch) => ch.renditions.some((x) => {
        const s = posterStem(x.poster || "");
        return s && (s === stem || s.split("_")[0] === stem.split("_")[0]);
      }));
      if (hit) return hit.renditions;
    }
    if (imgIndex) {
      const hit = children.find((ch) => ch.index === imgIndex);
      if (hit) return hit.renditions;
    }
    // Visible slide position in the carousel DOM (1-based, images
    // count too, matching child index / ?img_index=).
    if (slideIndex) {
      const hit = children.find((ch) => ch.index === slideIndex);
      if (hit) return hit.renditions;
    }
    // No ordinal fallback: IG reuses ONE <video> element for the
    // whole carousel, so "nth video" is always 0 and silently
    // downloaded the first video child whatever slide was showing.
    return null;
  }
  // Which carousel slide is showing? Feed carousels use DIV slides
  // (not <li>), the player is MSE (blob src), and there is no
  // ?img_index= in feed — so the old LI-only check returned null
  // and the picker listed every video. Use any signal that works:
  // dots indicator, track transform, visible-slide rect overlap,
  // slide sibling position. Picker only if all fail.
  function parseTranslateX(t) {
    if (!t || t === "none") return 0;
    let m = t.match(/matrix3d\(([^)]+)\)/);
    if (m) { const parts = m[1].split(",").map(Number); return parts[12] || 0; }
    m = t.match(/matrix\(([^)]+)\)/);
    if (m) { const parts = m[1].split(",").map(Number); return parts[4] || 0; }
    m = t.match(/translateX\((-?[\d.]+)px\)/) || t.match(/translate\((-?[\d.]+)px/);
    return m ? Number(m[1]) : 0;
  }
  function slideIndexFromTransform(tx, slideWidth, maxIndex) {
    if (!slideWidth || slideWidth < 40) return null;
    const idx = Math.round(-tx / slideWidth) + 1;
    if (idx < 1 || (maxIndex && idx > maxIndex)) return null;
    // Reject transforms that are not near a whole-slide offset
    // (mid-swipe / unrelated transforms).
    if (Math.abs(-tx - (idx - 1) * slideWidth) > slideWidth * 0.35) return null;
    return idx;
  }
  function rectOverlapRatio(r, clip) {
    if (!r || !clip || r.width <= 0 || r.height <= 0) return 0;
    const w = Math.min(r.right, clip.right) - Math.max(r.left, clip.left);
    const h = Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top);
    if (w <= 0 || h <= 0) return 0;
    return (w * h) / (r.width * r.height);
  }
  function slideIndexFromRects(rects, viewport) {
    if (!rects || rects.length < 2 || !viewport) return null;
    let best = -1, bestRatio = 0, secondRatio = 0;
    rects.forEach((r, i) => {
      const ratio = rectOverlapRatio(r, viewport);
      if (ratio > bestRatio) { secondRatio = bestRatio; bestRatio = ratio; best = i; }
      else if (ratio > secondRatio) secondRatio = ratio;
    });
    if (best < 0 || bestRatio < 0.5 || bestRatio - secondRatio < 0.2) return null;
    return best + 1;
  }
  // Dots: exactly one dot looks different (active colour/opacity).
  function activeDotIndex(signatures) {
    if (!signatures || signatures.length < 2) return null;
    const counts = new Map();
    for (const sig of signatures) counts.set(sig, (counts.get(sig) || 0) + 1);
    if (counts.size !== 2) return null;
    const odd = signatures.findIndex((sig) => counts.get(sig) === 1);
    return odd >= 0 ? odd + 1 : null;
  }
  function chooseSlideIndex(signals, maxIndex) {
    for (const key of ["dots", "transform", "visible", "sibling"]) {
      const idx = signals && signals[key];
      if (idx && idx >= 1 && (!maxIndex || idx <= maxIndex)) return idx;
    }
    return null;
  }
  // Slide elements around this video: an ancestor whose siblings
  // are same-sized slides each holding a video or image. Stops at
  // <article> so neighbouring posts are never counted as slides.
  function slideElementsOf(v) {
    const art = v.closest && v.closest("article");
    let el = v, best = null;
    for (let i = 0; i < 14 && el && el.parentElement && el !== art; i++) {
      const parent = el.parentElement;
      const sibs = [...parent.children].filter((c) => c !== el || true);
      if (sibs.length >= 2 && sibs.length <= 30) {
        const r0 = el.getBoundingClientRect && el.getBoundingClientRect();
        if (r0 && r0.width >= 80 && r0.height >= 60) {
          const slides = sibs.filter((c) => {
            if (!c.querySelector || !c.querySelector("video,img")) return false;
            const r = c.getBoundingClientRect();
            return r.width >= 80 && r.height >= 60 &&
              Math.abs(r.width - r0.width) <= r0.width * 0.25 &&
              Math.abs(r.height - r0.height) <= r0.height * 0.35;
          });
          const idx = slides.indexOf(el);
          if (idx >= 0 && slides.length >= 2 &&
              slides.filter((c) => c.querySelector("video")).length >= 1) {
            // Prefer the level with the most slides (the track),
            // not an inner wrapper level.
            if (!best || slides.length > best.slides.length) {
              best = { slides, slideEl: el, index: idx + 1, track: parent };
            }
          }
        }
      }
      el = parent;
    }
    return best;
  }
  function slideIndexOf(v) {
    let el = v;
    for (let i = 0; i < 12 && el; i++) {
      if (el.tagName === "LI" && el.parentElement) {
        const sibs = [...el.parentElement.children].filter((c) => c.tagName === "LI");
        const idx = sibs.indexOf(el);
        if (idx >= 0 && sibs.length > 1) return idx + 1;
      }
      el = el.parentElement;
    }
    const found = slideElementsOf(v);
    return found ? found.index : null;
  }
  function dotsIndexOf(v, maxIndex) {
    const root = (v.closest && v.closest("article")) || document;
    if (!root.querySelectorAll) return null;
    let best = null;
    for (const parent of root.querySelectorAll("div,ul,ol")) {
      const kids = [...parent.children];
      if (kids.length < 2 || kids.length > 30) continue;
      if (maxIndex && kids.length < maxIndex) continue; // capped dots can't map
      const sigs = [];
      let ok = true;
      for (const kid of kids) {
        const r = kid.getBoundingClientRect && kid.getBoundingClientRect();
        if (!r || r.width < 3 || r.width > 14 || r.height < 3 || r.height > 14 ||
            Math.abs(r.width - r.height) > 4) { ok = false; break; }
        const cs = getComputedStyle(kid);
        const marked = kid.getAttribute && (kid.getAttribute("aria-current") ||
          kid.getAttribute("aria-selected") === "true");
        sigs.push(marked ? "active" : cs.backgroundColor + "|" + cs.opacity);
      }
      if (!ok) continue;
      const idx = activeDotIndex(sigs);
      if (idx && (!maxIndex || idx <= maxIndex)) {
        // Prefer the group whose size best matches the post.
        if (!best || kids.length > best.count) best = { idx, count: kids.length };
      }
    }
    return best ? best.idx : null;
  }
  function carouselSlideIndex(v, maxIndex) {
    const found = slideElementsOf(v);
    const slideWidth = found ? found.slideEl.getBoundingClientRect().width
      : (v.getBoundingClientRect && v.getBoundingClientRect().width);
    let transform = null;
    let el = found ? found.track : v;
    const art = v.closest && v.closest("article");
    for (let i = 0; i < 6 && el && el !== art; i++) {
      const tx = parseTranslateX(getComputedStyle(el).transform);
      if (tx) { transform = slideIndexFromTransform(tx, slideWidth, maxIndex); if (transform) break; }
      el = el.parentElement;
    }
    let visible = null;
    if (found) {
      // Viewport = nearest clipping ancestor above the track.
      let vp = null, node = found.track.parentElement;
      for (let i = 0; i < 6 && node; i++) {
        const cs = getComputedStyle(node);
        if (/hidden|clip|auto|scroll/.test(cs.overflowX + cs.overflow)) { vp = node; break; }
        node = node.parentElement;
      }
      const viewport = (vp || art || found.track.parentElement).getBoundingClientRect();
      visible = slideIndexFromRects(
        found.slides.map((c) => c.getBoundingClientRect()), viewport);
    }
    return chooseSlideIndex({
      dots: dotsIndexOf(v, maxIndex),
      transform,
      visible,
      sibling: found ? found.index : slideIndexOf(v),
    }, maxIndex);
  }
  // Cover image near the video (v.poster is often empty on IG; the
  // slide contains an <img> poster overlay).
  function posterNear(v) {
    if (v.poster) return v.poster;
    // v31 took the first <img> in an ancestor — often the account
    // avatar, which never matches the harvested cover. Prefer the
    // largest image overlapping the video (the cover overlay), then
    // the largest image in the article.
    try {
      const vr = v.getBoundingClientRect ? v.getBoundingClientRect() : null;
      let el = v, best = null, bestScore = 0;
      for (let i = 0; i < 10 && el; i++) {
        el = el.parentElement;
        if (!el || !el.querySelectorAll) break;
        if (el.querySelectorAll("video").length > 1 && !(el.tagName === "ARTICLE")) break;
        for (const img of el.querySelectorAll("img[src]")) {
          const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
          const w = r ? r.width : (img.naturalWidth || 0);
          const h = r ? r.height : (img.naturalHeight || 0);
          if (w < 80 || h < 80) continue; // avatar / icon
          let score = w * h;
          if (vr && r) {
            const ox = Math.max(0, Math.min(vr.right, r.right) - Math.max(vr.left, r.left));
            const oy = Math.max(0, Math.min(vr.bottom, r.bottom) - Math.max(vr.top, r.top));
            score = ox * oy * 4 + score / 1000;
          }
          if (score > bestScore) { bestScore = score; best = img; }
        }
        if (best && el.tagName === "ARTICLE") break;
        if (best && i >= 3) break;
      }
      if (best) {
        // srcset's largest candidate shares the cover stem.
        const ss = best.getAttribute && best.getAttribute("srcset");
        if (ss) {
          const parts = ss.split(",").map((p) => p.trim().split(/\s+/)).filter((p) => p[0]);
          if (parts.length) return parts[parts.length - 1][0];
        }
        return best.currentSrc || best.src;
      }
    } catch (_) {}
    let el = v;
    for (let i = 0; i < 8 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelector) break;
      if (el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
      const img = el.querySelector("img[src]");
      if (img) return img.src;
    }
    return "";
  }

  // Reels detail data often lives in embedded script JSON, not fetch.
  function scanEmbeddedIG(doc) {
    const out = new Map();
    for (const s of (doc || document).querySelectorAll("script")) {
      const t = s.textContent || "";
      if (!t.includes("video_versions") && !t.includes("video_url") && !t.includes("dash_manifest") && !t.includes("MPD")) continue;
      const start = t.indexOf("{");
      if (start < 0) continue;
      try { collectIG(JSON.parse(t.slice(start)), out); } catch (_) {
        // JSON may be wrapped; try each {...} chunk line
        for (const line of t.split("\n")) {
          const ls = line.indexOf("{");
          if (ls < 0) continue;
          try { collectIG(JSON.parse(line.slice(ls)), out); } catch (_) {}
        }
      }
    }
    return out;
  }

  // ---------- TikTok / Douyin identification (pure, node-tested) ----------
  // a reference tool reads the SSR JSON by element id
  // (getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__")) and walks
  // itemStruct.video.bitrateInfo; a reference service parses the same JSON server
  // side (__DEFAULT_SCOPE__["webapp.video-detail"].itemInfo.itemStruct)
  // and takes video.playAddr. The old adapter searched script *text*
  // for the marker name, but the JSON script's text does not contain
  // its own id, so it never matched. SPA navigation also means the
  // SSR blob may describe a previous video, so harvest.js intercepts
  // API responses too and everything is keyed by video id.
  // bitrateInfo entries: Format "mp4" = muxed (sound included);
  // Format "dash" or a /media-video-hvc1/ URL = video-only rendition.
  // playAddr is the no-watermark muxed file; downloadAddr carries a
  // watermark, so it is only a last resort.

  function ttUrlList(addr) {
    if (!addr) return [];
    if (typeof addr === "string") return addr.startsWith("http") ? [addr] : [];
    if (Array.isArray(addr)) return addr.flatMap(ttUrlList);
    if (typeof addr === "object") {
      for (const k of ["UrlList", "urlList", "url_list", "MainUrl", "mainUrl", "url", "Url"]) {
        if (addr[k]) { const u = ttUrlList(addr[k]); if (u.length) return u; }
      }
    }
    return [];
  }

  function tiktokRenditions(video) {
    if (!video || typeof video !== "object") return [];
    const out = [];
    const push = (urls, bitrate, width, height, sound, watermark, h265, gear) => {
      const list = (Array.isArray(urls) ? urls : [urls]).filter(
        (u) => u && u.startsWith("http") && !/^https:\/\/(www\.)?(tiktok|douyin)\.com\//.test(u));
      if (!list.length) return;
      out.push({ url: list[0], urls: list, bitrate: bitrate || 0, width: width || 0,
        height: height || 0, sound, watermark: !!watermark, h265: !!h265,
        gear: gear || "" });
    };
    const infos = video.bitrateInfo || video.bit_rate || [];
    for (const b of Array.isArray(infos) ? infos : []) {
      const addr = b.PlayAddr || b.playAddr || b.play_addr;
      const urls = ttUrlList(addr);
      const fmt = String(b.Format || b.format || "").toLowerCase();
      const dash = fmt === "dash" || /\/media-video(-hvc1)?\/?/i.test(urls[0] || "");
      // Douyin entries carry bit_rate (number), gear_name, is_h265 and
      // play_addr{url_list,width,height}; TikTok uses Bitrate/PlayAddr.
      push(urls, b.Bitrate || b.bitrate || b.bit_rate,
        (addr && (addr.Width || addr.width)) || b.width,
        (addr && (addr.Height || addr.height)) || b.height,
        !dash, false, b.is_h265 || /hvc1|265/.test(String(b.gear_name || "")),
        b.gear_name || b.GearName || "");
    }
    for (const key of ["playAddr", "play_addr", "play_addr_h264", "play_addr_265"]) {
      const urls = ttUrlList(video[key]);
      push(urls, typeof video.bitrate === "number" ? video.bitrate : 0, video.width, video.height,
        !/\/media-video(-hvc1)?\/?/i.test(urls[0] || ""), false, key.endsWith("265"));
    }
    push(ttUrlList(video.downloadAddr || video.download_addr),
      typeof video.bitrate === "number" ? video.bitrate : 0, video.width, video.height, true, true, false);
    // Dedupe: same height+sound+watermark is one menu entry (Douyin
    // lists many gears/codecs per height). Keep highest bitrate,
    // preferring h264 for player compatibility; merge mirror URLs.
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

  // Final menu list for one aweme (v57): Douyin feed fell back
  // to the generic detected list (mp4 1-7, duplicates + other
  // videos) because the aweme id was not identified. Renditions
  // of THIS aweme dedupe by height — many gears/codecs share a
  // height — keeping no-watermark > muxed > h264 > bitrate and
  // merging mirror URLs. Height-less rows (playAddr duplicates
  // of a gear) drop when heighted rows exist.
  function dedupeTtRenditions(list) {
    const rows = (list || []).filter((r) => r && r.url);
    const score = (r) => (!r.watermark ? 4 : 0) + (r.sound ? 2 : 0) +
      (!r.h265 ? 1 : 0);
    const byHeight = new Map();
    for (const r of rows) {
      const key = r.height > 0 ? "h" + r.height
        : "u" + mediaPathKey(r.url);
      const prev = byHeight.get(key);
      if (!prev) {
        byHeight.set(key, { ...r, urls: [...new Set(r.urls || [r.url])] });
        continue;
      }
      const better = score(r) > score(prev) ||
        (score(r) === score(prev) && (r.bitrate || 0) > (prev.bitrate || 0) &&
          !(r.h265 && !prev.h265 && r.bitrate < prev.bitrate * 1.5));
      const keep = better ? { ...r } : prev;
      const drop = better ? prev : r;
      keep.urls = [...new Set([...(keep.urls || [keep.url]),
        ...(drop.urls || [drop.url])])];
      keep.url = keep.urls[0];
      if (!keep.gear && drop.gear) keep.gear = drop.gear;
      byHeight.set(key, keep);
    }
    let out = [...byHeight.values()];
    if (out.some((r) => r.height > 0)) {
      out = out.filter((r) => r.height > 0 || r.watermark);
      if (out.some((r) => !r.watermark)) {
        out = out.filter((r) => r.height > 0);
      }
    }
    return out.sort((a, b) =>
      (a.watermark - b.watermark) || (b.sound - a.sound) ||
      (b.height - a.height) || ((b.bitrate || 0) - (a.bitrate || 0)));
  }
  // Quality label by short side (portrait 1080x1920 is 1080p).
  function ttQualityLabel(r) {
    const w = r.width || 0, h = r.height || 0;
    const p = w && h ? Math.min(w, h) : h;
    const name = p >= 1440 ? "Original" : p >= 1080 ? "Super HD"
      : p >= 720 ? "HD" : p >= 480 ? "SD" : p > 0 ? "Low" : "";
    return (p ? p + "p" : "") + (name ? " " + name : "");
  }
  // Harvested entry whose rendition file is the one playing
  // (Douyin feed containers often carry no /video/<id> link;
  // currentSrc / detected CDN pathname pins the aweme).
  // Mirrors share the pathname across CDN hosts. Ambiguous =
  // null, never guess another video.
  function ttEntryBySrc(map, src) {
    if (!src || String(src).startsWith("blob:")) return null;
    let path = "";
    try { path = new URL(src).pathname; } catch (_) { return null; }
    if (!path || path === "/") return null;
    const hits = [];
    for (const [id, renditions] of map || []) {
      const hit = (renditions || []).some((r) =>
        (r.urls || [r.url]).some((u) => {
          try { return new URL(u).pathname === path; }
          catch (_) { return false; }
        }));
      if (hit) hits.push({ id: String(id), renditions });
    }
    return hits.length === 1 ? hits[0] : null;
  }
  function ttAwemeIdFromStrings(strings) {
    for (const str of strings || []) {
      if (!str) continue;
      const s = String(str);
      const m = s.match(/\/(?:video|note)\/(\d{6,})/) ||
        s.match(/[?&]modal_id=(\d{6,})/) ||
        s.match(/aweme[_-]?id["'=:\s]+(\d{6,})/i) ||
        (/^\d{15,}$/.test(s.trim()) ? [null, s.trim()] : null);
      if (m) return m[1];
    }
    return null;
  }
  // Aweme id bound to THIS <video>: pathname/modal first, then
  // ancestors that still contain only this one video (data
  // attributes, then descendant /video/ links). Stops before a
  // neighbouring feed item merges in.
  function findTtAwemeId(v, pathnameSearch) {
    const fromPath = ttAwemeIdFromStrings([pathnameSearch]);
    if (fromPath) return fromPath;
    let node = v;
    for (let i = 0; i < 12 && node; i++) {
      const videos = node.querySelectorAll
        ? node.querySelectorAll("video") : [];
      if (videos.length > 1) break;
      const attrs = [];
      if (node.getAttribute) {
        for (const a of ["data-aweme-id", "data-video-id",
            "data-id", "data-modal-id", "href"]) {
          const val = node.getAttribute(a);
          if (val) attrs.push(val);
        }
      }
      const own = ttAwemeIdFromStrings(attrs);
      if (own) return own;
      if (node.querySelectorAll) {
        const ids = new Set();
        for (const a of node.querySelectorAll("a[href]")) {
          const id = ttAwemeIdFromStrings(
            [a.getAttribute && a.getAttribute("href")]);
          if (id) ids.add(id);
        }
        if (ids.size === 1) return [...ids][0];
        if (ids.size > 1) break;
      }
      node = node.parentElement;
    }
    return null;
  }
  // Douyin/TikTok CDN play URLs often have no .mp4 extension.
  function ttDirectUrl(src) {
    if (!src || String(src).startsWith("blob:")) return null;
    try {
      const u = new URL(src);
      if (!/^https?:$/.test(u.protocol)) return null;
      if (/(^|\.)(douyin|tiktok)\.com$/.test(u.hostname)) return null;
      if (/douyinvod|tiktokcdn|bytecdn|muscdn/.test(u.hostname) ||
          /\/video\/tos\//.test(u.pathname) ||
          u.pathname.toLowerCase().endsWith(".mp4")) {
        return canonicalMediaUrl(src);
      }
    } catch (_) {}
    return null;
  }

  // Walk any TikTok/Douyin JSON (SSR blob, API response) and collect
  // id -> renditions for every itemStruct / aweme found.
  function collectTikTokItems(obj, out, depth) {
    out = out || new Map();
    depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 16 || out.size > 200) return out;
    if (Array.isArray(obj)) {
      for (const item of obj) collectTikTokItems(item, out, depth + 1);
      return out;
    }
    const id = obj.id || obj.aweme_id;
    const video = obj.video;
    if (id && video && typeof video === "object" &&
        (video.playAddr || video.bitrateInfo || video.play_addr || video.bit_rate)) {
      const renditions = tiktokRenditions(video);
      const key = String(id);
      if (renditions.length && (!out.has(key) || out.get(key).length < renditions.length)) {
        out.set(key, renditions);
      }
    }
    for (const v of Object.values(obj)) collectTikTokItems(v, out, depth + 1);
    return out;
  }

  function tiktokIdFromHref(href) {
    const m = (href || "").match(/\/video\/(\d{6,})/) || (href || "").match(/[?&]modal_id=(\d{6,})/);
    return m ? m[1] : null;
  }

  // v53: TikTok explore/profile/tag/search grids. Cards there are
  // mostly a cover <img> + link — no <video> element until hover
  // preview (and sometimes not even then) — so per-video buttons
  // appeared only on some cards while the shared image hover
  // button claimed other cards' covers as pictures, and the rest
  // got nothing. The card link is the identity: /@user/video/<id>
  // is a video card (video button on hover, never image),
  // /@user/photo/<id> (Douyin /note/<id>) is a photo post
  // (imagePost, image button). modal_id overlays default to video;
  // a harvested imagePost for that id overrides to photo.
  function tiktokCardFromHref(href) {
    const s = String(href || "");
    const m = s.match(/\/(video|photo|note)\/(\d{6,})/);
    if (m) return { kind: m[1] === "video" ? "video" : "photo", id: m[2] };
    const modal = s.match(/[?&]modal_id=(\d{6,})/);
    if (modal) return { kind: "video", id: modal[1] };
    return null;
  }
  // Grid pages where the card-hover button owns every card.
  // Feeds (/, /following, /live) and detail pages keep the
  // per-video button; they are not grids of cover cards.
  function isTikTokGridPath(pathname) {
    const p = String(pathname || "");
    if (/^\/(explore|discover|tag|search)(\/|$)/.test(p)) return true;
    if (/^\/@[^/]+\/?$/.test(p)) return true; // profile grid
    if (/^\/@[^/]+\/(liked|favorites|collection)(\/|$)/.test(p)) return true;
    return false;
  }
  // Douyin grids: 发现/搜索/用户主页 are cover-card grids; the
  // home/follow feeds (/, /follow) are single-column video feeds
  // where the per-video dual buttons apply instead.
  function isDouyinGridPath(pathname) {
    const p = String(pathname || "");
    if (/^\/(discover|search|hot)(\/|$)/.test(p)) return true;
    if (/^\/user\/[^/]+\/?$/.test(p)) return true; // profile grid
    return false;
  }
  function ttGridPath(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    if (/(^|\.)tiktok\.com$/.test(host)) return isTikTokGridPath(pathname);
    if (/(^|\.)douyin\.com$/.test(host)) return isDouyinGridPath(pathname);
    return false;
  }
  // Dual-button visibility on a grid card (video top-left +
  // cover top-right, like Vimeo v52): show both whenever a
  // usable slice of the card media is in the viewport; photo
  // posts get the image button only. Pure, node-tested.
  function ttCardButtonsVisible(kind, rect, vw, vh) {
    const vis = vimeoCardVisible(rect, vw, vh);
    return { video: vis && kind === "video", image: vis };
  }
  // Photo-post images from an itemStruct/aweme: TikTok
  // imagePost.images[].imageURL.urlList, Douyin 图文
  // images[].url_list. First URL per image, order preserved.
  function tiktokImagePostImages(item) {
    const out = [];
    const seen = new Set();
    const push = (addr, width, height) => {
      const urls = ttUrlList(addr).filter(
        (u) => !/^https:\/\/(www\.)?(tiktok|douyin)\.com\//.test(u));
      if (!urls.length || seen.has(urls[0])) return;
      seen.add(urls[0]);
      out.push({ url: urls[0], fallback: urls[1] || urls[0],
        width: width || 0, height: height || 0 });
    };
    const ip = item && item.imagePost;
    if (ip && Array.isArray(ip.images)) {
      for (const im of ip.images) {
        if (!im) continue;
        push(im.imageURL || im.imageUrl || im,
          im.imageWidth || im.width, im.imageHeight || im.height);
      }
    }
    if (!out.length && item && item.aweme_id && Array.isArray(item.images)) {
      for (const im of item.images) {
        if (!im) continue;
        push(im.url_list || im, im.width, im.height);
      }
    }
    return out;
  }
  // Walk TikTok/Douyin JSON, collect id -> photo-post images.
  function collectTikTokImagePosts(obj, out, depth) {
    out = out || new Map();
    depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 16 || out.size > 200) return out;
    if (Array.isArray(obj)) {
      for (const item of obj) collectTikTokImagePosts(item, out, depth + 1);
      return out;
    }
    const id = obj.id || obj.aweme_id;
    if (id && (obj.imagePost || (obj.aweme_id && Array.isArray(obj.images)))) {
      const images = tiktokImagePostImages(obj);
      const key = String(id);
      if (images.length && (!out.has(key) || out.get(key).length < images.length)) {
        out.set(key, images);
      }
    }
    for (const v of Object.values(obj)) collectTikTokImagePosts(v, out, depth + 1);
    return out;
  }
  // Smallest ancestor (incl. self) that is one grid card: big
  // enough to be a cover, containing links to exactly one
  // video/photo id (stop before neighbouring cards merge, so a
  // card never inherits the next card's id). Returns
  // {card, kind, id} or null.
  function pickTikTokCard(el) {
    let node = el, best = null, info = null;
    for (let i = 0; i < 10 && node; i++) {
      if (node.querySelectorAll || node.getAttribute) {
        const cards = new Map();
        const self = node.getAttribute &&
          tiktokCardFromHref(node.getAttribute("href"));
        if (self) cards.set(self.kind + ":" + self.id, self);
        if (node.querySelectorAll) {
          for (const a of node.querySelectorAll("a[href]")) {
            const c = tiktokCardFromHref(a.getAttribute && a.getAttribute("href"));
            if (c) cards.set(c.kind + ":" + c.id, c);
          }
        }
        if (cards.size > 1) break; // neighbour merged: stop
        if (cards.size === 1) info = [...cards.values()][0];
        const r = node.getBoundingClientRect && node.getBoundingClientRect();
        // Never anchor to the cover <img>/<video> itself: it is
        // replaced on hover preview, and cover capture needs the
        // container that holds it.
        const tag = String(node.tagName || node.tag || "").toUpperCase();
        if (!best && tag !== "IMG" && tag !== "VIDEO" &&
            r && r.width >= 140 && r.height >= 100) best = node;
        if (best && info) return { card: best, kind: info.kind, id: info.id };
      }
      node = node.parentElement;
    }
    return best && info ? { card: best, kind: info.kind, id: info.id } : null;
  }
  // Geometric fallback over card-link candidates containing the
  // point: smallest area wins (nested cover/title links of the
  // same card), later DOM order breaks ties (stacked cards).
  function pickTikTokCardAt(candidates, x, y) {
    let best = null;
    for (const c of candidates || []) {
      if (!c || !c.id || !c.kind) continue;
      if (c.right - c.left < 120 || c.bottom - c.top < 80) continue;
      if (x < c.left || x > c.right || y < c.top || y > c.bottom) continue;
      const area = (c.right - c.left) * (c.bottom - c.top);
      const order = c.order || 0;
      if (!best || area < best.area ||
          (area === best.area && order > best.order)) {
        best = { el: c.el || null, kind: c.kind, id: c.id, area, order };
      }
    }
    return best;
  }
  // Embedded JSON script by id from fetched detail-page HTML
  // (grid item missing from harvest: read its own page's SSR).
  function extractEmbeddedJson(html, id) {
    if (!html || !id) return null;
    const re = new RegExp(
      "<script[^>]*\\bid=[\"']" + id + "[\"'][^>]*>([\\s\\S]*?)</script>");
    const m = String(html).match(re);
    if (!m) return null;
    try { return JSON.parse(m[1]); }
    catch (_) {
      try { return JSON.parse(decodeURIComponent(m[1])); } catch (_) { return null; }
    }
  }


  // Weibo: API/SSR mblog objects carry page_info.media_info (or
  // mix_media_info video items) with playback_list renditions
  // {play_info:{mime,url,bitrate,size}, meta:{quality_label,type}} and
  // legacy mp4_hd_url/mp4_sd_url/stream_url fields. Generic detection
  // grabbed extension-less CDN URLs and chrome.downloads saved the
  // HTML error page as .html — adapter must fetch+validate instead.
  function wbHttps(u) {
    if (typeof u !== "string") return null;
    if (u.startsWith("//")) u = "https:" + u;
    return u.startsWith("http") ? u : null;
  }
  function weiboRenditions(mediaInfo) {
    if (!mediaInfo || typeof mediaInfo !== "object") return [];
    const out = [];
    const push = (url, label, bitrate, size) => {
      const u = wbHttps(url);
      if (!u || /\.m3u8(\?|$)/i.test(u)) return;
      if (out.some((r) => r.url === u)) return;
      const m = String(label || "").match(/(\d{3,4})\s*p/i) || u.match(/label=mp4_(\d{3,4})/);
      out.push({ url: u, label: label || (m ? m[1] + "p" : ""), height: m ? Number(m[1]) : 0,
        bitrate: Number(bitrate) || 0, size: Number(size) || 0, sound: true });
    };
    for (const e of mediaInfo.playback_list || []) {
      const pi = e && e.play_info;
      if (!pi || !pi.url) continue;
      if (pi.mime && pi.mime !== "video/mp4") continue;
      if (e.meta && e.meta.type === 3) continue; // preview/teaser rendition
      push(pi.url, (e.meta && (e.meta.quality_label || e.meta.label)) || pi.quality_label, pi.bitrate, pi.size);
    }
    push(mediaInfo.mp4_720p_mp4, "720p");
    push(mediaInfo.mp4_hd_url || mediaInfo.stream_url_hd, "480p");
    push(mediaInfo.h265_mp4_hd, "480p");
    push(mediaInfo.mp4_sd_url || mediaInfo.stream_url, "360p");
    // Dedupe by label, keep highest bitrate/size.
    const byLabel = new Map();
    for (const r of out) {
      const k = r.label || r.url, prev = byLabel.get(k);
      if (!prev || r.bitrate > prev.bitrate || r.size > prev.size) byLabel.set(k, r);
    }
    return [...byLabel.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate) || (b.size - a.size));
  }
  function collectWeiboItems(obj, out, depth) {
    out = out || new Map(); depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 16 || out.size > 200) return out;
    if (Array.isArray(obj)) { for (const i of obj) collectWeiboItems(i, out, depth + 1); return out; }
    const ids = [obj.mid, obj.id, obj.idstr, obj.mblogid].filter(Boolean).map(String);
    const infos = [];
    if (obj.page_info && obj.page_info.media_info) infos.push(obj.page_info.media_info);
    if (obj.media_info && (obj.media_info.playback_list || obj.media_info.mp4_hd_url)) infos.push(obj.media_info);
    const items = obj.mix_media_info && obj.mix_media_info.items;
    if (Array.isArray(items)) for (const it of items) {
      if (it && it.type === "video" && it.data && it.data.media_info) infos.push(it.data.media_info);
    }
    if (ids.length && infos.length) {
      const renditions = infos.flatMap(weiboRenditions);
      const dedup = [...new Map(renditions.map((r) => [r.url, r])).values()]
        .sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
      if (dedup.length) for (const id of ids) {
        if (!out.has(id) || out.get(id).length < dedup.length) out.set(id, dedup);
      }
    }
    for (const v of Object.values(obj)) collectWeiboItems(v, out, depth + 1);
    return out;
  }
  function weiboIdFromHref(href) {
    const h = href || "";
    let m = h.match(/[?&]mid=(\d{6,})/);
    if (m) return m[1];
    m = h.match(/\/(?:detail|status)\/([A-Za-z0-9]{6,})/);
    if (m) return m[1];
    m = h.match(/weibo\.com\/\d+\/([A-Za-z0-9]{6,})/) || h.match(/^\/\d+\/([A-Za-z0-9]{6,})/);
    return m ? m[1] : null;
  }

  // ---------- Facebook identification (pure, node-tested) ----------
  // Old adapter regex-scanned the WHOLE page for hd/sd URLs and
  // listed them all: every click offered the same page-wide list.
  // a reference tool instead harvests GraphQL data keyed by video id and
  // resolves container link -> id -> that video's renditions
  // (progressive_urls / browser_native_hd_url / playable_url);
  // a reference service takes browser_native_hd/sd from a single-video page.
  function fbIdFromHref(href) {
    const h = href || "";
    let m = h.match(/\/(?:reel|videos?)\/(\d{6,})/) || h.match(/[?&]v=(\d{6,})/) ||
      h.match(/[?&](?:story_fbid|fbid)=(\d{6,})/) ||
      h.match(/\/posts\/(?:pfbid[A-Za-z0-9]+|(\d{6,}))/) ||
      h.match(/[?&]set=pcb\.(\d{6,})/) || h.match(/\/photo\/?\?fbid=(\d{6,})/);
    if (m) return m[1];
    m = h.match(/\/share\/[vr]\/([A-Za-z0-9_-]{5,})/);
    return m ? m[1] : null;
  }
  function fbRenditions(obj, poster) {
    const out = [];
    const push = (url, label) => {
      if (typeof url !== "string" || !url.startsWith("http")) return;
      if (out.some((r) => r.url === url)) return;
      const m = String(label || "").match(/(\d{3,4})\s*p/i);
      out.push({ url, label: label || "", height: m ? Number(m[1]) : (label === "HD" ? 720 : label === "SD" ? 360 : 0), poster: poster || null, sound: true });
    };
    const prog = obj.progressive_urls ||
      (obj.videoDeliveryResponseFragment && obj.videoDeliveryResponseFragment.progressive_urls) ||
      (obj.videoDeliveryResponseFragment && obj.videoDeliveryResponseFragment.videoDeliveryResponseResult &&
        obj.videoDeliveryResponseFragment.videoDeliveryResponseResult.progressive_urls);
    if (Array.isArray(prog)) for (const e of prog) {
      if (e) push(e.progressive_url || e.url || e.uri, (e.metadata && e.metadata.quality) || e.quality || "");
    }
    push(obj.browser_native_hd_url || obj.playable_url_quality_hd || obj.hd_src, "HD");
    push(obj.browser_native_sd_url || obj.playable_url || obj.sd_src, "SD");
    return out.sort((a, b) => b.height - a.height);
  }
  function collectFB(obj, out, depth, inherited) {
    out = out || new Map(); depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 18) return out;
    if (Array.isArray(obj)) { for (const i of obj) collectFB(i, out, depth + 1, inherited); return out; }
    const poster = (obj.preferred_thumbnail && obj.preferred_thumbnail.image && obj.preferred_thumbnail.image.uri) ||
      (obj.thumbnail && obj.thumbnail.uri) || (inherited && inherited.poster) || null;
    // Only explicit video ids inherit; a story/post id keying every
    // nested video would make them overwrite each other (last wins).
    const ownId = obj.video_id ? String(obj.video_id)
      : ((obj.__typename === "Video" || obj.__isMedia === "Video") && obj.id ? String(obj.id) : null);
    const shareId = typeof obj.shareable_url === "string" ? fbIdFromHref(obj.shareable_url) : null;
    const id = ownId || shareId || (inherited && inherited.id) || null;
    const storyId = obj.top_level_post_id || obj.post_id || obj.story_fbid ||
      ((obj.__typename === "Story" || obj.__typename === "FeedUnit") && obj.id ? obj.id : null) ||
      (inherited && inherited.storyId) || null;
    const renditions = fbRenditions(obj, poster);
    if (renditions.length && id) {
      const prev = out.get(id);
      if (!prev || prev.length < renditions.length) out.set(id, renditions);
    }
    // Feed links carry the STORY id, not the video id: alias it to
    // this video's renditions, but drop the alias if a second,
    // different video claims the same story (ambiguous).
    if (renditions.length && storyId && String(storyId) !== String(id)) {
      const key = "story:" + storyId;
      const prev = out.get(key);
      if (prev === null) { /* already ambiguous */ }
      else if (!prev) out.set(key, renditions);
      else if (!prev.some((r) => renditions.some((x) => x.url === r.url))) out.set(key, null);
      else if (prev.length < renditions.length) out.set(key, renditions);
    }
    for (const v of Object.values(obj)) collectFB(v, out, depth + 1, { id, poster, storyId });
    return out;
  }
  function scanEmbeddedFB(doc) {
    const out = new Map();
    for (const s of (doc || document).querySelectorAll("script")) {
      const t = s.textContent || "";
      if (!t.includes("browser_native_") && !t.includes("playable_url") && !t.includes("progressive_urls")) continue;
      const start = t.indexOf("{");
      if (start < 0) continue;
      try { collectFB(JSON.parse(t.slice(start)), out); } catch (_) {
        for (const line of t.split("\n")) {
          const ls = line.indexOf("{");
          if (ls < 0) continue;
          try { collectFB(JSON.parse(line.slice(ls)), out); } catch (_) {}
        }
      }
    }
    return out;
  }
  // Container link -> video id, bound to THIS video's container.
  // Feed posts rarely link /videos/<id>: the time link is
  // /posts/<storyId> or permalink.php?story_fbid=, and the video
  // wrapper may carry data-tracking JSON {video_id,top_level_post_id}
  // (a reference tool reads the same). Climb to the role=article post
  // container, score its links, stop before neighbouring posts.
  function fbIdFromTracking(el) {
    for (const attr of ["data-tracking", "data-ft", "data-video-id", "data-id"]) {
      const raw = el.getAttribute && el.getAttribute(attr);
      if (!raw) continue;
      if (/^\d{6,}$/.test(raw)) return raw;
      try {
        const j = JSON.parse(raw);
        const id = j.video_id || j.top_level_post_id || j.post_id || j.story_fbid;
        if (id) return String(id);
      } catch (_) {
        const m = raw.match(/"(?:video_id|top_level_post_id)"\s*:\s*"?(\d{6,})/);
        if (m) return m[1];
      }
    }
    return null;
  }
  function fbLinkScore(a) {
    const href = a.getAttribute("href") || "";
    let score = 0;
    if (/\/(reel|videos?)\//.test(href) || /[?&]v=\d/.test(href)) score += 500;
    if (a.querySelector && a.querySelector("time")) score += 1000;
    if (/\/posts\/|permalink\.php|story_fbid=/.test(href)) score += 300;
    if (/set=pcb\.|\/photo/.test(href)) score += 100;
    if (a.getAttribute && a.getAttribute("aria-label")) score += 10;
    return score;
  }
  function findFbId(v, pathname) {
    const own = fbIdFromTracking(v);
    if (own) return own;
    const wrap = v.closest && v.closest("a[href]");
    const wrapId = wrap && fbIdFromHref(wrap.getAttribute("href"));
    if (wrapId) return wrapId;
    let el = v;
    for (let i = 0; i < 30 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelectorAll) break;
      const tracked = fbIdFromTracking(el);
      if (tracked) return tracked;
      const isArticle = el.getAttribute && el.getAttribute("role") === "article";
      if (!isArticle && el.querySelectorAll("video").length > 1) break;
      let best = null;
      for (const a of el.querySelectorAll("a[href]")) {
        const id = fbIdFromHref(a.getAttribute("href"));
        if (!id) continue;
        const score = fbLinkScore(a);
        if (!best || score > best.score) best = { id, score };
      }
      if (best && (isArticle || best.score >= 300)) return best.id;
      if (isArticle) break; // post container searched; don't leak out
    }
    return fbIdFromHref(pathname || "");
  }
  // Poster/thumbnail match: feed video cover <img> vs harvested
  // preferred_thumbnail, compared by filename stem (signed query
  // differs). Unique hit only.
  function renditionsByPoster(map, poster) {
    const stem = posterStem(poster || "");
    if (!stem || stem.length < 6) return null;
    const hits = [...new Set([...map.values()].filter(
      (r) => r && r.some((x) => (x.poster && posterStem(x.poster) === stem) ||
        (x.posterStems && x.posterStems.includes(stem)))))];
    return hits.length === 1 ? hits[0] : null;
  }
  function fbPickerScore(renditions, poster) {
    const stem = posterStem(poster || "");
    if (!stem) return 0;
    return renditions.some((x) => x.poster && posterStem(x.poster) === stem) ? 1 : 0;
  }

  // Pinterest: search/home grid holds many video pins; the old
  // adapter regex-scanned the whole page for pinimg mp4s (and when
  // that found nothing fell through to the generic detected list),
  // so the menu listed other pins' videos, never reliably the
  // clicked one. Pin JSON (__PWS_DATA__ / API responses) carries
  // each pin's id with videos.video_list renditions
  // (V_720P/V_480P mp4, V_HLSV3_* m3u8) and images.orig cover.
  // Harvest keyed by pin id; card link -> id, playing-file
  // pathname and cover-stem cross-checks, never a page-wide list.
  function pinIdFromHref(href) {
    const h = String(href || "");
    let m = h.match(/\/pin\/(?:[^/?#]*--)?(\d{6,})/) ||
      h.match(/[?&](?:pin_id|pinId)=(\d{6,})/);
    return m ? m[1] : null;
  }
  function pinRenditions(obj, poster) {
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
    // mp4 renditions first (direct save), HLS only as fallback.
    return out.sort((a, b) => (a.hls - b.hls) || (b.height - a.height));
  }
  function pinPosterOf(obj) {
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
  function collectPin(obj, out, depth, inherited) {
    out = out || new Map(); depth = depth || 0;
    if (!obj || typeof obj !== "object" || depth > 20) return out;
    if (Array.isArray(obj)) { for (const i of obj) collectPin(i, out, depth + 1, inherited); return out; }
    // Only pin-shaped nodes set the id: a generic id on wrappers
    // would key every nested pin to the same entry (last wins).
    // Related pins carry their own id and override the inherited.
    const hasVideo = !!((obj.videos && obj.videos.video_list) || obj.video_list);
    const ownId = (obj.type === "pin" || obj.pin_id || hasVideo)
      ? (obj.pin_id || obj.entityId || obj.id) : null;
    const id = ownId ? String(ownId) : (inherited && inherited.id) || null;
    const poster = pinPosterOf(obj) || (inherited && inherited.poster) || null;
    const renditions = pinRenditions(obj, poster);
    if (renditions.length && id) {
      const prev = out.get(id);
      if (!prev || prev.length < renditions.length) out.set(id, renditions);
    }
    for (const v of Object.values(obj)) collectPin(v, out, depth + 1, { id, poster });
    return out;
  }
  function scanEmbeddedPin(doc) {
    const out = new Map();
    for (const s of (doc || document).querySelectorAll("script")) {
      const t = s.textContent || "";
      if (!t.includes("video_list") || !t.includes("pinimg")) continue;
      const start = t.indexOf("{");
      if (start < 0) continue;
      try { collectPin(JSON.parse(t.slice(start)), out); } catch (_) {
        for (const line of t.split("\n")) {
          const ls = line.indexOf("{");
          if (ls < 0) continue;
          try { collectPin(JSON.parse(line.slice(ls)), out); } catch (_) {}
        }
      }
    }
    return out;
  }
  // Card link -> pin id, bound to THIS video's card. Grid cards
  // link /pin/<id>/ (or /pin/<slug>--<id>/); climb single-video
  // ancestors only, so neighbouring pins never leak in. Detail
  // page main video has no card link: pathname id is the fallback
  // (related-pin videos resolve by their own card first).
  function findPinId(v, pathname) {
    const wrap = v.closest && v.closest("a[href]");
    const wrapId = wrap && pinIdFromHref(wrap.getAttribute("href"));
    if (wrapId) return wrapId;
    let el = v;
    for (let i = 0; i < 12 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelectorAll) break;
      if (el.querySelectorAll("video").length > 1) break;
      for (const a of el.querySelectorAll("a[href]")) {
        const id = pinIdFromHref(a.getAttribute("href"));
        if (id) return id;
      }
      const attr = el.getAttribute && (el.getAttribute("data-pin-id") ||
        el.getAttribute("data-test-pin-id"));
      if (attr && /^\d{6,}$/.test(attr)) return attr;
    }
    return pinIdFromHref(pathname || "");
  }

  // Bilibili: homepage hover previews have no __playinfo__; the old
  // adapter returned false and generic chrome.downloads saved the
  // CDN's HTML error page as "<id>-1-30011.html". Identify the card's
  // BV id, then pagelist -> cid -> playurl DASH (a reference tool uses the
  // same view/playurl APIs), mux video+audio, validate, save .mp4.
  function biliBvidFromHref(href) {
    const m = String(href || "").match(/\/video\/(BV[0-9A-Za-z]{10})/) ||
      String(href || "").match(/\b(BV[0-9A-Za-z]{10})\b/);
    return m ? m[1] : null;
  }
  function findBiliBvid(v, pathname) {
    const fromPath = biliBvidFromHref(pathname || "");
    if (fromPath) return fromPath;
    const wrap = v.closest && v.closest("a[href]");
    const wrapBv = wrap && biliBvidFromHref(wrap.getAttribute("href"));
    if (wrapBv) return wrapBv;
    let el = v;
    for (let i = 0; i < 12 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelectorAll) break;
      if (el.querySelectorAll("video").length > 1) break; // neighbouring cards
      for (const a of el.querySelectorAll("a[href]")) {
        const bv = biliBvidFromHref(a.getAttribute("href"));
        if (bv) return bv;
      }
      for (const attr of ["data-bvid", "data-bv", "data-aid"]) {
        const val = el.getAttribute && el.getAttribute(attr);
        const bv = val && biliBvidFromHref(val);
        if (bv) return bv;
      }
    }
    return null;
  }
  // DASH video reps: same height in avc/hevc/av1; prefer avc
  // (codecid 7, plays everywhere), one entry per height, best first.
  function biliDashRenditions(dash) {
    if (!dash || !Array.isArray(dash.video)) return { videos: [], audio: null };
    const byHeight = new Map();
    for (const x of dash.video) {
      const url = x.baseUrl || x.base_url;
      if (!url) continue;
      const h = x.height || 0;
      const prev = byHeight.get(h);
      const score = (y) => (y.codecid === 7 ? 2 : y.codecid === 12 ? 1 : 0) * 1e12 + (y.bandwidth || 0);
      if (!prev || score(x) > score(prev)) byHeight.set(h, x);
    }
    const videos = [...byHeight.values()]
      .map((x) => ({ url: x.baseUrl || x.base_url, height: x.height || 0,
        width: x.width || 0, bandwidth: x.bandwidth || 0, id: x.id || 0 }))
      .sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    const audioEntry = (dash.audio || []).slice()
      .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    return { videos, audio: audioEntry ? (audioEntry.baseUrl || audioEntry.base_url) : null };
  }


  // Bilibili live: live.bilibili.com/<room> (room may be a short
  // id; getRoomPlayInfo accepts it and returns the real room_id,
  // verified live 2026-12-16 for room 1904418556 and short id 6).
  // The old adapter had no live branch, so the click fell to the
  // BV-preview alert. Play info shape:
  // data.playurl_info.playurl.stream[] {protocol_name,
  // format[{format_name: flv/ts/fmp4, codec[{codec_name: avc/hevc,
  // current_qn, accept_qn, base_url, url_info[{host, extra}]}]}]}
  // plus g_qn_desc [{qn, desc}]  (Original/Blu-ray/Super HD/HD/Low).
  // Stream URL = host + base_url + extra (base_url ends with "?").
  // The fMP4 HLS window is only ~6 one-second segments, so saving
  // "current segments" like Twitch yields a ~6s clip; recording
  // polls the playlist and collects new segments for a chosen
  // duration instead (see recordLiveHls).
  function biliLiveRoomIdFromHref(href) {
    const str = String(href || "");
    const m = str.match(/live\.bilibili\.com\/(\d+)(?:[/?#]|$)/) ||
      str.match(/^\/(\d+)(?:[/?#]|$)/);
    return m && m[1] !== "0" ? m[1] : null;
  }
  function findBiliLiveRoomId(v, pathname, hostname) {
    if (String(hostname || "").toLowerCase() === "live.bilibili.com") {
      return biliLiveRoomIdFromHref(pathname || "");
    }
    const wrap = v && v.closest && v.closest("a[href]");
    const wrapId = wrap && biliLiveRoomIdFromHref(wrap.getAttribute("href"));
    if (wrapId) return wrapId;
    let el = v;
    for (let i = 0; i < 12 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelectorAll) break;
      if (el.querySelectorAll("video").length > 1) break; // neighbouring cards
      for (const a of el.querySelectorAll('a[href*="live.bilibili.com/"]')) {
        const id = biliLiveRoomIdFromHref(a.getAttribute("href"));
        if (id) return id;
      }
    }
    return null;
  }
  function biliLiveStreams(data) {
    const playurl = data && data.playurl_info && data.playurl_info.playurl;
    const qnDesc = {};
    for (const g of (playurl && playurl.g_qn_desc) || []) {
      if (g && g.qn) qnDesc[g.qn] = g.desc || String(g.qn);
    }
    const streams = [];
    for (const s of (playurl && playurl.stream) || []) {
      for (const f of s.format || []) {
        for (const c of f.codec || []) {
          const urls = (c.url_info || [])
            .map((u) => (u.host || "") + (c.base_url || "") + (u.extra || ""))
            .filter((u) => /^https?:\/\//.test(u));
          if (!urls.length) continue;
          streams.push({
            protocol: s.protocol_name || "",
            format: f.format_name || "",
            codec: c.codec_name || "",
            qn: c.current_qn || 0,
            acceptQn: Array.isArray(c.accept_qn) ? c.accept_qn.slice() : [],
            urls,
            desc: qnDesc[c.current_qn] || "",
          });
        }
      }
    }
    return { streams, qnDesc,
      liveStatus: data ? data.live_status : null,
      roomId: data ? data.room_id : null };
  }
  // Prefer fMP4 HLS (init + .m4s, saves as .mp4 QuickTime plays),
  // then TS HLS (.ts), then FLV stream; avc before hevc; higher
  // qn first. Audio is muxed in all of them.
  function pickBiliLiveStream(streams) {
    const fmtScore = (f) => (f === "fmp4" ? 3 : f === "ts" ? 2 : f === "flv" ? 1 : 0);
    const codecScore = (c) => (c === "avc" ? 2 : c === "hevc" ? 1 : 0);
    return (streams || []).slice().sort((a, b) =>
      (fmtScore(b.format) - fmtScore(a.format)) ||
      (codecScore(b.codec) - codecScore(a.codec)) ||
      ((b.qn || 0) - (a.qn || 0)))[0] || null;
  }
  function biliLiveQnOptions(parsed, best) {
    const accept = best && best.acceptQn && best.acceptQn.length
      ? best.acceptQn : (best && best.qn ? [best.qn] : []);
    return [...new Set(accept)].sort((a, b) => b - a)
      .map((qn) => ({ qn, desc: (parsed && parsed.qnDesc[qn]) || String(qn) }));
  }
  // Live segment identity for recording dedupe: the segment file
  // name (Bilibili fMP4 segments are <seq>.m4s, unique per room);
  // query strings rotate, so strip them.
  function liveSegId(seg) {
    return String(seg && seg.url || "").split("?")[0];
  }
  function newLiveSegments(seen, media) {
    const out = [];
    for (const seg of (media && media.segments) || []) {
      const id = liveSegId(seg);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(seg);
    }
    return out;
  }
  function formatElapsed(sec) {
    const t = Math.max(0, Math.round(sec || 0));
    return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  }

  // Live recording button + Douyin PK (v59). Two failures in one
  // screenshot set (2026-12-16): (1) PK  (连麦) splits the player
  // into two <video>s and the download button vanished — the
  // per-video place() guards (clipping visibleRatio < 0.5,
  // topmost-media stacking probe) each hide a half-pane video
  // whose element rect is clipped/overlapped by the PK layout.
  // (2) After picking quality + duration the button sat on
  // "⬇ Download" unchanged until the first chunk/segment arrived
  // (connect can take seconds), so it looked stuck; the user's
  // next click hit the old click-to-stop and it flipped to
  // 停止录制中. Fixes: the largest/main live video's button is
  // persistent (clipping/stacking never hide it), recording
  // shows progress from 0:00 on a timer independent of data
  // arrival, and stopping takes two clicks (first arms a
  // confirm, second within the window stops) with a grace
  // period so a double-click on the duration menu item — whose
  // second pointerdown lands on the button once the menu is
  // gone — cannot stop the recording it just started.
  const RECORD_STOP_GRACE_MS = 2500;
  const RECORD_CONFIRM_MS = 4000;
  function recordingButtonText(elapsedSec, totalSec, opts) {
    const o = opts || {};
    if (o.stopping) return "Stopping… saving recorded part";
    if (!(totalSec > 0)) return "Save live clip " + (o.segCount || 0);
    const t = formatElapsed(Math.min(elapsedSec || 0, totalSec)) +
      "/" + formatElapsed(totalSec);
    if (o.confirmStop) return "⏺ Recording " + t + " tap again to stop";
    if (o.reconnecting) return "⏺ Reconnecting… recorded " + t + " tap to stop";
    if (o.connecting) return "⏺ Recording " + t + " connecting…";
    return "⏺ Recording " + t + " tap to stop";
  }
  // Click on the button while recording -> what to do.
  // "ignore": grace period / already stopping (double-clicks).
  // "arm-confirm": first deliberate click, show tap again to stop.
  // "stop": second click inside the confirm window.
  function recordingClickAction(state, nowMs) {
    const st = state || {};
    const now = nowMs || 0;
    if (st.stopping) return "ignore";
    if (st.startedAt && now - st.startedAt < RECORD_STOP_GRACE_MS) {
      return "ignore";
    }
    if (st.confirmUntil && now <= st.confirmUntil) return "stop";
    return "arm-confirm";
  }
  // Index of the main (largest visible) video among rect
  // candidates {left,top,right,bottom,width,height,playing,
  // connected}; -1 when none is big/in-viewport enough. PK
  // panes are equal halves: visible area ties break toward the
  // playing one, then the leftmost (the host's own pane).
  function pickMainVideoIndex(candidates, vw, vh) {
    let best = -1, bestScore = null;
    (candidates || []).forEach((c, i) => {
      if (!c || c.connected === false) return;
      const w = c.width !== undefined ? c.width : c.right - c.left;
      const h = c.height !== undefined ? c.height : c.bottom - c.top;
      if (!(w >= 80) || !(h >= 60)) return;
      const visW = Math.min(c.right, vw) - Math.max(c.left, 0);
      const visH = Math.min(c.bottom, vh) - Math.max(c.top, 0);
      if (!(visW > 0) || !(visH > 0)) return;
      const score = [visW * visH, c.playing ? 1 : 0, -c.left, -c.top];
      if (!bestScore || score.some((v, k) =>
          v !== bestScore[k] && score.slice(0, k).every(
            (u, j) => u === bestScore[j]) && v > bestScore[k])) {
        best = i; bestScore = score;
      }
    });
    return best;
  }
  // The main live video's button never hides for clipping or
  // stacking (PK panes fail both guards); size + in-viewport
  // still apply so an off-screen player gets no floating button.
  function mainLiveButtonVisible(state) {
    const st = state || {};
    if (!st.isLivePage || !st.isMain) return false;
    if (!(st.width >= 80) || !(st.height >= 60)) return false;
    return st.inViewport !== false;
  }
  function isLivePageHost(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    const path = String(pathname || "");
    if (ttLiveInfoFromHref(host, path)) return true;
    if (host === "live.bilibili.com") return /^\/\d+/.test(path);
    if (host === "live.kuaishou.com") return true;
    if (/(^|\.)(xiaohongshu|rednote)\.com$/.test(host)) {
      return /\/(?:hina\/)?livestream\//.test(path);
    }
    return false;
  }

  // Live recording resilience (v56): TikTok live died at 27/30s
  // with "network error" and the whole recording was discarded —
  // the proxy path rejected on error and threw away every chunk
  // already received. Now every live recorder keeps what arrived,
  // reconnects for the remaining time and appends, and saves the
  // partial recording on any error/stop instead of losing it.
  function liveReconnectDelayMs(attempt) {
    return Math.min(1000 * Math.pow(2, Math.max(0, attempt || 0)), 8000);
  }
  // Reconnect while time remains and reconnects are making
  // progress; give up after several connections in a row deliver
  // (almost) nothing — the host has probably ended the stream.
  function shouldReconnectLive(opts) {
    const o = opts || {};
    if (o.stop) return false;
    if (!(o.remainingMs > 2500)) return false;
    if ((o.noProgress || 0) >= (o.maxNoProgress || 4)) return false;
    return true;
  }
  // Parse complete FLV tags: [{type, ts, dataSize, start, end}]
  // (start/end span tag header + data + PreviousTagSize). A
  // trailing tag cut short by a network drop is excluded, so a
  // partial recording stays playable. Returns null when the
  // buffer does not start with an FLV header.
  function parseFlvTags(buffer) {
    const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || []);
    if (b.length < 13 || b[0] !== 0x46 || b[1] !== 0x4c || b[2] !== 0x56) return null;
    const headerLen = ((b[5] << 24) | (b[6] << 16) | (b[7] << 8) | b[8]) >>> 0;
    let i = Math.max(9, headerLen) + 4; // header + PreviousTagSize0
    const tags = [];
    while (i + 11 <= b.length) {
      const type = b[i];
      const dataSize = (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
      const ts = (((b[i + 7] << 24) | (b[i + 4] << 16) |
        (b[i + 5] << 8) | b[i + 6]) >>> 0);
      const end = i + 11 + dataSize + 4;
      if (i + 11 + dataSize > b.length) break; // cut mid-tag
      tags.push({ type, ts, dataSize, start: i,
        end: Math.min(end, b.length), truncatedPrev: end > b.length });
      i = end;
    }
    return tags;
  }
  // Merge FLV recordings from successive connections into one
  // playable file: keep the first header, drop later headers,
  // drop incomplete trailing tags, and shift each later part's
  // tag timestamps to continue after the previous part (a fresh
  // connection restarts timestamps near zero; raw concatenation
  // breaks players). Sequence-header tags are kept so codec
  // parameters survive the join.
  function mergeFlvBuffers(buffers) {
    const parts = [];
    let header = null, prevMaxTs = -1;
    for (const buf of buffers || []) {
      const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf || []);
      const tags = parseFlvTags(b);
      if (!tags || !tags.length) continue;
      if (!header) {
        const headerLen = Math.max(9,
          ((b[5] << 24) | (b[6] << 16) | (b[7] << 8) | b[8]) >>> 0);
        header = b.slice(0, headerLen + 4);
      }
      const firstTs = Math.min(...tags.map((t) => t.ts));
      const offset = prevMaxTs < 0 ? 0 : prevMaxTs + 40 - firstTs;
      for (const t of tags) {
        const tag = new Uint8Array(11 + t.dataSize + 4);
        tag.set(b.subarray(t.start, Math.min(t.end, t.start + tag.length)));
        const ts = Math.max(0, t.ts + offset);
        tag[4] = (ts >> 16) & 0xff; tag[5] = (ts >> 8) & 0xff;
        tag[6] = ts & 0xff; tag[7] = (ts >> 24) & 0xff;
        const prevSize = 11 + t.dataSize;
        tag[tag.length - 4] = (prevSize >> 24) & 0xff;
        tag[tag.length - 3] = (prevSize >> 16) & 0xff;
        tag[tag.length - 2] = (prevSize >> 8) & 0xff;
        tag[tag.length - 1] = prevSize & 0xff;
        parts.push(tag);
        if (ts > prevMaxTs) prevMaxTs = ts;
      }
    }
    if (!header) return new Uint8Array(0);
    const total = header.length + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    out.set(header, 0);
    let off = header.length;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  // Live fMP4 segments carry absolute tfdt decode times (Bilibili:
  // video tfdt/timescale ~= 17866s into the stream), so init +
  // segments concatenated verbatim report a ~5-hour duration and
  // players seek/show progress wrong. Rebase every tfdt to start
  // near zero, preserving the audio/video offset: base = earliest
  // first-tfdt across tracks (in seconds, via each track's mdhd
  // timescale from the init moov), new = (tfdt/timescale - base)
  // * timescale. Bounds-checked box walk; anything unparseable
  // returns the buffer unchanged rather than corrupting it.
  function rebaseFmp4Buffer(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const typeAt = (i) => String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
    const walk = (start, end, fn) => {
      let i = start;
      while (i + 8 <= end) {
        let size = view.getUint32(i);
        const type = typeAt(i + 4);
        let hdr = 8;
        if (size === 1) {
          if (i + 16 > end) return false;
          size = Number(view.getBigUint64(i + 8));
          hdr = 16;
        } else if (size === 0) size = end - i;
        if (size < hdr || i + size > end) return false;
        if (fn(type, i + hdr, i + size) === false) return false;
        i += size;
      }
      return i === end;
    };
    const timescales = {}; // trackId -> mdhd timescale
    const tfdts = []; // {trackId, offset, version, value}
    let ok = walk(0, bytes.length, (type, start, end) => {
      if (type === "moov") {
        return walk(start, end, (t2, s2, e2) => {
          if (t2 !== "trak") return true;
          let trackId = null, timescale = null;
          const inner = walk(s2, e2, (t3, s3, e3) => {
            if (t3 === "tkhd" && e3 - s3 >= 12) {
              const ver = bytes[s3];
              const off = s3 + 4 + (ver === 1 ? 16 : 8);
              if (off + 4 <= e3) trackId = view.getUint32(off);
            } else if (t3 === "mdia") {
              return walk(s3, e3, (t4, s4, e4) => {
                if (t4 === "mdhd" && e4 - s4 >= 16) {
                  const ver = bytes[s4];
                  const off = s4 + 4 + (ver === 1 ? 16 : 8);
                  if (off + 4 <= e4) timescale = view.getUint32(off);
                }
                return true;
              });
            }
            return true;
          });
          if (inner && trackId != null && timescale) timescales[trackId] = timescale;
          return inner;
        });
      }
      if (type === "moof") {
        return walk(start, end, (t2, s2, e2) => {
          if (t2 !== "traf") return true;
          let trackId = null;
          const pending = [];
          const inner = walk(s2, e2, (t3, s3, e3) => {
            if (t3 === "tfhd" && e3 - s3 >= 8) trackId = view.getUint32(s3 + 4);
            else if (t3 === "tfdt" && e3 - s3 >= 8) {
              const version = bytes[s3];
              if (version === 1 && e3 - s3 >= 12) {
                pending.push({ offset: s3 + 4, version,
                  value: Number(view.getBigUint64(s3 + 4)) });
              } else if (version === 0) {
                pending.push({ offset: s3 + 4, version,
                  value: view.getUint32(s3 + 4) });
              }
            }
            return true;
          });
          if (inner && trackId != null) {
            for (const tf of pending) tfdts.push({ trackId, ...tf });
          }
          return inner;
        });
      }
      return true;
    });
    if (!ok || !tfdts.length) return buffer;
    let base = Infinity;
    const seenTrack = new Set();
    for (const tf of tfdts) {
      const ts = timescales[tf.trackId];
      if (!ts) return buffer;
      if (!seenTrack.has(tf.trackId)) {
        seenTrack.add(tf.trackId);
        base = Math.min(base, tf.value / ts);
      }
    }
    if (!Number.isFinite(base) || base <= 0) return buffer;
    const out = new Uint8Array(bytes); // copy; never mutate caller data
    const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (const tf of tfdts) {
      const ts = timescales[tf.trackId];
      const rebased = Math.max(0, Math.round((tf.value / ts - base) * ts));
      if (tf.version === 1) outView.setBigUint64(tf.offset, BigInt(rebased));
      else outView.setUint32(tf.offset, rebased >>> 0);
    }
    return out.buffer;
  }


  // TS -> MP4 remux (v59): Douyin/Twitch/Bluesky HLS is MPEG-TS
  // (H.264 + AAC inside), and recordings saved as .ts — which
  // QuickTime/Finder cannot play or thumbnail. Remux (no
  // re-encode) to .mp4 in-browser: demux TS/PES, H.264 Annex B
  // -> length-prefixed samples + avcC from SPS/PPS, AAC ADTS ->
  // raw frames + esds, write a plain moov/mdat MP4. Anything
  // else (HEVC, AAC-LATM, AC3/MP3 audio, no SPS) returns null
  // and the caller saves .ts with an IINA/VLC note instead of
  // silently dropping audio or producing a broken mp4.
  function tsPacketSize(bytes) {
    for (const size of [188, 192, 204]) {
      let ok = 0;
      for (let i = 0; i + size * 4 < bytes.length && ok < 5; i += size) {
        if (bytes[i] === 0x47) ok++;
      }
      if (ok >= 4) return size;
    }
    return bytes.length && bytes[0] === 0x47 ? 188 : 0;
  }
  function parseTsTimestamp(b, o) {
    // 33-bit PTS/DTS, marker bits interleaved.
    return (((b[o] >> 1) & 0x07) * 1073741824) +
      (((b[o + 1] << 8) | b[o + 2]) >> 1) * 32768 +
      (((b[o + 3] << 8) | b[o + 4]) >> 1);
  }
  // SPS -> {width, height} (Exp-Golomb, emulation-prevention removed).
  function h264SpsDimensions(sps) {
    try {
      const rbsp = [];
      for (let i = 1; i < sps.length; i++) {
        if (i >= 2 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue;
        rbsp.push(sps[i]);
      }
      let bit = 0;
      const u = (n) => {
        let v = 0;
        for (let i = 0; i < n; i++) {
          v = v * 2 + ((rbsp[bit >> 3] >> (7 - (bit & 7))) & 1);
          bit++;
        }
        return v;
      };
      const ue = () => {
        let zeros = 0;
        while (u(1) === 0) { if (++zeros > 31) throw new Error("sps"); }
        return Math.pow(2, zeros) - 1 + (zeros ? u(zeros) : 0);
      };
      const se = () => { const v = ue(); return v % 2 ? (v + 1) / 2 : -v / 2; };
      const profile = u(8); u(8); u(8); ue(); // profile, compat, level, sps id
      let chroma = 1;
      if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]
          .includes(profile)) {
        chroma = ue();
        if (chroma === 3) u(1);
        ue(); ue(); u(1);
        if (u(1)) { // seq_scaling_matrix_present
          const n = chroma !== 3 ? 8 : 12;
          for (let i = 0; i < n; i++) {
            if (!u(1)) continue;
            let last = 8, next = 8;
            const size = i < 6 ? 16 : 64;
            for (let j = 0; j < size; j++) {
              if (next) next = (last + se() + 256) % 256;
              last = next || last;
            }
          }
        }
      }
      ue(); // log2_max_frame_num_minus4
      const pocType = ue();
      if (pocType === 0) ue();
      else if (pocType === 1) {
        u(1); se(); se();
        const cycles = ue();
        for (let i = 0; i < cycles; i++) se();
      }
      ue(); u(1); // max_num_ref_frames, gaps
      const widthMbs = ue() + 1;
      const heightMap = ue() + 1;
      const frameMbsOnly = u(1);
      if (!frameMbsOnly) u(1);
      u(1); // direct_8x8
      let crop = [0, 0, 0, 0];
      if (u(1)) crop = [ue(), ue(), ue(), ue()];
      const subW = chroma === 1 || chroma === 2 ? 2 : 1;
      const subH = chroma === 1 ? 2 : 1;
      const cropUnitX = chroma === 0 ? 1 : subW;
      const cropUnitY = chroma === 0 ? 2 - frameMbsOnly
        : subH * (2 - frameMbsOnly);
      const width = widthMbs * 16 - (crop[0] + crop[1]) * cropUnitX;
      const height = (2 - frameMbsOnly) * heightMap * 16 -
        (crop[2] + crop[3]) * cropUnitY;
      return width > 0 && height > 0 ? { width, height } : null;
    } catch (_) { return null; }
  }
  const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function remuxTsToMp4(buffer) {
    try {
      const bytes = buffer instanceof Uint8Array ? buffer
        : new Uint8Array(buffer || []);
      const pktSize = tsPacketSize(bytes);
      if (!pktSize || bytes.length < pktSize * 3) return null;
      let pmtPid = -1;
      const streamTypes = new Map(); // pid -> stream_type
      const pesByPid = new Map(); // pid -> [{pts,dts,chunks,streamId}]
      let pesOpen = new Map();
      const flushPes = (pid) => {
        const cur = pesOpen.get(pid);
        if (cur && cur.chunks.length) {
          if (!pesByPid.has(pid)) pesByPid.set(pid, []);
          pesByPid.get(pid).push(cur);
        }
        pesOpen.delete(pid);
      };
      for (let off = 0; off + 188 <= bytes.length; off += pktSize) {
        if (bytes[off] !== 0x47) continue;
        const pusi = !!(bytes[off + 1] & 0x40);
        const pid = ((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2];
        const afc = (bytes[off + 3] >> 4) & 3;
        let pos = off + 4;
        if (afc === 0) continue;
        if (afc === 2 || afc === 3) pos += 1 + bytes[pos];
        if (pos >= off + 188) continue;
        const payload = bytes.subarray(pos, off + 188);
        if (pid === 0) { // PAT
          let q = pusi ? 1 + payload[0] : 0;
          if (payload[q] === 0) {
            const secLen = ((payload[q + 1] & 0x0f) << 8) | payload[q + 2];
            for (let e = q + 8; e + 4 <= q + 3 + secLen - 4; e += 4) {
              const prog = (payload[e] << 8) | payload[e + 1];
              if (prog) pmtPid = ((payload[e + 2] & 0x1f) << 8) | payload[e + 3];
            }
          }
          continue;
        }
        if (pid === pmtPid) { // PMT
          let q = pusi ? 1 + payload[0] : 0;
          if (payload[q] === 2) {
            const secLen = ((payload[q + 1] & 0x0f) << 8) | payload[q + 2];
            const progInfoLen = ((payload[q + 10] & 0x0f) << 8) | payload[q + 11];
            let e = q + 12 + progInfoLen;
            const end = Math.min(q + 3 + secLen - 4, payload.length);
            while (e + 5 <= end) {
              const type = payload[e];
              const epid = ((payload[e + 1] & 0x1f) << 8) | payload[e + 2];
              const esInfoLen = ((payload[e + 3] & 0x0f) << 8) | payload[e + 4];
              streamTypes.set(epid, type);
              e += 5 + esInfoLen;
            }
          }
          continue;
        }
        if (pid === 0x1fff) continue;
        if (pusi) {
          flushPes(pid);
          // PES header
          if (!(payload[0] === 0 && payload[1] === 0 && payload[2] === 1)) continue;
          const streamId = payload[3];
          let pts = null, dts = null, headerLen = 6;
          const noHeader = streamId === 0xbc || streamId === 0xbe ||
            streamId === 0xbf || streamId === 0xf0 || streamId === 0xf1 ||
            streamId === 0xff || streamId === 0xf2 || streamId === 0xf8;
          if (!noHeader && payload.length >= 9) {
            const ptsDtsFlag = (payload[7] >> 6) & 3;
            headerLen = 9 + payload[8];
            if (ptsDtsFlag >= 2 && payload.length >= 14) {
              pts = parseTsTimestamp(payload, 9);
              dts = ptsDtsFlag === 3 && payload.length >= 19
                ? parseTsTimestamp(payload, 14) : pts;
            }
          }
          pesOpen.set(pid, { pts, dts, streamId,
            chunks: [payload.subarray(Math.min(headerLen, payload.length))] });
        } else {
          const cur = pesOpen.get(pid);
          if (cur) cur.chunks.push(payload);
        }
      }
      for (const pid of [...pesOpen.keys()]) flushPes(pid);
      // Classify tracks: PMT stream_type first, PES stream_id fallback.
      let videoPid = -1, audioPid = -1, unsupported = false;
      for (const [pid, type] of streamTypes) {
        if (type === 0x1b) videoPid = pid;
        else if (type === 0x0f) audioPid = pid;
        else if ([0x24, 0x11, 0x03, 0x04, 0x06, 0x81, 0x87].includes(type) &&
            pesByPid.has(pid)) unsupported = true;
      }
      if (videoPid < 0 || audioPid < 0) {
        for (const [pid, list] of pesByPid) {
          const sid = list[0] && list[0].streamId;
          if (videoPid < 0 && sid >= 0xe0 && sid <= 0xef) videoPid = pid;
          if (audioPid < 0 && sid >= 0xc0 && sid <= 0xdf) audioPid = pid;
        }
      }
      if (unsupported || videoPid < 0 || !pesByPid.has(videoPid)) return null;
      const concat = (chunks) => {
        const total = chunks.reduce((n, c) => n + c.length, 0);
        const out = new Uint8Array(total);
        let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return out;
      };
      // --- video samples (one access unit per PES) ---
      let sps = null, pps = null;
      const vSamples = [];
      for (const pes of pesByPid.get(videoPid)) {
        if (pes.pts == null) continue;
        const data = concat(pes.chunks);
        const nals = [];
        let i = 0;
        while (i + 3 < data.length) {
          let start = -1, startLen = 0;
          for (let j = i; j + 3 < data.length; j++) {
            if (data[j] === 0 && data[j + 1] === 0 && data[j + 2] === 1) {
              start = j; startLen = 3; break;
            }
            if (j + 4 < data.length && data[j] === 0 && data[j + 1] === 0 &&
                data[j + 2] === 0 && data[j + 3] === 1) {
              start = j; startLen = 4; break;
            }
          }
          if (start < 0) break;
          const nalStart = start + startLen;
          let end = data.length;
          for (let j = nalStart; j + 3 < data.length; j++) {
            if (data[j] === 0 && data[j + 1] === 0 &&
                (data[j + 2] === 1 ||
                 (j + 4 < data.length && data[j + 2] === 0 && data[j + 3] === 1))) {
              end = j; break;
            }
          }
          // Trim trailing_zero_8bits before the next start code.
          let e = end;
          while (e > nalStart + 1 && data[e - 1] === 0) e--;
          if (e > nalStart) nals.push(data.subarray(nalStart, e));
          i = end;
          if (end >= data.length) break;
        }
        const keep = [];
        let sync = false, hasSlice = false;
        for (const nal of nals) {
          const type = nal[0] & 0x1f;
          if (type === 7) { if (!sps) sps = nal.slice(); continue; }
          if (type === 8) { if (!pps) pps = nal.slice(); continue; }
          if (type === 9) continue; // AUD
          if (type === 5) { sync = true; hasSlice = true; }
          if (type === 1) hasSlice = true;
          keep.push(nal);
        }
        if (!hasSlice || !keep.length) continue;
        const total = keep.reduce((n, x) => n + 4 + x.length, 0);
        const sample = new Uint8Array(total);
        let o = 0;
        for (const nal of keep) {
          sample[o] = (nal.length >>> 24) & 255;
          sample[o + 1] = (nal.length >>> 16) & 255;
          sample[o + 2] = (nal.length >>> 8) & 255;
          sample[o + 3] = nal.length & 255;
          sample.set(nal, o + 4);
          o += 4 + nal.length;
        }
        vSamples.push({ data: sample, pts: pes.pts,
          dts: pes.dts == null ? pes.pts : pes.dts, sync });
      }
      if (!sps || !pps || !vSamples.length) return null;
      const dims = h264SpsDimensions(sps);
      if (!dims) return null;
      // --- audio samples (ADTS frames, may span PES) ---
      const aSamples = [];
      let audioInfo = null;
      if (audioPid >= 0 && pesByPid.has(audioPid)) {
        let carry = new Uint8Array(0), carryPts = null;
        for (const pes of pesByPid.get(audioPid)) {
          if (pes.pts == null && !carry.length) continue;
          const data = concat([carry, concat(pes.chunks)]);
          let basePts = carry.length && carryPts != null ? carryPts : pes.pts;
          let o = 0;
          while (o + 7 <= data.length) {
            if (data[o] !== 0xff || (data[o + 1] & 0xf0) !== 0xf0) { o++; continue; }
            const noCrc = data[o + 1] & 1;
            const profile = (data[o + 2] >> 6) & 3;
            const sfIndex = (data[o + 2] >> 2) & 15;
            const channels = ((data[o + 2] & 1) << 2) | ((data[o + 3] >> 6) & 3);
            const frameLen = ((data[o + 3] & 3) << 11) |
              (data[o + 4] << 3) | ((data[o + 5] >> 5) & 7);
            if (sfIndex >= AAC_SAMPLE_RATES.length || !channels ||
                frameLen < 7) { o++; continue; }
            if (o + frameLen > data.length) break; // carry to next PES
            const headerLen = noCrc ? 7 : 9;
            const sampleRate = AAC_SAMPLE_RATES[sfIndex];
            if (!audioInfo) {
              audioInfo = { profile, sfIndex, channels, sampleRate };
            }
            aSamples.push({ data: data.slice(o + headerLen, o + frameLen),
              pts: null, _pes: pes });
            o += frameLen;
          }
          carry = data.slice(o);
          carryPts = basePts;
          if (carry.length > 65536) return null; // not ADTS
        }
        // Recompute audio PTS cleanly: first frame of each PES
        // anchors to that PES PTS, frames step 1024 samples.
        let anchor = null, sinceAnchor = 0, lastPes = null;
        for (const s of aSamples) {
          if (s._pes !== lastPes) {
            lastPes = s._pes;
            if (s._pes.pts != null) { anchor = s._pes.pts; sinceAnchor = 0; }
          }
          if (anchor == null) { s.pts = null; continue; }
          s.pts = anchor + Math.round(sinceAnchor * 1024 * 90000 /
            audioInfo.sampleRate);
          sinceAnchor++;
          delete s._pes;
        }
        if (aSamples.some((s) => s.pts == null)) aSamples.length = 0;
      }
      // --- timing: unwrap 33-bit, fix discontinuities, durations ---
      const unwrap = (samples, get, set) => {
        let offset = 0, prev = null;
        for (const s of samples) {
          let v = get(s) + offset;
          if (prev != null && v < prev - 45000) { // wrap or new session
            offset += Math.max(8589934592, prev + 3000 - get(s));
            v = get(s) + offset;
            if (v > prev + 90000 * 10) { // discontinuity, not wrap
              offset -= (v - (prev + 3000));
              v = prev + 3000;
            }
          }
          set(s, v);
          prev = v;
        }
      };
      for (const s of vSamples) s._rawDts = s.dts;
      unwrap(vSamples, (s) => s.dts, (s, v) => { s.dts = v; });
      // PTS shares the DTS clock: shift by the same session offset
      // is approximated by keeping pts-dts (reorder delay) intact.
      for (const s of vSamples) {
        let delta = s.pts - (s._rawDts == null ? s.dts : s._rawDts);
        if (delta < -45000) delta += 8589934592;
        if (delta > 45000) delta -= 8589934592;
        s.pts = s.dts + Math.max(0, delta);
      }
      if (aSamples.length) unwrap(aSamples, (s) => s.pts, (s, v) => { s.pts = v; });
      const vDur = (i) => i + 1 < vSamples.length
        ? Math.max(1, vSamples[i + 1].dts - vSamples[i].dts)
        : (i > 0 ? Math.max(1, vSamples[i].dts - vSamples[i - 1].dts) : 3000);
      vSamples.forEach((s, i) => { s.duration = vDur(i); });
      const base = Math.min(vSamples[0].dts,
        aSamples.length ? aSamples[0].pts : Infinity);
      const vMinPts = Math.min(...vSamples.map((s) => s.pts));
      const vEnd = Math.max(...vSamples.map((s) => s.pts + s.duration));
      const aDur90 = audioInfo ? 1024 * 90000 / audioInfo.sampleRate : 0;
      const aEnd = aSamples.length
        ? aSamples[aSamples.length - 1].pts + aDur90 : base;
      const movieDurMs = Math.round((Math.max(vEnd, aEnd) - base) / 90);
      // --- MP4 boxes ---
      const u32 = (v) => new Uint8Array([(v >>> 24) & 255,
        (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
      const u16 = (v) => new Uint8Array([(v >> 8) & 255, v & 255]);
      const str = (t) => new TextEncoder().encode(t);
      const cat = (parts) => {
        const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
        let o = 0;
        for (const x of parts) { out.set(x, o); o += x.length; }
        return out;
      };
      const box = (type, ...parts) => {
        const body = cat(parts);
        return cat([u32(body.length + 8), str(type), body]);
      };
      const fullBox = (type, version, flags, ...parts) =>
        box(type, new Uint8Array([version, (flags >> 16) & 255,
          (flags >> 8) & 255, flags & 255]), ...parts);
      const mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(1000),
        u32(movieDurMs), u32(0x00010000), u16(0x0100), u16(0),
        u32(0), u32(0),
        u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000),
        u32(0), u32(0), u32(0), u32(0x40000000),
        new Uint8Array(24), u32(3));
      // delay90: empty edit before presentation starts (track
      // starts after the global base); mediaTime90: presentation
      // time in the track timeline where playback begins (B-frame
      // reorder: first presented frame is not at time zero).
      const elstFor = (delay90, mediaTime90, durMs) => {
        const entries = [];
        if (delay90 > 0) entries.push([Math.round(delay90 / 90), 0xffffffff]);
        entries.push([durMs, Math.max(0, Math.round(mediaTime90))]);
        return fullBox("elst", 0, 0, u32(entries.length),
          ...entries.flatMap(([d, mt]) => [u32(d), u32(mt), u16(1), u16(0)]));
      };
      const tkhd = (id, durMs, w, h, volume) => fullBox("tkhd", 0, 7,
        u32(0), u32(0), u32(id), u32(0), u32(durMs),
        u32(0), u32(0), u16(0), u16(0), u16(volume), u16(0),
        u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000),
        u32(0), u32(0), u32(0), u32(0x40000000),
        u32((w || 0) << 16), u32((h || 0) << 16));
      const mdhd = (timescale, duration) => fullBox("mdhd", 0, 0,
        u32(0), u32(0), u32(timescale), u32(duration),
        u16(0x55c4), u16(0)); // und
      const hdlr = (type, name) => fullBox("hdlr", 0, 0, u32(0),
        str(type), u32(0), u32(0), u32(0), str(name + "\0"));
      const dinf = box("dinf", fullBox("dref", 0, 0, u32(1),
        fullBox("url ", 0, 1)));
      const stts = (durations) => {
        const runs = [];
        for (const d of durations) {
          if (runs.length && runs[runs.length - 1][1] === d) runs[runs.length - 1][0]++;
          else runs.push([1, d]);
        }
        return fullBox("stts", 0, 0, u32(runs.length),
          ...runs.flatMap(([n, d]) => [u32(n), u32(d)]));
      };
      const stblCommon = (samples, chunkOffset) => [
        stts(samples.map((s) => s.duration)),
        fullBox("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1)),
        fullBox("stsz", 0, 0, u32(0), u32(samples.length),
          ...samples.map((s) => u32(s.data.length))),
        fullBox("stco", 0, 0, u32(1), u32(chunkOffset)),
      ];
      const avcC = box("avcC", new Uint8Array([1, sps[1], sps[2], sps[3],
        0xff, 0xe1]), u16(sps.length), sps,
        new Uint8Array([1]), u16(pps.length), pps);
      const avc1 = box("avc1", new Uint8Array(6), u16(1),
        new Uint8Array(16), u16(dims.width), u16(dims.height),
        u32(0x00480000), u32(0x00480000), u32(0), u16(1),
        new Uint8Array(32), u16(0x18), u16(0xffff), avcC);
      const vDurTotal = vSamples.reduce((n, s) => n + s.duration, 0);
      const buildMoov = (vChunkOffset, aChunkOffset) => {
        const syncIdx = vSamples.map((s, i) => s.sync ? i + 1 : 0)
          .filter(Boolean);
        const cttsRuns = [];
        let hasCtts = false;
        for (const s of vSamples) {
          const off = Math.max(0, s.pts - s.dts);
          if (off) hasCtts = true;
          if (cttsRuns.length && cttsRuns[cttsRuns.length - 1][1] === off) {
            cttsRuns[cttsRuns.length - 1][0]++;
          } else cttsRuns.push([1, off]);
        }
        const vStbl = box("stbl",
          fullBox("stsd", 0, 0, u32(1), avc1),
          ...stblCommon(vSamples, vChunkOffset).slice(0, 1),
          ...(syncIdx.length && syncIdx.length < vSamples.length
            ? [fullBox("stss", 0, 0, u32(syncIdx.length),
                ...syncIdx.map(u32))] : []),
          ...(hasCtts ? [fullBox("ctts", 0, 0, u32(cttsRuns.length),
              ...cttsRuns.flatMap(([n, d]) => [u32(n), u32(d)]))] : []),
          ...stblCommon(vSamples, vChunkOffset).slice(1));
        const vTrak = box("trak",
          tkhd(1, Math.round((vEnd - vMinPts) / 90), dims.width, dims.height, 0),
          box("edts", elstFor(vMinPts - base,
            vMinPts - vSamples[0].dts,
            Math.round((vEnd - vMinPts) / 90))),
          box("mdia", mdhd(90000, vDurTotal), hdlr("vide", "VideoHandler"),
            box("minf", fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0)),
              dinf, vStbl)));
        let aTrak = null;
        if (aSamples.length && audioInfo) {
          const asc = new Uint8Array([
            ((audioInfo.profile + 1) << 3) | (audioInfo.sfIndex >> 1),
            ((audioInfo.sfIndex & 1) << 7) | (audioInfo.channels << 3)]);
          const esds = fullBox("esds", 0, 0, new Uint8Array([
            0x03, 0x19, 0x00, 0x02, 0x00,
            0x04, 0x0d, 0x40, 0x15, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x05, 0x02, asc[0], asc[1],
            0x06, 0x01, 0x02]));
          const mp4a = box("mp4a", new Uint8Array(6), u16(1),
            new Uint8Array(8), u16(audioInfo.channels), u16(16),
            u16(0), u16(0), u32(audioInfo.sampleRate << 16), esds);
          const aSamplesMp4 = aSamples.map((s) => ({
            data: s.data, duration: 1024 }));
          const aStbl = box("stbl", fullBox("stsd", 0, 0, u32(1), mp4a),
            ...stblCommon(aSamplesMp4, aChunkOffset));
          const aStart = aSamples[0].pts - base;
          const aDurMs = Math.round(aSamples.length * 1024 * 1000 /
            audioInfo.sampleRate);
          aTrak = box("trak", tkhd(2, aDurMs, 0, 0, 0x0100),
            box("edts", elstFor(aStart, 0, aDurMs)),
            box("mdia",
              mdhd(audioInfo.sampleRate, aSamples.length * 1024),
              hdlr("soun", "SoundHandler"),
              box("minf", fullBox("smhd", 0, 0, u16(0), u16(0)),
                dinf, aStbl)));
        }
        return box("moov", mvhd, vTrak, ...(aTrak ? [aTrak] : []));
      };
      const ftyp = box("ftyp", str("isom"), u32(0x200),
        str("isom"), str("iso2"), str("avc1"), str("mp41"));
      const vBytes = vSamples.reduce((n, s) => n + s.data.length, 0);
      const moovLen = buildMoov(0, 0).length;
      const mdatHeaderLen = 8;
      const vChunkOffset = ftyp.length + moovLen + mdatHeaderLen;
      const moov = buildMoov(vChunkOffset, vChunkOffset + vBytes);
      const mdat = box("mdat",
        ...vSamples.map((s) => s.data),
        ...aSamples.map((s) => s.data));
      return cat([ftyp, moov, mdat]);
    } catch (_) { return null; }
  }
  // Segment magic validation (v59): a recording saved as .ts
  // would not open even in IINA. Cause class: HLS segments are
  // not always TS — CMAF/fMP4 segments (ftyp/moov/moof, often
  // with the init embedded in the first segment and no
  // #EXT-X-MAP) were concatenated and named .ts purely because
  // the playlist had no MAP tag; CDN error pages (HTML with
  // HTTP 200) and truncated segments were concatenated too.
  // Classify every part by magic bytes, save the correct
  // extension, remux real TS to mp4, and refuse to save garbage
  // or init-less fMP4 fragments under a playable-looking name.
  function mp4TopBoxes(bytes) {
    const boxes = [];
    let off = 0;
    while (off + 8 <= bytes.length) {
      let size = ((bytes[off] << 24) | (bytes[off + 1] << 16) |
        (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
      const type = String.fromCharCode(bytes[off + 4], bytes[off + 5],
        bytes[off + 6], bytes[off + 7]);
      let header = 8;
      if (size === 1) {
        if (off + 16 > bytes.length) break;
        size = Number((BigInt(bytes[off + 8]) << 56n) |
          (BigInt(bytes[off + 9]) << 48n) | (BigInt(bytes[off + 10]) << 40n) |
          (BigInt(bytes[off + 11]) << 32n) | (BigInt(bytes[off + 12]) << 24n) |
          (BigInt(bytes[off + 13]) << 16n) | (BigInt(bytes[off + 14]) << 8n) |
          BigInt(bytes[off + 15]));
        header = 16;
      } else if (size === 0) size = bytes.length - off;
      if (size < header) break;
      boxes.push({ type, start: off, size,
        complete: off + size <= bytes.length });
      if (off + size > bytes.length) break;
      off += size;
    }
    return boxes;
  }
  function segmentKind(buffer) {
    const b = buffer instanceof Uint8Array ? buffer
      : new Uint8Array(buffer || []);
    if (b.length < 8) return "empty";
    let i = 0;
    while (i < b.length && (b[i] === 32 || b[i] === 9 ||
        b[i] === 10 || b[i] === 13)) i++;
    if (b[i] === 0x3c) return "html"; // <
    if (b[i] === 0x7b) return "json"; // {
    if (b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56) return "flv";
    // MPEG-TS: sync byte repeating every packet.
    for (const size of [188, 192, 204]) {
      if (b.length > size * 2 && b[0] === 0x47 && b[size] === 0x47 &&
          b[size * 2] === 0x47) return "ts";
    }
    if (b.length >= 188 && b[0] === 0x47 && (b[1] & 0x1f) !== 0x1f) {
      // Single short TS segment: sync + plausible PID.
      if (b.length < 376) return "ts";
    }
    // ADTS AAC (audio-only HLS).
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "aac";
    const boxes = mp4TopBoxes(b);
    if (boxes.length && ["ftyp", "styp", "moof", "moov", "sidx",
        "free", "skip", "mdat"].includes(boxes[0].type)) {
      const types = boxes.map((x) => x.type);
      if (types.includes("moov")) return "mp4-init";
      if (types[0] === "ftyp") return "mp4-init";
      return "fmp4-seg";
    }
    return "unknown";
  }
  function classifyHlsParts(parts) {
    const list = (parts || []).filter(Boolean);
    if (!list.length) return { kind: "invalid", reason: "No segments received" };
    const kinds = list.map(segmentKind);
    const bad = kinds.findIndex((k) =>
      ["html", "json", "empty", "unknown"].includes(k));
    if (bad >= 0) {
      return { kind: "invalid", kinds, badIndex: bad,
        reason: `Segment ${bad + 1} is not video data (${kinds[bad] === "html" ||
          kinds[bad] === "json" ? "got a web/error page" : "unrecognized format"})` };
    }
    if (kinds.every((k) => k === "ts")) return { kind: "ts", kinds };
    if (kinds.every((k) => k === "aac")) return { kind: "aac", kinds };
    if (kinds.every((k) => k === "flv")) return { kind: "flv", kinds };
    if (kinds.some((k) => k === "mp4-init") &&
        kinds.every((k) => k === "mp4-init" || k === "fmp4-seg")) {
      return { kind: "fmp4", kinds };
    }
    if (kinds.every((k) => k === "fmp4-seg")) {
      return { kind: "invalid", kinds,
        reason: "Only fMP4 segments with no init segment (moov); unplayable on its own" };
    }
    return { kind: "invalid", kinds,
      reason: "Inconsistent segment formats (" + [...new Set(kinds)].join("/") + ")" };
  }
  // Cut a truncated trailing box (recording stopped / segment
  // cut mid-download); a truncated mdat takes its moof with it.
  function sanitizeFmp4Buffer(buffer) {
    const b = buffer instanceof Uint8Array ? buffer
      : new Uint8Array(buffer || []);
    const boxes = mp4TopBoxes(b);
    if (!boxes.length) return b;
    const last = boxes[boxes.length - 1];
    if (last.complete && last.start + last.size === b.length) return b;
    let cut = last.complete ? last.start + last.size : last.start;
    if (!last.complete && last.type === "mdat" && boxes.length > 1 &&
        boxes[boxes.length - 2].type === "moof") {
      cut = boxes[boxes.length - 2].start;
    }
    return b.slice(0, cut);
  }
  function trimTsBuffer(buffer) {
    const b = buffer instanceof Uint8Array ? buffer
      : new Uint8Array(buffer || []);
    const size = tsPacketSize(b);
    if (!size) return b;
    return b.slice(0, Math.floor(b.length / size) * size);
  }
  // Menu/save format wording (v59): HLS recordings save as mp4
  // (fMP4 directly, TS remuxed); FLV stays flv and says so.
  // Site APIs return Chinese quality names (Bilibili desc,
  // Kuaishou/Xiaohongshu stream name); UI is English (v59).
  function qualityNameEn(name) {
    let s = String(name || "");
    const map = [["原画", "Original"], ["蓝光", "Blu-ray"],
      ["超清", "Super HD"], ["高清", "HD"], ["标清", "SD"],
      ["流畅", "Low"], ["当前", "Current"], ["杜比", "Dolby"],
      ["质臻", "Premium"], ["帧", "fps"]];
    for (const [zh, en] of map) s = s.split(zh).join(en);
    return s;
  }
  function liveSaveFormatLabel(format) {
    return format === "flv" ? "save flv (plays in IINA/VLC)" : "save mp4";
  }
  function liveRecordLabel(txt, format) {
    return `${txt} (${liveSaveFormatLabel(format)}, tap twice to stop)`;
  }

  // Kuaishou photo id from detail/card hrefs:
  // /short-video/<id>, /fw/photo/<id>, ?photoId=<id>
  function kuaishouIdFromHref(href) {
    if (!href) return null;
    const str = String(href);
    let m = str.match(/\/(?:short-video|fw\/photo|photo)\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    m = str.match(/[?&]photoId=([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
  }

  // Kuaishou live (live.kuaishou.com, verified live 2026-12-16):
  // SSR window.__INITIAL_STATE__ home.homeLiveStream[] (and room
  // state) carries {id, poster, playUrls:[{adaptationSet:
  // {representation:[{url(.flv), name (HD/Super HD/Blu-ray), bitrate,
  // level, defaultSelect, hidden}]}}]}. Player is MSE (blob:
  // currentSrc), so the old adapter found no direct mp4 and
  // alerted 还没认准. FLV CDN sends ACAO:* so recordLiveFlv can
  // stream-read it directly, like Bilibili live. Poster URL
  // embeds the stream id (screenshot/<id>~<ts>~1) which pins the
  // playing stream among the several SSR entries; background-
  // detected .flv/.m3u8 (recent = playing) is the SPA fallback.
  function ksLiveFormatOf(url) {
    const path = String(url || "").split("?")[0].toLowerCase();
    if (path.endsWith(".flv")) return "flv";
    if (path.endsWith(".m3u8")) return "hls";
    return null;
  }
  function collectKsLiveStreams(root) {
    const out = [];
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 14) return;
      if (Array.isArray(node.playUrls)) {
        const streams = [];
        for (const pu of node.playUrls) {
          const reps = (pu && pu.adaptationSet &&
            pu.adaptationSet.representation) || [];
          for (const r of reps) {
            if (!r || r.hidden || !r.url) continue;
            const url = String(r.url).startsWith("//")
              ? "https:" + r.url : String(r.url);
            const format = ksLiveFormatOf(url);
            if (!format || streams.some((x) => x.url === url)) continue;
            streams.push({ url, format,
              name: r.name || r.shortName || "",
              bitrate: Number(r.bitrate) || 0,
              level: Number(r.level) || 0,
              defaultSelect: !!r.defaultSelect });
          }
          // Some shapes put a plain url on the playUrls entry.
          if (pu && pu.url && ksLiveFormatOf(pu.url) &&
              !streams.some((x) => x.url === pu.url)) {
            streams.push({ url: String(pu.url),
              format: ksLiveFormatOf(pu.url), name: pu.name || "",
              bitrate: Number(pu.bitrate) || 0, level: 0,
              defaultSelect: false });
          }
        }
        if (streams.length) {
          streams.sort((a, b) =>
            (b.bitrate - a.bitrate) || (b.level - a.level));
          const id = node.id != null ? String(node.id) : "";
          const key = id + "|" + streams[0].url.split("?")[0];
          if (!seen.has(key)) {
            seen.add(key);
            out.push({ id, poster: node.poster || "",
              caption: node.caption || "", streams });
          }
        }
      }
      for (const v of Object.values(node)) walk(v, depth + 1);
    };
    walk(root, 0);
    return out;
  }
  // Pin the playing entry: stream id inside poster/currentSrc,
  // else a detected stream URL belonging to an entry, else the
  // only entry. Several entries + no pin = null (never guess a
  // neighbouring room's stream).
  function pickKsLiveEntry(entries, opts) {
    const list = entries || [];
    if (!list.length) return null;
    const hay = [opts && opts.poster, opts && opts.src]
      .filter(Boolean).join(" ");
    if (hay) {
      const hit = list.find((e) => e.id && hay.includes(e.id));
      if (hit) return hit;
    }
    const detected = (opts && opts.detected) || [];
    for (const d of detected) {
      const url = d && (d.url || d);
      if (!url) continue;
      const hit = list.find((e) => e.streams.some((x) =>
        mediaPathKey(x.url) === mediaPathKey(url) ||
        (e.id && String(url).includes(e.id))));
      if (hit) return hit;
    }
    return list.length === 1 ? list[0] : null;
  }
  // Detected live stream fallback (SPA room change: SSR stale,
  // but the player is fetching this .flv/.m3u8 right now).
  // Recent detections only; newest wins, one per format.
  function pickKsDetectedLive(found, now) {
    const out = [];
    for (const kind of ["flv", "m3u8"]) {
      const recent = dedupeCandidates(((found && found[kind]) || [])
        .filter((x) => x && (x.url || x) &&
          !/[?&]only_audio=1(?:&|$)/.test(String(x.url || x)) &&
          (!x.time || (now || Date.now()) - x.time < 120000)));
      if (!recent.length) continue;
      const newest = recent.slice()
        .sort((a, b) => (b.time || 0) - (a.time || 0))[0];
      out.push({ url: newest.url || newest,
        format: kind === "flv" ? "flv" : "hls",
        name: "", bitrate: 0, level: 0, defaultSelect: false });
    }
    return out;
  }


  // TikTok/Douyin live (v55): tiktok.com/@user/live,
  // live.douyin.com/<web_rid>. SSR carries only roomId/user
  // (verified 2026-12-16: SIGI_STATE LiveRoom.liveRoomUserInfo,
  // no stream URLs); the player then calls the webcast
  // enter-room API whose response carries
  // data.stream_url{flv_pull_url:{FULL_HD1,HD1,SD1,SD2},
  // hls_pull_url, hls_pull_url_map{...}} and
  // live_core_sdk_data.pull_data.stream_data (JSON string:
  // {data:{origin|hd|sd|ld:{main:{flv,hls}}}}). harvest.js now
  // flags those markers and forwards entries; background also
  // detects pull-flv/pull-hls CDN fetches (extension-less live
  // URLs were invisible before, hence 还没侦测到Video流).
  function ttLiveInfoFromHref(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    const path = String(pathname || "");
    if (/(^|\.)tiktok\.com$/.test(host)) {
      let m = path.match(/^\/@([^/]+)\/live(?:\/|$)/);
      if (m) return { user: decodeURIComponent(m[1]), room: "" };
      m = path.match(/^\/live\/@?([^/]+)?/);
      if (m) return { user: m[1] ? decodeURIComponent(m[1]) : "", room: "" };
      return null;
    }
    if (host === "live.douyin.com") {
      const m = path.match(/^\/([A-Za-z0-9_-]+)/);
      return { user: "", room: m ? m[1] : "" };
    }
    if (/(^|\.)douyin\.com$/.test(host) && /^\/live(\/|$)/.test(path)) {
      const m = path.match(/^\/live\/([A-Za-z0-9_-]+)?/);
      return { user: "", room: (m && m[1]) || "" };
    }
    return null;
  }
  function ttLiveFormatOf(url) {
    const u = String(url || "");
    const path = u.split("?")[0].toLowerCase();
    if (path.endsWith(".flv")) return "flv";
    if (path.endsWith(".m3u8")) return "hls";
    let host = "";
    try { host = new URL(u).hostname.toLowerCase(); } catch (_) {}
    if (/pull-flv/.test(host)) return "flv";
    if (/pull-hls/.test(host)) return "hls";
    return null;
  }
  // Candidate URLs for one recorder, wrong-format URLs removed
  // (v60, Douyin live stuck at 0:30/0:30 connecting…): a gear
  // entry merges its FLV and HLS URLs into one urls list with
  // format "hls", FLV first — recordLiveHls then fetched the
  // FLV stream as if it were a playlist and hung on it past
  // the deadline, saving nothing. Unknown-format URLs stay
  // (extension-less CDN paths); known opposite-format go.
  function liveCandidatesFor(urls, format) {
    const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
    const out = [];
    for (const u of list) {
      const f = ttLiveFormatOf(u);
      if (f && f !== format) continue;
      if (!out.includes(u)) out.push(u);
    }
    return out;
  }
  const TT_LIVE_GEAR = {
    FULL_HD1: ["Original", 6], ORIGIN: ["Original", 6], OD: ["Original", 6],
    BD: ["Blu-ray", 5], UHD: ["Blu-ray", 5],
    HD1: ["Super HD", 4], HD: ["Super HD", 4], SD1: ["HD", 3],
    SD: ["HD", 3], MD: ["SD", 2], SD2: ["SD", 2],
    LD: ["Low", 1],
  };
  // Gear code -> [label, rank]; null = do not show in the
  // quality menu. ao/AUDIO is the audio-only rendition
  // (stream_data ao, URL carries only_audio=1; Douyin menu
  // screenshot 2026-12-16 showed raw "ao"/"md" rows) — never
  // a video quality. md = medium definition = SD. Unknown
  // codes are hidden too (caller keeps one as a Current fallback
  // only when no known video gear exists at all).
  function ttLiveGear(gear) {
    let key = String(gear || "").trim().toUpperCase();
    if (!key || key === "AO" || key === "AUDIO" ||
        key === "AUDIO_ONLY" || key === "ONLY_AUDIO") return null;
    let fps = 0;
    const m = key.match(/^(.+?)_(30|60)$/);
    if (m && TT_LIVE_GEAR[m[1]]) { key = m[1]; fps = Number(m[2]); }
    const g = TT_LIVE_GEAR[key];
    if (!g) return null;
    return fps > 30 ? [g[0] + fps + "fps", g[1] + 0.5] : g;
  }
  function ttLiveAudioOnlyUrl(url) {
    return /[?&]only_audio=1(?:&|$)/.test(String(url || ""));
  }
  function collectTtLiveStreams(root) {
    const out = [];
    const seen = new Set();
    const norm = (u) => {
      if (typeof u !== "string") return null;
      let x = u.trim();
      if (x.startsWith("//")) x = "https:" + x;
      return /^https?:\/\//.test(x) ? x : null;
    };
    const addEntry = (id, user, poster, streams) => {
      // One entry per quality: HLS preferred over FLV (records
      // to .mp4/.ts), mirrors kept as fallback urls.
      const byGear = new Map();
      for (const st of streams) {
        const key = st.name || st.format;
        const prev = byGear.get(key);
        if (!prev) { byGear.set(key, { ...st, urls: [st.url] }); continue; }
        if (st.defaultSelect) prev.defaultSelect = true;
        if (prev.format !== "hls" && st.format === "hls") {
          // Preferred format's URL goes FIRST: urls[0] is what
          // the recorder tries first (v60: FLV-first urls made
          // the HLS recorder fetch the FLV stream as a playlist).
          prev.format = "hls"; prev.url = st.url;
          prev.urls = [st.url, ...prev.urls.filter((u) => u !== st.url)];
        } else if (!prev.urls.includes(st.url)) {
          prev.urls.push(st.url);
        }
      }
      const list = [...byGear.values()].sort((a, b) =>
        (b.rank - a.rank) || (a.format === "hls" ? -1 : 1));
      if (!list.length) return;
      const key = (id || user || "") + "|" +
        list.map((x) => x.url.split("?")[0]).join(",");
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ id: id || "", user: user || "",
        poster: poster || "", streams: list });
    };
    const streamsFromStreamUrl = (su) => {
      const streams = [];
      const unknown = []; // hidden unless no known gear at all
      if (!su || typeof su !== "object") return streams;
      const pushGear = (gear, url, format, defaultSelect) => {
        if (!url || !format || ttLiveAudioOnlyUrl(url)) return;
        if (/^(AO|AUDIO|AUDIO_ONLY|ONLY_AUDIO)$/i.test(
            String(gear || "").trim())) return; // audio-only
        const g = ttLiveGear(gear);
        const st = { url, format, name: g ? g[0] : "Current",
          rank: g ? g[1] : 3, bitrate: 0,
          defaultSelect: !!defaultSelect };
        (g ? streams : unknown).push(st);
      };
      const pushMap = (map, forceFormat) => {
        if (!map || typeof map !== "object") return;
        for (const [gear, val] of Object.entries(map)) {
          const url = norm(typeof val === "string" ? val
            : val && (val.url || val.main_url || val.mainUrl));
          if (!url) continue;
          pushGear(gear, url, forceFormat || ttLiveFormatOf(url),
            String(gear).toUpperCase() ===
            String(su.default_resolution || "").toUpperCase());
        }
      };
      pushMap(su.flv_pull_url || su.flvPullUrl, "flv");
      pushMap(su.hls_pull_url_map || su.hlsPullUrlMap, "hls");
      const hls = norm(su.hls_pull_url || su.hlsPullUrl);
      if (hls && !ttLiveAudioOnlyUrl(hls) &&
          !streams.some((x) => x.url === hls)) {
        streams.push({ url: hls, format: "hls", name: "Current",
          rank: 3, bitrate: 0, defaultSelect: true });
      }
      // live_core_sdk_data.pull_data.stream_data: JSON string
      // {data:{origin:{main:{flv,hls}},hd:...,sd:...,ld:...}}
      let sd = su.live_core_sdk_data && su.live_core_sdk_data.pull_data &&
        su.live_core_sdk_data.pull_data.stream_data;
      if (typeof sd === "string") { try { sd = JSON.parse(sd); } catch (_) { sd = null; } }
      const data = sd && sd.data;
      if (data && typeof data === "object") {
        for (const [gear, val] of Object.entries(data)) {
          const main = val && (val.main || val);
          if (!main || typeof main !== "object") continue;
          for (const [field, format] of [["flv", "flv"], ["hls", "hls"]]) {
            const url = norm(main[field]);
            if (url && !streams.some((x) => x.url === url) &&
                !unknown.some((x) => x.url === url)) {
              pushGear(gear, url, format, false);
            }
          }
        }
      }
      // Unknown gear codes stay hidden when any known video
      // gear exists; alone they collapse to one Current fallback
      // (never a raw code like "ao"/"md" in the menu).
      return streams.length ? streams : unknown.slice(0, 2);
    };
    const walk = (node, depth, inherited) => {
      if (!node || typeof node !== "object" || depth > 16) return;
      const id = String(node.room_id || node.roomId ||
        (node.stream_url || node.streamUrl ? node.id : "") ||
        inherited.id || "");
      const user = String((node.owner && (node.owner.unique_id ||
        node.owner.uniqueId)) || node.unique_id || node.uniqueId ||
        inherited.user || "");
      const poster = (typeof node.cover === "string" ? node.cover : "") ||
        node.cover_url || node.coverUrl ||
        (node.cover && node.cover.url_list && node.cover.url_list[0]) ||
        inherited.poster || "";
      const su = node.stream_url || node.streamUrl;
      if (su && typeof su === "object") {
        addEntry(id, user, poster, streamsFromStreamUrl(su));
      }
      // Bare pull URLs on a room object.
      const bare = [];
      // The stream_url container itself carries hls_pull_url as a
      // string; it is not a bare room object (duplicate entry).
      const isStreamUrlBox = node.flv_pull_url && typeof node.flv_pull_url === "object" ||
        node.hls_pull_url_map || node.live_core_sdk_data;
      for (const k of isStreamUrlBox ? [] : ["flv_pull_url", "hls_pull_url", "pull_url",
          "play_url", "flv_url", "hls_url"]) {
        const url = norm(node[k]);
        const format = url && ttLiveFormatOf(url);
        if (format) bare.push({ url, format, name: "Current", rank: 3,
          bitrate: 0, defaultSelect: true });
      }
      if (bare.length && (id || user)) addEntry(id, user, poster, bare);
      for (const v of Object.values(node)) {
        walk(v, depth + 1, { id, user, poster });
      }
    };
    walk(root, 0, { id: "", user: "", poster: "" });
    return out;
  }
  // Pin the playing entry by room id / user / detected stream;
  // a lone entry wins; several unpinned = null (never guess a
  // recommended room's stream).
  function pickTtLiveEntry(entries, opts) {
    const list = entries || [];
    if (!list.length) return null;
    const o = opts || {};
    if (o.room) {
      const hit = list.find((e) => e.id && String(e.id) === String(o.room));
      if (hit) return hit;
    }
    if (o.user) {
      const hit = list.find((e) => e.user &&
        e.user.toLowerCase() === String(o.user).toLowerCase());
      if (hit) return hit;
    }
    for (const d of o.detected || []) {
      const url = d && (d.url || d);
      if (!url) continue;
      const hit = list.find((e) => e.streams.some((x) =>
        (x.urls || [x.url]).some((u) =>
          mediaPathKey(u) === mediaPathKey(url))));
      if (hit) return hit;
    }
    return list.length === 1 ? list[0] : null;
  }

  // Xiaohongshu live (v58): xiaohongshu.com/livestream/<id>.
  // SSR liveStream.roomData.roomInfo carries pullConfig +
  // deeplink (both undefined unauthenticated, verified
  // 2026-12-16 curl: pageStatus pending, roomId 0); logged in,
  // the room API fills them and deeplink embeds flvUrl=
  // https://live-source-play.xhscdn.com/live/<stream>.flv
  // (same basename serves .m3u8). Player is MSE, old adapter
  // only knew note masterUrl and fell to generic
  // 还没侦测到Video流. Harvest the API, scan SSR text for
  // deeplink/flvUrl/pullConfig URLs, background-detected
  // .flv/.m3u8 as fallback; record like other live sites.
  function xhsLiveInfoFromHref(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    if (!/(^|\.)(xiaohongshu|rednote)\.com$/.test(host)) return null;
    const m = String(pathname || "").match(
      /\/(?:hina\/)?livestream\/([A-Za-z0-9_-]+)/);
    return m ? { room: m[1] } : null;
  }
  function xhsLiveFormatOf(url) {
    const path = String(url || "").split("?")[0].toLowerCase();
    if (path.endsWith(".flv")) return "flv";
    if (path.endsWith(".m3u8")) return "hls";
    return null;
  }
  function xhsNormUrl(u) {
    if (typeof u !== "string") return null;
    let x = u.trim().replace(/\\u002F/gi, "/").replace(/\\\//g, "/");
    if (x.startsWith("//")) x = "https:" + x;
    if (x.startsWith("http://")) x = "https://" + x.slice(7);
    return /^https:\/\//.test(x) ? x : null;
  }
  // Stream urls hiding in a deeplink / arbitrary string:
  // flvUrl=/hlsUrl= params (possibly double-encoded) and bare
  // .flv/.m3u8 URLs.
  function xhsLiveUrlsFromText(text) {
    const out = [];
    const push = (u) => {
      const url = xhsNormUrl(u);
      if (url && xhsLiveFormatOf(url) &&
          !out.some((x) => x.url === url)) {
        out.push({ url, format: xhsLiveFormatOf(url) });
      }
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
  const XHS_LIVE_NAME = [
    [/原画|origin|od\b/i, "Original", 6], [/蓝光|bd\b|uhd/i, "Blu-ray", 5],
    [/超清|hd\b/i, "Super HD", 4], [/高清|sd\b/i, "HD", 3],
    [/标清|md\b/i, "SD", 2], [/流畅|ld\b/i, "Low", 1],
  ];
  function xhsLiveName(raw, format) {
    const t = String(raw || "");
    for (const [re, name, rank] of XHS_LIVE_NAME) {
      if (re.test(t)) return [name, rank];
    }
    return ["Current", 3];
  }
  function collectXhsLiveStreams(root) {
    const out = [];
    const seen = new Set();
    const finish = (id, poster, raw) => {
      // Dedupe by path; synthesise the sibling format for the
      // xhscdn live-source-play pattern (flv <-> m3u8 same
      // basename), marked so a real URL always outranks it.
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
      if (!streams.length) return;
      streams.sort((a, b) => (b.rank - a.rank) ||
        ((a.synthesized ? 1 : 0) - (b.synthesized ? 1 : 0)) ||
        (a.format === "hls" ? -1 : 1));
      for (const st of streams) st.urls = [st.url];
      const key = (id || "") + "|" +
        streams.map((x) => x.url.split("?")[0]).join(",");
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ id: id || "", poster: poster || "", streams });
    };
    const walk = (node, depth, inherited) => {
      if (!node || typeof node !== "object" || depth > 16) return;
      const id = String(node.roomId || node.room_id ||
        node.liveId || node.live_id ||
        (node.pullConfig || node.deeplink ? node.id : "") ||
        inherited.id || "");
      const poster = (typeof node.roomCover === "string"
          ? node.roomCover : "") ||
        (typeof node.cover === "string" ? node.cover : "") ||
        node.coverUrl || inherited.poster || "";
      const raw = [];
      const pushUrl = (u, nameRaw, bitrate, def) => {
        const url = xhsNormUrl(u);
        const format = url && xhsLiveFormatOf(url);
        if (!format) return;
        const [name, rank] = xhsLiveName(nameRaw, format);
        const prev = raw.find((x) => x.url === url);
        if (prev) { // unnamed text hit first: upgrade metadata
          if (rank > prev.rank || prev.name === "Current") {
            prev.name = name; prev.rank = rank;
          }
          if (bitrate) prev.bitrate = Number(bitrate) || prev.bitrate;
          if (def) prev.defaultSelect = true;
          return;
        }
        raw.push({ url, format, name, rank,
          bitrate: Number(bitrate) || 0,
          defaultSelect: !!def, synthesized: false });
      };
      // pullConfig: object / array / JSON string of renditions.
      let pc = node.pullConfig;
      if (typeof pc === "string") {
        for (const x of xhsLiveUrlsFromText(pc)) pushUrl(x.url, "");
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
      if (typeof node.deeplink === "string") {
        for (const x of xhsLiveUrlsFromText(node.deeplink)) {
          pushUrl(x.url, "", 0, true);
        }
      }
      for (const k of ["flvUrl", "hlsUrl", "m3u8Url", "flv_url",
          "hls_url"]) {
        if (typeof node[k] === "string") {
          pushUrl(node[k], node.name || node.quality || "",
            node.bitrate, true);
        }
      }
      if (raw.length) finish(id, poster, raw);
      for (const [k, v] of Object.entries(node)) {
        if (k === "pullConfig") continue;
        walk(v, depth + 1, { id, poster });
      }
    };
    walk(root, 0, { id: "", poster: "" });
    return out;
  }
  // Pin the playing entry by room id / detected stream; a lone
  // entry wins; several unpinned = null (never guess).
  function pickXhsLiveEntry(entries, opts) {
    const list = entries || [];
    if (!list.length) return null;
    const o = opts || {};
    if (o.room) {
      const hit = list.find((e) => e.id &&
        (String(e.id) === String(o.room) ||
         // roomId may arrive as a >2^53 JSON number (precision
         // already lost); numeric compare still pins the room.
         (Number(e.id) > 0 && Number(e.id) === Number(o.room)))) ||
        list.find((e) => e.streams.some((x) =>
          x.url.includes(String(o.room))));
      if (hit) return hit;
    }
    for (const d of o.detected || []) {
      const url = d && (d.url || d);
      if (!url) continue;
      const hit = list.find((e) => e.streams.some((x) =>
        mediaPathKey(x.url) === mediaPathKey(url)));
      if (hit) return hit;
    }
    return list.length === 1 ? list[0] : null;
  }

  // Reddit: the player (<shreddit-player>) keeps its <video> inside
  // an open shadow root, so document.querySelectorAll("video")
  // finds nothing and no button ever appears (feed screenshot
  // 2026-12-16). We read the post JSON's secure_media.reddit_video
  // (hls_url / fallback_url) client-side, plus the v.redd.it id from
  // player attributes.
  function redditVideoIdFromUrl(u) {
    if (!u) return null;
    const m = String(u).match(/v\.redd\.it\/([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  }
  function redditHlsUrl(id) {
    return "https://v.redd.it/" + id + "/HLSPlaylist.m3u8";
  }
  function redditIdFromStrings(strings) {
    for (const str of strings || []) {
      const id = redditVideoIdFromUrl(str);
      if (id) return id;
    }
    return null;
  }
  function redditPermalinkFromStrings(strings) {
    for (const str of strings || []) {
      if (!str) continue;
      const m = String(str).match(/(\/r\/[^?#\s"'<>]+\/comments\/[A-Za-z0-9]+(?:\/[^?#\s"'<>]*)?)/);
      if (m) return m[1].replace(/\/+$/, "");
    }
    return null;
  }
  function parseRedditJson(data) {
    let found = null;
    const walk = (o, d) => {
      if (found || !o || typeof o !== "object" || d > 14) return;
      const rv = o.reddit_video;
      if (rv && (rv.hls_url || rv.fallback_url)) {
        found = {
          hls: rv.hls_url || null,
          fallback: rv.fallback_url ? rv.fallback_url.split("?")[0] : null,
          dash: rv.dash_url || null,
          id: redditVideoIdFromUrl(rv.hls_url || rv.fallback_url || ""),
        };
        return;
      }
      for (const v of Object.values(o)) walk(v, d + 1);
    };
    walk(data, 0);
    return found;
  }
  // Ancestors crossing shadow boundaries (parentElement stops at
  // the shadow root; the host element continues the chain).
  function composedAncestors(el) {
    const out = [];
    let cur = el;
    while (cur && out.length < 80) {
      out.push(cur);
      if (cur.parentElement) cur = cur.parentElement;
      else {
        const root = cur.getRootNode && cur.getRootNode();
        cur = root && root.host ? root.host : null;
      }
    }
    return out;
  }
  // All <video> under root, piercing open shadow roots.
  // onShadowRoot(root) lets the caller observe each root for
  // later mutations (document MutationObserver cannot see inside).
  function collectVideos(root, onShadowRoot) {
    const videos = [];
    const seenRoots = new Set();
    const walk = (r) => {
      if (!r || seenRoots.has(r) || !r.querySelectorAll) return;
      seenRoots.add(r);
      r.querySelectorAll("video").forEach((v) => videos.push(v));
      r.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) {
          if (onShadowRoot) onShadowRoot(el.shadowRoot);
          walk(el.shadowRoot);
        }
      });
    };
    walk(root);
    return videos;
  }
  // Vimeo: homepage/carousel cards hover-play a preview <video>
  // that pauses and is replaced as the pointer moves; the old
  // adapter only read the id from location.pathname, so cards
  // (no id in URL) fell through to generic detection. Resolve the
  // card's own video id from its link/data attributes instead.
  function vimeoIdFromHref(href) {
    const s = String(href || "");
    const m = s.match(/\/video\/(\d{6,})(?:[/?#]|$)/) ||
      s.match(/\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/|album\/\d+\/video\/)(\d{6,})(?:[/?#]|$)/) ||
      s.match(/vimeo\.com\/(\d{6,})(?:[/?#]|$)/) ||
      s.match(/^\/(\d{6,})(?:[/?#]|$)/);
    return m ? m[1] : null;
  }
  function findVimeoId(v, pathname) {
    const wrap = v.closest && v.closest("a[href]");
    const wrapId = wrap && vimeoIdFromHref(wrap.getAttribute("href"));
    if (wrapId) return wrapId;
    let el = v;
    for (let i = 0; i < 14 && el; i++) {
      el = el.parentElement;
      if (!el || !el.querySelectorAll) break;
      if (el.querySelectorAll("video").length > 1) break; // neighbouring cards
      for (const attr of ["data-video-id", "data-vimeo-id", "data-id"]) {
        const val = el.getAttribute && el.getAttribute(attr);
        if (val && /^\d{6,}$/.test(val)) return val;
      }
      for (const a of el.querySelectorAll("a[href]")) {
        const id = vimeoIdFromHref(a.getAttribute("href"));
        if (id) return id;
      }
      const frame = el.querySelector && el.querySelector("iframe[src]");
      const fid = frame && vimeoIdFromHref(frame.getAttribute("src"));
      if (fid) return fid;
    }
    return vimeoIdFromHref(pathname || "");
  }
  // Strict id for the PLAYING video only: its wrapping link or a
  // data-video-id on itself/ancestors. Unlike findVimeoId this
  // never searches ancestor link lists — on the homepage hero the
  // section also holds related/title links, and the first link
  // found there is a different video (v44 generic-menu bug).
  function vimeoStrictId(v) {
    if (!v) return null;
    const wrap = v.closest && v.closest("a[href]");
    const wrapId = wrap && vimeoIdFromHref(wrap.getAttribute("href"));
    if (wrapId) return wrapId;
    let el = v;
    for (let i = 0; i < 14 && el; i++) {
      for (const attr of ["data-video-id", "data-vimeo-id"]) {
        const val = el.getAttribute && el.getAttribute(attr);
        if (val && /^\d{6,}$/.test(val)) return val;
      }
      el = el.parentElement;
    }
    return null;
  }
  // Player config carries the authoritative video id; a config
  // whose id differs from the clicked card/playing video must
  // never be downloaded (wrong-video guard).
  function vimeoConfigId(cfg) {
    const id = cfg && cfg.video && cfg.video.id;
    return id != null && /^\d{6,}$/.test(String(id)) ? String(id) : null;
  }
  function vimeoConfigMatches(cfg, id) {
    const cid = vimeoConfigId(cfg);
    return !!cid && !!id && cid === String(id);
  }
  // Player config: request.files.progressive[] (mp4, has sound;
  // often EMPTY on current Vimeo) and request.files.hls.cdns
  // {<cdn>:{url, avc_url}} with default_cdn. avc_url omits
  // av1/hevc/opus (verified live 2026-12-16: omit=av1-hevc-opus
  // vs url's omit=opus), so it is the H.264/AAC playlist
  // QuickTime can play — always prefer it over url. Dedupe
  // progressive by height (keep widest), best first; HLS last.
  function vimeoRenditions(cfg) {
    const files = (cfg && cfg.request && cfg.request.files) || {};
    const byHeight = new Map();
    for (const f of files.progressive || []) {
      if (!f || !f.url || !f.height) continue;
      const prev = byHeight.get(f.height);
      if (!prev || (f.width || 0) > (prev.width || 0)) {
        byHeight.set(f.height, { url: f.url, height: f.height,
          width: f.width || 0, fps: f.fps || 0, hls: false, sound: true,
          codec: codecOf(f.codec || f.quality || "") });
      }
    }
    const progressive = [...byHeight.values()].sort((a, b) => b.height - a.height);
    const hls = [];
    const cdns = (files.hls && files.hls.cdns) || {};
    const order = [files.hls && files.hls.default_cdn,
      ...Object.keys(cdns)].filter(Boolean);
    for (const name of [...new Set(order)]) {
      const cdn = cdns[name] || {};
      const url = cdn.avc_url || cdn.url;
      if (url && !hls.some((x) => x.url === url)) {
        hls.push({ url, height: 0, hls: true, sound: true,
          codec: cdn.avc_url ? "h264" : null });
      }
    }
    return { progressive, hls };
  }
  // Anchor rect for the card button: the card container can be a
  // whole hero section (heading + player), which put the button
  // at the page top-left, far from the video (v44 screenshot).
  // Anchor to the largest media rect (playing <video> or cover
  // <img>) inside the card instead; fall back to the card rect
  // only when no usable media exists yet.

  // v46: player.vimeo.com/video/<id>/config now returns 403
  // "Sorry" (verified live 2026-12-16 for 1166010063, with and
  // without referer/hash). The player PAGE still embeds the full
  // config as window.playerConfig = {...} (signed config/request
  // URL inside), and returns ACAO https://vimeo.com +
  // allow-credentials, so fetch it from the vimeo.com page and
  // parse the embedded JSON. Unlisted hash may only exist in
  // og:video / twitter:player meta or the player iframe src,
  // not in the detail URL (1166010063: h=b2b89f579c in meta).
  function vimeoHashFromText(text, id) {
    const s = String(text || "").replace(/&amp;/g, "&");
    const m = s.match(new RegExp("player\\.vimeo\\.com/video/" + id + "[^\"']*[?&]h=([0-9a-f]{8,})", "i")) ||
      s.match(new RegExp("vimeo\\.com/" + id + "/([0-9a-f]{8,})", "i")) ||
      s.match(new RegExp("/" + id + "/([0-9a-f]{8,})(?:[/?#\"']|$)", "i"));
    return m ? m[1] : null;
  }
  function parseVimeoPlayerConfig(html) {
    const s = String(html || "");
    const at = s.indexOf("window.playerConfig");
    if (at < 0) return null;
    const start = s.indexOf("{", at);
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); }
        catch (_) { return null; }
      }
    }
    return null;
  }
  function pickVimeoAnchorRect(cardRect, mediaRects) {
    let best = null;
    for (const r of mediaRects || []) {
      if (!r || r.width < 160 || r.height < 90) continue;
      if (!best || r.width * r.height > best.width * best.height) best = r;
    }
    return best || cardRect || null;
  }
  // Button visibility: grid/homepage pages hold dozens of
  // never-played preview <video> elements; a button for each one
  // churns layout and can starve lazy-loaded cover images, so
  // there only playing/played videos show one. Single-column
  // feeds are the opposite: the paused-on-cover video IS the
  // content, so alwaysShowHost sites show in viewport regardless
  // of play state (v37's blanket rule hid Threads buttons).
  // Vimeo card-anchored button visibility: the button belongs to
  // the CARD, not the hover-preview <video> (which pauses, resets
  // and is replaced as the pointer moves — and moving the pointer
  // toward a per-video button leaves the card, ending the preview
  // and removing the video+button before the click lands). Show
  // whenever a usable slice of the card is in the viewport; never
  // hide for pause state or carousel clipping of the main card.
  function vimeoCardVisible(rect, vw, vh) {
    if (!rect || rect.width < 160 || rect.height < 90) return false;
    const ix = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const iy = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    if (ix < 120 || iy < 60) return false;
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    if (cx >= 0 && cx <= vw && cy >= 0 && cy <= vh) return true;
    return (ix * iy) / (rect.width * rect.height) >= 0.25;
  }
  // Button position (viewport coords, position:fixed): card's
  // top-left, clamped into the visible slice so a partially
  // clipped main card still gets a reachable button.
  function vimeoButtonPos(rect, vw, vh) {
    return {
      left: Math.min(Math.max(rect.left + 8, 8), Math.max(8, vw - 110)),
      top: Math.min(Math.max(rect.top + 8, 8), Math.max(8, vh - 48)),
    };
  }
  // v52: the cover image has the same flash-and-vanish problem
  // the video had. The shared hover image button hides the
  // moment the hover preview <video> covers/replaces the cover
  // <img> (topmost media becomes video, feedImageAt bails over
  // videos, pointerout fires) — so on Vimeo the image button is
  // card-anchored too: persistent, hover-independent, top-right
  // of the same media anchor rect the video button uses.
  function vimeoImageButtonPos(rect, vw, vh, btnWidth) {
    const bw = btnWidth || 84;
    return {
      left: Math.min(Math.max(rect.right - bw - 8, 8),
        Math.max(8, vw - bw - 8)),
      top: Math.min(Math.max(rect.top + 8, 8), Math.max(8, vh - 48)),
    };
  }
  // Cover candidate records (imgRecord shape + el): largest
  // non-avatar image at card size or bigger. The caller RETAINS
  // the result, so the cover stays downloadable after the hover
  // preview replaces the <img> in the DOM.
  function pickVimeoCover(candidates) {
    let best = null;
    for (const cand of candidates || []) {
      if (!cand || looksLikeAvatar(cand)) continue;
      if ((cand.width || 0) < 160 || (cand.height || 0) < 90) continue;
      const url = bestImageUrl(cand);
      if (!url) continue;
      const area = cand.width * cand.height;
      if (!best || area > best.area) {
        best = { ...url, area, el: cand.el || null,
          displayed: cand.currentSrc || cand.src || url.fallback || "" };
      }
    }
    return best;
  }
  // Player config thumbs: {base, "640": url, "1280": url, ...}
  // (or an array of {width,url}). Fallback when the card never
  // showed a cover <img> we could capture (detail player).
  function vimeoCoverFromConfig(cfg) {
    const thumbs = cfg && cfg.video && cfg.video.thumbs;
    if (!thumbs) return null;
    let best = null;
    const consider = (width, url) => {
      if (!url || typeof url !== "string") return;
      if (!best || width > best.width) best = { width, url };
    };
    if (Array.isArray(thumbs)) {
      for (const t of thumbs) if (t) consider(t.width || 0, t.url || t.src);
    } else {
      for (const [k, v] of Object.entries(thumbs)) {
        consider(/^\d+$/.test(k) ? Number(k) : 0,
          typeof v === "string" ? v : v && (v.url || v.src));
      }
    }
    if (!best) return null;
    return { url: originalImageUrl(best.url) || best.url,
      fallback: best.url, displayed: best.url };
  }
  // Smallest ancestor (incl. self) that looks like one video card:
  // big enough to be a thumbnail/player, and containing links to
  // exactly one Vimeo id (stop before neighbouring cards merge).
  function pickVimeoCard(el) {
    let node = el, best = null;
    for (let i = 0; i < 12 && node; i++) {
      if (node.querySelectorAll) {
        const ids = new Set();
        for (const a of node.querySelectorAll("a[href]")) {
          const id = vimeoIdFromHref(a.getAttribute && a.getAttribute("href"));
          if (id) ids.add(id);
        }
        const dataId = node.getAttribute &&
          (node.getAttribute("data-video-id") || node.getAttribute("data-vimeo-id"));
        if (dataId && /^\d{6,}$/.test(dataId)) ids.add(dataId);
        if (ids.size > 1) break;
        const r = node.getBoundingClientRect && node.getBoundingClientRect();
        // Never anchor to the <video> itself — it is exactly what
        // gets replaced on hover. The card must outlive it.
        const tag = String(node.tagName || node.tag || "").toUpperCase();
        if (!best && tag !== "VIDEO" && r && r.width >= 160 && r.height >= 90) best = node;
        if (best && ids.size === 1) return best;
      }
      node = node.parentElement;
    }
    return best;
  }
  // Sites where the button must show regardless of play state.
  // Single-column feeds (IG/Threads/FB/X/TikTok/Douyin /微博/Bluesky/
  // Reddit): the video often sits paused on its cover, autoplayed
  // before we attached, or was swapped for a fresh element — the
  // v37 "playing/played only" rule (meant for grid pages) made the
  // Threads button vanish entirely in v42+. Grid pages (Pinterest
  // search, Bilibili/Kuaishou homepages) keep the played-only rule
  // so dozens of idle previews get no button/layout churn; their
  // detail pages always show. Vimeo is card-anchored separately.
  function alwaysShowHost(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    const path = String(pathname || "");
    if (/(^|\.)(instagram|facebook|reddit|vimeo|tiktok|douyin)\.com$/.test(host)) return true;
    if (/(^|\.)threads\.(net|com)$/.test(host)) return true;
    if (/(^|\.)(x|twitter)\.com$/.test(host)) return true;
    if (/(^|\.)weibo\.(com|cn)$/.test(host)) return true;
    if (/(^|\.)bsky\.app$/.test(host)) return true;
    if (/(^|\.)pinterest\.[a-z.]+$/.test(host)) return /^\/pin\//.test(path);
    if (host === "live.bilibili.com") return /^\/\d+/.test(path);
    if (/(^|\.)bilibili\.com$/.test(host)) return /^\/(video|bangumi\/play)\//.test(path);
    if (host === "live.kuaishou.com") return true;
    if (/(^|\.)(xiaohongshu|rednote)\.com$/.test(host)) {
      return /\/(?:hina\/)?livestream\//.test(path);
    }
    if (/(^|\.)kuaishou\.com$/.test(host)) return /^\/(short-video|fw\/photo)\//.test(path);
    return false;
  }
  function shouldShowButton(state) {
    if (!state) return false;
    if (state.width < 80 || state.height < 60) return false;
    // persistent (card-anchored): clipping/pause never hide it.
    if (state.persistent) return true;
    // Off-viewport feed videos get no button (and no layout work);
    // undefined = caller did not measure, assume in viewport.
    if (state.inViewport === false) return false;
    if (state.visibleRatio < 0.5) return false;
    // alwaysShow (see alwaysShowHost): show in viewport at a sane
    // size regardless of played state. Size + clipping still guard
    // against floating buttons on neighbouring carousel cards.
    if (state.alwaysShow) return true;
    return !!(state.playing || state.played || state.currentTime > 0);
  }


  // ---------- image download (v48, own implementation) ----------
  // Approach: hover a large image -> button -> menu (original /
  // all images in this post / all images on page). Originals come
  // from srcset's largest candidate, data-* full-size attributes,
  // harvested post data (IG carousel photo children, X photos,
  // Pinterest orig, Weibo large), and per-CDN URL rules that undo
  // the resize the page applied. Every download tries the
  // original first and falls back to the displayed URL, so a
  // wrong guess never loses the image.
  function parseSrcset(srcset) {
    const out = [];
    if (!srcset || typeof srcset !== "string") return out;
    // URLs may contain commas (CDN params); split on commas that
    // are followed by whitespace + a URL-ish token, then parse the
    // trailing descriptor of each part.
    for (const part of srcset.split(/,\s+(?=[^\s]+\s+\d+(?:\.\d+)?[wx]\b|[^\s]+$)/)) {
      const m = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)([wx]))?$/);
      if (!m) continue;
      out.push({ url: m[1], width: m[3] === "w" ? Number(m[2]) : 0,
        density: m[3] === "x" ? Number(m[2]) : 0 });
    }
    return out;
  }
  function largestSrcsetUrl(srcset) {
    const list = parseSrcset(srcset);
    if (!list.length) return null;
    return list.slice().sort((a, b) =>
      (b.width - a.width) || (b.density - a.density))[0].url;
  }
  // Undo CDN resizing. Conservative: only well-known rules; the
  // caller keeps the displayed URL as fallback.
  function originalImageUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    let u = raw.trim();
    if (u.startsWith("//")) u = "https:" + u;
    if (!/^https?:\/\//.test(u)) return null;
    let url;
    try { url = new URL(u); } catch (_) { return null; }
    const host = url.hostname.toLowerCase();
    // X/Twitter: name=orig is the full-size original.
    if (/(^|\.)twimg\.com$/.test(host)) {
      url.pathname = url.pathname.replace(/:(small|medium|large|thumb|orig)$/i, "");
      if (/\/media\//.test(url.pathname)) {
        if (!url.searchParams.get("format")) {
          const m = url.pathname.match(/\.(jpe?g|png|webp|gif)$/i);
          if (m) { url.searchParams.set("format", m[1].toLowerCase().replace("jpeg", "jpg"));
            url.pathname = url.pathname.replace(/\.[a-z]+$/i, ""); }
        }
        url.searchParams.set("name", "orig");
      }
      return url.href;
    }
    // Pinterest: /236x/ /474x/ /736x/ -> /originals/
    if (/(^|\.)pinimg\.com$/.test(host)) {
      url.pathname = url.pathname.replace(/^\/(?:\d+x\d*|orig)\//, "/originals/");
      return url.href;
    }
    // Reddit preview -> original host, no resize query.
    if (host === "preview.redd.it") {
      url.hostname = "i.redd.it"; url.search = "";
      return url.href;
    }
    if (host === "external-preview.redd.it") {
      for (const k of ["width", "height", "crop", "auto", "s"]) url.searchParams.delete(k);
      return url.href;
    }
    // Bilibili: ...jpg@672w_378h_1c.webp -> ...jpg
    if (/(^|\.)hdslb\.com$/.test(host)) {
      url.pathname = url.pathname.replace(/@[^/]+$/, "");
      return url.href;
    }
    // Weibo: /mw690/ /orj360/ /thumb180/ /bmiddle/ -> /large/
    if (/(^|\.)sinaimg\.cn$/.test(host)) {
      url.pathname = url.pathname.replace(
        /^\/(?:mw\d+|orj\d+|thumb\d+|bmiddle|small|square|thumbnail|wap\d+|woriginal)\//, "/large/");
      return url.href;
    }
    // Xiaohongshu: strip imageView2 resize query and !style suffix.
    if (/(^|\.)(xiaohongshu\.com|xhscdn\.com)$/.test(host)) {
      url.pathname = url.pathname.replace(/![^/]+$/, "");
      for (const k of [...url.searchParams.keys()])
        if (/imageView|imageMogr|w|h|width|height|quality|format/i.test(k)) url.searchParams.delete(k);
      return url.href;
    }
    // Meta CDN (IG/FB/Threads): stp=dst-jpg_s1080x1080_e35 carries
    // the resize; drop the size token, keep the rest. Also drop
    // /s1080x1080/ style path segments.
    if (/(^|\.)(fbcdn\.net|cdninstagram\.com)$/.test(host) || /scontent/.test(host)) {
      url.pathname = url.pathname.replace(/\/(?:s|p|c)\d+x\d+(?:\/|$)/g, "/");
      const stp = url.searchParams.get("stp");
      if (stp) {
        const cleaned = stp.replace(/_(?:s|p|c)\d+x\d+/g, "").replace(/_nc_ht=[^&]*/g, "");
        if (cleaned && cleaned !== stp) url.searchParams.set("stp", cleaned);
      }
      return url.href;
    }
    // Google user content: =w800-h600 / =s200 -> =s0 (original).
    if (/(^|\.)googleusercontent\.com$/.test(host)) {
      url.pathname = url.pathname.replace(/=[swh]\d+(?:-[a-z0-9-]+)?$/i, "=s0");
      return url.href;
    }
    // YouTube thumbs: hqdefault -> maxresdefault (fallback kept).
    if (host === "i.ytimg.com") {
      url.pathname = url.pathname.replace(/\/(?:default|mqdefault|hqdefault|sddefault)\.jpg$/i,
        "/maxresdefault.jpg");
      return url.href;
    }
    // Vimeo cover CDN: i.vimeocdn.com/video/<id>_<hash>-d_640x360
    // (or -d_640). Ask for a large rendition; the displayed URL
    // stays as fallback if the source is smaller.
    if (/(^|\.)vimeocdn\.com$/.test(host)) {
      url.pathname = url.pathname.replace(/-d_\d+(?:x\d+)?(?=\.|$)/,
        "-d_1920x1080");
      return url.href;
    }
    // Bluesky CDN: /img/feed_thumbnail/plain/<did>/<cid>@jpeg is a
    // resized rendition; feed_fullsize is the original. Avatar /
    // banner renditions keep their kind (they are not post images).
    // Without this rule the generic query-stripper below returned
    // the thumbnail unchanged, and a page URL picked as a candidate
    // saved the Bluesky HTML shell as ".jpg" (no thumbnail).
    if (host === "cdn.bsky.app") {
      url.pathname = url.pathname.replace(
        /^\/img\/(?:feed_thumbnail|feed_fullsize)\//, "/img/feed_fullsize/");
      url.search = "";
      return url.href;
    }
    // WordPress / generic thumbnail suffix: photo-300x200.jpg
    url.pathname = url.pathname.replace(/-\d{2,4}x\d{2,4}(\.[a-z0-9]+)$/i, "$1");
    // Generic resize query params.
    for (const k of ["w", "h", "width", "height", "imwidth", "imheight",
      "maxwidth", "maxheight", "resize", "fit", "crop", "thumb",
      "thumbnail", "quality", "q"]) url.searchParams.delete(k);
    return url.href;
  }
  function isImageUrl(u) {
    if (!u || typeof u !== "string") return false;
    if (/^data:image\//.test(u)) return true;
    try {
      const url = new URL(u.startsWith("//") ? "https:" + u : u);
      if (/\.(jpe?g|png|webp|gif|avif|bmp|svg)$/i.test(url.pathname)) return true;
      if (/(^|\.)(twimg\.com|pinimg\.com|sinaimg\.cn|hdslb\.com)$/.test(url.hostname)) return true;
      if (url.hostname === "cdn.bsky.app" && /^\/img\//.test(url.pathname)) return true;
      if (/(^|\.)vimeocdn\.com$/.test(url.hostname)) return true;
      if (/(^|\.)(fbcdn\.net|cdninstagram\.com)$/.test(url.hostname)) return true;
      if (/format=(jpe?g|png|webp|gif)/i.test(url.search)) return true;
      return false;
    } catch (_) { return false; }
  }
  // A URL that is a web page, not an image file: fetching it can
  // only return HTML. Known social page hosts + obvious page paths.
  function isPageUrl(u) {
    if (!u || typeof u !== "string") return false;
    if (/^data:image\//.test(u)) return false;
    let url;
    try { url = new URL(u.startsWith("//") ? "https:" + u : u); }
    catch (_) { return false; }
    if (isImageUrl(u)) return false;
    const host = url.hostname.toLowerCase();
    if (/(^|\.)(bsky\.app|threads\.(net|com)|instagram\.com|x\.com|twitter\.com|facebook\.com|reddit\.com|tiktok\.com|douyin\.com|pinterest\.[a-z.]+)$/.test(host) &&
        host !== "cdn.bsky.app") return true;
    if (/\.(html?|php|aspx?)$/i.test(url.pathname)) return true;
    return false;
  }
  // Best URL for one <img>-like candidate record.
  function bestImageUrl(cand) {
    if (!cand) return null;
    const fromSrcset = largestSrcsetUrl(cand.srcset);
    const ordered = [cand.dataOriginal, cand.dataFull, cand.dataLarge,
      cand.dataZoom, cand.linkHref, fromSrcset, cand.dataSrc,
      cand.currentSrc, cand.src].filter(Boolean);
    for (const u of ordered) {
      const full = typeof u === "string" && u.startsWith("//") ? "https:" + u : u;
      if (full && (/^https?:\/\//.test(full) || /^data:image\//.test(full))) {
        // A parent link / data-* attribute only counts if it points
        // at an image file — otherwise it is a post page URL and
        // fetching it saves HTML as .jpg (Bluesky "Discover" file).
        const isAttr = u === cand.linkHref || u === cand.dataOriginal ||
          u === cand.dataFull || u === cand.dataLarge || u === cand.dataZoom;
        if (isAttr && !isImageUrl(full)) continue;
        if (isPageUrl(full)) continue;
        return { url: originalImageUrl(full) || full, fallback: full };
      }
    }
    return null;
  }
  function looksLikeAvatar(cand) {
    const hay = [cand && cand.alt, cand && cand.className, cand && cand.src]
      .filter(Boolean).join(" ").toLowerCase();
    return /avatar|profile[-_ ]?(pic|photo|image)|user[-_ ]?icon|favicon|sprite|emoji|logo/.test(hay);
  }
  // Large enough to deserve a hover button; avatars/icons excluded
  // by size first (displayed), natural size as a second signal for
  // carousel slides that are clipped but full-size in the DOM.
  function isLargeImageState(state) {
    if (!state) return false;
    const w = state.width || 0, h = state.height || 0;
    if (w >= 200 && h >= 140) return true;
    if (w >= 160 && h >= 160) return true;
    if ((state.naturalWidth || 0) >= 600 && w >= 140 && h >= 100) return true;
    return false;
  }
  function imageDedupeKey(u) {
    try { const x = new URL(u); return x.origin + x.pathname; }
    catch (_) { return String(u || ""); }
  }
  function dedupeImages(items) {
    const seen = new Set(), out = [];
    for (const it of items || []) {
      if (!it || !it.url) continue;
      const k = imageDedupeKey(it.url);
      if (seen.has(k)) continue;
      seen.add(k); out.push(it);
    }
    return out;
  }
  // Pure batch selection over candidate records (unit-tested).
  function collectImageItems(candidates) {
    const out = [];
    for (const cand of candidates || []) {
      if (!cand || looksLikeAvatar(cand)) continue;
      if (!isLargeImageState(cand)) continue;
      const best = bestImageUrl(cand);
      if (best) out.push({ ...best, width: cand.naturalWidth || cand.width || 0,
        height: cand.naturalHeight || cand.height || 0 });
    }
    return dedupeImages(out);
  }
  function imageExtOf(url, contentType) {
    const ct = String(contentType || "").toLowerCase();
    const byType = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
      "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp",
      "image/svg+xml": "svg" }[ct.split(";")[0].trim()];
    if (byType) return byType;
    try {
      const u = new URL(url);
      const fmt = u.searchParams.get("format");
      if (fmt && /^(jpe?g|png|webp|gif)$/i.test(fmt)) return fmt.toLowerCase().replace("jpeg", "jpg");
      const m = u.pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp|svg)$/i);
      if (m) return m[1].toLowerCase().replace("jpeg", "jpg");
    } catch (_) {}
    return "jpg";
  }
  // Actual format from magic bytes, or null. The saved extension
  // comes from THIS, not the URL: a WebP/AVIF saved as .jpg gets
  // no Finder thumbnail and looks broken.
  function imageFormatOf(buffer) {
    if (!buffer || buffer.byteLength < 16) return null;
    const b = new Uint8Array(buffer.slice(0, 32));
    const head = String.fromCharCode(...b).toLowerCase();
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
    if (head.startsWith("gif8")) return "gif";
    if (head.startsWith("riff") && head.slice(8, 12) === "webp") return "webp";
    if (head.slice(4, 8) === "ftyp" && /avif|avis/.test(head.slice(8, 16))) return "avif";
    if (head.startsWith("bm")) return "bmp";
    const text = head.replace(/^\ufeff/, "").trimStart();
    if (text.startsWith("<svg") || (text.startsWith("<?xml") && head.includes("<svg"))) return "svg";
    return null;
  }
  function validateImageBuffer(buffer) {
    if (!buffer || buffer.byteLength < 2048) return "File too small, not an image";
    // Scan a real head window: HTML may start with BOM/whitespace/
    // comments before <!doctype, JSON errors start with {. Never
    // save either as an image, whatever the URL claimed.
    const raw = new Uint8Array(buffer.slice(0, 512));
    const head = String.fromCharCode(...raw).toLowerCase()
      .replace(/^\ufeff/, "").trimStart();
    if (head.startsWith("<!doctype") || head.startsWith("<html") ||
        head.startsWith("<!--") || head.startsWith("{") || head.startsWith("[")) {
      return "Got a web page, not an image";
    }
    if (!imageFormatOf(buffer)) return "Wrong file format, not an image";
    return null;
  }
  // Harvested image lists keyed by post: pick this post's images
  // in slide order (carousel children carry 1-based index).
  function harvestedPostImages(map, key) {
    if (!map || !key) return [];
    const children = [];
    for (const [k, v] of map) {
      const m = String(k).match(/^(.+)#(\d+)$/);
      if (m && m[1] === key && v && v.length) children.push({ index: Number(m[2]), items: v });
    }
    if (children.length) {
      return dedupeImages(children.sort((a, b) => a.index - b.index)
        .flatMap((c) => c.items));
    }
    const direct = map.get(key);
    return direct && direct.length ? dedupeImages(direct) : [];
  }

  // ---------- topmost media at a point (v49) ----------
  // Threads/IG media viewer stacks carousel slides on top of each
  // other (no clipping/transform to measure): a hidden video
  // slide keeps a full-size rect behind the current image slide,
  // so visibleRatio said "visible" and its download button (plus
  // every other hidden slide's) floated over the image, opening
  // the video menu when the user clicked the picture. The only
  // reliable "which slide is showing" signal there is stacking
  // order: elementsFromPoint, top first. Pure core over stack
  // descriptors {tag, el, ours, coverFor, shadowVideo}:
  // - our own buttons/menu are skipped;
  // - first VIDEO wins as video;
  // - first IMG wins as image, UNLESS it is that video's cover
  //   overlay (coverFor set by the DOM layer), then it's video;
  // - a shadow-DOM host (Reddit shreddit-player) counts as its
  //   inner video.
  function topMediaFromStack(stack) {
    for (const e of stack || []) {
      if (!e || e.ours) continue;
      const tag = String(e.tag || "").toUpperCase();
      if (tag === "VIDEO") return { kind: "video", el: e.el || null };
      if (tag === "IMG") {
        if (e.coverFor) return { kind: "video", el: e.coverFor, cover: e.el || null };
        return { kind: "image", el: e.el || null };
      }
      if (e.shadowVideo) return { kind: "video", el: e.shadowVideo };
    }
    return null;
  }
  // A media button shows only when its element is the topmost
  // media at the probe point. No media at the point (black bars,
  // exotic embedding) does not hide it — clipping/size guards
  // already ran; hiding on "unknown" caused past regressions.
  function mediaButtonVisible(top, el) {
    if (!top) return true;
    return top.el === el;
  }
  // Keep a hover button inside the viewport even when its image
  // extends past the edge (media viewer portrait images).
  function clampButtonPos(left, top, bw, bh, vw, vh, scrollX, scrollY) {
    const minL = (scrollX || 0) + 8, minT = (scrollY || 0) + 8;
    const maxL = (scrollX || 0) + Math.max(8, vw - bw - 8);
    const maxT = (scrollY || 0) + Math.max(8, vh - bh - 8);
    return {
      left: Math.min(Math.max(left, minL), maxL),
      top: Math.min(Math.max(top, minT), maxT),
    };
  }

  // Feed fallback (v50): Threads/IG feed images sit under a post
  // overlay and may be pointer-events:none, so elementsFromPoint
  // never returns the <img> and the hover button never showed in
  // the feed (media viewer worked: image fills the screen, the
  // stack contains it). When the stack has no media, pick by
  // geometry: large, non-avatar images whose rect contains the
  // point and which are actually visible (not clipped away by a
  // carousel, not opacity/display hidden). Later DOM order wins
  // (stacked slides), then smaller area (nested wrappers).
  function pickImageAtPoint(candidates, x, y) {
    let best = null;
    for (const c of candidates || []) {
      if (!c || c.avatar || c.hidden) continue;
      if (!isLargeImageState(c)) continue;
      if (x < c.left || x > c.right || y < c.top || y > c.bottom) continue;
      const visW = Math.min(c.right, c.clipRight === undefined ? c.right : c.clipRight) -
        Math.max(c.left, c.clipLeft === undefined ? c.left : c.clipLeft);
      const visH = Math.min(c.bottom, c.clipBottom === undefined ? c.bottom : c.clipBottom) -
        Math.max(c.top, c.clipTop === undefined ? c.top : c.clipTop);
      if (visW < 100 || visH < 80) continue;
      if (x < Math.max(c.left, c.clipLeft === undefined ? c.left : c.clipLeft) ||
          x > Math.min(c.right, c.clipRight === undefined ? c.right : c.clipRight) ||
          y < Math.max(c.top, c.clipTop === undefined ? c.top : c.clipTop) ||
          y > Math.min(c.bottom, c.clipBottom === undefined ? c.bottom : c.clipBottom)) continue;
      const area = (c.right - c.left) * (c.bottom - c.top);
      const order = c.order || 0;
      if (!best || order > best.order ||
          (order === best.order && area < best.area)) {
        best = { el: c.el || null, order, area };
      }
    }
    return best ? best.el : null;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { bestVariant, parseMaster, parseMedia, parseAttrs, variantHasAudio, hlsVariantMenu, ivBytes, decryptAes128, findTweetId, pickMedia, statusIdFromHref, postCodeFromHref, findPostCode, canonicalMediaUrl, dedupeCandidates, matchCandidates, directMp4Url, renditionsBySrc, collectIG, scanEmbeddedIG, carouselChildren, pickCarouselRenditions, posterStem, mediaPathKey, renditionsContainSrc, slideIndexOf, carouselSlideIndex, parseTranslateX, slideIndexFromTransform, rectOverlapRatio, slideIndexFromRects, activeDotIndex, chooseSlideIndex, posterNear, ttUrlList, tiktokRenditions, dedupeTtRenditions, ttQualityLabel, ttEntryBySrc, ttAwemeIdFromStrings, findTtAwemeId, ttDirectUrl, collectTikTokItems, tiktokIdFromHref, tiktokCardFromHref, isTikTokGridPath, isDouyinGridPath, ttGridPath, ttCardButtonsVisible, tiktokImagePostImages, collectTikTokImagePosts, pickTikTokCard, pickTikTokCardAt, extractEmbeddedJson, validateMediaBuffer, wbHttps, weiboRenditions, collectWeiboItems, weiboIdFromHref, fbIdFromHref, fbRenditions, collectFB, scanEmbeddedFB, findFbId, fbIdFromTracking, renditionsByPoster, fbPickerScore, parseDashManifest, codecOf, codecRank, sortIgRenditions, dedupeRenditions, decodeEfgTag, parseMp4Info, matchDetectedToHarvest, pickRecentDetected, mediaDurationOf, pickByDuration, pickDetectedByDuration, igPosterStems, biliBvidFromHref, findBiliBvid, biliDashRenditions, biliLiveRoomIdFromHref, findBiliLiveRoomId, biliLiveStreams, pickBiliLiveStream, biliLiveQnOptions, liveSegId, newLiveSegments, formatElapsed, liveReconnectDelayMs, shouldReconnectLive, parseFlvTags, mergeFlvBuffers, rebaseFmp4Buffer, xPosterKeys, xSyndicationParams, xSyndicationUrl, collectXItems, xMediaByPoster, xMediaBySrc, xExternalDomain, xCardInfo, xMediaByDuration, xStreamGroupKey, xDetectedPick, kuaishouIdFromHref, ksLiveFormatOf, collectKsLiveStreams, pickKsLiveEntry, pickKsDetectedLive, recordingButtonText, recordingClickAction, remuxTsToMp4, h264SpsDimensions, segmentKind, classifyHlsParts, sanitizeFmp4Buffer, trimTsBuffer, liveSaveFormatLabel, liveRecordLabel, qualityNameEn, pickMainVideoIndex, mainLiveButtonVisible, isLivePageHost, ttLiveInfoFromHref, ttLiveFormatOf, liveCandidatesFor, ttLiveGear, collectTtLiveStreams, pickTtLiveEntry, xhsLiveInfoFromHref, xhsLiveFormatOf, xhsLiveUrlsFromText, collectXhsLiveStreams, pickXhsLiveEntry, shouldShowButton, alwaysShowHost, redditVideoIdFromUrl, redditHlsUrl, redditIdFromStrings, redditPermalinkFromStrings, parseRedditJson, composedAncestors, collectVideos, pinIdFromHref, pinRenditions, pinPosterOf, collectPin, scanEmbeddedPin, findPinId, vimeoIdFromHref, findVimeoId, vimeoStrictId, vimeoConfigId, vimeoConfigMatches, vimeoRenditions, pickVimeoAnchorRect, vimeoCardVisible, vimeoButtonPos, pickVimeoCard, vimeoHashFromText, parseVimeoPlayerConfig, vimeoImageButtonPos, pickVimeoCover, vimeoCoverFromConfig, parseSrcset, largestSrcsetUrl, originalImageUrl, isImageUrl, bestImageUrl, looksLikeAvatar, isLargeImageState, dedupeImages, collectImageItems, imageExtOf, validateImageBuffer, harvestedPostImages, topMediaFromStack, mediaButtonVisible, clampButtonPos, isPageUrl, imageFormatOf, pickImageAtPoint };
  }
  function validateMediaBuffer(buffer) {
    const b = new Uint8Array(buffer.slice(0, 64));
    if (buffer.byteLength < 10000) return "File too small, not a video";
    const head = String.fromCharCode(...b.slice(0, 16)).toLowerCase();
    if (head.includes("<!doctype") || head.includes("<html") || head.trimStart().startsWith("{")) return "Got a web page, not a video";
    const box = String.fromCharCode(...b.slice(4, 8));
    if (box !== "ftyp" && box !== "styp" && box !== "moof") return "Wrong file format, not an mp4";
    // A lone fMP4 segment (styp/moof, or ftyp with no moov) is not
    // a playable file — QuickTime rejects it (v44 Vimeo generic
    // menu saved a detected segment as .mp4). A complete mp4/m4a
    // always carries a moov with sample entries.
    const info = parseMp4Info(buffer);
    if (!info.entries.length) return "Wrong format: a lone segment, not a complete mp4";
    return null;
  }
  // ---------- downloading ----------

  // Transport (v19): direct fetch FIRST. Verified 2026-12-16 with
  // Origin: https://x.com — video.twimg.com (m3u8/mp4/m4s segments)
  // returns Access-Control-Allow-Origin: https://x.com, so segments
  // download fine in the content script. Only
  // cdn.syndication.twimg.com is restricted (ACAO:
  // https://platform.twitter.com), so only small JSON like that needs
  // the background proxy. v18 proxied EVERYTHING as one giant base64
  // sendMessage reply (15MB video -> ~20MB message); that can kill /
  // restart the service worker mid-download and surface as
  // "Extension context invalidated". Now the proxy fallback uses a
  // long-lived Port with 512KB chunks, and only when direct fetch
  // fails (CORS/network TypeError).
  // After an extension reload/update, content scripts already in
  // open pages keep running but their extension context is dead:
  // chrome.runtime becomes undefined (Threads screenshot v37:
  // "Cannot read properties of undefined (reading 'sendMessage')").
  // Every chrome.* touch goes through these guards. Direct fetch +
  // saveBlob need no extension APIs, so downloads that can go
  // direct still work without a page refresh; only paths that
  // truly need the background (detected-stream list, CORS proxy)
  // ask for a refresh, in plain words, never the raw TypeError.
  function extAlive() {
    try {
      return typeof chrome !== "undefined" && !!chrome.runtime &&
        !!chrome.runtime.id &&
        typeof chrome.runtime.sendMessage === "function";
    } catch (_) { return false; }
  }
  function isInvalidated(err) {
    return /Extension context invalidated|context invalidated|Cannot read properties of undefined.*(sendMessage|connect|runtime)|chrome\.runtime is undefined|Receiving end does not exist/i
      .test(String(err && err.message || err));
  }
  function friendly(err) {
    if (isInvalidated(err)) return new Error("Extension was just updated; refresh the page and retry");
    return err instanceof Error ? err : new Error(String(err));
  }
  async function safeSendMessage(msg) {
    if (!extAlive()) throw new Error("Extension was just updated; refresh the page and retry");
    try { return await chrome.runtime.sendMessage(msg); }
    catch (err) { throw friendly(err); }
  }
  // Detected-stream list is optional help; a dead context just
  // means "no detections", never an error to show the user.
  async function getFoundSafe() {
    if (!extAlive()) return null;
    try { return await chrome.runtime.sendMessage({ type: "getFound" }); }
    catch (_) { return null; }
  }
  // Fetch deadline plumbing (v60): live recording must stop
  // and save at its deadline even when a connection hangs —
  // a Douyin HLS playlist fetch sat in "connecting…" past
  // 0:30/0:30 and nothing was saved. opts: {deadline (epoch
  // ms), perTryMs (cap per attempt), shouldStop () -> bool}.
  // Every attempt is RACED against the remaining time, not
  // just abort-signalled: a fetch that ignores abort (or a
  // proxy port that never answers) cannot hold the recorder.
  function fetchRemainingMs(opts) {
    if (!opts || !opts.deadline) return Infinity;
    return opts.deadline - Date.now();
  }
  function fetchTimeoutError(opts) {
    const err = new Error(opts && opts.deadline &&
      Date.now() >= opts.deadline
      ? "Live recording deadline reached"
      : "Download timed out");
    err.isFetchTimeout = true;
    return err;
  }
  function raceFetchDeadline(promise, opts) {
    const p = Promise.resolve(promise);
    p.catch(() => {}); // abandoned attempts must not reject unhandled
    if (!opts || (!opts.deadline && !opts.perTryMs && !opts.shouldStop)) {
      return p;
    }
    const cap = Math.min(opts.perTryMs || 45000,
      fetchRemainingMs(opts));
    if (!(cap > 0)) return Promise.reject(fetchTimeoutError(opts));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return; settled = true;
        clearTimeout(timer); clearInterval(poll);
        fn(val);
      };
      const timer = setTimeout(
        () => finish(reject, fetchTimeoutError(opts)), cap);
      const poll = opts.shouldStop ? setInterval(() => {
        if (opts.shouldStop()) {
          const err = new Error("Live recording stopped");
          err.isFetchTimeout = true;
          finish(reject, err);
        }
      }, 200) : null;
      p.then((v) => finish(resolve, v), (e) => finish(reject, e));
    });
  }
  async function directFetch(url, range, opts) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const capMs = Math.min(45000, (opts && opts.perTryMs) || 45000,
      fetchRemainingMs(opts));
    if (!(capMs > 0)) throw fetchTimeoutError(opts);
    const timer = ctrl ? setTimeout(() => ctrl.abort(), capMs) : null;
    try {
      const res = await fetch(url, {
        headers: range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : undefined,
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) {
        const err = new Error("HTTP " + res.status);
        err.status = res.status;
        const ra = parseInt(res.headers.get("retry-after") || "");
        if (Number.isFinite(ra)) err.retryAfterMs = Math.min(ra * 1000, 30000);
        throw err;
      }
      const cr = res.headers.get("content-range") || "";
      const total = cr.includes("/") ? parseInt(cr.split("/")[1]) : NaN;
      return { status: res.status, buffer: await res.arrayBuffer(),
        total: Number.isFinite(total) ? total : null };
    } catch (err) {
      if (err && err.name === "AbortError") throw fetchTimeoutError(opts);
      throw err;
    } finally { if (timer) clearTimeout(timer); }
  }
  function portProxyFetch(url, range, referer, opts) {
    const originOverride = opts && opts.origin ? String(opts.origin) : null;
    return new Promise((resolve, reject) => {
      let port;
      if (!extAlive() || typeof chrome.runtime.connect !== "function") {
        return reject(new Error("Extension was just updated; refresh the page and retry"));
      }
      try { port = chrome.runtime.connect({ name: "proxyFetch" }); }
      catch (err) { return reject(friendly(err)); }
      const chunks = [];
      let total = 0, status = 200, fileTotal = null, settled = false;
      // Hard cap (v60): a background port that never answers
      // must not hold a live recording past its deadline.
      const capMs = Math.min((opts && opts.perTryMs) || 45000,
        fetchRemainingMs(opts));
      if (!(capMs > 0)) {
        try { port.disconnect(); } catch (_) {}
        return reject(fetchTimeoutError(opts));
      }
      const timer = (opts && (opts.deadline || opts.perTryMs))
        ? setTimeout(() => done(reject, fetchTimeoutError(opts)), capMs)
        : null;
      const done = (fn, val) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); try { port.disconnect(); } catch (_) {} fn(val); } };
      port.onMessage.addListener((msg) => {
        if (msg.type === "chunk") {
          const bin = atob(msg.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          chunks.push(bytes); total += bytes.length;
        } else if (msg.type === "done") {
          status = msg.status; fileTotal = msg.total || null;
          const out = new Uint8Array(total);
          let off = 0;
          for (const ch of chunks) { out.set(ch, off); off += ch.length; }
          done(resolve, { status, buffer: out.buffer, total: fileTotal });
        } else if (msg.type === "error") {
          done(reject, friendly(new Error(msg.error)));
        }
      });
      port.onDisconnect.addListener(() => {
        let err = null;
        try { err = extAlive() ? chrome.runtime.lastError : null; } catch (_) {}
        done(reject, friendly(new Error(err ? err.message : "Background connection lost; refresh the page and retry")));
      });
      try { port.postMessage({ url, range: range || null, referer: referer || null,
        origin: originOverride,
        timeoutMs: (opts && (opts.deadline || opts.perTryMs)) ? capMs : null }); }
      catch (err) { done(reject, friendly(err)); }
    });
  }
  // via: "auto" (direct, proxy on CORS/401/403), "direct", "proxy".
  // Segment retries alternate transports: a CDN that drops direct
  // connections mid-download (Vimeo at 60/169, "Failed to fetch")
  // often serves the same segment fine through the background,
  // and vice versa when the service worker dies.
  async function proxyFetch(url, range, via, opts) {
    const referer = typeof location !== "undefined" ? location.origin + "/" : null;
    if (fetchRemainingMs(opts) <= 0) throw fetchTimeoutError(opts);
    if (via === "direct") return directFetch(url, range, opts);
    if (via === "proxy") {
      if (!extAlive()) throw new Error("Extension was just updated; refresh the page and retry");
      return portProxyFetch(url, range, referer, opts);
    }
    try {
      return await directFetch(url, range, opts);
    } catch (err) {
      if (fetchRemainingMs(opts) <= 0) throw fetchTimeoutError(opts);
      if (/^HTTP \d+$/.test(err.message) && !/^HTTP (401|403|408|425|429|5\d\d)$/.test(err.message)) throw err;
      if (!extAlive()) throw err;
      return portProxyFetch(url, range, referer, opts);
    }
  }

  function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
  // Exponential backoff with jitter: 0.5s, 1s, 2s, 4s, 8s cap.
  function retryDelayMs(attempt, rand) {
    const base = Math.min(500 * Math.pow(2, attempt), 8000);
    return Math.round(base * (0.75 + (rand === undefined ? Math.random() : rand) * 0.5));
  }
  function isRetryableError(err) {
    const msg = String(err && err.message || err);
    if (/^HTTP (400|404|410|416)$/.test(msg)) return false;
    return true; // network/CORS/timeout/401/403/429/5xx/proxy disconnect
  }

  async function fetchOk(url, opts) {
    const buffer = await fetchWithRetry(url, null,
      (opts && opts.tries) || 4, opts);
    return {
      ok: true,
      text: async () => new TextDecoder().decode(buffer),
      json: async () => JSON.parse(new TextDecoder().decode(buffer)),
      blob: async () => new Blob([buffer]),
      arrayBuffer: async () => buffer,
    };
  }

  // Per-segment retry (v47): Vimeo HLS died at segment 60/169 with
  // "Failed to fetch" — 3 instant retries on the same transport
  // were not enough. Now up to 6 attempts, exponential backoff,
  // alternating direct/background-proxy transports.
  async function fetchWithRetry(url, range = null, tries = 6, opts) {
    const transports = ["auto", "proxy", "direct", "proxy", "direct", "proxy"];
    let lastErr;
    for (let i = 0; i < tries; i++) {
      if (fetchRemainingMs(opts) <= 0) throw fetchTimeoutError(opts);
      if (opts && opts.shouldStop && opts.shouldStop()) {
        const err = new Error("Live recording stopped");
        err.isFetchTimeout = true;
        throw err;
      }
      try {
        const via = transports[Math.min(i, transports.length - 1)];
        // Race every attempt (v60): abort alone cannot free a
        // recorder from a connection that never answers.
        const { status, buffer } = await raceFetchDeadline(
          proxyFetch(url, range, via, opts), opts);
        if (!range) return buffer;
        // 206 = server honored the range; 200 = it sent the whole file, slice it.
        return status === 206 ? buffer : buffer.slice(range.offset, range.offset + range.length);
      } catch (err) {
        lastErr = err;
        if (fetchRemainingMs(opts) <= 0) throw fetchTimeoutError(opts);
        if (opts && opts.shouldStop && opts.shouldStop()) throw err;
        if (!isRetryableError(err) || i === tries - 1) break;
        const wait = err.retryAfterMs || retryDelayMs(i);
        await sleepMs(Math.min(wait, Math.max(0, fetchRemainingMs(opts))));
      }
    }
    throw lastErr;
  }

  // Resolve a candidate m3u8 (master or media) to a parsed media playlist.
  async function resolvePlaylist(url) {
    let text = await (await fetchOk(url)).text();
    const variant = bestVariant(text, url);
    if (variant) {
      url = variant;
      text = await (await fetchOk(url)).text();
    }
    return { url, media: parseMedia(text, url) };
  }

  // Download init + all segments of a parsed media playlist.
  async function fetchMediaParts(media, btn, label, opts) {
    const fetchOpts = opts || { perTryMs: 60000 };
    const unsupported = media.segments.find((s) => s.key && s.key.method !== "AES-128");
    if (unsupported) throw new Error("This stream is DRM-encrypted (" + unsupported.key.method + "), cannot download");
    const keyCache = new Map();
    async function keyData(uri) {
      if (!keyCache.has(uri)) {
        keyCache.set(uri, fetchWithRetry(uri, null, 6, fetchOpts).catch((err) => { keyCache.delete(uri); throw err; }));
      }
      return keyCache.get(uri);
    }
    const parts = new Array(media.segments.length + (media.init ? 1 : 0));
    if (media.init) {
      parts[0] = await fetchWithRetry(media.init.url, media.init.range, 6, fetchOpts);
      const initKind = segmentKind(parts[0]);
      if (initKind !== "mp4-init" && initKind !== "fmp4-seg") {
        throw new Error("Init segment is not mp4 data (" + initKind + "), refresh the page and retry");
      }
    }
    const offset = media.init ? 1 : 0;
    let done = 0;
    // Resume, never restart (v47): finished segments stay in
    // `parts`; failed ones are retried in later rounds at lower
    // concurrency (4 -> 2 -> 1), since parallel bursts are what
    // trip CDN rate limits mid-download. One bad segment no
    // longer throws away the 59 already downloaded.
    let pending = media.segments.map((_, i) => i);
    let lastErr = null;
    for (const concurrency of [4, 2, 1]) {
      if (!pending.length) break;
      const failed = [];
      let cursor = 0;
      async function worker() {
        while (cursor < pending.length) {
          const i = pending[cursor++];
          const seg = media.segments[i];
          try {
            let data = await fetchWithRetry(seg.url, seg.range, concurrency === 1 ? 6 : 4, fetchOpts);
            if (seg.key) {
              data = await decryptAes128(data, await keyData(seg.key.uri), ivBytes(seg.key.iv, seg.seq));
            }
            // Magic-check every segment (v59): CDN error pages
            // (HTML 200) / truncated garbage used to be
            // concatenated into an unplayable .ts. Invalid =
            // retryable fetch failure, never saved.
            const kind = segmentKind(data);
            if (!["ts", "fmp4-seg", "mp4-init", "aac", "flv"].includes(kind)) {
              throw new Error("Segment is not video data (" + kind + ")");
            }
            parts[offset + i] = data;
            if (btn) btn.textContent = `${label} ${++done}/${media.segments.length}`;
          } catch (err) {
            lastErr = err;
            failed.push(i);
            if (btn) btn.textContent = `${label} ${done}/${media.segments.length} retrying…`;
          }
        }
      }
      await Promise.all(Array.from(
        { length: Math.min(concurrency, pending.length) }, worker));
      pending = failed;
    }
    if (pending.length) {
      // Live snapshot (v56): segments slide out of the window
      // and cannot be re-fetched later, so save what arrived
      // instead of discarding the whole clip for one bad segment.
      if (media.live && done > 0) {
        if (typeof alert === "function") {
          alert(`${pending.length}  segment(s) missed; saved ${done}/${media.segments.length} segment(s), nothing lost.`);
        }
        return parts.filter(Boolean);
      }
      throw new Error(`Segment ${pending[0] + 1}/${media.segments.length} download failed (${lastErr && lastErr.message || lastErr}), retry the download when the network recovers`);
    }
    return parts;
  }

  async function fetchPlaylistBuffer(url, btn, label, opts) {
    const text = await (await fetchOk(url, opts)).text();
    const media = parseMedia(text, url);
    if (!media.segments.length) throw new Error("Playlist is empty");
    const parts = await fetchMediaParts(media, btn, label, opts);
    return new Blob(parts).arrayBuffer();
  }

  // Mux separate fMP4 video + audio buffers into one mp4 with mp4box.js
  // (bundled as mp4box.bundle.js, exposes globalThis.MP4Box.createFile).
  function extractTrack(buffer) {
    return new Promise((resolve, reject) => {
      const file = globalThis.MP4Box.createFile();
      const samples = [];
      let info = null;
      file.onError = reject;
      file.onReady = (i) => {
        info = i;
        file.setExtractionOptions(i.tracks[0].id, null, { nbSamples: 1000000 });
        file.start();
      };
      file.onSamples = (id, user, s) => samples.push(...s);
      const ab = buffer.slice(0);
      ab.fileStart = 0;
      file.appendBuffer(ab);
      file.flush();
      if (!info || !samples.length) return reject(new Error("Audio/video parsing failed"));
      resolve({ file, track: info.tracks[0], samples });
    });
  }

  async function muxVideoAudio(videoBuffer, audioBuffer) {
    const v = await extractTrack(videoBuffer);
    const a = await extractTrack(audioBuffer);
    const vType = v.file.moov.traks[0].mdia.minf.stbl.stsd.entries[0].type;
    const brands = vType === "avc1" || vType === "avc3"
      ? ["isom", "iso2", "avc1", "mp41"]
      : ["isom", "iso6", vType, "mp41"];
    const out = globalThis.MP4Box.createFile();
    // createFile() ignores options in this bundle; init() sets ftyp.
    // Must run before addTrack (which would init with iso4 default).
    out.init({ brands });
    const vEntry = v.file.moov.traks[0].mdia.minf.stbl.stsd.entries[0];
    const aEntry = a.file.moov.traks[0].mdia.minf.stbl.stsd.entries[0];
    const vid = out.addTrack({
      type: vEntry.type,
      width: v.track.video.width,
      height: v.track.video.height,
      timescale: v.track.timescale,
      description_boxes: vEntry.boxes,
      hdlr: "vide",
      name: "VideoHandler",
    });
    const aid = out.addTrack({
      type: aEntry.type,
      samplerate: a.track.audio.sample_rate,
      channel_count: a.track.audio.channel_count,
      samplesize: a.track.audio.sample_size,
      timescale: a.track.timescale,
      description_boxes: aEntry.boxes,
      hdlr: "soun",
      name: "SoundHandler",
    });
    const items = [
      ...v.samples.map((s) => ({ id: vid, s, t: s.dts / v.track.timescale })),
      ...a.samples.map((s) => ({ id: aid, s, t: s.dts / a.track.timescale })),
    ].sort((x, y) => x.t - y.t);
    for (const { id, s } of items) {
      out.addSample(id, s.data, {
        duration: s.duration,
        cts: s.cts,
        dts: s.dts,
        is_sync: s.is_sync,
        is_leading: s.is_leading,
        depends_on: s.depends_on,
        is_depended_on: s.is_depended_on,
        has_redundancy: s.has_redundancy,
        degradation_priority: s.degradation_priority,
      });
    }
    const ds = out.getBuffer();
    return new Blob([ds.buffer.slice(0, ds.byteLength)], { type: "video/mp4" });
  }

  function pageTitle() {
    return (document.title || "video").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80).trim() || "video";
  }
  function saveBlob(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  // Save HLS parts under the extension their magic bytes earn
  // (v59): fMP4 (init in MAP or embedded in segment 1) -> .mp4
  // with tfdt rebased and any truncated tail box cut; real TS
  // (sync bytes) -> remuxed .mp4, or .ts only when the codec
  // cannot remux; AAC -> .aac; FLV -> .flv. Garbage / mixed /
  // init-less fragments throw instead of saving an unplayable
  // file with a confident name. Returns {format, remuxed?}.
  async function saveHlsParts(parts, name, btn) {
    const cls = classifyHlsParts(parts);
    if (cls.kind === "invalid") throw new Error(cls.reason);
    const base = String(name || pageTitle())
      .replace(/\.(mp4|ts|flv|aac|m4a)$/i, "");
    const whole = new Uint8Array(await new Blob(parts).arrayBuffer());
    if (cls.kind === "fmp4") {
      if (btn) btn.textContent = "Remuxing to mp4…";
      const clean = sanitizeFmp4Buffer(whole);
      if (!parseMp4Info(clean.buffer.slice(
          clean.byteOffset, clean.byteOffset + clean.byteLength))
          .entries.length) {
        throw new Error("No playable track info in the fMP4 segments (incomplete moov)");
      }
      saveBlob(new Blob([rebaseFmp4Buffer(clean.buffer.slice(
        clean.byteOffset, clean.byteOffset + clean.byteLength))],
        { type: "video/mp4" }), base + ".mp4");
      return { format: "mp4" };
    }
    if (cls.kind === "ts") {
      if (btn) btn.textContent = "Remuxing to mp4…";
      await sleepMs(30); // let the button paint before the CPU work
      const mp4 = remuxTsToMp4(trimTsBuffer(whole));
      if (mp4) {
        saveBlob(new Blob([mp4], { type: "video/mp4" }), base + ".mp4");
        return { format: "mp4", remuxed: true };
      }
      saveBlob(new Blob([trimTsBuffer(whole)], { type: "video/mp2t" }),
        base + ".ts");
      return { format: "ts", remuxFailed: true };
    }
    if (cls.kind === "aac") {
      saveBlob(new Blob([whole], { type: "audio/aac" }), base + ".aac");
      return { format: "aac" };
    }
    saveBlob(new Blob([whole], { type: "video/x-flv" }), base + ".flv");
    return { format: "flv" };
  }
  const TS_FALLBACK_NOTE =
    "This is TS and its codec cannot remux to mp4; saved as .ts, plays in IINA/VLC (not QuickTime).";

  // Download one HLS variant; if it has a separate audio rendition, mux.
  async function downloadVariant(variant, audioUrl, btn, name) {
    if (audioUrl && globalThis.MP4Box) {
      const videoBuf = await fetchPlaylistBuffer(variant.url, btn, "Downloading video");
      const audioBuf = await fetchPlaylistBuffer(audioUrl, btn, "Downloading audio");
      btn.textContent = "Merging…";
      saveBlob(await muxVideoAudio(videoBuf, audioBuf), name || pageTitle() + ".mp4");
      return;
    }
    const text = await (await fetchOk(variant.url)).text();
    const media = parseMedia(text, variant.url);
    if (!media.segments.length) throw new Error("Playlist is empty");
    // Live (Twitch): no ENDLIST, the playlist is a sliding window.
    // Save the segments available right now as one muxed .ts
    // (audio is already inside the TS segments).
    const parts = await fetchMediaParts(media, btn, media.live ? "Save live clip" : "Download",
      media.live ? { deadline: Date.now() + 90000, perTryMs: 15000 } : undefined);
    const saved = await saveHlsParts(parts, name || pageTitle() + ".mp4", btn);
    if (saved.format === "ts" && typeof alert === "function") {
      alert(TS_FALLBACK_NOTE);
    }
  }

  // Quality menu like a reference tool: grouped, sound / no-sound labelled.
  function showMenu(btn, items) {
    document.querySelectorAll(".vd-menu").forEach((m) => m.remove());
    const menu = document.createElement("div");
    menu.className = "vd-menu";
    menu.style.cssText = "position:absolute;z-index:2147483647;background:#2b2f36;color:#fff;border-radius:8px;padding:6px;font-size:13px;min-width:220px;box-shadow:0 4px 16px rgba(0,0,0,.4)";
    const r = btn.getBoundingClientRect();
    menu.style.left = Math.max(window.scrollX + 8,
      Math.min(window.scrollX + r.left, window.scrollX + window.innerWidth - 248)) + "px";
    menu.style.top = window.scrollY + r.bottom + 4 + "px";
    let lastGroup = null;
    for (const it of items) {
      if (it.group && it.group !== lastGroup) {
        lastGroup = it.group;
        const h = document.createElement("div");
        h.textContent = it.group;
        h.style.cssText = "padding:6px 10px 2px;color:#9aa3ad;font-size:12px";
        menu.appendChild(h);
      }
      const item = document.createElement("div");
      if (it.thumb) {
        const img = document.createElement("img");
        img.src = it.thumb;
        img.style.cssText = "width:44px;height:44px;object-fit:cover;border-radius:4px;flex:none";
        item.appendChild(img);
      }
      const span = document.createElement("span");
      span.textContent = it.label;
      item.appendChild(span);
      item.style.cssText = "padding:7px 10px;cursor:pointer;border-radius:6px;display:flex;align-items:center;gap:10px";
      item.onmouseenter = () => (item.style.background = "#1677ff");
      item.onmouseleave = () => (item.style.background = "");
      item.addEventListener("pointerdown", async (ev) => {
        ev.stopPropagation(); ev.preventDefault();
        menu.remove();
        try { await it.run(); } catch (err) { alert("Download failed (" + friendly(err).message + ")"); }
        btn.textContent = btn.dataset.vdLabel || "⬇ Download";
      }, true);
      menu.appendChild(item);
    }
    document.documentElement.appendChild(menu);
    setTimeout(() => menu.remove(), 20000);
  }

  async function downloadM3u8(candidates, btn, name) {
    btn.textContent = "Parsing…";
    // Inspect candidates (newest first); prefer the longest real stream so
    // ad/preview/audio-only playlists alongside the main one are skipped.
    let bestMaster = null; // {master, duration}
    let bestMedia = null;  // {media, duration}
    for (const url of [...candidates].reverse()) {
      try {
        const text = await (await fetchOk(url)).text();
        if (text.includes("#EXT-X-STREAM-INF")) {
          const master = parseMaster(text, url);
          if (!master.variants.length) continue;
          const top = master.variants.slice().sort((a, b) => b.bandwidth - a.bandwidth)[0];
          const vtext = await (await fetchOk(top.url)).text();
          const duration = parseMedia(vtext, top.url).duration;
          if (!bestMaster || duration > bestMaster.duration) bestMaster = { master, duration };
          if (duration > 60) break;
        } else {
          const media = parseMedia(text, url);
          if (!media.segments.length) continue;
          if (!bestMedia || media.duration > bestMedia.duration) bestMedia = { media, duration: media.duration };
          if (media.duration > 60) break;
        }
      } catch (_) { /* stale/blocked candidate */ }
    }
    if (bestMaster && (!bestMedia || bestMaster.duration >= bestMedia.duration)) {
      const { master } = bestMaster;
      const variants = master.variants.slice().sort((a, b) => b.bandwidth - a.bandwidth);
      if (variants.length > 1) {
        // Probe each variant playlist (small) so the menu can label
        // sound / live / container correctly: Twitch & Bluesky
        // variants are muxed TS with AAC inside, not 仅画面 mp4.
        const infos = await Promise.all(variants.map(async (variant) => {
          try {
            const media = parseMedia(await (await fetchOk(variant.url)).text(), variant.url);
            return { live: media.live, duration: media.duration, isFmp4: !!media.init };
          } catch (_) { return null; }
        }));
        btn.textContent = "⬇ Download";
        showMenu(btn, variants.map((variant, i) => {
          const audioUrl = variant.audioGroup && master.audioGroups[variant.audioGroup];
          const menu = hlsVariantMenu(variant, master.audioGroups, infos[i]);
          return {
            group: menu.group,
            label: menu.label,
            run: () => downloadVariant(variant, audioUrl, btn, name),
          };
        }));
        return;
      }
      const variant = variants[0];
      await downloadVariant(variant, variant.audioGroup && master.audioGroups[variant.audioGroup], btn, name);
      return;
    }
    if (!bestMedia) throw new Error("No downloadable segment stream found");
    const { media } = bestMedia;
    const parts = await fetchMediaParts(media, btn, media.live ? "Save live clip" : "Download",
      media.live ? { deadline: Date.now() + 90000, perTryMs: 15000 } : undefined);
    const saved = await saveHlsParts(parts, name || pageTitle() + ".mp4", btn);
    if (saved.format === "ts" && typeof alert === "function") {
      alert(TS_FALLBACK_NOTE);
    }
  }

  // Recording progress UI (v59): set the button text the moment
  // recording starts and tick it on a timer, independent of
  // chunk/segment arrival — before, the text only changed when
  // data arrived, so a slow connect left "⬇ Download" sitting there
  // looking stuck and the user's next click stopped the
  // recording (old click-to-stop). Stop is two clicks now
  // (recordingClickAction in attach()).
  function refreshRecordingUi(btn) {
    if (!btn || !btn.dataset || !btn.dataset.vdRecording) return;
    const total = Number(btn.dataset.vdRecTotal) || 0;
    if (!total) return; // snapshot: segment count drives text
    const start = Number(btn.dataset.vdRecStart) || Date.now();
    const confirmUntil = Number(btn.dataset.vdRecConfirmUntil) || 0;
    if (confirmUntil && Date.now() > confirmUntil) {
      delete btn.dataset.vdRecConfirmUntil;
    }
    btn.textContent = recordingButtonText((Date.now() - start) / 1000,
      total, {
        stopping: !!btn.dataset.vdStop,
        confirmStop: !!btn.dataset.vdRecConfirmUntil,
        reconnecting: btn.dataset.vdRecState === "reconnecting",
        connecting: btn.dataset.vdRecState === "connecting",
      });
  }
  function setRecordingState(btn, state) {
    if (!btn || !btn.dataset) return;
    if (state) btn.dataset.vdRecState = state;
    else delete btn.dataset.vdRecState;
    refreshRecordingUi(btn);
  }
  function beginLiveRecording(btn, seconds) {
    btn.dataset.vdRecording = "1";
    btn.dataset.vdRecStart = String(Date.now());
    btn.dataset.vdRecTotal = String(seconds || 0);
    delete btn.dataset.vdStop;
    delete btn.dataset.vdRecConfirmUntil;
    if (seconds > 0) {
      btn.dataset.vdRecState = "connecting";
      refreshRecordingUi(btn); // 录制中 0:00/0:30 connecting… at once
      if (btn._vdRecTimer) clearInterval(btn._vdRecTimer);
      btn._vdRecTimer = setInterval(() => refreshRecordingUi(btn), 250);
    } else {
      btn.textContent = recordingButtonText(0, 0, { segCount: 0 });
    }
  }
  function endLiveRecording(btn) {
    if (!btn || !btn.dataset) return;
    if (btn._vdRecTimer) { clearInterval(btn._vdRecTimer); btn._vdRecTimer = null; }
    delete btn.dataset.vdRecording;
    delete btn.dataset.vdStop;
    delete btn.dataset.vdRecStart;
    delete btn.dataset.vdRecTotal;
    delete btn.dataset.vdRecState;
    delete btn.dataset.vdRecConfirmUntil;
  }

  // Record a live HLS stream for `seconds` (0 = snapshot of the
  // segments in the playlist right now). Bilibili's fMP4 window
  // holds only ~6 one-second segments, so a snapshot is a ~6s
  // clip; recording polls the playlist and downloads each new
  // segment before it slides out of the window, in order, then
  // saves init + segments as one .mp4 (or .ts for TS HLS).
  // Clicking the button while recording stops early and saves
  // what was collected (btn.dataset.vdStop, set in attach()).
  // v56: a network drop mid-recording no longer discards the
  // recording — playlist polling keeps reconnecting until the
  // deadline, failed segments are retried on later polls, and
  // any error after segments arrived saves the partial file.
  async function recordLiveHls(urls, seconds, btn, name) {
    // Never fetch a known FLV URL as a playlist (v60 root
    // cause: Douyin gear urls listed FLV first, format hls).
    const candidates = liveCandidatesFor(urls, "hls");
    beginLiveRecording(btn, seconds);
    const parts = [];
    const seen = new Set();
    const segAttempts = new Map();
    const keyCache = new Map();
    let url = candidates[0];
    let initId = null, isFmp4 = false, segCount = 0, skipped = 0;
    const start = Date.now();
    const deadline = start + seconds * 1000;
    // Hard fetch deadline (v60): recording deadline, or 60s
    // for a snapshot. Every playlist/init/segment/key fetch
    // is raced against it, so a hung connection forces
    // stop+save of whatever arrived instead of sitting in
    // "connecting…" past 0:30/0:30.
    const fetchDeadline = seconds ? deadline : start + 60000;
    const fetchOpts = (perTryMs, tries) => ({
      deadline: fetchDeadline, perTryMs, tries,
      shouldStop: () => !!btn.dataset.vdStop,
    });
    let first = true, failStreak = 0, recordErr = null, partialNote = "";
    const recText = () => recordingButtonText(
      (Date.now() - start) / 1000, seconds, { segCount });
    try {
      if (!candidates.length) {
        throw new Error("No HLS live stream URL found; refresh the page and retry");
      }
      while (true) {
        if (!first && (btn.dataset.vdStop ||
            Date.now() >= fetchDeadline)) break;
        first = false;
        let media = null, lastErr = null;
        for (const u of [url, ...candidates.filter((c) => c !== url)]) {
          if (btn.dataset.vdStop || Date.now() >= fetchDeadline) break;
          try {
            const text = await (await fetchOk(u, fetchOpts(8000, 2))).text();
            if (!/^\s*#EXTM3U/.test(text)) {
              throw new Error("Live playlist response is not HLS data");
            }
            media = parseMedia(text, u);
            if (!media.segments.length && !media.init) {
              throw new Error("Live playlist has no segments yet");
            }
            url = u;
            break;
          } catch (err) { lastErr = err; }
        }
        if (!media) {
          failStreak++;
          if (btn.dataset.vdStop || Date.now() >= fetchDeadline) {
            if (segCount) partialNote = "Live connection dropped";
            else recordErr = lastErr ||
              new Error("Could not get the live stream");
            break;
          }
          if (!segCount && failStreak >= 3) {
            throw lastErr || new Error("Could not get the live stream");
          }
          // Reconnect: keep polling for the rest of the recording
          // (a drop at 27/30s used to lose everything); give up
          // only after ~20s of failures or at the deadline.
          if (segCount && failStreak >= 20) {
            partialNote = "Live connection dropped";
            break;
          }
          if (segCount) setRecordingState(btn, "reconnecting");
          await sleepMs(Math.min(1000,
            Math.max(0, fetchDeadline - Date.now())));
          continue;
        }
        failStreak = 0;
        if (media.init && liveSegId(media.init) !== initId) {
          if (segCount > 0) {
            // Init changed mid-recording: appending the new init
            // would corrupt the mp4. Save what we have.
            partialNote = "Live stream parameters changed";
            break;
          }
          try {
            const initData = await fetchWithRetry(media.init.url,
              media.init.range, 3, fetchOpts(10000));
            const initKind = segmentKind(initData);
            if (initKind !== "mp4-init" && initKind !== "fmp4-seg") {
              throw new Error("Init segment is not mp4 data (" + initKind + ")");
            }
            parts.push(initData);
            initId = liveSegId(media.init);
            isFmp4 = true;
          } catch (_) {
            if (btn.dataset.vdStop || Date.now() >= fetchDeadline) break;
            await sleepMs(Math.min(800,
              Math.max(0, fetchDeadline - Date.now())));
            continue; // retry init on the next poll
          }
        }
        let stopNow = false;
        for (const seg of newLiveSegments(seen, media)) {
          if (btn.dataset.vdStop || Date.now() >= fetchDeadline) {
            stopNow = true;
            break;
          }
          if (seg.key && seg.key.method !== "AES-128") {
            if (segCount > 0) {
              partialNote = "Later segments are DRM-encrypted";
              stopNow = true;
              break;
            }
            throw new Error("This live stream is DRM-encrypted (" + seg.key.method + "), cannot download");
          }
          try {
            let data = await fetchWithRetry(seg.url, seg.range, 3,
              fetchOpts(10000));
            if (seg.key) {
              if (!keyCache.has(seg.key.uri)) {
                keyCache.set(seg.key.uri, await fetchWithRetry(
                  seg.key.uri, null, 3, fetchOpts(8000)));
              }
              data = await raceFetchDeadline(
                decryptAes128(data, keyCache.get(seg.key.uri),
                  ivBytes(seg.key.iv, seg.seq)),
                fetchOpts(10000));
            }
            const kind = segmentKind(data);
            if (!["ts", "fmp4-seg", "mp4-init", "aac", "flv"].includes(kind)) {
              throw new Error("Segment is not video data (" + kind + ")");
            }
            parts.push(data);
            segCount++;
            if (btn.dataset.vdRecState) setRecordingState(btn, "");
          } catch (_) {
            // Retry this segment on a later poll instead of
            // marking it seen and losing it; only skip after
            // repeated failures (expired from the window).
            const id = liveSegId(seg);
            const n = (segAttempts.get(id) || 0) + 1;
            segAttempts.set(id, n);
            if (n < 3 && seconds) seen.delete(id);
            else skipped++;
          }
          btn.textContent = seconds ? recText()
            : `Save live clip ${segCount}/${media.segments.length}`;
          if (btn.dataset.vdStop || Date.now() >= fetchDeadline) {
            stopNow = true;
            break;
          }
        }
        if (stopNow || !seconds || media.endList) break;
        const remain = fetchDeadline - Date.now();
        if (remain <= 0) break;
        await sleepMs(Math.min(800, remain));
      }
    } catch (err) {
      recordErr = err;
    } finally {
      endLiveRecording(btn);
    }
    if (!segCount) {
      btn.textContent = "⬇ Download";
      throw recordErr || new Error("No live segments received; the stream may have ended");
    }
    // Extension by magic, not by playlist shape (v59): fMP4
    // segments without #EXT-X-MAP used to save as unplayable
    // .ts; real TS remuxes to .mp4. Save whatever arrived
    // (v60): if remux/classify fails, raw segments still save
    // under their magic extension instead of being discarded.
    btn.textContent = "Saving…";
    let saved;
    try {
      saved = await saveHlsParts(parts, name || pageTitle() + ".mp4", btn);
    } catch (saveErr) {
      const kind = segmentKind(parts[parts.length - 1]);
      const ext = kind === "flv" ? "flv" : kind === "aac" ? "aac"
        : kind === "ts" ? "ts" : "mp4";
      const base = String(name || pageTitle())
        .replace(/\.(mp4|ts|flv|aac|m4a)$/i, "");
      saveBlob(new Blob(parts), base + "." + ext);
      saved = { format: ext, rawFallback: true };
      partialNote = partialNote ||
        "Remux failed (" + friendly(saveErr).message + ")";
    }
    btn.textContent = "⬇ Download";
    const partial = !!(partialNote || recordErr);
    if (typeof alert === "function" && (partial || saved.format === "ts")) {
      alert([
        partial ? `${partialNote || "Live recording interrupted"}, saved the recorded ${formatElapsed((Date.now() - start) / 1000)}, nothing lost.` : "",
        saved.format === "ts" ? TS_FALLBACK_NOTE : "",
      ].filter(Boolean).join(""));
    }
    return { segCount, skipped, isFmp4, partial, format: saved.format };
  }

  // Sleep that wakes early when the user clicks stop.
  async function sleepLive(ms, btn) {
    const end = Date.now() + ms;
    while (Date.now() < end && !btn.dataset.vdStop) {
      await sleepMs(Math.min(250, end - Date.now()));
    }
  }
  const LIVE_STALL_MS = 12000; // no data this long = dropped
  // Stream a live FLV through the background proxy until the
  // deadline / stop / stall / error. v56: ALWAYS resolves with
  // whatever arrived plus the error (if any) — the old version
  // rejected on "network error" and discarded 27s of recording.
  function proxyLiveFlv(url, btn, start, deadline, seconds) {
    return new Promise((resolve) => {
      const chunks = [];
      let total = 0, settled = false, lastData = Date.now();
      let port = null;
      const finish = (error) => {
        if (settled) return; settled = true;
        clearInterval(tick);
        try { if (port) port.disconnect(); } catch (_) {}
        const out = new Uint8Array(total);
        let off = 0;
        for (const ch of chunks) { out.set(ch, off); off += ch.length; }
        resolve({ buffer: out, error: error || null });
      };
      const tick = setInterval(() => {
        if (btn.dataset.vdStop || Date.now() >= deadline) finish(null);
        else if (Date.now() - lastData > LIVE_STALL_MS) {
          finish(new Error("Live stream dropped (no data for a while)"));
        }
      }, 250);
      try { port = chrome.runtime.connect({ name: "proxyFetch" }); }
      catch (err) { finish(friendly(err)); return; }
      port.onMessage.addListener((msg) => {
        if (msg.type === "chunk") {
          const bin = atob(msg.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          chunks.push(bytes); total += bytes.length;
          lastData = Date.now();
          if (btn.dataset.vdRecState) delete btn.dataset.vdRecState;
          refreshRecordingUi(btn);
        } else if (msg.type === "done") {
          finish(null);
        } else if (msg.type === "error") {
          finish(friendly(new Error(msg.error))); // keep chunks!
        }
      });
      port.onDisconnect.addListener(() => {
        finish(new Error("Background connection lost"));
      });
      if (btn.dataset.vdStop || Date.now() >= deadline) {
        finish(null);
        return;
      }
      try {
        port.postMessage({ url, range: null,
          referer: location.origin + "/",
          stopAfterMs: Math.max(0, deadline - Date.now()),
          timeoutMs: Math.max(0, deadline - Date.now()) });
      } catch (err) { finish(friendly(err)); }
    });
  }
  // reader.cancel() can itself hang on a dead connection;
  // never let it hold the recorder past the deadline (v60).
  async function cancelReader(reader) {
    try {
      await Promise.race([
        Promise.resolve(reader.cancel()).catch(() => {}),
        sleepMs(500),
      ]);
    } catch (_) {}
  }
  // One direct FLV connection. Resolves {buffer, error}; error
  // is null on deadline/stop/clean end. Stall watchdog included:
  // reader.read() alone can hang forever on a dead connection,
  // past the deadline, with the button stuck on 录制中.
  async function directLiveFlvOnce(url, btn, start, deadline, seconds) {
    const chunks = [];
    let total = 0;
    const collect = () => {
      const out = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) { out.set(ch, off); off += ch.length; }
      return out;
    };
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let res;
    try {
      // Poll stop/deadline while connecting: a hanging connect
      // used to ignore the stop click for up to 15s (and, with
      // no progress text, looked completely stuck — v59).
      const fetchPromise = fetch(url,
        { signal: ctrl ? ctrl.signal : undefined });
      const connectDeadline = Math.min(deadline, Date.now() + 15000);
      for (;;) {
        const r = await Promise.race([
          fetchPromise.then((v) => ({ v }), (e) => ({ e })),
          sleepMs(250).then(() => null),
        ]);
        if (r && r.e) throw r.e;
        if (r) { res = r.v; break; }
        if (btn.dataset.vdStop || Date.now() >= deadline) {
          if (ctrl) try { ctrl.abort(); } catch (_) {}
          return { buffer: collect(), error: null };
        }
        if (Date.now() >= connectDeadline) {
          throw new Error("Live stream connection timed out");
        }
      }
    } catch (err) {
      if (ctrl) try { ctrl.abort(); } catch (_) {}
      return { buffer: collect(), error: friendly(err) };
    }
    if (!res.ok || !res.body) {
      return { buffer: collect(), error: new Error("HTTP " + res.status) };
    }
    const reader = res.body.getReader();
    let lastData = Date.now(), pending = null;
    try {
      for (;;) {
        if (btn.dataset.vdStop || Date.now() >= deadline) {
          await cancelReader(reader);
          return { buffer: collect(), error: null };
        }
        if (Date.now() - lastData > LIVE_STALL_MS) {
          await cancelReader(reader);
          return { buffer: collect(),
            error: new Error("Live stream dropped (no data for a while)") };
        }
        if (!pending) pending = reader.read();
        const r = await Promise.race([
          pending.then((v) => ({ v }), (e) => ({ e })),
          sleepMs(500).then(() => null),
        ]);
        if (!r) continue; // tick: re-check stop/deadline/stall
        pending = null;
        if (r.e) return { buffer: collect(), error: friendly(r.e) };
        if (r.v.done) return { buffer: collect(), error: null };
        const value = r.v.value;
        if (value && value.length) {
          chunks.push(value); total += value.length;
          lastData = Date.now();
          if (btn.dataset.vdRecState) delete btn.dataset.vdRecState;
          refreshRecordingUi(btn);
        }
      }
    } catch (err) {
      return { buffer: collect(), error: friendly(err) };
    }
  }
  // FLV live recording (TikTok/Douyin /快手/B站无HLS时): stream for
  // `seconds`, reconnecting and appending after any drop, and
  // save the partial recording on error/stop — never discard
  // what already arrived (v56; TikTok died at 27/30s and lost
  // everything). Saves .flv (IINA/VLC play it; QuickTime doesn't).
  async function recordLiveFlv(urls, seconds, btn, name) {
    const candidates = liveCandidatesFor(urls, "flv");
    beginLiveRecording(btn, seconds);
    const parts = [];
    let total = 0, reconnects = 0, noProgress = 0;
    let useProxy = false, lastErr = null, lastDataAt = Date.now(), gaveUp = false;
    const start = Date.now();
    const deadline = start + seconds * 1000;
    try {
      if (!candidates.length) {
        lastErr = new Error("No FLV live stream URL found; refresh the page and retry");
        throw lastErr;
      }
      for (let attempt = 0; ; attempt++) {
        if (btn.dataset.vdStop || Date.now() >= deadline) break;
        const url = candidates[attempt % candidates.length];
        let result;
        if (!useProxy) {
          result = await directLiveFlvOnce(url, btn, start, deadline, seconds);
          if (result.error && !result.buffer.length &&
              !btn.dataset.vdStop && Date.now() < deadline &&
              typeof proxyLiveFlv === "function" && extAlive()) {
            // CORS-blocked live CDN (TikTok pull-flv) or HTTP
            // refusal: stream through the background proxy, and
            // stay on the proxy for reconnects.
            useProxy = true;
            result = await proxyLiveFlv(url, btn, start, deadline, seconds);
          }
        } else {
          result = await proxyLiveFlv(url, btn, start, deadline, seconds);
        }
        if (result.buffer && result.buffer.length) {
          parts.push(result.buffer);
          total += result.buffer.length;
          lastDataAt = Date.now();
        }
        if (result.error) lastErr = result.error;
        if (btn.dataset.vdStop || Date.now() >= deadline) break;
        // Stream ended or dropped before the deadline: reconnect
        // for the remaining time and append (mergeFlvBuffers
        // fixes the restarted timestamps at save).
        if (result.buffer && result.buffer.length >= 32768) noProgress = 0;
        else noProgress++;
        if (!shouldReconnectLive({ remainingMs: deadline - Date.now(),
            stop: !!btn.dataset.vdStop, noProgress })) { gaveUp = true; break; }
        reconnects++;
        setRecordingState(btn, "reconnecting");
        await sleepLive(Math.min(liveReconnectDelayMs(reconnects - 1),
          Math.max(0, deadline - Date.now() - 1000)), btn);
      }
    } finally {
      var userStopped = !!btn.dataset.vdStop;
      endLiveRecording(btn);
    }
    btn.textContent = "Saving…";
    const merged = mergeFlvBuffers(parts);
    const tags = parseFlvTags(merged) || [];
    const isFlv = merged.length >= 13 && merged[0] === 0x46 &&
      merged[1] === 0x4c && merged[2] === 0x56;
    if (!isFlv || (merged.length < 1000 && !tags.length)) {
      // Mislabeled stream: the "flv" URL actually served TS or
      // fMP4 bytes. Save by magic (mp4) instead of failing.
      const cls = classifyHlsParts(parts);
      if (cls.kind === "ts" || cls.kind === "fmp4") {
        try {
          const saved = await saveHlsParts(parts,
            (name || pageTitle() + ".flv").replace(/\.flv$/i, ".mp4"), btn);
          btn.textContent = "⬇ Download";
          if (saved.format === "ts" && typeof alert === "function") {
            alert(TS_FALLBACK_NOTE);
          }
          return { bytes: total, reconnects, partial: false,
            format: saved.format };
        } catch (_) {
          // Save whatever arrived, raw, under its magic name.
          const ext = cls.kind === "ts" ? "ts" : "mp4";
          saveBlob(new Blob(parts),
            (name || pageTitle() + ".flv").replace(/\.flv$/i, "." + ext));
          btn.textContent = "⬇ Download";
          return { bytes: total, reconnects, partial: true, format: ext };
        }
      }
      btn.textContent = "⬇ Download";
      throw lastErr || new Error("No live data received; the stream may have ended");
    }
    // Any real FLV bytes save (v60), even a short partial with
    // no complete video tag yet — discarding recorded data at
    // the deadline is the bug being fixed.
    saveBlob(new Blob([merged], { type: "video/x-flv" }),
      name || pageTitle() + ".flv");
    btn.textContent = "⬇ Download";
    const partial = !userStopped && (gaveUp || Date.now() < deadline - 1500);
    if (partial && typeof alert === "function") {
      alert(`Live connection dropped${lastErr ? " (" + lastErr.message + ")" : ""}, saved the recorded ${formatElapsed((lastDataAt - start) / 1000)}; reconnect failed, nothing lost.`);
    }
    return { bytes: merged.length, reconnects, partial };
  }

  // ---------- site adapters (own implementations) ----------
  // Content scripts run in an isolated world, so page globals are not
  // visible; adapters read JSON embedded in <script> tags / DOM instead.

  function scriptTexts() {
    return [...document.querySelectorAll("script")].map((s) => s.textContent || "");
  }
  function unescapeUrl(u) {
    return u.replace(/\\u002F/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  }
  function findUrls(re) {
    const out = [];
    for (const t of scriptTexts()) {
      let m; const r = new RegExp(re.source, "g");
      while ((m = r.exec(t))) { const u = unescapeUrl(m[1] || m[0]); if (!out.includes(u)) out.push(u); }
    }
    return out;
  }
  function jsonInScript(marker) {
    for (const t of scriptTexts()) {
      const i = t.indexOf(marker);
      if (i < 0) continue;
      const start = t.indexOf("{", i);
      if (start < 0) continue;
      // balance braces, respecting strings
      let depth = 0, inStr = false, esc = false;
      for (let j = start; j < t.length; j++) {
        const ch = t[j];
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === '"') inStr = !inStr;
        if (inStr) continue;
        if (ch === "{") depth++;
        if (ch === "}" && --depth === 0) {
          try { return JSON.parse(t.slice(start, j + 1)); } catch (_) { break; }
        }
      }
    }
    return null;
  }
  function deepFind(obj, keys, out = [], depth = 0) {
    if (!obj || depth > 12 || out.length > 30) return out;
    if (typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) {
        if (keys.includes(k) && typeof v === "string" && v.startsWith("http")) out.push(v);
        else deepFind(v, keys, out, depth + 1);
      }
    }
    return out;
  }
  // Restore the idle label after a save finishes (v63): the
  // generic path (e.g. Xiaohongshu normal video) never reset it,
  // so the button stayed on "Downloading…" after a good download.
  function resetBtnLabel(btn) {
    if (btn && !btn.dataset.vdRecording) {
      btn.textContent = btn.dataset.vdLabel || "⬇ Download";
    }
  }
  async function fetchSave(url, name, btn, mirrors) {
    btn.textContent = "Downloading…";
    try {
      const tries = [...new Set([url, ...(mirrors || [])])];
      let lastErr;
      for (const u of tries) {
        try {
          const buffer = await (await fetchOk(u)).arrayBuffer();
          const bad = validateMediaBuffer(buffer);
          if (bad) throw new Error(bad);
          saveBlob(new Blob([buffer], { type: "video/mp4" }), name);
          return;
        } catch (err) { lastErr = err; }
      }
      const msg = friendly(lastErr).message;
      throw new Error(msg.includes("refresh the page and retry") ? msg : msg + ", refresh the page and retry");
    } finally { resetBtnLabel(btn); }
  }
  // Save a media URL without the background when possible: direct
  // fetch (proxyFetch tries direct first) + blob save needs no
  // extension APIs, so it works even in a dead context after an
  // extension reload. Background chrome.downloads is only the
  // fallback when direct fetch fails AND the context is alive.
  async function saveUrlDirect(url, name, btn, validateMp4) {
    try {
      if (validateMp4 !== false) {
        try { await fetchSave(url, name, btn); return; }
        catch (err) {
          // Validation failure = wrong content; background would
          // only save the same wrong file. Network/CORS only.
          if (!extAlive() || /web page|Wrong format|too small/.test(err.message)) throw friendly(err);
          btn.textContent = "Downloading…";
          await safeSendMessage({ type: "download", url, filename: name });
          return;
        }
      }
      btn.textContent = "Downloading…";
      try {
        const buffer = await (await fetchOk(url)).arrayBuffer();
        const head = new TextDecoder().decode(buffer.slice(0, 64)).toLowerCase();
        if (buffer.byteLength < 1000 || head.includes("<html") || head.includes("<!doctype")) {
          throw new Error("Got a web page, not a media file");
        }
        saveBlob(new Blob([buffer]), name);
      } catch (err) {
        if (!extAlive() || /web page/.test(err.message)) throw friendly(err);
        await safeSendMessage({ type: "download", url, filename: name });
      }
    } finally { resetBtnLabel(btn); }
  }

  // Vimeo download by id alone — the card button must work even
  // when no preview <video> exists (before hover / after it was
  // replaced). Returns true if handled.

  async function fetchVimeoConfig(id) {
    let hash = vimeoHashFromText(location.pathname + location.search, id) ||
      new URLSearchParams(location.search).get("h");
    if (!hash && typeof document !== "undefined") {
      const texts = [];
      for (const el of document.querySelectorAll(
        'meta[content*="player.vimeo.com"], iframe[src*="player.vimeo.com"], a[href*="vimeo.com/' + id + '/"]')) {
        texts.push(el.getAttribute("content") || el.getAttribute("src") ||
          el.getAttribute("href") || "");
      }
      hash = vimeoHashFromText(texts.join(" "), id);
    }
    const playerUrl = `https://player.vimeo.com/video/${id}` +
      (hash ? "?h=" + hash : "");
    // 1) Player page embedded config, cookies included (turnstile/
    //    bot checks key off them); ACAO allows vimeo.com origin.
    try {
      const res = await fetch(playerUrl, { credentials: "include" });
      if (res.ok) {
        const cfg = parseVimeoPlayerConfig(await res.text());
        if (vimeoConfigMatches(cfg, id)) return cfg;
      }
    } catch (_) { /* fall through to proxy */ }
    // 2) Background proxy (CORS-exempt, referer set there).
    try {
      const cfg = parseVimeoPlayerConfig(await (await fetchOk(playerUrl)).text());
      if (vimeoConfigMatches(cfg, id)) return cfg;
    } catch (_) { /* fall through */ }
    // 3) Legacy config endpoint (403 for some videos now).
    return (await fetchOk(
      `https://player.vimeo.com/video/${id}/config` +
      (hash ? "?h=" + hash : ""))).json();
  }

  async function downloadVimeo(id, btn) {
    if (!id) return false;
    try {
      btn.textContent = "Parsing…";
      const cfg = await fetchVimeoConfig(id);
      // Strict: config must be THIS video, never a neighbour's.
      if (!vimeoConfigMatches(cfg, id)) return false;
      const { progressive, hls } = vimeoRenditions(cfg);
      const name = "vimeo_" + id + ".mp4";
      if (!progressive.length && !hls.length) return false;
      // Progressive is often empty now; HLS (avc_url = H.264/AAC)
      // goes straight to the height menu + mux, no generic list.
      if (!progressive.length) {
        await downloadM3u8(hls.map((x) => x.url), btn, name);
        return true;
      }
      // Probe actual codecs (top progressive may be HEVC):
      // H.264 first, labelled, like Instagram.
      btn.textContent = "Checking codec…";
      await probeRenditions(progressive);
      const sorted = sortIgRenditions(progressive);
      btn.textContent = "⬇ Download";
      const fileName = (f) => "vimeo_" + id +
        (f.codec && f.codec !== "h264" ? "_" + f.codec : "") + ".mp4";
      if (sorted.length === 1 && !hls.length) {
        await fetchSave(sorted[0].url, fileName(sorted[0]), btn);
        return true;
      }
      showMenu(btn, [
        ...sorted.map((f) => ({
          group: sorted.some((x) => x.codec === "h264")
            ? "Video with audio (pick H264 for QuickTime)" : "Video with audio",
          label: `mp4 (${f.height}p${f.fps > 31 ? Math.round(f.fps) : ""}${codecLabel(f)})  🔊 Audio  ⬇`,
          run: () => fetchSave(f.url, fileName(f), btn),
        })),
        ...(hls.length ? [{
          group: "Video with audio", label: "HLS H264 QuickTime OK  🔊 Audio  ⬇",
          run: () => downloadM3u8(hls.map((x) => x.url), btn, name),
        }] : []),
      ]);
      return true;
    } catch (_) { return false; } // private/no config: caller alerts
    finally { btn.textContent = "⬇ Download"; }
  }

  // TikTok/Douyin download by id alone (v53): grid cards have no
  // <video> element to key off, only the card link's id.
  // Renditions come from harvest + page SSR; a grid item missing
  // from both (explore API page not intercepted) falls back to
  // fetching its own detail page and reading the SSR blob there.
  // Fetch a TikTok/Douyin detail page and harvest its SSR blob
  // (renditions + imagePost) into the shared maps.
  async function fetchTikTokDetail(href) {
    try {
      const url = new URL(href, location.href).href;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) return false;
      const html = await res.text();
      let found = false;
      for (const elId of ["__UNIVERSAL_DATA_FOR_REHYDRATION__",
          "SIGI_STATE", "RENDER_DATA", "__NEXT_DATA__"]) {
        const data = extractEmbeddedJson(html, elId);
        if (!data) continue;
        found = true;
        const items = collectTikTokItems(data, new Map());
        for (const [k, r] of items) {
          if (!harvestedTT.has(k) || harvestedTT.get(k).length < r.length) {
            harvestedTT.set(k, r);
          }
        }
        if (typeof noteTikTokImagePosts === "function") {
          noteTikTokImagePosts(collectTikTokImagePosts(data, new Map()));
        }
      }
      return found;
    } catch (_) { return false; }
  }
  // Returns true when a download/menu started.
  async function downloadTikTokById(id, btn, href) {
    const host = location.hostname;
    if (typeof scanTikTokSsr === "function") scanTikTokSsr();
    let renditions = id && harvestedTT.get(String(id));
    if (!renditions && !id && harvestedTT.size === 1) {
      renditions = [...harvestedTT.values()][0];
    }
    if ((!renditions || !renditions.length) && id) {
      btn.textContent = "Parsing…";
      await fetchTikTokDetail(href || ("/video/" + id));
      btn.textContent = "⬇ Download";
      renditions = harvestedTT.get(String(id));
    }
    if (!renditions || !renditions.length) return false;
    const clean = renditions.filter((r) => !r.watermark);
    let list = clean.length ? clean : renditions;
    // Muxed (sound) renditions exist: never offer video-only
    // dash gears alongside them (a reference tool "muxed" mode).
    if (list.some((r) => r.sound)) list = list.filter((r) => r.sound);
    // One row per height, quality-labelled (v57).
    list = dedupeTtRenditions(list);
    const name = (host.includes("douyin") ? "douyin_" : "tiktok_") +
      (id || pageTitle()) + ".mp4";
    const muxed = list.filter((r) => r.sound);
    if (list.length === 1 || (muxed.length === 1 && list.length <= 2)) {
      await fetchSave((muxed[0] || list[0]).url, name, btn, (muxed[0] || list[0]).urls);
    } else {
      showMenu(btn, list.map((r) => ({
        group: r.sound ? "Video with audio" : "Video",
        label: `mp4${ttQualityLabel(r) ? " (" + ttQualityLabel(r) + ")" : ""}${r.bitrate ? " · " + Math.round(r.bitrate / 1000) + "kbps" : ""}  ${r.sound ? "🔊 Audio" : "🔇 Video only"}${r.watermark ? " · watermarked" : ""}  ⬇`,
        run: () => fetchSave(r.url, name, btn, r.urls),
      })));
    }
    return true;
  }

  // Returns true if an adapter handled the click.
  async function siteAdapter(v, btn) {
    const host = location.hostname;
    // Instagram / Threads: identify by post shortcode, download only
    // that post's renditions (harvested from page GraphQL data).
    if (/(^|\.)instagram\.com$|(^|\.)threads\.(net|com)$/.test(host)) {
      // Strict identification, bound to THIS video's article only:
      // a reference tool resolves article -> code -> that post's renditions;
      // the pathname code is only trusted when this video is not
      // inside a different feed article (modal over feed).
      const art = v.closest && v.closest("article");
      let code = findPostCode(v, art ? "" : location.pathname);
      if (!code && art) code = findPostCode(v, "");
      if (!code) code = postCodeFromHref(location.pathname);
      // Embedded SSR is stale initial-page data: fill gaps only,
      // never overwrite fresher harvested renditions.
      for (const [k, r] of scanEmbeddedIG(document)) {
        if (!harvested.has(k)) harvested.set(k, r);
      }
      const src = v.currentSrc || v.src || "";
      const bySrc = renditionsBySrc(harvested, src);
      let renditions = null;
      const children = carouselChildren(harvested, code);
      if (children.length) {
        renditions = pickCarouselRenditions(harvested, code, {
          src,
          poster: posterNear(v),
          imgIndex: postCodeFromHref(location.pathname) === code
            ? Number(new URLSearchParams(location.search).get("img_index")) || null : null,
          slideIndex: carouselSlideIndex(v, Math.max(...children.map((ch) => ch.index))),
        });
        if (!renditions) {
          // Ambiguous slide: picker with thumbnails, never guess.
          // Probe codecs so each child defaults to its H.264 rendition.
          btn.textContent = "Checking codec…";
          const bests = await Promise.all(children.map(async (ch) => {
            const list = ch.renditions.map((r) => ({ ...r, codec: r.codec || codecOf(r.url) }));
            await probeRenditions(list);
            return sortIgRenditions(list)[0];
          }));
          btn.textContent = "⬇ Download";
          showMenu(btn, children.map((ch, i) => {
            const best = bests[i];
            return {
              group: "Pick a video in this post",
              thumb: best.poster || null,
              label: `Video ${ch.index}${best.height ? " (" + best.height + "p" + codecLabel(best) + ")" : ""}  🔊 Audio  ⬇`,
              run: async () => {
                if (best.audioUrl && globalThis.MP4Box) {
                  const videoBuf = await (await fetchOk(canonicalMediaUrl(best.url))).arrayBuffer();
                  const audioBuf = await (await fetchOk(canonicalMediaUrl(best.audioUrl))).arrayBuffer();
                  saveBlob(await muxVideoAudio(videoBuf, audioBuf), "instagram.mp4");
                } else {
                  await saveUrlDirect(canonicalMediaUrl(best.url),
                    "instagram" + (best.codec && best.codec !== "h264" ? "_" + best.codec : "") + ".mp4", btn);
                }
              },
            };
          }));
          return true;
        }
      } else {
        const byCode = code && harvested.get(code);
        // Cross-check: if the playing file belongs to a different
        // harvested post, the article code was wrong — trust the file.
        if (byCode && (!directMp4Url(src) || renditionsContainSrc(byCode, src) || !bySrc)) {
          renditions = byCode;
        } else {
          renditions = bySrc;
        }
      }
      // Sponsored/ad post: no code, MSE blob player. Match by
      // cover image, then by background-detected mp4 pathname
      // against harvested renditions, then by unique recent
      // detection while this video is playing.
      if (!renditions || !renditions.length) {
        renditions = renditionsByPoster(harvested, posterNear(v));
      }
      // Ad fallback with retry: harvest may land a beat after the
      // click, and a paused MSE player fetches nothing to detect.
      // Play (muted) to force segment fetches, rescan embedded
      // JSON, and match by poster / duration / detected pathname /
      // recent detection / detected size-vs-duration.
      for (let attempt = 0; attempt < 4 && (!renditions || !renditions.length); attempt++) {
        if (attempt > 0) {
          btn.textContent = "Identifying…";
          try {
            if (v.paused) { v.muted = true; await v.play().catch(() => {}); }
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 800));
          for (const [k, r] of scanEmbeddedIG(document)) {
            if (!harvested.has(k)) harvested.set(k, r);
          }
          renditions = renditionsByPoster(harvested, posterNear(v)) ||
            renditionsBySrc(harvested, v.currentSrc || v.src || "");
          if (renditions && renditions.length) break;
        }
        try {
          const f = await getFoundSafe();
          const mp4s = (f && f.mp4) || [];
          renditions = pickByDuration(harvested, v.duration, mp4s, Date.now()) ||
            matchDetectedToHarvest(mp4s, harvested, Date.now());
          if ((!renditions || !renditions.length) && !v.paused) {
            const recent = pickRecentDetected(mp4s, Date.now()) ||
              pickDetectedByDuration(mp4s, v.duration, Date.now());
            if (recent) renditions = [{ url: recent.url, height: 0, poster: posterNear(v) }];
          }
        } catch (_) {}
      }
      btn.textContent = "⬇ Download";
      if (renditions && renditions.length) {
        btn.textContent = "Checking codec…";
        const probed = await probeRenditions(dedupeCandidates(renditions.map((r) => ({
          url: r.url, size: 0, height: r.height, width: r.width,
          codec: r.codec || codecOf(r.url), bandwidth: r.bandwidth || 0,
          audioUrl: r.audioUrl || null }))));
        const sorted = sortIgRenditions(probed);
        btn.textContent = "⬇ Download";
        const runOne = async (r) => {
          const suffix = r.codec && r.codec !== "h264" ? "_" + r.codec : "";
          if (r.audioUrl && globalThis.MP4Box) {
            const videoBuf = await (await fetchOk(canonicalMediaUrl(r.url))).arrayBuffer();
            const audioBuf = await (await fetchOk(canonicalMediaUrl(r.audioUrl))).arrayBuffer();
            btn.textContent = "Merging…";
            saveBlob(await muxVideoAudio(videoBuf, audioBuf), "instagram" + suffix + ".mp4");
            btn.textContent = "⬇ Download";
          } else {
            await saveUrlDirect(canonicalMediaUrl(r.url), "instagram" + suffix + ".mp4", btn);
          }
        };
        if (sorted.length === 1) {
          await runOne(sorted[0]);
        } else {
          const hasH264 = sorted.some((r) => r.codec === "h264");
          showMenu(btn, sorted.map((r) => ({
            group: hasH264 ? "Video with audio (pick H264 for QuickTime)"
              : "Video with audio (no H264 rendition; QuickTime cannot play it)",
            label: `mp4${r.height ? " (" + r.height + "p" + codecLabel(r) + ")" : (r.codec ? " (" + codecLabel(r).trim() + ")" : "")}  🔊 Audio  ⬇`,
            run: async () => runOne(r),
          })));
        }
        return true;
      }
      // Ad/sponsored post: no code, but the playing file is right here.
      const direct = directMp4Url(src);
      if (direct) {
        await saveUrlDirect(direct, "instagram.mp4", btn);
        return true;
      }
      return false; // generic path, but matched to this video only
    }
    // YouTube: stream URLs are cipher-signed and formats are split;
    // a pure client extension cannot do this reliably. Say so plainly.
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host)) {
      alert("YouTube cannot be downloaded (signed stream URLs, split audio/video). ");
      return true;
    }
    // TikTok / Douyin: SSR JSON by element id + harvested API data,
    // keyed by video id (see pure helpers above). playAddr/bitrateInfo
    // mp4 renditions are muxed and watermark-free; downloadAddr is
    // watermarked and only used when nothing else exists.
    if (/(^|\.)tiktok\.com$|(^|\.)douyin\.com$/.test(host)) {
      // Live room: no video id; stream URLs come from the
      // enter-room API harvest / SSR / background detection.
      // Record a chosen duration like Bilibili/Kuaishou live;
      // never the generic 还没侦测到Video流 alert while playing.
      const liveInfo = ttLiveInfoFromHref(host, location.pathname);
      if (liveInfo) {
        btn.textContent = "Identifying live stream…";
        try {
          if (typeof scanTikTokSsr === "function") scanTikTokSsr();
          const gather = async () => {
            let found = null;
            try { found = await getFoundSafe(); } catch (_) {}
            const detected = pickKsDetectedLive(found, Date.now());
            const entry = pickTtLiveEntry(harvestedTTLive,
              { user: liveInfo.user, room: liveInfo.room, detected });
            return { entry, detected,
              streams: entry ? entry.streams : [] };
          };
          let { entry, detected, streams } = await gather();
          // Enter-room response may land just after the click.
          for (let i = 0; i < 3 && !streams.length && !detected.length; i++) {
            await sleepMs(700);
            ({ entry, detected, streams } = await gather());
          }
          if (!streams.length && detected.length) {
            streams = detected.map((d) => ({ ...d, rank: 3,
              urls: [d.url] }));
          }
          if (!streams.length) {
            btn.textContent = "⬇ Download";
            alert("Could not identify this live stream yet. Play a few seconds and retry, or refresh the page.");
            return true;
          }
          const liveName = (host.includes("douyin") ? "douyin" : "tiktok") +
            "_live_" + (liveInfo.user || liveInfo.room ||
              (entry && (entry.user || entry.id)) || pageTitle());
          const showDurations = (stream) => {
            const group = `Live${stream.name ? " " + qualityNameEn(stream.name) : ""} 🔊 Audio`;
            const items = [];
            if (stream.format === "hls") {
              items.push({ group, label: "Save current clip (save mp4)  ⬇",
                run: () => recordLiveHls(stream.urls || [stream.url],
                  0, btn, liveName + ".mp4") });
            }
            for (const [sec, txt] of [[30, "Record 30s"],
                [60, "Record 1 min"], [180, "Record 3 min"]]) {
              items.push({ group,
                label: `${liveRecordLabel(txt, stream.format)}  ⬇`,
                run: () => stream.format === "flv"
                  ? recordLiveFlv(stream.urls || [stream.url], sec, btn, liveName + ".flv")
                  : recordLiveHls(stream.urls || [stream.url], sec,
                      btn, liveName + ".mp4") });
            }
            btn.textContent = "⬇ Download";
            showMenu(btn, items);
          };
          if (streams.length > 1) {
            btn.textContent = "⬇ Download";
            showMenu(btn, streams.map((stream) => ({
              group: "Live quality 🔊 Audio",
              label: `${qualityNameEn(stream.name) || stream.format.toUpperCase()} · ${liveSaveFormatLabel(stream.format)}` +
                `${stream.defaultSelect ? " (Current)" : ""}  ⬇`,
              run: () => showDurations(stream),
            })));
          } else showDurations(streams[0]);
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Live download failed (" + friendly(err).message + "). Refresh the page and retry.");
        }
        return true;
      }
      // Strict aweme identification (v57): Douyin feed items
      // often carry no /video/<id> link, so the old path fell
      // through to the generic detected menu (mp4 1-7 =
      // duplicates + other feed videos). Identify by, in order:
      // URL/modal, card link, single-video container attrs/links,
      // the playing file's pathname against harvested renditions,
      // then background-detected files against harvested ones.
      if (typeof scanTikTokSsr === "function") scanTikTokSsr();
      let id = findTtAwemeId(v, location.pathname + location.search);
      let href = null;
      if (!id) {
        const found = pickTikTokCard(v);
        if (found && found.kind === "video") id = found.id;
      }
      const src = v.currentSrc || v.src || "";
      if (!id) {
        const bySrc = ttEntryBySrc(harvestedTT, src);
        if (bySrc) id = bySrc.id;
      }
      if (!id) {
        try {
          const f = await getFoundSafe();
          const detected = dedupeCandidates((f && f.mp4) || []);
          for (const d of detected.slice().reverse()) {
            const hit = ttEntryBySrc(harvestedTT, d.url || d);
            // Only trust a detected file fetched while THIS
            // video plays and recently (feed preloads neighbours).
            if (hit && !v.paused && d.time &&
                Date.now() - d.time < 45000) { id = hit.id; break; }
          }
        } catch (_) {}
      }
      if (id) href = "/video/" + id;
      if (await downloadTikTokById(id, btn, href)) return true;
      // Never the generic page-wide list on TikTok/Douyin: the
      // playing file itself (extension-less CDN URL included),
      // else a plain alert.
      const direct = ttDirectUrl(src);
      if (direct) {
        await fetchSave(direct,
          (host.includes("douyin") ? "douyin_" : "tiktok_") +
          (id || pageTitle()) + ".mp4", btn);
        return true;
      }
      btn.textContent = "⬇ Download";
      alert("Could not identify this " + (host.includes("douyin") ? "Douyin " : "TikTok") +
        "video. Play a few seconds and retry, or open the video page.");
      return true;
    }

    // Weibo: harvested mblog media_info keyed by mid/mblogid; fetch
    // blob + validate, never chrome.downloads (saved .html pages).
    if (/(^|\.)weibo\.com$|(^|\.)weibo\.cn$/.test(host)) {
      let id = weiboIdFromHref(location.pathname + location.search);
      if (!id) {
        let el = v;
        for (let i = 0; i < 10 && el && !id; i++) {
          el = el.parentElement;
          if (!el) break;
          const dm = el.getAttribute && (el.getAttribute("data-mid") || el.getAttribute("mid"));
          if (dm) { id = String(dm); break; }
          const links = el.querySelectorAll ? el.querySelectorAll('a[href]') : [];
          for (const a of links) { id = weiboIdFromHref(a.getAttribute("href")); if (id) break; }
          if (el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
        }
      }
      let renditions = id && harvestedWB.get(String(id));
      const src = v.currentSrc || v.src || "";
      if (!renditions && src && !src.startsWith("blob:")) {
        for (const r of harvestedWB.values()) {
          if (r.some((x) => mediaPathKey(x.url) === mediaPathKey(src))) { renditions = r; break; }
        }
      }
      if (!renditions && id) {
        // Detail/feed data missed by harvest: ask Weibo's own API.
        try {
          btn.textContent = "Parsing…";
          const xsrf = (document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1];
          const res = await fetch(`https://weibo.com/ajax/statuses/show?id=${encodeURIComponent(id)}&locale=zh-CN&isGetLongText=true`,
            { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest", ...(xsrf ? { "x-xsrf-token": decodeURIComponent(xsrf) } : {}) } });
          if (res.ok) {
            const items = collectWeiboItems(await res.json(), new Map());
            renditions = items.get(String(id)) || [...items.values()][0];
            for (const [k, r] of items) harvestedWB.set(k, r);
          }
        } catch (_) { /* fall through */ }
      }
      if (renditions && renditions.length) {
        const name = "weibo_" + (id || pageTitle()) + ".mp4";
        if (renditions.length === 1) await fetchSave(renditions[0].url, name, btn);
        else showMenu(btn, renditions.map((r) => ({
          group: "Video with audio",
          label: `mp4${r.label ? " (" + r.label + ")" : ""}${r.size ? " · " + (r.size / 1048576).toFixed(1) + " MB" : ""}  🔊 Audio  ⬇`,
          run: () => fetchSave(r.url, name, btn),
        })));
        return true;
      }
      const direct = directMp4Url(src);
      if (direct) { await fetchSave(direct, "weibo_" + (id || pageTitle()) + ".mp4", btn); return true; }
      alert("Could not identify this Weibo video yet. Refresh the page, play a few seconds and retry, or open the post page.");
      return true; // never generic chrome.downloads on Weibo (.html)
    }
    // Bilibili: detail page __playinfo__ DASH, or homepage card
    // BV id -> pagelist/view -> playurl DASH. Separate video/audio
    // fMP4, muxed. NEVER fall through to generic chrome.downloads:
    // that saved the CDN HTML error page as "<id>-1-30011.html".
    if (/(^|\.)bilibili\.com$/.test(host)) {
      const safeName = (s) => String(s || "bilibili").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80).trim() || "bilibili";
      // Live room (live.bilibili.com/<room> or a live card): the
      // BV path below can never identify it and used to alert
      // 这个预览认不准. getRoomPlayInfo -> fMP4/TS HLS (record
      // segments, window is only ~6s) or FLV stream fallback.
      // Never generic detection on live either.
      const liveRoomId = findBiliLiveRoomId(v, location.pathname, host);
      if (liveRoomId) {
        btn.textContent = "Identifying live stream…";
        const apiLive = async (qn) => {
          const url = "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo" +
            `?room_id=${liveRoomId}&protocol=0,1&format=0,1,2&codec=0,1&qn=${qn}&platform=web&ptype=8`;
          try {
            const res = await fetch(url, { credentials: "include" });
            if (res.ok) return await res.json();
          } catch (_) {}
          return (await fetchOk(url)).json();
        };
        try {
          const info = await apiLive(10000);
          if (!info || info.code !== 0 || !info.data) {
            throw new Error("Live API returned nothing" + (info && info.message ? " (" + info.message + ")" : ""));
          }
          if (info.data.live_status !== 1) {
            btn.textContent = "⬇ Download";
            alert("This live room has not started or has ended.");
            return true;
          }
          const parsed = biliLiveStreams(info.data);
          const best = pickBiliLiveStream(parsed.streams);
          if (!best) throw new Error("Live API gave no downloadable stream");
          const baseName = "bilibili_live_" + (info.data.room_id || liveRoomId);
          const showDurations = (stream) => {
            const group = `Live ${qualityNameEn(stream.desc) || stream.qn} 🔊 Audio`;
            const items = [];
            if (stream.format !== "flv") {
              items.push({ group, label: "Save current clip (~6s, save mp4)  ⬇",
                run: () => recordLiveHls(stream.urls, 0, btn, baseName + ".mp4") });
            }
            for (const [sec, txt] of [[30, "Record 30s"], [60, "Record 1 min"], [180, "Record 3 min"]]) {
              items.push({ group,
                label: `${liveRecordLabel(txt, stream.format)}  ⬇`,
                run: () => stream.format === "flv"
                  ? recordLiveFlv(stream.urls, sec, btn, baseName + ".flv")
                  : recordLiveHls(stream.urls, sec, btn, baseName + ".mp4") });
            }
            btn.textContent = "⬇ Download";
            showMenu(btn, items);
          };
          const qns = biliLiveQnOptions(parsed, best);
          if (qns.length > 1) {
            btn.textContent = "⬇ Download";
            showMenu(btn, qns.map((o) => ({
              group: "Live quality 🔊 Audio",
              label: `${qualityNameEn(o.desc)}${o.qn === best.qn ? " (Current)" : ""}  ⬇`,
              run: async () => {
                if (o.qn === best.qn) { showDurations(best); return; }
                btn.textContent = "Identifying live stream…";
                const info2 = await apiLive(o.qn);
                const stream2 = pickBiliLiveStream(
                  biliLiveStreams(info2 && info2.data).streams);
                if (!stream2) throw new Error("No stream available at this quality");
                showDurations(stream2);
              },
            })));
          } else showDurations(best);
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Bilibili live download failed (" + friendly(err).message + "). Refresh the page and retry.");
        }
        return true;
      }
      const runDash = async (dash, name) => {
        const { videos, audio } = biliDashRenditions(dash);
        if (!videos.length) return false;
        const run = async (video) => {
          btn.textContent = "Downloading video…";
          const vbuf = await (await fetchOk(video.url)).arrayBuffer();
          const badV = validateMediaBuffer(vbuf);
          if (badV) throw new Error(badV);
          if (audio && globalThis.MP4Box) {
            btn.textContent = "Downloading audio…";
            const abuf = await (await fetchOk(audio)).arrayBuffer();
            if (validateMediaBuffer(abuf)) throw new Error("Audio stream is wrong, not audio");
            btn.textContent = "Merging…";
            saveBlob(await muxVideoAudio(vbuf, abuf), name);
          } else saveBlob(new Blob([vbuf], { type: "video/mp4" }), name);
          btn.textContent = "⬇ Download";
        };
        if (videos.length > 1) showMenu(btn, videos.map((video) => ({
          group: audio ? "Video with audio" : "Video",
          label: `mp4 (${video.height || "?"}p)  ${audio ? "🔊 Audio" : "🔇 Video only"}  ⬇`,
          run: () => run(video),
        })));
        else await run(videos[0]);
        return true;
      };
      const info = jsonInScript("__playinfo__");
      const dash0 = info && info.data && info.data.dash;
      if (dash0 && biliBvidFromHref(location.pathname) &&
          await runDash(dash0, pageTitle() + ".mp4")) return true;
      const bvid = findBiliBvid(v, location.pathname);
      if (bvid) {
        try {
          btn.textContent = "Identifying…";
          const api = async (url) => {
            try {
              const res = await fetch(url, { credentials: "include" });
              if (res.ok) return await res.json();
            } catch (_) {}
            return (await fetchOk(url)).json();
          };
          let cid = null, title = "";
          const view = await api(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`).catch(() => null);
          if (view && view.code === 0 && view.data) {
            cid = view.data.cid || (view.data.pages && view.data.pages[0] && view.data.pages[0].cid);
            title = view.data.title || "";
          }
          if (!cid) {
            const pages = await api(`https://api.bilibili.com/x/player/pagelist?bvid=${bvid}&jsonp=jsonp`);
            if (pages && pages.code === 0 && pages.data && pages.data[0]) {
              cid = pages.data[0].cid;
              title = title || pages.data[0].part || "";
            }
          }
          if (cid) {
            const play = await api(
              `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=127&fnval=4048&fourk=1`);
            const data = play && play.code === 0 && play.data;
            if (data && data.dash &&
                await runDash(data.dash, safeName(title || bvid) + ".mp4")) return true;
            const durl = data && data.durl && data.durl[0] && data.durl[0].url;
            if (durl) {
              await fetchSave(durl, safeName(title || bvid) + ".mp4", btn);
              return true;
            }
          }
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Bilibili download failed (" + friendly(err).message + "). Open the video page and retry.");
          return true;
        }
      }
      // No BV / API gave nothing: try the preview file itself via
      // fetch+validate (never chrome.downloads -> .html).
      const src = v.currentSrc || v.src || "";
      if (src && !src.startsWith("blob:") && /\.(mp4|m4s)(\?|$)/i.test(src)) {
        try {
          await fetchSave(src, "bilibili_" + (bvid || "preview") + ".mp4", btn);
          return true;
        } catch (_) { /* alert below */ }
      }
      btn.textContent = "⬇ Download";
      alert("Could not identify this preview; open the video page to download.");
      return true;
    }
    // Reddit: video lives in <shreddit-player> shadow DOM.
    // Identify THIS post's video only: v.redd.it id from the
    // player/post element attributes (composed ancestors), else
    // post JSON secure_media.reddit_video (a reference service's approach),
    // else a uniquely detected v.redd.it stream. HLS master has
    // separate audio -> downloadM3u8 muxes. Never page-wide guess
    // (old code regexed the whole document: wrong video in feed).
    if (/(^|\.)reddit\.com$/.test(host)) {
      const strings = [v.currentSrc, v.src, v.poster];
      for (const el of composedAncestors(v)) {
        if (el.getAttributeNames) {
          for (const name of el.getAttributeNames()) strings.push(el.getAttribute(name));
        }
        if (el.src) strings.push(el.src);
      }
      const id = redditIdFromStrings(strings);
      if (id) {
        await downloadM3u8([redditHlsUrl(id)], btn, "reddit_" + id + ".mp4");
        return true;
      }
      const permalink = redditPermalinkFromStrings(strings) ||
        (/\/comments\//.test(location.pathname) ? location.pathname.replace(/\/+$/, "") : null);
      if (permalink) {
        try {
          const data = await (await fetchOk(
            "https://www.reddit.com" + permalink + ".json?raw_json=1")).json();
          const info = parseRedditJson(data);
          if (info && info.hls) {
            await downloadM3u8([info.hls], btn, "reddit_" + (info.id || pageTitle()) + ".mp4");
            return true;
          }
          if (info && info.fallback) {
            await fetchSave(info.fallback, "reddit_" + (info.id || pageTitle()) + ".mp4", btn);
            return true;
          }
        } catch (_) { /* detected-stream fallback below */ }
      }
      try {
        const f = await getFoundSafe();
        const ids = [...new Set((((f && f.m3u8) || []).map((x) => x.url || x))
          .map(redditVideoIdFromUrl).filter(Boolean))];
        if (ids.length === 1) {
          await downloadM3u8([redditHlsUrl(ids[0])], btn, "reddit_" + ids[0] + ".mp4");
          return true;
        }
      } catch (_) {}
      alert("Could not identify this  Reddit Video. Play a few seconds and retry, or open the post page.");
      return true; // never generic page-wide list on Reddit
    }
    // Vimeo: player config lists progressive mp4 + HLS. Id from
    // this card's link (homepage/carousel) or the detail/player
    // pathname; unlisted videos carry a hash segment.
    if (/(^|\.)vimeo\.com$/.test(host)) {
      // Strict id from the playing video first; card/pathname id
      // only when the video itself carries none. Never generic:
      // detected-stream menu lists other videos / raw segments.
      const id = vimeoStrictId(v) || findVimeoId(v, location.pathname);
      if (await downloadVimeo(id, btn)) return true;
      alert("Could not identify this Vimeo video yet (it may be private). Open the video page and retry.");
      return true; // never generic page-wide list on Vimeo
    }
    // Xiaohongshu / Rednote: note JSON carries masterUrl mp4s;
    // live room (/livestream/<id>) records the FLV/HLS pull
    // stream (harvested room API / SSR deeplink / detected).
    if (/(^|\.)xiaohongshu\.com$|(^|\.)rednote\.com$/.test(host)) {
      const liveInfo = xhsLiveInfoFromHref(host, location.pathname);
      if (liveInfo) {
        btn.textContent = "Identifying live stream…";
        try {
          const gather = async () => {
            let found = null;
            try { found = await getFoundSafe(); } catch (_) {}
            const detected = pickKsDetectedLive(found, Date.now());
            let entries = harvestedXHSLive.slice();
            try {
              entries = entries.concat(collectXhsLiveStreams(
                jsonInScript("__INITIAL_STATE__")));
            } catch (_) {}
            if (!entries.length) {
              // SSR JSON has undefined values (unparseable);
              // deeplink/flvUrl still regex-visible in raw text.
              const raw = [];
              for (const t of scriptTexts()) {
                if (t.includes("flvUrl") || t.includes("pullConfig") ||
                    t.includes("live-source-play")) {
                  raw.push(...xhsLiveUrlsFromText(t));
                }
              }
              if (raw.length) {
                entries = collectXhsLiveStreams(
                  { roomId: liveInfo.room, pullConfig: raw.map(
                    (x) => ({ url: x.url })) });
              }
            }
            const entry = pickXhsLiveEntry(entries,
              { room: liveInfo.room, detected });
            return { entry, detected,
              streams: entry ? entry.streams : [] };
          };
          let { entry, detected, streams } = await gather();
          // Room API harvest may land just after the click.
          for (let i = 0; i < 3 && !streams.length && !detected.length; i++) {
            await sleepMs(700);
            ({ entry, detected, streams } = await gather());
          }
          if (!streams.length && !v.paused && detected.length) {
            streams = detected.map((d) => ({ ...d, name: "Current",
              rank: 3, urls: [d.url] }));
          }
          if (!streams.length) {
            btn.textContent = "⬇ Download";
            alert("Could not identify this Xiaohongshu live stream yet. Play a few seconds and retry, or refresh the page.");
            return true;
          }
          const liveName = "xiaohongshu_live_" + liveInfo.room;
          const showDurations = (stream) => {
            const group = `Live${stream.name ? " " + qualityNameEn(stream.name) : ""}` +
              ` ${stream.format.toUpperCase()} 🔊 Audio`;
            const items = [];
            if (stream.format === "hls") {
              items.push({ group, label: "Save current clip (save mp4)  ⬇",
                run: () => recordLiveHls(stream.urls || [stream.url],
                  0, btn, liveName + ".mp4") });
            }
            for (const [sec, txt] of [[30, "Record 30s"],
                [60, "Record 1 min"], [180, "Record 3 min"]]) {
              items.push({ group,
                label: `${liveRecordLabel(txt, stream.format)}  ⬇`,
                run: () => stream.format === "flv"
                  ? recordLiveFlv(stream.urls || [stream.url], sec,
                      btn, liveName + ".flv")
                  : recordLiveHls(stream.urls || [stream.url], sec,
                      btn, liveName + ".mp4") });
            }
            btn.textContent = "⬇ Download";
            showMenu(btn, items);
          };
          if (streams.length > 1) {
            btn.textContent = "⬇ Download";
            showMenu(btn, streams.map((stream) => ({
              group: "Live quality 🔊 Audio",
              label: `${qualityNameEn(stream.name) || "Current"} · ` +
                `${stream.format.toUpperCase()}` +
                `${stream.bitrate ? " · " + stream.bitrate + "kbps" : ""}` +
                `${stream.defaultSelect ? " (Current)" : ""}  ⬇`,
              run: () => showDurations(stream),
            })));
          } else showDurations(streams[0]);
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Xiaohongshu live download failed (" + friendly(err).message + "). Refresh the page and retry.");
        }
        return true; // never generic 还没侦测到 on XHS live
      }
      const urls = findUrls(/"(?:masterUrl|backupUrl)":"(https:[^"]+\.mp4[^"]*)"/);
      if (urls.length) { await fetchSave(urls[0], pageTitle() + ".mp4", btn); return true; }
      return false;
    }
    // Facebook: harvested GraphQL renditions keyed by video id;
    // container link -> id, playing-file pathname cross-check,
    // ambiguous = thumbnail picker, never page-wide list/guess.
    if (/(^|\.)facebook\.com$/.test(host)) {
      for (const [k, r] of scanEmbeddedFB(document)) {
        if (!harvestedFB.has(k)) harvestedFB.set(k, r);
      }
      const src = v.currentSrc || v.src || "";
      const id = findFbId(v, location.pathname + location.search);
      const byId = id && (harvestedFB.get(String(id)) || harvestedFB.get("story:" + id));
      const bySrc = renditionsBySrc(harvestedFB, src);
      const poster = posterNear(v);
      const byPoster = renditionsByPoster(harvestedFB, poster);
      let renditions = null;
      if (byId && (!directMp4Url(src) || renditionsContainSrc(byId, src) || !bySrc)) renditions = byId;
      else renditions = bySrc || byPoster;
      const name = "facebook_" + (id || pageTitle()) + ".mp4";
      if (renditions && renditions.length) {
        // Same Meta CDN codec trap as IG: top rendition may be
        // VP9/AV1 (QuickTime can't play). Probe + H.264 first.
        btn.textContent = "Checking codec…";
        const probed = await probeRenditions(dedupeCandidates(renditions.map((r) => ({
          url: r.url, size: 0, height: r.height, label: r.label,
          codec: r.codec || codecOf(r.url) }))));
        const sorted = sortIgRenditions(probed);
        btn.textContent = "⬇ Download";
        if (sorted.length === 1) await fetchSave(sorted[0].url, name, btn);
        else showMenu(btn, sorted.map((r) => ({
          group: sorted.some((x) => x.codec === "h264")
            ? "Video with audio (pick H264 for QuickTime)" : "Video with audio (no H264 rendition; QuickTime cannot play it)",
          label: `mp4${r.label ? " (" + r.label + codecLabel(r) + ")" : r.height ? " (" + r.height + "p" + codecLabel(r) + ")" : ""}  🔊 Audio  ⬇`,
          run: () => fetchSave(r.url, name, btn),
        })));
        return true;
      }
      const direct = directMp4Url(src);
      if (direct) { await fetchSave(direct, name, btn); return true; }
      const entries = [...harvestedFB.entries()].filter(([k, r]) => r && r.length && !k.startsWith("story:"))
        .sort((a, b) => fbPickerScore(b[1], poster) - fbPickerScore(a[1], poster));
      if (entries.length > 1) {
        showMenu(btn, entries.map(([vid, r], i) => {
          const best = r.slice().sort((a, b) => (b.height || 0) - (a.height || 0))[0];
          return {
            group: "Pick a video to download",
            thumb: best.poster || null,
            label: `Video ${i + 1}${best.label ? " (" + best.label + ")" : ""}  🔊 Audio  ⬇`,
            run: () => fetchSave(best.url, "facebook_" + vid + ".mp4", btn),
          };
        }));
        return true;
      }
      alert("Could not identify this Facebook video yet. Refresh the page, play a few seconds and retry, or open the video page.");
      return true; // never generic page-wide list on Facebook
    }
    // Pinterest: harvested pin id -> video_list renditions;
    // card link -> id, playing-file pathname / cover cross-check.
    // Never the old page-wide pinimg regex or generic detected
    // list (grid menu listed other pins' videos).
    if (/(^|\.)pinterest\.[a-z.]+$/.test(host)) {
      for (const [k, r] of scanEmbeddedPin(document)) {
        if (!harvestedPin.has(k)) harvestedPin.set(k, r);
      }
      const src = v.currentSrc || v.src || "";
      const id = findPinId(v, location.pathname + location.search);
      const byId = id && harvestedPin.get(String(id));
      const bySrc = renditionsBySrc(harvestedPin, src);
      const byPoster = renditionsByPoster(harvestedPin, posterNear(v));
      let renditions = null;
      if (byId && (!directMp4Url(src) || renditionsContainSrc(byId, src) || !bySrc)) renditions = byId;
      else renditions = bySrc || byPoster;
      const name = "pinterest_" + (id || pageTitle()) + ".mp4";
      const mp4s = (renditions || []).filter((r) => !r.hls);
      if (mp4s.length === 1) { await fetchSave(mp4s[0].url, name, btn); return true; }
      if (mp4s.length > 1) {
        showMenu(btn, mp4s.map((r) => ({
          group: "Video with audio",
          label: `mp4${r.height ? " (" + r.height + "p)" : ""}  🔊 Audio  ⬇`,
          run: () => fetchSave(r.url, name, btn),
        })));
        return true;
      }
      const hls = (renditions || []).filter((r) => r.hls);
      if (hls.length) { await downloadM3u8(hls.map((r) => r.url), btn, name); return true; }
      // Hover preview plays a direct pinimg mp4: that file IS
      // this pin's video.
      const direct = directMp4Url(src);
      if (direct) { await fetchSave(direct, name, btn); return true; }
      try {
        const f = await getFoundSafe();
        const detected = dedupeCandidates(((f && f.mp4) || [])
          .filter((x) => /pinimg\.com/.test(x.url || x)));
        const matched = matchCandidates(detected, posterNear(v), src);
        const recent = !v.paused && (pickRecentDetected(detected, Date.now()) ||
          pickDetectedByDuration(detected, v.duration, Date.now()));
        const pick = (matched.length === 1 && matched[0]) || recent;
        if (pick) { await fetchSave(pick.url, name, btn); return true; }
      } catch (_) {}
      alert("Could not identify this Pinterest video yet. Refresh the page, play a few seconds and retry, or open the Pin page.");
      return true; // never generic page-wide list on Pinterest
    }
    // Kuaishou: homepage hover-preview and detail both play a
    // direct mp4. Download THIS video's file only (validated,
    // never .html, never a page-wide list); id from card link.
    if (/(^|\.)kuaishou\.com$/.test(host)) {
      // Live (live.kuaishou.com): MSE player, FLV/HLS stream in
      // SSR playUrls or background-detected. Record for a chosen
      // duration like Bilibili live; never the 还没认准 alert
      // while a stream is playing, never another room's stream.
      if (host === "live.kuaishou.com") {
        btn.textContent = "Identifying live stream…";
        try {
          const poster = v.poster || posterNear(v) || "";
          const src = v.currentSrc || v.src || "";
          let entries = [];
          try {
            entries = collectKsLiveStreams(
              jsonInScript("__INITIAL_STATE__"));
          } catch (_) {}
          let found = null;
          try { found = await getFoundSafe(); } catch (_) {}
          const detected = pickKsDetectedLive(found, Date.now());
          const entry = pickKsLiveEntry(entries,
            { poster, src, detected });
          let streams = entry ? entry.streams : [];
          if (!streams.length && !v.paused && detected.length) {
            streams = detected; // SPA: playing stream, SSR stale
          }
          if (!streams.length) {
            btn.textContent = "⬇ Download";
            alert("Could not identify this Kuaishou live stream yet. Play a few seconds and retry, or refresh the page.");
            return true;
          }
          const liveId = (entry && entry.id) ||
            ((streams[0].url.match(/gifshow\/([A-Za-z0-9_-]+?)(?:_|\.flv|\.m3u8)/) || [])[1]) ||
            pageTitle();
          const baseName = "kuaishou_live_" + liveId;
          const showDurations = (stream) => {
            const group = `Live${stream.name ? " " + qualityNameEn(stream.name) : ""}` +
              `${stream.bitrate ? " " + stream.bitrate + "kbps" : ""} 🔊 Audio`;
            const items = [];
            if (stream.format === "hls") {
              items.push({ group, label: "Save current clip (save mp4)  ⬇",
                run: () => recordLiveHls([stream.url], 0, btn,
                  baseName + ".mp4") });
            }
            for (const [sec, txt] of [[30, "Record 30s"],
                [60, "Record 1 min"], [180, "Record 3 min"]]) {
              items.push({ group,
                label: `${liveRecordLabel(txt, stream.format)}  ⬇`,
                run: () => stream.format === "flv"
                  ? recordLiveFlv(stream.url, sec, btn,
                      baseName + ".flv")
                  : recordLiveHls([stream.url], sec, btn,
                      baseName + ".mp4") });
            }
            btn.textContent = "⬇ Download";
            showMenu(btn, items);
          };
          if (streams.length > 1) {
            btn.textContent = "⬇ Download";
            showMenu(btn, streams.map((stream) => ({
              group: "Live quality 🔊 Audio",
              label: `${qualityNameEn(stream.name) || stream.format.toUpperCase()}` +
                `${stream.bitrate ? " · " + stream.bitrate + "kbps" : ""}` +
                `${stream.defaultSelect ? " (Current)" : ""}  ⬇`,
              run: () => showDurations(stream),
            })));
          } else showDurations(streams[0]);
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Kuaishou live download failed (" + friendly(err).message + "). Refresh the page and retry.");
        }
        return true;
      }
      let id = kuaishouIdFromHref(location.pathname + location.search);
      if (!id) {
        let el = v;
        for (let i = 0; i < 8 && el && !id; i++) {
          el = el.parentElement;
          const links = el && el.querySelectorAll ? el.querySelectorAll("a[href]") : [];
          if (el && el.querySelectorAll && el.querySelectorAll("video").length > 1) break;
          for (const a of links) { id = kuaishouIdFromHref(a.getAttribute("href")); if (id) break; }
        }
      }
      const name = "kuaishou_" + (id || pageTitle()) + ".mp4";
      const direct = directMp4Url(v.currentSrc || v.src || "");
      if (direct) { await fetchSave(direct, name, btn); return true; }
      try {
        const f = await getFoundSafe();
        const mp4s = (f && f.mp4) || [];
        const matched = matchCandidates(mp4s, posterNear(v), v.currentSrc || v.src || "");
        const recent = !v.paused && (pickRecentDetected(mp4s, Date.now()) ||
          pickDetectedByDuration(mp4s, v.duration, Date.now()));
        const pick = (matched.length === 1 && matched[0]) || recent;
        if (pick) { await fetchSave(pick.url, name, btn); return true; }
        if (f && f.m3u8 && f.m3u8.length === 1) {
          await downloadM3u8(f.m3u8.map((x) => x.url || x), btn);
          return true;
        }
      } catch (_) {}
      alert("Could not identify this Kuaishou video yet. Play a few seconds and retry, or open the video page.");
      return true; // never generic list/html on Kuaishou
    }
    return false;
  }

  if (typeof module !== "undefined" && module.exports) {
    Object.assign(module.exports, { recordLiveHls, recordLiveFlv, saveHlsParts, proxyLiveFlv, directLiveFlvOnce, fetchPlaylistBuffer, fetchMediaParts, fetchWithRetry, retryDelayMs, isRetryableError, muxVideoAudio, proxyFetch, fetchOk, extAlive, isInvalidated, friendly, safeSendMessage, getFoundSafe, saveUrlDirect });
  }
  if (typeof document === "undefined") return;

  // Harvested post code -> renditions, fed by harvest.js (MAIN world).
  const harvested = new Map();
  const harvestedTT = new Map();
  const harvestedWB = new Map();
  const harvestedFB = new Map();
  const harvestedPin = new Map();
  const harvestedX = []; // [{id, media}] from GraphQL harvest
  const harvestedImages = new Map(); // post key -> [{url,width,height}]
  const ttPhotoIds = new Set();
  let harvestedTTLive = [];
  let harvestedXHSLive = []; // Xiaohongshu live room API harvest // live entries from enter-room API harvest // TikTok/Douyin ids known to be imagePost
  // Record photo-post images (harvest / SSR / detail fetch):
  // keyed by post id for the image button, and the id set lets a
  // modal_id card link (kind guessed "video") flip to photo.
  function noteTikTokImagePosts(map) {
    for (const [id, images] of map || []) {
      if (!images || !images.length) continue;
      ttPhotoIds.add(String(id));
      const prev = harvestedImages.get(String(id)) || [];
      if (prev.length < images.length) {
        harvestedImages.set(String(id), dedupeImages(images.map((i) => ({
          url: originalImageUrl(i.url) || i.url,
          fallback: i.fallback || i.url,
          width: i.width || 0, height: i.height || 0 }))));
      }
    }
  }
  // Page SSR blobs carry the grid/feed items (explore included)
  // even when no API response was intercepted. Parse each script
  // element once; SPA navigation swaps in a new element.
  let ttSsrScanned = new WeakSet();
  function scanTikTokSsr() {
    if (!/(^|\.)tiktok\.com$|(^|\.)douyin\.com$/.test(location.hostname)) return;
    for (const elId of ["__UNIVERSAL_DATA_FOR_REHYDRATION__", "SIGI_STATE",
        "RENDER_DATA", "__NEXT_DATA__"]) {
      const el = document.getElementById(elId);
      if (!el || !el.textContent || ttSsrScanned.has(el)) continue;
      ttSsrScanned.add(el);
      let data = null;
      try { data = JSON.parse(el.textContent); }
      catch (_) {
        try { data = JSON.parse(decodeURIComponent(el.textContent)); } catch (_) {}
      }
      if (!data) continue;
      const items = collectTikTokItems(data, new Map());
      for (const [k, r] of items) {
        if (!harvestedTT.has(k) || harvestedTT.get(k).length < r.length) {
          harvestedTT.set(k, r);
        }
      }
      noteTikTokImagePosts(collectTikTokImagePosts(data, new Map()));
      for (const e of collectTtLiveStreams(data)) {
        if (!harvestedTTLive.some((x) => x.id === e.id &&
            x.streams[0] && e.streams[0] &&
            x.streams[0].url === e.streams[0].url)) {
          harvestedTTLive.push(e);
        }
      }
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("message", (e) => {
      if (e.source !== window || !e.data) return;
      if (e.data.__vd === "media") {
        for (const item of e.data.items || []) {
          if (item.code && item.index) {
            harvested.set(item.code + "#" + item.index, item.renditions);
            harvested.delete(item.code); // stale last-child entry
          } else if (item.code) harvested.set(item.code, item.renditions);
          if (item.pk) harvested.set("pk:" + item.pk, item.renditions);
          if (item.key && item.renditions) harvested.set(item.key, item.renditions);
        }
      } else if (e.data.__vd === "weibo") {
        for (const item of e.data.items || []) {
          if (item.id && item.renditions && item.renditions.length) harvestedWB.set(String(item.id), item.renditions);
        }
      } else if (e.data.__vd === "facebook") {
        for (const item of e.data.items || []) {
          if (!item.id || !item.renditions || !item.renditions.length) continue;
          const key = String(item.id);
          const prev = harvestedFB.get(key);
          if (key.startsWith("story:") && prev && !prev.some((r) => item.renditions.some((x) => x.url === r.url))) {
            harvestedFB.set(key, null); // two videos, one story: ambiguous
          } else if (prev !== null) harvestedFB.set(key, item.renditions);
        }
      } else if (e.data.__vd === "x") {
        for (const item of e.data.items || []) {
          if (!item || (!item.external &&
              (!item.media || !item.media.variants || !item.media.variants.length))) continue;
          const k = (item.id || "") + "|" + (item.external ? "ext:" + item.external
            : (item.media.mediaKey || item.media.poster || ""));
          const i = harvestedX.findIndex((x) =>
            ((x.id || "") + "|" + (x.external ? "ext:" + x.external
              : (x.media ? (x.media.mediaKey || x.media.poster || "") : ""))) === k);
          if (i >= 0) harvestedX[i] = item; else harvestedX.push(item);
        }
        if (harvestedX.length > 600) harvestedX.splice(0, harvestedX.length - 600);
      } else if (e.data.__vd === "pinterest") {
        for (const item of e.data.items || []) {
          if (!item.id || !item.renditions || !item.renditions.length) continue;
          const key = String(item.id);
          const prev = harvestedPin.get(key);
          if (!prev || prev.length < item.renditions.length) harvestedPin.set(key, item.renditions);
        }
      } else if (e.data.__vd === "images") {
        for (const item of e.data.items || []) {
          if (!item.images || !item.images.length) continue;
          const keys = [];
          if (item.code && item.index) keys.push(item.code + "#" + item.index);
          else if (item.code) keys.push(item.code);
          if (item.pk) keys.push("pk:" + item.pk);
          if (item.id) keys.push(String(item.id));
          for (const key of keys) {
            const prev = harvestedImages.get(key) || [];
            harvestedImages.set(key, dedupeImages([...prev,
              ...item.images.map((i) => ({ url: originalImageUrl(i.url) || i.url,
                fallback: i.url, width: i.width || 0, height: i.height || 0 }))]));
          }
        }
        if (harvestedImages.size > 800) {
          for (const k of [...harvestedImages.keys()].slice(0, harvestedImages.size - 800)) {
            harvestedImages.delete(k);
          }
        }
      } else if (e.data.__vd === "xiaohongshu") {
        for (const item of e.data.items || []) {
          if (item.live && item.live.streams && item.live.streams.length) {
            harvestedXHSLive = harvestedXHSLive.filter((x) =>
              !(x.id && x.id === item.live.id));
            harvestedXHSLive.push(item.live);
            if (harvestedXHSLive.length > 20) {
              harvestedXHSLive = harvestedXHSLive.slice(-20);
            }
          }
        }
      } else if (e.data.__vd === "tiktok") {
        for (const item of e.data.items || []) {
          if (item.id && item.renditions && item.renditions.length) {
            harvestedTT.set(String(item.id), item.renditions);
          }
          if (item.id && item.images && item.images.length) {
            noteTikTokImagePosts(new Map([[String(item.id), item.images]]));
          }
          if (item.live && item.live.streams && item.live.streams.length) {
            harvestedTTLive = harvestedTTLive.filter((x) =>
              !(x.id && x.id === item.live.id));
            harvestedTTLive.push(item.live);
            if (harvestedTTLive.length > 20) {
              harvestedTTLive = harvestedTTLive.slice(-20);
            }
          }
        }
      }
    });
  }

  // ---------- button ----------

  async function genericDownload(v, btn) {

      const f = (await getFoundSafe()) || { mp4: [], m3u8: [], audio: [] };
      const direct = [v.currentSrc, v.src].find(
        (s) => s && !s.startsWith("blob:") && s.split("?")[0].toLowerCase().endsWith(".mp4")
      );
      let mp4s = dedupeCandidates(f.mp4);
      // Prefer files matching THIS video (currentSrc / poster ids).
      // On Instagram/Threads a feed page holds many posts' mp4s and
      // poster stems don't appear in mp4 URLs, so an unmatched list
      // would be other posts' videos — never show that menu there.
      const matched = matchCandidates(mp4s, posterNear(v), v.currentSrc || v.src || "");
      const isMeta = /(^|\.)instagram\.com$|(^|\.)threads\.(net|com)$/.test(location.hostname);
      if (matched.length) mp4s = matched;
      else if (direct) {
        await saveUrlDirect(canonicalMediaUrl(direct), pageTitle() + ".mp4", btn);
        return;
      }
      else if (isMeta && mp4s.length > 1) {
        // MSE ad player: exactly one mp4 fetched just now while
        // this video plays = this video's file.
        const recent = !v.paused && (pickRecentDetected(f.mp4, Date.now()) ||
          pickDetectedByDuration(f.mp4, v.duration, Date.now()));
        if (recent) {
          await saveUrlDirect(canonicalMediaUrl(recent.url), pageTitle() + ".mp4", btn);
          return;
        }
        alert("Could not identify this Video. Refresh the page, play a few seconds and retry, or open the post page.");
        return;
      }
      if (mp4s.length > 1) {
        showMenu(btn, mp4s.slice().reverse().map((x, i) => {
          const res = x.url.match(/(\d{3,4})x(\d{3,4})/);
          const label = res ? `mp4 (${res[2]}p)` : `mp4 ${i + 1}`;
          return { group: "Video", label: `${label} · ${x.size ? (x.size / 1048576).toFixed(1) + " MB" : "unknown size"}  ⬇`,
            run: async () => saveUrlDirect(x.url, pageTitle() + ".mp4", btn) };
        }));
        return;
      }
      const mp4 = (mp4s[0] && mp4s[0].url) || direct;
      if (mp4) {
        await saveUrlDirect(canonicalMediaUrl(mp4), pageTitle() + ".mp4", btn);
        return;
      }
      if (f.m3u8.length) {
        try {
          await downloadM3u8(f.m3u8.map((x) => x.url || x), btn);
          btn.textContent = "⬇ Download";
        } catch (err) {
          btn.textContent = "⬇ Download";
          alert("Segment stream download failed (" + friendly(err).message + "). ");
        }
        return;
      }
      if (f.audio && f.audio.length) {
        showMenu(btn, f.audio.slice().reverse().map((x, i) => ({
          group: "Audio", label: `Audio ${i + 1} · ${x.size ? (x.size / 1048576).toFixed(1) + " MB" : ""}  ⬇`,
          run: async () => {
            const u = x.url || x;
            const ext = (new URL(u).pathname.match(/\.(mp3|m4a|aac|ogg|wav)$/i) || [])[1] || "m4a";
            await saveUrlDirect(u, pageTitle() + "." + ext.toLowerCase(), btn, false);
          },
        })));
        return;
      }
      alert("No video stream detected yet; play a few seconds and retry.");
  }


  // ---------- stacking-order media probe (v49) ----------
  // See topMediaFromStack. DOM layer: build descriptors from
  // elementsFromPoint (top first) and decide whether the topmost
  // IMG is a video's cover overlay or a real image slide.
  function isOurEl(el) {
    return !!(el && el.classList && (el.classList.contains("vd-download-btn") ||
      el.classList.contains("vd-image-btn") || el.classList.contains("vd-menu")));
  }
  // The video this <img> is merely the cover of, or null when it
  // is a genuine image (its own slide). Only called when a video
  // sits below the img in the same stack.
  function coverVideoFor(img, stackEls) {
    try {
      const stem = posterStem(img.currentSrc || img.src || "");
      const stackVideos = stackEls.filter(
        (el) => String(el.tagName || "").toUpperCase() === "VIDEO");
      // Poster URL match is conclusive.
      if (stem) for (const v of stackVideos) {
        if (v.poster && posterStem(v.poster) === stem) return v;
      }
      // Climb: the cover's media container holds exactly this img
      // (large) + its video. A mixed carousel's image slide climbs
      // into the track/viewer, which holds OTHER large slide
      // images too — that is a real image slide, not a cover.
      let el = img;
      for (let i = 0; i < 7 && el && el.parentElement; i++) {
        el = el.parentElement;
        if (!el.querySelectorAll) break;
        const videos = [...el.querySelectorAll("video")];
        const largeImgs = [...el.querySelectorAll("img")].filter((im) => {
          const r = im.getBoundingClientRect();
          return r.width >= 140 && r.height >= 100;
        });
        if (largeImgs.length > 1) return null; // other slides present
        if (videos.length > 1) return null;
        if (videos.length === 1 && stackVideos.includes(videos[0])) {
          const ir = img.getBoundingClientRect();
          const vr = videos[0].getBoundingClientRect();
          if (rectOverlapRatio(vr, ir) > 0.7) return videos[0];
          return null;
        }
        if (el.tagName === "ARTICLE" || el.getAttribute &&
            el.getAttribute("role") === "dialog") break;
      }
    } catch (_) {}
    return null;
  }
  function mediaStackAt(x, y) {
    if (!document.elementsFromPoint) return [];
    let els = [];
    try { els = document.elementsFromPoint(x, y); } catch (_) { return []; }
    // Cover check is the expensive part; only the topmost IMG can
    // win, and only when a video actually sits below it.
    let coverChecked = false;
    return els.map((el, i) => {
      const tag = String(el.tagName || "").toUpperCase();
      const entry = { tag, el, ours: isOurEl(el) };
      if (tag === "IMG" && !entry.ours && !coverChecked) {
        coverChecked = true;
        const below = els.slice(i + 1);
        if (below.some((b) => String(b.tagName || "").toUpperCase() === "VIDEO")) {
          entry.coverFor = coverVideoFor(el, els);
        }
      }
      if (el.shadowRoot && el.shadowRoot.querySelector) {
        const sv = el.shadowRoot.querySelector("video");
        if (sv) entry.shadowVideo = sv;
      }
      return entry;
    });
  }
  function topMediaAt(x, y) {
    return topMediaFromStack(mediaStackAt(x, y));
  }

  // ---------- image hover button + batch (v48) ----------
  // One shared button, shown on hover over a large image (top-
  // right, so it never collides with the video button top-left).
  // Menu: original of this image / all images in this post
  // (harvested carousel children in slide order when available,
  // else the post container's large images) / all on the page.
  function imgRecord(img) {
    const r = img.getBoundingClientRect();
    const a = img.closest && img.closest("a[href]");
    const ds = img.dataset || {};
    return { img, width: r.width, height: r.height,
      naturalWidth: img.naturalWidth || 0, naturalHeight: img.naturalHeight || 0,
      src: img.getAttribute("src") || "", currentSrc: img.currentSrc || "",
      srcset: img.getAttribute("srcset") || "",
      dataSrc: ds.src || img.getAttribute("data-src") || "",
      dataOriginal: ds.original || img.getAttribute("data-original") || "",
      dataFull: ds.full || ds.fullSrc || img.getAttribute("data-full") || "",
      dataLarge: ds.large || img.getAttribute("data-large") || "",
      dataZoom: ds.zoom || img.getAttribute("data-zoom") || "",
      linkHref: a ? a.href : "", alt: img.alt || "",
      className: String(img.className || "") };
  }
  function batchImageItems(imgs) {
    const out = [];
    for (const img of imgs) {
      const rec = imgRecord(img);
      if (looksLikeAvatar(rec)) continue;
      const big = isLargeImageState(rec) ||
        (rec.naturalWidth >= 400 && rec.width >= 100 && rec.height >= 80) ||
        (rec.width >= 140 && rec.height >= 100);
      if (!big) continue;
      const best = bestImageUrl(rec);
      if (best) out.push({ ...best, width: rec.naturalWidth, height: rec.naturalHeight });
    }
    return dedupeImages(out);
  }
  function postContainerOf(el) {
    return (el.closest && el.closest(
      'article, [role="article"], shreddit-post, li, figure, [data-testid="tweet"]')) || null;
  }
  // {items, prefix, single} for the hovered image's post.
  function postImagesFor(img) {
    const host = location.hostname;
    let items = [], prefix = pageTitle(), single = null;
    if (/(^|\.)instagram\.com$|(^|\.)threads\.(net|com)$/.test(host)) {
      const code = findPostCode(img, location.pathname);
      if (code) {
        items = harvestedPostImages(harvestedImages, code);
        prefix = "instagram_" + code;
        // Clicked slide: match by cover stem, else slide index.
        const stem = posterStem(img.currentSrc || img.src || "");
        single = items.find((i) => posterStem(i.fallback || i.url) === stem) || null;
        if (!single && items.length > 1) {
          const idx = carouselSlideIndex(img, items.length);
          if (idx && items[idx - 1]) single = items[idx - 1];
        }
      }
    } else if (/(^|\.)(x|twitter)\.com$/.test(host)) {
      const id = findTweetId(img, location.pathname);
      if (id) { items = harvestedPostImages(harvestedImages, String(id)); prefix = "x_" + id; }
    } else if (/(^|\.)pinterest\.[a-z.]+$/.test(host)) {
      const id = findPinId(img, location.pathname + location.search);
      if (id) { items = harvestedPostImages(harvestedImages, String(id)); prefix = "pinterest_" + id; }
    } else if (/(^|\.)weibo\.(com|cn)$/.test(host)) {
      const art = postContainerOf(img);
      let id = weiboIdFromHref(location.pathname + location.search);
      if (!id && art) for (const a of art.querySelectorAll("a[href]")) {
        id = weiboIdFromHref(a.getAttribute("href")); if (id) break;
      }
      if (id) { items = harvestedPostImages(harvestedImages, String(id)); prefix = "weibo_" + id; }
    } else if (/(^|\.)bsky\.app$/.test(host)) {
      // Never name files after the page title ("Discover —
      // Bluesky.jpg"); use the post id when the card links to it.
      let rkey = (location.pathname.match(/\/post\/([A-Za-z0-9]+)/) || [])[1] || "";
      if (!rkey) {
        const box = postContainerOf(img) || img.parentElement;
        const a = box && box.querySelector &&
          box.querySelector('a[href*="/post/"]');
        if (a) rkey = (a.getAttribute("href").match(/\/post\/([A-Za-z0-9]+)/) || [])[1] || "";
      }
      prefix = rkey ? "bluesky_" + rkey : "bluesky";
    } else if (/(^|\.)tiktok\.com$|(^|\.)douyin\.com$/.test(host)) {
      scanTikTokSsr();
      const card = tiktokCardFromHref(location.pathname + location.search) ||
        pickTikTokCard(img);
      if (card && card.id) {
        items = harvestedPostImages(harvestedImages, String(card.id));
        prefix = (host.includes("douyin") ? "douyin_" : "tiktok_") + card.id;
      }
    } else if (/(^|\.)facebook\.com$/.test(host)) {
      const id = findFbId(img, location.pathname + location.search);
      if (id) {
        items = harvestedPostImages(harvestedImages, "story:" + id);
        if (!items.length) items = harvestedPostImages(harvestedImages, String(id));
        prefix = "facebook_" + id;
      }
    }
    if (!items.length) {
      const box = postContainerOf(img);
      if (box) items = batchImageItems([...box.querySelectorAll("img")]);
    }
    if (!single) {
      const best = bestImageUrl(imgRecord(img));
      single = (best && items.find((i) =>
        imageDedupeKey(i.url) === imageDedupeKey(best.url))) || best;
      if (single && !items.some((i) => imageDedupeKey(i.url) === imageDedupeKey(single.url))) {
        items = [single, ...items];
      }
    }
    if (single) single = { ...single,
      displayed: img.currentSrc || img.src || single.fallback || "" };
    return { items: dedupeImages(items), prefix, single };
  }
  async function downloadImageItems(items, btn, prefix) {
    const list = dedupeImages(items);
    if (!list.length) throw new Error("No image found");
    let ok = 0, fail = 0, lastImgErr = null;
    for (let i = 0; i < list.length; i++) {
      btn.textContent = `Downloading image ${i + 1}/${list.length}`;
      const item = list[i];
      let done = false;
      for (const u of [...new Set([item.url, item.fallback, item.displayed]
          .filter((x) => x && !isPageUrl(x)))]) {
        try {
          const buffer = await fetchWithRetry(u, null, 4);
          // Magic bytes decide: HTML/JSON/error pages are never
          // saved as images, and the extension matches the real
          // format (WebP-as-.jpg had no Finder thumbnail).
          const bad = validateImageBuffer(buffer);
          if (bad) throw new Error(bad);
          const ext = imageFormatOf(buffer) || imageExtOf(u);
          const name = list.length > 1
            ? `${prefix}_${String(i + 1).padStart(2, "0")}.${ext}`
            : `${prefix}.${ext}`;
          saveBlob(new Blob([buffer], { type: "image/" + (ext === "jpg" ? "jpeg" : ext) }), name);
          done = true; break;
        } catch (err) { lastImgErr = err; /* try fallback URL */ }
      }
      if (done) ok++; else fail++;
      // Space saves out: browsers throttle / block burst downloads.
      if (i < list.length - 1) await sleepMs(400);
    }
    if (fail) alert(`Images done: ${ok} saved, ${fail} image(s)` +
      (lastImgErr ? ` (${friendly(lastImgErr).message})` : "") + ". ");
    return { ok, fail };
  }
  let imgBtn = null, imgTarget = null, imgHideTimer = null;
  // Visible slice of an element: rect ∩ viewport ∩ clipping
  // ancestors (feed carousel viewport). Button goes inside this,
  // not at the full rect's top-right, which for a clipped feed
  // slide sits outside the post / over the next card.
  function clipRectOf(el) {
    const r = el.getBoundingClientRect();
    let clip = { left: Math.max(r.left, 0), top: Math.max(r.top, 0),
      right: Math.min(r.right, window.innerWidth),
      bottom: Math.min(r.bottom, window.innerHeight) };
    for (const anc of composedAncestors(el).slice(1, 25)) {
      const cs = getComputedStyle(anc);
      if (/hidden|clip/.test(cs.overflowX + "|" + cs.overflowY + "|" + cs.overflow)) {
        const cr = anc.getBoundingClientRect();
        clip = { left: Math.max(clip.left, cr.left),
          top: Math.max(clip.top, cr.top),
          right: Math.min(clip.right, cr.right),
          bottom: Math.min(clip.bottom, cr.bottom) };
      }
    }
    clip.width = clip.right - clip.left;
    clip.height = clip.bottom - clip.top;
    return clip;
  }
  function placeImgBtn() {
    if (!imgBtn || !imgTarget || !imgTarget.isConnected) {
      if (imgBtn) imgBtn.style.display = "none";
      return;
    }
    const clip = clipRectOf(imgTarget);
    if (clip.width < 100 || clip.height < 60) {
      imgBtn.style.display = "none";
      return;
    }
    imgBtn.style.display = "block";
    const bw = imgBtn.offsetWidth || 84;
    const bh = imgBtn.offsetHeight || 32;
    const pos = clampButtonPos(
      window.scrollX + Math.max(clip.left + 8, clip.right - bw - 8),
      window.scrollY + clip.top + 8,
      bw, bh, window.innerWidth, window.innerHeight,
      window.scrollX, window.scrollY);
    imgBtn.style.left = pos.left + "px";
    imgBtn.style.top = pos.top + "px";
  }
  function ensureImgBtn() {
    if (imgBtn) return imgBtn;
    imgBtn = document.createElement("button");
    imgBtn.className = "vd-image-btn";
    imgBtn.dataset.vdLabel = "⬇ Image";
    imgBtn.textContent = "⬇ Image";
    imgBtn.style.cssText =
      "display:none;position:absolute;z-index:2147483646;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.95;pointer-events:auto";
    imgBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); e.preventDefault();
      const img = imgTarget;
      if (!img || imgBtn.dataset.busy) return;
      const { items, prefix, single } = postImagesFor(img);
      const pageItems = batchImageItems([...document.querySelectorAll("img")]);
      const menu = [];
      if (single) menu.push({ group: "Image",
        label: "Download original  ⬇",
        run: () => downloadImageItems([single], imgBtn, prefix) });
      if (items.length > 1) menu.push({ group: "Image",
        label: `Download all images in this post (${items.length} image(s))  ⬇`,
        run: () => downloadImageItems(items, imgBtn, prefix) });
      if (pageItems.length > Math.max(items.length, 1)) menu.push({ group: "Image",
        label: `Download all images on this page (${pageItems.length} image(s))  ⬇`,
        run: async () => {
          if (pageItems.length > 50 &&
              !confirm(`This page has ${pageItems.length} images. Download all?`)) return;
          await downloadImageItems(pageItems, imgBtn, pageTitle());
        } });
      if (menu.length === 1) {
        imgBtn.dataset.busy = "1";
        menu[0].run().catch((err) => alert("Download failed (" + friendly(err).message + ")"))
          .finally(() => { delete imgBtn.dataset.busy; imgBtn.textContent = "⬇ Image"; });
      } else if (menu.length) showMenu(imgBtn, menu);
      else alert("Could not identify this image; refresh the page and retry.");
    }, true);
    document.documentElement.appendChild(imgBtn);
    return imgBtn;
  }
  // v49: decide by stacking order at the pointer, not by hover
  // target. In the Threads/IG media viewer the current slide may
  // sit under overlay divs (target is the overlay) while hidden
  // slides stack beneath it; the topmost IMG/VIDEO at the point
  // is the showing slide. Image slide -> image button (even
  // under overlays, no visibleRatio gate: topmost proves it is
  // the visible slide, and object-fit overflow made the ratio
  // fail on pure-image posts). Video/cover slide -> no image
  // button. Re-evaluated on the shared timer too, so navigating
  // slides with a stationary pointer (arrows/keys) swaps buttons.
  let lastPointer = null;
  function hideImgBtn() {
    clearTimeout(imgHideTimer);
    if (imgBtn) imgBtn.style.display = "none";
    imgTarget = null;
  }
  function showImgBtnFor(img) {
    clearTimeout(imgHideTimer);
    imgTarget = img;
    ensureImgBtn();
    placeImgBtn();
  }
  // Feed fallback: stack has no <img> (overlay + pointer-events:
  // none image, carousel clipping). Pick geometrically, but never
  // over a video (its own button owns that point) and never a
  // video cover.
  function feedImageAt(x, y) {
    for (const v of document.querySelectorAll("video")) {
      const vr = v.getBoundingClientRect();
      if (vr.width >= 80 && x >= vr.left && x <= vr.right &&
          y >= vr.top && y <= vr.bottom) return null;
    }
    const candidates = [];
    const imgs = document.querySelectorAll("img");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const r = img.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const rec = imgRecord(img);
      if (looksLikeAvatar(rec) || !isLargeImageState(rec)) continue;
      let hidden = false;
      try {
        hidden = img.checkVisibility &&
          !img.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      } catch (_) {}
      const clip = clipRectOf(img);
      candidates.push({ el: img, order: i, hidden,
        width: r.width, height: r.height,
        naturalWidth: rec.naturalWidth, naturalHeight: rec.naturalHeight,
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        clipLeft: clip.left, clipTop: clip.top,
        clipRight: clip.right, clipBottom: clip.bottom });
    }
    return pickImageAtPoint(candidates, x, y);
  }
  function refreshImgHover(x, y) {
    // Vimeo covers get a persistent card-anchored image button
    // (v52); the shared hover button flashes out when the hover
    // preview video covers the cover, so never show it there.
    if (/(^|\.)vimeo\.com$/.test(location.hostname)) { hideImgBtn(); return; }
    // TikTok/Douyin grid: card covers are videos (or photo
    // posts) owned by the dual card buttons below; the shared
    // image button claiming a video cover is exactly the v52 bug.
    if (isTikTokGridPage()) { hideImgBtn(); return; }
    // TikTok/Douyin feed: the cover <img> stacked over the video
    // made the shared image button alternate with the video
    // button. The per-video dual cover button (top-right, always
    // alongside ⬇ Download) owns the cover there.
    if (/(^|\.)(tiktok|douyin)\.com$/.test(location.hostname) ||
        location.hostname === "live.kuaishou.com" ||
        xhsLiveInfoFromHref(location.hostname, location.pathname)) {
      for (const v of document.querySelectorAll("video")) {
        const vr = v.getBoundingClientRect();
        if (vr.width >= 80 && x >= vr.left && x <= vr.right &&
            y >= vr.top && y <= vr.bottom) { hideImgBtn(); return; }
      }
    }
    if (document.querySelector(".vd-menu")) return; // menu open: freeze
    const top = topMediaAt(x, y);
    if (top && top.kind === "video") { hideImgBtn(); return; }
    if (top && top.kind === "image" && top.el) {
      const rec = imgRecord(top.el);
      if (!looksLikeAvatar(rec) && isLargeImageState(rec)) {
        showImgBtnFor(top.el);
        return;
      }
    }
    const img = feedImageAt(x, y);
    if (img) { showImgBtnFor(img); return; }
    hideImgBtn();
  }
  // pointerover alone misses the feed: the post overlay is one
  // element, entering it over the text/avatar hides the button,
  // then moving onto the image inside the same overlay fires no
  // new pointerover. Throttled pointermove re-evaluates.
  let imgMoveTimer = null;
  document.addEventListener("pointermove", (e) => {
    lastPointer = { x: e.clientX, y: e.clientY };
    if (imgBtn && e.target === imgBtn) { clearTimeout(imgHideTimer); return; }
    if (imgMoveTimer) return;
    imgMoveTimer = setTimeout(() => {
      imgMoveTimer = null;
      if (lastPointer) refreshImgHover(lastPointer.x, lastPointer.y);
    }, 80);
  }, { passive: true, capture: true });
  document.addEventListener("pointerover", (e) => {
    const t = e.target;
    if (imgBtn && t === imgBtn) { clearTimeout(imgHideTimer); return; }
    if (t && t.closest && t.closest(".vd-menu")) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    refreshImgHover(e.clientX, e.clientY);
  }, true);
  document.addEventListener("pointerout", (e) => {
    const t = e.target;
    if (!imgTarget || (t !== imgTarget && t !== imgBtn)) return;
    const to = e.relatedTarget;
    if (to === imgBtn || to === imgTarget) return;
    clearTimeout(imgHideTimer);
    imgHideTimer = setTimeout(() => {
      if (imgBtn) imgBtn.style.display = "none";
      imgTarget = null;
    }, 350);
  }, true);
  window.addEventListener("scroll", placeImgBtn, true);
  window.addEventListener("resize", placeImgBtn);

  // --- TikTok/Douyin grid dual card buttons (v53) ---
  // Explore/profile/tag/search cards are cover <img> + link, no
  // <video> until hover preview: per-video buttons showed on
  // some cards, the shared image button claimed other covers,
  // the rest got nothing. Like Vimeo (v43/v52), buttons anchor
  // to the CARD, discovered from its link, persistent while the
  // card is in view: ⬇ Download top-left + ⬇ Image (cover) top-right
  // simultaneously on video cards; photo posts (imagePost,
  // /photo/ link) get the image button only, downloading the
  // post's images. Identity is the card link's id, strict.
  function isTikTokGridPage() {
    return ttGridPath(location.hostname, location.pathname);
  }
  const ttCardButtons = new Map(); // card -> entry
  function ttCoverCandidates(card) {
    const out = [];
    if (!card.querySelectorAll) return out;
    for (const img of card.querySelectorAll("img")) {
      const rec = imgRecord(img);
      out.push({ ...rec, el: img });
    }
    return out;
  }
  function ensureTikTokCardButton(card, info, href) {
    if (!card || !info || !info.id) return;
    let entry = ttCardButtons.get(card);
    if (entry) {
      entry.id = info.id; entry.kind = info.kind; entry.href = href || entry.href;
      entry.place();
      return;
    }
    const mk = (cls, label) => {
      const b = document.createElement("button");
      b.className = cls;
      b.dataset.vdLabel = label;
      b.textContent = label;
      b.style.cssText =
        "display:none;position:fixed;z-index:2147483647;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.95;pointer-events:auto";
      document.documentElement.appendChild(b);
      return b;
    };
    const btn = mk("vd-download-btn vd-tt-card-btn", "⬇ Download");
    const imgBtn = mk("vd-image-btn vd-tt-image-btn", "⬇ Image");
    entry = { btn, imgBtn, id: info.id, kind: info.kind,
      href: href || null, cover: null, place: null };
    entry.place = () => {
      if (!card.isConnected) {
        btn.remove(); imgBtn.remove();
        ttCardButtons.delete(card);
        return;
      }
      if (!btn.isConnected) document.documentElement.appendChild(btn);
      if (!imgBtn.isConnected) document.documentElement.appendChild(imgBtn);
      // Harvested imagePost flips a modal_id guess to photo.
      if (ttPhotoIds.has(String(entry.id))) entry.kind = "photo";
      const mediaRects = [];
      if (card.querySelectorAll) {
        for (const el of card.querySelectorAll("video,img")) {
          mediaRects.push(el.getBoundingClientRect());
        }
      }
      const r = pickVimeoAnchorRect(card.getBoundingClientRect(), mediaRects);
      // Retain the cover: hover preview may replace the <img>.
      const cover = pickVimeoCover(ttCoverCandidates(card));
      if (cover) entry.cover = cover;
      const vis = r ? ttCardButtonsVisible(entry.kind, r,
        window.innerWidth, window.innerHeight) : { video: false, image: false };
      if (vis.video) {
        const pos = vimeoButtonPos(r, window.innerWidth, window.innerHeight);
        btn.style.display = "block";
        btn.style.left = pos.left + "px";
        btn.style.top = pos.top + "px";
      } else if (btn.style.display !== "none") btn.style.display = "none";
      if (vis.image) {
        const pos = vimeoImageButtonPos(r, window.innerWidth,
          window.innerHeight, imgBtn.offsetWidth || 84);
        imgBtn.style.display = "block";
        imgBtn.style.left = pos.left + "px";
        imgBtn.style.top = pos.top + "px";
      } else if (imgBtn.style.display !== "none") imgBtn.style.display = "none";
    };
    btn.addEventListener("pointerdown", async (e) => {
      e.stopPropagation(); e.preventDefault();
      if (btn.dataset.busy) return;
      btn.dataset.busy = "1";
      try {
        if (!await downloadTikTokById(entry.id, btn, entry.href)) {
          alert("Could not identify this video yet; open the video page to download.");
        }
      } catch (err) {
        alert("Download failed (" + friendly(err).message + "). Open the video page and retry. ");
      } finally {
        delete btn.dataset.busy;
        if (!document.querySelector(".vd-menu")) btn.textContent = "⬇ Download";
      }
    }, true);
    imgBtn.addEventListener("pointerdown", async (e) => {
      e.stopPropagation(); e.preventDefault();
      if (imgBtn.dataset.busy) return;
      const prefix = (location.hostname.includes("douyin") ? "douyin_" : "tiktok_") +
        entry.id;
      try {
        if (entry.kind === "photo") {
          scanTikTokSsr();
          let items = harvestedPostImages(harvestedImages, String(entry.id));
          if (!items.length && entry.href) {
            imgBtn.textContent = "Parsing…";
            await fetchTikTokDetail(entry.href);
            imgBtn.textContent = "⬇ Image";
            items = harvestedPostImages(harvestedImages, String(entry.id));
          }
          if (!items.length && entry.cover) items = [entry.cover];
          if (!items.length) { alert("Could not identify these images yet; open the post to download."); return; }
          if (items.length === 1) {
            imgBtn.dataset.busy = "1";
            await downloadImageItems(items, imgBtn, prefix);
          } else {
            showMenu(imgBtn, [
              { group: "Image", label: "Download first image  ⬇",
                run: () => downloadImageItems([items[0]], imgBtn, prefix) },
              { group: "Image",
                label: `Download all images in this post (${items.length} image(s))  ⬇`,
                run: () => downloadImageItems(items, imgBtn, prefix) },
            ]);
          }
        } else {
          // Video card: the cover image, alongside ⬇ Download.
          const cover = entry.cover ||
            pickVimeoCover(ttCoverCandidates(card));
          if (!cover) { alert("No cover image found; refresh the page and retry."); return; }
          imgBtn.dataset.busy = "1";
          await downloadImageItems([cover], imgBtn, prefix + "_cover");
        }
      } catch (err) {
        alert("ImageDownload failed (" + friendly(err).message + "). ");
      } finally {
        delete imgBtn.dataset.busy;
        if (!document.querySelector(".vd-menu")) imgBtn.textContent = "⬇ Image";
      }
    }, true);
    ttCardButtons.set(card, entry);
    entry.place();
  }
  function scanTikTokCards() {
    for (const [card, entry] of ttCardButtons) {
      if (!card.isConnected) {
        entry.btn.remove(); entry.imgBtn.remove();
        ttCardButtons.delete(card);
      }
    }
    if (!isTikTokGridPage()) {
      for (const [card, entry] of ttCardButtons) {
        entry.btn.remove(); entry.imgBtn.remove();
        ttCardButtons.delete(card);
      }
      return;
    }
    scanTikTokSsr(); // photo ids + renditions from page SSR
    // One dual-button pair per id, on the best card for that id
    // (contains video > cover img > largest media), like Vimeo.
    const bestById = new Map();
    const consider = (card, info, href) => {
      if (!card || !info) return;
      let score = 0;
      if (card.querySelectorAll) {
        for (const el of card.querySelectorAll("video,img")) {
          const r = el.getBoundingClientRect();
          if (r.width < 120 || r.height < 80) continue;
          score = Math.max(score,
            (String(el.tagName).toUpperCase() === "VIDEO" ? 2e9 : 1e9) +
            r.width * r.height);
        }
      }
      const prev = bestById.get(info.id);
      if (!prev || score > prev.score) {
        bestById.set(info.id, { card, info, href, score });
      }
    };
    document.querySelectorAll(
      'a[href*="/video/"],a[href*="/photo/"],a[href*="/note/"]'
    ).forEach((a) => {
      const href = a.getAttribute("href");
      const info = tiktokCardFromHref(href);
      if (!info) return;
      const found = pickTikTokCard(a);
      if (found && found.id === info.id) consider(found.card, info, href);
    });
    for (const { card, info, href } of bestById.values()) {
      for (const [other, entry] of ttCardButtons) {
        if (other !== card && entry.id === info.id) {
          entry.btn.remove(); entry.imgBtn.remove();
          ttCardButtons.delete(other);
        }
      }
      ensureTikTokCardButton(card, info, href);
    }
    for (const entry of ttCardButtons.values()) entry.place();
  }

  const seen = new WeakSet();
  const buttons = new Map(); // video -> its one download button
  const coverButtons = new Map(); // TT/DY feed video -> cover image button
  // Fraction of the video actually visible inside clipping
  // ancestors (carousel viewport). Off-slide videos are clipped
  // away; their buttons must not float outside the carousel
  // (screenshot: a second Download button right of the post).
  function visibleRatio(v) {
    const r = v.getBoundingClientRect();
    if (r.width < 80 || r.height < 60) return 0;
    let clip = null;
    const ancestors = composedAncestors(v).slice(1, 25);
    for (const el of ancestors) {
      const cs = getComputedStyle(el);
      if (/hidden|clip/.test(cs.overflowX + "|" + cs.overflowY + "|" + cs.overflow)) {
        const cr = el.getBoundingClientRect();
        clip = clip ? {
          left: Math.max(clip.left, cr.left), right: Math.min(clip.right, cr.right),
          top: Math.max(clip.top, cr.top), bottom: Math.min(clip.bottom, cr.bottom),
          width: 0, height: 0,
        } : cr;
        clip.width = clip.right - clip.left;
        clip.height = clip.bottom - clip.top;
      }
    }
    return clip ? rectOverlapRatio(r, clip) : 1;
  }
  // --- Vimeo card-anchored buttons ---
  // Per-video buttons flash and vanish on Vimeo: hover previews
  // pause/reset and the <video> element is replaced as the pointer
  // moves, place() hid the button when the carousel clipped the
  // video below 50%, and reaching for the button (outside the
  // card DOM) ended the hover, removing video+button pre-click.
  // So on Vimeo the button is anchored to the card container,
  // discovered from card links even before any preview exists,
  // positioned fixed over the card, and only removed when the
  // card itself leaves the DOM.
  const isVimeo = /(^|\.)vimeo\.com$/.test(location.hostname);
  const cardButtons = new Map(); // card element -> {btn, id}
  function ensureVimeoCardButton(card, id) {
    if (!card || !id) return;
    let entry = cardButtons.get(card);
    if (entry) { entry.id = id; entry.place(); return; }
    const btn = document.createElement("button");
    btn.className = "vd-download-btn";
    btn.textContent = "⬇ Download";
    btn.style.cssText =
      "display:none;position:fixed;z-index:2147483647;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.95;pointer-events:auto";
    // v52: persistent cover-image button, top-right of the same
    // anchor. Hover-independent: it does not care whether the
    // preview <video> is covering/replacing the cover <img>.
    const imgBtn = document.createElement("button");
    imgBtn.className = "vd-image-btn vd-vimeo-image-btn";
    imgBtn.dataset.vdLabel = "⬇ Image";
    imgBtn.textContent = "⬇ Image";
    imgBtn.style.cssText =
      "display:none;position:fixed;z-index:2147483647;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.95;pointer-events:auto";
    entry = { btn, imgBtn, id, cover: null, place: null };
    const place = () => {
      if (!card.isConnected) {
        btn.remove();
        imgBtn.remove();
        cardButtons.delete(card);
        return;
      }
      // Page re-renders can wipe our nodes; reattach, never die.
      if (!btn.isConnected) document.documentElement.appendChild(btn);
      if (!imgBtn.isConnected) document.documentElement.appendChild(imgBtn);
      // Anchor to the media (playing video / cover) inside the
      // card, not the card box: hero cards include heading/nav
      // area, which stranded the button at the page top-left.
      // Re-queried every place() so a replaced preview <video>
      // is picked up without moving the button off the media.
      const mediaRects = card.querySelectorAll
        ? [...card.querySelectorAll("video,img")]
            .map((el) => el.getBoundingClientRect())
        : [];
      const r = pickVimeoAnchorRect(card.getBoundingClientRect(), mediaRects);
      if (!r || !vimeoCardVisible(r, window.innerWidth, window.innerHeight)) {
        if (btn.style.display !== "none") btn.style.display = "none";
        if (imgBtn.style.display !== "none") imgBtn.style.display = "none";
        return;
      }
      // Capture the cover while it exists; retain it when the
      // hover preview swaps the <img> out (never clear it here).
      if (card.querySelectorAll) {
        const cover = pickVimeoCover(
          [...card.querySelectorAll("img")].map((img) => {
            const rec = imgRecord(img); rec.el = img; return rec;
          }));
        if (cover) entry.cover = cover;
        else if (!entry.cover) {
          const poster = [...card.querySelectorAll("video")]
            .map((v) => v.poster).find(Boolean);
          if (poster) entry.cover = { url: originalImageUrl(poster) || poster,
            fallback: poster, displayed: poster };
        }
      }
      const pos = vimeoButtonPos(r, window.innerWidth, window.innerHeight);
      btn.style.display = "block";
      btn.style.left = pos.left + "px";
      btn.style.top = pos.top + "px";
      const ipos = vimeoImageButtonPos(r, window.innerWidth,
        window.innerHeight, imgBtn.offsetWidth || 84);
      imgBtn.style.display = "block";
      imgBtn.style.left = ipos.left + "px";
      imgBtn.style.top = ipos.top + "px";
    };
    entry.place = place;
    btn._vdPlace = place;
    btn.addEventListener("pointerdown", async (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (btn.dataset.busy) return;
      btn.dataset.busy = "1";
      try {
        // Strict id from the playing (largest) video in the card
        // wins; otherwise the id captured at discovery. Works
        // with no <video>. Never generic detection on Vimeo —
        // that menu lists other videos / raw fMP4 segments.
        const videos = card.querySelectorAll
          ? [...card.querySelectorAll("video")] : [];
        videos.sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          return rb.width * rb.height - ra.width * ra.height;
        });
        const liveId = (videos[0] && vimeoStrictId(videos[0])) || entry.id;
        if (await downloadVimeo(liveId, btn)) return;
        alert("This Vimeo video could not be downloaded (it may be private). Open the video page and retry.");
      } catch (err) {
        alert("Download failed (" + friendly(err).message + "). ");
      } finally {
        delete btn.dataset.busy;
        btn.textContent = "⬇ Download";
      }
    }, true);
    imgBtn.addEventListener("pointerdown", async (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (imgBtn.dataset.busy) return;
      imgBtn.dataset.busy = "1";
      try {
        entry.place(); // refresh captured cover from current DOM
        let cover = entry.cover;
        if (!cover) {
          // Detail player with no cover <img>/poster captured:
          // player config thumbs, id-verified like the video.
          const cfg = await fetchVimeoConfig(entry.id);
          if (vimeoConfigMatches(cfg, entry.id)) {
            cover = vimeoCoverFromConfig(cfg);
          }
        }
        if (!cover) {
          alert("Could not identify this Vimeo cover yet; refresh the page and retry.");
          return;
        }
        await downloadImageItems([cover], imgBtn, "vimeo_" + entry.id);
      } catch (err) {
        alert("ImageDownload failed (" + friendly(err).message + "). refresh the page and retry. ");
      } finally {
        delete imgBtn.dataset.busy;
        imgBtn.textContent = "⬇ Image";
      }
    }, true);
    cardButtons.set(card, entry);
    document.documentElement.appendChild(btn);
    document.documentElement.appendChild(imgBtn);
    place();
  }
  function scanVimeoCards() {
    for (const [card, entry] of cardButtons) {
      if (!card.isConnected) {
        entry.btn.remove();
        if (entry.imgBtn) entry.imgBtn.remove();
        cardButtons.delete(card);
      }
    }
    // Cards from links: button exists before hover preview
    // starts. One button per id, on the BEST card for that id:
    // first-link-wins anchored the hero button to a heading/nav
    // link's section instead of the player (v44 screenshot).
    // Prefer cards containing a <video>, then a cover <img>,
    // then the largest media area.
    const bestById = new Map(); // id -> {card, score}
    const consider = (card, id) => {
      if (!card || !id) return;
      let score = 0;
      if (card.querySelectorAll) {
        for (const el of card.querySelectorAll("video,img")) {
          const r = el.getBoundingClientRect();
          if (r.width < 160 || r.height < 90) continue;
          score = Math.max(score,
            (String(el.tagName).toUpperCase() === "VIDEO" ? 2e9 : 1e9) +
            r.width * r.height);
        }
      }
      const prev = bestById.get(id);
      if (!prev || score > prev.score) bestById.set(id, { card, score });
    };
    document.querySelectorAll("a[href]").forEach((a) => {
      const id = vimeoIdFromHref(a.getAttribute("href"));
      if (id) consider(pickVimeoCard(a), id);
    });
    // Player/detail pages and previews without a card link.
    document.querySelectorAll("video").forEach((v) => {
      const id = vimeoStrictId(v) || findVimeoId(v, location.pathname);
      if (id) consider(pickVimeoCard(v) || v.parentElement, id);
    });
    for (const [id, { card }] of bestById) {
      // Drop a stale button for this id anchored to another card.
      for (const [other, entry] of cardButtons) {
        if (other !== card && entry.id === id) {
          entry.btn.remove();
          if (entry.imgBtn) entry.imgBtn.remove();
          cardButtons.delete(other);
        }
      }
      ensureVimeoCardButton(card, id);
    }
    for (const entry of cardButtons.values()) entry.place();
  }
  function attach(v) {
    if (isVimeo) { // card-anchored only; no per-video button
      const id = vimeoStrictId(v) || findVimeoId(v, location.pathname);
      const card = id && (pickVimeoCard(v) || v.parentElement);
      if (card) ensureVimeoCardButton(card, id);
      return;
    }
    if (seen.has(v) || buttons.has(v)) return;
    seen.add(v);
    const btn = document.createElement("button");
    btn.className = "vd-download-btn";
    btn.textContent = "⬇ Download";
    // Start hidden: appending a visible button and letting place()
    // hide it a tick later is itself a one-frame flash.
    btn.style.cssText =
      "display:none;position:absolute;z-index:2147483647;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.92;pointer-events:auto";
    buttons.set(v, btn);
    // TikTok/Douyin feed dual buttons (v53): cover image button
    // top-right, shown/hidden together with ⬇ Download top-left —
    // no more alternating with the shared hover image button.
    const isTT = /(^|\.)(tiktok|douyin)\.com$/.test(location.hostname);
    // Kuaishou live dual buttons (v54): ⬇ Download (record) top-left
    // + ⬇ Image (poster) top-right, shown together like TT/DY.
    const isKsLive = location.hostname === "live.kuaishou.com";
    const xhsLive = xhsLiveInfoFromHref(location.hostname,
      location.pathname);
    const dualCover = isTT || isKsLive || !!xhsLive;
    let coverBtn = null, retainedCover = null;
    if (dualCover) {
      coverBtn = document.createElement("button");
      coverBtn.className = "vd-image-btn vd-tt-cover-btn";
      coverBtn.dataset.vdLabel = "⬇ Image";
      coverBtn.textContent = "⬇ Image";
      coverBtn.style.cssText =
        "display:none;position:absolute;z-index:2147483647;background:#1677ff;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;opacity:.92;pointer-events:auto";
      coverButtons.set(v, coverBtn);
      coverBtn.addEventListener("pointerdown", async (e) => {
        e.stopPropagation(); e.preventDefault();
        if (coverBtn.dataset.busy) return;
        const poster = v.poster || posterNear(v) || "";
        const cover = (poster && bestImageUrl({ src: poster, currentSrc: poster,
          width: v.videoWidth || 640, height: v.videoHeight || 360 })) ||
          retainedCover;
        if (!cover) { alert("No cover image found; refresh the page and retry."); return; }
        const card = tiktokCardFromHref(location.pathname + location.search) ||
          pickTikTokCard(v);
        const prefix = xhsLive
          ? "xiaohongshu_live_" + xhsLive.room + "_cover"
          : isKsLive
          ? "kuaishou_live_" + pageTitle() + "_cover"
          : (location.hostname.includes("douyin") ? "douyin_" : "tiktok_") +
            ((card && card.id) || pageTitle()) + "_cover";
        coverBtn.dataset.busy = "1";
        try { await downloadImageItems([cover], coverBtn, prefix); }
        catch (err) { alert("Cover download failed (" + friendly(err).message + "). "); }
        finally {
          delete coverBtn.dataset.busy;
          coverBtn.textContent = "⬇ Image";
        }
      }, true);
      document.documentElement.appendChild(coverBtn);
    }
    const hideBoth = () => {
      btn.style.display = "none";
      if (coverBtn) coverBtn.style.display = "none";
    };
    // Mark played so the button survives pausing; never-played
    // preview videos (feed/homepage grids) get no visible button
    // and no layout work. We never touch non-video elements:
    // place() writes only this button's own style. "play" as well
    // as "playing": hover previews can start before we attach and
    // pause/reset before "playing" would fire for us.
    const markPlayed = () => { v.dataset.vdPlayed = "1"; place(); };
    v.addEventListener("playing", markPlayed);
    v.addEventListener("play", markPlayed);
    const place = () => {
      const recording = !!btn.dataset.vdRecording;
      if (!v.isConnected) {
        if (recording) {
          // PK/layout switch replaced the <video> mid-recording:
          // keep progress + stop reachable (fixed top-left)
          // instead of deleting the only recording control.
          if (!btn.isConnected) document.documentElement.appendChild(btn);
          btn.style.position = "fixed";
          btn.style.display = "block";
          btn.style.left = "8px";
          btn.style.top = "8px";
          if (coverBtn) coverBtn.style.display = "none";
          return;
        }
        btn.remove();
        if (coverBtn) { coverBtn.remove(); coverButtons.delete(v); }
        buttons.delete(v);
        return;
      }
      // TT/DY grid: dual card buttons own every card; a hover
      // preview <video> must not add a second pair.
      if (isTT && isTikTokGridPage() && !recording) { hideBoth(); return; }
      const playing = !v.paused && !v.ended;
      // Feed sites (IG/Threads/FB/X/...): video may sit paused on
      // its cover or have autoplayed before attach — requiring
      // play state hid the Threads button entirely (v42+). Show
      // whenever in viewport at a sane size. Grid homepages keep
      // the played-only rule (see alwaysShowHost).
      const alwaysShow = alwaysShowHost(location.hostname, location.pathname);
      if (!alwaysShow && !recording && !playing &&
          !v.dataset.vdPlayed && !(v.currentTime > 0)) {
        hideBoth();
        return; // no rect/computed-style work for idle previews
      }
      const r = v.getBoundingClientRect();
      const inViewport = r.bottom > 0 && r.right > 0 &&
        r.top < window.innerHeight && r.left < window.innerWidth;
      // v59 Douyin PK  (连麦): two half-pane <video>s, each
      // clipped/overlapped by the PK layout, so the clipping
      // and stacking guards below hid every button. On a live
      // page the largest/main video's button is persistent —
      // those guards do not apply to it. Recording is
      // persistent too: progress/stop must stay reachable
      // whatever the layout does.
      let mainLive = false;
      if (!recording && inViewport &&
          isLivePageHost(location.hostname, location.pathname)) {
        const vids = [...document.querySelectorAll("video")];
        const idx = pickMainVideoIndex(vids.map((x) => {
          const q = x.getBoundingClientRect();
          return { left: q.left, top: q.top, right: q.right,
            bottom: q.bottom, width: q.width, height: q.height,
            playing: !x.paused && !x.ended, connected: x.isConnected };
        }), window.innerWidth, window.innerHeight);
        mainLive = mainLiveButtonVisible({ isLivePage: true,
          isMain: vids[idx] === v, width: r.width, height: r.height,
          inViewport });
      }
      const persistent = recording || mainLive;
      if (!persistent) {
        // visibleRatio walks ancestors with computed styles;
        // only pay for it when the video could show a button.
        const ratio = inViewport && r.width >= 80 && r.height >= 60
          ? visibleRatio(v) : 0;
        if (!shouldShowButton({ width: r.width, height: r.height,
            visibleRatio: ratio, inViewport, playing, alwaysShow,
            played: !!v.dataset.vdPlayed, currentTime: v.currentTime })) {
          hideBoth();
          return;
        }
      }
      // v49: stacked carousel slides (Threads/IG media viewer)
      // keep full-size rects behind the current slide, so every
      // hidden video passed the size/clipping guards and buttons
      // scattered over the showing image. Probe stacking order
      // at the video's visible centre: only the topmost media's
      // button shows — one button for the visible slide.
      const ix1 = Math.max(r.left, 0), ix2 = Math.min(r.right, window.innerWidth);
      const iy1 = Math.max(r.top, 0), iy2 = Math.min(r.bottom, window.innerHeight);
      if (!persistent && ix2 > ix1 && iy2 > iy1) {
        const top = topMediaAt((ix1 + ix2) / 2, (iy1 + iy2) / 2);
        // TT/DY: the cover <img> stacked over its own video is
        // not another slide — hiding here made video/image
        // buttons alternate. Overlap with this video = cover.
        const ttCover = dualCover && top && top.kind === "image" && top.el &&
          rectOverlapRatio(top.el.getBoundingClientRect(), r) > 0.5;
        if (!ttCover && !mediaButtonVisible(top, v)) {
          hideBoth();
          return;
        }
      }
      btn.style.position = "absolute";
      btn.style.display = "block";
      // Facebook Reels puts its mute/speaker toggle at the
      // video's top-left, exactly under our button (v64 user
      // report) — drop below it on the Reels viewer only.
      const topOff = /(^|\.)facebook\.com$/.test(location.hostname) &&
        /^\/reel\//.test(location.pathname) ? 56 : 8;
      if (persistent) {
        // PK pane rects can extend past the viewport / under
        // the chat column; clamp the button into view.
        const pos = clampButtonPos(window.scrollX + r.left + 8,
          window.scrollY + r.top + topOff,
          Math.max(btn.offsetWidth || 0, recording ? 230 : 90), 36,
          window.innerWidth, window.innerHeight,
          window.scrollX, window.scrollY);
        btn.style.left = pos.left + "px";
        btn.style.top = pos.top + "px";
      } else {
        btn.style.left = window.scrollX + r.left + 8 + "px";
        btn.style.top = window.scrollY + r.top + topOff + "px";
      }
      if (coverBtn) {
        // Retain cover URL before playback replaces the poster.
        const poster = v.poster || posterNear(v) || "";
        if (poster) {
          retainedCover = bestImageUrl({ src: poster, currentSrc: poster,
            width: r.width, height: r.height }) || retainedCover;
        }
        coverBtn.style.display = "block";
        if (persistent) {
          const cpos = clampButtonPos(window.scrollX +
              Math.max(r.left + 8, r.right - (coverBtn.offsetWidth || 84) - 8),
            window.scrollY + r.top + 8, coverBtn.offsetWidth || 84, 36,
            window.innerWidth, window.innerHeight,
            window.scrollX, window.scrollY);
          coverBtn.style.left = cpos.left + "px";
          coverBtn.style.top = cpos.top + "px";
        } else {
          coverBtn.style.left = window.scrollX +
            Math.max(r.left + 8, r.right - (coverBtn.offsetWidth || 84) - 8) + "px";
          coverBtn.style.top = window.scrollY + r.top + 8 + "px";
        }
      }
    };
    btn._vdPlace = place;
    btn.addEventListener("pointerdown", async (e) => {
      e.stopPropagation();
      e.preventDefault();
      // Live recording in progress (v59): two clicks to stop.
      // One click used to stop instantly — after picking a
      // duration the button looked unchanged until data
      // arrived, so the user's "is it stuck?" click (or a
      // double-click on the menu item landing on the button)
      // killed the recording. Grace period ignores the
      // double-click; first deliberate click arms a confirm
      //  (再点确认停止), second click inside the window stops.
      if (btn.dataset.vdRecording) {
        const now = Date.now();
        const action = recordingClickAction({
          startedAt: Number(btn.dataset.vdRecStart) || 0,
          confirmUntil: Number(btn.dataset.vdRecConfirmUntil) || 0,
          stopping: !!btn.dataset.vdStop,
        }, now);
        if (action === "stop") {
          delete btn.dataset.vdRecConfirmUntil;
          btn.dataset.vdStop = "1";
          btn.textContent = recordingButtonText(0, 1, { stopping: true });
        } else if (action === "arm-confirm") {
          btn.dataset.vdRecConfirmUntil = String(now + RECORD_CONFIRM_MS);
          refreshRecordingUi(btn);
        }
        return;
      }
      // X/Twitter: ONLY the syndication+mux path. Never fall back to
      // generic detection here — that grabs .ts fragments, audio-only
      // renditions, or another tweet's video from the timeline.
      if (/(^|\.)(x|twitter)\.com$/.test(location.hostname)) {
        if (btn.dataset.busy) return;
        btn.dataset.busy = "1";
        try {
          btn.textContent = "Parsing…";
          let tweetId = findTweetId(v, location.pathname);
          const poster = v.poster || posterNear(v) || "";
          let media = null;
          // 1) Harvested GraphQL variants for this tweet id.
          if (tweetId) {
            const mine = harvestedX.filter((it) => it.id === String(tweetId) && it.media);
            if (mine.length === 1) media = mine[0].media;
            else if (mine.length > 1) {
              const hit = xMediaByPoster(mine, poster) ||
                xMediaBySrc(mine, v.currentSrc || v.src || "");
              if (hit) media = hit.media;
            }
          }
          // 2) No id (promoted/card) or harvest miss: unique poster /
          //    playing-file match across harvested items.
          if (!media) {
            const hit = xMediaByPoster(harvestedX, poster) ||
              xMediaBySrc(harvestedX, v.currentSrc || v.src || "") ||
              xMediaByDuration(harvestedX, v.duration);
            if (hit) { media = hit.media; tweetId = tweetId || hit.id; }
          }
          // 3) Syndication by tweet id. Promoted/card tweets often
          //    have no mediaDetails there — failure is not final,
          //    the detected-stream fallback below still applies.
          let syndicationErr = null;
          if (!media && tweetId) {
            try {
              const data = await (await fetchOk(xSyndicationUrl(tweetId),
                { origin: "https://platform.twitter.com" })).json();
              const medias = (data.mediaDetails || []).filter((m) => m.video_info);
              if (!medias.length) throw new Error("This post has no downloadable video");
              const onDetail = /\/status\/\d+/.test(location.pathname);
              const picked = pickMedia(medias, poster, onDetail);
              if (!picked) throw new Error("Cannot tell which video this is");
              media = { poster: picked.media_url_https || "",
                variants: picked.video_info.variants };
            } catch (err) { syndicationErr = err; }
          }
          // 4) Detected-stream fallback (ads/cards): the player
          //    fetched the stream even when GraphQL/syndication
          //    never exposed it. Poster-id / recent-unique /
          //    duration matching only — never another tweet's.
          if (!media) {
            let found = null;
            found = await getFoundSafe();
            const pick = found && xDetectedPick(found, {
              poster, duration: v.duration, now: Date.now(), playing: !v.paused,
            });
            if (pick && pick.kind === "m3u8") {
              await downloadM3u8(pick.urls, btn);
              return;
            }
            if (pick && pick.kind === "mp4") {
              await fetchSave(pick.url, (tweetId || "x-video") + ".mp4", btn);
              return;
            }
            // 5) Truly external card (e.g. Ad from youtube.com):
            //    no native stream exists to download.
            const extItem = harvestedX.find((it) => it.external &&
              (!tweetId || it.id === String(tweetId)));
            let extDomain = extItem && extItem.external;
            if (!extDomain) {
              const art = v.closest && v.closest("article");
              const txt = art ? art.textContent || "" : "";
              const m = txt.match(/Ad from\s+([a-z0-9.-]+\.[a-z]{2,})/i);
              if (m) extDomain = m[1].toLowerCase().replace(/^www\./, "");
              else if (art && art.querySelector('a[href*="youtube.com"], a[href*="youtu.be"]')) {
                extDomain = "youtube.com";
              }
            }
            if (extDomain) {
              alert("This is an external ad video (" + extDomain + "); X has no downloadable source file. Play a few seconds and retry, ");
              return;
            }
            throw syndicationErr || new Error(tweetId ? "This post has no downloadable video" : "Post not found");
          }
          const saveBlob = (blob) => {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = (tweetId || "x-video") + ".mp4";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 60000);
          };
          // Syndication mp4 variants are video-only now; audio lives in
          // a separate HLS rendition. Download both and mux in-browser.
          // If audio exists but muxing fails, error out — never save a
          // silent video-only file pretending it worked.
          const hls = media.variants.find((x) => x.content_type === "application/x-mpegURL");
          let handled = false;
          if (hls) {
            if (!globalThis.MP4Box) throw new Error("Muxing component not loaded");
            const masterText = await (await fetchOk(hls.url)).text();
            const master = parseMaster(masterText, hls.url);
            const variant = master.variants.slice().sort((a, b) => b.bandwidth - a.bandwidth)[0];
            const audioUrl = variant && variant.audioGroup && master.audioGroups[variant.audioGroup];
            if (variant && audioUrl) {
              const videoBuf = await fetchPlaylistBuffer(variant.url, btn, "Downloading video");
              const audioBuf = await fetchPlaylistBuffer(audioUrl, btn, "Downloading audio");
              btn.textContent = "Merging…";
              saveBlob(await muxVideoAudio(videoBuf, audioBuf));
              handled = true;
            }
            if (!handled && !master.variants.length) {
              // Card player_stream_url pointing straight at a media
              // playlist: downloadM3u8 handles that shape.
              await downloadM3u8([hls.url], btn);
              handled = true;
            }
            // No audio rendition (e.g. GIF): mp4 variant below is complete.
          }
          if (!handled) {
            const best = media.variants.filter((x) => x.content_type === "video/mp4").sort((a, b) => b.bitrate - a.bitrate)[0];
            if (!best) throw new Error("No downloadable format");
            saveBlob(await (await fetchOk(best.url)).blob());
          }
        } catch (err) {
          alert(isInvalidated(err) ? "Extension was just updated; refresh the page and retry" : "X video download failed (" + err.message + "). Open the post page and retry.");
        } finally {
          delete btn.dataset.busy;
          btn.textContent = "⬇ Download";
        }
        return;
      }
      if (btn.dataset.busy) return;
      btn.dataset.busy = "1";
      try {
        if (await siteAdapter(v, btn)) { btn.textContent = "⬇ Download"; return; }
      } catch (err) {
        btn.textContent = "⬇ Download";
        alert("Download failed (" + friendly(err).message + "). Play a few seconds and retry, ");
        return;
      } finally { delete btn.dataset.busy; }
      try { await genericDownload(v, btn); }
      catch (err) { btn.textContent = "⬇ Download"; alert("Download failed (" + friendly(err).message + "). "); }
    }, true);
    document.documentElement.appendChild(btn);
    place();
  }
  // One shared timer + scroll/resize listener for all buttons
  // (was: one interval and two listeners PER video).
  function placeAll() {
    for (const btn of buttons.values()) if (btn._vdPlace) btn._vdPlace();
    for (const entry of cardButtons.values()) entry.place();
    for (const entry of ttCardButtons.values()) entry.place();
    // Slide changed under a stationary pointer: swap image/video
    // buttons without waiting for the next pointerover.
    if (lastPointer) refreshImgHover(lastPointer.x, lastPointer.y);
  }
  // Vimeo carousel cards move under transforms; track them closely
  // so the fixed button never lags off the card.
  setInterval(placeAll, isVimeo ? 250 : 1000);
  window.addEventListener("scroll", placeAll, true);
  window.addEventListener("resize", placeAll);

  function scan() {
    // Dedupe: drop orphan buttons (previous injection / removed
    // videos); each live video keeps exactly one button.
    for (const [v, btn] of buttons) {
      // Recording button survives its <video> being replaced
      // (PK layout switch); place() pins it top-left (v59).
      if (!v.isConnected && !btn.dataset.vdRecording) {
        btn.remove(); buttons.delete(v);
        const cb = coverButtons.get(v);
        if (cb) { cb.remove(); coverButtons.delete(v); }
      }
    }
    const live = new Set(buttons.values());
    for (const cb of coverButtons.values()) live.add(cb);
    for (const entry of cardButtons.values()) {
      live.add(entry.btn);
      if (entry.imgBtn) live.add(entry.imgBtn);
    }
    for (const entry of ttCardButtons.values()) {
      live.add(entry.btn);
      live.add(entry.imgBtn);
    }
    document.querySelectorAll(
      ".vd-download-btn, .vd-vimeo-image-btn, .vd-tt-image-btn, .vd-tt-cover-btn")
      .forEach((b) => { if (!live.has(b)) b.remove(); });
    if (!isTikTokGridPage() && ttCardButtons.size) scanTikTokCards();
    if (isVimeo) {
      scanVimeoCards();
    } else if (isTikTokGridPage()) {
      // Grid cards: dual card buttons; also attach preview
      // videos so their per-video pair stays suppressed/owned.
      scanTikTokCards();
      document.querySelectorAll("video").forEach(attach);
    } else if (/(^|\.)reddit\.com$/.test(location.hostname)) {
      // <shreddit-player> shadow DOM: pierce it, and observe each
      // shadow root (document observer cannot see inside; the
      // player swaps in its <video> after load/play).
      collectVideos(document, observeShadowRoot).forEach(attach);
    } else {
      document.querySelectorAll("video").forEach(attach);
    }
    // Slide navigation mutates the DOM; re-place immediately so
    // buttons of slides that just became hidden vanish now, not
    // on the next 1s tick.
    placeAll();
  }
  // Coalesce mutation bursts: heavy feed pages mutate constantly;
  // an unthrottled full scan per mutation starves lazy loading.
  let scanTimer = null;
  const scheduleScan = () => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = null; scan(); }, isVimeo ? 100 : 300);
  };
  const observedShadowRoots = new WeakSet();
  function observeShadowRoot(root) {
    if (observedShadowRoots.has(root)) return;
    observedShadowRoots.add(root);
    new MutationObserver(scheduleScan).observe(root, { childList: true, subtree: true });
  }
  scan();
  new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
})();
