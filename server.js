"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { createLibrary } = require("./lib/library");
const { createTtsService } = require("./lib/tts");
const { createYouTubeMusicService } = require("./lib/youtube-music");
const { createCastManager, resolveLanIp } = require("./lib/cast-manager");
const { generateChimeWav, generateAmbientWav } = require("./lib/wav-synth");
const { ensureSelfSignedCert } = require("./lib/tls-cert");

const eventBus = loadShared("event-bus");
const commandBus = loadShared("command-bus");
const appKit = loadShared("app-kit");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const normalizeBasePath = appKit.normalizeBasePath;
const stripBasePath = appKit.stripBasePath;
const sendJson = (res, statusCode, payload) => appKit.sendJson(res, statusCode, payload);

function readRawBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Upload body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function createSoundCasterApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "3600", 10) || 3600;
  const disableHttps = Boolean(opts.httpsPort === 0 || process.env.DISABLE_HTTPS === "1");
  const httpsPort = disableHttps
    ? 0
    : opts.httpsPort !== undefined
      ? opts.httpsPort
      : parseInt(process.env.HTTPS_PORT || "3643", 10) || 3643;
  const basePath = normalizeBasePath(opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/sound-caster");
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const clusterAgentUrl = opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080";
  const lanIp = opts.streamHost || resolveLanIp();
  let activeHttpsPort = null;
  let activeTlsSource = null;

  const siteCfg = appKit.loadSiteConfig();
  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "sound-caster",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://${lanIp}:${port}${basePath}/`,
        capabilities: ["google-cast", "multi-room-audio", "mic-intercom", "local-tts"],
        primaryHost: process.env.MQTT_HOST || (siteCfg.endpoints && siteCfg.endpoints.mqttHost) || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || (siteCfg.endpoints && siteCfg.endpoints.mqttFallbackHost) || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl,
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const library = opts.library || createLibrary({ dataDir: opts.dataDir || null });
  const tts = opts.tts || createTtsService({ clusterAgentUrl, clusterToken: process.env.CLUSTER_TOKEN || "" });
  const ytm = opts.ytm || createYouTubeMusicService({
    cacheDir: path.join(library.rootDir, "ytm-cache"),
    cookiesPath: opts.ytCookiesPath,
    ytdlpPath: opts.ytdlpPath,
    upstreamUrl: opts.ytUpstreamUrl,
  });
  const manager = createCastManager({
    port,
    basePath,
    nodeId,
    clusterAgentUrl,
    bus,
    library,
    tts,
    ytm,
    driver: opts.driver,
    discoverFn: opts.discoverFn,
    discoverIntervalMs: opts.discoverIntervalMs !== undefined ? opts.discoverIntervalMs : 60000,
    pollIntervalMs: opts.pollIntervalMs !== undefined ? opts.pollIntervalMs : 10000,
    streamHost: lanIp,
    castCacheFile: opts.castCacheFile,
    buttonTriggers: opts.buttonTriggers,
    enableButtonTriggers: opts.enableButtonTriggers,
  });

  const cmdProvider = commandBus.createCommandProvider({
    bus,
    app: "sound-caster",
    instanceId: nodeId,
    version: PKG_VERSION,
    httpBaseUrl: `http://127.0.0.1:${port}${basePath}`,
    log: (msg) => console.log(msg),
    actions: [
      {
        id: "sound.announce",
        domain: "sound",
        scope: "speakers",
        action: "announce",
        title: "Announce TTS over speakers",
        description: "Synthesize and play a spoken announcement on Google Cast speakers",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["announce", "intercom announce", "speak on speakers"],
        paramsSchema: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1 },
            targetId: { type: "string" },
            chime: { type: "string" },
            volume: { type: "number" },
          },
        },
        handler: async (params) => {
          const out = await manager.announceText(params);
          return { ...out, summary: out.ok ? `Announced: ${String(params.text).slice(0, 60)}` : out.error };
        },
      },
      {
        id: "sound.volume",
        domain: "sound",
        scope: "speakers",
        action: "volume",
        title: "Set speaker volume",
        description: "Set or mute volume on a Google Cast speaker or group",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["speaker volume", "set speaker volume"],
        paramsSchema: {
          type: "object",
          properties: {
            targetId: { type: "string" },
            sessionId: { type: "string" },
            volume: { type: "number", minimum: 0, maximum: 100 },
            muted: { type: "boolean" },
          },
        },
        handler: async (params) => {
          const action = typeof params.muted === "boolean" ? "mute" : "volume";
          const out = await manager.control({
            targetId: params.targetId || null,
            sessionId: params.sessionId || null,
            action,
            value: params.volume ?? params.value ?? null,
            muted: params.muted ?? null,
          });
          return { ...out, summary: out.ok ? `Speaker ${action} updated` : out.error };
        },
      },
      {
        id: "sound.play",
        domain: "sound",
        scope: "speakers",
        action: "play",
        title: "Play audio on speakers",
        description: "Play a library track, preset, tone, or URL on Google Cast speakers",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["play sound", "play music on speakers"],
        paramsSchema: {
          type: "object",
          properties: {
            targetId: { type: "string" },
            trackId: { type: "string" },
            presetId: { type: "string" },
            url: { type: "string" },
            tone: { type: "string" },
          },
        },
        handler: async (params) => {
          const out = await manager.play(params);
          return { ...out, summary: out.ok ? "Playback started on speakers" : out.error };
        },
      },
      {
        id: "sound.stop",
        domain: "sound",
        scope: "speakers",
        action: "stop",
        title: "Stop speaker playback",
        description: "Stop active Google Cast speaker playback",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["stop speakers", "stop music"],
        paramsSchema: {
          type: "object",
          properties: { targetId: { type: "string" }, sessionId: { type: "string" } },
        },
        handler: async (params) => {
          const out = await manager.control({
            targetId: params.targetId || null,
            sessionId: params.sessionId || null,
            action: "stop",
          });
          return { ...out, summary: out.ok ? "Stopped speaker playback" : out.error };
        },
      },
      {
        id: "sound.speakers.list",
        domain: "sound",
        scope: "speakers",
        action: "list",
        title: "List speakers and groups",
        description: "List discovered Google Cast speakers, groups, and active sessions",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["list speakers", "show speakers"],
        paramsSchema: { type: "object", properties: {} },
        handler: async () => {
          const targets = manager.getTargets();
          return { ok: true, targets, count: targets.length, summary: `Found ${targets.length} speaker target(s)` };
        },
      },
    ],
  });

  const sseClients = new Set();
  function broadcastSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  let overviewBroadcastTimer = null;
  function getHttpsOrigin() {
    return activeHttpsPort ? `https://${lanIp}:${activeHttpsPort}${basePath}` : null;
  }

  function getClusterHttpsOrigin() {
    return `https://pocket-cloud.local:8443${basePath}`;
  }

  function buildOverviewPayload() {
    const mq = bus && bus.getSnapshot ? bus.getSnapshot() : { connected: false };
    return {
      ...manager.getOverview(),
      version: PKG_VERSION,
      nodeId,
      httpsOrigin: getHttpsOrigin(),
      clusterHttpsOrigin: getClusterHttpsOrigin(),
      tlsSource: activeTlsSource,
      ytmAuth: ytm.getAuthStatus(),
      mqtt: {
        connected: Boolean(mq.connected),
        host: mq.activeHost || null,
        port: mq.port || 1883,
      },
    };
  }

  manager.on("change", () => {
    if (overviewBroadcastTimer) return;
    overviewBroadcastTimer = setTimeout(() => {
      overviewBroadcastTimer = null;
      broadcastSse("overview", buildOverviewPayload());
    }, 80);
  });

  function serveStatic(relPath, res, req) {
    if (String(relPath || "").startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(__dirname, relPath.slice("/shared-ui/".length), res, req);
    }
    return appKit.serveStaticFile(PUBLIC_DIR, relPath === "/" || !relPath ? "index.html" : relPath, res, {
      req,
      cacheControl: "no-cache",
    });
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const targets = manager.getTargets();
        const mq = bus && bus.getSnapshot ? bus.getSnapshot() : { connected: false };
        return sendJson(res, 200, {
          ok: true,
          app: "sound-caster",
          version: PKG_VERSION,
          nodeId,
          streamOrigin: manager.streamOrigin,
          httpsOrigin: getHttpsOrigin(),
          clusterHttpsOrigin: getClusterHttpsOrigin(),
          tlsSource: activeTlsSource,
          mqttConnected: Boolean(mq.connected),
          mqttHost: mq.activeHost || null,
          speakersCount: targets.filter((t) => !t.isGroup).length,
          groupsCount: targets.filter((t) => t.isGroup).length,
          intercomsCount: manager.listIntercoms().length,
          ytmAuth: ytm.getAuthStatus(),
        });
      }

      if (p === "/api/overview" && req.method === "GET") {
        return sendJson(res, 200, buildOverviewPayload());
      }

      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(`event: overview\ndata: ${JSON.stringify(buildOverviewPayload())}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (p === "/api/discover" && req.method === "POST") {
        const targets = await manager.discover();
        return sendJson(res, 200, { ok: true, targets });
      }

      if (p === "/api/play" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (body.source === "disc") {
          const out = await manager.playDiscAudio(body);
          return sendJson(res, 200, out);
        }
        const out = await manager.play(body);
        return sendJson(res, 200, out);
      }

      if (p === "/api/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await manager.control(body);
        return sendJson(res, 200, out);
      }

      if (p === "/api/switch-target" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await manager.switchTarget(body);
        return sendJson(res, 200, out);
      }

      if (p === "/api/queue" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (body.action === "playIndex") {
          const out = await manager.playQueueIndex(Number(body.index || 0), body.targetId || null);
          return sendJson(res, 200, out);
        }
        const q = manager.manageQueue(body);
        return sendJson(res, 200, { ok: true, queue: q });
      }

      if (p === "/api/library" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, tracks: library.listTracks() });
      }

      if (p === "/api/library/upload" && req.method === "POST") {
        const filename = req.headers["x-filename"] || urlObj.searchParams.get("filename") || `upload_${Date.now()}.mp3`;
        const buf = await readRawBody(req, 64 * 1024 * 1024);
        if (!buf.length) return sendJson(res, 400, { error: "Empty upload payload" });
        const track = library.saveUpload(decodeURIComponent(String(filename)), buf);
        broadcastSse("overview", manager.getOverview());
        return sendJson(res, 200, { ok: true, track });
      }

      if (p.startsWith("/api/library/") && req.method === "DELETE") {
        const trackId = decodeURIComponent(p.slice("/api/library/".length));
        const out = library.deleteTrack(trackId);
        broadcastSse("overview", manager.getOverview());
        return sendJson(res, 200, out);
      }

      if (p === "/api/presets" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, presets: library.listPresets() });
      }

      if (p === "/api/presets" && req.method === "POST") {
        const body = await readJsonBody(req);
        const preset = library.addPreset(body);
        broadcastSse("overview", manager.getOverview());
        return sendJson(res, 200, { ok: true, preset });
      }

      if (p.startsWith("/api/presets/") && req.method === "DELETE") {
        const presetId = decodeURIComponent(p.slice("/api/presets/".length));
        const out = library.deletePreset(presetId);
        broadcastSse("overview", manager.getOverview());
        return sendJson(res, 200, out);
      }

      if (p === "/api/intercoms" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, intercoms: manager.listIntercoms() });
      }

      if (p === "/api/intercoms" && req.method === "POST") {
        const body = await readJsonBody(req);
        const channel = manager.createIntercom(body);
        broadcastSse("overview", buildOverviewPayload());
        return sendJson(res, 200, { ok: true, channel });
      }

      const icClipMatch = p.match(/^\/api\/intercoms\/([^/]+)\/clip$/);
      if (icClipMatch && req.method === "POST") {
        const channelId = decodeURIComponent(icClipMatch[1]);
        const direction = urlObj.searchParams.get("direction") || "AtoB";
        const chime = urlObj.searchParams.get("chime");
        const volume = urlObj.searchParams.get("volume");
        const rawType = String(req.headers["content-type"] || "audio/wav").split(";")[0].trim().toLowerCase();
        const ext = rawType.includes("mp4") || rawType.includes("m4a")
          ? ".m4a"
          : rawType.includes("mpeg") || rawType.includes("mp3")
            ? ".mp3"
            : rawType.includes("ogg")
              ? ".ogg"
              : ".wav";
        const buf = await readRawBody(req, 16 * 1024 * 1024);
        const out = await manager.sendIntercomChannelClip({
          channelId,
          direction,
          buffer: buf,
          contentType: rawType || "audio/wav",
          ext,
          chime,
          volume,
        });
        return sendJson(res, 200, out);
      }

      if (p.startsWith("/api/intercoms/") && req.method === "DELETE") {
        const channelId = decodeURIComponent(p.slice("/api/intercoms/".length));
        const out = manager.deleteIntercom(channelId);
        broadcastSse("overview", buildOverviewPayload());
        return sendJson(res, 200, out);
      }

      if (p === "/api/intercom/clip" && req.method === "POST") {
        const targetId = urlObj.searchParams.get("targetId") || null;
        const chime = urlObj.searchParams.get("chime") || "pa";
        const volume = urlObj.searchParams.get("volume");
        const title = urlObj.searchParams.get("title") || "Voice Intercom";
        const rawType = String(req.headers["content-type"] || "audio/wav").split(";")[0].trim().toLowerCase();
        const ext = rawType.includes("mp4") || rawType.includes("m4a")
          ? ".m4a"
          : rawType.includes("mpeg") || rawType.includes("mp3")
            ? ".mp3"
            : rawType.includes("ogg")
              ? ".ogg"
              : ".wav";
        const buf = await readRawBody(req, 16 * 1024 * 1024);
        const out = await manager.castIntercomClip({
          buffer: buf,
          contentType: rawType || "audio/wav",
          ext,
          targetId,
          chime,
          volume,
          title,
        });
        return sendJson(res, 200, out);
      }

      if (p === "/api/cmd/execute" && req.method === "POST") {
        const body = await readJsonBody(req);
        return cmdProvider.handleHttpExecute(req, res, body);
      }

      if (p === "/api/announce" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await manager.announceText(body);
        return sendJson(res, 200, out);
      }

      if (p === "/api/ytm/resolve" && req.method === "POST") {
        const body = await readJsonBody(req);
        const parsed = ytm.parseYouTubeUrl(body && body.url);
        if (!parsed) return sendJson(res, 400, { ok: false, error: "Invalid YouTube or YouTube Music URL" });
        const out = await ytm.resolvePlaylist(parsed);
        return sendJson(res, 200, out);
      }

      if (p.startsWith("/stream/ytm/") && (req.method === "GET" || req.method === "HEAD")) {
        const videoId = decodeURIComponent(p.slice("/stream/ytm/".length)).replace(/\.[a-z0-9]+$/i, "");
        const entry = await ytm.ensureAudioFile(videoId);
        if (entry && entry.absPath) {
          return library.streamFileWithRange(req, res, entry.absPath, entry.contentType);
        }
        if (entry && entry.remoteStreamUrl) {
          res.writeHead(302, { Location: entry.remoteStreamUrl });
          return res.end();
        }
        return sendJson(res, 404, { error: "YouTube Music stream unavailable" });
      }

      if (p.startsWith("/stream/track/") && (req.method === "GET" || req.method === "HEAD")) {
        const trackId = decodeURIComponent(p.slice("/stream/track/".length));
        const trk = library.getTrack(trackId);
        if (!trk) return sendJson(res, 404, { error: "Track not found" });
        return library.streamFileWithRange(req, res, trk.absPath, trk.contentType);
      }

      if (p.startsWith("/stream/clip/") && (req.method === "GET" || req.method === "HEAD")) {
        const clipId = decodeURIComponent(p.slice("/stream/clip/".length));
        const clip = library.getClip(clipId);
        if (!clip) return sendJson(res, 404, { error: "Clip not found" });
        return library.streamFileWithRange(req, res, clip.absPath, clip.contentType);
      }

      if (p.startsWith("/stream/tone/") && (req.method === "GET" || req.method === "HEAD")) {
        const kind = decodeURIComponent(p.slice("/stream/tone/".length)).replace(/\.wav$/i, "");
        const wav = (kind === "pink" || kind === "brown" || kind === "white")
          ? generateAmbientWav(kind, 45)
          : generateChimeWav(kind || "pa");
        if (!wav) return sendJson(res, 404, { error: "Unknown tone" });
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": String(wav.length),
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") return res.end();
        return res.end(wav);
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(p, res, req);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  const server = http.createServer(handleRequest);
  let httpsServer = null;

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    cmdProvider.start();
    manager.start();
    await new Promise((resolve) => server.listen(port, "0.0.0.0", resolve));
    if (httpsPort !== 0) {
      const creds = ensureSelfSignedCert({
        certDir: path.join(library.rootDir, "tls"),
        lanIp,
        clusterTlsDir: opts.clusterTlsDir || null,
      });
      if (creds) {
        try {
          httpsServer = https.createServer({ key: creds.key, cert: creds.cert }, handleRequest);
          await new Promise((resolve, reject) => {
            httpsServer.once("error", reject);
            httpsServer.listen(httpsPort, "0.0.0.0", () => {
              httpsServer.removeListener("error", reject);
              activeHttpsPort = httpsServer.address().port;
              activeTlsSource = creds.source || "self-signed";
              resolve();
            });
          });
        } catch {
          httpsServer = null;
          activeHttpsPort = null;
          activeTlsSource = null;
        }
      }
    }
    const boundPort = (server.address() && server.address().port) || port;
    return { port: boundPort, httpsPort: activeHttpsPort, tlsSource: activeTlsSource, basePath, streamOrigin: manager.streamOrigin, httpsOrigin: getHttpsOrigin() };
  }

  async function stop() {
    if (overviewBroadcastTimer) {
      clearTimeout(overviewBroadcastTimer);
      overviewBroadcastTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    await manager.stop();
    cmdProvider.stop();
    if (bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(() => resolve()));
    if (httpsServer) {
      await new Promise((resolve) => httpsServer.close(() => resolve()));
      httpsServer = null;
      activeHttpsPort = null;
    }
  }

  return {
    server,
    get httpsServer() {
      return httpsServer;
    },
    bus,
    library,
    manager,
    start,
    stop,
  };
}

if (require.main === module) {
  const app = createSoundCasterApp();
  app.start().then((info) => {
    console.log(
      `[sound-caster] Listening on :${info.port}${info.basePath}` +
        (info.httpsOrigin ? ` and ${info.httpsOrigin}` : "") +
        ` (streamOrigin=${info.streamOrigin})`
    );
  });
  const shutdown = async () => {
    await app.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = {
  createSoundCasterApp,
};
