// server.mjs
// VAST Inline Proxy/Resolver for OpenRTB video
// - Forwards OpenRTB JSON to Equativ SSB
// - Detects <Wrapper> in bid.adm, resolves to <InLine>, merges trackers, returns Inline in adm
// - Includes /unwrap?url=... to inline any VAST URL for debugging

import express from "express";
import { XMLParser, XMLBuilder } from "fast-xml-parser";

// ─────────────────────────────────────────────────────────────────────────────
// Env configuration
// ─────────────────────────────────────────────────────────────────────────────
const EQUATIV_BID_URL =
  process.env.EQUATIV_BID_URL ||
  "https://ssb-use1.smartadserver.com/api/bid?callerId=241";

const PORT = Number(process.env.PORT || 8080);
const MAX_DEPTH = Number(process.env.MAX_DEPTH || 8);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 2500);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60_000);
const DOWNSTREAM_UA =
  process.env.DOWNSTREAM_UA || "VAST-Resolver/1.0 (+https://example.com)";
const DEBUG = process.env.DEBUG === "1";

// ─────────────────────────────────────────────────────────────────────────────
// App & helpers
// ─────────────────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: "1mb" }));

function fetchWithTimeout(url, opts = {}, timeout = TIMEOUT_MS) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeout);
  return fetch(url, {
    ...opts,
    signal: controller.signal,
  }).finally(() => clearTimeout(t));
}

// XML parse/build
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
});
const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  cdataPropName: "#text", // keep CDATA-like content
});

// Tiny in-memory cache for resolved Inline VAST (keyed by vastid)
const cache = new Map(); // key -> { xml, exp }
function cacheGet(key) {
  const v = cache.get(key);
  if (!v) return null;
  if (v.exp < Date.now()) {
    cache.delete(key);
    return null;
  }
  return v.xml;
}
function cacheSet(key, xml, ttlMs = CACHE_TTL_MS) {
  cache.set(key, { xml, exp: Date.now() + ttlMs });
}

// ─────────────────────────────────────────────────────────────────────────────
// XML traversal utilities
// ─────────────────────────────────────────────────────────────────────────────
const toArr = (v) => (Array.isArray(v) ? v : v ? [v] : []);

function getAdNode(doc) {
  return doc?.VAST?.Ad?.[0] ?? doc?.VAST?.Ad;
}
function getInline(doc) {
  const ad = getAdNode(doc);
  return ad?.InLine?.[0] ?? ad?.InLine;
}
function getWrapper(doc) {
  const ad = getAdNode(doc);
  return ad?.Wrapper?.[0] ?? ad?.Wrapper;
}

function getVastAdTagUri(wrapperDoc) {
  const w = getWrapper(wrapperDoc);
  if (!w) return null;

  // Can be string, array, or object with CDATA in "#text"
  const raw = w.VASTAdTagURI;
  let uri = null;

  if (Array.isArray(raw)) uri = raw[0];
  else uri = raw;

  if (uri && typeof uri === "object" && uri["#text"]) {
    uri = uri["#text"];
  }

  if (typeof uri === "string") uri = uri.trim();
  return uri || null;
}

