"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function createIntercomStore({ dataDir, bus = null } = {}) {
  const filePath = path.join(dataDir, "intercoms.json");
  const channels = new Map();

  function load() {
    channels.clear();
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const arr = Array.isArray(raw && raw.channels) ? raw.channels : Array.isArray(raw) ? raw : [];
      for (const ch of arr) {
        if (ch && ch.id && ch.targetA && ch.targetB) {
          channels.set(ch.id, {
            ...ch,
            recentClips: Array.isArray(ch.recentClips) ? ch.recentClips.slice(0, 12) : [],
          });
        }
      }
    } catch {}
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ channels: list() }, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function publishChannel(ch) {
    if (!bus || typeof bus.setState !== "function" || !ch || !ch.id) return;
    bus.setState(`media/intercoms/${ch.id}`, ch, { retain: true, qos: 0 });
  }

  function publishAll() {
    for (const ch of channels.values()) {
      publishChannel(ch);
    }
  }

  function list() {
    return Array.from(channels.values()).sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""))
    );
  }

  function get(id) {
    return channels.get(id) || null;
  }

  function create({ name = null, targetA, targetB, labelA = null, labelB = null, chime = "pa", volume = null } = {}) {
    if (!targetA || !targetB) throw new Error("Intercom pair requires targetA and targetB");
    if (targetA === targetB) throw new Error("Speaker A and Speaker B must be different targets");

    const id = `ic_${crypto.randomBytes(4).toString("hex")}`;
    const resolvedLabelA = labelA || targetA;
    const resolvedLabelB = labelB || targetB;
    const ch = {
      id,
      name: String(name || `${resolvedLabelA} ↔ ${resolvedLabelB}`).trim(),
      targetA,
      targetB,
      labelA: resolvedLabelA,
      labelB: resolvedLabelB,
      chime: chime || "pa",
      volume: typeof volume === "number" && Number.isFinite(volume) ? volume : null,
      createdAt: new Date().toISOString(),
      lastActivityAt: null,
      lastDirection: null,
      recentClips: [],
    };
    channels.set(id, ch);
    save();
    publishChannel(ch);
    return ch;
  }

  function refreshLabels(resolveTargetFn) {
    let changed = false;
    for (const ch of channels.values()) {
      const tA = resolveTargetFn(ch.targetA);
      const tB = resolveTargetFn(ch.targetB);
      if (tA && tA.label && ch.labelA !== tA.label) {
        ch.labelA = tA.label;
        changed = true;
      }
      if (tB && tB.label && ch.labelB !== tB.label) {
        ch.labelB = tB.label;
        changed = true;
      }
    }
    if (changed) save();
    publishAll();
  }

  function recordClip(id, clipMeta) {
    const ch = channels.get(id);
    if (!ch) return null;
    ch.lastActivityAt = clipMeta.ts || new Date().toISOString();
    ch.lastDirection = clipMeta.direction || null;
    ch.recentClips = [clipMeta, ...(ch.recentClips || [])].slice(0, 12);
    save();
    publishChannel(ch);
    return ch;
  }

  function remove(id) {
    const ch = channels.get(id);
    if (!ch) throw new Error(`Intercom channel '${id}' not found`);
    channels.delete(id);
    save();
    if (bus && typeof bus.clearState === "function") {
      bus.clearState(`media/intercoms/${id}`);
    }
    return { ok: true, deletedId: id };
  }

  load();

  return {
    list,
    get,
    create,
    refreshLabels,
    recordClip,
    remove,
    publishAll,
  };
}

module.exports = {
  createIntercomStore,
};
