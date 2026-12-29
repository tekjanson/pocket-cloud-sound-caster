"use strict";

const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { loadShared } = require("./shared-loader");
const { generateChimeWav, generateAmbientWav, prependChimeToWav, estimateWavDurationSec } = require("./wav-synth");
const { createIntercomStore } = require("./intercoms");

const appKit = loadShared("app-kit");
const mediaCore = loadShared("media-core");
const { createSessionSnapshot, normalizeMediaItem } = mediaCore;
const castDriver = mediaCore.castDriver || mediaCore.targets.castDriver;
const castDiscovery = mediaCore.castDiscovery || mediaCore.targets.castDiscovery;

const DEFAULT_BUTTON_TRIGGERS = [
  {
    id: "bunny-button",
    z2mDevice: "Bunny Button",
    actions: ["single", "double", "hold"],
    targetId: "cast:sitting-room-speaker",
    url: "https://music.youtube.com/watch?v=gngPQ771Ahk",
    presetId: "preset:bunny-ms-rachel",
    roomId: "sitting_room",
    dedupMs: 2500,
    enabled: true,
  },
  {
    id: "owl-button",
    z2mDevice: "Owl Button",
    actions: ["single", "double", "hold"],
    targetId: "cast:lunas-clock-speaker",
    url: "https://music.youtube.com/playlist?list=PLWxRuC-nBfjPCP18-aGwFn4goMNqqtkD4",
    presetId: "preset:bedtime-audiobook",
    roomId: "lunas_room",
    dedupMs: 2500,
    enabled: true,
  },
];

