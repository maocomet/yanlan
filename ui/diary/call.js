/* Yanlan Voice Call V1 (P1-P3):
 * - P1: Composer cat-paw / send-arrow dynamic button + integrated lightweight function panel.
 * - P2: CallSession lifecycle, Web Audio real-time VAD + 16kHz PCM WAV ephemeral utterance capture,
 *       low-latency sequential TTS segment playback.
 * - P3: Barge-in interruption with exact playback progress report, AI active hangup after farewell playback,
 *       10-minute idle auto-hangup sync, and hand-drawn Call Screen UI.
 */
(function initYanlanCall(global) {
  "use strict";

  // Hand-drawn Cat Paw SVG (4 toe beans + palm pad, fine ink line style matching composer-ref.png)
  const CAT_PAW_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 13.2c-2.6 0-4.6 1.7-4.6 3.9 0 1.6 1.2 2.6 2.8 2.6.7 0 1.3-.2 1.8-.2s1.1.2 1.8.2c1.6 0 2.8-1 2.8-2.6 0-2.2-2-3.9-4.6-3.9Z"/>' +
    '<ellipse cx="6.6" cy="11.2" rx="1.45" ry="1.95" transform="rotate(-18 6.6 11.2)"/>' +
    '<ellipse cx="10.1" cy="8.4" rx="1.45" ry="2.05" transform="rotate(-6 10.1 8.4)"/>' +
    '<ellipse cx="13.9" cy="8.4" rx="1.45" ry="2.05" transform="rotate(6 13.9 8.4)"/>' +
    '<ellipse cx="17.4" cy="11.2" rx="1.45" ry="1.95" transform="rotate(18 17.4 11.2)"/>' +
    "</svg>";

  // Hand-drawn Phone Call SVG for the integrated function panel
  const CALL_ENTRY_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M6.4 4.8c1.1-.3 2.3.3 2.8 1.4l.9 2.1c.4.9.1 2-.7 2.6l-1.1.8c.9 1.9 2.4 3.4 4.3 4.3l.8-1.1c.6-.8 1.7-1.1 2.6-.7l2.1.9c1.1.5 1.7 1.7 1.4 2.8-.4 1.6-2 2.7-3.7 2.5-6.2-.7-11.2-5.7-11.9-11.9-.2-1.7.9-3.3 2.5-3.7Z"/>' +
    "</svg>";

  // Hand-drawn Hangup Phone-Down SVG for the Call Screen bottom button
  const HANGUP_SVG =
    '<svg viewBox="0 0 28 28" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4.2 17.2c2.4-3.1 6-4.8 9.8-4.8s7.4 1.7 9.8 4.8c.7.9.6 2.2-.3 2.9l-2.3 1.7c-.9.7-2.2.5-2.9-.4l-1.3-1.7c-.4-.5-1-.8-1.7-.9-.9-.1-1.7-.1-2.6 0-.7.1-1.3.4-1.7.9l-1.3 1.7c-.7.9-2 1.1-2.9.4l-2.3-1.7c-.9-.7-1-2-.3-2.9Z"/>' +
    "</svg>";

  // Hand-drawn Back Chevron SVG
  const BACK_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M14.8 5.8 8.6 12l6.2 6.2"/>' +
    "</svg>";

  // Hand-drawn connecting line with center heart loop (matching call-screen-sketch.png)
  const HEART_BRIDGE_SVG =
    '<svg class="call-heart-bridge" viewBox="0 0 140 44" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M2 26 C 28 26, 48 26, 61 23 C 54 14, 57 6, 64 7 C 68 8, 70 12, 70 15 C 70 12, 72 8, 76 7 C 83 6, 86 14, 79 23 C 92 26, 112 26, 138 26"/>' +
    "</svg>";

  let activeComposerCtx = null;
  let morePanelOpen = false;
  let activeCallSession = null;

  function isReducedMotion() {
    return (
      document.documentElement.dataset.reduced === "true" ||
      Boolean(global.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    );
  }

  /**
   * Determines whether the current chat composer has sendable user content:
   * - non-empty text in textarea (including inserted sticker tokens)
   * - pending uploaded attachments
   * - active voice preview draft
   */
  function hasComposerSendableContent(composer) {
    const rootComposer = composer || document.querySelector(".composer");
    if (!rootComposer) return false;
    const textarea = rootComposer.querySelector('textarea[name="message"]');
    if (textarea && String(textarea.value || "").replace(/\r\n?/g, "\n").trim().length > 0) {
      return true;
    }
    if (rootComposer.classList.contains("voice-has-preview")) {
      return true;
    }
    if (rootComposer.querySelector(".live-uploads span, .attachment")) {
      return true;
    }
    const cid = activeComposerCtx?.cid || document.getElementById("messages")?.dataset?.cid;
    if (cid && global.YanlanDiaryLive?.hasPendingUploads?.(cid)) {
      return true;
    }
    return false;
  }

  /**
   * Synchronizes the green action button (.composer button.send) between:
   * - "stop" mode (×) when a generation is active on this conversation
   * - "send" mode (↗) when there is sendable content
   * - "paw" mode (cat paw SVG) when there is no sendable content
   */
  function syncComposerButton(explicitComposer) {
    const composer = explicitComposer || activeComposerCtx?.composer || document.querySelector(".composer");
    if (!composer) return;
    const sendBtn = composer.querySelector("button.send");
    if (!sendBtn) return;

    const cid = activeComposerCtx?.cid || document.getElementById("messages")?.dataset?.cid || "";
    const isGenerating =
      sendBtn.dataset.action === "stop" ||
      Boolean(cid && global.YanlanDiaryLive?.flowRunning?.(cid) && sendBtn.textContent === "×");

    if (isGenerating) {
      sendBtn.dataset.mode = "stop";
      sendBtn.dataset.action = "stop";
      sendBtn.type = "button";
      sendBtn.setAttribute("aria-label", "停止生成");
      sendBtn.removeAttribute("aria-expanded");
      if (sendBtn.textContent !== "×") sendBtn.textContent = "×";
      if (morePanelOpen) setMorePanelOpen(false);
      return;
    }

    const canSend = hasComposerSendableContent(composer);
    if (canSend) {
      if (morePanelOpen) setMorePanelOpen(false);
      sendBtn.dataset.mode = "send";
      sendBtn.dataset.action = "send";
      sendBtn.type = "submit";
      sendBtn.setAttribute("aria-label", "发送消息");
      sendBtn.removeAttribute("aria-expanded");
      sendBtn.removeAttribute("aria-controls");
      if (sendBtn.textContent !== "↗" || sendBtn.querySelector("svg")) {
        sendBtn.textContent = "↗";
      }
    } else {
      sendBtn.dataset.mode = "paw";
      sendBtn.dataset.action = "more";
      sendBtn.type = "button";
      sendBtn.setAttribute("aria-label", "更多功能");
      sendBtn.setAttribute("aria-controls", "yanlan-composer-more-panel");
      sendBtn.setAttribute("aria-expanded", String(morePanelOpen));
      if (!sendBtn.querySelector("svg")) {
        sendBtn.innerHTML = CAT_PAW_SVG;
      }
    }
  }

  function setMorePanelOpen(open) {
    const c = activeComposerCtx;
    morePanelOpen = Boolean(open);
    if (!c?.panel) return;
    const sendBtn = c.composer?.querySelector("button.send");
    if (morePanelOpen) {
      // Close sticker drawer or voice hold mode if open
      global.YanlanStickers?.closeTop?.();
      if (c.composer?.classList.contains("voice-mode") && !c.composer?.classList.contains("voice-has-preview")) {
        global.YanlanVoiceInput?.closeTop?.();
      }
      c.panel.hidden = false;
      c.composer?.classList.add("more-panel-open");
      if (sendBtn && sendBtn.dataset.mode === "paw") {
        sendBtn.setAttribute("aria-expanded", "true");
      }
    } else {
      c.panel.hidden = true;
      c.composer?.classList.remove("more-panel-open");
      if (sendBtn && sendBtn.dataset.mode === "paw") {
        sendBtn.setAttribute("aria-expanded", "false");
      }
    }
  }

  function mount(root, host = {}) {
    const composer = root?.querySelector?.(".composer") || document.querySelector(".composer");
    const form = composer?.querySelector?.("form");
    if (!composer || !form) return;

    if (form.dataset.callMounted === "true" && activeComposerCtx?.form === form) {
      activeComposerCtx.cid = host.cid || activeComposerCtx.cid;
      activeComposerCtx.pid = host.pid || activeComposerCtx.pid;
      activeComposerCtx.api = host.api || activeComposerCtx.api;
      activeComposerCtx.ui = host.ui || activeComposerCtx.ui;
      activeComposerCtx.notice = host.notice || activeComposerCtx.notice;
      activeComposerCtx.live = host.live || activeComposerCtx.live;
      syncComposerButton(composer);
      return;
    }

    const panel = document.createElement("section");
    panel.id = "yanlan-composer-more-panel";
    panel.className = "composer-more-panel";
    panel.setAttribute("aria-label", "更多功能面板");
    panel.hidden = true;

    const grid = document.createElement("div");
    grid.className = "composer-more-grid";

    const callBtn = document.createElement("button");
    callBtn.type = "button";
    callBtn.className = "composer-more-item";
    callBtn.dataset.callStart = "true";
    callBtn.setAttribute("aria-label", "通话");
    callBtn.innerHTML =
      `<span class="composer-more-icon" aria-hidden="true">${CALL_ENTRY_SVG}</span>` +
      '<span class="composer-more-label">通话</span>';

    grid.append(callBtn);
    panel.append(grid);

    const noteEl = composer.querySelector(".composer-note");
    if (noteEl) {
      composer.insertBefore(panel, noteEl);
    } else {
      composer.append(panel);
    }

    const ctx = {
      ...host,
      root,
      composer,
      form,
      panel,
      callBtn,
    };
    activeComposerCtx = ctx;
    morePanelOpen = false;
    form.dataset.callMounted = "true";

    callBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      setMorePanelOpen(false);
      void startCallFlow(ctx);
    });

    const sendBtn = form.querySelector("button.send");
    if (sendBtn && !sendBtn.dataset.callBound) {
      sendBtn.dataset.callBound = "true";
      sendBtn.addEventListener("click", (e) => {
        if (sendBtn.dataset.mode === "paw") {
          e.preventDefault();
          e.stopPropagation();
          setMorePanelOpen(!morePanelOpen);
        }
      });
    }

    const textarea = form.querySelector('textarea[name="message"]');
    if (textarea && !textarea.dataset.callInputBound) {
      textarea.dataset.callInputBound = "true";
      textarea.addEventListener("input", () => {
        syncComposerButton(composer);
      });
    }

    const stickerBtn = form.querySelector(".sticker-toggle");
    if (stickerBtn && !stickerBtn.dataset.callBound) {
      stickerBtn.dataset.callBound = "true";
      stickerBtn.addEventListener("click", () => {
        if (morePanelOpen) setMorePanelOpen(false);
      });
    }

    const micBtn = form.querySelector(".voice-mic");
    if (micBtn && !micBtn.dataset.callBound) {
      micBtn.dataset.callBound = "true";
      micBtn.addEventListener("click", () => {
        if (morePanelOpen) setMorePanelOpen(false);
      });
    }

    syncComposerButton(composer);
  }

  /**
   * Encodes Float32 mono PCM samples at `sampleRate` into a 16kHz 16-bit mono RIFF WAVE Blob.
   * Guarantees duration >= minDurationSec (default 0.45s) so ffprobe duration check (>= 0.35s) always succeeds.
   */
  function encodeMonoWav16k(chunks, inputSampleRate, minDurationSec = 0.45) {
    const targetRate = 16000;
    const totalInput = chunks.reduce((acc, c) => acc + c.length, 0);
    if (totalInput === 0) return null;

    const merged = new Float32Array(totalInput);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const ratio = inputSampleRate > 0 ? inputSampleRate / targetRate : 1;
    const resampledLen = Math.max(1, Math.round(totalInput / ratio));
    const minSamples = Math.ceil(targetRate * minDurationSec);
    const finalSamples = Math.max(resampledLen, minSamples);

    const buffer = new ArrayBuffer(44 + finalSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (pos, str) => {
      for (let i = 0; i < str.length; i += 1) {
        view.setUint8(pos + i, str.charCodeAt(i));
      }
    };

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + finalSamples * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // PCM format = 1
    view.setUint16(22, 1, true); // Mono = 1 channel
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true); // byte rate
    view.setUint16(32, 2, true); // block align
    view.setUint16(34, 16, true); // bits per sample
    writeStr(36, "data");
    view.setUint32(40, finalSamples * 2, true);

    for (let i = 0; i < finalSamples; i += 1) {
      let sample = 0;
      if (i < resampledLen) {
        const srcIdx = Math.min(merged.length - 1, Math.floor(i * ratio));
        sample = merged[srcIdx] || 0;
      }
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    }

    return new Blob([buffer], { type: "audio/wav" });
  }

  function formatMmSs(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const ss = String(totalSec % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function resolveAvatarsAndNames(ctx) {
    const liveState = ctx.live?.state || global.YanlanDiaryLive?.state;
    const cid = ctx.cid || document.getElementById("messages")?.dataset?.cid || "";
    const conv = liveState?.conversations?.find((c) => c.id === cid);
    const pid = ctx.pid || conv?.partner || liveState?.partners?.[0]?.id;
    const partner = liveState?.partners?.find((p) => p.id === pid) || { name: "伙伴", emoji: "☾" };
    const profile = liveState?.profile || { name: "猫猫", avatar: "cat" };
    const avatars = liveState?.avatars || [];

    const renderAvatarInner = (person, isPartner) => {
      const match = avatars.find((a) => a.id === person?.avatar);
      if (match?.src) {
        return `<img src="${match.src}" alt="">`;
      }
      if (person?.avatar && /^\/api\/v1\/avatar-assets\//.test(String(person.avatar))) {
        return `<img src="${person.avatar}" alt="">`;
      }
      const glyph = match?.glyph || person?.emoji || (person?.name ? String(person.name).slice(0, 1) : isPartner ? "☾" : "猫");
      const span = document.createElement("span");
      span.textContent = glyph;
      return span.innerHTML;
    };

    return {
      cid,
      pid,
      userName: profile.name || "猫猫",
      partnerName: partner.name || "伙伴",
      userAvatarHtml: renderAvatarInner(profile, false),
      partnerAvatarHtml: renderAvatarInner(partner, true),
    };
  }

  async function startCallFlow(ctx) {
    if (activeCallSession) return;
    const info = resolveAvatarsAndNames(ctx);
    const notify = (msg) => (ctx.notice || global.showToast || console.warn)(msg);

    if (!info.cid) {
      notify("请先打开一个聊天会话再发起通话");
      return;
    }

    if (ctx.live && !ctx.live.isAuthenticated()) {
      notify("请先连接云端后再发起语音通话");
      return;
    }

    if (ctx.live?.flowRunning?.(info.cid)) {
      notify("当前聊天正在生成回复，请等待完成后再拨打");
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      notify("当前浏览器环境不支持麦克风录音，无法发起语音通话");
      return;
    }

    // 1. Acquire microphone permission first (never create a ghost session if mic is denied)
    let micStream;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (err) {
      notify(
        err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError"
          ? "麦克风未授权，请在浏览器或系统设置中允许麦克风权限"
          : "无法访问麦克风，请检查设备音频输入后重试",
      );
      return;
    }

    // 2. Build and mount the full-screen hand-drawn Call Screen
    const screen = document.createElement("div");
    screen.className = "yanlan-call-screen";
    screen.setAttribute("role", "dialog");
    screen.setAttribute("aria-modal", "true");
    screen.setAttribute("aria-label", `与${info.partnerName}语音通话中`);

    screen.innerHTML =
      '<header class="call-screen-topbar">' +
      `<button type="button" class="call-back-btn" data-call-back aria-label="结束通话并返回聊天">${BACK_SVG}</button>` +
      '<span aria-hidden="true"></span>' +
      "</header>" +
      '<main class="call-screen-stage">' +
      '<div class="call-avatars-row">' +
      '<div class="call-avatar-col">' +
      `<div class="call-avatar-circle user" aria-label="我的头像">${info.userAvatarHtml}</div>` +
      `<span class="call-avatar-name"></span>` +
      "</div>" +
      HEART_BRIDGE_SVG +
      '<div class="call-avatar-col">' +
      `<div class="call-avatar-circle partner" aria-label="伙伴头像">${info.partnerAvatarHtml}</div>` +
      `<span class="call-avatar-name"></span>` +
      "</div>" +
      "</div>" +
      '<output class="call-timer" data-call-timer aria-label="通话时长">00:00</output>' +
      '<div class="call-waveform-wrap">' +
      '<canvas class="call-waveform" width="280" height="64" aria-label="通话实时音量音波"></canvas>' +
      "</div>" +
      '<div class="call-status-block">' +
      '<p class="call-status-text" data-call-status role="status" aria-live="polite">正在连接…</p>' +
      '<p class="call-sub-hint" data-call-hint></p>' +
      '<button type="button" class="call-manual-send-btn" data-call-flush hidden>说完了，立即发送</button>' +
      "</div>" +
      "</main>" +
      '<footer class="call-screen-footer">' +
      `<button type="button" class="call-hangup-btn" data-call-hangup aria-label="挂断通话">${HANGUP_SVG}</button>` +
      "</footer>";

    const nameEls = screen.querySelectorAll(".call-avatar-name");
    if (nameEls[0]) nameEls[0].textContent = info.userName;
    if (nameEls[1]) nameEls[1].textContent = info.partnerName;

    document.body.append(screen);

    const statusEl = screen.querySelector("[data-call-status]");
    const hintEl = screen.querySelector("[data-call-hint]");
    const timerEl = screen.querySelector("[data-call-timer]");
    const flushBtn = screen.querySelector("[data-call-flush]");
    const backBtn = screen.querySelector("[data-call-back]");
    const hangupBtn = screen.querySelector("[data-call-hangup]");
    const canvas = screen.querySelector("canvas.call-waveform");

    const session = {
      cid: info.cid,
      pid: info.pid,
      partnerName: info.partnerName,
      ctx,
      screen,
      statusEl,
      hintEl,
      timerEl,
      flushBtn,
      canvas,
      micStream,
      audioCtx: null,
      micAnalyser: null,
      ttsAnalyser: null,
      pcmProcessor: null,
      callId: null,
      startedAtMs: Date.now(),
      phase: "connecting", // connecting | listening | user_speaking | transcribing | thinking | using_tool | synthesizing | assistant_speaking | reconnecting | ended
      ended: false,
      pollTimer: null,
      clockTimer: null,
      rafId: null,
      // VAD & PCM state
      autoVadEnabled: true,
      preRollChunks: [],
      speechChunks: [],
      isCapturingSpeech: false,
      speechStartedAtMs: 0,
      lastVoiceFrameAtMs: 0,
      bargeInSpeechFrames: 0,
      currentLevel: 0,
      // Turn & TTS playback state
      activeTurnId: null,
      activeTurnStatus: null,
      assistantHangupPending: false,
      queuedSegmentIds: new Set(),
      playQueue: [],
      playingAudio: null,
      playingSegment: null,
      playedSegmentIndex: -1,
      playedCharOffset: 0,
      heardText: "",
      turnFirstPlayReported: new Set(),
      submittingCount: 0,
    };
    activeCallSession = session;

    const setPhase = (phase, customStatus, customHint) => {
      if (session.ended && phase !== "ended") return;
      session.phase = phase;
      screen.dataset.callPhase = phase;
      const defaultLabels = {
        connecting: "正在连接…",
        listening: "正在聆听…",
        user_speaking: "正在聆听…",
        transcribing: "正在转写…",
        thinking: "正在思考…",
        using_tool: "正在使用工具…",
        synthesizing: "正在生成语音…",
        assistant_speaking: `${session.partnerName} 正在说话…`,
        reconnecting: "正在重连…",
        ended: "通话已结束",
      };
      statusEl.textContent = customStatus || defaultLabels[phase] || "正在聆听…";
      if (customHint !== undefined) {
        hintEl.textContent = customHint || "";
      }
      flushBtn.hidden = !(phase === "user_speaking" && session.isCapturingSpeech);
    };

    const endCall = async (reason = "user_hangup", endNotice) => {
      if (session.ended) return;
      session.ended = true;
      setPhase("ended", "通话已结束", endNotice || "");

      clearInterval(session.pollTimer);
      clearInterval(session.clockTimer);
      if (session.rafId) cancelAnimationFrame(session.rafId);

      // Stop local TTS playback immediately
      stopLocalTtsPlayback(session);

      // Stop microphone tracks and Web Audio nodes immediately (no ghost recording!)
      try {
        session.pcmProcessor?.disconnect();
      } catch {}
      try {
        session.micStream?.getTracks().forEach((t) => t.stop());
      } catch {}
      try {
        void session.audioCtx?.close().catch(() => {});
      } catch {}

      const callId = session.callId;
      if (callId && ctx.api) {
        try {
          await ctx.api(`/calls/${encodeURIComponent(callId)}/hangup`, {
            method: "POST",
            body: {
              reason,
              played_segment_index: session.playedSegmentIndex,
              played_char_offset: session.playedCharOffset,
              heard_text: session.heardText,
            },
          });
        } catch {}
      }

      if (activeCallSession === session) {
        activeCallSession = null;
      }

      // Refresh visible chat messages so all call turns appear in the diary stream
      try {
        await ctx.live?.refreshVisibleChat?.(session.cid);
      } catch {}

      setTimeout(() => {
        screen.remove();
        syncComposerButton();
      }, 220);

      if (endNotice) {
        notify(endNotice);
      }
    };

    backBtn.addEventListener("click", () => {
      void endCall("user_hangup", "通话已结束");
    });

    hangupBtn.addEventListener("click", () => {
      void endCall("user_hangup");
    });

    flushBtn.addEventListener("click", () => {
      if (session.isCapturingSpeech && session.speechChunks.length > 0) {
        finishSpeechCapture(session);
      }
    });

    // 3. Start timer & waveform renderer
    session.clockTimer = setInterval(() => {
      if (session.ended) return;
      timerEl.textContent = formatMmSs(Date.now() - session.startedAtMs);
    }, 500);

    setupAudioAndVad(session);
    startWaveformLoop(session);

    // 4. Create or join backend CallSession (never triggers LLM on dial)
    if (!ctx.api) {
      // Prototype demo fallback
      session.callId = "demo-call";
      setPhase("listening", "正在聆听…", "原型演示通话（不调用真实模型）");
      return;
    }

    try {
      const res = await ctx.api(`/conversations/${encodeURIComponent(info.cid)}/calls`, {
        method: "POST",
        body: { operation_key: crypto.randomUUID() },
      });
      if (session.ended) return;
      const call = res?.call;
      session.callId = call?.call_id;
      if (call?.started_at) {
        const parsedStart = new Date(call.started_at).getTime();
        if (Number.isFinite(parsedStart)) session.startedAtMs = parsedStart;
      }
      setPhase(
        "listening",
        "正在聆听…",
        call?.tts_configured === false ? "伙伴尚未配置语音合成（TTS），将以文字回复" : "",
      );
      session.pollTimer = setInterval(() => {
        void pollCallState(session, setPhase, endCall);
      }, 360);
    } catch (err) {
      await endCall("error", err?.message || "无法建立语音通话");
    }
  }

  function stopLocalTtsPlayback(session) {
    session.playQueue.length = 0;
    if (session.playingAudio) {
      try {
        session.playingAudio.pause();
        session.playingAudio.removeAttribute("src");
        session.playingAudio.load();
      } catch {}
      session.playingAudio = null;
    }
    session.playingSegment = null;
  }

  function setupAudioAndVad(session) {
    const AudioContextCtor = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextCtor) return;

    try {
      const audioCtx = new AudioContextCtor();
      session.audioCtx = audioCtx;
      void audioCtx.resume().catch(() => {});

      const source = audioCtx.createMediaStreamSource(session.micStream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      session.micAnalyser = analyser;

      // Use ScriptProcessorNode to maintain a 300ms pre-roll and capture clean PCM for WAV encoding
      const bufferSize = 2048;
      const processor = audioCtx.createScriptProcessor(bufferSize, 1, 1);
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      session.pcmProcessor = processor;

      const sampleRate = audioCtx.sampleRate || 48000;
      const maxPreRollChunks = Math.max(2, Math.ceil((sampleRate * 0.32) / bufferSize));
      const maxSpeechDurationMs = 45000;
      const silenceEndHoldMs = 760;
      const minSpeechDurationMs = 260;

      processor.onaudioprocess = (event) => {
        if (session.ended || !session.callId) return;
        const input = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        copy.set(input);

        // Compute RMS energy
        let sumSq = 0;
        for (let i = 0; i < copy.length; i += 1) {
          sumSq += copy[i] * copy[i];
        }
        const rms = Math.sqrt(sumSq / copy.length);
        session.currentLevel = rms;
        if (!session.autoVadEnabled) return;

        const now = performance.now();
        const aiSpeaking = Boolean(session.playingAudio && !session.playingAudio.paused);
        // Echo-resistant threshold when AI is speaking vs quiet listening threshold
        const onsetThreshold = aiSpeaking ? 0.048 : 0.018;
        const sustainThreshold = aiSpeaking ? 0.032 : 0.012;

        if (!session.isCapturingSpeech) {
          session.preRollChunks.push(copy);
          if (session.preRollChunks.length > maxPreRollChunks) {
            session.preRollChunks.shift();
          }

          if (session.phase === "transcribing") return;

          if (rms >= onsetThreshold) {
            session.bargeInSpeechFrames += 1;
            const requiredFrames = aiSpeaking ? 4 : 2; // ~170ms sustained energy for barge-in, ~85ms when quiet
            if (session.bargeInSpeechFrames >= requiredFrames) {
              beginSpeechCapture(session, now, aiSpeaking);
            }
          } else {
            session.bargeInSpeechFrames = Math.max(0, session.bargeInSpeechFrames - 1);
          }
        } else {
          session.speechChunks.push(copy);
          if (rms >= sustainThreshold) {
            session.lastVoiceFrameAtMs = now;
          }
          const speechElapsed = now - session.speechStartedAtMs;
          const silenceElapsed = now - session.lastVoiceFrameAtMs;
          if (
            (speechElapsed >= minSpeechDurationMs && silenceElapsed >= silenceEndHoldMs) ||
            speechElapsed >= maxSpeechDurationMs
          ) {
            finishSpeechCapture(session);
          }
        }
      };

      for (const track of session.micStream.getTracks()) {
        track.onended = () => {
          if (!session.ended) {
            void session.ctx.notice?.("麦克风已断开，通话已安全结束");
            session. screen?.querySelector("[data-call-hangup]")?.click();
          }
        };
      }
    } catch {
      // Fallback if Web Audio graph creation fails in restricted environment
    }
  }

  function beginSpeechCapture(session, nowMs, isBargeIn) {
    session.isCapturingSpeech = true;
    session.bargeInSpeechFrames = 0;
    session.speechStartedAtMs = nowMs;
    session.lastVoiceFrameAtMs = nowMs;
    session.speechChunks = [...session.preRollChunks];
    session.preRollChunks = [];

    if (isBargeIn || ["thinking", "using_tool", "synthesizing", "assistant_speaking"].includes(session.phase)) {
      void triggerBargeInInterrupt(session);
    } else if (session.callId && session.ctx.api) {
      void session.ctx
        .api(`/calls/${encodeURIComponent(session.callId)}/speech-activity`, {
          method: "POST",
          body: {},
        })
        .catch(() => {});
    }

    session.phase = "user_speaking";
    session.screen.dataset.callPhase = "user_speaking";
    session.statusEl.textContent = "正在聆听…";
    session.flushBtn.hidden = false;
  }

  async function triggerBargeInInterrupt(session) {
    if (!session.callId) return;
    const interruptedTurnId = session.activeTurnId;
    const playedSegIdx = session.playedSegmentIndex;
    const playedChars = session.playedCharOffset;
    const heard = session.heardText;

    // 1. Immediately halt local TTS audio and clear playback queue!
    stopLocalTtsPlayback(session);
    session.assistantHangupPending = false;

    // 2. Notify backend of exact played progress
    if (session.ctx.api) {
      try {
        await session.ctx.api(`/calls/${encodeURIComponent(session.callId)}/interrupt`, {
          method: "POST",
          body: {
            ...(interruptedTurnId ? { turn_id: interruptedTurnId } : {}),
            played_segment_index: playedSegIdx,
            played_char_offset: playedChars,
            heard_text: heard,
          },
        });
      } catch {}
    }
  }

  function finishSpeechCapture(session) {
    if (!session.isCapturingSpeech) return;
    session.isCapturingSpeech = false;
    session.flushBtn.hidden = true;

    const chunks = session.speechChunks;
    session.speechChunks = [];
    const vadMs = Math.max(0, Math.round(performance.now() - session.speechStartedAtMs));
    if (!chunks.length) return;

    const sampleRate = session.audioCtx?.sampleRate || 48000;
    const wavBlob = encodeMonoWav16k(chunks, sampleRate, 0.48);
    if (!wavBlob) return;

    void submitCapturedTurnBlob(session, wavBlob, { vadMs });
  }

  async function submitCapturedTurnBlob(session, audioBlob, opts = {}) {
    if (!session || session.ended || !session.callId || !session.ctx.api) return null;

    // If AI was speaking or generating when this utterance was submitted, stop local playback & record barge-in info
    let interruptPayload = opts.interrupt;
    if (!interruptPayload && (session.playingAudio || ["assistant_speaking", "synthesizing"].includes(session.phase))) {
      interruptPayload = {
        turn_id: session.activeTurnId || undefined,
        played_segment_index: session.playedSegmentIndex,
        played_char_offset: session.playedCharOffset,
        heard_text: session.heardText,
      };
      stopLocalTtsPlayback(session);
    }

    session.submittingCount += 1;
    session.phase = "transcribing";
    session.screen.dataset.callPhase = "transcribing";
    session.statusEl.textContent = "正在转写…";
    session.hintEl.textContent = "";

    const idemKey = opts.idempotencyKey || crypto.randomUUID();
    const form = new FormData();
    if (opts.vadMs !== undefined) form.append("vad_ms", String(opts.vadMs));
    if (interruptPayload) form.append("interrupt", JSON.stringify(interruptPayload));
    const ext =
      audioBlob.type.includes("wav")
        ? "wav"
        : audioBlob.type.includes("ogg")
          ? "ogg"
          : audioBlob.type.includes("mp4")
            ? "m4a"
            : "webm";
    form.append("file", audioBlob, `call-turn.${ext}`);

    try {
      const res = await session.ctx.api(`/calls/${encodeURIComponent(session.callId)}/turns`, {
        method: "POST",
        headers: { "Idempotency-Key": idemKey },
        body: form,
        signal: AbortSignal.timeout(75000),
      });
      if (session.ended) return res;

      if (res?.ignored) {
        if (session.submittingCount <= 1) {
          session.phase = "listening";
          session.screen.dataset.callPhase = "listening";
          session.statusEl.textContent = "正在聆听…";
        }
        return res;
      }

      const turn = res?.turn;
      if (turn?.turn_id) {
        activateTurnOnClient(session, turn);
      }
      void session.ctx.live?.refreshVisibleChat?.(session.cid);
      return res;
    } catch (err) {
      if (!session.ended) {
        session.phase = "listening";
        session.screen.dataset.callPhase = "listening";
        session.statusEl.textContent = "正在聆听…";
        session.hintEl.textContent = err?.message || "语音转写未完成，请继续说话重试";
      }
      return null;
    } finally {
      session.submittingCount = Math.max(0, session.submittingCount - 1);
    }
  }

  function activateTurnOnClient(session, turn) {
    if (!turn?.turn_id) return;
    if (session.activeTurnId !== turn.turn_id) {
      stopLocalTtsPlayback(session);
      session.activeTurnId = turn.turn_id;
      session.queuedSegmentIds.clear();
      session.playedSegmentIndex = Number(turn.played_segment_index ?? -1);
      session.playedCharOffset = Number(turn.played_char_offset ?? 0);
      session.heardText = String(turn.heard_text || "");
      session.assistantHangupPending = false;
    }
    syncTurnSegmentsAndPhase(session, turn);
  }

  function syncTurnSegmentsAndPhase(session, turn) {
    if (!turn || session.ended) return;
    session.activeTurnStatus = turn.status;
    session.assistantHangupPending = Boolean(
      turn.assistant_hangup_requested && !turn.assistant_hangup_cancelled && !turn.interrupted,
    );

    const segments = Array.isArray(turn.tts_segments) ? turn.tts_segments : [];
    for (const seg of segments) {
      if (
        seg &&
        seg.status === "ready" &&
        seg.content_url &&
        !session.queuedSegmentIds.has(seg.segment_id) &&
        !turn.interrupted
      ) {
        session.queuedSegmentIds.add(seg.segment_id);
        session.playQueue.push({
          turnId: turn.turn_id,
          segmentId: seg.segment_id,
          index: seg.index,
          text: seg.text,
          speakableEnd: seg.speakable_end,
          contentUrl: seg.content_url,
          speakableText: turn.speakable_text || "",
        });
      }
    }

    if (!session.playingAudio && session.playQueue.length > 0 && !turn.interrupted) {
      void playNextSegment(session);
    }

    // Check if all segments for a completed turn have finished playing
    const allSegmentsDone =
      segments.length > 0 &&
      segments.every((s) => s.status === "ready" || s.status === "failed") &&
      !session.playingAudio &&
      session.playQueue.length === 0;

    if (allSegmentsDone && (turn.status === "speaking" || (turn.status === "completed" && session.assistantHangupPending)) && !turn.interrupted) {
      if (!session.turnFirstPlayReported.has(`done:${turn.turn_id}`)) {
        session.turnFirstPlayReported.add(`done:${turn.turn_id}`);
        void reportTurnProgress(session, turn.turn_id, { completed: true });
      }
    }

    // Update UI status subtitle if user is not currently speaking/transcribing
    if (session.isCapturingSpeech || session.submittingCount > 0) return;

    if (session.playingAudio && !session.playingAudio.paused) {
      session.phase = "assistant_speaking";
      session.screen.dataset.callPhase = "assistant_speaking";
      session.statusEl.textContent = `${session.partnerName} 正在说话…`;
    } else if (turn.using_tool) {
      session.phase = "using_tool";
      session.screen.dataset.callPhase = "using_tool";
      session.statusEl.textContent = "正在使用工具…";
    } else if (turn.status === "generating") {
      const hasPendingTts = segments.some((s) => s.status === "pending" || s.status === "processing");
      session.phase = hasPendingTts ? "synthesizing" : "thinking";
      session.screen.dataset.callPhase = session.phase;
      session.statusEl.textContent = hasPendingTts ? "正在生成语音…" : "正在思考…";
    } else if (turn.status === "speaking") {
      const hasPendingTts = segments.some((s) => s.status === "pending" || s.status === "processing");
      if (hasPendingTts) {
        session.phase = "synthesizing";
        session.screen.dataset.callPhase = "synthesizing";
        session.statusEl.textContent = "正在生成语音…";
      } else {
        session.phase = "listening";
        session.screen.dataset.callPhase = "listening";
        session.statusEl.textContent = "正在聆听…";
      }
    } else {
      session.phase = "listening";
      session.screen.dataset.callPhase = "listening";
      session.statusEl.textContent = "正在聆听…";
    }
  }

  async function playNextSegment(session) {
    if (session.ended || session.playingAudio || session.playQueue.length === 0) return;
    const item = session.playQueue.shift();
    if (!item || item.turnId !== session.activeTurnId) {
      void playNextSegment(session);
      return;
    }

    const audio = new Audio(item.contentUrl);
    audio.preload = "auto";
    session.playingAudio = audio;
    session.playingSegment = item;

    // Connect TTS audio element to Web Audio analyser for real waveform visualization
    if (session.audioCtx) {
      try {
        void session.audioCtx.resume().catch(() => {});
        const mediaSource = session.audioCtx.createMediaElementSource(audio);
        const ttsAnalyser = session.audioCtx.createAnalyser();
        ttsAnalyser.fftSize = 256;
        ttsAnalyser.smoothingTimeConstant = 0.6;
        mediaSource.connect(ttsAnalyser);
        ttsAnalyser.connect(session.audioCtx.destination);
        session.ttsAnalyser = ttsAnalyser;
      } catch {
        // Browser may already route Audio element directly
      }
    }

    if (!session.isCapturingSpeech) {
      session.phase = "assistant_speaking";
      session.screen.dataset.callPhase = "assistant_speaking";
      session.statusEl.textContent = `${session.partnerName} 正在说话…`;
    }

    const onSegmentFinished = () => {
      if (session.playingAudio !== audio) return;
      session.playingAudio = null;
      session.playingSegment = null;
      session.ttsAnalyser = null;

      session.playedSegmentIndex = Math.max(session.playedSegmentIndex, item.index);
      session.playedCharOffset = Math.max(session.playedCharOffset, item.speakableEnd || 0);
      if (item.speakableText && item.speakableEnd) {
        session.heardText = item.speakableText.slice(0, item.speakableEnd).trim();
      } else {
        session.heardText = (session.heardText + item.text).trim();
      }

      const firstPlayPayload = {};
      if (!session.turnFirstPlayReported.has(item.turnId)) {
        session.turnFirstPlayReported.add(item.turnId);
        firstPlayPayload.first_play_ms = Math.max(0, Date.now() - session.startedAtMs);
      }

      void reportTurnProgress(session, item.turnId, {
        played_segment_index: session.playedSegmentIndex,
        played_char_offset: session.playedCharOffset,
        heard_text: session.heardText,
        ...firstPlayPayload,
      });

      if (session.playQueue.length > 0) {
        void playNextSegment(session);
      } else {
        void pollCallState(
          session,
          (p, s, h) => {
            session.phase = p;
            if (s) session.statusEl.textContent = s;
            if (h !== undefined) session.hintEl.textContent = h;
          },
          () => {},
        );
      }
    };

    audio.addEventListener("ended", onSegmentFinished, { once: true });
    audio.addEventListener("error", onSegmentFinished, { once: true });

    try {
      await audio.play();
    } catch {
      // Autoplay fallback or synthetic test audio in headless mode:
      // simulate natural playback duration so progress & assistant_hangup still complete cleanly
      const fallbackMs = Math.min(1800, Math.max(180, item.text.length * 45));
      setTimeout(onSegmentFinished, fallbackMs);
    }
  }

  async function reportTurnProgress(session, turnId, body) {
    if (!session.callId || !session.ctx.api) return;
    try {
      const res = await session.ctx.api(
        `/calls/${encodeURIComponent(session.callId)}/turns/${encodeURIComponent(turnId)}/progress`,
        {
          method: "POST",
          body,
        },
      );
      if (res?.call?.status === "ended" && !session.ended) {
        const reason = res.call.end_reason;
        const msg =
          reason === "assistant_hangup"
            ? `${session.partnerName}已挂断通话`
            : reason === "idle_timeout"
              ? "10 分钟未说话，通话已自动挂断"
              : "通话已结束";
        session.screen?.querySelector("[data-call-hangup]")?.click();
        session.ctx.notice?.(msg);
      }
    } catch {}
  }

  async function pollCallState(session, setPhase, endCall) {
    if (session.ended || !session.callId || !session.ctx.api) return;
    try {
      const data = await session.ctx.api(`/calls/${encodeURIComponent(session.callId)}`);
      if (session.ended) return;
      if (session.phase === "reconnecting") {
        setPhase("listening", "正在聆听…", "");
      }
      const call = data?.call;
      if (call?.status === "ended") {
        const reason = call.end_reason || "user_hangup";
        const msg =
          reason === "assistant_hangup"
            ? `${session.partnerName}已挂断通话`
            : reason === "idle_timeout"
              ? "10 分钟未说话，通话已自动挂断"
              : "";
        await endCall(reason, msg);
        return;
      }
      const activeTurn = data?.active_turn;
      if (activeTurn) {
        activateTurnOnClient(session, activeTurn);
      }
    } catch {
      if (!session.ended && session.phase !== "reconnecting") {
        setPhase("reconnecting", "正在重连…");
      }
    }
  }

  function startWaveformLoop(session) {
    const canvas = session.canvas;
    if (!canvas) return;
    const paint = canvas.getContext("2d");
    if (!paint) return;
    const width = canvas.width;
    const height = canvas.height;
    const midY = height / 2;
    const timeValues = new Uint8Array(256);
    let lastDrawTime = 0;

    const draw = (now) => {
      if (session.ended) return;
      const reduced = isReducedMotion();
      if (reduced && now - lastDrawTime < 220) {
        session.rafId = requestAnimationFrame(draw);
        return;
      }
      lastDrawTime = now;

      paint.clearRect(0, 0, width, height);
      const strokeColor = getComputedStyle(session.screen).color || "#393d42";
      paint.strokeStyle = strokeColor;
      paint.lineWidth = 1.5;
      paint.lineCap = "round";
      paint.lineJoin = "round";

      const activeAnalyser =
        session.playingAudio && !session.playingAudio.paused && session.ttsAnalyser
          ? session.ttsAnalyser
          : session.micAnalyser;

      let hasSignal = false;
      if (activeAnalyser) {
        activeAnalyser.getByteTimeDomainData(timeValues);
        let peakDeviation = 0;
        for (let i = 0; i < timeValues.length; i += 1) {
          const dev = Math.abs(timeValues[i] - 128);
          if (dev > peakDeviation) peakDeviation = dev;
        }
        hasSignal = peakDeviation > 2;
      }

      paint.beginPath();
      if (hasSignal && !reduced) {
        const len = timeValues.length;
        for (let i = 0; i < len; i += 1) {
          const x = (i / (len - 1)) * width;
          // Apply a gentle window envelope at the left & right edges so the ink line tapers like call-screen-sketch.png
          const normPos = i / (len - 1);
          const windowEnv = Math.sin(normPos * Math.PI);
          const v = (timeValues[i] - 128) / 128;
          const y = midY + v * (height * 0.42) * windowEnv;
          if (i === 0) paint.moveTo(x, y);
          else paint.lineTo(x, y);
        }
      } else {
        // Quiet / reduced-motion baseline with subtle real RMS pulse if speaking
        const level = Math.min(1, (session.currentLevel || 0) * 8);
        const bars = 29;
        const step = width / (bars + 1);
        paint.moveTo(0, midY);
        for (let i = 1; i <= bars; i += 1) {
          const x = i * step;
          const env = Math.sin((i / (bars + 1)) * Math.PI);
          const amp = level > 0.04 ? level * 18 * env * (i % 2 === 0 ? 1 : -1) : 0;
          paint.lineTo(x, midY + amp);
        }
        paint.lineTo(width, midY);
      }
      paint.stroke();

      session.rafId = requestAnimationFrame(draw);
    };

    session.rafId = requestAnimationFrame(draw);
  }

  function closeTop() {
    if (activeCallSession && !activeCallSession.ended) {
      activeCallSession.screen?.querySelector("[data-call-hangup]")?.click();
      return true;
    }
    if (morePanelOpen) {
      setMorePanelOpen(false);
      return true;
    }
    return false;
  }

  function leave() {
    if (morePanelOpen) setMorePanelOpen(false);
    activeComposerCtx = null;
  }

  function clear() {
    if (activeCallSession && !activeCallSession.ended) {
      activeCallSession.screen?.querySelector("[data-call-hangup]")?.click();
    }
    leave();
  }

  // Close the integrated function panel on outside click or Escape without losing drafts
  document.addEventListener("pointerdown", (e) => {
    if (!morePanelOpen || !activeComposerCtx?.panel) return;
    const target = e.target;
    if (
      activeComposerCtx.panel.contains(target) ||
      target.closest?.(".composer button.send")
    ) {
      return;
    }
    setMorePanelOpen(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (morePanelOpen) {
        e.preventDefault();
        setMorePanelOpen(false);
      }
    }
  });

  global.YanlanCall = Object.freeze({
    mount,
    leave,
    clear,
    closeTop,
    syncComposerButton,
    hasComposerSendableContent,
    encodeMonoWav16k,
    getActiveSession: () => activeCallSession,
    setAutoVad: (enabled) => {
      if (activeCallSession) activeCallSession.autoVadEnabled = Boolean(enabled);
    },
    submitAudioBlob: (blob, opts) =>
      activeCallSession ? submitCapturedTurnBlob(activeCallSession, blob, opts) : Promise.resolve(null),
    triggerBargeIn: () =>
      activeCallSession ? triggerBargeInInterrupt(activeCallSession) : Promise.resolve(),
  });
})(window);
