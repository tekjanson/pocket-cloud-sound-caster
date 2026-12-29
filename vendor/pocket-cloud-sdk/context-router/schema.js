"use strict";

const crypto = require("crypto");

const CONTEXT_ENVELOPE_VERSION = 1;

const VALID_SESSION_POLICIES = new Set([
  "follow_active",
  "thread_bound",
  "agy_default",
  "pinned",
  "fork_with_capsule",
  "ephemeral",
  "new",
]);

const VALID_COLLISION_POLICIES = new Set(["queue", "barge_in", "fork"]);
const VALID_TIERS = new Set(["fast_path", "warm_fast", "full_agy", "queue", "local_ollama"]);
const VALID_OUTPUT_FORMATS = new Set([
  "spoken_tts",
  "glasses_plain",
  "glasses_hud",
  "diary_ink",
  "markdown",
  "json_meta",
  "epaper_card",
]);
const VALID_PRIVACY_LEVELS = new Set(["private", "household", "public"]);

const AI_MQTT_TOPICS = Object.freeze({
  activeThread: "pocketcloud/v1/ai/threads/active",
  threadEvents: (threadId) => `pocketcloud/v1/ai/threads/${String(threadId || "").trim()}/events`,
  threadEventsFilter: "pocketcloud/v1/ai/threads/+/events",
  ingress: (surface, deviceId) =>
    `pocketcloud/v1/ai/ingress/${String(surface || "unknown").trim()}/${String(deviceId || "default").trim()}`,
  ingressFilter: "pocketcloud/v1/ai/ingress/+/+",
  reply: (deviceId) => `pocketcloud/v1/ai/reply/${String(deviceId || "default").trim()}`,
});

const HOUSEHOLD_SURFACES = new Set(["esp-voice", "esp-epaper", "home-hub"]);

