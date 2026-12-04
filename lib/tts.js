"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { generateChimeWav, prependChimeToWav, estimateWavDurationSec } = require("./wav-synth");
const { loadShared } = require("./shared-loader");

const appKit = loadShared("app-kit");

function execFilePromise(bin, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderrText = stderr ? stderr.toString("utf8") : "";
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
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

function createTtsService({ clusterAgentUrl = "http://127.0.0.1:8080", clusterToken = "" } = {}) {
  const token = clusterToken || readClusterTokenFallback();

  async function tryPiperHttp(text) {
    const piperUrl = process.env.PIPER_URL || "";
    if (!piperUrl) return null;
    const res = await fetch(piperUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Piper HTTP ${res.status}`);
    const ab = await res.arrayBuffer();
    return { buffer: Buffer.from(ab), engine: "piper-http" };
  }

  async function tryLocalBinaries(text) {
    const tmpOut = path.join(os.tmpdir(), `sc_tts_${process.pid}_${Date.now()}.wav`);
    try {
      // 1. Local piper CLI if present
      const piperModel = process.env.PIPER_MODEL || "";
      if (piperModel && fs.existsSync(piperModel)) {
        try {
          await new Promise((resolve, reject) => {
            const p = execFile("piper", ["--model", piperModel, "--output_file", tmpOut], { timeout: 10000 }, (err) => {
              if (err) reject(err);
              else resolve();
            });
            p.stdin.end(text);
          });
          if (fs.existsSync(tmpOut)) {
            return { buffer: fs.readFileSync(tmpOut), engine: "piper-cli" };
          }
        } catch {}
      }

      // 2. espeak-ng / espeak
      for (const bin of ["espeak-ng", "espeak"]) {
        try {
          await execFilePromise(bin, ["-w", tmpOut, "-s", "155", text], 7000);
          if (fs.existsSync(tmpOut)) {
            return { buffer: fs.readFileSync(tmpOut), engine: bin };
          }
        } catch {}
      }

      // 3. macOS say if running on Darwin
      if (process.platform === "darwin") {
        try {
          await execFilePromise("say", ["-o", tmpOut, "--data-format=LEI16@22050", text], 10000);
          if (fs.existsSync(tmpOut)) {
            return { buffer: fs.readFileSync(tmpOut), engine: "macos-say" };
          }
        } catch {}
      }
    } finally {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {}
    }
    return null;
  }

  async function tryMacClusterNode(text) {
    if (!clusterAgentUrl) return null;
    const headers = { "Content-Type": "application/json" };
    if (token) headers["X-Cluster-Token"] = token;
    const textB64 = Buffer.from(String(text || ""), "utf8").toString("base64");
    const cmd = [
      `TXT=$(printf '%s' '${textB64}' | base64 -D 2>/dev/null || printf '%s' '${textB64}' | base64 -d)`,
      `OUT="/tmp/sc_tts_$$.wav"`,
      `/usr/bin/say -o "$OUT" --data-format=LEI16@22050 -- "$TXT" && base64 < "$OUT" | tr -d '\\n'`,
      `RC=$?; rm -f "$OUT"; exit $RC`,
    ].join("; ");

    const site = appKit.loadSiteConfig();
    let macNodeId = process.env.MAC_TTS_NODE_ID || (site.nodes && site.nodes.macHost) || "";
    if (!macNodeId) {
      try {
        const nRes = await fetch(`${clusterAgentUrl.replace(/\/+$/, "")}/api/cluster/nodes`, {
          headers,
          signal: AbortSignal.timeout(2500),
        });
        if (nRes.ok) {
          const nData = await nRes.json();
          const mac = (Array.isArray(nData && nData.nodes) ? nData.nodes : []).find((n) => n && n.online !== false && n.platform === "macos");
          if (mac && mac.nodeId) macNodeId = mac.nodeId;
        }
      } catch {}
    }
    if (!macNodeId) return null;

    const res = await fetch(`${clusterAgentUrl.replace(/\/+$/, "")}/api/cluster/nodes/${encodeURIComponent(macNodeId)}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: cmd, timeoutMs: 12000 }),
      signal: AbortSignal.timeout(14000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const b64 = String((data && data.stdout) || "").trim();
    if (!data || !data.ok || data.exitCode !== 0 || b64.length < 64) return null;
    const wav = Buffer.from(b64, "base64");
    if (wav.toString("ascii", 0, 4) !== "RIFF") return null;
    return { buffer: wav, engine: "cluster-mac-say" };
  }

  async function synthesize(text, { chime = "pa" } = {}) {
    const clean = String(text || "").trim().slice(0, 500);
    if (!clean) throw new Error("Missing announcement text");

    let speech = null;
    try {
      speech = await tryPiperHttp(clean);
    } catch {}
    if (!speech) {
      speech = await tryLocalBinaries(clean);
    }
    if (!speech) {
      try {
        speech = await tryMacClusterNode(clean);
      } catch {}
    }

    if (!speech) {
      const chimeWav = generateChimeWav(chime === "none" ? "pa" : chime);
      return {
        buffer: chimeWav,
        contentType: "audio/wav",
        engine: "chime-only-fallback",
        spoken: false,
        durationSec: estimateWavDurationSec(chimeWav, 1.2),
        note: "No local TTS binary (espeak-ng/piper) or Mac say node reachable; played chime only.",
      };
    }

    const finalBuf = chime && chime !== "none" ? prependChimeToWav(speech.buffer, chime) : speech.buffer;
    return {
      buffer: finalBuf,
      contentType: "audio/wav",
      engine: speech.engine,
      spoken: true,
      durationSec: estimateWavDurationSec(finalBuf, 4),
    };
  }

  return {
    synthesize,
  };
}

module.exports = {
  createTtsService,
};
