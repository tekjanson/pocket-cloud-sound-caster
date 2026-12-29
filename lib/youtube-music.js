"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { loadShared } = require("./shared-loader");

const appKit = loadShared("app-kit");

const AUDIO_EXT_MIME = {
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".webm": "audio/webm",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
};

const CACHE_EXTS = [".m4a", ".mp4", ".webm", ".opus", ".ogg", ".mp3"];
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;
const YTM_CLIENT_VERSION = "1.20261201.01.00";
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Parse a YouTube or YouTube Music URL into video/playlist identifiers.
 * Returns null for non-YouTube URLs or URLs missing both videoId and listId.
 */
function parseYouTubeUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  let videoId = null;
  let listId = u.searchParams.get("list") || null;

  if (host === "youtu.be") {
    const seg = u.pathname.replace(/^\/+/, "").split("/")[0];
    if (seg && VIDEO_ID_RE.test(seg)) videoId = seg;
  } else if (host === "youtube.com" || host === "music.youtube.com" || host === "m.youtube.com") {
    const vParam = u.searchParams.get("v");
    if (vParam && VIDEO_ID_RE.test(vParam)) {
      videoId = vParam;
    } else {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|watch)\/([a-zA-Z0-9_-]{6,20})/);
      if (m) videoId = m[1];
    }
  } else {
    return null;
  }

  if (listId && !/^[a-zA-Z0-9_-]{4,128}$/.test(listId)) {
    listId = null;
  }
  if (!videoId && !listId) return null;

  return {
    videoId,
    listId,
    isMusic: host === "music.youtube.com",
    url: u.toString(),
  };
}

/**
 * Parse a Netscape-format cookies.txt file into a YouTube cookie header and SAPISID.
 */
function parseNetscapeCookies(text) {
  const ytMap = new Map();
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const domain = String(parts[0] || "").trim().toLowerCase();
    const name = String(parts[5] || "").trim();
    const value = String(parts[6] || "").trim();
    if (!name || !value) continue;
    if (domain === ".youtube.com" || domain === "music.youtube.com" || domain === "www.youtube.com" || domain === "youtube.com") {
      ytMap.set(name, value);
    }
  }
  const cookieHeader = Array.from(ytMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  const sapisid = ytMap.get("SAPISID") || ytMap.get("__Secure-3PAPISID") || null;
  return {
    cookies: ytMap,
    cookieHeader,
    sapisid,
    count: ytMap.size,
  };
}

/**
 * Compute Google's SAPISIDHASH Authorization header for authenticated InnerTube calls.
 */
function buildSapisidAuthHeader(sapisid, origin = "https://music.youtube.com", nowSec = Math.floor(Date.now() / 1000)) {
  if (!sapisid) return null;
  const ts = String(Math.floor(Number(nowSec) || Date.now() / 1000));
  const digest = crypto
    .createHash("sha1")
    .update(`${ts} ${sapisid} ${origin}`, "utf8")
    .digest("hex");
  return `SAPISIDHASH ${ts}_${digest}`;
}

function parseDurationSeconds(text) {
  const clean = String(text || "").trim();
  if (!clean) return 0;
  const parts = clean.split(":").map((n) => parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function extractRunsText(node) {
  if (!node || !Array.isArray(node.runs)) return "";
  return node.runs.map((r) => (r && r.text ? r.text : "")).join("").trim();
}

function collectInnerTubeTracks(obj, seenIds, seenTitles, out) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectInnerTubeTracks(item, seenIds, seenTitles, out);
    return;
  }

  const renderer = obj.playlistPanelVideoRenderer;
  if (renderer && typeof renderer === "object") {
    const vid = String(renderer.videoId || "").trim();
    const title = extractRunsText(renderer.title) || "YouTube Music Track";
    const subtitle = extractRunsText(renderer.shortBylineText) || extractRunsText(renderer.longBylineText) || "YouTube Music";
    const lengthText = extractRunsText(renderer.lengthText);
    const thumbs = renderer.thumbnail && Array.isArray(renderer.thumbnail.thumbnails) ? renderer.thumbnail.thumbnails : [];
    const artworkUrl = thumbs.length ? thumbs[thumbs.length - 1].url || null : null;
    const dedupKey = `${title.toLowerCase().trim()}|${subtitle.toLowerCase().trim()}`;

    if (VIDEO_ID_RE.test(vid) && !seenIds.has(vid) && !seenTitles.has(dedupKey)) {
      seenIds.add(vid);
      seenTitles.add(dedupKey);
      out.push({
        ytVideoId: vid,
        title,
        subtitle,
        artworkUrl,
        durationSec: parseDurationSeconds(lengthText),
      });
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      collectInnerTubeTracks(val, seenIds, seenTitles, out);
    }
  }
}