function resolveLanIp() {
  if (process.env.SOUND_CASTER_STREAM_HOST) {
    return process.env.SOUND_CASTER_STREAM_HOST.trim();
  }
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    if (/^(docker|br-|veth|tun|tailscale)/i.test(name)) continue;
    for (const a of addrs) {
      if (a && a.family === "IPv4" && !a.internal && /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) {
        return a.address;
      }
    }
  }
  for (const addrs of Object.values(ifaces)) {
    for (const a of addrs || []) {
      if (a && a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}

function readClusterTokenFallback() {
  if (process.env.CLUSTER_TOKEN) return process.env.CLUSTER_TOKEN;
  try {
    const envPath = path.join(os.homedir(), ".cluster", "node.env");
    if (fs.existsSync(envPath)) {
      const txt = fs.readFileSync(envPath, "utf8");
      const m = txt.match(/^CLUSTER_TOKEN=(.+)$/m);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return "";
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      try {
        results[cur] = await fn(items[cur], cur);
      } catch (err) {
        results[cur] = { error: err };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function createCastManager({
  port = 3600,
  basePath = "/sound-caster",
  nodeId = null,
  clusterAgentUrl = "http://127.0.0.1:8080",
  bus = null,
  library,
  tts,
  ytm = null,
  driver = castDriver,
  discoverFn = castDiscovery.discoverCastDevices,
  discoverIntervalMs = 60000,
  pollIntervalMs = 10000,
  streamHost = null,
  intercoms = null,
  castCacheFile = undefined,
  buttonTriggers = null,
  enableButtonTriggers = undefined,
} = {}) {
  const siteConfig = appKit.loadSiteConfig();
  nodeId = nodeId || (siteConfig.nodes && siteConfig.nodes.server) || "server-1";
  const emitter = new EventEmitter();
  const targetsById = new Map();
  const targetStates = new Map();
  const activity = [];
  const commandUnsubs = [];
  const intercomStore = intercoms || createIntercomStore({ dataDir: library.rootDir, bus });
  const configuredButtonTriggers = Array.isArray(buttonTriggers) ? buttonTriggers : DEFAULT_BUTTON_TRIGGERS;
  const buttonTriggerState = new Map();
  const shouldHandleButtonTriggers =
    enableButtonTriggers !== undefined
      ? Boolean(enableButtonTriggers)
      : process.env.SOUND_CASTER_BUTTON_TRIGGERS === "1" ||
        (process.env.SOUND_CASTER_BUTTON_TRIGGERS !== "0" &&
          Boolean(ytm && typeof ytm.resolveYtdlpPath === "function" && ytm.resolveYtdlpPath()));

  let activeSession = null;
  let queue = [];
  let queueIndex = -1;
  let shuffle = false;
  let repeat = "none"; // none | one | all
  let lastDiscoveredAt = null;
  let discoverTimer = null;
  let pollTimer = null;
  let trackEndTimer = null;
  let discoverInFlight = null;
  let pollInFlight = false;
  let advancingQueue = false;
  let consecutiveErrorSkips = 0;

  function clearTrackEndTimer() {
    if (trackEndTimer) {
      clearTimeout(trackEndTimer);
      trackEndTimer = null;
    }
  }

  function clearCurrentActiveSession() {
    clearTrackEndTimer();
    consecutiveErrorSkips = 0;
    if (!activeSession) return;
    const oldId = activeSession.sessionId;
    activeSession = null;
    clearActiveSession(oldId);
    emitUi("session");
  }

  function scheduleTrackEndCheck() {
    clearTrackEndTimer();
    if (!activeSession) return;
    if (activeSession.media && activeSession.media.sourceKind === "live") return;
    if (activeSession.state !== "playing") return;
    const dur = Number(activeSession.durationSec || 0);
    if (dur <= 0) return;
    if (queue.length <= 1 && repeat === "none") return;
    const pos = Number(activeSession.positionSec || 0);
    const delayMs = Math.max(1500, Math.min(3600000, Math.round((dur - pos) * 1000 + 2000)));
    trackEndTimer = setTimeout(() => {
      trackEndTimer = null;
      pollTargets().catch(() => {});
    }, delayMs);
    if (typeof trackEndTimer.unref === "function") trackEndTimer.unref();
  }

  const lanIp = streamHost || resolveLanIp();
  const streamOrigin = `http://${lanIp}:${port}${basePath}`;

  function pushActivity(entry) {
    activity.unshift({
      ts: new Date().toISOString(),
      ...entry,
    });
    if (activity.length > 50) activity.length = 50;
  }

  function emitUi(type, payload = {}) {
    emitter.emit("change", { type, ...payload });
  }

  function emitBusEvent(type, { roomId = null, targetId = null, entityId = null, summary = "", actor = "user", data = {} } = {}) {
    pushActivity({ type, targetId, roomId, summary });
    if (bus && typeof bus.emitEvent === "function") {
      bus.emitEvent("media", type, {
        actor,
        roomId,
        targetId,
        entityId,
        summary,
        data,
      });
    }
  }

  function buildTargetPublicRecord(t) {
    const st = targetStates.get(t.id) || {};
    const activeSid = activeSession && activeSession.targetId === t.id ? activeSession.sessionId : null;
    return {
      id: t.id,
      label: t.label,
      name: t.name || t.label,
      subtitle: t.subtitle,
      group: t.group,
      kind: "cast",
      platform: "cast",
      isGroup: Boolean(t.isGroup),
      model: t.model || "Google Cast",
      host: t.host,
      lanIp: t.lanIp || t.host,
      port: t.port || 8009,
      roomId: t.roomId || null,
      online: t.online !== false,
      supportsTransport: true,
      supportsVolume: true,
      volume: typeof st.volume === "number" ? st.volume : 50,
      muted: Boolean(st.muted),
      playerState: st.playerState || "IDLE",
      playing: Boolean(st.playing),
      paused: Boolean(st.paused),
      app: st.app || null,
      title: st.title || null,
      subtitleNow: st.subtitle || null,
      positionSec: st.positionSec || 0,
      durationSec: st.durationSec || 0,
      activeSessionId: activeSid,
      updatedAt: st.updatedAt || t.updatedAt || new Date().toISOString(),
    };
  }

  function publishAllTargets() {
    if (!bus || typeof bus.setState !== "function") return;
    for (const t of targetsById.values()) {
      const pub = buildTargetPublicRecord(t);
      bus.setState(`media/targets/${t.id}`, pub, { retain: true, qos: 0 });
    }
  }

  function publishActiveSession() {
    if (!bus || typeof bus.setState !== "function" || !activeSession) return;
    const snap = createSessionSnapshot(activeSession);
    bus.setState(`media/sessions/${activeSession.sessionId}`, snap, { retain: true, qos: 0 });
  }

  function clearActiveSession(oldSessionId) {
    if (!bus || typeof bus.clearState !== "function" || !oldSessionId) return;
    bus.clearState(`media/sessions/${oldSessionId}`);
  }

  function getTargets() {
    return Array.from(targetsById.values())
      .map(buildTargetPublicRecord)
      .sort((a, b) => Number(b.isGroup) - Number(a.isGroup) || a.label.localeCompare(b.label));
  }

  function getTarget(targetId) {
    if (!targetId) return null;
    if (targetsById.has(targetId)) return targetsById.get(targetId);
    const q = String(targetId).trim().toLowerCase();
    for (const t of targetsById.values()) {
      if (t.id.toLowerCase() === q || t.label.toLowerCase() === q) return t;
    }
    return null;
  }

  async function discover({ timeoutMs = 2800 } = {}) {
    if (discoverInFlight) return discoverInFlight;
    discoverInFlight = (async () => {
      try {
        const list = await discoverFn({ timeoutMs });
        const nextIds = new Set();
        for (const item of list) {
          nextIds.add(item.id);
          targetsById.set(item.id, { ...item, online: true });
        }
        // Mark previously seen targets offline if missing (do not wipe transient mDNS misses right away unless empty)
        if (list.length > 0) {
          for (const [id, existing] of targetsById.entries()) {
            if (!nextIds.has(id)) {
              existing.online = false;
            }
          }
        }
        lastDiscoveredAt = new Date().toISOString();
        intercomStore.refreshLabels((tid) => getTarget(tid));
        await pollTargets().catch(() => {});
        publishAllTargets();
        emitUi("discovery", { count: targetsById.size });
        return getTargets();
      } finally {
        discoverInFlight = null;
      }
    })();
    return discoverInFlight;
  }

  async function pollTargets() {
    if (pollInFlight) return;
    const list = Array.from(targetsById.values()).filter((t) => t.online !== false);
    if (!list.length) return;
    pollInFlight = true;
    try {
      await mapLimit(list, 4, async (t) => {
        try {
          const st = await driver.getStatus(t);
          targetStates.set(t.id, {
            ...st,
            updatedAt: new Date().toISOString(),
          });
          t.online = true;
        } catch {
          // keep last known volume/state if transient timeout
        }
      });

      if (activeSession) {
        const st = targetStates.get(activeSession.targetId);
        if (st) {
          if (typeof st.volume === "number") activeSession.volume = st.volume;
          if (typeof st.muted === "boolean") activeSession.muted = st.muted;
          if (st.playing) {
            if (st.file && activeSession.streamUrl && st.file !== activeSession.streamUrl) {
              clearCurrentActiveSession();
            } else {
              activeSession.hasObservedPlaying = true;
              activeSession.firstIdleAtMs = null;
              if (!st.paused) consecutiveErrorSkips = 0;
              activeSession.positionSec = st.positionSec || activeSession.positionSec;
              if (st.durationSec > 0) activeSession.durationSec = st.durationSec;
              activeSession.state = st.buffering ? "buffering" : st.paused ? "paused" : "playing";
              activeSession.clockAnchorMs = Date.now();
              activeSession.updatedAt = new Date().toISOString();
              if (!st.paused) scheduleTrackEndCheck();
              else clearTrackEndTimer();
              publishActiveSession();
            }
          } else if (st.playerState === "IDLE") {
            if (activeSession.state === "paused") {
              clearCurrentActiveSession();
            } else {
              const nowMs = Date.now();
              if (activeSession.firstIdleAtMs == null) activeSession.firstIdleAtMs = nowMs;
              const ageMs = nowMs - (activeSession.startedAtMs || 0);
              const isFiniteMedia = !(activeSession.media && activeSession.media.sourceKind === "live");
              const hasNext = repeat === "one" || queue.length > 1 || (queue.length === 1 && repeat === "all");

              if (st.idleReason === "FINISHED" && !advancingQueue && ageMs > 5000) {
                consecutiveErrorSkips = 0;
                await handleTrackFinished();
              } else if (st.idleReason === "ERROR") {
                if (!advancingQueue && ageMs > 5000 && hasNext && consecutiveErrorSkips < 3) {
                  consecutiveErrorSkips += 1;
                  await handleTrackFinished();
                } else if (consecutiveErrorSkips >= 3 || !hasNext) {
                  clearCurrentActiveSession();
                }
              } else if (st.idleReason === "CANCELLED") {
                clearCurrentActiveSession();
              } else if (!st.idleReason) {
                const takenOver = Boolean(st.app && !st.app.isIdleScreen && st.app.appId && st.app.appId !== "CC1AD845");
                if (takenOver) {
                  clearCurrentActiveSession();
                } else if (isFiniteMedia && !advancingQueue && ageMs > 5000) {
                  const dur = Number(activeSession.durationSec || 0);
                  const pos = Number(activeSession.positionSec || 0);
                  const sinceAnchorSec = Math.min(
                    20,
                    Math.max(0, (activeSession.firstIdleAtMs - (activeSession.clockAnchorMs || activeSession.startedAtMs || nowMs)) / 1000)
                  );
                  const estimatedPosSec = pos + sinceAnchorSec;
                  const reachedNearEnd =
                    activeSession.hasObservedPlaying &&
                    activeSession.state === "playing" &&
                    dur > 0 &&
                    (pos >= Math.max(1, dur - 20) || estimatedPosSec >= Math.max(5, dur - 8));
                  if (reachedNearEnd) {
                    consecutiveErrorSkips = 0;
                    await handleTrackFinished();
                  } else if (nowMs - (activeSession.clockAnchorMs || activeSession.startedAtMs || 0) > 15000) {
                    clearCurrentActiveSession();
                  }
                } else if (nowMs - (activeSession.clockAnchorMs || 0) > 15000 && !st.app) {
                  clearCurrentActiveSession();
                }
              } else if (nowMs - (activeSession.clockAnchorMs || 0) > 6000 && st.idleReason && st.idleReason !== "INTERRUPTED") {
                clearCurrentActiveSession();
              }
            }
          }
        }
      }

      publishAllTargets();
      emitUi("status");
    } finally {
      pollInFlight = false;
    }
  }

  async function handleTrackFinished() {
    if (advancingQueue) return;
    advancingQueue = true;
    try {
      if (!activeSession) return;
      const targetId = activeSession.targetId;
      if (repeat === "one" && queue[queueIndex]) {
        await playQueueIndex(queueIndex, targetId);
        return;
      }
      if (queue.length > 0) {
        const maxAttempts = Math.min(3, queue.length);
        let probeIdx = queueIndex;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let nextIdx = probeIdx + 1;
          if (shuffle && queue.length > 1) {
            nextIdx = Math.floor(Math.random() * queue.length);
          } else if (nextIdx >= queue.length) {
            nextIdx = repeat === "all" ? 0 : -1;
          }
          if (nextIdx < 0 || !queue[nextIdx]) break;
          try {
            await playQueueIndex(nextIdx, targetId);
            return;
          } catch {
            probeIdx = nextIdx;
          }
        }
      }
      const old = activeSession;
      activeSession = null;
      clearActiveSession(old.sessionId);
      emitBusEvent("playback_completed", {
        roomId: old.roomId,
        targetId: old.targetId,
        entityId: old.media && old.media.mediaId,
        summary: `Finished '${old.media.title}' on ${old.targetLabel}`,
      });
      emitUi("session");
    } finally {
      advancingQueue = false;
    }
  }

  function resolvePlaySource({ trackId = null, presetId = null, ytVideoId = null, url = null, tone = null, title = null, subtitle = null, artworkUrl = null, durationSec = 0, contentType = null, sourceKind = null } = {}) {
    if (ytVideoId) {
      const cleanId = String(ytVideoId).trim();
      return {
        ytVideoId: cleanId,
        streamUrl: `${streamOrigin}/stream/ytm/${encodeURIComponent(cleanId)}`,
        media: normalizeMediaItem({
          mediaId: `ytm:${cleanId}`,
          provider: "sound-caster",
          mediaKind: "audio",
          sourceKind: "file",
          timelineOwner: "target",
          title: title || "YouTube Music",
          subtitle: subtitle || "YouTube Music",
          artworkUrl: artworkUrl || null,
          durationSec: Number(durationSec) || 0,
          metadata: {
            ytVideoId: cleanId,
            presetId: presetId || null,
            contentType: contentType || "audio/mp4",
          },
        }),
      };
    }

    if (trackId) {
      const trk = library.getTrack(trackId);
      if (!trk) throw new Error(`Track '${trackId}' not found`);
      return {
        streamUrl: `${streamOrigin}/stream/track/${encodeURIComponent(trk.id)}`,
        media: normalizeMediaItem({
          mediaId: `sound:${trk.id}`,
          provider: "sound-caster",
          mediaKind: "audio",
          sourceKind: "file",
          timelineOwner: "target",
          title: title || trk.title,
          subtitle: subtitle || trk.folder,
          metadata: { trackId: trk.id, contentType: trk.contentType },
        }),
      };
    }

    if (presetId) {
      const preset = library.getPreset(presetId);
      if (!preset) {
        if (!url) throw new Error(`Preset '${presetId}' not found`);
      } else {
        if (preset.tone) {
          return resolvePlaySource({ tone: preset.tone, title: preset.title, subtitle: preset.subtitle });
        }
        return {
          streamUrl: preset.url,
          media: normalizeMediaItem({
            mediaId: preset.id,
            provider: "sound-caster",
            mediaKind: "audio",
            sourceKind: preset.sourceKind || "live",
            timelineOwner: "target",
            title: title || preset.title,
            subtitle: subtitle || preset.subtitle,
            metadata: { presetId: preset.id, contentType: preset.contentType || "audio/mpeg" },
          }),
        };
      }
    }

    if (tone) {
      const cleanTone = String(tone).replace(/[^a-z0-9_-]/gi, "");
      const isAmbient = cleanTone === "pink" || cleanTone === "brown" || cleanTone === "white";
      const labelMap = {
        pink: "Pink Noise (Sleep)",
        brown: "Brown Noise (Deep Sleep)",
        white: "White Noise",
        pa: "PA Broadcast Chime",
        doorbell: "Doorbell Chime",
        dinner: "Dinner Bell Chime",
        bedtime: "Bedtime Chime",
      };
      return {
        streamUrl: `${streamOrigin}/stream/tone/${encodeURIComponent(cleanTone)}`,
        media: normalizeMediaItem({
          mediaId: `sound:tone:${cleanTone}`,
          provider: "sound-caster",
          mediaKind: "audio",
          sourceKind: "file",
          timelineOwner: "target",
          title: title || labelMap[cleanTone] || `Tone (${cleanTone})`,
          subtitle: subtitle || (isAmbient ? "Local Ambient Loop" : "Local House Chime"),
          metadata: { tone: cleanTone, contentType: "audio/wav" },
        }),
      };
    }

    if (url) {
      const cleanUrl = String(url).trim();
      if (!/^https?:\/\//i.test(cleanUrl)) {
        throw new Error("Stream URL must start with http:// or https://");
      }
      return {
        streamUrl: cleanUrl,
        media: normalizeMediaItem({
          provider: "sound-caster",
          mediaKind: "audio",
          sourceKind: sourceKind || "live",
          timelineOwner: "target",
          title: title || cleanUrl.split("/").pop() || "Audio Stream",
          subtitle: subtitle || "Direct URL Stream",
          streamUrl: cleanUrl,
          metadata: { contentType: contentType || undefined },
        }),
      };
    }

    throw new Error("Missing trackId, presetId, tone, or url");
  }

  async function play(params = {}) {
    const target = getTarget(params.targetId) || getTargets().find((t) => t.online);
    if (!target) throw new Error("No Google Cast speaker or group discovered on LAN");

    const resolved = resolvePlaySource(params);
    if (!params.ytVideoId && ytm && ytm.parseYouTubeUrl(resolved.streamUrl)) {
      const pl = await ytm.resolvePlaylist(resolved.streamUrl);
      if (!pl || !Array.isArray(pl.tracks) || !pl.tracks.length) {
        throw new Error("No playable tracks found in YouTube Music playlist");
      }
      queue = pl.tracks.map((t) => ({
        ytVideoId: t.ytVideoId,
        title: t.title,
        subtitle: t.subtitle,
        artworkUrl: t.artworkUrl || null,
        durationSec: t.durationSec || 0,
        presetId: params.presetId || null,
      }));
      queueIndex = 0;
      if (pl.tracks.length > 1) repeat = "all";
      else if (pl.listId) repeat = "one";
      emitUi("queue");
      return playQueueIndex(0, target.id, { volume: params.volume, actor: params.actor });
    }

    let streamUrl = resolved.streamUrl;
    const media = resolved.media;
    if (resolved.ytVideoId && ytm) {
      const audio = await ytm.ensureAudioFile(resolved.ytVideoId);
      streamUrl = audio.remoteStreamUrl || `${streamOrigin}/stream/ytm/${encodeURIComponent(resolved.ytVideoId)}`;
      media.metadata = {
        ...(media.metadata || {}),
        contentType: audio.contentType || "audio/mp4",
      };
    }

    const vol = typeof params.volume === "number" ? params.volume : undefined;
    const startAtSec = typeof params.startAtSec === "number" ? params.startAtSec : 0;

    clearTrackEndTimer();
    consecutiveErrorSkips = 0;
    const prevSid = activeSession ? activeSession.sessionId : null;
    await driver.play(target, { streamUrl, media, startAtSec, volume: vol });

    if (prevSid) clearActiveSession(prevSid);

    const sessionId = `sess_sc_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
    const curState = targetStates.get(target.id) || {};
    const nowMs = Date.now();
    activeSession = {
      sessionId,
      ownerInstanceId: nodeId,
      provider: "sound-caster",
      media,
      targetId: target.id,
      targetLabel: target.label,
      targetKind: "cast",
      roomId: target.roomId || null,
      state: "playing",
      hasObservedPlaying: false,
      firstIdleAtMs: null,
      positionSec: startAtSec,
      durationSec: media.durationSec || 0,
      volume: typeof vol === "number" ? vol : (typeof curState.volume === "number" ? curState.volume : 50),
      muted: false,
      startedAtMs: nowMs,
      clockAnchorMs: nowMs,
      startedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      capabilities: {
        seek: media.sourceKind !== "live",
        pause: true,
        chapters: false,
        tracks: queue.length > 1,
        rate: false,
        volume: true,
        quality: false,
        handoff: true,
      },
      streamUrl,
      launchMode: "castv2",
      _target: target,
    };

    scheduleTrackEndCheck();

    targetStates.set(target.id, {
      ...(targetStates.get(target.id) || {}),
      playing: true,
      paused: false,
      playerState: "PLAYING",
      title: media.title,
      subtitle: media.subtitle,
      volume: activeSession.volume,
      muted: false,
      updatedAt: new Date(nowMs).toISOString(),
    });

    publishActiveSession();
    publishAllTargets();
    emitBusEvent("playback_started", {
      roomId: target.roomId,
      targetId: target.id,
      entityId: media.mediaId,
      actor: params.actor || "user",
      summary: `Playing '${media.title}' on ${target.label}`,
      data: { sessionId, streamUrl, title: media.title },
    });
    emitUi("session");

    if (ytm && queue.length > 1 && queueIndex >= 0) {
      let nextIdx = queueIndex + 1;
      if (nextIdx >= queue.length) nextIdx = repeat === "all" ? 0 : -1;
      const nextItem = nextIdx >= 0 ? queue[nextIdx] : null;
      if (nextItem && nextItem.ytVideoId && nextItem.ytVideoId !== resolved.ytVideoId) {
        ytm.prefetch(nextItem.ytVideoId);
      }
    }

    return { ok: true, session: createSessionSnapshot(activeSession) };
  }

  async function playQueueIndex(idx, targetId = null, extraOpts = {}) {
    if (idx < 0 || idx >= queue.length) throw new Error("Queue index out of bounds");
    queueIndex = idx;
    const item = queue[idx];
    return play({
      ...item,
      ...(typeof extraOpts.volume === "number" ? { volume: extraOpts.volume } : {}),
      ...(extraOpts.actor ? { actor: extraOpts.actor } : {}),
      targetId: targetId || (activeSession && activeSession.targetId) || item.targetId,
    });
  }

  async function control({ targetId = null, sessionId = null, action = "pause", value = null, seconds = null, muted = null, actor = "user" } = {}) {
    const act = String(action || "").trim().toLowerCase();
    if (act === "next") {
      if (!queue.length) throw new Error("Queue is empty");
      const nextIdx = shuffle && queue.length > 1
        ? Math.floor(Math.random() * queue.length)
        : (queueIndex + 1) % queue.length;
      return playQueueIndex(nextIdx, targetId);
    }
    if (act === "prev") {
      if (!queue.length) throw new Error("Queue is empty");
      const prevIdx = (queueIndex - 1 + queue.length) % queue.length;
      return playQueueIndex(prevIdx, targetId);
    }

    let target = targetId ? getTarget(targetId) : null;
    if (!target && sessionId && activeSession && activeSession.sessionId === sessionId) {
      target = getTarget(activeSession.targetId);
    }
    if (!target && activeSession) {
      target = getTarget(activeSession.targetId);
    }
    if (!target) throw new Error("Target speaker/group not found");

    let res;
    if (act === "pause") {
      clearTrackEndTimer();
      res = await driver.pause(target);
      targetStates.set(target.id, {
        ...(targetStates.get(target.id) || {}),
        playing: true,
        paused: true,
        playerState: "PAUSED",
        updatedAt: new Date().toISOString(),
      });
      if (activeSession && activeSession.targetId === target.id) {
        activeSession.state = "paused";
        activeSession.updatedAt = new Date().toISOString();
        publishActiveSession();
      }
      emitBusEvent("playback_paused", { roomId: target.roomId, targetId: target.id, actor, summary: `Paused ${target.label}` });
    } else if (act === "resume" || act === "play") {
      res = await driver.resume(target);
      if (activeSession && activeSession.targetId === target.id) {
        activeSession.state = "playing";
        activeSession.updatedAt = new Date().toISOString();
        scheduleTrackEndCheck();
        publishActiveSession();
      }
      emitBusEvent("playback_resumed", { roomId: target.roomId, targetId: target.id, actor, summary: `Resumed ${target.label}` });
    } else if (act === "toggle") {
      const st = targetStates.get(target.id) || {};
      return control({ targetId: target.id, sessionId, action: st.paused ? "resume" : "pause", actor });
    } else if (act === "stop") {
      clearTrackEndTimer();
      res = await driver.stop(target);
      if (activeSession && activeSession.targetId === target.id) {
        consecutiveErrorSkips = 0;
        const old = activeSession;
        activeSession = null;
        clearActiveSession(old.sessionId);
      }
      targetStates.set(target.id, {
        ...(targetStates.get(target.id) || {}),
        playing: false,
        paused: false,
        playerState: "IDLE",
        title: null,
        subtitle: null,
        updatedAt: new Date().toISOString(),
      });
      emitBusEvent("playback_stopped", { roomId: target.roomId, targetId: target.id, actor, summary: `Stopped ${target.label}` });
    } else if (act === "seek") {
      const secVal = seconds !== null && seconds !== undefined ? Number(seconds) : Number(value || 0);
      res = await driver.seek(target, { positionSec: secVal });
      if (activeSession && activeSession.targetId === target.id) {
        activeSession.positionSec = Math.max(0, Math.round(secVal));
        publishActiveSession();
      }
    } else if (act === "volume") {
      const vol = Math.max(0, Math.min(100, Math.round(Number(value !== null && value !== undefined ? value : 50))));
      res = await driver.setVolume(target, { volume: vol });
      targetStates.set(target.id, { ...(targetStates.get(target.id) || {}), volume: res.volume, muted: Boolean(res.muted), updatedAt: new Date().toISOString() });
      if (activeSession && activeSession.targetId === target.id) {
        activeSession.volume = res.volume;
        activeSession.muted = Boolean(res.muted);
        publishActiveSession();
      }
      emitBusEvent("volume_changed", { roomId: target.roomId, targetId: target.id, actor, summary: `Set ${target.label} volume to ${res.volume}%`, data: { volume: res.volume } });
    } else if (act === "mute") {
      const curMuted = Boolean((targetStates.get(target.id) || {}).muted);
      const nextMuted = typeof muted === "boolean" ? muted : (typeof value === "boolean" ? value : !curMuted);
      res = await driver.setMute(target, { muted: nextMuted });
      targetStates.set(target.id, { ...(targetStates.get(target.id) || {}), muted: res.muted, updatedAt: new Date().toISOString() });
      if (activeSession && activeSession.targetId === target.id) {
        activeSession.muted = res.muted;
        publishActiveSession();
      }
    } else {
      throw new Error(`Unsupported Cast control action '${action}'`);
    }

    publishAllTargets();
    emitUi("control", { targetId: target.id, action: act });
    return { ok: true, targetId: target.id, ...res, session: activeSession ? createSessionSnapshot(activeSession) : null };
  }

  async function switchTarget({ targetId, newTargetId, actor = "user" } = {}) {
    if (!activeSession) throw new Error("No active Sound Caster session to move");
    clearTrackEndTimer();
    const resolvedId = targetId || newTargetId;
    const newTarget = getTarget(resolvedId);
    if (!newTarget) throw new Error(`Target '${resolvedId}' not found`);
    const oldTarget = getTarget(activeSession.targetId);
    const savedPos = activeSession.media.sourceKind === "live" ? 0 : activeSession.positionSec || 0;
    const streamUrl = activeSession.streamUrl;
    const media = activeSession.media;

    if (oldTarget && oldTarget.id !== newTarget.id) {
      await driver.stop(oldTarget).catch(() => {});
    }
    await driver.play(newTarget, { streamUrl, media, startAtSec: savedPos });

    const oldLabel = activeSession.targetLabel;
    activeSession.targetId = newTarget.id;
    activeSession.targetLabel = newTarget.label;
    activeSession.roomId = newTarget.roomId || null;
    activeSession._target = newTarget;
    activeSession.state = "playing";
    activeSession.updatedAt = new Date().toISOString();
    scheduleTrackEndCheck();

    publishActiveSession();
    publishAllTargets();
    emitBusEvent("target_switched", {
      roomId: newTarget.roomId,
      targetId: newTarget.id,
      entityId: media.mediaId,
      actor,
      summary: `Moved '${media.title}' from ${oldLabel} to ${newTarget.label}`,
    });
    emitUi("session");
    return { ok: true, session: createSessionSnapshot(activeSession) };
  }

  async function castIntercomClip({ buffer, contentType = "audio/wav", ext = ".wav", targetId = null, chime = "pa", volume = null, title = "Voice Intercom", actor = "user" } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error("Empty audio clip");
    const target = getTarget(targetId) || getTarget("cast:group-all") || getTargets().find((t) => t.online);
    if (!target) throw new Error("No Google Cast speaker or group available");

    let finalBuf = buffer;
    let finalType = contentType;
    let finalExt = ext;
    if (contentType.includes("wav") || ext === ".wav") {
      finalBuf = prependChimeToWav(buffer, chime);
      finalType = "audio/wav";
      finalExt = ".wav";
    }
    const durSec = finalType === "audio/wav" ? estimateWavDurationSec(finalBuf, 5) : 6;
    const clip = library.saveClip(finalBuf, { contentType: finalType, ext: finalExt, title, durationSec: durSec });
    const clipUrl = `${streamOrigin}/stream/clip/${encodeURIComponent(clip.clipId)}`;

    const volNum = volume !== null && volume !== undefined && volume !== "" ? Number(volume) : null;
    if (activeSession && activeSession.targetId === target.id) {
      clearCurrentActiveSession();
    }
    await driver.announce(target, {
      streamUrl: clipUrl,
      contentType: finalType,
      title,
      subtitle: "Pocket Cloud Intercom",
      volume: Number.isFinite(volNum) ? volNum : null,
      durationSec: durSec,
      restoreVolume: true,
    });

    emitBusEvent("intercom_broadcast", {
      roomId: target.roomId,
      targetId: target.id,
      actor,
      summary: `Intercom voice clip (${durSec.toFixed(1)}s) → ${target.label}`,
      data: { clipId: clip.clipId, durationSec: durSec, chime },
    });
    emitUi("intercom", { targetId: target.id, clipId: clip.clipId });
    return { ok: true, targetId: target.id, targetLabel: target.label, clipId: clip.clipId, durationSec: durSec, streamUrl: clipUrl };
  }

  async function announceText({ text, targetId = null, chime = "pa", volume = null, actor = "user" } = {}) {
    const clean = String(text || "").trim();
    if (!clean) throw new Error("Missing announcement text");
    const target = getTarget(targetId) || getTarget("cast:group-all") || getTargets().find((t) => t.online);
    if (!target) throw new Error("No Google Cast speaker or group available");

    const syn = await tts.synthesize(clean, { chime });
    const clip = library.saveClip(syn.buffer, {
      contentType: syn.contentType,
      ext: ".wav",
      title: clean.slice(0, 60),
      durationSec: syn.durationSec,
    });
    const clipUrl = `${streamOrigin}/stream/clip/${encodeURIComponent(clip.clipId)}`;
    const volNum = volume !== null && volume !== undefined && volume !== "" ? Number(volume) : null;

    if (activeSession && activeSession.targetId === target.id) {
      clearCurrentActiveSession();
    }
    await driver.announce(target, {
      streamUrl: clipUrl,
      contentType: syn.contentType,
      title: "House Announcement",
      subtitle: clean.slice(0, 80),
      volume: Number.isFinite(volNum) ? volNum : null,
      durationSec: syn.durationSec,
      restoreVolume: true,
    });

    emitBusEvent("announcement_played", {
      roomId: target.roomId,
      targetId: target.id,
      actor,
      summary: `Announced "${clean.slice(0, 60)}" → ${target.label} (${syn.engine})`,
      data: { engine: syn.engine, spoken: syn.spoken, durationSec: syn.durationSec },
    });
    emitUi("announce", { targetId: target.id });
    return {
      ok: true,
      targetId: target.id,
      targetLabel: target.label,
      engine: syn.engine,
      spoken: syn.spoken,
      note: syn.note || null,
      durationSec: syn.durationSec,
    };
  }

  async function playDiscAudio({ targetId = null, actor = "user" } = {}) {
    const token = readClusterTokenFallback();
    const headers = token ? { "X-Cluster-Token": token } : {};
    // Try Disc Caster via env, site-config, or cluster peers
    const site = appKit.loadSiteConfig();
    const candSet = new Set();
    if (process.env.DISC_CASTER_URL) candSet.add(process.env.DISC_CASTER_URL.replace(/\/+$/, ""));
    if (site.endpoints && site.endpoints.discCasterUrl) candSet.add(site.endpoints.discCasterUrl.replace(/\/+$/, ""));
    if (site.nodes && site.nodes.macHost) candSet.add(`http://${site.nodes.macHost}.local:8095/disc-caster`);
    try {
      const nRes = await fetch(`${clusterAgentUrl.replace(/\/+$/, "")}/api/cluster/nodes`, { headers, signal: AbortSignal.timeout(2500) });
      if (nRes.ok) {
        const nData = await nRes.json();
        for (const n of Array.isArray(nData && nData.nodes) ? nData.nodes : []) {
          if (n && n.online !== false && (n.platform === "macos" || (n.roles || []).includes("disc") || (n.apps || []).some((a) => a.id === "disc-caster")) && n.lanIp) {
            candSet.add(`http://${n.lanIp}:8095/disc-caster`);
          }
        }
      }
    } catch {}
    const candidates = Array.from(candSet);
    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/state`, { headers, signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const st = await res.json();
        if (st && st.disc && st.disc.present && st.disc.kind === "cd") {
          return play({
            targetId,
            url: `${base}/live-audio`,
            title: st.disc.label || "Audio CD",
            subtitle: "Disc Caster SuperDrive",
            contentType: "audio/mpeg",
            sourceKind: "live",
            actor,
          });
        }
      } catch {}
    }
    throw new Error("No Audio CD currently active on MacBook SuperDrive (Disc Caster)");
  }

  function manageQueue({ action = "list", item = null, index = null, shuffle: shuf = null, repeat: rep = null } = {}) {
    const act = String(action || "list").toLowerCase();
    if (act === "add" && item) {
      const resolved = resolvePlaySource(item);
      queue.push({ ...item, title: resolved.media.title, subtitle: resolved.media.subtitle });
    } else if (act === "remove" && typeof index === "number" && queue[index]) {
      queue.splice(index, 1);
      if (queueIndex >= queue.length) queueIndex = queue.length - 1;
    } else if (act === "clear") {
      queue = [];
      queueIndex = -1;
    } else if (act === "shuffle") {
      shuffle = typeof shuf === "boolean" ? shuf : !shuffle;
    } else if (act === "repeat") {
      repeat = rep || (repeat === "none" ? "all" : repeat === "all" ? "one" : "none");
    }
    emitUi("queue");
    return getQueueSnapshot();
  }

  function getQueueSnapshot() {
    return { items: queue.slice(), index: queueIndex, shuffle, repeat };
  }

  function listIntercoms() {
    return intercomStore.list();
  }

  function createIntercom({ name = null, targetA, targetB, chime = "pa", volume = null } = {}) {
    const tA = getTarget(targetA);
    const tB = getTarget(targetB);
    if (!tA) throw new Error(`Speaker A '${targetA}' not found`);
    if (!tB) throw new Error(`Speaker B '${targetB}' not found`);
    const volNum = volume !== null && volume !== undefined && volume !== "" ? Number(volume) : null;
    const ch = intercomStore.create({
      name,
      targetA: tA.id,
      targetB: tB.id,
      labelA: tA.label,
      labelB: tB.label,
      chime: chime || "pa",
      volume: Number.isFinite(volNum) ? volNum : null,
    });
    emitBusEvent("intercom_channel_created", {
      targetId: tA.id,
      summary: `Created intercom pair '${ch.name}'`,
      data: { channelId: ch.id, targetA: ch.targetA, targetB: ch.targetB },
    });
    emitUi("intercoms");
    return ch;
  }

  function deleteIntercom(id) {
    const out = intercomStore.remove(id);
    emitBusEvent("intercom_channel_deleted", {
      summary: `Deleted intercom pair ${id}`,
      data: { channelId: id },
    });
    emitUi("intercoms");
    return out;
  }

  async function sendIntercomChannelClip({
    channelId,
    direction = "AtoB",
    buffer,
    contentType = "audio/wav",
    ext = ".wav",
    chime = null,
    volume = null,
    actor = "user",
  } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error("Empty audio clip");
    const ch = intercomStore.get(channelId);
    if (!ch) throw new Error(`Intercom channel '${channelId}' not found`);

    const dir = String(direction || "AtoB").trim();
    const tA = getTarget(ch.targetA);
    const tB = getTarget(ch.targetB);
    let destTargets = [];
    let fromLabel = ch.labelA;
    let toLabel = ch.labelB;
    if (dir === "BtoA") {
      if (!tA) throw new Error(`Target '${ch.targetA}' unavailable`);
      destTargets = [tA];
      fromLabel = ch.labelB;
      toLabel = ch.labelA;
    } else if (dir === "both") {
      destTargets = [tA, tB].filter(Boolean);
      if (!destTargets.length) throw new Error("Neither intercom speaker is available");
      fromLabel = ch.name;
      toLabel = `${ch.labelA} & ${ch.labelB}`;
    } else {
      if (!tB) throw new Error(`Target '${ch.targetB}' unavailable`);
      destTargets = [tB];
      fromLabel = ch.labelA;
      toLabel = ch.labelB;
    }

    const effectiveChime = chime !== null && chime !== undefined ? chime : ch.chime || "pa";
    const effectiveVolRaw = volume !== null && volume !== undefined && volume !== "" ? volume : ch.volume;
    const volNum = effectiveVolRaw !== null && effectiveVolRaw !== undefined && effectiveVolRaw !== "" ? Number(effectiveVolRaw) : null;

    let finalBuf = buffer;
    let finalType = contentType;
    let finalExt = ext;
    if (contentType.includes("wav") || ext === ".wav") {
      finalBuf = prependChimeToWav(buffer, effectiveChime);
      finalType = "audio/wav";
      finalExt = ".wav";
    }
    const durSec = finalType === "audio/wav" ? estimateWavDurationSec(finalBuf, 5) : 6;
    const clip = library.saveClip(finalBuf, {
      contentType: finalType,
      ext: finalExt,
      title: `Intercom: ${fromLabel} → ${toLabel}`,
      durationSec: durSec,
    });
    const clipUrl = `${streamOrigin}/stream/clip/${encodeURIComponent(clip.clipId)}`;

    if (activeSession && destTargets.some((d) => d.id === activeSession.targetId)) {
      clearCurrentActiveSession();
    }
    await Promise.all(
      destTargets.map((tgt) =>
        driver.announce(tgt, {
          streamUrl: clipUrl,
          contentType: finalType,
          title: `Intercom from ${fromLabel}`,
          subtitle: ch.name,
          volume: Number.isFinite(volNum) ? volNum : null,
          durationSec: durSec,
          restoreVolume: true,
        })
      )
    );

    const clipMeta = {
      clipId: clip.clipId,
      streamUrl: `${basePath}/stream/clip/${encodeURIComponent(clip.clipId)}`,
      direction: dir,
      fromLabel,
      toLabel,
      durationSec: durSec,
      ts: new Date().toISOString(),
    };
    const updatedChannel = intercomStore.recordClip(channelId, clipMeta);

    emitBusEvent("intercom_sent", {
      roomId: destTargets[0] ? destTargets[0].roomId : null,
      targetId: destTargets.map((d) => d.id).join(","),
      actor,
      summary: `Intercom (${fromLabel} → ${toLabel}, ${durSec.toFixed(1)}s)`,
      data: { channelId, ...clipMeta },
    });
    emitUi("intercoms", { channelId });
    return {
      ok: true,
      channel: updatedChannel,
      clip: clipMeta,
      streamUrl: clipUrl,
      targets: destTargets.map((d) => d.id),
    };
  }

  function wireMqttCommands() {
    if (!bus || typeof bus.onCommand !== "function") return;
    commandUnsubs.push(
      bus.onCommand("media", "sound-caster", async (action, params) => {
        if (action === "play") return play(params);
        if (action === "announce") return announceText(params);
        if (action === "discover") return { ok: true, targets: await discover() };
        if (action === "switch-target") return switchTarget(params);
        if (action === "intercom-create") return createIntercom(params);
        if (action === "intercom-delete") return deleteIntercom(params.id || params.channelId);
        if (action === "intercom-list") return { ok: true, intercoms: listIntercoms() };
        return control({ ...params, action });
      })
    );
    commandUnsubs.push(
      bus.onCommand("media", "target/+", async (action, params, meta) => {
        const tgtId = meta.scope.split("/").slice(1).join("/");
        if (!targetsById.has(tgtId)) return null;
        if (action === "play") return play({ ...params, targetId: tgtId });
        if (action === "announce") return announceText({ ...params, targetId: tgtId });
        return control({ ...params, targetId: tgtId, action });
      })
    );
    commandUnsubs.push(
      bus.onCommand("media", "session/+", async (action, params, meta) => {
        const sid = meta.scope.split("/")[1];
        if (!activeSession || activeSession.sessionId !== sid) return null;
        if (action === "switch-target") return switchTarget({ ...params, sessionId: sid });
        return control({ ...params, sessionId: sid, action });
      })
    );
    if (typeof bus.subscribe === "function") {
      const topicRoot = bus.TOPIC_ROOT || "pocketcloud/v1";
      commandUnsubs.push(
        bus.subscribe(`${topicRoot}/events/media/+/+`, (msg) => {
          const env = msg && msg.json;
          if (!env || env.instanceId === nodeId || !activeSession) return;
          const eventTargets = env.targetId ? String(env.targetId).split(",") : [];
          if (!eventTargets.includes(activeSession.targetId)) return;
          if (
            env.type === "playback_stopped" ||
            env.type === "playback_started" ||
            env.type === "intercom_broadcast" ||
            env.type === "announcement_played" ||
            env.type === "intercom_sent"
          ) {
            clearCurrentActiveSession();
          } else if (env.type === "playback_paused") {
            clearTrackEndTimer();
            activeSession.state = "paused";
            activeSession.updatedAt = new Date().toISOString();
            publishActiveSession();
            emitUi("session");
          }
        })
      );
    }

    if (shouldHandleButtonTriggers && typeof bus.subscribe === "function") {
      const handleButtonMqtt = (msg) => {
        const topic = String((msg && msg.topic) || "");
        if (!topic.startsWith("zigbee2mqtt/")) return;
        const rest = topic.slice("zigbee2mqtt/".length);
        let devName = "";
        let action = "";
        if (rest.endsWith("/action")) {
          devName = rest.slice(0, -"/action".length).trim();
          action = typeof msg.payload === "string" ? msg.payload.trim() : "";
        } else if (!rest.includes("/")) {
          devName = rest.trim();
          const json = msg.json && typeof msg.json === "object" ? msg.json : null;
          action = json && typeof json.action === "string" ? json.action.trim() : "";
        } else {
          return;
        }
        if (!devName || !action) return;

        const devLow = devName.toLowerCase();
        const actLow = action.toLowerCase();
        for (const trig of configuredButtonTriggers) {
          if (!trig || trig.enabled === false) continue;
          if (String(trig.z2mDevice || "").trim().toLowerCase() !== devLow) continue;
          const allowed = Array.isArray(trig.actions) && trig.actions.length
            ? trig.actions.map((a) => String(a).trim().toLowerCase())
            : ["single", "double", "hold"];
          if (!allowed.includes(actLow)) continue;

          const st = buttonTriggerState.get(trig.id) || {
            lastAction: null,
            lastActionAt: null,
            lastTriggeredAt: null,
            lastTriggerMs: 0,
            inFlight: false,
            lastError: null,
          };
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          st.lastAction = actLow;
          st.lastActionAt = nowIso;
          buttonTriggerState.set(trig.id, st);

          const dedupMs = Math.max(200, Number(trig.dedupMs || 2500));
          if (st.inFlight || (st.lastTriggerMs && nowMs - st.lastTriggerMs < dedupMs)) {
            return;
          }
          st.inFlight = true;
          st.lastTriggerMs = nowMs;
          st.lastTriggeredAt = nowIso;
          st.lastError = null;
          emitUi("buttonTriggers", { triggerId: trig.id });

          const resolvedPresetId = trig.presetId && library.getPreset(trig.presetId) ? trig.presetId : undefined;
          play({
            targetId: trig.targetId,
            url: trig.url,
            ...(resolvedPresetId ? { presetId: resolvedPresetId } : {}),
            actor: `zigbee:${trig.id}`,
          })
            .catch((err) => {
              st.lastError = err && err.message ? err.message : String(err);
              emitUi("buttonTriggers", { triggerId: trig.id });
            })
            .finally(() => {
              st.inFlight = false;
            });
          return;
        }
      };
      commandUnsubs.push(bus.subscribe("zigbee2mqtt/+/action", handleButtonMqtt));
      commandUnsubs.push(bus.subscribe("zigbee2mqtt/+", handleButtonMqtt));
    }
  }

  function start() {
    wireMqttCommands();
    // Seed from cache if available
    if (castCacheFile !== null && castCacheFile !== false) {
      for (const cached of castDiscovery.loadCachedCastDevices(castCacheFile)) {
        targetsById.set(cached.id, cached);
      }
    }
    intercomStore.publishAll();
    discover().catch(() => {});
    if (discoverIntervalMs > 0) {
      discoverTimer = setInterval(() => discover().catch(() => {}), discoverIntervalMs);
      if (typeof discoverTimer.unref === "function") discoverTimer.unref();
    }
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => pollTargets().catch(() => {}), pollIntervalMs);
      if (typeof pollTimer.unref === "function") pollTimer.unref();
    }
  }

  async function stop() {
    clearTrackEndTimer();
    if (discoverTimer) {
      clearInterval(discoverTimer);
      discoverTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const u of commandUnsubs) {
      try {
        u();
      } catch {}
    }
    commandUnsubs.length = 0;
    if (activeSession) {
      clearActiveSession(activeSession.sessionId);
      activeSession = null;
    }
  }

  function getOverview() {
    const targets = getTargets();
    return {
      ok: true,
      streamOrigin,
      lastDiscoveredAt,
      targets,
      groups: targets.filter((t) => t.isGroup),
      speakers: targets.filter((t) => !t.isGroup),
      activeSession: activeSession ? createSessionSnapshot(activeSession) : null,
      queue: getQueueSnapshot(),
      library: library.listTracks(),
      presets: library.listPresets(),
      intercoms: intercomStore.list(),
      buttonTriggers: configuredButtonTriggers.map((trig) => {
        const st = buttonTriggerState.get(trig.id) || {};
        return {
          ...trig,
          activeOwner: shouldHandleButtonTriggers,
          lastAction: st.lastAction || null,
          lastActionAt: st.lastActionAt || null,
          lastTriggeredAt: st.lastTriggeredAt || null,
          lastError: st.lastError || null,
        };
      }),
      activity: activity.slice(0, 20),
    };
  }

  return {
    streamOrigin,
    start,
    stop,
    discover,
    pollTargets,
    getTargets,
    getTarget,
    getOverview,
    play,
    playQueueIndex,
    playDiscAudio,
    control,
    switchTarget,
    castIntercomClip,
    announceText,
    manageQueue,
    listIntercoms,
    createIntercom,
    deleteIntercom,
    sendIntercomChannelClip,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
}

module.exports = {
  resolveLanIp,
  createCastManager,
};
