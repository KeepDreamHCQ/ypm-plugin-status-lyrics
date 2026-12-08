import { hasUsableLyrics, parseLrc } from "./lyrics.js";

const PLACEHOLDER_ARTISTS = new Set([
  "",
  "未知歌手",
  "未知艺术家",
  "未知",
  "unknown",
  "unknown artist",
  "various artists",
  "various",
  "null",
  "none",
  "n/a",
  "va",
]);

const PLACEHOLDER_ALBUMS = new Set([
  "",
  "未知专辑",
  "未知",
  "unknown",
  "unknown album",
  "null",
  "none",
]);

const AUDIO_EXT_RE = /\.(?:mp3|flac|wav|m4a|aac|ogg|opus|ape|alac|wma|ncm|qmc0|qmcflac|mflac|kgm)$/i;
const LEADING_TRACK_NO_RE = /^\s*\d{1,3}\s*[-._、)\]]\s*/;
const TRAILING_RIP_MARKER_RE = /\s*[-_]\s*(?:MMM|SQ|HQ|FLAC|MP3|WAV|320K|128K|Hi-?Res|无损|高清|高音质)\s*$/i;
const NOISE_BRACKET_RE = /\s*(?:\[(?:FLAC|MP3|WAV|APE|ALAC|SQ|HQ|Hi-?Res|320K|128K|无损|高清|高音质|官方版|Official[^[\]]*)\]|【(?:无损|高清|高音质|官方版|MV版|完整版|纯享版|Live[^【】]*)】|\((?:Official\s*(?:Music\s*)?(?:Video|Audio|MV|Lyric\s*Video)|官方(?:MV|版)|无损|高清|高音质)\))/gi;
const VERSION_SUFFIX_RE = /\s*(?:mv版|官方版|完整版|纯享版|无损版?|高清版?|高音质)\s*$/i;
const BRACKETED_RE = /\s*(?:\([^()]*\)|（[^（）]*）|\[[^[\]]*\]|【[^【】]*】)/g;
const STRIP_PUNCT_RE = /[\s\-–—_.,!?;:'"()\[\]{}（）【】《》「」『』·•、，。！？：；～~\/\\|&+]+/g;
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

const MIN_ACCEPT_SCORE = 60;
const SOURCE_TIE_BREAKER = { lrclib: 4, kugou: 3, netease: 2 };

/**
 * Decode UTF-8 bytes encoded as Base64 (safe for QuickJS-ng and Node.js) and strip BOM.
 */
export function decodeBase64Utf8(b64) {
  const cleaned = String(b64 || "").replace(/\s+/g, "");
  if (!cleaned) return "";
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}

/**
 * Strip bracketed annotations when doing so leaves non-empty text.
 */
export function stripBracketed(text) {
  if (typeof text !== "string") return "";
  const stripped = text.replace(BRACKETED_RE, " ").replace(/\s+/g, " ").trim();
  return stripped || text.trim();
}

/**
 * Normalize text for fuzzy title/artist comparisons.
 */
export function normalizeForMatch(text) {
  if (typeof text !== "string") return "";
  return text.toLowerCase().replace(STRIP_PUNCT_RE, "");
}

function stripVersionSuffix(text) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  const stripped = trimmed.replace(VERSION_SUFFIX_RE, "").trim();
  return stripped || trimmed;
}