/**
 * Create a zero-dependency YouTube Music playlist resolver and cached yt-dlp audio streamer.
 */
function createYouTubeMusicService({
  cacheDir = null,
  cookiesPath = null,
  ytdlpPath = null,
  upstreamUrl = undefined,
  maxCacheFiles = 40,
  maxCacheBytes = 600 * 1024 * 1024,
  nodePath = process.execPath,
  fetchFn = fetch,
  execFileFn = childProcess.execFile,
  downloadTimeoutMs = 180000,
} = {}) {
  const resolvedCacheDir = path.resolve(
    cacheDir || process.env.SOUND_CASTER_YTM_CACHE_DIR || path.join(os.homedir(), "sound-caster-data", "ytm-cache")
  );
  fs.mkdirSync(resolvedCacheDir, { recursive: true });

  const resolvedCookiesPath = path.resolve(
    cookiesPath || process.env.SOUND_CASTER_YT_COOKIES || path.join(os.homedir(), ".cluster", "youtube-cookies.txt")
  );

  let cachedCookieState = { mtimeMs: -1, updatedAt: null, cookieHeader: "", sapisid: null, count: 0 };
  const inFlight = new Map();

  function loadCookies() {
    try {
      if (!fs.existsSync(resolvedCookiesPath)) {
        cachedCookieState = { mtimeMs: -1, updatedAt: null, cookieHeader: "", sapisid: null, count: 0 };
        return cachedCookieState;
      }
      const st = fs.statSync(resolvedCookiesPath);
      if (st.mtimeMs === cachedCookieState.mtimeMs) {
        return cachedCookieState;
      }
      const raw = fs.readFileSync(resolvedCookiesPath, "utf8");
      const parsed = parseNetscapeCookies(raw);
      cachedCookieState = {
        mtimeMs: st.mtimeMs,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        cookieHeader: parsed.cookieHeader,
        sapisid: parsed.sapisid,
        count: parsed.count,
      };
      return cachedCookieState;
    } catch {
      return { mtimeMs: -1, updatedAt: null, cookieHeader: "", sapisid: null, count: 0 };
    }
  }

  function resolveYtdlpPath() {
    const candidates = [
      ytdlpPath,
      process.env.YTDLP_BIN,
      path.join(os.homedir(), ".local", "bin", "yt-dlp"),
      "/usr/local/bin/yt-dlp",
      "/usr/bin/yt-dlp",
    ].filter(Boolean);
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          fs.accessSync(c, fs.constants.X_OK);
          return c;
        }
      } catch {}
    }
    return null;
  }

  function resolveUpstreamOrigin() {
    if (upstreamUrl === null || upstreamUrl === false || upstreamUrl === "") return null;
    if (typeof upstreamUrl === "string" && upstreamUrl.trim()) {
      return upstreamUrl.trim().replace(/\/+$/, "");
    }
    if (process.env.SOUND_CASTER_YTM_UPSTREAM) {
      return String(process.env.SOUND_CASTER_YTM_UPSTREAM).trim().replace(/\/+$/, "");
    }
    try {
      const siteCfg = appKit.loadSiteConfig();
      const scUrl = siteCfg && siteCfg.endpoints && siteCfg.endpoints.soundCasterUrl;
      if (scUrl) return String(scUrl).trim().replace(/\/+$/, "");
    } catch {}
    return null;
  }

  function runExecFile(bin, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      execFileFn(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || err).trim().slice(0, 400);
          return reject(new Error(detail || `${path.basename(bin)} failed`));
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
    });
  }

  async function resolveViaInnerTube({ videoId, listId }) {
    const origin = "https://music.youtube.com";
    const auth = loadCookies();
    const headers = {
      "Content-Type": "application/json",
      Origin: origin,
      Referer: `${origin}/`,
      "X-Origin": origin,
      "X-Goog-AuthUser": "0",
      "User-Agent": BROWSER_UA,
    };
    if (auth.cookieHeader) {
      headers.Cookie = auth.cookieHeader;
    }
    if (auth.sapisid) {
      headers.Authorization = buildSapisidAuthHeader(auth.sapisid, origin);
    }

    const body = {
      context: {
        client: {
          clientName: "WEB_REMIX",
          clientVersion: YTM_CLIENT_VERSION,
          hl: "en",
          gl: "US",
        },
      },
    };
    if (listId) body.playlistId = listId;
    if (videoId) body.videoId = videoId;

    const res = await fetchFn(`${origin}/youtubei/v1/next?prettyPrint=false`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`YouTube Music InnerTube next returned HTTP ${res.status}`);
    }
    const json = await res.json();
    const tracks = [];
    collectInnerTubeTracks(json, new Set(), new Set(), tracks);
    return tracks;
  }

  async function resolveViaYtdlp(url) {
    const bin = resolveYtdlpPath();
    if (!bin) return [];
    const args = ["--flat-playlist", "--no-warnings", "--js-runtimes", `node:${nodePath}`, "-J"];
    if (fs.existsSync(resolvedCookiesPath)) {
      args.push("--cookies", resolvedCookiesPath);
    }
    args.push(url);
    const { stdout } = await runExecFile(bin, args, 15000);
    const data = JSON.parse(stdout || "{}");
    const entries = Array.isArray(data.entries) && data.entries.length ? data.entries : data.id ? [data] : [];
    const out = [];
    const seen = new Set();
    for (const ent of entries) {
      const vid = String((ent && (ent.id || ent.url)) || "").trim();
      if (!VIDEO_ID_RE.test(vid) || seen.has(vid)) continue;
      seen.add(vid);
      out.push({
        ytVideoId: vid,
        title: String(ent.title || "YouTube Music Track").trim(),
        subtitle: String(ent.artist || ent.uploader || ent.channel || "YouTube Music").trim(),
        artworkUrl: Array.isArray(ent.thumbnails) && ent.thumbnails.length ? ent.thumbnails[ent.thumbnails.length - 1].url || null : null,
        durationSec: Number(ent.duration) || 0,
      });
    }
    return out;
  }

  async function resolvePlaylist(input) {
    const parsed = typeof input === "string" ? parseYouTubeUrl(input) : input;
    if (!parsed || (!parsed.videoId && !parsed.listId)) {
      throw new Error("Invalid YouTube or YouTube Music URL");
    }

    let tracks = [];
    try {
      tracks = await resolveViaInnerTube(parsed);
    } catch {}

    if (parsed.listId && tracks.length === 0) {
      try {
        tracks = await resolveViaYtdlp(parsed.url);
      } catch {}
    }

    if (tracks.length === 0 && !resolveYtdlpPath()) {
      const upstream = resolveUpstreamOrigin();
      if (upstream) {
        try {
          const upRes = await fetchFn(`${upstream}/api/ytm/resolve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: parsed.url }),
            signal: AbortSignal.timeout(12000),
          });
          if (upRes.ok) {
            const upJson = await upRes.json();
            if (Array.isArray(upJson && upJson.tracks) && upJson.tracks.length) {
              tracks = upJson.tracks;
            }
          }
        } catch {}
      }
    }

    if (!parsed.listId && parsed.videoId) {
      const match = tracks.find((t) => t.ytVideoId === parsed.videoId);
      if (match) {
        tracks = [match];
      } else {
        try {
          const single = await resolveViaYtdlp(parsed.url);
          if (single.length) tracks = [single[0]];
        } catch {}
      }
      if (tracks.length === 0) {
        tracks = [
          {
            ytVideoId: parsed.videoId,
            title: "YouTube Music Track",
            subtitle: "YouTube Music",
            artworkUrl: null,
            durationSec: 0,
          },
        ];
      }
    }

    return {
      ok: true,
      listId: parsed.listId || null,
      videoId: parsed.videoId || null,
      isMusic: Boolean(parsed.isMusic),
      tracks,
    };
  }

  function findCachedAudioFile(videoId) {
    for (const ext of CACHE_EXTS) {
      const absPath = path.join(resolvedCacheDir, `${videoId}${ext}`);
      try {
        if (!fs.existsSync(absPath)) continue;
        const st = fs.statSync(absPath);
        if (st.isFile() && st.size > 32768) {
          const now = new Date();
          try {
            fs.utimesSync(absPath, now, now);
          } catch {}
          return {
            videoId,
            absPath,
            contentType: AUDIO_EXT_MIME[ext] || "audio/mp4",
            sizeBytes: st.size,
            cached: true,
          };
        }
      } catch {}
    }
    return null;
  }

  function listCacheEntries() {
    const entries = [];
    try {
      for (const name of fs.readdirSync(resolvedCacheDir)) {
        const ext = path.extname(name).toLowerCase();
        if (!AUDIO_EXT_MIME[ext]) continue;
        if (name.includes(".tmp-") || /\.\d+\.\d+\./.test(name)) continue;
        const absPath = path.join(resolvedCacheDir, name);
        try {
          const st = fs.statSync(absPath);
          if (st.isFile()) {
            entries.push({ absPath, size: st.size, mtimeMs: st.mtimeMs });
          }
        } catch {}
      }
    } catch {}
    return entries;
  }

  function pruneCache() {
    const entries = listCacheEntries().sort((a, b) => a.mtimeMs - b.mtimeMs);
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    while (entries.length > maxCacheFiles || totalBytes > maxCacheBytes) {
      const oldest = entries.shift();
      if (!oldest) break;
      try {
        fs.unlinkSync(oldest.absPath);
        totalBytes -= oldest.size;
      } catch {}
    }
  }

  async function downloadAudioFile(videoId) {
    const existing = findCachedAudioFile(videoId);
    if (existing) return existing;

    const bin = resolveYtdlpPath();
    if (!bin) {
      const upstream = resolveUpstreamOrigin();
      if (!upstream) {
        throw new Error("yt-dlp is not installed on this node and no YouTube Music upstream is configured");
      }
      return {
        videoId,
        remoteStreamUrl: `${upstream}/stream/ytm/${encodeURIComponent(videoId)}`,
        contentType: "audio/mp4",
        remote: true,
      };
    }

    const prefix = `${videoId}.${process.pid}.${Date.now()}`;
    const tmpTemplate = path.join(resolvedCacheDir, `${prefix}.%(ext)s`);
    const args = [
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      "--js-runtimes",
      `node:${nodePath}`,
      "-f",
      "141/140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio",
    ];
    if (fs.existsSync(resolvedCookiesPath)) {
      args.push("--cookies", resolvedCookiesPath);
    }
    args.push("-o", tmpTemplate, `https://music.youtube.com/watch?v=${videoId}`);

    try {
      await runExecFile(bin, args, downloadTimeoutMs);
      const files = fs.readdirSync(resolvedCacheDir).filter((f) => f.startsWith(`${prefix}.`) && !f.endsWith(".part"));
      let pickedFile = null;
      for (const f of files) {
        const ext = path.extname(f).toLowerCase();
        if (AUDIO_EXT_MIME[ext]) {
          pickedFile = f;
          break;
        }
      }
      if (!pickedFile && files.length) pickedFile = files[0];
      if (!pickedFile) {
        throw new Error(`yt-dlp produced no audio file for ${videoId}`);
      }
      const tmpAbs = path.join(resolvedCacheDir, pickedFile);
      const ext = path.extname(pickedFile).toLowerCase() || ".m4a";
      const finalAbs = path.join(resolvedCacheDir, `${videoId}${ext}`);
      const st = fs.statSync(tmpAbs);
      if (st.size <= 32768) {
        throw new Error(`Downloaded audio for ${videoId} was unexpectedly small (${st.size} bytes)`);
      }
      fs.renameSync(tmpAbs, finalAbs);
      pruneCache();
      return {
        videoId,
        absPath: finalAbs,
        contentType: AUDIO_EXT_MIME[ext] || "audio/mp4",
        sizeBytes: st.size,
        cached: false,
      };
    } finally {
      try {
        for (const f of fs.readdirSync(resolvedCacheDir)) {
          if (f.startsWith(`${prefix}.`)) {
            fs.unlinkSync(path.join(resolvedCacheDir, f));
          }
        }
      } catch {}
    }
  }

  async function ensureAudioFile(videoId) {
    const cleanId = String(videoId || "").trim();
    if (!VIDEO_ID_RE.test(cleanId)) {
      throw new Error(`Invalid YouTube videoId '${videoId}'`);
    }
    const cached = findCachedAudioFile(cleanId);
    if (cached) return cached;

    if (inFlight.has(cleanId)) {
      return inFlight.get(cleanId);
    }
    const p = downloadAudioFile(cleanId).finally(() => {
      inFlight.delete(cleanId);
    });
    inFlight.set(cleanId, p);
    return p;
  }

  function prefetch(videoId) {
    if (!resolveYtdlpPath()) return;
    if (!VIDEO_ID_RE.test(String(videoId || "").trim())) return;
    ensureAudioFile(videoId).catch(() => {});
  }

  function getAuthStatus() {
    const auth = loadCookies();
    const bin = resolveYtdlpPath();
    return {
      configured: Boolean(auth.cookieHeader && auth.sapisid),
      hasSapisid: Boolean(auth.sapisid),
      cookiesPath: resolvedCookiesPath,
      updatedAt: auth.updatedAt,
      ytdlpAvailable: Boolean(bin),
      ytdlpPath: bin,
      cacheCount: listCacheEntries().length,
    };
  }

  return {
    cacheDir: resolvedCacheDir,
    cookiesPath: resolvedCookiesPath,
    parseYouTubeUrl,
    resolveYtdlpPath,
    resolveUpstreamOrigin,
    resolvePlaylist,
    ensureAudioFile,
    prefetch,
    getAuthStatus,
  };
}

module.exports = {
  AUDIO_EXT_MIME,
  parseYouTubeUrl,
  parseNetscapeCookies,
  buildSapisidAuthHeader,
  createYouTubeMusicService,
};
