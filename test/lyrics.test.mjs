import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractOriginalLines,
  findActiveLine,
  normalizeLineText,
  parseLrc,
  trackKey,
} from "../lyrics.js";
import {
  decodeBase64Utf8,
  extractTrackQuery,
  resolveLyricsForTrack,
  scoreCandidate,
} from "../resolver.js";
import {
  DEFAULT_MCP_PORT,
  parseMcpPort,
  sendMcpPlaybackControl,
} from "../control.js";

function payloadLine({
  text = "",
  title = "",
  artist = "",
  playing = false,
  hasTrack = false,
  coverUrl = "",
} = {}) {
  return JSON.stringify({ text, title, artist, playing, hasTrack, coverUrl }) + "\n";
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_PATH = path.resolve(__dirname, "../bin/darwin-arm64/statusbar-lyrics");

test("normalizeLineText strips inline timestamps and collapses whitespace", () => {
  assert.equal(normalizeLineText(null), "");
  assert.equal(
    normalizeLineText("  <00:01.20>Hello\t<00:02.500>world\r\nagain  "),
    "Hello world again",
  );
});

test("trackKey produces stable identifiers", () => {
  assert.equal(trackKey(null), "");
  assert.equal(
    trackKey({ source: "netease", id: "123", name: "Song" }),
    "netease:123:Song",
  );
});

test("extractOriginalLines keeps only original text, falls back to words, deduplicates timestamps", () => {
  const lines = extractOriginalLines({
    translation: "[00:01.00]翻译",
    lines: [
      { start: 2000, end: 1500, text: "第二句", translation: "Second line" },
      { start: 1000, end: 1800, text: "", words: [{ start: 1000, end: 1400, text: "第" }, { start: 1400, end: 1800, text: "一句" }], translation: "First line" },
      { start: 1000, text: "First line dup translation" },
      { start: 3000, text: "" },
      { start: -1, text: "invalid" },
    ],
  });

  assert.deepEqual(lines, [
    { start: 1000, end: 1800, text: "第一句" },
    { start: 2000, text: "第二句" },
    { start: 3000, text: "" },
  ]);
});

test("parseLrc handles formats, multi-timestamps, offsets, metadata, and unsynced fallback", () => {
  const lrc = [
    "[ti:Song]",
    "[ar:Artist]",
    "[offset:500]",
    "[00:01.50][00:10.500]重复歌词<00:11.00>",
    "[00:05:25]双冒号毫秒",
    "[00:05:25]同时间戳翻译应被忽略",
    "[00:08]",
    "无时间戳行",
  ].join("\n");

  assert.deepEqual(parseLrc(lrc), [
    { start: 1000, text: "重复歌词" },
    { start: 4750, text: "双冒号毫秒" },
    { start: 7500, text: "" },
    { start: 10000, text: "重复歌词" },
  ]);

  const negOffset = parseLrc("[offset:-500]\n[00:01.0]单句");
  assert.deepEqual(negOffset, [{ start: 1500, text: "单句" }]);

  assert.deepEqual(parseLrc("Just plain text\nNo timestamps here"), []);
});

test("findActiveLine resolves before-first, boundary, mid-line, gap after end, instrumental, and last line", () => {
  const lines = [
    { start: 1000, end: 2000, text: "第一句" },
    { start: 3000, text: "第二句" },
    { start: 5000, text: "" },
    { start: 6000, text: "最后一句" },
  ];

  assert.deepEqual(findActiveLine([], 500), { text: "", nextChangeMs: null });
  assert.deepEqual(findActiveLine(lines, 500), { text: "", nextChangeMs: 1000 });
  assert.deepEqual(findActiveLine(lines, 1000), { text: "第一句", nextChangeMs: 2000 });
  assert.deepEqual(findActiveLine(lines, 1500), { text: "第一句", nextChangeMs: 2000 });
  assert.deepEqual(findActiveLine(lines, 2000), { text: "", nextChangeMs: 3000 });
  assert.deepEqual(findActiveLine(lines, 3500), { text: "第二句", nextChangeMs: 5000 });
  assert.deepEqual(findActiveLine(lines, 5200), { text: "", nextChangeMs: 6000 });
  assert.deepEqual(findActiveLine(lines, 6500), { text: "最后一句", nextChangeMs: null });
});

test("index.js host bridge integration: spawn, advance, pause, track switch, and permission backoff", async (t) => {
  const spawned = [];
  const toasts = [];
  let spawnError = null;
  let currentSnapshot = {
    track: null,
    playing: false,
    position: 0,
    updatedAt: Date.now(),
  };
  let lyricsSnapshot = { track: null, loading: false, lyrics: null };

  const previousHost = globalThis.host;
  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    pid: 42424,
    ui: {
      toast(msg) {
        toasts.push(msg);
      },
    },
    player: {
      async current() {
        return currentSnapshot;
      },
      async lyrics() {
        return lyricsSnapshot;
      },
    },
    spawn(cmd, args) {
      if (spawnError) throw spawnError;
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => {
        resolveWait = r;
      });
      const rec = {
        cmd,
        args,
        writes,
        killed: false,
        finish(code = 0) {
          resolveWait(code);
        },
      };
      spawned.push(rec);
      return {
        pid: 9000 + spawned.length,
        write(text) {
          writes.push(text);
        },
        wait() {
          return waitPromise;
        },
        kill() {
          rec.killed = true;
          resolveWait(0);
        },
        errorOutput() {
          return "";
        },
      };
    },
  };

  t.after(() => {
    globalThis.host = previousHost;
  });

  // Import after mocking globalThis.host so bootstrap binds to the mock host.
  const plugin = await import(`../index.js?case=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 20));

  // 1. Permission-denied spawn error shows toast once and recovers after backoff.
  spawnError = new Error("spawn: starting programs is not allowed: allow it for this plugin in Settings");
  const track1 = { source: "netease", id: "101", name: "Song A" };
  currentSnapshot = { track: track1, playing: true, position: 0, updatedAt: Date.now() };
  lyricsSnapshot = {
    track: track1,
    loading: false,
    lyrics: {
      lines: [
        { start: 0, text: "第一句", translation: "Line 1" },
        { start: 180, text: "第二句", translation: "Line 2" },
      ],
    },
  };

  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(spawned.length, 0);
  assert.equal(toasts.length, 1);

  // Immediately retrying within SPAWN_RETRY_MS should not spam toasts or throw.
  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(toasts.length, 1);

  // Wait past SPAWN_RETRY_MS (3s) and allow spawning.
  await new Promise((r) => setTimeout(r, 3100));
  spawnError = null;
  currentSnapshot = { track: track1, playing: true, position: 20, updatedAt: Date.now() };
  await plugin.playback(currentSnapshot);

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, "bin/darwin-arm64/statusbar-lyrics");
  assert.deepEqual(spawned[0].args, ["--parent-pid", "42424"]);
  assert.equal(
    spawned[0].writes[0],
    payloadLine({ text: "第一句", title: "Song A", playing: true, hasTrack: true }),
  );

  // 2. Timer auto-advances to 第二句.
  await new Promise((r) => setTimeout(r, 260));
  assert.ok(
    spawned[0].writes.includes(
      payloadLine({ text: "第二句", title: "Song A", playing: true, hasTrack: true }),
    ),
    `Expected auto-advance to 第二句, got: ${JSON.stringify(spawned[0].writes)}`,
  );

  // 3. Pause keeps the active lyric line at the frozen position without scheduling advancement.
  currentSnapshot = { track: track1, playing: false, position: 300, updatedAt: Date.now() };
  await plugin.playback(currentSnapshot);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "第二句", title: "Song A", playing: false, hasTrack: true }),
  );

  currentSnapshot = { track: track1, playing: false, position: 50, updatedAt: Date.now() - 500 };
  await plugin.playback(currentSnapshot);
  const pausedLine = payloadLine({ text: "第一句", title: "Song A", playing: false, hasTrack: true });
  assert.equal(spawned[0].writes.at(-1), pausedLine);

  const writesWhilePaused = spawned[0].writes.length;
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(spawned[0].writes.length, writesWhilePaused);

  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(spawned[0].writes.at(-1), pausedLine);

  // 4. Track switch immediately clears stale lyrics before new lyricsChanged arrives.
  const track2 = { source: "netease", id: "202", name: "Song B" };
  currentSnapshot = { track: track2, playing: true, position: 0, updatedAt: Date.now() };
  lyricsSnapshot = { track: track2, loading: true, lyrics: null };
  await plugin.playback(currentSnapshot);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "", title: "Song B", playing: true, hasTrack: true }),
  );

  // Clean up timers by pausing/clearing track at end of test.
  currentSnapshot = { track: null, playing: false, position: 0, updatedAt: Date.now() };
  await plugin.playback(currentSnapshot);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "", title: "", playing: false, hasTrack: false }),
  );
  spawned[0].finish(0);
});

test("native swift helper starts, handles legacy/extended JSON + cover updates, and exits 0 on stdin EOF", async (t) => {
  const tmpCover = path.join(os.tmpdir(), `ypm-cover-${Date.now()}.png`);
  fs.writeFileSync(
    tmpCover,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    ),
  );
  t.after(() => {
    try { fs.unlinkSync(tmpCover); } catch {}
  });

  const child = spawn(HELPER_PATH, [], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("statusbar-lyrics helper did not exit within 3s on stdin EOF"));
    }, 3000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  child.stdin.write(JSON.stringify({ text: "测试歌词" }) + "\n");
  await new Promise((r) => setTimeout(r, 120));
  child.stdin.write(
    payloadLine({
      text: "测试歌词第二句",
      title: "Song Title",
      artist: "Artist A, Artist B",
      playing: true,
      hasTrack: true,
      coverUrl: `file://${tmpCover}`,
    }),
  );
  await new Promise((r) => setTimeout(r, 100));
  child.stdin.write(
    payloadLine({
      text: "",
      title: "Song Title",
      artist: "Artist A, Artist B",
      playing: false,
      hasTrack: true,
      coverUrl: "ftp://unsupported.example/cover.jpg",
    }),
  );
  await new Promise((r) => setTimeout(r, 80));
  child.stdin.write(payloadLine({ text: "", title: "", artist: "", playing: false, hasTrack: false, coverUrl: "" }));
  await new Promise((r) => setTimeout(r, 80));
  child.stdin.end();

  const { code, signal } = await exitPromise;
  assert.equal(stderr, "");
  assert.equal(signal, null);
  assert.equal(code, 0);
});

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
  };
}