const SURFACE_PROFILES = Object.freeze({
  "pocket-call": Object.freeze({
    format: "spoken_tts",
    maxSentences: 3,
    maxChars: 480,
    privacyMax: "private",
    collisionPolicy: "barge_in",
    tier: "warm_fast",
    allowMetaBlock: true,
    sessionPolicy: "thread_bound",
  }),
  "even-ai": Object.freeze({
    format: "glasses_plain",
    maxSentences: 6,
    maxChars: 900,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "even-hud": Object.freeze({
    format: "glasses_hud",
    maxSentences: 4,
    maxChars: 600,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "even-comms": Object.freeze({
    format: "glasses_plain",
    maxSentences: 6,
    maxChars: 900,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "esp-voice": Object.freeze({
    format: "spoken_tts",
    maxSentences: 2,
    maxChars: 320,
    privacyMax: "household",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "esp-epaper": Object.freeze({
    format: "epaper_card",
    maxSentences: 4,
    maxChars: 420,
    privacyMax: "household",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "home-hub": Object.freeze({
    format: "spoken_tts",
    maxSentences: 2,
    maxChars: 320,
    privacyMax: "household",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "follow_active",
  }),
  "riddles-diary": Object.freeze({
    format: "diary_ink",
    maxSentences: 3,
    maxChars: 600,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "warm_fast",
    allowMetaBlock: true,
    sessionPolicy: "thread_bound",
  }),
  "web-agy": Object.freeze({
    format: "markdown",
    maxSentences: 0,
    maxChars: 0,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "agy_default",
  }),
  mcp: Object.freeze({
    format: "markdown",
    maxSentences: 0,
    maxChars: 0,
    privacyMax: "private",
    collisionPolicy: "queue",
    tier: "full_agy",
    allowMetaBlock: false,
    sessionPolicy: "agy_default",
  }),
});

function makeId(prefix = "id") {
  return `${String(prefix || "id")}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function getSurfaceProfile(surface) {
  const key = String(surface || "web-agy").trim().toLowerCase();
  return SURFACE_PROFILES[key] || SURFACE_PROFILES["web-agy"];
}

function normalizePrivacyLevel(raw, fallback = "private") {
  const val = String(raw || "").trim().toLowerCase();
  if (VALID_PRIVACY_LEVELS.has(val)) return val;
  return VALID_PRIVACY_LEVELS.has(fallback) ? fallback : "private";
}

function normalizeEnvelope(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawSource = src.source && typeof src.source === "object" ? src.source : {};
  const surface = String(rawSource.surface || src.surface || "web-agy").trim().toLowerCase() || "web-agy";
  const profile = getSurfaceProfile(surface);
  const roomId = rawSource.roomId !== undefined ? rawSource.roomId : src.roomId;
  const cleanRoomId = roomId ? String(roomId).trim() : null;

  const rawRouting = src.routing && typeof src.routing === "object" ? src.routing : {};
  const rawInput = src.input && typeof src.input === "object" ? src.input : {};
  const rawContext = src.context && typeof src.context === "object" ? src.context : {};
  const rawKg = rawContext.kg && typeof rawContext.kg === "object" ? rawContext.kg : {};
  const rawOutput = src.outputContract && typeof src.outputContract === "object" ? src.outputContract : {};

  const sessionPolicy = VALID_SESSION_POLICIES.has(rawRouting.sessionPolicy)
    ? rawRouting.sessionPolicy
    : profile.sessionPolicy;
  const collisionPolicy = VALID_COLLISION_POLICIES.has(rawRouting.collisionPolicy)
    ? rawRouting.collisionPolicy
    : profile.collisionPolicy;
  const tier = VALID_TIERS.has(rawRouting.tier) ? rawRouting.tier : profile.tier;
  const mode = ["auto", "plan", "safe"].includes(rawRouting.mode) ? rawRouting.mode : "auto";
  const format = VALID_OUTPUT_FORMATS.has(rawOutput.format) ? rawOutput.format : profile.format;

  const explicitPrivacy = rawKg.privacyMax || rawContext.privacyMax || src.privacyMax || null;
  const defaultPrivacy = HOUSEHOLD_SURFACES.has(surface) || cleanRoomId ? "household" : profile.privacyMax;
  const privacyMax = normalizePrivacyLevel(explicitPrivacy, defaultPrivacy);

  const fallbackChain = Array.isArray(rawRouting.fallbackChain) && rawRouting.fallbackChain.length
    ? rawRouting.fallbackChain.map((s) => String(s).trim()).filter(Boolean)
    : ["voice-fast-path", "warm-agy", "http-agy", "ollama"];

  const replySinks = Array.isArray(rawOutput.replySinks)
    ? rawOutput.replySinks
        .filter((s) => s && typeof s === "object" && s.type)
        .map((s) => ({ ...s, type: String(s.type).trim() }))
    : [];

  const textVal = rawInput.text !== undefined ? rawInput.text : src.prompt !== undefined ? src.prompt : src.text || "";

  return {
    v: CONTEXT_ENVELOPE_VERSION,
    requestId: String(src.requestId || makeId("req")).trim(),
    idempotencyKey: src.idempotencyKey ? String(src.idempotencyKey).trim() : null,
    source: {
      surface,
      app: String(rawSource.app || src.app || surface).trim(),
      deviceId: String(rawSource.deviceId || src.deviceId || "default").trim(),
      roomId: cleanRoomId,
      surfaceSessionId: rawSource.surfaceSessionId ? String(rawSource.surfaceSessionId).trim() : null,
      actor: ["user", "worker", "automation"].includes(rawSource.actor) ? rawSource.actor : "user",
    },
    routing: {
      threadId: rawRouting.threadId ? String(rawRouting.threadId).trim() : src.threadId ? String(src.threadId).trim() : null,
      sessionPolicy,
      targetAgySessionId: rawRouting.targetAgySessionId
        ? String(rawRouting.targetAgySessionId).trim()
        : src.sessionId
          ? String(src.sessionId).trim()
          : null,
      collisionPolicy,
      workspace: rawRouting.workspace ? String(rawRouting.workspace).trim() : src.workspace ? String(src.workspace).trim() : null,
      tier,
      model: String(rawRouting.model || src.model || "auto").trim() || "auto",
      mode,
      allowFastPath: rawRouting.allowFastPath !== undefined ? Boolean(rawRouting.allowFastPath) : true,
      // Pin the requested model: bypass quota-economy downshifts (used for worker runs that must stay on the orchestrator).
      forceModel: Boolean(rawRouting.forceModel),
      fallbackChain,
    },
    input: {
      modality: ["text", "audio_pcm16", "audio_wav", "image"].includes(rawInput.modality)
        ? rawInput.modality
        : "text",
      text: String(textVal || ""),
      rawTranscript: String(rawInput.rawTranscript || ""),
      audio:
        rawInput.audio && typeof rawInput.audio === "object"
          ? { sampleRate: parseInt(rawInput.audio.sampleRate, 10) || 16000 }
          : { sampleRate: 16000 },
      images: Array.isArray(rawInput.images) ? rawInput.images : [],
    },
    context: {
      brief: rawContext.brief && typeof rawContext.brief === "object" ? { ...rawContext.brief } : {},
      memories: Array.isArray(rawContext.memories) ? rawContext.memories.slice(0, 20) : [],
      kg: {
        enabled: rawKg.enabled !== false,
        tokenBudget: Number.isFinite(Number(rawKg.tokenBudget)) ? Math.max(0, Math.min(4000, Number(rawKg.tokenBudget))) : 650,
        privacyMax,
      },
      metaInstructions: rawContext.metaInstructions ? String(rawContext.metaInstructions).trim() : "",
      surfaceState: rawContext.surfaceState && typeof rawContext.surfaceState === "object" ? { ...rawContext.surfaceState } : {},
      extraSystemNotes: Array.isArray(rawContext.extraSystemNotes)
        ? rawContext.extraSystemNotes.map((n) => String(n || "").trim()).filter(Boolean)
        : [],
    },
    outputContract: {
      format,
      maxSentences:
        Number.isFinite(Number(rawOutput.maxSentences)) && Number(rawOutput.maxSentences) >= 0
          ? Number(rawOutput.maxSentences)
          : profile.maxSentences,
      maxChars:
        Number.isFinite(Number(rawOutput.maxChars)) && Number(rawOutput.maxChars) >= 0
          ? Number(rawOutput.maxChars)
          : profile.maxChars,
      allowMetaBlock:
        rawOutput.allowMetaBlock !== undefined ? Boolean(rawOutput.allowMetaBlock) : profile.allowMetaBlock,
      replySinks,
    },
  };
}

function createThreadRecord(opts = {}) {
  const now = new Date().toISOString();
  const briefRaw = opts.brief && typeof opts.brief === "object" ? opts.brief : {};
  const activeRaw = opts.activeSurface && typeof opts.activeSurface === "object" ? opts.activeSurface : null;
  const surfaceName = activeRaw && activeRaw.surface ? String(activeRaw.surface).trim() : String(opts.surface || "web-agy").trim();
  const surfaceSessionId = activeRaw && activeRaw.surfaceSessionId
    ? String(activeRaw.surfaceSessionId).trim()
    : opts.surfaceSessionId
      ? String(opts.surfaceSessionId).trim()
      : null;

  const bindings = opts.surfaceBindings && typeof opts.surfaceBindings === "object" ? { ...opts.surfaceBindings } : {};
  if (surfaceName && surfaceSessionId) {
    bindings[`${surfaceName}:${surfaceSessionId}`] = true;
  }

  return {
    threadId: String(opts.threadId || makeId("thr")).trim(),
    title: String(opts.title || briefRaw.title || "AI Conversation").trim().slice(0, 120) || "AI Conversation",
    workspace: opts.workspace ? String(opts.workspace).trim() : null,
    status: ["active", "archived", "completed"].includes(opts.status) ? opts.status : "active",
    primaryAgySessionId: opts.primaryAgySessionId ? String(opts.primaryAgySessionId).trim() : null,
    agyConversationId: opts.agyConversationId ? String(opts.agyConversationId).trim() : null,
    activeSurface: {
      surface: surfaceName || "web-agy",
      deviceId: activeRaw && activeRaw.deviceId ? String(activeRaw.deviceId).trim() : String(opts.deviceId || "default").trim(),
      roomId: activeRaw && activeRaw.roomId ? String(activeRaw.roomId).trim() : opts.roomId ? String(opts.roomId).trim() : null,
      surfaceSessionId,
      lastSeenAt: (activeRaw && activeRaw.lastSeenAt) || now,
    },
    surfaceBindings: bindings,
    brief: {
      title: String(briefRaw.title || "").trim(),
      workspace: String(briefRaw.workspace || opts.workspace || "").trim(),
      goal: String(briefRaw.goal || "").trim(),
      constraints: Array.isArray(briefRaw.constraints) ? briefRaw.constraints.map((c) => String(c || "").trim()).filter(Boolean) : [],
      acceptance: Array.isArray(briefRaw.acceptance) ? briefRaw.acceptance.map((a) => String(a || "").trim()).filter(Boolean) : [],
    },
    rollingSummary: String(opts.rollingSummary || "").slice(0, 1200),
    recentTurns: Array.isArray(opts.recentTurns) ? opts.recentTurns.slice(-12) : [],
    linkedWorkloads: Array.isArray(opts.linkedWorkloads) ? opts.linkedWorkloads.slice(-25) : [],
    contextWatermarks: {
      clusterContextAt: (opts.contextWatermarks && opts.contextWatermarks.clusterContextAt) || null,
      kgOverviewAt: (opts.contextWatermarks && opts.contextWatermarks.kgOverviewAt) || null,
      surfacePolicyBySession:
        opts.contextWatermarks &&
        opts.contextWatermarks.surfacePolicyBySession &&
        typeof opts.contextWatermarks.surfacePolicyBySession === "object"
          ? { ...opts.contextWatermarks.surfacePolicyBySession }
          : {},
    },
    privacyMax: normalizePrivacyLevel(opts.privacyMax, getSurfaceProfile(surfaceName).privacyMax),
    createdAt: opts.createdAt || now,
    updatedAt: opts.updatedAt || now,
  };
}

function normalizeHandoffRequest(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const mode = src.mode === "fork_with_capsule" ? "fork_with_capsule" : "attach";
  const targetSurface = String(src.targetSurface || src.surface || "even-ai").trim().toLowerCase() || "even-ai";
  const profile = getSurfaceProfile(targetSurface);
  const replySinks = Array.isArray(src.replySinks)
    ? src.replySinks.filter((s) => s && typeof s === "object" && s.type).map((s) => ({ ...s, type: String(s.type).trim() }))
    : [];

  return {
    mode,
    targetSurface,
    deviceId: String(src.deviceId || "default").trim(),
    roomId: src.roomId ? String(src.roomId).trim() : null,
    surfaceSessionId: src.surfaceSessionId ? String(src.surfaceSessionId).trim() : null,
    format: VALID_OUTPUT_FORMATS.has(src.format) ? src.format : profile.format,
    prompt: src.prompt ? String(src.prompt).trim() : "",
    title: src.title ? String(src.title).trim().slice(0, 120) : "",
    workspace: src.workspace ? String(src.workspace).trim() : null,
    model: src.model ? String(src.model).trim() : null,
    workerMode: ["auto", "plan", "safe"].includes(src.workerMode) ? src.workerMode : "auto",
    kind: src.kind ? String(src.kind).trim() : "implement",
    replySinks,
  };
}

function formatRouterEvent(type, fields = {}) {
  return {
    v: CONTEXT_ENVELOPE_VERSION,
    type: String(type || "status"),
    ts: new Date().toISOString(),
    ...(fields && typeof fields === "object" ? fields : {}),
  };
}

module.exports = {
  CONTEXT_ENVELOPE_VERSION,
  VALID_SESSION_POLICIES,
  VALID_COLLISION_POLICIES,
  VALID_TIERS,
  VALID_OUTPUT_FORMATS,
  VALID_PRIVACY_LEVELS,
  AI_MQTT_TOPICS,
  SURFACE_PROFILES,
  makeId,
  getSurfaceProfile,
  normalizePrivacyLevel,
  normalizeEnvelope,
  createThreadRecord,
  normalizeHandoffRequest,
  formatRouterEvent,
};
