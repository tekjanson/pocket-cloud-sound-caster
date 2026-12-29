"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");

const wavSynth = require("../lib/wav-synth");
const { createLibrary } = require("../lib/library");
const {
  parseYouTubeUrl,
  parseNetscapeCookies,
  buildSapisidAuthHeader,
} = require("../lib/youtube-music");
const { createSoundCasterApp } = require("../server");

function createMockBus() {
  const emitter = new EventEmitter();
  const states = new Map();
  const events = [];
  const cmdHandlers = [];
  const subHandlers = [];

  function matchMqttFilter(filter, topic) {
    const fParts = String(filter).split("/");
    const tParts = String(topic).split("/");
    if (fParts.length !== tParts.length) return false;
    return fParts.every((p, i) => p === "+" || p === tParts[i]);
  }

  return {
    TOPIC_ROOT: "pocketcloud/v1",
    states,
    events,
    start() {},
    stop() {},
    getSnapshot() {
      return { connected: true, activeHost: "127.0.0.1", port: 1883 };
    },
    setState(topic, payload) {
      const full = topic.startsWith("pocketcloud/") ? topic : `pocketcloud/v1/${topic}`;
      states.set(full, payload);
      return { ok: true };
    },
    clearState(topic) {
      const full = topic.startsWith("pocketcloud/") ? topic : `pocketcloud/v1/${topic}`;
      states.delete(full);
      return { ok: true };
    },
    emitEvent(domain, type, fields) {
      events.push({ domain, type, ...fields });
      return { ok: true };
    },
    subscribe(filter, handler) {
      const entry = { filter, handler };
      subHandlers.push(entry);
      return () => {
        const idx = subHandlers.indexOf(entry);
        if (idx >= 0) subHandlers.splice(idx, 1);
      };
    },
    deliverEvent(topic, json) {
      for (const s of subHandlers.slice()) {
        if (matchMqttFilter(s.filter, topic)) {
          s.handler({ topic, json, payload: typeof json === "string" ? json : JSON.stringify(json) });
        }
      }
    },
    onCommand(domain, scope, handler) {
      cmdHandlers.push({ domain, scope, handler });
      return () => {};
    },
    async triggerCommand(domain, scope, action, params = {}) {
      for (const h of cmdHandlers) {
        if (h.domain === domain && (h.scope === scope || (h.scope.endsWith("/+") && scope.startsWith(h.scope.slice(0, -1))))) {
          return await h.handler(action, params, { domain, scope });
        }
      }
      return null;
    },
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
}

async function run() {
  // 1. WAV synthesis & chime splicing
  const paChime = wavSynth.generateChimeWav("pa");
  assert(paChime && paChime.toString("ascii", 0, 4) === "RIFF");
  assert(wavSynth.estimateWavDurationSec(paChime) > 0.4);

  const pink = wavSynth.generateAmbientWav("pink", 3);
  assert(wavSynth.estimateWavDurationSec(pink) >= 2.9);

  const voiceOnly = wavSynth.generateChimeWav("doorbell");
  const spliced = wavSynth.prependChimeToWav(voiceOnly, "pa");
  assert(spliced.length > voiceOnly.length);
  assert.strictEqual(spliced.toString("ascii", 0, 4), "RIFF");

  // 1b. YouTube Music URL, Netscape cookie & SAPISIDHASH unit tests + presets.json migration
  const parsedMusic = parseYouTubeUrl("https://music.youtube.com/playlist?list=RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig&v=TFsZy9t-qDc");
  assert.strictEqual(parsedMusic.videoId, "TFsZy9t-qDc");
  assert.strictEqual(parsedMusic.listId, "RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig");
  assert.strictEqual(parsedMusic.isMusic, true);
  assert.strictEqual(parseYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").videoId, "dQw4w9WgXcQ");
  assert.strictEqual(parseYouTubeUrl("https://youtu.be/dQw4w9WgXcQ").videoId, "dQw4w9WgXcQ");
  assert.strictEqual(parseYouTubeUrl("https://ice1.somafm.com/groovesalad-256-mp3"), null);

  const parsedCookies = parseNetscapeCookies(
    "# Netscape HTTP Cookie File\n" +
    ".youtube.com\tTRUE\t/\tTRUE\t1893456000\tSAPISID\tabc123sapisid\n" +
    "music.youtube.com\tFALSE\t/\tTRUE\t1893456000\tSID\txyz789sid\n"
  );
  assert.strictEqual(parsedCookies.sapisid, "abc123sapisid");
  assert.strictEqual(parsedCookies.count, 2);
  assert(parsedCookies.cookieHeader.includes("SAPISID=abc123sapisid"));
  const sapisidHdr = buildSapisidAuthHeader("abc123sapisid", "https://music.youtube.com", 1700000000);
  assert(/^SAPISIDHASH 1700000000_[0-9a-f]{40}$/.test(sapisidHdr));

  const tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-mig-"));
  try {
    fs.writeFileSync(
      path.join(tmpMigDir, "presets.json"),
      JSON.stringify([
        {
          id: "preset:christmas-classics",
          title: "181.FM · Christmas Classics",
          subtitle: "Classic Curated Holiday Hits",
          url: "https://listen.181fm.com/181-xtraditional_128k.mp3",
          contentType: "audio/mpeg",
          sourceKind: "live",
          category: "radio",
        },
        {
          id: "preset:owl-ms-rachel",
          title: "YouTube Music · Ms Rachel (Owl Button)",
          subtitle: "Hop Little Bunnies & Kids Songs",
          url: "https://music.youtube.com/watch?v=gngPQ771Ahk",
          contentType: "audio/mp4",
          sourceKind: "file",
          category: "youtube-music",
        },
      ]),
      "utf8"
    );
    const migLib = createLibrary({ dataDir: tmpMigDir });
    const migPreset = migLib.getPreset("preset:christmas-classics");
    assert(migPreset && migPreset.url.includes("music.youtube.com/playlist?list=RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig"));
    assert.strictEqual(migPreset.category, "youtube-music");
    const bedtimePreset = migLib.getPreset("preset:bedtime-audiobook");
    assert(bedtimePreset && bedtimePreset.url.includes("PLWxRuC-nBfjPCP18-aGwFn4goMNqqtkD4"), "auto-seeds preset:bedtime-audiobook into existing presets.json");
    assert.strictEqual(bedtimePreset.category, "youtube-music");
    assert.strictEqual(migLib.getPreset("preset:owl-ms-rachel"), null, "removes legacy preset:owl-ms-rachel on migration");
    const bunnyPreset = migLib.getPreset("preset:bunny-ms-rachel");
    assert(bunnyPreset && bunnyPreset.title === "YouTube Music · Ms Rachel (Bunny Button)", "seeds preset:bunny-ms-rachel on migration");
    assert.strictEqual(bunnyPreset.url, "https://music.youtube.com/watch?v=gngPQ771Ahk");
  } finally {
    fs.rmSync(tmpMigDir, { recursive: true, force: true });
  }

  // 2. Full Sound Caster app with mock Cast driver + mock MQTT bus + mock YTM service
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "sc-test-"));
  const ytmFakeAudio = path.join(tmpData, "TFsZy9t-qDc.m4a");
  fs.writeFileSync(ytmFakeAudio, Buffer.alloc(4096, 0x42));
  const ytmCalls = { ensure: [], prefetch: [] };
  const mockYtm = {
    parseYouTubeUrl,
    async resolvePlaylist() {
      return {
        ok: true,
        listId: "RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig",
        isMusic: true,
        tracks: [
          { ytVideoId: "TFsZy9t-qDc", title: "Rockin' Around The Christmas Tree", subtitle: "Brenda Lee", durationSec: 126 },
          { ytVideoId: "tZmY4L4cfus", title: "Let It Snow!", subtitle: "Dean Martin", durationSec: 117 },
        ],
      };
    },
    async ensureAudioFile(videoId) {
      ytmCalls.ensure.push(videoId);
      return {
        videoId,
        absPath: ytmFakeAudio,
        contentType: "audio/mp4",
        sizeBytes: 4096,
        cached: true,
      };
    },
    prefetch(videoId) {
      ytmCalls.prefetch.push(videoId);
    },
    getAuthStatus() {
      return {
        configured: true,
        hasSapisid: true,
        cookiesPath: "/tmp/mock-youtube-cookies.txt",
        updatedAt: new Date().toISOString(),
        ytdlpAvailable: true,
        ytdlpPath: "/usr/local/bin/yt-dlp",
        cacheCount: 1,
      };
    },
  };
  const mockBus = createMockBus();
  const mockTargets = [
    {
      id: "cast:group-all",
      label: "All",
      name: "All",
      subtitle: "Cast Group · 192.0.2.155:32053",
      group: "cast-group",
      kind: "cast",
      isGroup: true,
      model: "Google Cast Group",
      host: "192.0.2.155",
      lanIp: "192.0.2.155",
      port: 32053,
      roomId: null,
      online: true,
    },
    {
      id: "cast:kitchen-display",
      label: "Kitchen display",
      name: "Kitchen display",
      subtitle: "Lenovo Smart Display 7 · 192.0.2.41:8009",
      group: "cast",
      kind: "cast",
      isGroup: false,
      model: "Lenovo Smart Display 7",
      host: "192.0.2.41",
      lanIp: "192.0.2.41",
      port: 8009,
      roomId: "kitchen",
      online: true,
    },
  ];
  const driverCalls = [];
  const targetVols = new Map([["cast:group-all", 50], ["cast:kitchen-display", 55]]);
  const statusOverrides = new Map();
  const mockDriver = {
    async getStatus(t) {
      if (statusOverrides.has(t.id)) {
        return {
          playing: false,
          paused: false,
          buffering: false,
          playerState: "IDLE",
          volume: targetVols.get(t.id) ?? 50,
          muted: false,
          app: null,
          title: null,
          ...statusOverrides.get(t.id),
        };
      }
      return {
        playing: false,
        paused: false,
        buffering: false,
        playerState: "IDLE",
        volume: targetVols.get(t.id) ?? 50,
        muted: false,
        app: null,
        title: null,
      };
    },
    async play(t, opts) {
      driverCalls.push({ op: "play", targetId: t.id, opts });
      return { ok: true };
    },
    async pause(t) {
      driverCalls.push({ op: "pause", targetId: t.id });
      return { ok: true };
    },
    async resume(t) {
      driverCalls.push({ op: "resume", targetId: t.id });
      return { ok: true };
    },
    async stop(t) {
      driverCalls.push({ op: "stop", targetId: t.id });
      return { ok: true };
    },
    async setVolume(t, { volume }) {
      targetVols.set(t.id, volume);
      driverCalls.push({ op: "volume", targetId: t.id, volume });
      return { ok: true, volume, muted: false };
    },
    async setMute(t, { muted }) {
      driverCalls.push({ op: "mute", targetId: t.id, muted });
      return { ok: true, muted };
    },
    async announce(t, opts) {
      driverCalls.push({ op: "announce", targetId: t.id, opts });
      return { ok: true };
    },
  };

  const app = createSoundCasterApp({
    port: 0,
    httpsPort: 0,
    basePath: "/sound-caster",
    dataDir: tmpData,
    bus: mockBus,
    ytm: mockYtm,
    driver: mockDriver,
    discoverFn: async () => mockTargets,
    discoverIntervalMs: 0,
    pollIntervalMs: 0,
    streamHost: "127.0.0.1",
    castCacheFile: path.join(tmpData, "cast-targets.json"),
  });

  try {
    await app.start();
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}/sound-caster`;

    // Health check & MQTT target publishing
    const healthRes = await fetch(`${base}/api/health`);
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.speakersCount, 1);
    assert.strictEqual(health.groupsCount, 1);
    assert.strictEqual(health.ytmAuth.configured, true);
    assert.strictEqual(health.ytmAuth.hasSapisid, true);
    assert(mockBus.states.has("pocketcloud/v1/media/targets/cast:kitchen-display"));
    assert(mockBus.states.has("pocketcloud/v1/media/targets/cast:group-all"));

    // Upload audio & test HTTP Range streaming
    const fakeMp3 = Buffer.from("ID3" + "A".repeat(4096), "utf8");
    const upRes = await fetch(`${base}/api/library/upload`, {
      method: "POST",
      headers: { "X-Filename": "Test Track.mp3" },
      body: fakeMp3,
    });
    const up = await upRes.json();
    assert.strictEqual(up.ok, true);
    assert(up.track.id.startsWith("trk_"));

    const rangeRes = await fetch(`${base}/stream/track/${up.track.id}`, {
      headers: { Range: "bytes=0-99" },
    });
    assert.strictEqual(rangeRes.status, 206);
    assert.strictEqual((await rangeRes.arrayBuffer()).byteLength, 100);

    // Play uploaded track on Kitchen display
    const playRes = await fetch(`${base}/api/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "cast:kitchen-display", trackId: up.track.id }),
    });
    const played = await playRes.json();
    assert.strictEqual(played.ok, true);
    assert(played.session.sessionId.startsWith("sess_sc_"));
    assert(mockBus.states.has(`pocketcloud/v1/media/sessions/${played.session.sessionId}`));

    // Intercom voice clip upload -> prepends chime & announces
    const icRes = await fetch(`${base}/api/intercom/clip?targetId=cast:group-all&chime=pa`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: voiceOnly,
    });
    const ic = await icRes.json();
    assert.strictEqual(ic.ok, true);
    assert(ic.streamUrl.includes("http://127.0.0.1:"));
    assert(driverCalls.some((c) => c.op === "announce" && c.targetId === "cast:group-all"));

    // MQTT target command sets speaker volume
    await mockBus.triggerCommand("media", "target/cast:kitchen-display", "volume", { value: 42 });
    assert(driverCalls.some((c) => c.op === "volume" && c.targetId === "cast:kitchen-display" && c.volume === 42));

    // Wait — test with real HTTPS on a free ephemeral port via a second test server instance
    const tmpHttpsData = fs.mkdtempSync(path.join(os.tmpdir(), "sc-https-"));
    const prevSiteCfg = process.env.POCKET_CLOUD_SITE_CONFIG;
    process.env.POCKET_CLOUD_SITE_CONFIG = "none";
    const freeHttpsPort = await new Promise((resolve, reject) => {
      const probe = require("net").createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const p = probe.address().port;
        probe.close(() => resolve(p));
      });
    });
    const httpsApp = createSoundCasterApp({
      port: 0,
      httpsPort: freeHttpsPort,
      clusterTlsDir: path.join(tmpHttpsData, "tls"),
      basePath: "/sound-caster",
      dataDir: tmpHttpsData,
      bus: createMockBus(),
      driver: mockDriver,
      discoverFn: async () => mockTargets,
      discoverIntervalMs: 0,
      pollIntervalMs: 0,
      streamHost: "127.0.0.1",
    });
    try {
      const info = await httpsApp.start();
      assert(info.httpsOrigin && info.httpsOrigin.startsWith("https://127.0.0.1:"));
      assert(info.streamOrigin.startsWith("http://127.0.0.1:"));
      const httpsHealth = await new Promise((resolve, reject) => {
        https.get(`${info.httpsOrigin}/api/health`, { rejectUnauthorized: false }, (res) => {
          let raw = "";
          res.on("data", (d) => (raw += d));
          res.on("end", () => resolve(JSON.parse(raw)));
        }).on("error", reject);
      });
      assert.strictEqual(httpsHealth.ok, true);
      assert.strictEqual(httpsHealth.httpsOrigin, info.httpsOrigin);
    } finally {
      if (prevSiteCfg === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
      else process.env.POCKET_CLOUD_SITE_CONFIG = prevSiteCfg;
      await httpsApp.stop();
      fs.rmSync(tmpHttpsData, { recursive: true, force: true });
    }

    // Two-speaker intercom pair creation, directional clip & MQTT sync
    const createIcRes = await fetch(`${base}/api/intercoms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetA: "cast:kitchen-display", targetB: "cast:group-all", name: "Kitchen <-> House" }),
    });
    const createdIc = await createIcRes.json();
    assert.strictEqual(createdIc.ok, true);
    const channelId = createdIc.channel.id;
    assert(mockBus.states.has(`pocketcloud/v1/media/intercoms/${channelId}`));

    const listIc = await (await fetch(`${base}/api/intercoms`)).json();
    assert.strictEqual(listIc.intercoms.length, 1);

    driverCalls.length = 0;
    const abRes = await fetch(`${base}/api/intercoms/${encodeURIComponent(channelId)}/clip?direction=AtoB&chime=pa`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: voiceOnly,
    });
    const ab = await abRes.json();
    assert.strictEqual(ab.ok, true);
    assert.deepStrictEqual(ab.targets, ["cast:group-all"]);
    assert.strictEqual(ab.channel.recentClips.length, 1);
    assert(driverCalls.some((c) => c.op === "announce" && c.targetId === "cast:group-all"));

    driverCalls.length = 0;
    const bothRes = await fetch(`${base}/api/intercoms/${encodeURIComponent(channelId)}/clip?direction=both&chime=none`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: voiceOnly,
    });
    const both = await bothRes.json();
    assert.strictEqual(both.ok, true);
    assert.strictEqual(both.targets.length, 2);

    const delIcRes = await fetch(`${base}/api/intercoms/${encodeURIComponent(channelId)}`, { method: "DELETE" });
    assert.strictEqual((await delIcRes.json()).ok, true);
    assert(!mockBus.states.has(`pocketcloud/v1/media/intercoms/${channelId}`));

    // Classic Christmas preset & ad-free YouTube Music playlist playback
    const presetsRes = await (await fetch(`${base}/api/presets`)).json();
    assert.strictEqual(presetsRes.ok, true);
    const xmasPreset = presetsRes.presets.find((p) => p.id === "preset:christmas-classics");
    assert(xmasPreset && xmasPreset.url.includes("music.youtube.com/playlist?list=RDCLAK5uy_l39bpxtMK-nGlOep-fF0yW_rFTdG0P5Ig"));

    driverCalls.length = 0;
    ytmCalls.ensure.length = 0;
    ytmCalls.prefetch.length = 0;
    const xmasPlayRes = await fetch(`${base}/api/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
    });
    const xmasPlay = await xmasPlayRes.json();
    assert.strictEqual(xmasPlay.ok, true);
    assert.deepStrictEqual(ytmCalls.ensure, ["TFsZy9t-qDc"]);
    assert.deepStrictEqual(ytmCalls.prefetch, ["tZmY4L4cfus"]);
    assert(
      driverCalls.some(
        (c) =>
          c.op === "play" &&
          c.targetId === "cast:kitchen-display" &&
          c.opts.streamUrl.endsWith("/sound-caster/stream/ytm/TFsZy9t-qDc") &&
          c.opts.media.metadata.contentType === "audio/mp4"
      )
    );
    const ovAfter = await (await fetch(`${base}/api/overview`)).json();
    assert.strictEqual(ovAfter.queue.items.length, 2);
    assert.strictEqual(ovAfter.queue.repeat, "all");

    const ytmStreamRes = await fetch(`${base}/stream/ytm/TFsZy9t-qDc`, {
      headers: { Range: "bytes=0-99" },
    });
    assert.strictEqual(ytmStreamRes.status, 206);
    assert.strictEqual(ytmStreamRes.headers.get("content-type"), "audio/mp4");
    assert.strictEqual((await ytmStreamRes.arrayBuffer()).byteLength, 100);

    // Playlist auto-advance when Chromecast DMR clears status[] after playing
    const realDateNow = Date.now;
    let fakeNow = realDateNow();
    Date.now = () => fakeNow;
    try {
      // 1) Observe PLAYING near end of track 1
      statusOverrides.set("cast:kitchen-display", {
        playing: true,
        paused: false,
        playerState: "PLAYING",
        positionSec: 124,
        durationSec: 129,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();

      // 2) Advance clock past 5s guard, DMR clears media status (IDLE + idleReason: null + CC1AD845)
      fakeNow += 6500;
      driverCalls.length = 0;
      ytmCalls.ensure.length = 0;
      ytmCalls.prefetch.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        paused: false,
        playerState: "IDLE",
        idleReason: null,
        positionSec: 0,
        durationSec: 0,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();

      assert.deepStrictEqual(ytmCalls.ensure, ["tZmY4L4cfus"], "Auto-advances to Let It Snow! when DMR clears status[]");
      assert.deepStrictEqual(ytmCalls.prefetch, ["TFsZy9t-qDc"], "Prefetches next track in repeat-all queue");
      assert(
        driverCalls.some((c) => c.op === "play" && c.opts.streamUrl.endsWith("/sound-caster/stream/ytm/tZmY4L4cfus")),
        "Casts track #2 automatically"
      );

      // 3) Advance via near-end position even when app is null (IDLE + idleReason: null)
      statusOverrides.set("cast:kitchen-display", {
        playing: true,
        paused: false,
        playerState: "PLAYING",
        positionSec: 112,
        durationSec: 117,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      fakeNow += 6500;
      driverCalls.length = 0;
      ytmCalls.ensure.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        paused: false,
        playerState: "IDLE",
        idleReason: null,
        app: null,
      });
      await app.manager.pollTargets();
      assert.deepStrictEqual(ytmCalls.ensure, ["TFsZy9t-qDc"], "Wraps back to track #1 when near end even if app=null");

      // 4) Third-party app takeover does NOT advance and clears activeSession
      fakeNow += 6500;
      driverCalls.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        playerState: "IDLE",
        idleReason: null,
        app: { appId: "233637DE", displayName: "YouTube", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Third-party app takeover does not auto-advance");
      assert.strictEqual(app.manager.getOverview().activeSession, null, "Third-party app clears activeSession");

      // 5) CANCELLED clears activeSession without advancing
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      });
      fakeNow += 6500;
      driverCalls.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        playerState: "IDLE",
        idleReason: "CANCELLED",
        app: null,
      });
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0);
      assert.strictEqual(app.manager.getOverview().activeSession, null);

      // 6) Mid-song external stop (app=null, pos=20/129) clears activeSession after 15s without advancing
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      });
      statusOverrides.set("cast:kitchen-display", {
        playing: true,
        playerState: "PLAYING",
        positionSec: 20,
        durationSec: 129,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      fakeNow += 16000;
      driverCalls.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        playerState: "IDLE",
        idleReason: null,
        app: null,
      });
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Mid-song stop does not auto-advance");
      assert.strictEqual(app.manager.getOverview().activeSession, null);

      // 7) Paused 20-minute Cast timeout does NOT restart/advance (both app=null and app=CC1AD845)
      for (const timeoutApp of [null, { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false }]) {
        await fetch(`${base}/api/play`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
        });
        statusOverrides.set("cast:kitchen-display", {
          playing: true,
          paused: false,
          playerState: "PLAYING",
          positionSec: 16,
          durationSec: 182,
          app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
        });
        await app.manager.pollTargets();
        statusOverrides.set("cast:kitchen-display", {
          playing: true,
          paused: true,
          playerState: "PAUSED",
          positionSec: 16,
          durationSec: 182,
          app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
        });
        await app.manager.pollTargets();
        fakeNow += 20 * 60 * 1000;
        driverCalls.length = 0;
        statusOverrides.set("cast:kitchen-display", {
          playing: false,
          paused: false,
          playerState: "IDLE",
          idleReason: null,
          positionSec: 0,
          durationSec: 0,
          app: timeoutApp,
        });
        await app.manager.pollTargets();
        assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Paused 20m Cast timeout must not restart");
        assert.strictEqual(app.manager.getOverview().activeSession, null, "Paused 20m Cast timeout clears activeSession");
      }

      // 8) Mid-song external stop while DMR CC1AD845 stays open does NOT restart/advance
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      });
      statusOverrides.set("cast:kitchen-display", {
        playing: true,
        paused: false,
        playerState: "PLAYING",
        positionSec: 20,
        durationSec: 182,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      fakeNow += 6500;
      driverCalls.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        paused: false,
        playerState: "IDLE",
        idleReason: null,
        positionSec: 0,
        durationSec: 0,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Mid-song stop on open DMR must not auto-advance");
      fakeNow += 10000;
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Mid-song stop on open DMR remains stopped after 15s");
      assert.strictEqual(app.manager.getOverview().activeSession, null);

      // 9) Paused + idleReason FINISHED does NOT restart/advance
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      });
      statusOverrides.set("cast:kitchen-display", {
        playing: true,
        paused: true,
        playerState: "PAUSED",
        positionSec: 16,
        durationSec: 182,
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      fakeNow += 6500;
      driverCalls.length = 0;
      statusOverrides.set("cast:kitchen-display", {
        playing: false,
        paused: false,
        playerState: "IDLE",
        idleReason: "FINISHED",
        app: { appId: "CC1AD845", displayName: "Default Media Receiver", isIdleScreen: false },
      });
      await app.manager.pollTargets();
      assert.strictEqual(driverCalls.filter((c) => c.op === "play").length, 0, "Paused + FINISHED must not auto-advance");
      assert.strictEqual(app.manager.getOverview().activeSession, null);

      // 10) Cross-instance MQTT playback_stopped clears activeSession
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      });
      assert(app.manager.getOverview().activeSession, "activeSession exists before cross-instance stop");
      mockBus.deliverEvent("pocketcloud/v1/events/media/sound-caster/playback_stopped", {
        instanceId: "node-1",
        targetId: "cast:kitchen-display",
        type: "playback_stopped",
      });
      assert.strictEqual(app.manager.getOverview().activeSession, null, "Cross-instance playback_stopped clears activeSession");
    } finally {
      statusOverrides.clear();
      Date.now = realDateNow;
    }

    // Play again then stop session clears MQTT session state
    const rePlay = await (
      await fetch(`${base}/api/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "cast:kitchen-display", presetId: "preset:christmas-classics" }),
      })
    ).json();
    const stopRes = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "cast:kitchen-display", action: "stop" }),
    });
    assert.strictEqual((await stopRes.json()).ok, true);
    assert(!mockBus.states.has(`pocketcloud/v1/media/sessions/${rePlay.session.sessionId}`));
  } finally {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }

  console.log("sound-caster verify.test.js: all assertions passed");
}

async function runBunnyButtonTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-bunny-"));
  const fakeAudio = path.join(tmpDir, "igQKKnGdkSs.m4a");
  const fakeOwlAudio = path.join(tmpDir, "gngPQ771Ahk.m4a");
  fs.writeFileSync(fakeAudio, Buffer.alloc(4096, 0x55));
  fs.writeFileSync(fakeOwlAudio, Buffer.alloc(4096, 0x66));

  const ytmMock = {
    parseYouTubeUrl,
    resolveYtdlpPath: () => "/usr/local/bin/yt-dlp",
    async resolvePlaylist(input) {
      const p = typeof input === "string" ? parseYouTubeUrl(input) : input;
      if (p && p.videoId === "gngPQ771Ahk") {
        return {
          ok: true,
          listId: null,
          videoId: "gngPQ771Ahk",
          isMusic: true,
          tracks: [
            {
              ytVideoId: "gngPQ771Ahk",
              title: "Hop Little Bunnies Hop Hop Hop + More Ms Rachel Nursery Rhymes & Kids Songs",
              subtitle: "Ms Rachel - Toddler Learning Videos",
              durationSec: 5420,
            },
          ],
        };
      }
      return {
        ok: true,
        listId: p ? p.listId : "PLWxRuC-nBfjPCP18-aGwFn4goMNqqtkD4",
        isMusic: true,
        tracks: [
          {
            ytVideoId: "igQKKnGdkSs",
            title: "Winter Night at Hogwarts",
            subtitle: "Ambient Worlds",
            durationSec: 10801,
          },
        ],
      };
    },
    async ensureAudioFile(videoId) {
      const absPath = videoId === "gngPQ771Ahk" ? fakeOwlAudio : fakeAudio;
      return { videoId, absPath, contentType: "audio/mp4", sizeBytes: 4096, cached: true };
    },
    prefetch() {},
    getAuthStatus() {
      return { configured: true, hasSapisid: true, ytdlpAvailable: true, ytdlpPath: "/usr/local/bin/yt-dlp", cacheCount: 2 };
    },
  };

  const lunaTarget = {
    id: "cast:lunas-clock-speaker",
    label: "Kids clock speaker",
    name: "Kids clock speaker",
    subtitle: "Lenovo CD-4N341Y · 192.0.2.155:8009",
    group: "cast",
    kind: "cast",
    isGroup: false,
    model: "Lenovo CD-4N341Y",
    host: "192.0.2.155",
    lanIp: "192.0.2.155",
    port: 8009,
    roomId: "lunas_room",
    online: true,
  };

  const sittingRoomTarget = {
    id: "cast:sitting-room-speaker",
    label: "Sitting Room speaker",
    name: "Sitting Room speaker",
    subtitle: "Google Home · 192.0.2.34:8009",
    group: "cast",
    kind: "cast",
    isGroup: false,
    model: "Google Home",
    host: "192.0.2.34",
    lanIp: "192.0.2.34",
    port: 8009,
    roomId: "sitting_room",
    online: true,
  };

  const busActive = createMockBus();
  const busPassive = createMockBus();
  const activePlays = [];
  const passivePlays = [];
  const makeDriver = (log) => ({
    async getStatus() {
      return { playing: false, paused: false, buffering: false, playerState: "IDLE", volume: 60, muted: false };
    },
    async play(target, opts) {
      log.push({ targetId: target.id, streamUrl: opts.streamUrl, startAtSec: opts.startAtSec, title: opts.media && opts.media.title });
      return { ok: true };
    },
    async pause() { return { ok: true }; },
    async resume() { return { ok: true }; },
    async stop() { return { ok: true }; },
    async seek() { return { ok: true }; },
    async setVolume(_t, v) { return { ok: true, volume: v }; },
    async setMuted(_t, m) { return { ok: true, muted: m }; },
  });

  const appActive = createSoundCasterApp({
    port: 0,
    httpsPort: 0,
    dataDir: path.join(tmpDir, "active"),
    castCacheFile: null,
    bus: busActive,
    ytm: ytmMock,
    driver: makeDriver(activePlays),
    discoverFn: async () => [lunaTarget, sittingRoomTarget],
    discoverIntervalMs: 0,
    pollIntervalMs: 0,
  });

  const appPassive = createSoundCasterApp({
    port: 0,
    httpsPort: 0,
    dataDir: path.join(tmpDir, "passive"),
    castCacheFile: null,
    bus: busPassive,
    ytm: ytmMock,
    enableButtonTriggers: false,
    driver: makeDriver(passivePlays),
    discoverFn: async () => [lunaTarget, sittingRoomTarget],
    discoverIntervalMs: 0,
    pollIntervalMs: 0,
  });

  try {
    await appActive.start();
    await appPassive.start();
    await appActive.manager.discover();
    await appPassive.manager.discover();

    // Preset check
    assert(appActive.library.getPreset("preset:bedtime-audiobook"), "preset:bedtime-audiobook registered");
    assert(appActive.library.getPreset("preset:bunny-ms-rachel"), "preset:bunny-ms-rachel registered");

    // 1) Active owner responds to zigbee2mqtt/Bunny Button/action ("single") -> Ms Rachel on Sitting Room speaker
    busActive.deliverEvent("zigbee2mqtt/Bunny Button/action", "single");
    // Back-to-back JSON frame within dedupMs must be ignored
    busActive.deliverEvent("zigbee2mqtt/Bunny Button", { action: "single" });
    await new Promise((r) => setTimeout(r, 80));

    assert.strictEqual(activePlays.length, 1, "Bunny Button triggers exactly 1 play on deduped burst");
    assert.strictEqual(activePlays[0].targetId, "cast:sitting-room-speaker");
    assert.strictEqual(activePlays[0].startAtSec, 0);
    assert(activePlays[0].streamUrl.includes("/stream/ytm/gngPQ771Ahk"));

    // 1b) Active owner responds to zigbee2mqtt/Owl Button/action ("single") -> Bedtime Audiobook on Kids clock speaker
    busActive.deliverEvent("zigbee2mqtt/Owl Button/action", "single");
    busActive.deliverEvent("zigbee2mqtt/Owl Button", { action: "single" });
    await new Promise((r) => setTimeout(r, 80));

    assert.strictEqual(activePlays.length, 2, "Owl Button triggers exactly 1 play on deduped burst");
    assert.strictEqual(activePlays[1].targetId, "cast:lunas-clock-speaker");
    assert.strictEqual(activePlays[1].startAtSec, 0);
    assert(activePlays[1].streamUrl.includes("/stream/ytm/igQKKnGdkSs"));

    const ov = appActive.manager.getOverview();
    assert.strictEqual(ov.queue.repeat, "one", "Single-track YTM playlist sets repeat=one");
    assert.strictEqual(ov.buttonTriggers[0].id, "bunny-button");
    assert.strictEqual(ov.buttonTriggers[0].activeOwner, true);
    assert.strictEqual(ov.buttonTriggers[0].lastAction, "single");
    assert.strictEqual(ov.buttonTriggers[1].id, "owl-button");
    assert.strictEqual(ov.buttonTriggers[1].activeOwner, true);
    assert.strictEqual(ov.buttonTriggers[1].lastAction, "single");

    // 2) Passive instance ignores Bunny Button & Owl Button presses
    busPassive.deliverEvent("zigbee2mqtt/Bunny Button/action", "hold");
    busPassive.deliverEvent("zigbee2mqtt/Owl Button/action", "single");
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(passivePlays.length, 0, "Passive sound-caster instance must not fire button triggers");
    assert.strictEqual(appPassive.manager.getOverview().buttonTriggers[0].activeOwner, false);
    assert.strictEqual(appPassive.manager.getOverview().buttonTriggers[1].activeOwner, false);

    // 3) Fallback to URL when presetId is missing from library
    appActive.library.deletePreset("preset:bedtime-audiobook");
    assert.strictEqual(appActive.library.getPreset("preset:bedtime-audiobook"), null);
    const busFallback = createMockBus();
    const fallbackPlays = [];
    const appFallback = createSoundCasterApp({
      port: 0,
      httpsPort: 0,
      dataDir: path.join(tmpDir, "active"),
      castCacheFile: null,
      bus: busFallback,
      ytm: ytmMock,
      driver: makeDriver(fallbackPlays),
      discoverFn: async () => [lunaTarget],
      discoverIntervalMs: 0,
      pollIntervalMs: 0,
    });
    try {
      await appFallback.start();
      await appFallback.manager.discover();
      appFallback.library.deletePreset("preset:bedtime-audiobook");
      busFallback.deliverEvent("zigbee2mqtt/Owl Button/action", "double");
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(fallbackPlays.length, 1, "Falls back to trigger.url even when presetId is absent");
      assert.strictEqual(appFallback.manager.getOverview().buttonTriggers[1].lastError, null);
    } finally {
      await appFallback.stop();
    }
  } finally {
    await appActive.stop();
    await appPassive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("sound-caster Bunny Button tests: all assertions passed");
}

run()
  .then(() => runBunnyButtonTests())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