function encodeUtf8Base64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

test("extractTrackQuery parses real filename patterns, placeholders, and fallback duration", () => {
  const q1 = extractTrackQuery({
    source: "netease",
    id: "1",
    name: "咻咻满-茶花开了",
    artists: [{ id: "0", name: "未知歌手" }],
    album: { id: "0", name: "未知专辑" },
    duration: 281064,
  });
  assert.deepEqual(q1, {
    title: "茶花开了",
    rawTitle: "咻咻满-茶花开了",
    artist: "咻咻满",
    album: "",
    durationMs: 281064,
    swappablePair: ["咻咻满", "茶花开了"],
  });

  const q2 = extractTrackQuery({
    source: "netease",
    id: "2",
    name: "06-二十岁-好妹妹乐队-MMM",
    artists: [{ id: "0", name: "未知歌手" }],
    duration: 186644,
  });
  assert.deepEqual(q2?.swappablePair, ["二十岁", "好妹妹乐队"]);

  const q3 = extractTrackQuery(
    {
      source: "netease",
      id: "3",
      name: "慢慢喜欢你mv版",
      artists: [{ id: "0", name: "未知歌手" }],
      duration: null,
    },
    221447,
  );
  assert.equal(q3?.title, "慢慢喜欢你");
  assert.equal(q3?.artist, "");
  assert.equal(q3?.durationMs, 221447);

  const q4 = extractTrackQuery({
    source: "local",
    id: "4",
    name: "01. Coldplay - Yellow.flac",
    artists: [],
    duration: 266000,
  });
  assert.deepEqual(q4?.swappablePair, ["Coldplay", "Yellow"]);

  const q5 = extractTrackQuery({
    source: "local",
    id: "5",
    name: "1989",
    artists: [{ name: "Taylor Swift" }],
    duration: 210000,
  });
  assert.equal(q5?.title, "1989");
  assert.equal(q5?.artist, "Taylor Swift");
  assert.equal(q5?.swappablePair, null);
});

