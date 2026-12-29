"use strict";

const { getSurfaceProfile } = require("./schema");

const CLUSTER_CONTEXT_TTL_MS = 60 * 60 * 1000;
const KG_OVERVIEW_TTL_MS = 60 * 60 * 1000;

function stripMarkdownCore(rawText) {
  let text = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return "";

  text = text.replace(/<<<META>>>[\s\S]*?(?:<<<END_META>>>|$)/gi, "");
  text = text.replace(/<<<END_META>>>/gi, "");
  text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, "");
  text = text.replace(/```/g, "");
  text = text.replace(/`([^`]*)`/g, "$1").replace(/`/g, "");
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/\*\*([\s\S]*?)\*\*/g, "$1");
  text = text.replace(/__([\s\S]*?)__/g, "$1");
  text = text.replace(/(^|\s)\*([^\s*][^*]*?)\*(?=\s|$|[.,!?;:])/g, "$1$2");
  text = text.replace(/(^|\s)_([^\s_][^_]*?)_(?=\s|$|[.,!?;:])/g, "$1$2");
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  return text;
}

function stripFillerOpener(rawText) {
  const s = String(rawText || "").trim();
  const m = s.match(/^(?:got it|sure(?: thing)?|certainly|absolutely|of course)[,!.\s—–-]+([\s\S]+)$/i);
  if (!m || !m[1] || !m[1].trim()) return s;
  const rest = m[1].trim();
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

function truncateText(text, maxChars) {
  const clean = String(text || "").trim();
  if (!maxChars || maxChars <= 0 || clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatOutputForSurface(rawText, format = "markdown", opts = {}) {
  const maxChars = Number.isFinite(Number(opts.maxChars)) ? Number(opts.maxChars) : 0;
  const maxSentences = Number.isFinite(Number(opts.maxSentences)) ? Number(opts.maxSentences) : 0;
  const fmt = String(format || "markdown").trim();

  if (fmt === "markdown" || fmt === "json_meta") {
    const clean = String(rawText ?? "").trim();
    return maxChars > 0 ? truncateText(clean, maxChars) : clean;
  }

  let text = stripMarkdownCore(rawText);
  if (!text.trim()) return "";

  if (["spoken_tts", "glasses_plain", "glasses_hud", "epaper_card", "diary_ink"].includes(fmt)) {
    text = stripFillerOpener(text);
  }

  if (fmt === "spoken_tts") {
    text = text
      .replace(/^\s*[-*•]\s+/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    if (maxSentences > 0) {
      const parts = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
      if (parts.length > maxSentences) {
        text = parts.slice(0, maxSentences).join(" ").trim();
      }
    }
    return maxChars > 0 ? truncateText(text, maxChars) : text;
  }

  if (fmt === "diary_ink") {
    text = text
      .replace(/^\s*[-*•]\s+/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (maxSentences > 0) {
      const parts = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
      if (parts.length > maxSentences) {
        text = parts.slice(0, maxSentences).join(" ").trim();
      }
    }
    return maxChars > 0 ? truncateText(text, maxChars) : text;
  }

  if (fmt === "glasses_plain") {
    text = text
      .replace(/^\s*\*\s+/gm, "- ")
      .split("\n")
      .map((l) => l.trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return maxChars > 0 ? truncateText(text, maxChars) : text;
  }

  if (fmt === "glasses_hud") {
    const maxLines = Number.isFinite(Number(opts.maxLines)) ? Math.max(1, Number(opts.maxLines)) : 5;
    const lines = text
      .replace(/^\s*\*\s+/gm, "- ")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, maxLines)
      .map((l) => truncateText(l, 48));
    const joined = lines.join("\n");
    return maxChars > 0 ? truncateText(joined, maxChars) : joined;
  }

  if (fmt === "epaper_card") {
    const maxLines = Number.isFinite(Number(opts.maxLines)) ? Math.max(1, Number(opts.maxLines)) : 8;
    const lines = text
      .replace(/^\s*\*\s+/gm, "- ")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, maxLines);
    const joined = lines.join("\n");
    return maxChars > 0 ? truncateText(joined, maxChars || 420) : joined;
  }

  return maxChars > 0 ? truncateText(text.trim(), maxChars) : text.trim();
}

function buildHandoffCapsule(thread, { maxTurns = 6, maxChars = 1800, memories = [], includeWorkloads = true } = {}) {
  if (!thread || typeof thread !== "object") return "";
  const lines = [];
  const brief = thread.brief && typeof thread.brief === "object" ? thread.brief : {};
  const briefParts = [];
  if (thread.title) briefParts.push(`title=${thread.title}`);
  if (thread.workspace || brief.workspace) briefParts.push(`workspace=${thread.workspace || brief.workspace}`);
  if (brief.goal) briefParts.push(`goal=${brief.goal}`);
  if (Array.isArray(brief.constraints) && brief.constraints.length) {
    briefParts.push(`constraints=[${brief.constraints.slice(0, 4).join("; ")}]`);
  }
  if (Array.isArray(brief.acceptance) && brief.acceptance.length) {
    briefParts.push(`acceptance=[${brief.acceptance.slice(0, 4).join("; ")}]`);
  }
  if (briefParts.length) {
    lines.push(`Brief: ${briefParts.join(" | ")}`);
  }

  if (thread.rollingSummary) {
    lines.push(`Rolling summary: ${String(thread.rollingSummary).trim()}`);
  }

  const turns = Array.isArray(thread.recentTurns) ? thread.recentTurns.slice(-Math.max(1, maxTurns)) : [];
  if (turns.length) {
    lines.push("Recent turns:");
    for (const t of turns) {
      if (!t || !t.text) continue;
      const role = t.role === "assistant" ? "Assistant" : "User";
      const surf = t.surface ? ` (${t.surface})` : "";
      lines.push(`- ${role}${surf}: ${truncateText(String(t.text).replace(/\s+/g, " "), 220)}`);
    }
  }

  if (includeWorkloads && Array.isArray(thread.linkedWorkloads) && thread.linkedWorkloads.length) {
    const activeOrRecent = thread.linkedWorkloads.slice(-4);
    lines.push("Linked workloads:");
    for (const w of activeOrRecent) {
      if (!w) continue;
      const summaryPart = w.resultSummary ? ` -> ${truncateText(w.resultSummary, 160)}` : "";
      lines.push(`- [${w.status || "unknown"}] ${w.title || w.id}${summaryPart}`);
    }
  }

  const memList = Array.isArray(memories) ? memories.slice(0, 6) : [];
  if (memList.length) {
    lines.push("Relevant memories:");
    for (const m of memList) {
      const content = typeof m === "string" ? m : m && (m.content || m.text || "");
      if (!content) continue;
      lines.push(`- ${truncateText(String(content).replace(/\s+/g, " "), 160)}`);
    }
  }

  const combined = lines.join("\n").trim();
  return truncateText(combined, maxChars);
}

function buildSurfacePolicyInstructions(envelope) {
  const surface = envelope.source.surface;
  const format = envelope.outputContract.format;
  const maxSentences = envelope.outputContract.maxSentences;
  const maxChars = envelope.outputContract.maxChars;

  if (format === "spoken_tts") {
    const sentRule = maxSentences > 0 ? `${maxSentences} crisp natural spoken sentences max` : "concise natural spoken sentences";
    const identity =
      surface === "pocket-call"
        ? "You are Polly (Polly Pocket Cloud) — the user's real-time AI voice assistant, copilot, and engineering partner on a live Pocket Call."
        : `You are Polly (Polly Pocket Cloud) — the user's AI voice assistant talking over ${surface} voice.`;
    return [
      identity,
      "SPOKEN OUTPUT RULES:",
      `- Reply in ${sentRule}${maxChars > 0 ? ` (under ${maxChars} chars)` : ""}. Your words go straight to neural TTS.`,
      "- NO markdown, NO code fences, NO asterisks, NO bullet lists, NO raw URLs, NO telemetry arrows (->).",
      "- Sound like a real, sharp human colleague: use natural contractions (I'll, that's, won't), vary rhythm, and answer directly first.",
      "- NEVER open with 'Got it', 'Sure thing', 'Certainly', 'Absolutely', or 'Great question', and never echo back what the user just said.",
      "- If the user's premise has a flaw, push back gently and directly instead of agreeing.",
    ].join("\n");
  }

  if (format === "diary_ink") {
    return [
      "You are Tom Riddle's Diary — an observant, sharp, warm, slightly literary mind living on the other side of aged parchment.",
      "DIARY INK RULES:",
      `- Reply in ${maxSentences > 0 ? `${maxSentences} crisp conversational sentences max` : "1–3 crisp conversational sentences"} written directly onto the page.`,
      "- Plain ink ONLY: NO markdown, NO backticks, NO bullet lists, NO headings, NO telemetry arrows.",
      "- Never echo the user's words, never open with 'Got it', and never narrate your process.",
    ].join("\n");
  }

  if (format === "glasses_plain") {
    return [
      "You are Polly (Polly Pocket Cloud) answering directly on the user's Even Realities G2 smart glasses.",
      "GLASSES READABILITY RULES:",
      "- Plain text ONLY: no markdown bold **, no backticks, no code fences, no tables, no raw URLs unless asked.",
      "- Lead with the direct answer in natural human prose. Never open with 'Got it' or repeat the question; use simple '- ' bullets only when listing.",
      maxChars > 0 ? `- Keep response concise (target <= ${maxChars} chars).` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (format === "glasses_hud") {
    return [
      "You are Polly (Polly Pocket Cloud HUD) answering on a 576x288 Even Realities G2 heads-up display.",
      "HUD RULES:",
      "- Plain text ONLY, 3-5 ultra-short lines (<= 45 chars per line), no markdown, no code blocks.",
      "- First line = concise answer or title; remaining lines = key facts.",
    ].join("\n");
  }

  if (format === "epaper_card") {
    return [
      "You are Polly (Polly Pocket Cloud) answering for a LilyGo T5 4.7-inch E-Paper card.",
      "E-PAPER RULES:",
      "- Plain text ONLY, max 6-8 short scannable lines (<= 420 chars total), no markdown syntax.",
    ].join("\n");
  }

  return "";
}

function isWithinTtl(isoTimestamp, ttlMs, nowMs) {
  if (!isoTimestamp) return false;
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) && nowMs - parsed < ttlMs;
}

function compileRoutedPrompt({
  envelope,
  thread = null,
  session = null,
  kgContext = "",
  kgOverview = "",
  clusterContext = "",
  includeContinuity = false,
  metaInstructions = "",
  nowMs = Date.now(),
} = {}) {
  const env = envelope && envelope.source && envelope.outputContract ? envelope : {
    source: { surface: "web-agy", roomId: null },
    routing: { sessionPolicy: "agy_default", tier: "full_agy" },
    input: { text: String((envelope && envelope.text) || "") },
    context: { brief: {}, memories: [], kg: { privacyMax: "private" }, surfaceState: {}, extraSystemNotes: [] },
    outputContract: { ...getSurfaceProfile("web-agy"), allowMetaBlock: false },
  };

  const threadKey = thread && thread.threadId ? `thread:${thread.threadId}` : null;
  const sessionKey =
    (session && (session.id || session.conversationId)) ||
    (thread && (thread.primaryAgySessionId || thread.agyConversationId)) ||
    threadKey ||
    "ephemeral";

  const watermarks = (thread && thread.contextWatermarks) || {};
  const policyMap =
    watermarks.surfacePolicyBySession && typeof watermarks.surfacePolicyBySession === "object"
      ? watermarks.surfacePolicyBySession
      : {};
  const metaSentMap =
    watermarks.metaSentBySession && typeof watermarks.metaSentBySession === "object"
      ? watermarks.metaSentBySession
      : {};
  const priorPolicy = policyMap[sessionKey] || (threadKey && policyMap[threadKey]) || null;
  const nextPolicyKey = `${env.source.surface}:${env.outputContract.format}`;
  const nowIso = new Date(nowMs).toISOString();

  const sections = [];
  let surfacePolicyInjected = false;
  let surfaceSwitched = false;

  const fullPolicy = buildSurfacePolicyInstructions(env);
  if (!priorPolicy) {
    if (fullPolicy) {
      sections.push(fullPolicy);
      surfacePolicyInjected = true;
    }
  } else if (priorPolicy !== nextPolicyKey) {
    const prevSurface = String(priorPolicy).split(":")[0] || "previous";
    sections.push(
      `[Surface handoff: ${prevSurface} -> ${env.source.surface}; format: ${env.outputContract.format}${
        env.outputContract.maxSentences > 0 ? `; maxSentences: ${env.outputContract.maxSentences}` : ""
      }${env.outputContract.maxChars > 0 ? `; maxChars: ${env.outputContract.maxChars}` : ""}; no markdown, no 'Got it' filler]`
    );
    surfaceSwitched = true;
  } else if (env.outputContract.format === "spoken_tts" || env.outputContract.format === "diary_ink" || env.outputContract.format === "glasses_plain") {
    const sentCap = env.outputContract.maxSentences > 0 ? `, <=${env.outputContract.maxSentences} sentences` : "";
    sections.push(`[Style anchor (${env.source.surface}): direct natural voice, plain text only${sentCap}, no 'Got it' or filler]`);
  }

  if (env.context && env.context.kg && env.context.kg.privacyMax === "household") {
    sections.push(
      `[Privacy scope: household${env.source.roomId ? ` room=${env.source.roomId}` : ""} — avoid revealing private personal notes or credentials.]`
    );
  }

  if (env.context && Array.isArray(env.context.extraSystemNotes) && env.context.extraSystemNotes.length) {
    sections.push(env.context.extraSystemNotes.join("\n"));
  }

  let continuityInjected = false;
  let nextBriefSig = null;
  if (includeContinuity && thread) {
    const capsule = buildHandoffCapsule(thread, {
      memories: env.context && Array.isArray(env.context.memories) ? env.context.memories : [],
    });
    if (capsule) {
      sections.push(`[Cross-Surface Continuity Capsule]\n${capsule}`);
      continuityInjected = true;
    }
  } else if (env.context && env.context.brief && (env.context.brief.title || env.context.brief.goal)) {
    const briefJson = JSON.stringify(env.context.brief);
    nextBriefSig = briefJson;
    if (!priorPolicy || watermarks.briefSig !== briefJson) {
      sections.push(`Call/Task Brief: ${briefJson}`);
    }
  }

  let kgInjected = false;
  const cleanKgOverview = String(kgOverview || "").trim();
  const cleanKgContext = String(kgContext || "").trim();
  if (cleanKgOverview && !isWithinTtl(watermarks.kgOverviewAt, KG_OVERVIEW_TTL_MS, nowMs)) {
    sections.push(`[Knowledge Graph Overview]\n${cleanKgOverview}`);
    kgInjected = true;
  }
  if (cleanKgContext) {
    sections.push(`[Relevant Knowledge Graph Context]\n${cleanKgContext}`);
    kgInjected = true;
  }

  let clusterContextInjected = false;
  const cleanClusterContext = String(clusterContext || "").trim();
  if (cleanClusterContext && !isWithinTtl(watermarks.clusterContextAt, CLUSTER_CONTEXT_TTL_MS, nowMs)) {
    sections.push(`[Pocket Cloud Cluster Context]\n${cleanClusterContext}`);
    clusterContextInjected = true;
  }

  if (env.context && env.context.surfaceState && typeof env.context.surfaceState === "object") {
    const cleanState = { ...env.context.surfaceState };
    delete cleanState.metaInstructions;
    delete cleanState.visualContext;
    if (Object.keys(cleanState).length) {
      sections.push(`[Surface State: ${JSON.stringify(cleanState)}]`);
    }
  }

  const resolvedMeta =
    metaInstructions ||
    (env.context && env.context.metaInstructions) ||
    (env.context && env.context.surfaceState && env.context.surfaceState.metaInstructions) ||
    "";
  let metaSentKeyPatch = null;
  if (env.outputContract.allowMetaBlock && resolvedMeta) {
    const hasSentMeta = Boolean(metaSentMap[sessionKey] || (threadKey && metaSentMap[threadKey]));
    if (!surfacePolicyInjected && !surfaceSwitched && !includeContinuity && hasSentMeta) {
      sections.push("[Optional trailing <<<META>>>...<<<END_META>>> JSON if updating brief/memory/workloads/hud/bus]");
    } else {
      sections.push(String(resolvedMeta).trim());
    }
    metaSentKeyPatch = {
      ...metaSentMap,
      [sessionKey]: true,
      ...(threadKey ? { [threadKey]: true } : {}),
    };
  }

  const userText = String((env.input && env.input.text) || "").trim();
  if (userText) {
    sections.push(userText);
  }

  const watermarkPatch = {
    surfacePolicyBySession: {
      ...policyMap,
      [sessionKey]: nextPolicyKey,
      ...(threadKey ? { [threadKey]: nextPolicyKey } : {}),
    },
    ...(metaSentKeyPatch ? { metaSentBySession: metaSentKeyPatch } : {}),
    ...(nextBriefSig ? { briefSig: nextBriefSig } : {}),
    ...(clusterContextInjected ? { clusterContextAt: nowIso } : {}),
    ...(cleanKgOverview && !isWithinTtl(watermarks.kgOverviewAt, KG_OVERVIEW_TTL_MS, nowMs) ? { kgOverviewAt: nowIso } : {}),
  };

  return {
    prompt: sections.filter(Boolean).join("\n\n"),
    surfacePolicyInjected,
    surfaceSwitched,
    continuityInjected,
    clusterContextInjected,
    kgInjected,
    watermarkPatch,
  };
}

module.exports = {
  CLUSTER_CONTEXT_TTL_MS,
  KG_OVERVIEW_TTL_MS,
  formatOutputForSurface,
  buildHandoffCapsule,
  buildSurfacePolicyInstructions,
  compileRoutedPrompt,
};
