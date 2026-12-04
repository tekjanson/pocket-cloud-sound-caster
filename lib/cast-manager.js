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
  driver = castDriver,
  discoverFn = castDiscovery.discoverCastDevices,
  discoverIntervalMs = 60000,
  pollIntervalMs = 10000,
  streamHost = null,
  intercoms = null,
  castCacheFile = undefined,
} = {}) {
  const siteConfig = appKit.loadSiteConfig();
  nodeId = nodeId || (siteConfig.nodes && siteConfig.nodes.server) || "server-1";
  const emitter = new EventEmitter();
  const targetsById = new Map();
  const targetStates = new Map();
  const activity = [];
  const commandUnsubs = [];
  const intercomStore = intercoms || createIntercomStore({ dataDir: library.rootDir, bus });

  let activeSession = null;
  let queue = [];
  let queueIndex = -1;
  let shuffle = false;
  let repeat = "none"; // none | one | all
  let lastDiscoveredAt = null;
  let discoverTimer = null;
  let pollTimer = null;
  let discoverInFlight = null;
  let pollInFlight = false;
  let advancingQueue = false;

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
            activeSession.positionSec = st.positionSec || activeSession.positionSec;
            if (st.durationSec > 0) activeSession.durationSec = st.durationSec;
            activeSession.state = st.buffering ? "buffering" : st.paused ? "paused" : "playing";
            activeSession.clockAnchorMs = Date.now();
            activeSession.updatedAt = new Date().toISOString();
            publishActiveSession();
          } else if (st.playerState === "IDLE" && Date.now() - (activeSession.clockAnchorMs || 0) > 6000) {
            if (st.idleReason === "FINISHED" && !advancingQueue) {
              await handleTrackFinished();
            } else if (st.idleReason && st.idleReason !== "INTERRUPTED") {
              const oldId = activeSession.sessionId;
              activeSession = null;
              clearActiveSession(oldId);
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
        let nextIdx = queueIndex + 1;
        if (shuffle && queue.length > 1) {
          nextIdx = Math.floor(Math.random() * queue.length);
        } else if (nextIdx >= queue.length) {
          nextIdx = repeat === "all" ? 0 : -1;
        }
        if (nextIdx >= 0 && queue[nextIdx]) {
          await playQueueIndex(nextIdx, targetId);
          return;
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

  function resolvePlaySource({ trackId = null, presetId = null, url = null, tone = null, title = null, subtitle = null, contentType = null, sourceKind = null } = {}) {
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
      if (!preset) throw new Error(`Preset '${presetId}' not found`);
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

    const { streamUrl, media } = resolvePlaySource(params);
    const vol = typeof params.volume === "number" ? params.volume : undefined;
    const startAtSec = typeof params.startAtSec === "number" ? params.startAtSec : 0;

    const prevSid = activeSession ? activeSession.sessionId : null;
    await driver.play(target, { streamUrl, media, startAtSec, volume: vol });

    if (prevSid) clearActiveSession(prevSid);

    const sessionId = `sess_sc_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
    const curState = targetStates.get(target.id) || {};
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
      positionSec: startAtSec,
      durationSec: media.durationSec || 0,
      volume: typeof vol === "number" ? vol : (typeof curState.volume === "number" ? curState.volume : 50),
      muted: false,
      clockAnchorMs: Date.now(),
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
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

    targetStates.set(target.id, {
      ...(targetStates.get(target.id) || {}),
      playing: true,
      paused: false,
      playerState: "PLAYING",
      title: media.title,
      subtitle: media.subtitle,
      volume: activeSession.volume,
      muted: false,
      updatedAt: new Date().toISOString(),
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
    return { ok: true, session: createSessionSnapshot(activeSession) };
  }

  async function playQueueIndex(idx, targetId = null) {
    if (idx < 0 || idx >= queue.length) throw new Error("Queue index out of bounds");
    queueIndex = idx;
    const item = queue[idx];
    return play({
      ...item,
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
      res = await driver.pause(target);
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
        publishActiveSession();
      }
      emitBusEvent("playback_resumed", { roomId: target.roomId, targetId: target.id, actor, summary: `Resumed ${target.label}` });
    } else if (act === "toggle") {
      const st = targetStates.get(target.id) || {};
      return control({ targetId: target.id, sessionId, action: st.paused ? "resume" : "pause", actor });
    } else if (act === "stop") {
      res = await driver.stop(target);
      if (activeSession && activeSession.targetId === target.id) {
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