test("resolveLyricsForTrack picks duration-matched NetEase Live version over mismatched LRCLIB", async () => {
  const fetchMock = async (url) => {
    if (url.startsWith("https://lrclib.net/api/search")) {
      return jsonResponse([
        {
          trackName: "默",
          artistName: "那英",
          duration: 332,
          instrumental: false,
          syncedLyrics: "[00:10.00]忍住眼泪不让它流下",
        },
      ]);
    }
    if (url.startsWith("https://music.163.com/api/search/get")) {
      return jsonResponse({
        result: {
          songs: [
            { id: 1001, name: "默", artists: [{ name: "那英" }], duration: 332000 },
            { id: 1002, name: "默 (Live)", artists: [{ name: "张杰" }], duration: 391978 },
          ],
        },
      });
    }
    if (url.startsWith("https://music.163.com/api/song/lyric?id=1002")) {
      return jsonResponse({
        lrc: { lyric: "[00:25.00]忍不住化身一条固执的鱼" },
        tlyric: { lyric: "[00:25.00]Translated" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await resolveLyricsForTrack(
    {
      source: "netease",
      id: "mo",
      name: "默",
      artists: [{ name: "未知歌手" }],
      duration: 393691,
    },
    { fetchImpl: fetchMock },
  );

  assert.equal(res.allFailed, false);
  assert.equal(res.hit?.source, "netease");
  assert.equal(res.hit?.title, "默 (Live)");
  assert.deepEqual(res.hit?.lines, [{ start: 25000, text: "忍不住化身一条固执的鱼" }]);
});

test("resolveLyricsForTrack rejects unrelated NetEase hits and decodes Kugou UTF-8 BOM Base64", async () => {
  const fetchMock = async (url) => {
    if (url.startsWith("https://lrclib.net/api/search")) {
      return jsonResponse([]);
    }
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      return jsonResponse({
        candidates: [
          { id: "k1", accesskey: "acc1", song: "茶花开了", singer: "咻咻满", duration: 281000 },
        ],
      });
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return jsonResponse({
        content: encodeUtf8Base64("\uFEFF[00:12.34]茶花开在了山坡上\n[00:18.00]风吹过"),
      });
    }
    if (url.startsWith("https://music.163.com/api/search/get")) {
      return jsonResponse({
        result: {
          songs: [{ id: 99, name: "归", artists: [{ name: "张不才" }], duration: 232253 }],
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  assert.equal(
    scoreCandidate(
      extractTrackQuery({ name: "咻咻满-茶花开了", artists: [{ name: "未知歌手" }], duration: 281064 }),
      { title: "归", artist: "张不才", durationMs: 232253, source: "netease" },
    ),
    -Infinity,
  );

  const res = await resolveLyricsForTrack(
    {
      source: "netease",
      id: "tea",
      name: "咻咻满-茶花开了",
      artists: [{ name: "未知歌手" }],
      duration: 281064,
    },
    { fetchImpl: fetchMock },
  );

  assert.equal(res.hit?.source, "kugou");
  assert.deepEqual(res.hit?.lines, [
    { start: 12340, text: "茶花开在了山坡上" },
    { start: 18000, text: "风吹过" },
  ]);
  assert.equal(decodeBase64Utf8(encodeUtf8Base64("\uFEFF你好")), "你好");
});

test("resolveLyricsForTrack retries swapped artist-title pair on Kugou and supports abort", async () => {
  const kugouQueries = [];
  const fetchMock = async (url, init) => {
    if (url.startsWith("https://lrclib.net/")) return jsonResponse([]);
    if (url.startsWith("https://music.163.com/")) return jsonResponse({ result: { songs: [] } });
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      const kw = new URL(url).searchParams.get("keyword");
      kugouQueries.push(kw);
      if (kw === "好妹妹乐队-二十岁") {
        return jsonResponse({
          candidates: [{ id: "k2", accesskey: "acc2", song: "二十岁", singer: "好妹妹乐队", duration: 186644 }],
        });
      }
      return jsonResponse({ candidates: [] });
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return jsonResponse({ content: encodeUtf8Base64("[00:05.00]二十岁的夏天") });
    }
    throw new Error(`Unexpected URL: ${url} (${Boolean(init?.signal)})`);
  };

  const res = await resolveLyricsForTrack(
    {
      source: "netease",
      id: "20",
      name: "06-二十岁-好妹妹乐队-MMM",
      artists: [{ name: "未知歌手" }],
      duration: 186644,
    },
    { fetchImpl: fetchMock },
  );

  assert.deepEqual(kugouQueries, ["二十岁-好妹妹乐队", "好妹妹乐队-二十岁"]);
  assert.equal(res.hit?.source, "kugou");
  assert.deepEqual(res.hit?.lines, [{ start: 5000, text: "二十岁的夏天" }]);

  const controller = new AbortController();
  const abortingFetch = (_url, init) => {
    if (init.signal.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      controller.abort();
    });
  };

  const aborted = await resolveLyricsForTrack(
    { source: "local", id: "x", name: "Song", artists: [{ name: "Artist" }], duration: 180000 },
    { fetchImpl: abortingFetch, signal: controller.signal },
  );
  assert.equal(aborted.hit, null);
  assert.equal(aborted.aborted, true);
});

test("index.js fallback resolution, host.storage caching, race-free track switch, and network failure handling", async (t) => {
  const storageMap = new Map();
  const spawned = [];
  const fetchCalls = [];
  let fetchMode = "normal";
  let currentSnapshot = {
    track: null,
    playing: false,
    position: 0,
    duration: 0,
    updatedAt: Date.now(),
  };
  let lyricsSnapshot = { track: null, loading: false, lyrics: null };

  const previousHost = globalThis.host;
  const previousFetch = globalThis.fetch;

  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    pid: 51515,
    ui: { toast() {} },
    storage: {
      get(key) {
        return storageMap.get(key);
      },
      set(key, val) {
        storageMap.set(key, val);
      },
      remove(key) {
        storageMap.delete(key);
      },
    },
    player: {
      async current() {
        return currentSnapshot;
      },
      async lyrics() {
        return lyricsSnapshot;
      },
    },
    spawn(cmd, args) {
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => {
        resolveWait = r;
      });
      const rec = { cmd, args, writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9100 + spawned.length,
        write(text) {
          writes.push(text);
        },
        wait() {
          return waitPromise;
        },
        kill() {
          resolveWait(0);
        },
        errorOutput() {
          return "";
        },
      };
    },
  };

  let slowRejecter = null;
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push(url);
    if (fetchMode === "fail") {
      throw new Error("network down");
    }
    if (fetchMode === "slow") {
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        init.signal?.addEventListener("abort", onAbort, { once: true });
        slowRejecter = () => {
          init.signal?.removeEventListener("abort", onAbort);
          resolve(
            jsonResponse([
              {
                trackName: "SlowSong",
                artistName: "SlowArtist",
                duration: 200,
                instrumental: false,
                syncedLyrics: "[00:00.00]旧歌迟到歌词",
              },
            ]),
          );
        };
      });
    }
    if (url.startsWith("https://lrclib.net/api/search")) {
      if (url.includes("TeaFlower") || url.includes("%E8%8C%B6%E8%8A%B1%E5%BC%80%E4%BA%86")) {
        return jsonResponse([
          {
            trackName: "茶花开了",
            artistName: "咻咻满",
            duration: 281,
            instrumental: false,
            syncedLyrics: "[00:00.00]兜底检索到的第一句\n[00:10.00]第二句",
          },
        ]);
      }
      return jsonResponse([]);
    }
    if (url.startsWith("https://lyrics.kugou.com/")) return jsonResponse({ candidates: [] });
    if (url.startsWith("https://music.163.com/")) return jsonResponse({ result: { songs: [] } });
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  t.after(async () => {
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish(0));
    globalThis.host = previousHost;
    globalThis.fetch = previousFetch;
  });

  const plugin = await import(`../index.js?fallback=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 20));

  // 1. Track with native lyrics triggers ZERO fetch calls.
  const nativeTrack = { source: "netease", id: "n1", name: "Native Song", duration: 200000 };
  currentSnapshot = { track: nativeTrack, playing: true, position: 0, duration: 200000, updatedAt: Date.now() };
  lyricsSnapshot = {
    track: nativeTrack,
    loading: false,
    lyrics: { lines: [{ start: 0, text: "自带歌词" }] },
  };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(fetchCalls.length, 0);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "自带歌词", title: "Native Song", playing: true, hasTrack: true }),
  );

  // 2. Track with loading=true does NOT fetch prematurely.
  const noLyricTrack = {
    source: "netease",
    id: "n2",
    name: "咻咻满-茶花开了",
    artists: [{ name: "未知歌手" }],
    duration: 281064,
  };
  currentSnapshot = { track: noLyricTrack, playing: true, position: 100, duration: 281064, updatedAt: Date.now() };
  lyricsSnapshot = { track: noLyricTrack, loading: true, lyrics: null };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(fetchCalls.length, 0);

  // 3. Settling with loading=false & lyrics=null triggers fallback and updates status bar.
  lyricsSnapshot = { track: noLyricTrack, loading: false, lyrics: null };
  await plugin.lyricsChanged(lyricsSnapshot);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(fetchCalls.length > 0);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({
      text: "兜底检索到的第一句",
      title: "咻咻满-茶花开了",
      artist: "未知歌手",
      playing: true,
      hasTrack: true,
    }),
  );

  // 4. Replaying same track hits host.storage cache with ZERO additional fetch calls.
  const countBeforeCacheReplay = fetchCalls.length;
  currentSnapshot = { track: nativeTrack, playing: true, position: 0, duration: 200000, updatedAt: Date.now() };
  lyricsSnapshot = { track: nativeTrack, loading: false, lyrics: { lines: [{ start: 0, text: "自带歌词" }] } };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);

  currentSnapshot = { track: noLyricTrack, playing: true, position: 100, duration: 281064, updatedAt: Date.now() };
  lyricsSnapshot = { track: noLyricTrack, loading: false, lyrics: null };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  assert.equal(fetchCalls.length, countBeforeCacheReplay);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({
      text: "兜底检索到的第一句",
      title: "咻咻满-茶花开了",
      artist: "未知歌手",
      playing: true,
      hasTrack: true,
    }),
  );

  // 5. All-network-failure does NOT poison cache with a 24h miss entry.
  fetchMode = "fail";
  const failTrack = { source: "local", id: "f1", name: "OfflineSong", artists: [{ name: "Artist" }], duration: 180000 };
  currentSnapshot = { track: failTrack, playing: true, position: 0, duration: 180000, updatedAt: Date.now() };
  lyricsSnapshot = { track: failTrack, loading: false, lyrics: null };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  await new Promise((r) => setTimeout(r, 40));
  const cachedMap = storageMap.get("fallbackLyricsCacheV1") || {};
  assert.equal(cachedMap[trackKey(failTrack)], undefined);

  // 6. Rapid track switch aborts pending slow search and prevents stale lyrics from showing.
  fetchMode = "slow";
  const slowTrack = { source: "local", id: "s1", name: "SlowSong", artists: [{ name: "SlowArtist" }], duration: 200000 };
  currentSnapshot = { track: slowTrack, playing: true, position: 0, duration: 200000, updatedAt: Date.now() };
  lyricsSnapshot = { track: slowTrack, loading: false, lyrics: null };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  await new Promise((r) => setTimeout(r, 20));

  const nextTrack = { source: "netease", id: "n3", name: "FastSong", duration: 190000 };
  currentSnapshot = { track: nextTrack, playing: true, position: 0, duration: 190000, updatedAt: Date.now() };
  lyricsSnapshot = { track: nextTrack, loading: false, lyrics: { lines: [{ start: 0, text: "新歌歌词" }] } };
  await plugin.playback(currentSnapshot);
  await plugin.lyricsChanged(lyricsSnapshot);
  slowRejecter?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "新歌歌词", title: "FastSong", playing: true, hasTrack: true }),
  );
});

test("QuickJS compatibility: plugin sources do not use AbortSignal.any", () => {
  const pluginDir = path.resolve(__dirname, "..");
  for (const name of ["index.js", "lyrics.js", "resolver.js", "control.js"]) {
    const src = fs.readFileSync(path.join(pluginDir, name), "utf8");
    assert.equal(src.includes("AbortSignal.any"), false, `${name} must not use AbortSignal.any`);
  }
});

test("resolveLyricsForTrack isolates per-provider timeouts so LRCLIB timeout does not abort Kugou download", async () => {
  const fetchMock = (url, init = {}) => {
    if (url.startsWith("https://lrclib.net/")) {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("lrclib timeout")), { once: true });
      });
    }
    if (url.startsWith("https://music.163.com/")) {
      return Promise.reject(new Error("netease down"));
    }
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      return Promise.resolve(jsonResponse({
        candidates: [{ id: "k9", accesskey: "acc9", song: "茶花开了", singer: "咻咻满", duration: 281000 }],
      }));
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return Promise.resolve(jsonResponse({
        content: encodeUtf8Base64("[00:15.80]那是一座座山连着山的小村庄"),
      }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await resolveLyricsForTrack(
    {
      source: "netease",
      id: "3467816450",
      name: "咻咻满-茶花开了",
      artists: [{ name: "未知歌手" }],
      duration: 281064,
    },
    { fetchImpl: fetchMock, timeoutMs: 80 },
  );

  assert.equal(res.hit?.source, "kugou");
  assert.deepEqual(res.hit?.lines, [{ start: 15800, text: "那是一座座山连着山的小村庄" }]);
  assert.ok(res.errors.some((e) => e.startsWith("lrclib:")));
  assert.ok(res.errors.some((e) => e.startsWith("netease:")));
});

test("index.js retries host.player.lyrics() when stuck in loading: true and triggers fallback once settled", async (t) => {
  const storageMap = new Map();
  const spawned = [];
  const track = {
    source: "netease",
    id: "3467816450",
    name: "咻咻满-茶花开了",
    artists: [{ name: "未知歌手" }],
    duration: 281064,
  };
  let currentSnapshot = {
    track,
    playing: true,
    position: 16000,
    duration: 281064,
    updatedAt: Date.now(),
  };
  let lyricsCalls = 0;

  const previousHost = globalThis.host;
  const previousFetch = globalThis.fetch;

  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    pid: 62626,
    ui: { toast() {} },
    storage: {
      get(key) { return storageMap.get(key); },
      set(key, val) { storageMap.set(key, val); },
      remove(key) { storageMap.delete(key); },
    },
    player: {
      async current() { return currentSnapshot; },
      async lyrics() {
        lyricsCalls++;
        if (lyricsCalls === 1) {
          return { track, loading: true, lyrics: null };
        }
        return { track, loading: false, lyrics: null };
      },
    },
    spawn() {
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => { resolveWait = r; });
      const rec = { writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9200,
        write(text) { writes.push(text); },
        wait() { return waitPromise; },
        kill() { resolveWait(0); },
        errorOutput() { return ""; },
      };
    },
  };

  globalThis.fetch = async (url) => {
    if (url.startsWith("https://lrclib.net/")) return jsonResponse([]);
    if (url.startsWith("https://music.163.com/")) return jsonResponse({ result: { songs: [] } });
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      return jsonResponse({
        candidates: [{ id: "k9", accesskey: "acc9", song: "茶花开了", singer: "咻咻满", duration: 281000 }],
      });
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return jsonResponse({
        content: encodeUtf8Base64("[00:15.80]重试后加载出的第一句"),
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  t.after(async () => {
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish(0));
    globalThis.host = previousHost;
    globalThis.fetch = previousFetch;
  });

  const plugin = await import(`../index.js?retry=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 1750));

  assert.ok(lyricsCalls >= 2, `Expected retry call to host.player.lyrics(), got ${lyricsCalls}`);
  assert.equal(spawned.length, 1);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({
      text: "重试后加载出的第一句",
      title: "咻咻满-茶花开了",
      artist: "未知歌手",
      playing: true,
      hasTrack: true,
    }),
  );
});

