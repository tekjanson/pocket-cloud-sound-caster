"use strict";

const { loadSiteConfig } = require("../app-kit/site-config");
const { SURFACE_PROFILES } = require("../context-router/schema");
const { normalizePrivacyMin, normalizeSafetyLevel } = require("./schema");

const PRIVACY_RANK = Object.freeze({
  public: 0,
  household: 1,
  private: 2,
  admin: 3,
});

const SURFACE_PRIVACY_OVERRIDES = Object.freeze({
  cli: "admin",
  mcp: "admin",
  "web-agy": "admin",
  "cluster-ui": "admin",
  "pocket-call": "private",
  "even-ai": "private",
  "even-hud": "private",
  "even-comms": "private",
  "riddles-diary": "private",
  "home-hub": "household",
  "esp-voice": "household",
  "esp-epaper": "household",
});

const BASE_CRITICAL_PATTERNS = Object.freeze([
  { key: "freezer", warning: "Freezer power plug is critical and cannot be toggled without explicit confirmation." },
  { key: "cluster power", warning: "Cluster power outlet is critical and cannot be toggled without explicit confirmation." },
  { key: "cluster-power", warning: "Cluster power outlet is critical and cannot be toggled without explicit confirmation." },
  { key: "workstation power", warning: "Workstation power plug is critical and cannot be toggled without explicit confirmation." },
  { key: "office power", warning: "Office power plug is critical and cannot be toggled without explicit confirmation." },
  { key: "charger", warning: "Charging power plug is protected and requires explicit confirmation." },
  { key: "server", warning: "Server power outlet is protected and requires explicit confirmation." },
]);

function resolveSurfacePrivacyMax(surface, explicitPrivacyMax = null) {
  const cleanSurface = String(surface || "web-agy").trim().toLowerCase();
  const profile = SURFACE_PROFILES && SURFACE_PROFILES[cleanSurface];
  const ceiling = SURFACE_PRIVACY_OVERRIDES[cleanSurface] || (profile && profile.privacyMax) || "household";
  const ceilingRank = PRIVACY_RANK[normalizePrivacyMin(ceiling, "household")] ?? 1;

  if (explicitPrivacyMax) {
    const reqLevel = normalizePrivacyMin(explicitPrivacyMax, ceiling);
    const reqRank = PRIVACY_RANK[reqLevel] ?? ceilingRank;
    return reqRank <= ceilingRank ? reqLevel : ceiling;
  }
  return ceiling;
}

function collectCandidateStrings(val, out = []) {
  if (val === null || val === undefined) return out;
  if (typeof val === "string") {
    const clean = val.trim().toLowerCase();
    if (clean) out.push(clean);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectCandidateStrings(item, out);
    return out;
  }
  if (typeof val === "object") {
    for (const k of [
      "target",
      "targetId",
      "device",
      "deviceId",
      "entityId",
      "friendlyName",
      "name",
      "label",
      "group",
      "groupId",
      "targets",
      "z2mTargets",
      "haEntities",
      "intent",
    ]) {
      if (Object.prototype.hasOwnProperty.call(val, k)) {
        collectCandidateStrings(val[k], out);
      }
    }
    if (val.params && typeof val.params === "object") {
      collectCandidateStrings(val.params, out);
    }
  }
  return out;
}

function isCriticalTarget(targetOrParams) {
  const candidates = collectCandidateStrings(targetOrParams);
  if (!candidates.length) return null;

  let criticalMap = new Map();
  try {
    const site = loadSiteConfig();
    const list = site && site.houseProfile && Array.isArray(site.houseProfile.criticalDevices)
      ? site.houseProfile.criticalDevices
      : [];
    criticalMap = new Map(list.map(([k, msg]) => [String(k || "").trim().toLowerCase(), String(msg || "")]));
  } catch {}

  for (const cand of candidates) {
    if (criticalMap.has(cand)) {
      return criticalMap.get(cand) || `Target '${cand}' is marked critical.`;
    }
    for (const [k, msg] of criticalMap.entries()) {
      if (k && cand.includes(k)) {
        return msg || `Target '${cand}' matches critical device '${k}'.`;
      }
    }
    for (const pat of BASE_CRITICAL_PATTERNS) {
      if (cand.includes(pat.key)) {
        return pat.warning;
      }
    }
  }
  return null;
}

function evaluateCommandPolicy({ envelope = {}, actionDef = null } = {}) {
  const source = envelope.source && typeof envelope.source === "object" ? envelope.source : {};
  const options = envelope.options && typeof envelope.options === "object" ? envelope.options : {};
  const surface = String(source.surface || "web-agy").trim().toLowerCase();

  const surfacePrivacy = resolveSurfacePrivacyMax(surface, source.privacyMax || null);
  const requiredPrivacy = normalizePrivacyMin(actionDef && actionDef.privacyMin, "household");
  const surfaceRank = PRIVACY_RANK[surfacePrivacy] ?? 1;
  const requiredRank = PRIVACY_RANK[requiredPrivacy] ?? 1;

  if (surfaceRank < requiredRank) {
    return {
      allowed: false,
      statusCode: 403,
      policyDenied: true,
      requiresConfirmation: false,
      reason: `Surface '${surface}' (privacyMax=${surfacePrivacy}) cannot invoke '${envelope.actionId || "action"}' (privacyMin=${requiredPrivacy}).`,
      warning: null,
    };
  }

  const safetyLevel = normalizeSafetyLevel(actionDef && actionDef.safetyLevel, "safe");
  const criticalWarning = isCriticalTarget(envelope.params || {});
  const isTurnOffOrToggle =
    !envelope.params ||
    envelope.params.state === undefined ||
    ["off", "false", "0", "toggle", "unlock"].includes(String(envelope.params.state).trim().toLowerCase());

  const needsCriticalConfirm =
    Boolean(criticalWarning) && (isTurnOffOrToggle || safetyLevel !== "safe");
  const needsSafetyConfirm = safetyLevel === "critical";

  if ((needsCriticalConfirm || needsSafetyConfirm) && !options.confirmCritical) {
    return {
      allowed: false,
      statusCode: 409,
      policyDenied: false,
      requiresConfirmation: true,
      reason: criticalWarning || `Action '${envelope.actionId || "action"}' is marked critical and requires confirmation.`,
      warning: criticalWarning || `Action '${envelope.actionId || "action"}' requires explicit confirmation (confirmCritical: true).`,
    };
  }

  return {
    allowed: true,
    statusCode: 200,
    policyDenied: false,
    requiresConfirmation: false,
    reason: null,
    warning: criticalWarning || null,
  };
}

module.exports = {
  PRIVACY_RANK,
  SURFACE_PRIVACY_OVERRIDES,
  resolveSurfacePrivacyMax,
  isCriticalTarget,
  evaluateCommandPolicy,
};
