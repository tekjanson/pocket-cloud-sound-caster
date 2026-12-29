"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const AUDIO_EXT_MIME = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
};

const DEFAULT_PRESETS = [
  {
    id: "preset:somafm-groove",
    title: "SomaFM · Groove Salad",
    subtitle: "Ambient / Downtempo Beats",
    url: "https://ice1.somafm.com/groovesalad-256-mp3",
    contentType: "audio/mpeg",
    sourceKind: "live",
    category: "radio",
  },
  {
    id: "preset:somafm-dronezone",
    title: "SomaFM · Drone Zone",
    subtitle: "Deep Ambient Space Textures",
    url: "https://ice1.somafm.com/dronezone-256-mp3",
    contentType: "audio/mpeg",
    sourceKind: "live",
    category: "radio",
  },
  {
    id: "preset:somafm-lush",
    title: "SomaFM · Lush",
    subtitle: "Sensuous & Mellow Vocals",
    url: "https://ice1.somafm.com/lush-128-mp3",
    contentType: "audio/mpeg",
    sourceKind: "live",
    category: "radio",
  },
  {
    id: "preset:somafm-defcon",
    title: "SomaFM · DEF CON Radio",
    subtitle: "Electronic / Hacker Beats",
    url: "https://ice1.somafm.com/defcon-256-mp3",
    contentType: "audio/mpeg",
    sourceKind: "live",
    category: "radio",
  },
  {
    id: "preset:christmas-classics",
    title: "YouTube Music · Classic Christmas",
    subtitle: "Ad-Free YouTube Premium Holiday Classics",
    url: "https://music.youtube.com/playlist?list=RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig&v=TFsZy9t-qDc",
    contentType: "audio/mp4",
    sourceKind: "file",
    category: "youtube-music",
  },
  {
    id: "preset:bedtime-audiobook",
    title: "YouTube Music · Bedtime Audiobook",
    subtitle: "Harry Potter Music & Ambience Playlist",
    url: "https://music.youtube.com/playlist?list=PLWxRuC-nBfjPCP18-aGwFn4goMNqqtkD4",
    contentType: "audio/mp4",
    sourceKind: "file",
    category: "youtube-music",
  },
  {
    id: "preset:bunny-ms-rachel",
    title: "YouTube Music · Ms Rachel (Bunny Button)",
    subtitle: "Hop Little Bunnies & Kids Songs",
    url: "https://music.youtube.com/watch?v=gngPQ771Ahk",
    contentType: "audio/mp4",
    sourceKind: "file",
    category: "youtube-music",
  },
  {
    id: "preset:tone-pink",
    title: "Local Pink Noise (Sleep)",
    subtitle: "100% Local Offline Audio",
    tone: "pink",
    contentType: "audio/wav",
    sourceKind: "file",
    category: "local",
  },
  {
    id: "preset:tone-brown",
    title: "Local Brown Noise (Deep Sleep)",
    subtitle: "100% Local Offline Audio",
    tone: "brown",
    contentType: "audio/wav",
    sourceKind: "file",
    category: "local",
  },
  {
    id: "preset:chime-dinner",
    title: "Dinner Bell Chime",
    subtitle: "100% Local House Chime",
    tone: "dinner",
    contentType: "audio/wav",
    sourceKind: "file",
    category: "chime",
  },
  {
    id: "preset:chime-pa",
    title: "PA Broadcast Chime",
    subtitle: "100% Local House Chime",
    tone: "pa",
    contentType: "audio/wav",
    sourceKind: "file",
    category: "chime",
  },
];

function sha1Short(str) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex").slice(0, 12);
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || "track.mp3")).replace(/[^a-zA-Z0-9._ -]+/g, "_").trim();
  return base || `audio_${Date.now()}.mp3`;
}