test("extractOriginalLines treats placeholder-only lyrics as empty while preserving real lyrics", () => {
  assert.deepEqual(extractOriginalLines({ lrc: "[00:00.00]暂无歌词", translation: "" }), []);
  assert.deepEqual(extractOriginalLines({ lines: [{ start: 0, text: "暂无歌词" }] }), []);
  assert.deepEqual(extractOriginalLines({ lrc: "[00:05.00]纯音乐，请欣赏" }), []);
  assert.deepEqual(extractOriginalLines({ lrc: "[00:00:00]此歌曲为没有填词的纯音乐，请您欣赏" }), []);
  assert.deepEqual(extractOriginalLines({ lrc: "[00:00.00]" }), []);

  const realMultiLine = extractOriginalLines({
    lrc: "[00:00.00]暂无歌词\n[00:10.00]第一句正文\n[00:20.00]第二句正文",
  });
  assert.equal(realMultiLine.length, 3);
});

test("resolveLyricsForTrack skips NetEase placeholder candidate and falls back to Kugou", async () => {
  const fetchMock = async (url) => {
    if (url.startsWith("https://lrclib.net/")) return jsonResponse([]);
    if (url.startsWith("https://music.163.com/api/search/get")) {
      return jsonResponse({
        result: {
          songs: [{ id: 3467816450, name: "茶花开了", artists: [{ name: "咻咻满" }], duration: 281064 }],
        },
      });
    }
    if (url.startsWith("https://music.163.com/api/song/lyric")) {
      return jsonResponse({ lrc: { lyric: "[00:00.00]暂无歌词" } });
    }
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      return jsonResponse({
        candidates: [{ id: "k9", accesskey: "acc9", song: "茶花开了", singer: "咻咻满", duration: 281000 }],
      });
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return jsonResponse({
        content: encodeUtf8Base64("[00:15.80]那是一座座山连着山的小村庄"),
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await resolveLyricsForTrack(
    {
      source: "netease",
      id: "3467816450",
      name: "咻咻满-茶花开了",
      artists: [{ name: "未知歌手" }],
      duration: 281064,
    },
    { fetchImpl: fetchMock },
  );

  assert.equal(res.hit?.source, "kugou");
  assert.deepEqual(res.hit?.lines, [{ start: 15800, text: "那是一座座山连着山的小村庄" }]);
});

test("index.js treats host placeholder lyric [00:00.00]暂无歌词 as missing and shows Kugou fallback", async (t) => {
  const storageMap = new Map();
  const spawned = [];
  const track = {
    source: "netease",
    id: "3467816450",
    name: "咻咻满-茶花开了",
    artists: [{ name: "未知歌手" }],
    duration: 281064,
  };
  let currentSnapshot = {
    track,
    playing: true,
    position: 16000,
    duration: 281064,
    updatedAt: Date.now(),
  };
  let lyricsSnapshot = {
    track,
    loading: false,
    lyrics: {
      lrc: "[00:00.00]暂无歌词",
      lines: [{ start: 0, text: "暂无歌词" }],
    },
  };

  const previousHost = globalThis.host;
  const previousFetch = globalThis.fetch;

  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    pid: 73737,
    ui: { toast() {} },
    storage: {
      get(key) { return storageMap.get(key); },
      set(key, val) { storageMap.set(key, val); },
      remove(key) { storageMap.delete(key); },
    },
    player: {
      async current() { return currentSnapshot; },
      async lyrics() { return lyricsSnapshot; },
    },
    spawn() {
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => { resolveWait = r; });
      const rec = { writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9300,
        write(text) { writes.push(text); },
        wait() { return waitPromise; },
        kill() { resolveWait(0); },
        errorOutput() { return ""; },
      };
    },
  };

  globalThis.fetch = async (url) => {
    if (url.startsWith("https://lrclib.net/")) return jsonResponse([]);
    if (url.startsWith("https://music.163.com/")) return jsonResponse({ result: { songs: [] } });
    if (url.startsWith("https://lyrics.kugou.com/search")) {
      return jsonResponse({
        candidates: [{ id: "k9", accesskey: "acc9", song: "茶花开了", singer: "咻咻满", duration: 281000 }],
      });
    }
    if (url.startsWith("https://lyrics.kugou.com/download")) {
      return jsonResponse({
        content: encodeUtf8Base64("[00:15.80]那是一座座山连着山的小村庄"),
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  t.after(async () => {
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish(0));
    globalThis.host = previousHost;
    globalThis.fetch = previousFetch;
  });

  const plugin = await import(`../index.js?placeholder=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 40));
  await plugin.lyricsChanged(lyricsSnapshot);
  await new Promise((r) => setTimeout(r, 40));

  const allWrites = spawned.flatMap((s) => s.writes);
  assert.equal(allWrites.some((line) => JSON.parse(line).text === "暂无歌词"), false);
  assert.equal(spawned.length, 1);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({
      text: "那是一座座山连着山的小村庄",
      title: "咻咻满-茶花开了",
      artist: "未知歌手",
      playing: true,
      hasTrack: true,
    }),
  );
});

test("index.js recovers missing +x permission after ZIP install via /bin/chmod", async (t) => {
  const spawned = [];
  let executable = false;
  const track = { source: "netease", id: "z1", name: "ZipSong", duration: 180000 };
  let currentSnapshot = {
    track,
    playing: true,
    position: 0,
    duration: 180000,
    updatedAt: Date.now(),
  };
  const lyricsSnapshot = {
    track,
    loading: false,
    lyrics: { lines: [{ start: 0, text: "修复权限后的歌词" }] },
  };

  const previousHost = globalThis.host;
  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    dir: "/tmp/ypm-test",
    pid: 81818,
    ui: { toast() {} },
    player: {
      async current() { return currentSnapshot; },
      async lyrics() { return lyricsSnapshot; },
    },
    spawn(cmd, args) {
      if (cmd === "/bin/chmod") {
        spawned.push({ cmd, args });
        executable = true;
        return {
          pid: 9401,
          wait: async () => 0,
          write() {},
          kill() {},
          errorOutput() { return ""; },
        };
      }
      if (!executable) {
        throw new Error("ProcessException: Permission denied");
      }
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => { resolveWait = r; });
      const rec = { cmd, args, writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9402,
        write(text) { writes.push(text); },
        wait() { return waitPromise; },
        kill() { resolveWait(0); },
        errorOutput() { return ""; },
      };
    },
  };

  t.after(async () => {
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish?.(0));
    globalThis.host = previousHost;
  });

  const plugin = await import(`../index.js?chmod=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].cmd, "/bin/chmod");
  assert.deepEqual(spawned[0].args, ["u+x", "/tmp/ypm-test/bin/darwin-arm64/statusbar-lyrics"]);
  assert.equal(spawned[1].cmd, "bin/darwin-arm64/statusbar-lyrics");
  assert.equal(
    spawned[1].writes.at(-1),
    payloadLine({ text: "修复权限后的歌词", title: "ZipSong", playing: true, hasTrack: true }),
  );
});

test("index.js selects darwin-amd64 helper binary on Intel Macs", async (t) => {
  const spawned = [];
  const track = { source: "netease", id: "x1", name: "IntelSong", duration: 180000 };
  let currentSnapshot = {
    track,
    playing: true,
    position: 0,
    duration: 180000,
    updatedAt: Date.now(),
  };
  const lyricsSnapshot = {
    track,
    loading: false,
    lyrics: { lines: [{ start: 0, text: "Intel Mac 歌词" }] },
  };

  const previousHost = globalThis.host;
  globalThis.host = {
    platform: "darwin",
    arch: "x64",
    pid: 82828,
    ui: { toast() {} },
    player: {
      async current() { return currentSnapshot; },
      async lyrics() { return lyricsSnapshot; },
    },
    spawn(cmd, args) {
      const writes = [];
      let resolveWait;
      const waitPromise = new Promise((r) => { resolveWait = r; });
      const rec = { cmd, args, writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9500,
        write(text) { writes.push(text); },
        wait() { return waitPromise; },
        kill() { resolveWait(0); },
        errorOutput() { return ""; },
      };
    },
  };

  t.after(async () => {
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish(0));
    globalThis.host = previousHost;
  });

  const plugin = await import(`../index.js?amd64=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, "bin/darwin-amd64/statusbar-lyrics");
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({ text: "Intel Mac 歌词", title: "IntelSong", playing: true, hasTrack: true }),
  );
});

test("control.js parseMcpPort and sendMcpPlaybackControl handle success, auth, readonly, and errors", async () => {
  assert.equal(parseMcpPort(""), DEFAULT_MCP_PORT);
  assert.equal(parseMcpPort("  19999 "), 19999);
  assert.equal(parseMcpPort("80"), DEFAULT_MCP_PORT);
  assert.equal(parseMcpPort("abc"), DEFAULT_MCP_PORT);

  const requests = [];
  const okRes = await sendMcpPlaybackControl("next", {
    port: "19999",
    token: " sec-token ",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: { content: [] } });
    },
  });
  assert.deepEqual(okRes, { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:19999/mcp");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");
  assert.equal(requests[0].init.headers.Authorization, "Bearer sec-token");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "control_playback",
      arguments: { action: "next" },
    },
  });

  const authFail = await sendMcpPlaybackControl("toggle", {
    fetchImpl: async () => jsonResponse({ error: "Unauthorized" }, 401),
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.reason, "unauthorized");

  const roFail = await sendMcpPlaybackControl("prev", {
    fetchImpl: async () =>
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { isError: true, content: [{ type: "text", text: "Tool is disabled because MCP read-only mode is enabled." }] },
      }),
  });
  assert.equal(roFail.ok, false);
  assert.equal(roFail.reason, "readonly");

  const unreachable = await sendMcpPlaybackControl("toggle", {
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.reason, "unreachable");

  const invalid = await sendMcpPlaybackControl("seek", {
    fetchImpl: async () => jsonResponse({}),
  });
  assert.deepEqual(invalid, { ok: false, reason: "invalid_action" });
});

test("index.js forwards popup metadata, executes MCP actions, and falls back to media keys", async (t) => {
  const spawned = [];
  const toasts = [];
  const mcpCalls = [];
  let mcpMode = "ok";
  let currentCalls = 0;
  let mcpToken = "tok123";

  const track = {
    source: "netease",
    id: "p1",
    name: "茶花开了",
    artists: [{ name: "咻咻满" }, { name: "合唱" }],
    album: { id: "al1", name: "茶花", imageUrl: "https://example.com/cover.jpg" },
    duration: 281000,
  };
  let currentSnapshot = {
    track,
    playing: true,
    position: 0,
    duration: 281000,
    updatedAt: Date.now(),
  };
  const lyricsSnapshot = {
    track,
    loading: false,
    lyrics: { lines: [{ start: 0, text: "那是一座座山" }] },
  };

  const previousHost = globalThis.host;
  const previousFetch = globalThis.fetch;

  let pushStdoutLine = null;
  let endStdout = null;

  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    pid: 91919,
    setting(key) {
      if (key === "mcpPort") return "19888";
      if (key === "mcpToken") return mcpToken;
      return "";
    },
    ui: {
      toast(msg) {
        toasts.push(msg);
      },
    },
    player: {
      async current() {
        currentCalls++;
        return currentSnapshot;
      },
      async lyrics() {
        return lyricsSnapshot;
      },
    },
    spawn(cmd, args) {
      const writes = [];
      const lineQueue = [];
      let readerResolve = null;
      let closed = false;
      let resolveWait;
      const waitPromise = new Promise((r) => { resolveWait = r; });

      pushStdoutLine = (obj) => {
        const line = typeof obj === "string" ? obj : JSON.stringify(obj);
        if (readerResolve) {
          const r = readerResolve;
          readerResolve = null;
          r(line);
        } else {
          lineQueue.push(line);
        }
      };
      endStdout = () => {
        closed = true;
        if (readerResolve) {
          const r = readerResolve;
          readerResolve = null;
          r(null);
        }
      };

      const rec = { cmd, args, writes, finish: (code = 0) => resolveWait(code) };
      spawned.push(rec);
      return {
        pid: 9600,
        write(text) { writes.push(text); },
        readLine() {
          if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());
          if (closed) return Promise.resolve(null);
          return new Promise((resolve) => {
            readerResolve = resolve;
          });
        },
        wait() { return waitPromise; },
        kill() {
          endStdout?.();
          resolveWait(0);
        },
        errorOutput() { return ""; },
      };
    },
  };

  globalThis.fetch = async (url, init) => {
    mcpCalls.push({ url, init });
    if (mcpMode === "ok") {
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: { content: [] } });
    }
    if (mcpMode === "401") {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }
    if (mcpMode === "readonly") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { isError: true, content: [{ text: "MCP read-only mode is enabled." }] },
      });
    }
    throw new Error("connect ECONNREFUSED");
  };

  t.after(async () => {
    endStdout?.();
    currentSnapshot = { track: null, playing: false, position: 0, duration: 0, updatedAt: Date.now() };
    await plugin?.playback(currentSnapshot);
    spawned.forEach((s) => s.finish(0));
    globalThis.host = previousHost;
    globalThis.fetch = previousFetch;
  });

  const plugin = await import(`../index.js?popup=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(spawned.length, 1);
  assert.equal(
    spawned[0].writes.at(-1),
    payloadLine({
      text: "那是一座座山",
      title: "茶花开了",
      artist: "咻咻满, 合唱",
      playing: true,
      hasTrack: true,
      coverUrl: "https://example.com/cover.jpg",
    }),
  );

  // 1. Clicking toggle invokes local MCP on configured port/token and triggers quick state refresh.
  const callsBeforeClick = currentCalls;
  pushStdoutLine({ action: "toggle" });
  await new Promise((r) => setTimeout(r, 170));
  assert.equal(mcpCalls.length, 1);
  assert.equal(mcpCalls[0].url, "http://127.0.0.1:19888/mcp");
  assert.equal(mcpCalls[0].init.headers.Authorization, "Bearer tok123");
  assert.equal(JSON.parse(mcpCalls[0].init.body).params.arguments.action, "toggle");
  assert.ok(currentCalls > callsBeforeClick);

  // 2. Unauthorized MCP shows one-time toast without sending media-key fallback.
  mcpMode = "401";
  const writesBefore401 = spawned[0].writes.length;
  pushStdoutLine({ action: "prev" });
  pushStdoutLine({ action: "prev" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawned[0].writes.length, writesBefore401);
  assert.equal(toasts.length, 1);

  // 3. Readonly MCP shows one-time toast without sending media-key fallback.
  mcpMode = "readonly";
  pushStdoutLine({ action: "next" });
  pushStdoutLine({ action: "next" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawned[0].writes.length, writesBefore401);
  assert.equal(toasts.length, 2);

  // 4. Unreachable MCP falls back to writing fallbackControl to helper stdin, and need_setup toasts once.
  mcpMode = "down";
  pushStdoutLine({ action: "next" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawned[0].writes.at(-1), JSON.stringify({ fallbackControl: "next" }) + "\n");

  pushStdoutLine({ controlError: "need_setup" });
  pushStdoutLine({ controlError: "need_setup" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(toasts.length, 3);
});