function cleanTrackName(rawName) {
  let s = String(rawName || "").trim();
  s = s.replace(AUDIO_EXT_RE, "").trim();
  s = s.replace(LEADING_TRACK_NO_RE, "").trim();
  s = s.replace(NOISE_BRACKET_RE, " ").replace(/\s+/g, " ").trim();
  // Loop trailing rip tags in case multiple markers appear (e.g. "Song-MMM-HQ").
  for (let i = 0; i < 3; i++) {
    const next = s.replace(TRAILING_RIP_MARKER_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Extract structured query hints (title, artist, album, duration, swappable hyphen pair) from a Track.
 */
export function extractTrackQuery(track, fallbackDurationMs = 0) {
  if (!track || typeof track !== "object") return null;

  const realArtists = [];
  if (Array.isArray(track.artists)) {
    for (const entry of track.artists) {
      const name = typeof entry === "string" ? entry.trim() : String(entry?.name || "").trim();
      if (!PLACEHOLDER_ARTISTS.has(name.toLowerCase())) {
        realArtists.push(name);
      }
    }
  }

  let artist = realArtists[0] || "";
  const rawAlbum = String(track.album?.name || "").trim();
  const album = PLACEHOLDER_ALBUMS.has(rawAlbum.toLowerCase()) ? "" : rawAlbum;

  const trackDur = Number(track.duration);
  const fbDur = Number(fallbackDurationMs);
  const durationMs = Number.isFinite(trackDur) && trackDur > 0
    ? Math.round(trackDur)
    : (Number.isFinite(fbDur) && fbDur > 0 ? Math.round(fbDur) : 0);

  const cleanedName = cleanTrackName(track.name);
  if (!cleanedName) return null;

  let title = stripVersionSuffix(cleanedName);
  const rawTitle = cleanedName;
  let swappablePair = null;

  if (!artist) {
    const parts = cleanedName.split(/\s*[-–—]\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2) {
      const a = stripVersionSuffix(parts[0]) || parts[0];
      const b = stripVersionSuffix(parts[1]) || parts[1];
      if (a && b) {
        swappablePair = [a, b];
        artist = a;
        title = b;
      }
    }
  }

  if (!title && !rawTitle) return null;
  return {
    title,
    rawTitle,
    artist,
    album,
    durationMs,
    swappablePair,
  };
}

function bigrams(str) {
  if (str.length < 2) return [str];
  const out = [];
  for (let i = 0; i < str.length - 1; i++) {
    out.push(str.slice(i, i + 2));
  }
  return out;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map();
  for (const bg of bigrams(a)) {
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (const bg of bigrams(b)) {
    const c = counts.get(bg) || 0;
    if (c > 0) {
      overlap++;
      counts.set(bg, c - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function scoreTitlePair(qTitle, cTitle) {
  const variantsQ = [normalizeForMatch(qTitle), normalizeForMatch(stripBracketed(qTitle))].filter(Boolean);
  const variantsC = [normalizeForMatch(cTitle), normalizeForMatch(stripBracketed(cTitle))].filter(Boolean);
  if (!variantsQ.length || !variantsC.length) return -Infinity;

  let best = -Infinity;
  for (const q of variantsQ) {
    for (const c of variantsC) {
      if (q === c) {
        // Slightly prefer exact raw match (including bracketed Live/Remix tags) over stripped match.
        const rawExact = q === variantsQ[0] && c === variantsC[0];
        best = Math.max(best, rawExact ? 105 : 95);
        continue;
      }
      const shorter = q.length <= c.length ? q : c;
      const longer = q.length <= c.length ? c : q;
      const ratio = shorter.length / longer.length;
      if (
        longer.includes(shorter) &&
        (shorter.length >= 2 || (CJK_RE.test(shorter) && ratio >= 0.45))
      ) {
        best = Math.max(best, 70);
        continue;
      }
      const sim = diceSimilarity(q, c);
      if (sim >= 0.6) {
        best = Math.max(best, 50 + Math.round((sim - 0.6) * 40));
      }
    }
  }
  return best;
}

function scoreArtistPair(qArtist, cArtist) {
  const q = normalizeForMatch(stripBracketed(qArtist));
  const c = normalizeForMatch(stripBracketed(cArtist));
  if (!q || !c) return 0;
  if (q === c) return 45;
  const shorter = q.length <= c.length ? q : c;
  const longer = q.length <= c.length ? c : q;
  if (longer.includes(shorter) && shorter.length >= 2) return 30;
  const sim = diceSimilarity(q, c);
  if (sim >= 0.5) return 15;
  return -35;
}

/**
 * Score a candidate lyrics record against extracted track query hints.
 * Returns `-Infinity` if the candidate fails title or duration safety gates.
 */
export function scoreCandidate(query, candidate) {
  if (!query || !candidate) return -Infinity;

  const orientations = [];
  if (Array.isArray(query.swappablePair) && query.swappablePair.length === 2) {
    const [a, b] = query.swappablePair;
    orientations.push({ title: b, artist: a });
    orientations.push({ title: a, artist: b });
    orientations.push({ title: query.rawTitle, artist: "" });
  } else {
    orientations.push({ title: query.title, artist: query.artist || "" });
    if (query.rawTitle && query.rawTitle !== query.title) {
      orientations.push({ title: query.rawTitle, artist: query.artist || "" });
    }
  }

  let best = -Infinity;
  const cDur = Number(candidate.durationMs) || 0;
  const qDur = Number(query.durationMs) || 0;

  for (const ori of orientations) {
    const titleScore = scoreTitlePair(ori.title, candidate.title || "");
    if (!Number.isFinite(titleScore)) continue;

    let total = titleScore;
    total += scoreArtistPair(ori.artist, candidate.artist || "");

    if (qDur > 0 && cDur > 0) {
      const diff = Math.abs(qDur - cDur);
      if (diff <= 2000) total += 55;
      else if (diff <= 4000) total += 40;
      else if (diff <= 8000) total += 20;
      else if (diff <= 15000) total += 0;
      else if (diff <= 25000) total -= 25;
      else if (!ori.artist) continue;
      else total -= 45;
    }

    total += SOURCE_TIE_BREAKER[candidate.source] || 0;
    if (total > best) best = total;
  }

  return best;
}

function createRequestSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  if (externalSignal?.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener?.("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.("abort", onAbort);
    },
  };
}

async function fetchJson(fetchImpl, url, headers, externalSignal, timeoutMs) {
  if (externalSignal?.aborted) {
    throw new Error("aborted");
  }
  const { signal, cleanup } = createRequestSignal(externalSignal, timeoutMs);
  try {
    const res = await fetchImpl(url, { headers, signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    cleanup();
  }
}

async function searchLrclib(query, fetchImpl, externalSignal, timeoutMs) {
  const q = query.swappablePair
    ? `${query.swappablePair[0]} ${query.swappablePair[1]}`
    : (query.artist ? `${query.artist} ${query.title}` : query.title);
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
  const rows = await fetchJson(
    fetchImpl,
    url,
    { "User-Agent": "YesPlayMusic-StatusBar-Lyrics/0.2.0" },
    externalSignal,
    timeoutMs,
  );
  if (!Array.isArray(rows)) return [];

  const out = [];
  for (const item of rows) {
    if (!item || item.instrumental || typeof item.syncedLyrics !== "string" || !item.syncedLyrics.trim()) {
      continue;
    }
    const durSec = Number(item.duration);
    out.push({
      source: "lrclib",
      title: String(item.trackName || ""),
      artist: String(item.artistName || ""),
      durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0,
      lrc: item.syncedLyrics,
    });
  }
  return out;
}

async function searchKugouPair(artist, title, durationMs, fetchImpl, externalSignal, timeoutMs) {
  const kw = `${artist}-${title}`;
  let url = `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=${encodeURIComponent(kw)}`;
  if (durationMs > 0) url += `&duration=${durationMs}`;
  const data = await fetchJson(fetchImpl, url, {}, externalSignal, timeoutMs);
  const cands = Array.isArray(data?.candidates) ? data.candidates : [];
  return cands.map((c) => ({
    source: "kugou",
    title: String(c?.song || ""),
    artist: String(c?.singer || ""),
    durationMs: Number(c?.duration) || 0,
    fetchLrc: async () => {
      if (!c?.id || !c?.accesskey) return "";
      const dlUrl = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(String(c.id))}&accesskey=${encodeURIComponent(String(c.accesskey))}&fmt=lrc&charset=utf8`;
      const dl = await fetchJson(fetchImpl, dlUrl, {}, externalSignal, timeoutMs);
      return decodeBase64Utf8(dl?.content || "");
    },
  }));
}

async function searchKugou(query, fetchImpl, externalSignal, timeoutMs) {
  if (!query.artist && !query.swappablePair) {
    return { skipped: true, candidates: [] };
  }
  if (query.swappablePair) {
    const [a, b] = query.swappablePair;
    let cands = await searchKugouPair(a, b, query.durationMs, fetchImpl, externalSignal, timeoutMs);
    if (cands.length === 0 && !externalSignal?.aborted && a !== b) {
      cands = await searchKugouPair(b, a, query.durationMs, fetchImpl, externalSignal, timeoutMs);
    }
    return { skipped: false, candidates: cands };
  }
  const cands = await searchKugouPair(query.artist, query.title, query.durationMs, fetchImpl, externalSignal, timeoutMs);
  return { skipped: false, candidates: cands };
}

async function searchNetease(query, fetchImpl, externalSignal, timeoutMs) {
  const kw = query.swappablePair
    ? `${query.swappablePair[0]} ${query.swappablePair[1]}`
    : (query.artist ? `${query.title} ${query.artist}` : query.title);
  const headers = {
    "User-Agent": "Mozilla/5.0",
    "Referer": "https://music.163.com/",
  };
  const searchUrl = `https://music.163.com/api/search/get?s=${encodeURIComponent(kw)}&type=1&limit=6`;
  const data = await fetchJson(fetchImpl, searchUrl, headers, externalSignal, timeoutMs);
  const songs = Array.isArray(data?.result?.songs) ? data.result.songs : [];

  return songs.map((s) => ({
    source: "netease",
    title: String(s?.name || ""),
    artist: Array.isArray(s?.artists)
      ? s.artists.map((a) => String(a?.name || "").trim()).filter(Boolean).join("/")
      : "",
    durationMs: Number(s?.duration) || 0,
    fetchLrc: async () => {
      if (!s?.id) return "";
      const lrcUrl = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(String(s.id))}&lv=1&tv=-1`;
      const ld = await fetchJson(fetchImpl, lrcUrl, headers, externalSignal, timeoutMs);
      return String(ld?.lrc?.lyric || "");
    },
  }));
}

/**
 * Concurrently query LRCLIB, Kugou, and NetEase for timed original lyrics matching `track`.
 */
export async function resolveLyricsForTrack(track, options = {}) {
  const {
    fallbackDurationMs = 0,
    signal = null,
    timeoutMs = 4000,
    fetchImpl = globalThis.fetch,
  } = options;

  const query = extractTrackQuery(track, fallbackDurationMs);
  if (!query || typeof fetchImpl !== "function") {
    return { hit: null, allFailed: false, aborted: false, candidateCount: 0, errors: [] };
  }
  if (signal?.aborted) {
    return { hit: null, allFailed: false, aborted: true, candidateCount: 0, errors: [] };
  }

  const [lrclibRes, kugouRes, neteaseRes] = await Promise.allSettled([
    searchLrclib(query, fetchImpl, signal, timeoutMs),
    searchKugou(query, fetchImpl, signal, timeoutMs),
    searchNetease(query, fetchImpl, signal, timeoutMs),
  ]);

  let succeededProviders = 0;
  const candidates = [];
  const errors = [];

  if (lrclibRes.status === "fulfilled") {
    succeededProviders++;
    candidates.push(...lrclibRes.value);
  } else {
    errors.push(`lrclib: ${lrclibRes.reason?.message || String(lrclibRes.reason)}`);
  }

  if (kugouRes.status === "fulfilled") {
    if (!kugouRes.value.skipped) succeededProviders++;
    candidates.push(...kugouRes.value.candidates);
  } else {
    errors.push(`kugou: ${kugouRes.reason?.message || String(kugouRes.reason)}`);
  }

  if (neteaseRes.status === "fulfilled") {
    succeededProviders++;
    candidates.push(...neteaseRes.value);
  } else {
    errors.push(`netease: ${neteaseRes.reason?.message || String(neteaseRes.reason)}`);
  }

  const ranked = [];
  for (const cand of candidates) {
    const score = scoreCandidate(query, cand);
    if (score >= MIN_ACCEPT_SCORE) {
      ranked.push({ cand, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);

  for (const { cand } of ranked.slice(0, 4)) {
    if (signal?.aborted) break;
    let lrc = "";
    try {
      lrc = typeof cand.lrc === "string" ? cand.lrc : await cand.fetchLrc();
    } catch (err) {
      errors.push(`${cand.source}-dl: ${err?.message || String(err)}`);
      continue;
    }
    const lines = parseLrc(lrc);
    if (hasUsableLyrics(lines)) {
      return {
        hit: {
          lrc,
          lines,
          source: cand.source,
          title: cand.title,
          artist: cand.artist,
        },
        allFailed: false,
        aborted: false,
        candidateCount: ranked.length,
        errors,
      };
    }
  }

  return {
    hit: null,
    allFailed: succeededProviders === 0,
    aborted: Boolean(signal?.aborted),
    candidateCount: ranked.length,
    errors,
  };
}
