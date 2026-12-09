import { extractOriginalLines, findActiveLine, hasUsableLyrics, normalizeLineText, parseLrc, trackKey } from "./lyrics.js";
import { resolveLyricsForTrack } from "./resolver.js";
import { sendMcpPlaybackControl } from "./control.js";

const ARCH_MAP = { arm64: "arm64", amd64: "amd64", x64: "amd64", x86_64: "amd64" };
const RESYNC_MS = 15000;
const SPAWN_RETRY_MS = 3000;
const CACHE_KEY = "fallbackLyricsCacheV1";
const CACHE_MAX = 200;
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
const LOADING_RETRY_MS = 1500;
const MAX_LOADING_RETRIES = 3;

let playerState = { track: null, playing: false, position: 0, duration: 0, updatedAt: 0 };
let lyricsTrackKey = "";
let lines = [];
let helper = null;
let lastSentPayload = null;
let nextTimer = null;
let resyncTimer = null;
let loadingRetryTimer = null;
let loadingRetryCount = 0;
let stateSeq = 0;
let lyricsSeq = 0;
let lastSpawnAttempt = 0;
let permissionHintShown = false;
let controlHintShown = false;
let mcpAuthHintShown = false;
let mcpReadOnlyHintShown = false;
let unsupportedPlatformLogged = false;
let activeSearchController = null;
let chmodDone = false;
let chmodPromise = null;
let controlRefreshTimer = null;

function resolveHelperBin(h) {
  if (!h || h.platform !== "darwin") return null;
  const arch = ARCH_MAP[h.arch];
  return arch ? `bin/darwin-${arch}/statusbar-lyrics` : null;
}

function getHost() {
  return globalThis.host;
}

function clearNextTimer() {
  if (nextTimer !== null) {
    clearTimeout(nextTimer);
    nextTimer = null;
  }
}

function stopResyncTimer() {
  if (resyncTimer !== null) {
    clearInterval(resyncTimer);
    resyncTimer = null;
  }
}

function clearLoadingRetry(resetCount = true) {
  if (loadingRetryTimer !== null) {
    clearTimeout(loadingRetryTimer);
    loadingRetryTimer = null;
  }
  if (resetCount) {
    loadingRetryCount = 0;
  }
}

function clearControlRefreshTimer() {
  if (controlRefreshTimer !== null) {
    clearTimeout(controlRefreshTimer);
    controlRefreshTimer = null;
  }
}

function extractCoverUrl(track) {
  const raw = track?.album?.imageUrl ?? track?.imageUrl ?? "";
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n]+/g, "").trim();
}

function formatTrackMeta(track) {
  const hasTrack = Boolean(trackKey(track));
  if (!hasTrack) {
    return { hasTrack: false, title: "", artist: "", coverUrl: "" };
  }
  const title = normalizeLineText(track?.name || "");
  const artist = Array.isArray(track?.artists)
    ? track.artists.map((a) => normalizeLineText(a?.name || "")).filter(Boolean).join(", ")
    : "";
  const coverUrl = extractCoverUrl(track);
  return { hasTrack: true, title, artist, coverUrl };
}

async function handlePlaybackControlAction(proc, action) {
  const h = getHost();
  let port = "";
  let token = "";
  try {
    port = h?.setting?.("mcpPort") || "";
    token = h?.setting?.("mcpToken") || "";
  } catch {}

  const res = await sendMcpPlaybackControl(action, { port, token });
  if (res.ok) {
    controlHintShown = false;
    mcpAuthHintShown = false;
    mcpReadOnlyHintShown = false;
    clearControlRefreshTimer();
    controlRefreshTimer = setTimeout(() => {
      controlRefreshTimer = null;
      refreshState().catch(() => {});
    }, 120);
    return;
  }

  if (res.reason === "unauthorized") {
    if (!mcpAuthHintShown) {
      mcpAuthHintShown = true;
      try {
        h?.ui?.toast?.("本地 MCP 需要身份验证，请在插件设置中填写 MCP Token");
      } catch {}
      console.warn("statusbar-lyrics MCP unauthorized:", res.status);
    }
    return;
  }

  if (res.reason === "readonly") {
    if (!mcpReadOnlyHintShown) {
      mcpReadOnlyHintShown = true;
      try {
        h?.ui?.toast?.("YesPlayMusic MCP 当前为只读模式，关闭只读后即可控制播放");
      } catch {}
      console.warn("statusbar-lyrics MCP readonly:", res.message || "");
    }
    return;
  }

  if (helper === proc) {
    try {
      proc.write(JSON.stringify({ fallbackControl: action }) + "\n");
    } catch (e) {
      console.warn("statusbar-lyrics fallbackControl write failed:", e);
    }
  }
}