function mergeUnique(a = [], b = [], keyFn) {
  const out = [];
  const seen = new Set();
  for (const x of [...a, ...b]) {
    const k = keyFn(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

// Extract vastid=... for caching (adjust if your pattern differs)
function vastIdFromUrl(url) {
  try {
    return new URL(url).searchParams.get("vastid");
  } catch {
    return null;
  }
}

// Merge wrapper trackers into final inline (Errors/Impressions/Tracking/OMID/Viewable/ClickTracking)
function mergeWrapperIntoInline(wrapperDoc, inlineDoc) {
  const adI = getInline(inlineDoc);
  const adW = getWrapper(wrapperDoc);
  if (!adI || !adW) return inlineDoc;

  // 1) Error + Impression (union, de-dupe)
  adI.Error = mergeUnique(
    toArr(adW.Error),
    toArr(adI.Error),
    (x) => (typeof x === "string" ? x : x?.["#text"] || JSON.stringify(x))
  );
  adI.Impression = mergeUnique(
    toArr(adW.Impression),
    toArr(adI.Impression),
    (x) => (typeof x === "string" ? x : x?.["#text"] || JSON.stringify(x))
  );

  // 2) Linear.TrackingEvents (union by event+url)
  const iLin =
    adI.Creatives?.[0]?.Creative?.[0]?.Linear?.[0] ??
    adI.Creatives?.Creative?.Linear;
  const wLin =
    adW.Creatives?.[0]?.Creative?.[0]?.Linear?.[0] ??
    adW.Creatives?.Creative?.Linear;

  const iTrk = iLin?.TrackingEvents?.[0]?.Tracking || [];
  const wTrk = wLin?.TrackingEvents?.[0]?.Tracking || [];
  const mergedTrk = mergeUnique(
    wTrk,
    iTrk,
    (t) => `${t?.event}|${t?.["#text"] || t}`
  );
  if (iLin) iLin.TrackingEvents = [{ Tracking: mergedTrk }];

  // 3) AdVerifications (VAST 4)
  const wVer = adW.AdVerifications?.[0]?.Verification || [];
  const iVer = adI.AdVerifications?.[0]?.Verification || [];
  const ver = mergeUnique(wVer, iVer, (v) => JSON.stringify(v));
  if (ver.length) adI.AdVerifications = [{ Verification: ver }];

  // 4) ViewableImpression (VAST 4)
  const iVI = adI.ViewableImpression?.[0] || {};
  const wVI = adW.ViewableImpression?.[0] || {};
  const iVC = iVI.Viewable || [];
  const wVC = wVI.Viewable || [];
  const iNV = iVI.NotViewable || [];
  const wNV = wVI.NotViewable || [];
  const iVU = iVI.ViewUndetermined || [];
  const wVU = wVI.ViewUndetermined || [];

  const hasVI =
    iVC.length || wVC.length || iNV.length || wNV.length || iVU.length || wVU.length;
  if (hasVI) {
    adI.ViewableImpression = [
      {
        Viewable: mergeUnique(wVC, iVC, (x) => x?.["#text"] || x),
        NotViewable: mergeUnique(wNV, iNV, (x) => x?.["#text"] || x),
        ViewUndetermined: mergeUnique(wVU, iVU, (x) => x?.["#text"] || x),
      },
    ];
  }

  // 5) VideoClicks.ClickTracking
  const iClicks =
    adI.Creatives?.[0]?.Creative?.[0]?.Linear?.[0]?.VideoClicks?.[0]
      ?.ClickTracking || [];
  const wClicks =
    adW.Creatives?.[0]?.Creative?.[0]?.Linear?.[0]?.VideoClicks?.[0]
      ?.ClickTracking || [];
  const mergedClicks = mergeUnique(wClicks, iClicks, (c) => c?.["#text"] || c);
  if (iLin) {
    const vc = iLin.VideoClicks?.[0] || {};
    iLin.VideoClicks = [{ ClickTracking: mergedClicks, ...vc }];
  }

  return inlineDoc;
}

// Resolve wrapper chain to Inline, with cache + meta (depth/cache status)
async function resolveToInlineWithMeta(url) {
  let depth = 0;
  let cached = "miss";

  const cacheKey = vastIdFromUrl(url);
  if (cacheKey) {
    const hit = cacheGet(cacheKey);
    if (hit) {
      if (DEBUG) console.log("cache HIT for vastid:", cacheKey);
      return { xml: hit, depth, cached: "hit" };
    }
  }

  const wrappers = [];
  let text = await (
    await fetchWithTimeout(url, {
      headers: {
        "User-Agent": DOWNSTREAM_UA,
        Accept: "application/xml,text/xml,*/*",
      },
    })
  ).text();
  let doc = parser.parse(text);

  while (depth < MAX_DEPTH) {
    const isInline = Boolean(getInline(doc));
    if (isInline) break;
    const w = getWrapper(doc);
    if (!w) throw new Error("VAST has neither <Wrapper> nor <InLine>.");

    const next = getVastAdTagUri(doc);
    if (!next) throw new Error("Wrapper missing <VASTAdTagURI>.");

    wrappers.push(doc);
    depth++;
    if (DEBUG) console.log(`unwrap depth ${depth}:`, next);

    const resp = await fetchWithTimeout(next, {
      headers: {
        "User-Agent": DOWNSTREAM_UA,
        Accept: "application/xml,text/xml,*/*",
      },
    });
    text = await resp.text();
    doc = parser.parse(text);
  }

  // Merge outermost→innermost into final Inline
  for (const w of wrappers.reverse()) {
    doc = mergeWrapperIntoInline(w, doc);
  }

  const xml = builder.build(doc);

  if (cacheKey) {
    cacheSet(cacheKey, xml, CACHE_TTL_MS);
    if (DEBUG) console.log("cache SET for vastid:", cacheKey);
  }
  return { xml, depth, cached };
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────
app.get("/_health", (_req, res) => res.send("ok"));

// Debug endpoint: paste any VAST URL and get a fully inlined VAST back
app.get("/unwrap", async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).send("missing ?url=");
    const { xml, depth, cached } = await resolveToInlineWithMeta(url);
    res.set("Content-Type", "application/xml");
    res.set("X-Unwrap-Depth", String(depth));
    res.set("X-Unwrap-Cache", cached);
    return res.send(xml);
  } catch (e) {
    if (DEBUG) console.error("unwrap GET failed:", e);
    return res.status(500).send(String(e));
  }
});

// Main proxy: forward OpenRTB to Equativ, inline VAST in adm where possible
app.post("/openrtb2", async (req, res) => {
  let replacedAny = false;
  let maxDepth = 0;
  let anyCacheHit = false;

  try {
    // 1) Forward to Equativ SSB
    const upstream = await fetchWithTimeout(EQUATIV_BID_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body),
    });

    // 2) Read JSON bid response
    // If upstream returned non-200 (e.g., 204), pass through no-content
    if (!upstream.ok) {
      if (DEBUG) console.warn("Upstream non-OK:", upstream.status);
      return res.status(204).end();
    }
    const bidResp = await upstream.json();

    // 3) Replace adm wrappers with Inline where possible
    for (const sb of bidResp.seatbid ?? []) {
      for (const bid of sb.bid ?? []) {
        const adm = bid.adm;
        if (typeof adm === "string" && adm.includes("<Wrapper")) {
          try {
            const doc = parser.parse(adm);
            const next = getVastAdTagUri(doc);
            if (next) {
              const { xml, depth, cached } = await resolveToInlineWithMeta(next);
              bid.adm = xml; // replace with Inline VAST
              replacedAny = true;
              maxDepth = Math.max(maxDepth, depth);
              if (cached === "hit") anyCacheHit = true;
              if (DEBUG) console.log("adm replaced with Inline (depth:", depth, ")");
            }
          } catch (e) {
            if (DEBUG) console.warn("unwrap failed:", e?.message || e);
            // leave original adm as a safe fallback
          }
        }
      }
    }

    // 4) Response headers for observability
    res.set("X-Unwrap", replacedAny ? "inline" : "passthrough");
    res.set("X-Unwrap-Depth", String(maxDepth));
    res.set("X-Unwrap-Cache", anyCacheHit ? "hit" : "miss");

    return res.json(bidResp);
  } catch (err) {
    if (DEBUG) console.error("Proxy error:", err);
    // Transparent fallback
    return res.status(204).end();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`VAST proxy listening on http://localhost:${PORT}`);
  console.log(`Upstream: ${EQUATIV_BID_URL}`);
  console.log(
    `Depth=${MAX_DEPTH} Timeout=${TIMEOUT_MS}ms CacheTTL=${CACHE_TTL_MS}ms DEBUG=${DEBUG ? "on" : "off"}`
  );
});
