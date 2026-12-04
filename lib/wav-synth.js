"use strict";

const DEFAULT_SAMPLE_RATE = 22050;

function buildWavHeader(dataByteLength, sampleRate = DEFAULT_SAMPLE_RATE, channels = 1, bitsPerSample = 16) {
  const buf = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataByteLength, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataByteLength, 40);
  return buf;
}

function encodePcm16Mono(samples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return Buffer.concat([buildWavHeader(data.length, sampleRate, 1, 16), data]);
}

function synthNotes(notes, sampleRate = DEFAULT_SAMPLE_RATE) {
  const totalSec = notes.reduce((acc, n) => Math.max(acc, (n.start || 0) + (n.dur || 0.4)), 0.1) + 0.12;
  const totalSamples = Math.ceil(totalSec * sampleRate);
  const out = new Float32Array(totalSamples);

  for (const n of notes) {
    const startIdx = Math.floor((n.start || 0) * sampleRate);
    const len = Math.floor((n.dur || 0.4) * sampleRate);
    const freq = Number(n.freq || 523.25);
    const amp = typeof n.amp === "number" ? n.amp : 0.38;
    const attack = Math.max(1, Math.floor(0.012 * sampleRate));

    for (let i = 0; i < len && startIdx + i < totalSamples; i++) {
      const t = i / sampleRate;
      const envAttack = i < attack ? i / attack : 1;
      const envDecay = Math.exp(-3.8 * (i / len));
      const fundamental = Math.sin(2 * Math.PI * freq * t);
      const harmonic2 = 0.28 * Math.sin(2 * Math.PI * freq * 2 * t);
      const harmonic3 = 0.08 * Math.sin(2 * Math.PI * freq * 3 * t);
      out[startIdx + i] += amp * envAttack * envDecay * (fundamental + harmonic2 + harmonic3);
    }
  }
  return encodePcm16Mono(out, sampleRate);
}

function generateChimeWav(kind = "pa", sampleRate = DEFAULT_SAMPLE_RATE) {
  const k = String(kind || "pa").toLowerCase();
  if (k === "none" || k === "silent") return null;
  if (k === "doorbell") {
    return synthNotes(
      [
        { freq: 659.25, start: 0.02, dur: 0.36, amp: 0.42 }, // E5
        { freq: 523.25, start: 0.28, dur: 0.58, amp: 0.42 }, // C5
      ],
      sampleRate
    );
  }
  if (k === "dinner") {
    return synthNotes(
      [
        { freq: 523.25, start: 0.02, dur: 0.32, amp: 0.34 }, // C5
        { freq: 659.25, start: 0.16, dur: 0.32, amp: 0.34 }, // E5
        { freq: 783.99, start: 0.30, dur: 0.34, amp: 0.34 }, // G5
        { freq: 1046.5, start: 0.44, dur: 0.55, amp: 0.36 }, // C6
      ],
      sampleRate
    );
  }
  if (k === "bedtime") {
    return synthNotes(
      [
        { freq: 587.33, start: 0.02, dur: 0.55, amp: 0.28 }, // D5
        { freq: 440.0, start: 0.30, dur: 0.65, amp: 0.28 }, // A4
        { freq: 349.23, start: 0.60, dur: 0.85, amp: 0.28 }, // F4
      ],
      sampleRate
    );
  }
  // Default "pa": crisp C5 -> G5 broadcast chime
  return synthNotes(
    [
      { freq: 523.25, start: 0.02, dur: 0.34, amp: 0.36 },
      { freq: 783.99, start: 0.22, dur: 0.52, amp: 0.38 },
    ],
    sampleRate
  );
}

function generateAmbientWav(kind = "pink", durationSec = 30, sampleRate = DEFAULT_SAMPLE_RATE) {
  const k = String(kind || "pink").toLowerCase();
  const dur = Math.max(2, Math.min(180, Number(durationSec) || 30));
  const totalSamples = Math.floor(dur * sampleRate);
  const out = new Float32Array(totalSamples);
  const fadeSamples = Math.min(Math.floor(0.25 * sampleRate), Math.floor(totalSamples / 4));

  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  let lastBrown = 0;

  for (let i = 0; i < totalSamples; i++) {
    const white = Math.random() * 2 - 1;
    let val = white * 0.16;
    if (k === "brown") {
      lastBrown = (lastBrown + 0.02 * white) / 1.02;
      val = lastBrown * 1.1;
    } else if (k === "pink") {
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      val = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;
    }
    let fade = 1;
    if (i < fadeSamples) fade = i / fadeSamples;
    else if (i > totalSamples - fadeSamples) fade = (totalSamples - i) / fadeSamples;
    out[i] = val * fade;
  }
  return encodePcm16Mono(out, sampleRate);
}

function parseWavPcm(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let off = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = DEFAULT_SAMPLE_RATE;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (off + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", off, off + 4);
    const chunkSize = buf.readUInt32LE(off + 4);
    const payloadStart = off + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && payloadStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (chunkId === "data") {
      dataOffset = payloadStart;
      dataSize = Math.min(chunkSize, buf.length - payloadStart);
      break;
    }
    off = payloadStart + chunkSize + (chunkSize % 2);
  }
  if (dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16) return null;
  return {
    channels,
    sampleRate,
    bitsPerSample,
    pcm: buf.slice(dataOffset, dataOffset + dataSize),
  };
}

function prependChimeToWav(wavBuffer, chimeKind = "pa") {
  if (!chimeKind || chimeKind === "none") return wavBuffer;
  const parsed = parseWavPcm(wavBuffer);
  if (!parsed) return wavBuffer;

  const chimeWav = generateChimeWav(chimeKind, parsed.sampleRate);
  if (!chimeWav) return wavBuffer;
  const chimeParsed = parseWavPcm(chimeWav);
  if (!chimeParsed) return wavBuffer;

  let chimePcm = chimeParsed.pcm;
  if (parsed.channels > 1) {
    const frameCount = Math.floor(chimePcm.length / 2);
    const expanded = Buffer.alloc(frameCount * 2 * parsed.channels);
    for (let i = 0; i < frameCount; i++) {
      const s = chimePcm.readInt16LE(i * 2);
      for (let c = 0; c < parsed.channels; c++) {
        expanded.writeInt16LE(s, (i * parsed.channels + c) * 2);
      }
    }
    chimePcm = expanded;
  }

  const gapBytes = Math.floor(0.14 * parsed.sampleRate) * parsed.channels * 2;
  const gap = Buffer.alloc(gapBytes);
  const combinedData = Buffer.concat([chimePcm, gap, parsed.pcm]);
  return Buffer.concat([buildWavHeader(combinedData.length, parsed.sampleRate, parsed.channels, 16), combinedData]);
}

function estimateWavDurationSec(wavBuffer, fallbackSec = 4) {
  const parsed = parseWavPcm(wavBuffer);
  if (!parsed || !parsed.sampleRate || !parsed.channels) return fallbackSec;
  const bytesPerSec = parsed.sampleRate * parsed.channels * (parsed.bitsPerSample / 8);
  if (!bytesPerSec) return fallbackSec;
  return Number((parsed.pcm.length / bytesPerSec).toFixed(2));
}

module.exports = {
  DEFAULT_SAMPLE_RATE,
  buildWavHeader,
  encodePcm16Mono,
  generateChimeWav,
  generateAmbientWav,
  parseWavPcm,
  prependChimeToWav,
  estimateWavDurationSec,
};