function createLibrary({ dataDir = null, extraDirs = [] } = {}) {
  const rootDir = path.resolve(
    dataDir || process.env.SOUND_CASTER_DATA_DIR || path.join(os.homedir(), "sound-caster-data")
  );
  const musicDir = path.join(rootDir, "music");
  const clipsDir = path.join(rootDir, "clips");
  const presetsPath = path.join(rootDir, "presets.json");

  fs.mkdirSync(musicDir, { recursive: true });
  fs.mkdirSync(clipsDir, { recursive: true });

  const envExtra = String(process.env.MUSIC_DIRS || "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const scanDirs = [musicDir, ...extraDirs, ...envExtra].map((d) => path.resolve(d));

  const tracksById = new Map();
  const clipsById = new Map();

  const AUTO_SEED_PRESET_IDS = new Set(["preset:christmas-classics", "preset:bedtime-audiobook", "preset:bunny-ms-rachel"]);

  function loadPresets() {
    try {
      if (fs.existsSync(presetsPath)) {
        const parsed = JSON.parse(fs.readFileSync(presetsPath, "utf8"));
        if (Array.isArray(parsed) && parsed.length) {
          let changed = false;
          const xmasDef = DEFAULT_PRESETS.find((d) => d.id === "preset:christmas-classics");
          const filtered = [];
          for (const p of parsed) {
            if (!p) continue;
            if (p.id === "preset:ytm-classic-christmas") {
              changed = true;
              continue;
            }
            if (p.id === "preset:owl-ms-rachel") {
              changed = true;
              continue;
            }
            if (
              p.id === "preset:christmas-classics" &&
              xmasDef &&
              (String(p.url || "").includes("181fm.com") || p.category !== "youtube-music")
            ) {
              filtered.push({ ...xmasDef });
              changed = true;
              continue;
            }
            filtered.push(p);
          }
          const existingIds = new Set(filtered.map((p) => p && p.id).filter(Boolean));
          for (const def of DEFAULT_PRESETS) {
            if (AUTO_SEED_PRESET_IDS.has(def.id) && !existingIds.has(def.id)) {
              filtered.push({ ...def });
              changed = true;
            }
          }
          if (changed) {
            try {
              fs.writeFileSync(presetsPath, JSON.stringify(filtered, null, 2) + "\n", "utf8");
            } catch {}
          }
          return filtered;
        }
      }
    } catch {}
    try {
      fs.writeFileSync(presetsPath, JSON.stringify(DEFAULT_PRESETS, null, 2) + "\n", "utf8");
    } catch {}
    return DEFAULT_PRESETS.slice();
  }

  let presets = loadPresets();

  function savePresets() {
    const tmp = `${presetsPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(presets, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, presetsPath);
  }

  function scanDirRecursive(baseDir, currentDir, depth = 0, out = []) {
    if (depth > 4) return out;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const abs = path.join(currentDir, ent.name);
      if (ent.isDirectory()) {
        scanDirRecursive(baseDir, abs, depth + 1, out);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!AUDIO_EXT_MIME[ext]) continue;
        let st;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        const relPath = path.relative(baseDir, abs).replace(/\\/g, "/");
        const id = `trk_${sha1Short(abs)}`;
        const title = ent.name.slice(0, ent.name.length - ext.length).replace(/[_]+/g, " ");
        const folder = path.dirname(relPath);
        out.push({
          id,
          title,
          filename: ent.name,
          relPath,
          folder: folder === "." ? "Local Library" : folder,
          ext: ext.slice(1),
          contentType: AUDIO_EXT_MIME[ext],
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          writable: baseDir === musicDir,
          absPath: abs,
        });
      }
    }
    return out;
  }

  function listTracks() {
    tracksById.clear();
    const all = [];
    for (const dir of scanDirs) {
      if (!fs.existsSync(dir)) continue;
      const items = scanDirRecursive(dir, dir, 0, []);
      for (const item of items) {
        if (!tracksById.has(item.id)) {
          tracksById.set(item.id, item);
          all.push(item);
        }
      }
    }
    all.sort((a, b) => a.folder.localeCompare(b.folder) || a.title.localeCompare(b.title));
    return all.map(({ absPath, ...pub }) => pub);
  }

  function getTrack(trackId) {
    if (!tracksById.has(trackId)) listTracks();
    return tracksById.get(trackId) || null;
  }

  function saveUpload(filename, buffer) {
    const clean = sanitizeFilename(filename);
    const ext = path.extname(clean).toLowerCase();
    if (!AUDIO_EXT_MIME[ext]) {
      throw new Error(`Unsupported audio extension '${ext || "unknown"}' (supported: mp3, flac, wav, m4a, aac, ogg)`);
    }
    const dest = path.resolve(musicDir, clean);
    if (!dest.startsWith(musicDir + path.sep)) {
      throw new Error("Invalid upload filename");
    }
    fs.writeFileSync(dest, buffer);
    listTracks();
    const id = `trk_${sha1Short(dest)}`;
    const trk = tracksById.get(id);
    if (!trk) throw new Error("Failed indexing uploaded track");
    const { absPath, ...pub } = trk;
    return pub;
  }

  function deleteTrack(trackId) {
    const trk = getTrack(trackId);
    if (!trk) throw new Error("Track not found");
    if (!trk.writable) throw new Error("Cannot delete track from read-only external directory");
    fs.unlinkSync(trk.absPath);
    tracksById.delete(trackId);
    return { ok: true, deletedId: trackId };
  }

  function pruneClips() {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [cid, info] of clipsById.entries()) {
      if (info.createdAtMs < cutoff) {
        clipsById.delete(cid);
        try {
          if (fs.existsSync(info.absPath)) fs.unlinkSync(info.absPath);
        } catch {}
      }
    }
    while (clipsById.size > 40) {
      const oldestKey = clipsById.keys().next().value;
      const info = clipsById.get(oldestKey);
      clipsById.delete(oldestKey);
      try {
        if (info && fs.existsSync(info.absPath)) fs.unlinkSync(info.absPath);
      } catch {}
    }
  }

  function saveClip(buffer, { contentType = "audio/wav", ext = ".wav", title = "Intercom Clip", durationSec = 4 } = {}) {
    pruneClips();
    const safeExt = ext.startsWith(".") ? ext : `.${ext}`;
    const clipId = `clip_${Date.now()}_${crypto.randomBytes(3).toString("hex")}${safeExt}`;
    const absPath = path.join(clipsDir, clipId);
    fs.writeFileSync(absPath, buffer);
    const meta = {
      clipId,
      absPath,
      contentType,
      title,
      durationSec,
      sizeBytes: buffer.length,
      createdAtMs: Date.now(),
    };
    clipsById.set(clipId, meta);
    return meta;
  }

  function getClip(clipId) {
    const clean = path.basename(String(clipId || ""));
    if (!clean) return null;
    const hit = clipsById.get(clean);
    if (hit && fs.existsSync(hit.absPath)) return hit;
    const absPath = path.join(clipsDir, clean);
    if (fs.existsSync(absPath)) {
      const ext = path.extname(clean).toLowerCase();
      return {
        clipId: clean,
        absPath,
        contentType: AUDIO_EXT_MIME[ext] || "audio/wav",
        sizeBytes: fs.statSync(absPath).size,
      };
    }
    return null;
  }

  function streamFileWithRange(req, res, absPath, contentType) {
    if (!absPath || !fs.existsSync(absPath)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    const stat = fs.statSync(absPath);
    const total = stat.size;
    const range = req.headers.range;

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
      if (!m) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        return res.end();
      }
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
      if (isNaN(start) || isNaN(end) || start > end || start >= total) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
        "Content-Type": contentType || "audio/mpeg",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-cache",
      });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(absPath, { start, end }).pipe(res);
    }

    res.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Length": String(total),
      "Content-Type": contentType || "audio/mpeg",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache",
    });
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(absPath).pipe(res);
  }

  function listPresets() {
    return presets.slice();
  }

  function getPreset(presetId) {
    return presets.find((p) => p.id === presetId) || null;
  }

  function addPreset({ title, subtitle = "Custom Stream", url, contentType = "audio/mpeg", sourceKind = "live" }) {
    if (!title || !url) throw new Error("Preset requires title and url");
    const id = `preset:custom-${sha1Short(url + Date.now())}`;
    const item = {
      id,
      title: String(title).trim(),
      subtitle: String(subtitle || "Custom Stream").trim(),
      url: String(url).trim(),
      contentType: String(contentType || "audio/mpeg"),
      sourceKind: sourceKind === "file" ? "file" : "live",
      category: "custom",
    };
    presets.push(item);
    savePresets();
    return item;
  }

  function deletePreset(presetId) {
    const idx = presets.findIndex((p) => p.id === presetId);
    if (idx === -1) throw new Error("Preset not found");
    presets.splice(idx, 1);
    savePresets();
    return { ok: true, deletedId: presetId };
  }

  return {
    rootDir,
    musicDir,
    clipsDir,
    listTracks,
    getTrack,
    saveUpload,
    deleteTrack,
    saveClip,
    getClip,
    streamFileWithRange,
    listPresets,
    getPreset,
    addPreset,
    deletePreset,
  };
}

module.exports = {
  AUDIO_EXT_MIME,
  DEFAULT_PRESETS,
  createLibrary,
};