function handleHelperMessage(proc, msg) {
  if (!msg || typeof msg !== "object") return;
  const h = getHost();
  if (msg.controlError === "need_setup") {
    if (!controlHintShown) {
      controlHintShown = true;
      try {
        h?.ui?.toast?.("请开启 YesPlayMusic「设置 → MCP」本地服务，或为状态栏歌词授予系统辅助功能权限");
      } catch {}
      console.warn("statusbar-lyrics control needs MCP or Accessibility setup");
    }
    return;
  }

  if (typeof msg.action === "string") {
    handlePlaybackControlAction(proc, msg.action).catch((e) => {
      console.warn("statusbar-lyrics control failed:", e);
    });
  }
}

function startHelperReader(proc) {
  if (typeof proc?.readLine !== "function") return;
  (async () => {
    while (helper === proc) {
      let line;
      try {
        line = await proc.readLine();
      } catch {
        break;
      }
      if (line === null || line === undefined || helper !== proc) break;
      const trimmed = String(line).trim();
      if (!trimmed) continue;
      let msg = null;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      handleHelperMessage(proc, msg);
    }
  })().catch(() => {});
}

function ensureHelper(text) {
  const h = getHost();
  if (!h) return null;

  const binPath = resolveHelperBin(h);
  if (!binPath) {
    if (!unsupportedPlatformLogged) {
      unsupportedPlatformLogged = true;
      console.warn(`statusbar-lyrics: unsupported platform ${h.platform}/${h.arch}`);
    }
    return null;
  }

  if (helper) return helper;
  // Do not spawn the status bar helper just to clear an already-hidden display.
  if (text === "") return null;

  const now = Date.now();
  if (now - lastSpawnAttempt < SPAWN_RETRY_MS) return null;
  lastSpawnAttempt = now;

  try {
    const args = h.pid ? ["--parent-pid", String(h.pid)] : [];
    const proc = h.spawn(binPath, args);
    helper = proc;
    lastSentPayload = null;
    permissionHintShown = false;
    startHelperReader(proc);

    proc.wait().then(
      (code) => {
        if (helper === proc) {
          helper = null;
          lastSentPayload = null;
        }
        if (code !== 0) {
          let stderr = "";
          try {
            stderr = proc.errorOutput();
          } catch {}
          console.warn("statusbar-lyrics helper exited:", code, stderr);
        }
      },
      () => {
        if (helper === proc) {
          helper = null;
          lastSentPayload = null;
        }
      },
    );
    return proc;
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    if (/not allowed|in Settings|process permission/i.test(msg)) {
      if (!permissionHintShown) {
        permissionHintShown = true;
        try {
          h.ui?.toast?.("请在插件设置中开启「允许运行本机程序」");
        } catch {}
        console.warn("statusbar-lyrics spawn blocked by permission:", msg);
      }
    } else if (!chmodDone && !chmodPromise && h.dir) {
      try {
        // ZIP-installed plugins lose executable bits on macOS; restore +x once for our helper binary.
        const ch = h.spawn("/bin/chmod", ["u+x", `${h.dir}/${binPath}`]);
        chmodPromise = Promise.resolve(ch.wait()).then(
          (code) => {
            chmodPromise = null;
            if (code === 0) {
              chmodDone = true;
              lastSpawnAttempt = 0;
              syncDisplay();
            } else {
              console.warn("statusbar-lyrics chmod exited:", code);
            }
          },
          (err) => {
            chmodPromise = null;
            console.warn("statusbar-lyrics chmod wait failed:", err);
          },
        );
      } catch (chmodErr) {
        chmodPromise = null;
        console.warn("statusbar-lyrics chmod failed:", chmodErr);
      }
    } else {
      console.warn("statusbar-lyrics spawn failed:", msg);
    }
    return null;
  }
}

