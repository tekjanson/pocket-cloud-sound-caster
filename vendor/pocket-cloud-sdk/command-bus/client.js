"use strict";

function createCommandClient({
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  clusterToken = process.env.CLUSTER_TOKEN || "",
  surface = "web-agy",
  actor = "user",
  bus = null,
  fetchFn = null,
  timeoutMs = 8000,
} = {}) {
  const doFetch = fetchFn || global.fetch;
  const baseUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").trim().replace(/\/+$/, "");

  function makeHeaders(extra = {}) {
    const h = { "Content-Type": "application/json", ...extra };
    if (clusterToken) h["X-Cluster-Token"] = clusterToken;
    return h;
  }

  async function requestJson(urlPath, { method = "GET", body = null, reqTimeoutMs = timeoutMs } = {}) {
    if (typeof doFetch !== "function") {
      throw new Error("No fetch implementation available for CommandClient");
    }
    const opts = {
      method,
      headers: makeHeaders(),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(reqTimeoutMs) : undefined,
    };
    if (body !== null && method !== "GET") {
      opts.body = JSON.stringify(body);
    }
    const res = await doFetch(`${baseUrl}${urlPath}`, opts);
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (data && typeof data === "object" && data.statusCode === undefined) {
      return { ...data, httpStatus: res.status };
    }
    return data;
  }

  async function getCatalog({ domain = "", surface: qSurface = "", q = "" } = {}) {
    const qs = new URLSearchParams();
    if (domain) qs.set("domain", domain);
    if (qSurface) qs.set("surface", qSurface);
    if (q) qs.set("q", q);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson(`/api/cmd/catalog${suffix}`, { method: "GET" });
  }

  async function resolve({ actionId = null, intent = null, params = {}, source = null, options = {} } = {}) {
    return requestJson("/api/cmd/resolve", {
      method: "POST",
      body: {
        actionId,
        intent,
        params,
        source: { surface, actor, ...(source && typeof source === "object" ? source : {}) },
        options,
      },
    });
  }

  async function dispatch(req = {}) {
    const src = req && typeof req === "object" ? { ...req } : {};
    if (Array.isArray(src.batch)) {
      const batch = src.batch.map((item) => ({
        ...item,
        source: { surface, actor, ...(item.source || src.source || {}) },
      }));
      return requestJson("/api/cmd/dispatch", {
        method: "POST",
        body: { ...src, batch },
      });
    }
    return requestJson("/api/cmd/dispatch", {
      method: "POST",
      body: {
        ...src,
        source: { surface, actor, ...(src.source && typeof src.source === "object" ? src.source : {}) },
      },
    });
  }

  async function getHistory({ limit = 50, domain = "", surface: qSurface = "" } = {}) {
    const qs = new URLSearchParams();
    if (limit) qs.set("limit", String(limit));
    if (domain) qs.set("domain", domain);
    if (qSurface) qs.set("surface", qSurface);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson(`/api/cmd/history${suffix}`, { method: "GET" });
  }

  return {
    baseUrl,
    bus,
    getCatalog,
    resolve,
    dispatch,
    getHistory,
  };
}

module.exports = {
  createCommandClient,
};
