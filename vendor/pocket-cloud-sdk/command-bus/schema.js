"use strict";

const crypto = require("crypto");

const COMMAND_VERSION = 1;
const TOPIC_ROOT = "pocketcloud/v1";

const VALID_SAFETY_LEVELS = Object.freeze(["safe", "confirm", "critical"]);
const VALID_PRIVACY_LEVELS = Object.freeze(["public", "household", "private", "admin"]);

function makeCommandId(prefix = "cmd") {
  return `${String(prefix || "cmd")}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function cleanSegment(val, fallback = "default") {
  const s = String(val || "").trim().replace(/[^a-zA-Z0-9_.:+-]/g, "-");
  return s || fallback;
}

function capabilityTopic(app, instanceId) {
  return `${TOPIC_ROOT}/capabilities/${cleanSegment(app, "app")}/${cleanSegment(instanceId, "default")}`;
}

function capabilityFilter() {
  return `${TOPIC_ROOT}/capabilities/+/+`;
}

function commandTopic(domain, scope, action) {
  return `${TOPIC_ROOT}/cmd/${cleanSegment(domain, "system")}/${cleanSegment(scope, "default")}/${cleanSegment(action, "run")}`;
}

function commandFilter(domain, scope) {
  return `${TOPIC_ROOT}/cmd/${cleanSegment(domain, "+")}/${cleanSegment(scope, "+")}/+`;
}

function auditEventTopic(surface, domain) {
  return `${TOPIC_ROOT}/events/command/${cleanSegment(surface, "unknown")}/${cleanSegment(domain, "system")}`;
}

function normalizeSafetyLevel(val, fallback = "safe") {
  const s = String(val || "").trim().toLowerCase();
  return VALID_SAFETY_LEVELS.includes(s) ? s : fallback;
}

function normalizePrivacyMin(val, fallback = "household") {
  const s = String(val || "").trim().toLowerCase();
  return VALID_PRIVACY_LEVELS.includes(s) ? s : fallback;
}

function normalizeActionDef(raw = {}, defaults = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  let domain = String(src.domain || defaults.domain || "").trim();
  let scope = String(src.scope || defaults.scope || "").trim();
  let action = String(src.action || defaults.action || "").trim();
  const idRaw = String(src.id || "").trim();

  if (idRaw && (!domain || !scope || !action)) {
    const parts = idRaw.split(".");
    if (parts.length === 2) {
      domain = domain || parts[0];
      scope = scope || "default";
      action = action || parts[1];
    } else if (parts.length >= 3) {
      domain = domain || parts[0];
      scope = scope || parts[1];
      action = action || parts.slice(2).join("_");
    }
  }

  const id = idRaw || [domain, scope, action].filter(Boolean).join(".");
  return {
    id,
    domain: domain || "system",
    scope: scope || "default",
    action: action || "run",
    title: String(src.title || id || "Command").trim(),
    description: String(src.description || "").trim(),
    safetyLevel: normalizeSafetyLevel(src.safetyLevel, "safe"),
    privacyMin: normalizePrivacyMin(src.privacyMin, "household"),
    supportsDryRun: src.supportsDryRun !== false,
    aliases: Array.isArray(src.aliases) ? src.aliases.map((a) => String(a || "").trim()).filter(Boolean) : [],
    paramsSchema: src.paramsSchema && typeof src.paramsSchema === "object"
      ? src.paramsSchema
      : { type: "object", properties: {} },
  };
}

function validateManifest(manifest = {}) {
  const errors = [];
  const src = manifest && typeof manifest === "object" ? manifest : {};
  const app = String(src.app || "").trim();
  const instanceId = String(src.instanceId || "").trim();
  const version = String(src.version || "1.0.0").trim();
  const httpBaseUrl = src.httpBaseUrl ? String(src.httpBaseUrl).trim().replace(/\/+$/, "") : "";

  if (!app) errors.push("Manifest missing 'app'");
  if (!instanceId) errors.push("Manifest missing 'instanceId'");
  if (!Array.isArray(src.actions)) {
    errors.push("Manifest 'actions' must be an array");
  }

  const actions = Array.isArray(src.actions) ? src.actions.map((a) => normalizeActionDef(a)) : [];
  const seenIds = new Set();
  for (const act of actions) {
    if (!act.id) errors.push("Action missing 'id'");
    else if (seenIds.has(act.id)) errors.push(`Duplicate action id '${act.id}'`);
    seenIds.add(act.id);
    if (!act.domain || !act.scope || !act.action) {
      errors.push(`Action '${act.id || "unknown"}' missing domain/scope/action`);
    }
  }

  const domains = Array.isArray(src.domains) && src.domains.length
    ? Array.from(new Set(src.domains.map((d) => String(d || "").trim()).filter(Boolean)))
    : Array.from(new Set(actions.map((a) => a.domain).filter(Boolean)));

  const normalized = {
    v: COMMAND_VERSION,
    app,
    instanceId,
    version,
    httpBaseUrl: httpBaseUrl || null,
    status: String(src.status || "online").trim().toLowerCase(),
    domains,
    actions,
    updatedAt: src.updatedAt || new Date().toISOString(),
  };

  return { valid: errors.length === 0, errors, manifest: normalized };
}

function normalizeCommandEnvelope(raw = {}, actionDef = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawSource = src.source && typeof src.source === "object" ? src.source : {};
  const rawOptions = src.options && typeof src.options === "object" ? src.options : {};

  let domain = String(src.domain || (actionDef && actionDef.domain) || "").trim();
  let scope = String(src.scope || (actionDef && actionDef.scope) || "").trim();
  let action = String(src.action || (actionDef && actionDef.action) || "").trim();
  const actionId = String(src.actionId || (actionDef && actionDef.id) || "").trim();

  if (actionId && (!domain || !scope || !action)) {
    const parts = actionId.split(".");
    if (parts.length === 2) {
      domain = domain || parts[0];
      scope = scope || "default";
      action = action || parts[1];
    } else if (parts.length >= 3) {
      domain = domain || parts[0];
      scope = scope || parts[1];
      action = action || parts.slice(2).join("_");
    }
  }

  const surface = String(rawSource.surface || src.surface || "web-agy").trim().toLowerCase() || "web-agy";
  const timeoutRaw = Number(rawOptions.timeoutMs ?? src.timeoutMs);

  return {
    v: COMMAND_VERSION,
    cmdId: String(src.cmdId || makeCommandId("cmd")).trim(),
    correlationId: String(src.correlationId || makeCommandId("corr")).trim(),
    actionId: actionId || [domain || "system", scope || "default", action || "run"].join("."),
    domain: domain || "system",
    scope: scope || "default",
    action: action || "run",
    params: src.params && typeof src.params === "object" && !Array.isArray(src.params) ? { ...src.params } : {},
    source: {
      surface,
      actor: String(rawSource.actor || src.actor || "user").trim(),
      roomId: rawSource.roomId ? String(rawSource.roomId).trim() : src.roomId ? String(src.roomId).trim() : null,
      sessionId: rawSource.sessionId ? String(rawSource.sessionId).trim() : src.sessionId ? String(src.sessionId).trim() : null,
      privacyMax: rawSource.privacyMax ? String(rawSource.privacyMax).trim().toLowerCase() : null,
    },
    options: {
      dryRun: Boolean(rawOptions.dryRun ?? src.dryRun),
      confirmCritical: Boolean(rawOptions.confirmCritical ?? src.confirmCritical),
      idempotencyKey: rawOptions.idempotencyKey
        ? String(rawOptions.idempotencyKey).trim()
        : src.idempotencyKey
          ? String(src.idempotencyKey).trim()
          : null,
      timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(60000, Math.max(250, timeoutRaw)) : 8000,
    },
    replyTo: src.replyTo ? String(src.replyTo).trim() : null,
    sentAt: src.sentAt || new Date().toISOString(),
  };
}

function checkParamType(val, expected) {
  if (!expected) return true;
  const types = Array.isArray(expected) ? expected : [expected];
  return types.some((t) => {
    if (t === "array") return Array.isArray(val);
    if (t === "null") return val === null;
    if (t === "integer") return typeof val === "number" && Number.isInteger(val);
    if (t === "number") return typeof val === "number" && Number.isFinite(val);
    if (t === "object") return val !== null && typeof val === "object" && !Array.isArray(val);
    return typeof val === t;
  });
}

function validateParams(params = {}, paramsSchema = null) {
  const input = params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {};
  const schema = paramsSchema && typeof paramsSchema === "object" ? paramsSchema : {};
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const errors = [];

  for (const [key, prop] of Object.entries(props)) {
    if (input[key] === undefined && prop && Object.prototype.hasOwnProperty.call(prop, "default")) {
      input[key] = prop.default;
    }
  }

  for (const reqKey of required) {
    if (input[reqKey] === undefined || input[reqKey] === null || input[reqKey] === "") {
      errors.push(`Missing required parameter '${reqKey}'`);
    }
  }

  for (const [key, val] of Object.entries(input)) {
    if (val === undefined) continue;
    const spec = props[key];
    if (!spec || typeof spec !== "object") continue;
    if (spec.type && !checkParamType(val, spec.type)) {
      errors.push(`Parameter '${key}' expected ${Array.isArray(spec.type) ? spec.type.join("|") : spec.type}`);
      continue;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      errors.push(`Parameter '${key}' must be one of: ${spec.enum.join(", ")}`);
    }
    if (typeof val === "number") {
      if (typeof spec.minimum === "number" && val < spec.minimum) {
        errors.push(`Parameter '${key}' must be >= ${spec.minimum}`);
      }
      if (typeof spec.maximum === "number" && val > spec.maximum) {
        errors.push(`Parameter '${key}' must be <= ${spec.maximum}`);
      }
    }
    if (typeof val === "string" && typeof spec.minLength === "number" && val.length < spec.minLength) {
      errors.push(`Parameter '${key}' must be at least ${spec.minLength} characters`);
    }
  }

  return { valid: errors.length === 0, errors, params: input };
}

function formatCommandReply(fields = {}) {
  const src = fields && typeof fields === "object" ? fields : {};
  const ok = Boolean(src.ok);
  const status = String(
    src.status ||
      (src.requiresConfirmation
        ? "requires_confirmation"
        : src.policyDenied
          ? "denied"
          : ok
            ? "ok"
            : "error")
  );

  return {
    v: COMMAND_VERSION,
    ok,
    cmdId: src.cmdId || null,
    correlationId: src.correlationId || null,
    actionId: src.actionId || null,
    status,
    requiresConfirmation: Boolean(src.requiresConfirmation),
    policyDenied: Boolean(src.policyDenied),
    warning: src.warning ? String(src.warning) : null,
    summary: src.summary ? String(src.summary) : src.error ? String(src.error) : ok ? "Done." : "Command failed.",
    result: src.result !== undefined ? src.result : null,
    provider: src.provider || null,
    latencyMs: Number.isFinite(Number(src.latencyMs)) ? Number(src.latencyMs) : 0,
    error: src.error ? String(src.error) : null,
    completedAt: src.completedAt || new Date().toISOString(),
  };
}

module.exports = {
  COMMAND_VERSION,
  TOPIC_ROOT,
  VALID_SAFETY_LEVELS,
  VALID_PRIVACY_LEVELS,
  makeCommandId,
  capabilityTopic,
  capabilityFilter,
  commandTopic,
  commandFilter,
  auditEventTopic,
  normalizeSafetyLevel,
  normalizePrivacyMin,
  normalizeActionDef,
  validateManifest,
  normalizeCommandEnvelope,
  validateParams,
  formatCommandReply,
};
