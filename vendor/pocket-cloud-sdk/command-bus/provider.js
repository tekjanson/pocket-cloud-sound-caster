"use strict";

const { createEventEnvelope } = require("../event-bus");
const {
  COMMAND_VERSION,
  auditEventTopic,
  capabilityTopic,
  normalizeActionDef,
  normalizeCommandEnvelope,
  validateManifest,
  validateParams,
  formatCommandReply,
} = require("./schema");
const { evaluateCommandPolicy } = require("./policy");

function readBodyJson(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON request body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJsonFallback(res, statusCode, payload) {
  const buf = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(buf);
}

function createCommandProvider({
  bus = null,
  app = "cluster-app",
  instanceId = null,
  version = "1.0.0",
  httpBaseUrl = null,
  actions = [],
  log = () => {},
} = {}) {
  const resolvedInstanceId = String(instanceId || app).trim() || "default";
  const handlersById = new Map();
  const handlersByTriple = new Map();
  const actionDefs = [];
  const unsubs = [];
  let started = false;

  for (const entry of Array.isArray(actions) ? actions : []) {
    if (!entry || typeof entry !== "object") continue;
    const def = normalizeActionDef(entry);
    const fn = typeof entry.handler === "function" ? entry.handler : null;
    actionDefs.push(def);
    if (fn) {
      handlersById.set(def.id, { def, handler: fn });
      handlersByTriple.set(`${def.domain}/${def.scope}/${def.action}`, { def, handler: fn });
    }
  }

  const check = validateManifest({
    app,
    instanceId: resolvedInstanceId,
    version,
    httpBaseUrl,
    actions: actionDefs,
  });
  if (!check.valid) {
    throw new Error(`Invalid command provider manifest for ${app}: ${check.errors.join("; ")}`);
  }
  const manifest = check.manifest;
  const manifestTopic = capabilityTopic(app, resolvedInstanceId);

  function publishManifest(status = "online") {
    if (!bus || typeof bus.publish !== "function") return;
    const payload = {
      ...manifest,
      status,
      updatedAt: new Date().toISOString(),
    };
    try {
      bus.publish(manifestTopic, payload, { retain: true, qos: 1 });
    } catch (err) {
      log(`[command-provider:${app}] manifest publish failed: ${err.message}`);
    }
  }

  function emitAudit(envelope, reply) {
    if (!bus || typeof bus.publish !== "function") return;
    try {
      const surface = (envelope.source && envelope.source.surface) || "unknown";
      const evt = createEventEnvelope({
        app,
        instanceId: resolvedInstanceId,
        domain: envelope.domain || "command",
        type: "command",
        actor: (envelope.source && envelope.source.actor) || "system",
        roomId: (envelope.source && envelope.source.roomId) || null,
        targetId: envelope.actionId,
        summary: reply.summary || `${envelope.actionId} (${reply.status})`,
        data: {
          cmdId: envelope.cmdId,
          correlationId: envelope.correlationId,
          actionId: envelope.actionId,
          domain: envelope.domain,
          scope: envelope.scope,
          action: envelope.action,
          surface,
          ok: reply.ok,
          status: reply.status,
          latencyMs: reply.latencyMs,
          dryRun: Boolean(envelope.options && envelope.options.dryRun),
          requiresConfirmation: Boolean(reply.requiresConfirmation),
          policyDenied: Boolean(reply.policyDenied),
        },
      });
      bus.publish(auditEventTopic(surface, envelope.domain), evt, { retain: false, qos: 0 });
    } catch {}
  }

  function findRegisteredAction(envelope) {
    if (envelope.actionId && handlersById.has(envelope.actionId)) {
      return handlersById.get(envelope.actionId);
    }
    const triple = `${envelope.domain}/${envelope.scope}/${envelope.action}`;
    if (handlersByTriple.has(triple)) {
      return handlersByTriple.get(triple);
    }
    return null;
  }

  async function execute(rawEnvelope = {}) {
    const startedAt = Date.now();
    const provisional = normalizeCommandEnvelope(rawEnvelope);
    const registered = findRegisteredAction(provisional);

    if (!registered) {
      const reply = formatCommandReply({
        ok: false,
        cmdId: provisional.cmdId,
        correlationId: provisional.correlationId,
        actionId: provisional.actionId,
        status: "not_found",
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
        error: `Unknown action '${provisional.actionId || `${provisional.domain}/${provisional.scope}/${provisional.action}`}' on provider '${app}'`,
      });
      return { statusCode: 404, reply };
    }

    const { def, handler } = registered;
    const envelope = normalizeCommandEnvelope(rawEnvelope, def);

    const paramCheck = validateParams(envelope.params, def.paramsSchema);
    if (!paramCheck.valid) {
      const reply = formatCommandReply({
        ok: false,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: def.id,
        status: "invalid_params",
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
        error: paramCheck.errors.join("; "),
      });
      return { statusCode: 400, reply };
    }
    envelope.params = paramCheck.params;

    const policy = evaluateCommandPolicy({ envelope, actionDef: def });
    if (!policy.allowed) {
      const reply = formatCommandReply({
        ok: false,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: def.id,
        requiresConfirmation: policy.requiresConfirmation,
        policyDenied: policy.policyDenied,
        warning: policy.warning,
        error: policy.reason,
        summary: policy.warning || policy.reason,
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
      });
      emitAudit(envelope, reply);
      return { statusCode: policy.statusCode || 403, reply };
    }

    if (envelope.options.dryRun && def.supportsDryRun) {
      const reply = formatCommandReply({
        ok: true,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: def.id,
        status: "dry_run",
        summary: `Dry run validated ${def.id}`,
        result: { dryRun: true, actionId: def.id, params: envelope.params },
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
      });
      return { statusCode: 200, reply };
    }

    try {
      const out = await handler(envelope.params, {
        envelope,
        actionDef: def,
        source: envelope.source,
        options: envelope.options,
      });
      const outObj = out && typeof out === "object" && !Array.isArray(out) ? out : { value: out };
      const ok = outObj.ok !== undefined ? Boolean(outObj.ok) : true;
      const statusCode = outObj.statusCode || (outObj.requiresConfirmation ? 409 : ok ? 200 : 500);
      const reply = formatCommandReply({
        ok,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: def.id,
        requiresConfirmation: Boolean(outObj.requiresConfirmation),
        warning: outObj.warning || null,
        summary: outObj.summary || `${def.title} ${ok ? "succeeded" : "failed"}`,
        result: outObj.result !== undefined ? outObj.result : outObj,
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
        error: outObj.error || (ok ? null : "Handler returned failure"),
      });
      emitAudit(envelope, reply);
      return { statusCode, reply };
    } catch (err) {
      const statusCode = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      const reply = formatCommandReply({
        ok: false,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: def.id,
        provider: { app, instanceId: resolvedInstanceId },
        latencyMs: Date.now() - startedAt,
        error: err && err.message ? err.message : String(err),
      });
      emitAudit(envelope, reply);
      return { statusCode, reply };
    }
  }

  function wireBusSubscriptions() {
    if (!bus || typeof bus.onCommand !== "function") return;
    const domainScopes = new Set();
    for (const def of actionDefs) {
      domainScopes.add(`${def.domain}\0${def.scope}`);
    }
    for (const key of domainScopes) {
      const [domain, scope] = key.split("\0");
      const unsub = bus.onCommand(domain, scope, async (action, params, meta) => {
        const raw = meta && meta.envelope && typeof meta.envelope === "object" ? { ...meta.envelope } : {};
        if (!raw.domain) raw.domain = domain;
        if (!raw.scope) raw.scope = (meta && meta.scope) || scope;
        if (!raw.action) raw.action = action;
        if (!raw.params) raw.params = params;
        if (!raw.correlationId && meta && meta.correlationId) raw.correlationId = meta.correlationId;
        const { reply } = await execute(raw);
        return { ...reply, v: COMMAND_VERSION, __commandReply: true };
      });
      unsubs.push(unsub);
    }
  }

  function start() {
    if (started) return;
    started = true;
    wireBusSubscriptions();
    if (bus && typeof bus.on === "function") {
      const onStatus = (st) => {
        if (st && st.connected) publishManifest("online");
      };
      bus.on("status", onStatus);
      unsubs.push(() => {
        if (typeof bus.off === "function") bus.off("status", onStatus);
      });
    }
    publishManifest("online");
  }

  function stop() {
    if (!started) return;
    started = false;
    publishManifest("offline");
    while (unsubs.length) {
      const fn = unsubs.pop();
      try {
        if (typeof fn === "function") fn();
      } catch {}
    }
  }

  async function handleHttpExecute(req, res, parsedBody = null) {
    try {
      const body = parsedBody && typeof parsedBody === "object" ? parsedBody : await readBodyJson(req);
      const { statusCode, reply } = await execute(body);
      sendJsonFallback(res, statusCode, reply);
    } catch (err) {
      const statusCode = err && Number.isInteger(err.statusCode) ? err.statusCode : 400;
      sendJsonFallback(
        res,
        statusCode,
        formatCommandReply({
          ok: false,
          error: err && err.message ? err.message : String(err),
          provider: { app, instanceId: resolvedInstanceId },
        })
      );
    }
  }

  return {
    manifest,
    manifestTopic,
    start,
    stop,
    execute,
    handleHttpExecute,
    getManifest: () => ({ ...manifest, updatedAt: new Date().toISOString() }),
  };
}

module.exports = {
  createCommandProvider,
};
