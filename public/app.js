(() => {
  const pathMatch = window.location.pathname.match(/^(\/sound-caster)(?:\/|$)/);
  const BASE = pathMatch ? pathMatch[1] : "";
  const api = (p) => `${BASE}${p}`;
  const params = new URLSearchParams(window.location.search);
  const stationIntercomId = params.get("intercom") || "";
  const stationSide = (params.get("station") || "A").toUpperCase() === "B" ? "B" : "A";

  const state = {
    overview: null,
    selectedTargetId: localStorage.getItem("sc_selected_target") || "",
    tab: "music",
    search: "",
    voiceMode: localStorage.getItem("sc_voice_mode") || "tap", // tap | vox | ptt
    vadSensitivity: Number(localStorage.getItem("sc_vad_sens") || 3),
    micState: "idle", // idle | armed | recording | sending
    activeDestination: null, // { type: 'target', targetId } or { type: 'intercom', channelId, direction, label }
  };

  const $ = (id) => document.getElementById(id);
  let toastTimer = null;
  function toast(msg, kind = "ok") {
    const el = $("toast");
    el.textContent = msg;
    el.className = `toast ${kind}`;
    el.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = "none"; }, 3600);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" + r : r}`;
  }

  function fmtBytes(b) {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function apiJson(relPath, opts = {}) {
    const res = await fetch(api(relPath), {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function selectedTarget() {
    const ov = state.overview;
    if (!ov || !Array.isArray(ov.targets)) return null;
    return ov.targets.find((t) => t.id === state.selectedTargetId) ||
      ov.targets.find((t) => t.id === "cast:group-all") ||
      ov.targets[0] || null;
  }

  function selectTarget(id) {
    state.selectedTargetId = id;
    localStorage.setItem("sc_selected_target", id);
    render();
  }

  function canLiveMic() {
    return Boolean(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function getStationUrl(ov, channelId, side) {
    const originBase = (ov && ov.clusterHttpsOrigin) || (ov && ov.httpsOrigin) || `${window.location.origin}${BASE}`;
    return `${originBase}/?intercom=${encodeURIComponent(channelId)}&station=${side}`;
  }

  function renderTargetCard(t, isSel) {
    const isPlaying = t.playing && !t.paused;
    const appInfo = t.title ? `${t.title}${t.app && t.app.displayName ? " · " + t.app.displayName : ""}` : (t.app && t.app.displayName ? t.app.displayName : "Idle");
    return `<div class="target-card ${isSel ? "selected" : ""} ${isPlaying ? "playing" : ""}" data-select-target="${esc(t.id)}">
      <div class="between">
        <strong style="font-size:13.5px">${t.isGroup ? "🏠" : "🔈"} ${esc(t.label)}</strong>
        <span class="pill ${isPlaying ? "live" : t.online ? "sky" : "warn"}">${isPlaying ? "PLAYING" : t.paused ? "PAUSED" : t.online ? "READY" : "OFFLINE"}</span>
      </div>
      <div class="xs">${esc(t.roomId ? `${t.roomId} · ` : "")}${esc(t.model)} · ${esc(appInfo)}</div>
      <div class="vol-row" onclick="event.stopPropagation()">
        <button class="btn btn-sm" data-mute-target="${esc(t.id)}" data-muted="${t.muted ? "1" : "0"}">${t.muted ? "🔇" : "🔊"}</button>
        <input type="range" min="0" max="100" value="${t.volume ?? 50}" data-vol-target="${esc(t.id)}" />
        <span class="xs num" style="min-width:34px;text-align:right">${t.volume ?? 50}%</span>
        ${(t.playing || (t.app && !t.app.isIdleScreen)) ? `<button class="btn btn-sm btn-danger" data-stop-target="${esc(t.id)}">■</button>` : ""}
      </div>
    </div>`;
  }

  function updateMicUi() {
    const pttBtn = $("btnPtt");
    const pttIcon = $("pttIcon");
    const pttLabel = $("pttLabel");
    const vadText = $("vadStatusText");
    if (!pttBtn) return;

    pttBtn.classList.remove("armed", "recording");
    if (state.micState === "recording") {
      pttBtn.classList.add("recording");
      pttIcon.textContent = "🔴";
      pttLabel.textContent = state.voiceMode === "ptt"
        ? "Recording... Release to Cast!"
        : "Recording Speech... (Tap to Send Now)";
      vadText.textContent = "Capturing your voice — auto-broadcasts when you stop speaking.";
    } else if (state.micState === "armed") {
      pttBtn.classList.add("armed");
      pttIcon.textContent = "🟢";
      pttLabel.textContent = state.voiceMode === "vox"
        ? "Hands-Free Vox ARMED — Just Say Something! (Tap to Disarm)"
        : "Listening... Speak Now! (Tap to Cancel)";
      vadText.textContent = state.voiceMode === "vox"
        ? "Listening continuously — any speech auto-broadcasts (2.5s cooldown after send)."
        : "Listening for your voice...";
    } else if (state.micState === "sending") {
      pttIcon.textContent = "📡";
      pttLabel.textContent = "Broadcasting to Speakers...";
      vadText.textContent = "Sending normalized audio clip...";
    } else {
      if (state.voiceMode === "tap") {
        pttIcon.textContent = "⚡";
        pttLabel.textContent = "Tap & Speak (Auto-Broadcasts When You Pause)";
        vadText.textContent = "Tap once, speak naturally, and it casts automatically when you finish.";
      } else if (state.voiceMode === "vox") {
        pttIcon.textContent = "🟢";
        pttLabel.textContent = "Start Hands-Free Vox (Always Listening)";
        vadText.textContent = "Arm once and just speak anytime — auto-broadcasts each phrase.";
      } else {
        pttIcon.textContent = "🎙️";
        pttLabel.textContent = "Hold to Talk (Release to Broadcast)";
        vadText.textContent = "Press and hold while speaking; release to broadcast immediately.";
      }
    }

    document.querySelectorAll("#voiceModeChips [data-vmode]").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-vmode") === state.voiceMode);
    });
    const threshMarker = $("micThreshMarker");
    if (threshMarker) {
      threshMarker.style.left = `${Math.min(85, Math.max(8, getVadThreshold() * 900))}%`;
    }
  }

  function renderIntercoms(ov) {
    const targets = ov.targets || [];
    const selA = $("icSpeakerA");
    const selB = $("icSpeakerB");
    const prevA = selA.value;
    const prevB = selB.value;
    const optionsHtml = targets
      .map((t) => `<option value="${esc(t.id)}">${t.isGroup ? "🏠" : "🔈"} ${esc(t.label)}</option>`)
      .join("");
    if (selA.innerHTML !== optionsHtml) {
      selA.innerHTML = optionsHtml;
      selB.innerHTML = optionsHtml;
      const speakersOnly = targets.filter((t) => !t.isGroup);
      selA.value = prevA && targets.some((t) => t.id === prevA) ? prevA : (speakersOnly[0]?.id || targets[0]?.id || "");
      selB.value = prevB && targets.some((t) => t.id === prevB) ? prevB : (speakersOnly[1]?.id || targets[1]?.id || "");
    }

    const intercoms = ov.intercoms || [];
    const sugEl = $("icQuickSuggestions");
    if (!intercoms.length && targets.length >= 2) {
      const pairs = [];
      const findBy = (rx) => targets.find((t) => rx.test(t.label));
      const k = findBy(/kitchen/i);
      const l = findBy(/bedroom 2|guest/i);
      const m = findBy(/master|bedroom/i);
      const d = findBy(/^downstairs$/i);
      const u = findBy(/^upstairs$/i);
      if (k && l) pairs.push([k, l, "Kitchen ↔ Bedroom 2"]);
      if (d && u) pairs.push([d, u, "Downstairs ↔ Upstairs"]);
      if (k && m) pairs.push([k, m, "Kitchen ↔ Master Bedroom"]);
      sugEl.innerHTML = pairs.length
        ? '<span class="xs" style="align-self:center">Quick Pair:</span>' +
          pairs.map(([a, b, label]) => `<button class="chip" data-suggest-a="${esc(a.id)}" data-suggest-b="${esc(b.id)}" data-suggest-name="${esc(label)}">+ ${esc(label)}</button>`).join("")
        : "";
    } else {
      sugEl.innerHTML = "";
    }

    $("intercomGrid").innerHTML = intercoms.length
      ? intercoms.map((ch) => {
          const clips = (ch.recentClips || []).slice(0, 3);
          const urlA = getStationUrl(ov, ch.id, "A");
          const urlB = getStationUrl(ov, ch.id, "B");
          return `<div class="intercom-card">
            <div class="between">
              <div>
                <strong style="font-size:14px">🗣️ ${esc(ch.name)}</strong>
                <div class="xs">${esc(ch.labelA)} ⇄ ${esc(ch.labelB)}</div>
              </div>
              <button class="btn btn-sm btn-danger" data-del-ic="${esc(ch.id)}">🗑</button>
            </div>
            <div class="row">
              <button class="btn btn-sm btn-primary" data-ic-speak="${esc(ch.id)}" data-ic-dir="AtoB">🎙️ → ${esc(ch.labelB)}</button>
              <button class="btn btn-sm btn-sky" data-ic-speak="${esc(ch.id)}" data-ic-dir="BtoA">🎙️ → ${esc(ch.labelA)}</button>
              <button class="btn btn-sm" data-ic-speak="${esc(ch.id)}" data-ic-dir="both">📢 Both</button>
            </div>
            <div class="row">
              <a class="btn btn-sm" href="${esc(urlA)}" target="_blank">📱 Station: ${esc(ch.labelA)}</a>
              <a class="btn btn-sm" href="${esc(urlB)}" target="_blank">📱 Station: ${esc(ch.labelB)}</a>
            </div>
            ${clips.length ? `<div style="border-top:1px solid var(--border);padding-top:7px;display:grid;gap:5px">
              <div class="xs" style="font-weight:700">Recent Voice Clips</div>
              ${clips.map((c) => `<div class="between" style="gap:6px">
                <span class="xs">${esc(c.fromLabel)} → ${esc(c.toLabel)} (${Number(c.durationSec || 0).toFixed(1)}s)</span>
                <button class="btn btn-sm" data-play-clip="${esc(c.streamUrl)}">▶ Replay</button>
              </div>`).join("")}
            </div>` : ""}
          </div>`;
        }).join("")
      : '<div class="xs">No intercom pairs yet — select two speakers above and click "+ Pair Speakers".</div>';
  }

  function renderStationMode(ov) {
    const ch = (ov.intercoms || []).find((c) => c.id === stationIntercomId);
    $("fullView").style.display = "none";
    $("stationView").style.display = "block";
    $("topBackLink").href = `${BASE}/`;
    $("topBackLink").textContent = "← Full Sound Caster";

    if (!ch) {
      $("stationView").innerHTML = `<div class="station-shell"><div class="card"><strong>Intercom channel not found</strong><div class="xs" style="margin-top:6px">It may have been deleted. <a href="${BASE}/" style="color:var(--sky)">Return to Sound Caster</a>.</div></div></div>`;
      return;
    }

    const myLabel = stationSide === "A" ? ch.labelA : ch.labelB;
    const peerLabel = stationSide === "A" ? ch.labelB : ch.labelA;
    const direction = stationSide === "A" ? "AtoB" : "BtoA";
    const peerStationUrl = getStationUrl(ov, ch.id, stationSide === "A" ? "B" : "A");

    $("brandTitle").textContent = `Intercom: ${myLabel}`;
    $("subStatus").textContent = `Talking to ${peerLabel} (${ch.name})`;

    const liveReady = canLiveMic();
    const isRec = state.micState === "recording";
    const isArm = state.micState === "armed";
    const clips = (ch.recentClips || []).slice(0, 6);

    $("stationView").innerHTML = `<div class="station-shell">
      <div class="card" style="text-align:center">
        <div class="between" style="margin-bottom:10px">
          <span class="pill live">This Room: ${esc(myLabel)}</span>
          <span class="pill sky">Target Speaker: ${esc(peerLabel)}</span>
        </div>
        ${liveReady ? `
          <button class="ptt-btn station-big-btn ${isRec ? "recording" : isArm ? "armed" : ""}" id="btnStationTalk" data-ic-id="${esc(ch.id)}" data-ic-dir="${direction}">
            <span style="font-size:32px">${isRec ? "🔴" : isArm ? "🟢" : "🎙️"}</span>
            <span>${isRec ? "Speaking... Auto-casts when you pause" : isArm ? "Hands-Free Vox Armed — Speak Anytime" : "Tap & Speak to " + esc(peerLabel)}</span>
          </button>
          <div class="row" style="justify-content:center;margin-top:10px">
            <button class="btn btn-sm ${state.voiceMode === "vox" ? "btn-primary" : ""}" id="btnStationVoxToggle">${state.voiceMode === "vox" ? "🟢 Hands-Free Vox: ON" : "⚡ Tap & Speak Mode"}</button>
            <button class="btn btn-sm" data-ic-speak="${esc(ch.id)}" data-ic-dir="both">📢 Broadcast Both Rooms</button>
          </div>
        ` : `
          <label class="btn btn-primary station-big-btn" style="cursor:pointer">
            <span style="font-size:32px">🎤</span>
            <span>Record &amp; Send Voice to ${esc(peerLabel)}</span>
            <input id="stationFileInput" type="file" accept="audio/*" capture="microphone" data-ic-id="${esc(ch.id)}" data-ic-dir="${direction}" style="display:none" />
          </label>
        `}
        <div class="xs" style="margin-top:12px">Open on ${esc(peerLabel)}'s phone/tablet: <a href="${esc(peerStationUrl)}" style="color:var(--sky)">${esc(peerStationUrl)}</a></div>
      </div>

      <div class="card">
        <div class="card-hd"><div class="card-title">💬 Recent Room Messages</div></div>
        <div class="list-stack">
          ${clips.length ? clips.map((c) => `<div class="item-row">
            <div>
              <div style="font-weight:700;font-size:13px">${esc(c.fromLabel)} → ${esc(c.toLabel)}</div>
              <div class="xs">${new Date(c.ts).toLocaleTimeString()} · ${Number(c.durationSec || 0).toFixed(1)}s</div>
            </div>
            <button class="btn btn-sm btn-sky" data-play-clip="${esc(c.streamUrl)}">▶ Play Here</button>
          </div>`).join("") : '<div class="xs">No intercom clips yet on this channel.</div>'}
        </div>
      </div>
    </div>`;
  }

  function render() {
    const ov = state.overview;
    if (!ov) return;
    const targets = ov.targets || [];
    const groups = targets.filter((t) => t.isGroup);
    const speakers = targets.filter((t) => !t.isGroup);
    const sel = selectedTarget();
    if (sel && !state.selectedTargetId) state.selectedTargetId = sel.id;

    $("pillVersion").textContent = `v${ov.version || "1.0.0"}`;
    $("pillSpeakers").textContent = `Speakers: ${speakers.length} · Groups: ${groups.length}`;
    $("pillSpeakers").className = `pill ${targets.length ? "live" : "warn"}`;
    $("pillMqtt").textContent = ov.mqtt && ov.mqtt.connected ? `MQTT: ${ov.mqtt.host}` : "MQTT: offline";
    $("pillMqtt").className = `pill ${ov.mqtt && ov.mqtt.connected ? "live" : "warn"}`;

    if (!canLiveMic() && (ov.clusterHttpsOrigin || ov.httpsOrigin)) {
      $("httpsBanner").style.display = "flex";
      const qs = window.location.search || "";
      $("btnOpenHttps").href = `${ov.clusterHttpsOrigin || ov.httpsOrigin}/${qs}`;
      $("btnTrustCa").href = `${window.location.protocol}//${window.location.hostname}:8080/trust-ca`;
    } else {
      $("httpsBanner").style.display = "none";
    }

    if (stationIntercomId) {
      return renderStationMode(ov);
    }

    $("fullView").style.display = "grid";
    $("stationView").style.display = "none";
    $("subStatus").textContent = `${targets.length} Cast targets ready · Stream host ${ov.streamOrigin}`;
    $("selectedTargetHint").textContent = sel ? `Selected: ${sel.label}` : "No targets found";
    $("intercomTargetBadge").textContent = `Target: ${sel ? sel.label : "None"}`;

    $("groupGrid").innerHTML = groups.length
      ? groups.map((g) => renderTargetCard(g, sel && g.id === sel.id)).join("")
      : '<div class="xs">No speaker groups discovered yet.</div>';
    $("speakerGrid").innerHTML = speakers.length
      ? speakers.map((s) => renderTargetCard(s, sel && s.id === sel.id)).join("")
      : '<div class="xs">No speakers discovered yet. Click Rescan Cast.</div>';

    const sess = ov.activeSession;
    const extPlaying = !sess && sel && (sel.playing || sel.paused) ? sel : null;
    const npEl = $("nowPlayingCard");
    if (sess) {
      const isPaused = sess.state === "paused";
      const pct = typeof sess.progressPct === "number" ? Math.min(100, sess.progressPct) : 0;
      const others = targets.filter((t) => t.online && t.id !== sess.targetId);
      npEl.style.display = "block";
      npEl.innerHTML = `<div class="between">
        <div>
          <div class="row">
            <strong style="font-size:15px">🎵 ${esc(sess.media?.title || "Audio Stream")}</strong>
            <span class="pill ${isPaused ? "warn" : "live"}">${isPaused ? "PAUSED" : "CASTING"}</span>
          </div>
          <div class="xs" style="margin-top:4px">
            ${esc(sess.targetLabel)} · ${esc(sess.media?.subtitle || "Pocket Cloud")} ·
            <span class="num">${fmtSec(sess.positionSec)}${sess.durationSec ? " / " + fmtSec(sess.durationSec) : ""}</span>
          </div>
        </div>
        <div class="row">
          <button class="btn btn-sm" data-ctrl="prev">⏮</button>
          <button class="btn btn-sm ${isPaused ? "btn-primary" : "btn-amber"}" data-ctrl="${isPaused ? "resume" : "pause"}">${isPaused ? "▶ Resume" : "⏸ Pause"}</button>
          <button class="btn btn-sm" data-ctrl="next">⏭</button>
          <button class="btn btn-sm btn-danger" data-ctrl="stop">⏹ Stop</button>
        </div>
      </div>
      ${sess.durationSec > 0 ? `<div class="bar-track" style="margin-top:9px"><div class="bar-fill" style="width:${pct}%"></div></div>` : ""}
      <div class="between" style="margin-top:9px">
        <div class="row" style="flex:1;min-width:180px">
          <span class="xs num" style="min-width:54px">Vol ${sess.volume ?? 50}%</span>
          <input type="range" min="0" max="100" value="${sess.volume ?? 50}" id="npVolSlider" style="max-width:220px;flex:1" />
        </div>
        ${others.length ? `<select id="moveTargetSel" style="padding:5px 10px;font-size:12px">
          <option value="">Move audio to room/group...</option>
          ${others.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join("")}
        </select>` : ""}
      </div>`;
    } else if (extPlaying) {
      const isPaused = extPlaying.paused;
      npEl.style.display = "block";
      npEl.innerHTML = `<div class="between">
        <div>
          <div class="row">
            <strong>🎧 ${esc(extPlaying.title || "External Cast Audio")}</strong>
            <span class="pill sky">${esc(extPlaying.app?.displayName || "Cast")}</span>
          </div>
          <div class="xs" style="margin-top:3px">${esc(extPlaying.label)} · ${esc(extPlaying.subtitleNow || "")}</div>
        </div>
        <div class="row">
          <button class="btn btn-sm ${isPaused ? "btn-primary" : "btn-amber"}" data-ctrl-target="${esc(extPlaying.id)}" data-ctrl="${isPaused ? "resume" : "pause"}">${isPaused ? "▶ Resume" : "⏸ Pause"}</button>
          <button class="btn btn-sm btn-danger" data-ctrl-target="${esc(extPlaying.id)}" data-ctrl="stop">⏹ Stop</button>
        </div>
      </div>`;
    } else {
      npEl.style.display = "none";
    }

    renderIntercoms(ov);
    updateMicUi();

    const tracks = ov.library || [];
    const presets = ov.presets || [];
    const q = ov.queue || { items: [], index: -1, shuffle: false, repeat: "none" };
    $("countMusic").textContent = String(tracks.length);
    $("countPresets").textContent = String(presets.length);
    $("countQueue").textContent = String((q.items || []).length);

    $("tabMusic").style.display = state.tab === "music" ? "block" : "none";
    $("tabPresets").style.display = state.tab === "presets" ? "block" : "none";
    $("tabQueue").style.display = state.tab === "queue" ? "block" : "none";
    $("tabActivity").style.display = state.tab === "activity" ? "block" : "none";
    document.querySelectorAll("#libTabs .chip").forEach((c) => {
      c.classList.toggle("active", c.getAttribute("data-tab") === state.tab);
    });

    const term = state.search.trim().toLowerCase();
    const filteredTracks = term
      ? tracks.filter((t) => `${t.title} ${t.folder} ${t.filename}`.toLowerCase().includes(term))
      : tracks;
    $("musicList").innerHTML = filteredTracks.length
      ? filteredTracks.map((t) => `<div class="item-row">
          <div>
            <div style="font-weight:700;font-size:13.5px">${esc(t.title)}</div>
            <div class="xs">${esc(t.folder)} · ${esc(t.ext.toUpperCase())} · ${fmtBytes(t.sizeBytes)}</div>
          </div>
          <div class="row">
            <button class="btn btn-sm btn-primary" data-play-track="${esc(t.id)}">▶ Cast</button>
            <button class="btn btn-sm" data-queue-track="${esc(t.id)}">+ Queue</button>
            ${t.writable ? `<button class="btn btn-sm btn-danger" data-del-track="${esc(t.id)}">🗑</button>` : ""}
          </div>
        </div>`).join("")
      : '<div class="xs">No local audio tracks yet — drop MP3/FLAC/WAV files above to upload!</div>';

    $("presetList").innerHTML = presets.map((p) => `<div class="item-row">
      <div>
        <div style="font-weight:700;font-size:13.5px">${esc(p.title)}</div>
        <div class="xs">${esc(p.subtitle || "")} · <span class="pill">${esc(p.category || "stream")}</span></div>
      </div>
      <div class="row">
        <button class="btn btn-sm btn-primary" data-play-preset="${esc(p.id)}">▶ Cast</button>
        ${p.category === "custom" ? `<button class="btn btn-sm btn-danger" data-del-preset="${esc(p.id)}">🗑</button>` : ""}
      </div>
    </div>`).join("");

    $("btnShuffle").textContent = `Shuffle: ${q.shuffle ? "ON" : "OFF"}`;
    $("btnRepeat").textContent = `Repeat: ${String(q.repeat || "none").toUpperCase()}`;
    $("queueList").innerHTML = (q.items || []).length
      ? q.items.map((item, idx) => `<div class="item-row" style="${idx === q.index ? "border-color:var(--accent)" : ""}">
          <div>
            <div style="font-weight:700;font-size:13.5px">${idx === q.index ? "▶ " : ""}${esc(item.title || "Track")}</div>
            <div class="xs">${esc(item.subtitle || "")}</div>
          </div>
          <div class="row">
            <button class="btn btn-sm btn-primary" data-play-q="${idx}">Play</button>
            <button class="btn btn-sm btn-danger" data-rm-q="${idx}">✕</button>
          </div>
        </div>`).join("")
      : '<div class="xs">Queue is empty. Click "+ Queue" on any track.</div>';

    const acts = ov.activity || [];
    $("activityList").innerHTML = acts.length
      ? acts.map((a) => `<div class="item-row">
          <div>
            <div style="font-size:13px;font-weight:600">${esc(a.summary || a.type)}</div>
            <div class="xs">${new Date(a.ts).toLocaleTimeString()} · ${esc(a.type)}</div>
          </div>
        </div>`).join("")
      : '<div class="xs">No recent Sound Caster events yet.</div>';
  }

  // ===== Voice Engine: VAD Tap&Speak, Hands-Free Vox, Hold-to-Talk & Pre-Roll + Normalization =====
  let audioCtx = null;
  let micStream = null;
  let micSource = null;
  let micProc = null;
  let recSampleRate = 22050;
  let preRollRing = [];
  let speechChunks = [];
  let lastSpeechMs = 0;
  let speechStartMs = 0;
  let voxCooldownUntil = 0;

  function getVadThreshold() {
    // Sensitivity 1 (strict) -> 0.06, 3 (default) -> 0.028, 8 (sensitive) -> 0.008
    const s = Math.max(1, Math.min(8, Number(state.vadSensitivity) || 3));
    return Math.max(0.007, 0.068 - s * 0.0078);
  }

  function checkMicSupport() {
    const canLive = canLiveMic();
    $("pttLiveWrap").style.display = canLive ? "block" : "none";
    $("micContextNote").textContent = canLive
      ? "Live browser mic ready (or send an audio clip)."
      : "Live mic unavailable on plain HTTP — open HTTPS mode above or tap Record Voice Clip.";
    $("vadSensitivity").value = String(state.vadSensitivity);
  }

  function normalizeAndTrimChunks(chunks, sampleRate) {
    let total = 0;
    for (const c of chunks) total += c.length;
    if (total < sampleRate * 0.25) return null;
    const merged = new Float32Array(total);
    let pos = 0;
    let peak = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      for (let i = 0; i < c.length; i++) {
        const a = Math.abs(c[i]);
        if (a > peak) peak = a;
      }
      pos += c.length;
    }
    if (peak < 0.008) return null;
    const gain = Math.min(6.0, 0.85 / peak);
    const dataLen = merged.length * 2;
    const buf = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataLen, true);
    let offset = 44;
    for (let i = 0; i < merged.length; i++) {
      const s = Math.max(-1, Math.min(1, merged[i] * gain));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  async function teardownAudioGraph() {
    try { if (micProc) micProc.disconnect(); } catch {}
    try { if (micSource) micSource.disconnect(); } catch {}
    try { if (micStream) micStream.getTracks().forEach((t) => t.stop()); } catch {}
    try { if (audioCtx) await audioCtx.close(); } catch {}
    micProc = null;
    micSource = null;
    micStream = null;
    audioCtx = null;
    const meter = $("micMeter");
    if (meter) meter.style.width = "0%";
  }

  async function sendVoiceBlob(blob, contentType, destOverride = null) {
    const dest = destOverride || state.activeDestination;
    const chime = $("chimeSelect") ? $("chimeSelect").value : "pa";
    const vol = $("announceVolSelect") ? $("announceVolSelect").value : "";

    if (dest && dest.type === "intercom") {
      const qs = new URLSearchParams({ direction: dest.direction || "AtoB", chime: chime || "pa" });
      if (vol) qs.set("volume", vol);
      toast(`Broadcasting intercom → ${dest.label || "room"}...`, "ok");
      const res = await fetch(api(`/api/intercoms/${encodeURIComponent(dest.channelId)}/clip?${qs.toString()}`), {
        method: "POST",
        headers: { "Content-Type": contentType || "audio/wav" },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      toast(`Intercom sent (${data.clip?.durationSec || "?"}s)`, "ok");
      return;
    }

    const sel = selectedTarget();
    const qs = new URLSearchParams({ chime: chime || "pa", title: "Voice Broadcast" });
    if (sel) qs.set("targetId", sel.id);
    if (vol) qs.set("volume", vol);
    toast(`Broadcasting voice → ${sel ? sel.label : "speakers"}...`, "ok");
    const res = await fetch(api(`/api/intercom/clip?${qs.toString()}`), {
      method: "POST",
      headers: { "Content-Type": contentType || "audio/wav" },
      body: blob,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    toast(`Broadcasted (${data.durationSec}s) → ${data.targetLabel}`, "ok");
  }

  async function finalizeCapturedSpeech({ rearmVox = false } = {}) {
    const chunks = speechChunks;
    speechChunks = [];
    const wavBlob = normalizeAndTrimChunks(chunks, recSampleRate);
    if (!rearmVox) {
      await teardownAudioGraph();
    }
    if (!wavBlob) {
      state.micState = rearmVox ? "armed" : "idle";
      updateMicUi();
      if (stationIntercomId) render();
      return;
    }
    state.micState = "sending";
    updateMicUi();
    if (stationIntercomId) render();
    try {
      await sendVoiceBlob(wavBlob, "audio/wav");
    } catch (err) {
      toast(err.message, "err");
    }
    if (rearmVox) {
      voxCooldownUntil = Date.now() + 2600;
      state.micState = "armed";
    } else {
      state.micState = "idle";
      state.activeDestination = null;
    }
    updateMicUi();
    if (stationIntercomId) render();
  }

  async function startMicPipeline(mode, dest = null) {
    await teardownAudioGraph();
    state.activeDestination = dest;
    preRollRing = [];
    speechChunks = [];
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    recSampleRate = audioCtx.sampleRate || 44100;
    micSource = audioCtx.createMediaStreamSource(micStream);
    micProc = audioCtx.createScriptProcessor(2048, 1, 1);

    const maxPreRollChunks = Math.max(4, Math.ceil((0.35 * recSampleRate) / 2048));
    state.micState = mode === "ptt" ? "recording" : "armed";
    speechStartMs = Date.now();
    lastSpeechMs = Date.now();
    updateMicUi();
    if (stationIntercomId) render();

    micProc.onaudioprocess = (ev) => {
      if (state.micState === "idle" || state.micState === "sending") return;
      const input = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input);

      let sumSq = 0;
      for (let i = 0; i < copy.length; i += 2) sumSq += copy[i] * copy[i];
      const rms = Math.sqrt(sumSq / (copy.length / 2));
      const meter = $("micMeter");
      if (meter) meter.style.width = `${Math.min(100, Math.round(rms * 900))}%`;

      if (mode === "ptt") {
        speechChunks.push(copy);
        return;
      }

      const now = Date.now();
      if (now < voxCooldownUntil) return;
      const thresh = getVadThreshold();

      if (state.micState === "armed") {
        preRollRing.push(copy);
        if (preRollRing.length > maxPreRollChunks) preRollRing.shift();
        if (rms >= thresh) {
          state.micState = "recording";
          speechStartMs = now;
          lastSpeechMs = now;
          speechChunks = [...preRollRing];
          preRollRing = [];
          updateMicUi();
          if (stationIntercomId) render();
        }
      } else if (state.micState === "recording") {
        speechChunks.push(copy);
        if (rms >= thresh * 0.72) {
          lastSpeechMs = now;
        }
        const elapsed = now - speechStartMs;
        const silenceMs = now - lastSpeechMs;
        if (silenceMs >= 1050 || elapsed >= 18000) {
          finalizeCapturedSpeech({ rearmVox: mode === "vox" }).catch(() => {});
        }
      }
    };

    micSource.connect(micProc);
    micProc.connect(audioCtx.destination);
  }

  async function stopAllMic() {
    if (state.micState === "recording" && speechChunks.length) {
      await finalizeCapturedSpeech({ rearmVox: false });
    } else {
      state.micState = "idle";
      state.activeDestination = null;
      speechChunks = [];
      await teardownAudioGraph();
      updateMicUi();
      if (stationIntercomId) render();
    }
  }

  async function uploadFiles(files) {
    for (const f of files) {
      toast(`Uploading ${f.name}...`, "ok");
      const res = await fetch(api("/api/library/upload"), {
        method: "POST",
        headers: {
          "Content-Type": f.type || "application/octet-stream",
          "X-Filename": encodeURIComponent(f.name),
        },
        body: f,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed uploading ${f.name}`);
      toast(`Added '${data.track.title}' to library`, "ok");
    }
    await loadOverview();
  }

  async function loadOverview() {
    state.overview = await apiJson("/api/overview");
    render();
  }

  function connectSse() {
    const es = new EventSource(api("/api/events"));
    es.addEventListener("overview", (ev) => {
      try {
        state.overview = JSON.parse(ev.data);
        render();
      } catch {}
    });
  }

  // Voice button interactions (Tap & Speak / Vox / Hold-to-Talk)
  const pttBtn = $("btnPtt");
  pttBtn.addEventListener("pointerdown", (e) => {
    if (state.voiceMode !== "ptt") return;
    e.preventDefault();
    startMicPipeline("ptt", null).catch((err) => toast(`Mic error: ${err.message}`, "err"));
  });
  window.addEventListener("pointerup", () => {
    if (state.voiceMode === "ptt" && state.micState === "recording") {
      finalizeCapturedSpeech({ rearmVox: false }).catch((err) => toast(err.message, "err"));
    }
  });
  pttBtn.addEventListener("click", () => {
    if (state.voiceMode === "ptt") return;
    if (state.micState === "armed" || state.micState === "recording") {
      stopAllMic().catch(() => {});
    } else {
      startMicPipeline(state.voiceMode, null).catch((err) => toast(`Mic error: ${err.message}`, "err"));
    }
  });

  $("vadSensitivity").addEventListener("input", (e) => {
    state.vadSensitivity = Number(e.target.value) || 3;
    localStorage.setItem("sc_vad_sens", String(state.vadSensitivity));
    updateMicUi();
  });

  $("micFileInput").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      await sendVoiceBlob(f, f.type || "audio/mp4");
    } catch (err) {
      toast(err.message, "err");
    } finally {
      e.target.value = "";
    }
  });

  $("btnSpeak").addEventListener("click", async () => {
    const text = $("ttsInput").value.trim();
    if (!text) return toast("Type an announcement message first", "err");
    const sel = selectedTarget();
    const vol = $("announceVolSelect").value;
    try {
      $("btnSpeak").disabled = true;
      const r = await apiJson("/api/announce", {
        method: "POST",
        body: JSON.stringify({
          targetId: sel ? sel.id : null,
          text,
          chime: $("chimeSelect").value || "pa",
          volume: vol ? Number(vol) : null,
        }),
      });
      toast(r.spoken ? `Spoken on ${r.targetLabel} (${r.engine})` : (r.note || "Played chime"), r.spoken ? "ok" : "err");
      $("ttsInput").value = "";
    } catch (err) {
      toast(err.message, "err");
    } finally {
      $("btnSpeak").disabled = false;
    }
  });

  $("btnSwapIntercom").addEventListener("click", () => {
    const a = $("icSpeakerA").value;
    $("icSpeakerA").value = $("icSpeakerB").value;
    $("icSpeakerB").value = a;
  });

  $("btnCreateIntercom").addEventListener("click", async () => {
    const targetA = $("icSpeakerA").value;
    const targetB = $("icSpeakerB").value;
    const name = $("icNameInput").value.trim() || undefined;
    try {
      await apiJson("/api/intercoms", {
        method: "POST",
        body: JSON.stringify({ targetA, targetB, name }),
      });
      $("icNameInput").value = "";
      await loadOverview();
      toast("Created two-speaker intercom channel", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("btnRescan").addEventListener("click", async () => {
    try {
      $("btnRescan").disabled = true;
      await apiJson("/api/discover", { method: "POST", body: "{}" });
      await loadOverview();
      toast("Rescanned LAN Google Cast devices", "ok");
    } catch (err) {
      toast(err.message, "err");
    } finally {
      $("btnRescan").disabled = false;
    }
  });

  $("btnCastCd").addEventListener("click", async () => {
    const sel = selectedTarget();
    try {
      await apiJson("/api/play", {
        method: "POST",
        body: JSON.stringify({ source: "disc", targetId: sel ? sel.id : null }),
      });
      toast(`Casting SuperDrive Audio CD → ${sel ? sel.label : "speaker"}`, "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("btnCastUrl").addEventListener("click", async () => {
    const url = $("customUrlInput").value.trim();
    if (!url) return toast("Enter an http(s) stream URL", "err");
    const sel = selectedTarget();
    try {
      await apiJson("/api/play", {
        method: "POST",
        body: JSON.stringify({
          targetId: sel ? sel.id : null,
          url,
          title: $("customTitleInput").value.trim() || undefined,
        }),
      });
      toast(`Casting stream → ${sel ? sel.label : "speaker"}`, "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("btnSavePreset").addEventListener("click", async () => {
    const url = $("customUrlInput").value.trim();
    const title = $("customTitleInput").value.trim() || url;
    if (!url) return toast("Enter a stream URL first", "err");
    try {
      await apiJson("/api/presets", { method: "POST", body: JSON.stringify({ title, url }) });
      $("customUrlInput").value = "";
      $("customTitleInput").value = "";
      await loadOverview();
      toast("Saved radio stream preset", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("musicSearch").addEventListener("input", (e) => {
    state.search = e.target.value || "";
    render();
  });

  const dz = $("dropzone");
  dz.addEventListener("click", () => $("musicUploadInput").click());
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", async (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    if (e.dataTransfer && e.dataTransfer.files.length) {
      await uploadFiles(e.dataTransfer.files).catch((err) => toast(err.message, "err"));
    }
  });
  $("musicUploadInput").addEventListener("change", async (e) => {
    if (e.target.files && e.target.files.length) {
      await uploadFiles(e.target.files).catch((err) => toast(err.message, "err"));
      e.target.value = "";
    }
  });

  $("btnShuffle").addEventListener("click", () => apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "shuffle" }) }).catch(() => {}));
  $("btnRepeat").addEventListener("click", () => apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "repeat" }) }).catch(() => {}));
  $("btnClearQueue").addEventListener("click", () => apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "clear" }) }).catch(() => {}));

  document.addEventListener("click", async (e) => {
    const vmBtn = e.target.closest("#voiceModeChips [data-vmode]");
    if (vmBtn) {
      const nextMode = vmBtn.getAttribute("data-vmode");
      if (state.micState !== "idle") await stopAllMic().catch(() => {});
      state.voiceMode = nextMode;
      localStorage.setItem("sc_voice_mode", nextMode);
      updateMicUi();
      return;
    }
    const stationBtn = e.target.closest("#btnStationTalk");
    if (stationBtn) {
      if (state.micState === "armed" || state.micState === "recording") {
        return stopAllMic().catch(() => {});
      }
      const cid = stationBtn.getAttribute("data-ic-id");
      const dir = stationBtn.getAttribute("data-ic-dir");
      const mode = state.voiceMode === "vox" ? "vox" : "tap";
      return startMicPipeline(mode, { type: "intercom", channelId: cid, direction: dir, label: "Intercom" })
        .catch((err) => toast(`Mic error: ${err.message}`, "err"));
    }
    if (e.target.closest("#btnStationVoxToggle")) {
      state.voiceMode = state.voiceMode === "vox" ? "tap" : "vox";
      localStorage.setItem("sc_voice_mode", state.voiceMode);
      if (state.micState !== "idle") await stopAllMic().catch(() => {});
      return render();
    }
    const icSpeak = e.target.closest("[data-ic-speak]");
    if (icSpeak) {
      const cid = icSpeak.getAttribute("data-ic-speak");
      const dir = icSpeak.getAttribute("data-ic-dir");
      if (!canLiveMic()) {
        return toast("Open HTTPS Live Mic Mode above to speak straight into this intercom pair.", "err");
      }
      if (state.micState === "armed" || state.micState === "recording") {
        return stopAllMic().catch(() => {});
      }
      return startMicPipeline("tap", { type: "intercom", channelId: cid, direction: dir, label: dir })
        .catch((err) => toast(`Mic error: ${err.message}`, "err"));
    }
    const sugBtn = e.target.closest("[data-suggest-a]");
    if (sugBtn) {
      return apiJson("/api/intercoms", {
        method: "POST",
        body: JSON.stringify({
          targetA: sugBtn.getAttribute("data-suggest-a"),
          targetB: sugBtn.getAttribute("data-suggest-b"),
          name: sugBtn.getAttribute("data-suggest-name"),
        }),
      })
        .then(() => loadOverview())
        .then(() => toast("Created intercom pair", "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const delIc = e.target.closest("[data-del-ic]");
    if (delIc) {
      return apiJson(`/api/intercoms/${encodeURIComponent(delIc.getAttribute("data-del-ic"))}`, { method: "DELETE" })
        .then(() => loadOverview())
        .catch((err) => toast(err.message, "err"));
    }
    const playClip = e.target.closest("[data-play-clip]");
    if (playClip) {
      const aud = new Audio(playClip.getAttribute("data-play-clip"));
      return aud.play().catch((err) => toast(err.message, "err"));
    }
    const tabBtn = e.target.closest("#libTabs [data-tab]");
    if (tabBtn) {
      state.tab = tabBtn.getAttribute("data-tab");
      return render();
    }
    const selCard = e.target.closest("[data-select-target]");
    if (selCard) {
      return selectTarget(selCard.getAttribute("data-select-target"));
    }
    const muteBtn = e.target.closest("[data-mute-target]");
    if (muteBtn) {
      const tid = muteBtn.getAttribute("data-mute-target");
      const cur = muteBtn.getAttribute("data-muted") === "1";
      return apiJson("/api/control", { method: "POST", body: JSON.stringify({ targetId: tid, action: "mute", muted: !cur }) })
        .catch((err) => toast(err.message, "err"));
    }
    const stopBtn = e.target.closest("[data-stop-target]");
    if (stopBtn) {
      const tid = stopBtn.getAttribute("data-stop-target");
      return apiJson("/api/control", { method: "POST", body: JSON.stringify({ targetId: tid, action: "stop" }) })
        .then(() => toast("Stopped playback", "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const ctrlBtn = e.target.closest("[data-ctrl]");
    if (ctrlBtn) {
      const act = ctrlBtn.getAttribute("data-ctrl");
      const tid = ctrlBtn.getAttribute("data-ctrl-target") || undefined;
      return apiJson("/api/control", { method: "POST", body: JSON.stringify({ targetId: tid, action: act }) })
        .catch((err) => toast(err.message, "err"));
    }
    const toneBtn = e.target.closest("[data-tone]");
    if (toneBtn) {
      const tone = toneBtn.getAttribute("data-tone");
      const sel = selectedTarget();
      return apiJson("/api/play", { method: "POST", body: JSON.stringify({ targetId: sel ? sel.id : null, tone }) })
        .then(() => toast(`Playing '${tone}' → ${sel ? sel.label : "speaker"}`, "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const playTrk = e.target.closest("[data-play-track]");
    if (playTrk) {
      const sel = selectedTarget();
      return apiJson("/api/play", { method: "POST", body: JSON.stringify({ targetId: sel ? sel.id : null, trackId: playTrk.getAttribute("data-play-track") }) })
        .then(() => toast(`Casting track → ${sel ? sel.label : "speaker"}`, "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const qTrk = e.target.closest("[data-queue-track]");
    if (qTrk) {
      return apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "add", item: { trackId: qTrk.getAttribute("data-queue-track") } }) })
        .then(() => toast("Added to queue", "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const delTrk = e.target.closest("[data-del-track]");
    if (delTrk) {
      return apiJson(`/api/library/${encodeURIComponent(delTrk.getAttribute("data-del-track"))}`, { method: "DELETE" })
        .then(() => loadOverview())
        .catch((err) => toast(err.message, "err"));
    }
    const playPre = e.target.closest("[data-play-preset]");
    if (playPre) {
      const sel = selectedTarget();
      return apiJson("/api/play", { method: "POST", body: JSON.stringify({ targetId: sel ? sel.id : null, presetId: playPre.getAttribute("data-play-preset") }) })
        .then(() => toast(`Casting stream → ${sel ? sel.label : "speaker"}`, "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    const delPre = e.target.closest("[data-del-preset]");
    if (delPre) {
      return apiJson(`/api/presets/${encodeURIComponent(delPre.getAttribute("data-del-preset"))}`, { method: "DELETE" })
        .then(() => loadOverview())
        .catch((err) => toast(err.message, "err"));
    }
    const playQ = e.target.closest("[data-play-q]");
    if (playQ) {
      const sel = selectedTarget();
      return apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "playIndex", index: Number(playQ.getAttribute("data-play-q")), targetId: sel ? sel.id : null }) })
        .catch((err) => toast(err.message, "err"));
    }
    const rmQ = e.target.closest("[data-rm-q]");
    if (rmQ) {
      return apiJson("/api/queue", { method: "POST", body: JSON.stringify({ action: "remove", index: Number(rmQ.getAttribute("data-rm-q")) }) })
        .catch((err) => toast(err.message, "err"));
    }
  });

  let volDebounce = null;
  document.addEventListener("input", (e) => {
    const vr = e.target.closest("[data-vol-target]");
    if (vr) {
      const tid = vr.getAttribute("data-vol-target");
      const val = Number(vr.value);
      clearTimeout(volDebounce);
      volDebounce = setTimeout(() => {
        apiJson("/api/control", { method: "POST", body: JSON.stringify({ targetId: tid, action: "volume", value: val }) })
          .catch((err) => toast(err.message, "err"));
      }, 160);
      return;
    }
    if (e.target && e.target.id === "npVolSlider") {
      const val = Number(e.target.value);
      clearTimeout(volDebounce);
      volDebounce = setTimeout(() => {
        apiJson("/api/control", { method: "POST", body: JSON.stringify({ action: "volume", value: val }) })
          .catch((err) => toast(err.message, "err"));
      }, 160);
    }
  });

  document.addEventListener("change", async (e) => {
    if (e.target && e.target.id === "moveTargetSel" && e.target.value) {
      const tid = e.target.value;
      e.target.value = "";
      apiJson("/api/switch-target", { method: "POST", body: JSON.stringify({ targetId: tid }) })
        .then((r) => toast(`Moved audio → ${r.session?.targetLabel || tid}`, "ok"))
        .catch((err) => toast(err.message, "err"));
    }
    if (e.target && e.target.id === "stationFileInput") {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const cid = e.target.getAttribute("data-ic-id");
      const dir = e.target.getAttribute("data-ic-dir");
      try {
        await sendVoiceBlob(f, f.type || "audio/mp4", { type: "intercom", channelId: cid, direction: dir, label: "Intercom" });
      } catch (err) {
        toast(err.message, "err");
      } finally {
        e.target.value = "";
      }
    }
  });

  checkMicSupport();
  loadOverview().then(connectSse).catch((err) => toast(err.message, "err"));
})();