function sendText(text) {
  const normalized = typeof text === "string" ? text : "";
  const meta = formatTrackMeta(playerState.track);
  const serialized = JSON.stringify({
    text: normalized,
    title: meta.title,
    artist: meta.artist,
    playing: Boolean(playerState.playing && meta.hasTrack),
    hasTrack: meta.hasTrack,
    coverUrl: meta.coverUrl,
  });

  if (serialized === lastSentPayload && (helper || normalized === "")) return;

  const proc = ensureHelper(normalized);
  if (!proc) {
    if (normalized === "") lastSentPayload = serialized;
    return;
  }

  try {
    proc.write(serialized + "\n");
    lastSentPayload = serialized;
  } catch {
    if (helper === proc) helper = null;
    lastSentPayload = null;
  }
}

function syncDisplay() {
  clearNextTimer();
  const currentKey = trackKey(playerState.track);
  if (!currentKey || currentKey !== lyricsTrackKey || lines.length === 0) {
    sendText("");
    if (!playerState.playing || !currentKey) stopResyncTimer();
    return;
  }

  const pos = playerState.playing
    ? playerState.position + Math.max(0, Date.now() - playerState.updatedAt)
    : playerState.position;
  const { text, nextChangeMs } = findActiveLine(lines, pos);
  sendText(text);

  if (!playerState.playing) {
    stopResyncTimer();
    return;
  }

  if (nextChangeMs !== null) {
    const delay = Math.max(25, Math.min(nextChangeMs - pos + 15, 60000));
    nextTimer = setTimeout(syncDisplay, delay);
  }
}

function updateResyncTimer() {
  if (playerState.playing && playerState.track) {
    if (resyncTimer === null) {
      resyncTimer = setInterval(() => {
        refreshState().catch((e) => console.warn("statusbar-lyrics resync failed:", e));
      }, RESYNC_MS);
    }
  } else {
    stopResyncTimer();
  }
}

function abortActiveSearch() {
  if (activeSearchController) {
    try {
      activeSearchController.abort();
    } catch {}
    activeSearchController = null;
  }
}

function readCacheMap() {
  const h = getHost();
  if (!h?.storage?.get) return {};
  try {
    const raw = h.storage.get(CACHE_KEY);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  } catch {
    return {};
  }
}

function getCachedFallback(key) {
  const map = readCacheMap();
  const entry = map[key];
  if (!entry || typeof entry !== "object") return null;

  if (typeof entry.lrc === "string" && entry.lrc.trim()) {
    const parsed = parseLrc(entry.lrc);
    if (hasUsableLyrics(parsed)) {
      return { hit: true, lines: parsed };
    }
  }

  if (entry.miss && Date.now() - Number(entry.updatedAt || 0) < MISS_TTL_MS) {
    return { hit: false, cachedMiss: true };
  }

  return null;
}

function saveCachedFallback(key, value) {
  const h = getHost();
  if (!h?.storage?.set) return;
  try {
    const map = readCacheMap();
    delete map[key];
    map[key] = value;

    const keys = Object.keys(map);
    while (keys.length > CACHE_MAX) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete map[oldest];
    }

    h.storage.set(CACHE_KEY, map);
  } catch (e) {
    console.warn("statusbar-lyrics cache write failed:", e);
  }
}

async function triggerFallbackSearch(track, key, seq) {
  const controller = new AbortController();
  activeSearchController = controller;
  const fallbackDurationMs = trackKey(playerState.track) === key ? playerState.duration : 0;
  console.info(
    "statusbar-lyrics fallback start:",
    track?.name || "",
    `dur=${track?.duration || fallbackDurationMs || 0}`,
  );

  try {
    const res = await resolveLyricsForTrack(track, {
      fallbackDurationMs,
      signal: controller.signal,
    });
    if (activeSearchController === controller) {
      activeSearchController = null;
    }
    if (seq !== lyricsSeq || lyricsTrackKey !== key || controller.signal.aborted) {
      return;
    }

    if (res?.hit?.lines?.length > 0) {
      console.info(
        "statusbar-lyrics fallback hit:",
        res.hit.source,
        res.hit.title,
        `lines=${res.hit.lines.length}`,
      );
      saveCachedFallback(key, {
        lrc: res.hit.lrc,
        source: res.hit.source,
        updatedAt: Date.now(),
      });
      lines = res.hit.lines;
      syncDisplay();
    } else {
      console.warn(
        "statusbar-lyrics fallback miss:",
        track?.name || "",
        `candidates=${res?.candidateCount ?? 0}`,
        `allFailed=${Boolean(res?.allFailed)}`,
        `errors=${JSON.stringify(res?.errors || [])}`,
      );
      if (res && !res.allFailed && !res.aborted) {
        saveCachedFallback(key, {
          miss: true,
          updatedAt: Date.now(),
        });
      }
    }
  } catch (e) {
    if (activeSearchController === controller) {
      activeSearchController = null;
    }
    if (!controller.signal.aborted) {
      console.warn("statusbar-lyrics fallback lookup failed:", e);
    }
  }
}

