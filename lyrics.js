/**
 * Pure ES2023 helpers for extracting original-text timed lyrics and resolving the active line.
 */

const INLINE_TIMESTAMP_RE = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
const LINE_TIMESTAMP_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_TAG_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const PLACEHOLDER_LINE_RE = /^(?:(?:该|此)?歌曲?暂无歌词|暂无歌词|没有歌词|无歌词|暂不支持歌词|no\s+lyrics?|此歌曲为没有填词的纯音乐[,，\s]*请(?:您)?欣赏|纯音乐[,，\s]*(?:请(?:您)?欣赏|敬请欣赏)|纯音乐|instrumental)$/i;

/**
 * Strip inline enhanced-LRC timestamps and collapse control/whitespace characters.
 */
export function normalizeLineText(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(INLINE_TIMESTAMP_RE, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a stable identifier for comparing track objects across snapshots.
 */
export function trackKey(track) {
  if (!track || typeof track !== "object") return "";
  return `${track.source ?? ""}:${track.id ?? ""}:${track.name ?? ""}`;
}

function parseFractionMs(frac) {
  if (!frac) return 0;
  if (frac.length === 1) return Number(frac) * 100;
  if (frac.length === 2) return Number(frac) * 10;
  return Number(frac.slice(0, 3));
}

function finalizeTimedLines(rawLines) {
  if (!rawLines.length) return [];
  const indexed = rawLines.map((line, order) => ({ ...line, order }));
  indexed.sort((a, b) => (a.start - b.start) || (a.order - b.order));

  const deduped = [];
  for (const item of indexed) {
    const entry = item.end !== undefined
      ? { start: item.start, end: item.end, text: item.text }
      : { start: item.start, text: item.text };

    const last = deduped[deduped.length - 1];
    if (last && last.start === entry.start) {
      // Prefer the first non-empty original line at the same timestamp (drops same-timestamp translations).
      if (!last.text && entry.text) {
        deduped[deduped.length - 1] = entry;
      }
      continue;
    }
    deduped.push(entry);
  }
  return deduped;
}

/**
 * Parse raw LRC text into sorted, deduplicated `{ start, text }` entries.
 */
export function parseLrc(lrc) {
  if (typeof lrc !== "string" || !lrc.trim()) return [];

  const rawLines = [];
  let offsetMs = 0;

  for (const rawLine of lrc.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const offsetMatch = OFFSET_TAG_RE.exec(trimmed);
    if (offsetMatch) {
      const parsed = Number(offsetMatch[1]);
      if (Number.isFinite(parsed)) offsetMs = parsed;
      continue;
    }

    LINE_TIMESTAMP_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    while ((match = LINE_TIMESTAMP_RE.exec(rawLine)) !== null) {
      const min = Number(match[1]);
      const sec = Number(match[2]);
      if (!Number.isFinite(min) || !Number.isFinite(sec)) continue;
      const ms = min * 60000 + sec * 1000 + parseFractionMs(match[3]);
      timestamps.push(ms);
    }

    if (!timestamps.length) continue;

    // Strip all timestamp tags (and ignore non-timestamp metadata lines that only had [ti:...]).
    const text = normalizeLineText(rawLine.replace(LINE_TIMESTAMP_RE, ""));
    for (const rawStart of timestamps) {
      rawLines.push({
        start: Math.max(0, rawStart - offsetMs),
        text,
      });
    }
  }

  return finalizeTimedLines(rawLines);
}

/**
 * Return true when a normalized line is a known no-lyrics / instrumental placeholder.
 */
export function isPlaceholderLyricLine(text) {
  return PLACEHOLDER_LINE_RE.test(normalizeLineText(text));
}

/**
 * Return true when timed lines contain real lyrics rather than only empty or placeholder entries.
 */
export function hasUsableLyrics(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return false;
  const nonEmpty = lines.filter((line) => line && typeof line.text === "string" && line.text.length > 0);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.length <= 2 && nonEmpty.every((line) => isPlaceholderLyricLine(line.text))) {
    return false;
  }
  return true;
}

/**
 * Extract original-only timed lyric lines from a YesPlayMusic `Lyrics` payload.
 */
export function extractOriginalLines(lyrics) {
  if (!lyrics || typeof lyrics !== "object") return [];

  if (Array.isArray(lyrics.lines) && lyrics.lines.length > 0) {
    const mapped = [];
    for (const line of lyrics.lines) {
      if (!line || typeof line !== "object") continue;
      if (typeof line.start !== "number" || !Number.isFinite(line.start) || line.start < 0) {
        continue;
      }
      let rawText = typeof line.text === "string" ? line.text : "";
      if (!rawText && Array.isArray(line.words) && line.words.length > 0) {
        rawText = line.words.map((w) => (w && typeof w.text === "string" ? w.text : "")).join("");
      }
      const text = normalizeLineText(rawText);
      const entry = { start: line.start, text };
      if (typeof line.end === "number" && Number.isFinite(line.end) && line.end > line.start) {
        entry.end = line.end;
      }
      mapped.push(entry);
    }

    const finalized = finalizeTimedLines(mapped);
    if (hasUsableLyrics(finalized)) {
      return finalized;
    }
  }

  const parsed = parseLrc(lyrics.lrc);
  return hasUsableLyrics(parsed) ? parsed : [];
}

/**
 * Find the active lyric line text and the next transition timestamp in milliseconds.
 */
export function findActiveLine(lines, positionMs) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { text: "", nextChangeMs: null };
  }

  const pos = Math.max(0, Number(positionMs) || 0);
  if (pos < lines[0].start) {
    return { text: "", nextChangeMs: lines[0].start };
  }

  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].start <= pos) lo = mid;
    else hi = mid - 1;
  }

  const cur = lines[lo];
  const next = lines[lo + 1];
  const hasGapEnd =
    typeof cur.end === "number" &&
    cur.end > cur.start &&
    (!next || cur.end < next.start);

  if (hasGapEnd) {
    if (pos >= cur.end) {
      return { text: "", nextChangeMs: next ? next.start : null };
    }
    return { text: cur.text, nextChangeMs: cur.end };
  }

  return { text: cur.text, nextChangeMs: next ? next.start : null };
}
