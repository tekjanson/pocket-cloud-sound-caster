"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");

const wavSynth = require("../lib/wav-synth");
const { createSoundCasterApp } = require("../server");

function createMockBus() {
  const emitter = new EventEmitter();
  const states = new Map();
  const events = [];
  const cmdHandlers = [];

  return {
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

  // 2. Full Sound Caster app with mock Cast driver + mock MQTT bus
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "sc-test-"));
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
  const mockDriver = {
    async getStatus(t) {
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

    // Stop session clears MQTT session state
    const stopRes = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "cast:kitchen-display", action: "stop" }),
    });
    assert.strictEqual((await stopRes.json()).ok, true);
    assert(!mockBus.states.has(`pocketcloud/v1/media/sessions/${played.session.sessionId}`));
  } finally {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }

  console.log("sound-caster verify.test.js: all assertions passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