function applyPlayerSnapshot(snap) {
  playerState = {
    track: snap?.track ?? null,
    playing: Boolean(snap?.playing),
    position: Number(snap?.position) || 0,
    duration: Number(snap?.duration) || Number(snap?.track?.duration) || 0,
    updatedAt: Number(snap?.updatedAt) || Date.now(),
  };

  const currentKey = trackKey(playerState.track);
  if (currentKey && currentKey !== lyricsTrackKey) {
    abortActiveSearch();
    clearLoadingRetry();
    lines = [];
    sendText("");
    refreshLyrics().catch((e) => console.warn("statusbar-lyrics lyrics refresh failed:", e));
  } else if (!currentKey) {
    abortActiveSearch();
    clearLoadingRetry();
    clearControlRefreshTimer();
    lines = [];
    lyricsTrackKey = "";
  }

  updateResyncTimer();
  syncDisplay();
}

function applyLyricsSnapshot(snap) {
  abortActiveSearch();
  const prevKey = lyricsTrackKey;
  const key = trackKey(snap?.track);
  lyricsTrackKey = key;
  lines = extractOriginalLines(snap?.lyrics);
  clearLoadingRetry(key !== prevKey || !snap?.loading || lines.length > 0);
  syncDisplay();

  if (key && snap?.loading && lines.length === 0) {
    if (loadingRetryCount < MAX_LOADING_RETRIES) {
      loadingRetryCount++;
      loadingRetryTimer = setTimeout(() => {
        loadingRetryTimer = null;
        refreshLyrics().catch((e) => console.warn("statusbar-lyrics loading retry failed:", e));
      }, LOADING_RETRY_MS);
    }
    return;
  }

  if (key && !snap?.loading && lines.length === 0 && snap?.track) {
    const cached = getCachedFallback(key);
    if (cached?.hit) {
      console.info("statusbar-lyrics fallback cache hit:", key, `lines=${cached.lines.length}`);
      lines = cached.lines;
      syncDisplay();
      return;
    }
    if (cached?.cachedMiss) {
      return;
    }
    triggerFallbackSearch(snap.track, key, lyricsSeq);
  }
}

async function refreshState(fallbackEvent) {
  const h = getHost();
  if (!h?.player?.current) return;
  const seq = ++stateSeq;
  try {
    const snap = await h.player.current();
    if (seq !== stateSeq) return;
    applyPlayerSnapshot(snap);
  } catch (e) {
    if (seq !== stateSeq) return;
    if (fallbackEvent && typeof fallbackEvent === "object") {
      applyPlayerSnapshot({
        track: fallbackEvent.track ?? null,
        playing: Boolean(fallbackEvent.playing),
        position: Number(fallbackEvent.position) || 0,
        updatedAt: Date.now(),
      });
    } else {
      console.warn("statusbar-lyrics player.current failed:", e);
    }
  }
}

async function refreshLyrics() {
  const h = getHost();
  if (!h?.player?.lyrics) return;
  const seq = ++lyricsSeq;
  try {
    const snap = await h.player.lyrics();
    if (seq !== lyricsSeq) return;
    applyLyricsSnapshot(snap);
  } catch (e) {
    if (seq !== lyricsSeq) return;
    console.warn("statusbar-lyrics player.lyrics failed:", e);
  }
}

export async function playback(event) {
  await refreshState(event);
}

export async function lyricsChanged(snapshot) {
  lyricsSeq++;
  applyLyricsSnapshot(snapshot);
}

async function bootstrap() {
  await refreshState();
  if (!trackKey(playerState.track)) {
    await refreshLyrics();
  }
}

if (typeof globalThis.host !== "undefined") {
  setTimeout(() => {
    bootstrap().catch((e) => console.warn("statusbar-lyrics bootstrap failed:", e));
  }, 0);
}
