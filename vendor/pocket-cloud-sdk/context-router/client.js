"use strict";

const { normalizeEnvelope } = require("./schema");

function createHttpError(message, statusCode = 500, payload = null) {
  const err = new Error(message || `HTTP ${statusCode}`);
  err.statusCode = statusCode;
  if (payload !== null) err.payload = payload;
  return err;
}

function createContextRouterClient({
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  agyHost = process.env.AGY_HOST || "",
  surface = "web-agy",
  app = "",
  deviceId = "default",
  roomId = null,
  token = "",
  resolveToken = null,
  fetchFn = null,
} = {}) {
  const cleanAgentUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const doFetch = fetchFn || global.fetch;

  function withHostQuery(p) {
    if (!agyHost) return p;
    const sep = p.includes("?") ? "&" : "?";
    return `${p}${sep}host=${encodeURIComponent(agyHost)}`;
  }

  function makeHeaders(extra = {}) {
    const tok =
      (typeof resolveToken === "function" ? resolveToken() : "") ||
      token ||
      process.env.CLUSTER_TOKEN ||
      "";
    const headers = { ...extra };
    if (tok) headers["X-Cluster-Token"] = tok;
    return headers;
  }

  async function requestJson(p, { method = "GET", body = undefined, timeoutMs = 15000, signal = null, extraHeaders = {} } = {}) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    const headers = makeHeaders({
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    });
    const res = await doFetch(`${cleanAgentUrl}${withHostQuery(p)}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal || AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw createHttpError(data.error || `Router HTTP ${res.status}`, res.status, data);
    }
    return { statusCode: res.status, ...data };
  }

  async function route(envelopeOrOpts = {}, { signal = null, timeoutMs = 20000 } = {}) {
    const raw = envelopeOrOpts && typeof envelopeOrOpts === "object" ? envelopeOrOpts : {};
    const merged = {
      ...raw,
      source: {
        surface,
        app: app || surface,
        deviceId,
        roomId,
        ...(raw.source && typeof raw.source === "object" ? raw.source : {}),
      },
    };
    const envelope = normalizeEnvelope(merged);
    return requestJson("/api/ai/route", {
      method: "POST",
      body: envelope,
      signal,
      timeoutMs,
    });
  }

  async function routeAudio(audioBuf, opts = {}) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    const buf = Buffer.isBuffer(audioBuf) ? audioBuf : Buffer.from(audioBuf || "");
    const sampleRate = parseInt(opts.sampleRate || 16000, 10) || 16000;
    const isWav =
      buf.length >= 12 &&
      buf.slice(0, 4).toString("ascii") === "RIFF" &&
      buf.slice(8, 12).toString("ascii") === "WAVE";
    const headers = makeHeaders({
      "Content-Type": isWav ? "audio/wav" : "audio/pcm",
      "X-AI-Surface": String(opts.surface || surface),
      "X-Device-Id": String(opts.deviceId || deviceId || "default"),
      "X-Sample-Rate": String(sampleRate),
      ...(opts.roomId || roomId ? { "X-Room-Id": String(opts.roomId || roomId) } : {}),
      ...(opts.threadId ? { "X-Thread-Id": String(opts.threadId) } : {}),
      ...(opts.replySink ? { "X-Reply-Sink": String(opts.replySink) } : {}),
      ...(opts.sessionPolicy ? { "X-Session-Policy": String(opts.sessionPolicy) } : {}),
    });
    const res = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/ai/route")}`, {
      method: "POST",
      headers,
      body: buf,
      signal: opts.signal || AbortSignal.timeout(opts.timeoutMs || 60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw createHttpError(data.error || `Router audio HTTP ${res.status}`, res.status, data);
    }
    return { statusCode: res.status, ...data };
  }

  async function streamRun(runId, { onEvent = null, onDelta = null, signal = null, timeoutMs = 120000 } = {}) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Router stream timeout")), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const onExtAbort = () => controller.abort(new Error("Aborted"));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      }
      signal.addEventListener("abort", onExtAbort, { once: true });
    }

    try {
      const res = await doFetch(`${cleanAgentUrl}${withHostQuery(`/api/ai/stream/${encodeURIComponent(runId)}`)}`, {
        method: "GET",
        headers: makeHeaders({ Accept: "text/event-stream" }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw createHttpError(errData.error || `Router stream HTTP ${res.status}`, res.status, errData);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let text = "";
      let finalEvent = null;
      const events = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let dataStr = "";
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let ev;
          try {
            ev = JSON.parse(dataStr);
          } catch {
            continue;
          }
          events.push(ev);
          if (typeof onEvent === "function") {
            try { onEvent(ev); } catch {}
          }
          if (ev.type === "delta" && typeof ev.text === "string" && ev.text.length) {
            text += ev.text;
            if (typeof onDelta === "function") {
              try { onDelta(ev.text); } catch {}
            }
          } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
            finalEvent = ev;
          }
        }
      }

      if (finalEvent && finalEvent.type === "error") {
        throw createHttpError(finalEvent.error || "Router run error", 500, finalEvent);
      }

      const finalReply =
        (finalEvent && typeof finalEvent.reply === "string" && finalEvent.reply) ||
        (finalEvent && finalEvent.message && typeof finalEvent.message.text === "string" && finalEvent.message.text) ||
        "";
      if (finalReply && finalReply.length > text.length) {
        const remainder = finalReply.startsWith(text) ? finalReply.slice(text.length) : !text ? finalReply : "";
        if (remainder && typeof onDelta === "function") {
          try { onDelta(remainder); } catch {}
        }
        text = finalReply;
      }

      return {
        ok: !finalEvent || finalEvent.type === "done",
        text: String(text || "").trim(),
        finalEvent,
        events,
      };
    } finally {
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener("abort", onExtAbort); } catch {}
      }
    }
  }

  function cancelRun(runId, opts = {}) {
    return requestJson(`/api/ai/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: {},
      ...opts,
    });
  }

  function listThreads(opts = {}) {
    const qs = new URLSearchParams();
    if (opts.status) qs.set("status", String(opts.status));
    if (opts.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson(`/api/ai/threads${suffix}`);
  }

  function getThread(threadId) {
    return requestJson(`/api/ai/threads/${encodeURIComponent(threadId)}`);
  }

  function createThread(payload = {}) {
    return requestJson("/api/ai/threads", { method: "POST", body: payload });
  }

  function patchThread(threadId, patch = {}) {
    return requestJson(`/api/ai/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: patch });
  }

  function handoff(threadId, payload = {}) {
    return requestJson(`/api/ai/threads/${encodeURIComponent(threadId)}/handoff`, {
      method: "POST",
      body: payload,
      timeoutMs: 25000,
    });
  }

  function getActiveThread() {
    return requestJson("/api/ai/active-thread");
  }

  function setActiveThread(threadId) {
    return requestJson("/api/ai/active-thread", {
      method: "POST",
      body: { threadId: threadId || null },
    });
  }

  return {
    route,
    routeAudio,
    streamRun,
    cancelRun,
    listThreads,
    getThread,
    createThread,
    patchThread,
    handoff,
    getActiveThread,
    setActiveThread,
  };
}

module.exports = {
  createHttpError,
  createContextRouterClient,
};
