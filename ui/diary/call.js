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
  const expandedCallIds = new Set();
  const CALL_BALL_POS_KEY = "yanlan.diary.call.ball.pos.v1";

  function isCallMessage(m) {
    return Boolean(
      m?.sourceEvent?.call_id &&
        (m.sourceEvent.kind === "call_turn" || m.sourceEvent.kind === "call_summary"),
    );
  }

  /**
   * Renders the collapsible voice-capsule-like Call Bubble inside a `.call-record-message > .message-text`.
   * - Placed next to the user avatar if initiated by user, or next to partner avatar if initiated by assistant.
   * - Shows phone icon + call duration (mm:ss).
   * - Default collapsed; clicking toggles the call transcript fold showing all turns of this call.
   */
  function renderCallBubble(body, anchorMsg, allMessages, partnerInfo, userProfile) {
    if (!body || !anchorMsg?.sourceEvent?.call_id) return false;
    const callId = String(anchorMsg.sourceEvent.call_id);
    const list = Array.isArray(allMessages) && allMessages.length > 0 ? allMessages : [anchorMsg];
    const callMsgs = list.filter((m) => String(m?.sourceEvent?.call_id || "") === callId);

    // Resolve call duration in seconds
    let durationSec = 0;
    for (const m of callMsgs) {
      const d = Number(m?.sourceEvent?.duration_seconds);
      if (Number.isFinite(d) && d > 0) {
        durationSec = Math.max(durationSec, Math.round(d));
      }
    }
    if (!durationSec && activeCallSession && activeCallSession.callId === callId && !activeCallSession.ended) {
      durationSec = Math.max(1, Math.round((Date.now() - activeCallSession.startedAtMs) / 1000));
    }
    if (!durationSec) {
      let startMs = NaN;
      let endMs = NaN;
      for (const m of callMsgs) {
        if (m?.sourceEvent?.call_started_at) {
          const s = new Date(m.sourceEvent.call_started_at).getTime();
          if (Number.isFinite(s)) startMs = Number.isFinite(startMs) ? Math.min(startMs, s) : s;
        }
        if (m?.sourceEvent?.call_ended_at) {
          const e = new Date(m.sourceEvent.call_ended_at).getTime();
          if (Number.isFinite(e)) endMs = Number.isFinite(endMs) ? Math.max(endMs, e) : e;
        }
        if (m?.createdAt) {
          const t = new Date(m.createdAt).getTime();
          if (Number.isFinite(t)) {
            startMs = Number.isFinite(startMs) ? Math.min(startMs, t) : t;
            endMs = Number.isFinite(endMs) ? Math.max(endMs, t) : t;
          }
        }
      }
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        durationSec = Math.max(1, Math.round((endMs - startMs) / 1000));
      } else {
        durationSec = 1;
      }
    }

    const durationText = formatMmSs(durationSec * 1000);
    const isExpanded = expandedCallIds.has(callId);
    const userName = userProfile?.name || "猫猫";
    const partnerName = partnerInfo?.name || "伙伴";

    const turnMsgs = callMsgs.filter(
      (m) => m?.sourceEvent?.kind === "call_turn" && String(m?.text ?? "").trim().length > 0,
    );

    let wrap = body.querySelector(":scope > .call-bubble-wrap");
    if (!wrap || wrap.dataset.callId !== callId) {
      body.innerHTML = "";
      wrap = document.createElement("div");
      wrap.className = "call-bubble-wrap";
      wrap.dataset.callBubbleWrap = "true";
      wrap.dataset.callId = callId;

      const row = document.createElement("div");
      row.className = "voice-row call-bubble-row";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "voice-capsule call-bubble-capsule";
      btn.dataset.callBubbleToggle = "true";
      btn.dataset.callId = callId;
      btn.innerHTML =
        `<span class="call-bubble-icon" aria-hidden="true">${CALL_ENTRY_SVG}</span>` +
        `<span class="call-bubble-label">通话时长 <time class="voice-duration call-bubble-duration" data-call-bubble-duration></time></span>`;

      const fold = document.createElement("div");
      fold.className = "voice-transcript user-voice-transcript call-transcript-fold";
      fold.dataset.callTranscript = "true";

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nextOpen = !expandedCallIds.has(callId);
        if (nextOpen) expandedCallIds.add(callId);
        else expandedCallIds.delete(callId);
        btn.setAttribute("aria-expanded", String(nextOpen));
        const curDur = btn.querySelector("[data-call-bubble-duration]")?.textContent || durationText;
        btn.setAttribute(
          "aria-label",
          `语音通话时长 ${curDur}，点击${nextOpen ? "收起" : "展开"}通话记录`,
        );
        fold.hidden = !nextOpen;
      });

      row.append(btn);
      wrap.append(row, fold);
      body.append(wrap);
    }

    const btn = wrap.querySelector("[data-call-bubble-toggle]");
    const durEl = wrap.querySelector("[data-call-bubble-duration]");
    const fold = wrap.querySelector("[data-call-transcript]");

    if (durEl && durEl.textContent !== durationText) {
      durEl.textContent = durationText;
    }
    if (btn) {
      btn.setAttribute("aria-expanded", String(isExpanded));
      btn.setAttribute(
        "aria-label",
        `语音通话时长 ${durationText}，点击${isExpanded ? "收起" : "展开"}通话记录`,
      );
    }
    if (fold) {
      fold.hidden = !isExpanded;
      const turnSignature = JSON.stringify(
        turnMsgs.map((m) => [
          m.id,
          m.role,
          m.text,
          Boolean(m.interrupted || m.sourceEvent?.interrupted),
        ]),
      );
      if (fold.dataset.signature !== turnSignature) {
        fold.dataset.signature = turnSignature;
        fold.innerHTML = "";
        if (turnMsgs.length === 0) {
          const empty = document.createElement("p");
          empty.className = "call-transcript-empty";
          empty.textContent = "未产生语音对话";
          fold.append(empty);
        } else {
          for (const tm of turnMsgs) {
            const line = document.createElement("div");
            line.className = `call-transcript-turn ${tm.role === "assistant" ? "assistant" : "user"}`;
            const speaker = document.createElement("strong");
            speaker.className = "call-transcript-speaker";
            speaker.textContent = `${tm.role === "assistant" ? partnerName : userName}：`;
            const textSpan = document.createElement("span");
            textSpan.className = "call-transcript-text";
            const cleanText = String(tm.text ?? "").replace(/\r\n?/g, "\n").trim();
            textSpan.textContent = cleanText;
            line.append(speaker, textSpan);

            const isInterrupted = Boolean(tm.interrupted || tm.sourceEvent?.interrupted);
            if (isInterrupted && !cleanText.includes("（被打断）")) {
              const badge = document.createElement("span");
              badge.className = "call-interrupted-badge";
              badge.textContent = "（被打断）";
              line.append(badge);
            }
            fold.append(line);
          }
        }
      }
    }
    return true;
  }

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

  function placeCallBall(session, x, y, save = false) {
    if (!session?.ball) return;
    const width = 72;
    const height = 72;
    const pad = 10;
    const viewport = global.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const vw = viewport?.width || global.innerWidth || 390;
    const vh = viewport?.height || global.innerHeight || 844;
    const nextPos = {
      x: Math.max(
        left + pad,
        Math.min(
          Number.isFinite(x) ? x : left + vw - width - 16,
          left + vw - width - pad,
        ),
      ),
      y: Math.max(
        top + pad + 48,
        Math.min(
          Number.isFinite(y) ? y : top + Math.min(200, Math.max(88, vh * 0.22)),
          top + vh - height - pad - 72,
        ),
      ),
    };
    session.ballPos = nextPos;
    session.ball.style.transform = `translate3d(${nextPos.x}px, ${nextPos.y}px, 0)`;
    if (save) {
      try {
        localStorage.setItem(CALL_BALL_POS_KEY, JSON.stringify(nextPos));
      } catch {}
    }
  }

  function minimizeCall(session) {
    if (!session || session.ended) return false;
    session.minimized = true;
    if (session.screen) {
      session.screen.hidden = true;
      session.screen.setAttribute("aria-hidden", "true");
    }
    if (session.ball) {
      session.ball.hidden = false;
      session.ball.removeAttribute("aria-hidden");
      placeCallBall(session, session.ballPos?.x, session.ballPos?.y);
    }
    syncComposerButton();
    void session.ctx?.live?.refreshVisibleChat?.(session.cid);
    return true;
  }

  function restoreCall(session) {
    if (!session || session.ended) return false;
    session.minimized = false;
    if (session.ball) {
      session.ball.hidden = true;
      session.ball.setAttribute("aria-hidden", "true");
    }
    if (session.screen) {
      session.screen.hidden = false;
      session.screen.removeAttribute("aria-hidden");
    }
    return true;
  }

  let openingCall = false;
  async function startCallFlow(ctx, existing) {
    if(openingCall)return;
    openingCall=true;
    try { await openCall(ctx,existing); } finally { openingCall=false; }
  }
  async function openCall(ctx, existing) {
    const native = global.YanlanNative?.audioCall;
    if (activeCallSession && !activeCallSession.ended) {
      if (activeCallSession.minimized) {
        restoreCall(activeCallSession);
      }
      return;
    }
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

    if (!existing && ctx.live?.flowRunning?.(info.cid)) {
      notify("当前聊天正在生成回复，请等待完成后再拨打");
      return;
    }

    if (!native && !navigator.mediaDevices?.getUserMedia) {
      notify("当前浏览器环境不支持麦克风录音，无法发起语音通话");
      return;
    }

    // 1. Acquire microphone permission first (never create a ghost session if mic is denied)
    let micStream;
    try {
      if (native) { if(!existing) await native.permission(); }
      else micStream = await navigator.mediaDevices.getUserMedia({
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

    // Remove any stale screen/ball artifacts before mounting
    document
      .querySelectorAll(".yanlan-call-screen, .yanlan-call-floating-ball")
      .forEach((n) => n.remove());

    // 2. Build and mount the full-screen hand-drawn Call Screen + WeChat-style floating minimized ball
    const screen = document.createElement("div");
    screen.className = "yanlan-call-screen";
    screen.setAttribute("role", "dialog");
    screen.setAttribute("aria-modal", "true");
    screen.setAttribute("aria-label", `与${info.partnerName}语音通话中`);

    screen.innerHTML =
      '<header class="call-screen-topbar">' +
      `<button type="button" class="call-back-btn" data-call-back aria-label="缩小通话为悬浮球并返回普通页面">${BACK_SVG}</button>` +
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

    const ball = document.createElement("button");
    ball.type = "button";
    ball.className = "yanlan-call-floating-ball";
    ball.dataset.callFloatingBall = "true";
    ball.setAttribute("aria-label", `与${info.partnerName}通话中，点击返回通话界面`);
    ball.hidden = true;
    ball.setAttribute("aria-hidden", "true");
    ball.innerHTML =
      `<span class="call-ball-icon" aria-hidden="true">${CALL_ENTRY_SVG}</span>` +
      '<output class="call-ball-timer" data-call-ball-timer>00:00</output>';

    document.body.append(screen, ball);

    const statusEl = screen.querySelector("[data-call-status]");
    const hintEl = screen.querySelector("[data-call-hint]");
    const timerEl = screen.querySelector("[data-call-timer]");
    const ballTimerEl = ball.querySelector("[data-call-ball-timer]");
    const flushBtn = screen.querySelector("[data-call-flush]");
    const backBtn = screen.querySelector("[data-call-back]");
    const hangupBtn = screen.querySelector("[data-call-hangup]");
    const canvas = screen.querySelector("canvas.call-waveform");

    let savedBallPos = null;
    try {
      savedBallPos = JSON.parse(localStorage.getItem(CALL_BALL_POS_KEY));
    } catch {}

    const session = {
      cid: info.cid,
      pid: info.pid,
      partnerName: info.partnerName,
      ctx,
      screen,
      ball,
      ballPos: savedBallPos,
      minimized: false,
      statusEl,
      hintEl,
      timerEl,
      ballTimerEl,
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
      hangupReason: "user_hangup",
      turnAbortController: null,
      eventsAbortController: null,
      streamAbortController: null,
      nativeStateListener: null,
      lastEventId: null,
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
      noiseFloorRms: 0.004,
      currentLevel: 0,
      // Turn & TTS playback state
      activeTurnId: null,
      activeTurnStatus: null,
      activeTurnData: null,
      assistantHangupPending: false,
      queuedSegmentIds: new Set(),
      playQueue: [],
      playingAudio: null,
      playingSegment: null,
      playingObjectUrl: null,
      playedSegmentIndex: -1,
      playedCharOffset: 0,
      heardText: "",
      turnFirstPlayReported: new Set(),
      turnStartPerfMs: new Map(),
      submittingCount: 0,
    };
    activeCallSession = session;
    placeCallBall(session, savedBallPos?.x, savedBallPos?.y);

    // Floating ball drag & click to restore full-screen call
    let ballDrag = null;
    let suppressBallClick = false;
    ball.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      ballDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origX: session.ballPos?.x ?? 0,
        origY: session.ballPos?.y ?? 0,
        moved: false,
      };
      suppressBallClick = false;
      try {
        ball.setPointerCapture(e.pointerId);
      } catch {}
    });
    ball.addEventListener("pointermove", (e) => {
      if (!ballDrag || ballDrag.pointerId !== e.pointerId) return;
      const dx = e.clientX - ballDrag.startX;
      const dy = e.clientY - ballDrag.startY;
      if (Math.hypot(dx, dy) > 5) ballDrag.moved = true;
      if (ballDrag.moved) {
        ball.classList.add("dragging");
        placeCallBall(session, ballDrag.origX + dx, ballDrag.origY + dy, false);
      }
    });
    const finishBallDrag = (e) => {
      if (!ballDrag || ballDrag.pointerId !== e.pointerId) return;
      suppressBallClick = ballDrag.moved || e.type === "pointercancel";
      ballDrag = null;
      ball.classList.remove("dragging");
      placeCallBall(session, session.ballPos?.x, session.ballPos?.y, true);
    };
    ball.addEventListener("pointerup", finishBallDrag);
    ball.addEventListener("pointercancel", finishBallDrag);
    ball.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (suppressBallClick) {
        suppressBallClick = false;
        return;
      }
      restoreCall(session);
    });

    const setPhase = (phase, customStatus, customHint) => {
      if (session.ended && phase !== "ended") return;
      session.phase = phase;
      screen.dataset.callPhase = phase;
      ball.dataset.callPhase = phase;
      const defaultLabels = {
        connecting: "正在连接…",
        listening: "正在聆听…",
        user_speaking: "正在讲话…",
        transcribing: "正在转写…",
        thinking: "正在思考…",
        using_tool: "正在使用工具…",
        synthesizing: "正在等待首声…",
        assistant_speaking: `${session.partnerName} 正在说话…`,
        paused: "系统音频暂时被占用",
        reconnecting: "正在重连…",
        ended: "通话已结束",
      };
      statusEl.textContent = customStatus || defaultLabels[phase] || "正在聆听…";
      if (customHint !== undefined) {
        hintEl.textContent = customHint || "";
      }
      flushBtn.hidden = !(phase === "user_speaking" && session.isCapturingSpeech);
    };

    const sendBackendHangupAndRefresh = async (callId, reason) => {
      if (!callId || !ctx.api) return;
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
      try {
        await ctx.live?.refreshVisibleChat?.(session.cid);
      } catch {}
    };

    const endCall = (reason = "user_hangup", endNotice) => {
      if (session.ended) return;
      session.ended = true;
      session.minimized = false;
      session.hangupReason = reason;

      clearInterval(session.pollTimer);
      clearTimeout(session.pollTimer);
      clearInterval(session.clockTimer);
      if (session.rafId) cancelAnimationFrame(session.rafId);

      // Abort any in-flight SSE event stream or turn audio upload immediately so hangup never waits
      try {
        session.eventsAbortController?.abort();
      } catch {}
      session.eventsAbortController = null;
      try {
        void session.nativeStateListener?.remove?.();
      } catch {}
      session.nativeStateListener = null;
      try {
        session.turnAbortController?.abort();
      } catch {}
      session.turnAbortController = null;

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
        session.vadWorker?.terminate();
        void session.audioCtx?.close().catch(() => {});
      } catch {}

      // Synchronously remove the Call Screen & Floating Ball right away so the user is back on the normal chat page immediately!
      try {
        screen.remove();
      } catch {}
      try {
        ball.remove();
      } catch {}
      document
        .querySelectorAll(".yanlan-call-screen, .yanlan-call-floating-ball")
        .forEach((n) => n.remove());

      if (activeCallSession === session) {
        activeCallSession = null;
      }
      syncComposerButton();

      if (endNotice) {
        notify(endNotice);
      }

      // Settle backend hangup and chat history refresh asynchronously in the background
      const callId = session.callId;
      if (session.nativeOwned) {
        if(reason!=="native_ended") void native.end(callId).catch(()=>{});
        void ctx.live?.refreshVisibleChat?.(session.cid);
      } else if (callId) {
        void sendBackendHangupAndRefresh(callId, reason);
      }
    };

    // Top-left back button minimizes the call into a floating ball and returns to normal page (like WeChat voice call)
    backBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      minimizeCall(session);
    });

    // Bottom red button hangs up the call and returns to normal chat immediately
    hangupBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      endCall("user_hangup");
    });

    flushBtn.addEventListener("click", () => {
      if (session.isCapturingSpeech && session.speechChunks.length > 0) {
        finishSpeechCapture(session);
      }
    });

    // 3. Start timer (updates both full screen and floating ball) & waveform renderer
    const updateClock = () => {
      if (session.ended) return;
      const formatted = formatMmSs(Date.now() - session.startedAtMs);
      timerEl.textContent = formatted;
      if (ballTimerEl) ballTimerEl.textContent = formatted;
    };
    session.clockTimer = setInterval(updateClock, 500);

    if (!native) setupAudioAndVad(session);
    startWaveformLoop(session);

    // 4. Create or join backend CallSession (never triggers LLM on dial)
    if (!ctx.api) {
      // Prototype demo fallback
      session.callId = "demo-call";
      setPhase("listening", "正在聆听…", "原型演示通话（不调用真实模型）");
      return;
    }

    try {
      const res = existing ? {call:{call_id:existing.callId,started_at:existing.startedAt}} : await ctx.api(`/conversations/${encodeURIComponent(info.cid)}/calls`, {
        method: "POST",
        body: { operation_key: crypto.randomUUID(), initiated_by: "user" },
      });
      const call = res?.call;
      if (session.ended) {
        // User clicked hangup while POST /calls was still in-flight: hang up the newly created session immediately
        if (call?.call_id) {
          void sendBackendHangupAndRefresh(call.call_id, session.hangupReason || "user_hangup");
        }
        return;
      }
      session.callId = call?.call_id;
      if (call?.started_at) {
        const parsedStart = new Date(call.started_at).getTime();
        if (Number.isFinite(parsedStart)) session.startedAtMs = parsedStart;
      }
      updateClock();
      if(native) {
        if(!existing) await native.start({callId:session.callId,cid:info.cid,startedAt:session.startedAtMs});
        if(session.ended){await native.end(call.call_id);return;}
        session.nativeOwned=true;
      }
      setPhase(
        "listening",
        "正在聆听…",
        call?.tts_configured === false ? "伙伴尚未配置语音合成（TTS），将以文字回复" : "",
      );
      if(native) {
        const applyNativeState = (state) => {
          if(!state || state.locked || session.ended) return;
          if(state.callId && state.callId !== session.callId){ endCall("native_ended"); return; }
          if(typeof state.level === "number") session.currentLevel = state.level;
          if(state.phase) setPhase(state.phase, state.phase==="paused" ? "系统音频暂时被占用" : undefined);
          if(state.restore) restoreCall(session);
        };
        if (typeof native.onState === "function") {
          Promise.resolve(native.onState(applyNativeState)).then((handle) => {
            if (session.ended) void handle?.remove?.();
            else session.nativeStateListener = handle;
          }).catch(() => {});
        }
        let checking=false;
        session.pollTimer=setInterval(async()=>{
          if(checking || document.hidden || session.ended)return;
          checking=true;
          try {
            const state=await native.state();
            applyNativeState(state);
          } catch { setPhase("reconnecting"); } finally { checking=false; }
        }, 2500);
        return;
      }
      startCallEventStream(session, setPhase, endCall);
    } catch (err) {
      endCall("error", err?.message || "无法建立语音通话");
    }
  }

  function stopLocalTtsPlayback(session) {
    session.playQueue.length = 0;
    try {
      session.streamAbortController?.abort();
    } catch {}
    session.streamAbortController = null;
    if (session.playingAudio) {
      try {
        session.playingAudio.pause();
        session.playingAudio.removeAttribute("src");
        session.playingAudio.load();
      } catch {}
      session.playingAudio = null;
    }
    if (session.playingObjectUrl) {
      try {
        URL.revokeObjectURL(session.playingObjectUrl);
      } catch {}
      session.playingObjectUrl = null;
    }
    session.playingSegment = null;
    session.ttsAnalyser = null;
  }

  function setupAudioAndVad(session) {
    const AudioContextCtor = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextCtor) return;

    try {
      const audioCtx = new AudioContextCtor();
      session.audioCtx = audioCtx;
      void audioCtx.resume().catch(() => {});

      try {
        const worker = new Worker('/call-vad-worker.js');
        session.vadWorker = worker;
        const fallback = () => {
          worker.terminate();
          session.vadWorker = null;
          session.vadReady = false;
          console.warn('call_vad_rms_fallback');
        };
        worker.onerror = fallback;
        worker.onmessage = ({data}) => {
          if (data.failed) return fallback();
          session.vadReady = true;
          session.vadBusy = false;
          if (Number.isFinite(data.probability)) {
            session.voiceProbability = data.probability;
            session.probabilityAt = performance.now();
          }
        };
      } catch { console.warn('call_vad_rms_fallback'); }
      const source = audioCtx.createMediaStreamSource(session.micStream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      session.micAnalyser = analyser;

      // Use ScriptProcessorNode to maintain a 320ms pre-roll and capture clean PCM for WAV encoding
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
      const silenceEndHoldMs = 580;
      const minSpeechDurationMs = 220;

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
        if (session.vadReady && !session.vadBusy) {
          session.vadBusy = true;
          session.vadWorker.postMessage({samples:copy,rate:audioCtx.sampleRate});
        }
        session.lastRms = rms;
        const probability = performance.now()-session.probabilityAt < 150 ? session.voiceProbability : null;
        session.currentLevel = rms;
        if (!session.autoVadEnabled) return;

        const now = performance.now();
        const aiSpeaking = Boolean(session.playingAudio && !session.playingAudio.paused);
        if (!session.isCapturingSpeech && !aiSpeaking && rms < 0.03) {
          session.noiseFloorRms = session.noiseFloorRms * 0.96 + rms * 0.04;
        }
        // Echo-resistant threshold when AI is speaking vs quiet listening threshold with gentle noise-floor adaptation
        const onsetThreshold = aiSpeaking
          ? Math.max(0.048, session.noiseFloorRms * 3.5)
          : Math.min(0.045, Math.max(0.018, session.noiseFloorRms * 2.2));
        const sustainThreshold = aiSpeaking
          ? Math.max(0.032, session.noiseFloorRms * 2.5)
          : Math.min(0.030, Math.max(0.012, session.noiseFloorRms * 1.6));

        if (!session.isCapturingSpeech) {
          session.preRollChunks.push(copy);
          if (session.preRollChunks.length > maxPreRollChunks) {
            session.preRollChunks.shift();
          }

          if (session.phase === "transcribing") return;

          if (probability == null ? rms >= onsetThreshold : probability >= 0.46) {
            session.bargeInSpeechFrames += 1;
            const requiredFrames = aiSpeaking ? 4 : 2; // ~170ms sustained energy for barge-in, ~85ms when quiet
            if (session.bargeInSpeechFrames >= requiredFrames) {
              beginSpeechCapture(session, now, aiSpeaking);
            }
          } else {
            session.bargeInSpeechFrames = Math.max(0, session.bargeInSpeechFrames - 1);
          }
        } else {
          session.speechPeak = Math.max(session.speechPeak,rms);
          session.speechChunks.push(copy);
          if (probability == null ? rms >= sustainThreshold : probability >= 0.32) {
            session.voicedMs += copy.length * 1000 / audioCtx.sampleRate;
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

    session.speechPeak = session.lastRms;
    session.voicedMs = session.audioCtx ? (isBargeIn ? 4 : 2)*2048*1000/session.audioCtx.sampleRate : 0;
    session.candidate = {id:crypto.randomUUID(),turn:session.activeTurnId || "",progress:snapshotPlayedProgress(session)};
    const audio = session.playingAudio;
    if (audio) {
      const held = session.candidate;
      for (let step=1;step<=4;step++) setTimeout(()=>{
        if(session.candidate===held && session.playingAudio===audio) audio.volume=1-0.75*step/4;
      },step*12);
      setTimeout(()=>{if(session.candidate===held && session.playingAudio===audio) audio.pause();},1500);
    }
    session.phase = "user_speaking";
    session.screen.dataset.callPhase = "user_speaking";
    session.statusEl.textContent = "正在讲话…";
    session.flushBtn.hidden = false;
  }

  function snapshotPlayedProgress(session) {
    let segIdx = session.playedSegmentIndex;
    let charOff = session.playedCharOffset;
    let heard = session.heardText || "";
    const audio = session.playingAudio;
    const item = session.playingSegment;
    if (audio && item && Number.isFinite(audio.duration) && audio.duration > 0 && Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
      const ratio = Math.max(0, Math.min(1, audio.currentTime / audio.duration));
      const end = Number(item.speakableEnd || 0);
      const start = Number.isFinite(item.speakableStart) ? item.speakableStart : Math.max(0, end - (item.text?.length || 0));
      if (end > start) {
        const partial = Math.max(charOff, Math.min(end, Math.floor(start + (end - start) * ratio)));
        if (partial > charOff) {
          charOff = partial;
          if (item.speakableText) heard = item.speakableText.slice(0, partial).trim();
        }
      }
    }
    return { playedSegmentIndex: segIdx, playedCharOffset: charOff, heardText: heard };
  }

  async function triggerBargeInInterrupt(session) {
    if (!session.callId) return;
    const interruptedTurnId = session.activeTurnId;
    const snap = snapshotPlayedProgress(session);
    session.playedSegmentIndex = snap.playedSegmentIndex;
    session.playedCharOffset = snap.playedCharOffset;
    session.heardText = snap.heardText;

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
            played_segment_index: snap.playedSegmentIndex,
            played_char_offset: snap.playedCharOffset,
            heard_text: snap.heardText,
          },
        });
      } catch {}
    }
  }

  function releaseCandidate(session,candidate) {
    if (!candidate || session.candidate!==candidate || session.isCapturingSpeech) return;
    session.candidate=null;
    if(session.ended || (session.activeTurnId || "")!==candidate.turn) return;
    const audio=session.playingAudio;
    if(audio) {
      audio.volume=1;
      try { audio.currentTime=0; } catch {}
      void audio.play().catch(()=>{});
    } else void playNextSegment(session);
  }

  function finishSpeechCapture(session) {
    if (!session.isCapturingSpeech) return;
    session.isCapturingSpeech = false;
    session.flushBtn.hidden = true;

    const chunks = session.speechChunks;
    session.speechChunks = [];
    const nowPerf = performance.now();
    const vadTailMs = Math.max(0, Math.round(nowPerf - session.lastVoiceFrameAtMs));
    if (!chunks.length) return releaseCandidate(session,session.candidate);

    const sampleRate = session.audioCtx?.sampleRate || 48000;
    const wavBlob = encodeMonoWav16k(chunks, sampleRate, 0.48);
    if (!wavBlob) return releaseCandidate(session,session.candidate);

    void submitCapturedTurnBlob(session, wavBlob, { vadMs: Math.round(session.voicedMs), vadTailMs, candidate:session.candidate });
  }

  async function submitCapturedTurnBlob(session, audioBlob, opts = {}) {
    if (!session || session.ended || !session.callId || !session.ctx.api) return null;

    const candidate = opts.candidate;
    const interruptPayload = opts.interrupt || (candidate && {
      turn_id:candidate.turn, played_segment_index:candidate.progress.playedSegmentIndex,
      played_char_offset:candidate.progress.playedCharOffset, heard_text:candidate.progress.heardText
    });

    session.submittingCount += 1;
    session.phase = "transcribing";
    session.screen.dataset.callPhase = "transcribing";
    session.statusEl.textContent = "正在转写…";
    session.hintEl.textContent = "";

    const submitPerfMs = performance.now();
    const idemKey = opts.idempotencyKey || candidate?.id || crypto.randomUUID();
    const form = new FormData();
    if(candidate) {
      form.append("candidate_id",candidate.id);
      const rate=session.audioCtx?.sampleRate || 48000;
      form.append("candidate_stats",JSON.stringify({platform:"pwa",engine:session.vadReady?"silero":"adaptive_rms",
        probability:session.vadReady?session.voiceProbability:undefined,noise:session.noiseFloorRms,
        rms:session.speechPeak,frames:Math.round(session.voicedMs*rate/2048000),duration_ms:(audioBlob.size-44)/32}));
    }
    if (opts.vadMs !== undefined) form.append("vad_ms", String(opts.vadMs));
    if (opts.vadTailMs !== undefined) form.append("vad_tail_ms", String(opts.vadTailMs));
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

    const turnAbort = new AbortController();
    session.turnAbortController = turnAbort;
    const timeoutId = setTimeout(() => turnAbort.abort(), 75000);
    try {
      const res = await session.ctx.api(`/calls/${encodeURIComponent(session.callId)}/turns`, {
        method: "POST",
        headers: { "Idempotency-Key": idemKey },
        body: form,
        signal: turnAbort.signal,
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
        session.turnStartPerfMs.set(turn.turn_id, submitPerfMs);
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
      clearTimeout(timeoutId);
      releaseCandidate(session,candidate);
      if (session.turnAbortController === turnAbort) {
        session.turnAbortController = null;
      }
      session.submittingCount = Math.max(0, session.submittingCount - 1);
    }
  }

  function activateTurnOnClient(session, turn) {
    if (!turn?.turn_id) return;
    if (turn.turn_seq < session.activeTurnData?.turn_seq) return;
    if (session.activeTurnId !== turn.turn_id) {
      session.candidate = null;
      stopLocalTtsPlayback(session);
      session.activeTurnId = turn.turn_id;
      session.activeTurnData = {
        ...turn,
        tts_segments: Array.isArray(turn.tts_segments) ? turn.tts_segments.map((s) => ({ ...s })) : [],
      };
      if (!session.turnStartPerfMs.has(turn.turn_id)) {
        session.turnStartPerfMs.set(turn.turn_id, performance.now());
      }
      session.queuedSegmentIds.clear();
      session.playedSegmentIndex = Number(turn.played_segment_index ?? -1);
      session.playedCharOffset = Number(turn.played_char_offset ?? 0);
      session.heardText = String(turn.heard_text || "");
      session.assistantHangupPending = false;
    } else if (session.activeTurnData) {
      const mergedSegs = mergeSegments(session.activeTurnData.tts_segments, turn.tts_segments);
      session.activeTurnData = {
        ...session.activeTurnData,
        ...turn,
        tts_segments: mergedSegs,
      };
    } else {
      session.activeTurnData = { ...turn };
    }
    syncTurnSegmentsAndPhase(session, session.activeTurnData);
  }

  function mergeSegments(existingList, incomingList) {
    const map = new Map();
    for (const s of Array.isArray(existingList) ? existingList : []) {
      if (s?.segment_id) map.set(s.segment_id, { ...s });
    }
    for (const s of Array.isArray(incomingList) ? incomingList : []) {
      if (!s?.segment_id) continue;
      const prev = map.get(s.segment_id);
      map.set(s.segment_id, prev ? { ...prev, ...s } : { ...s });
    }
    return [...map.values()].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  }

  function syncTurnSegmentsAndPhase(session, turn) {
    if (!turn || session.ended) return;
    session.activeTurnStatus = turn.status;
    session.assistantHangupPending = Boolean(
      turn.assistant_hangup_requested && !turn.assistant_hangup_cancelled && !turn.interrupted,
    );

    const segments = Array.isArray(turn.tts_segments) ? turn.tts_segments : [];
    for (const seg of segments) {
      if (!seg || !seg.segment_id || turn.interrupted || seg.status === "failed") continue;
      const streamable = Boolean(seg.stream_ready && seg.stream_url);
      const ready = Boolean(seg.status === "ready" && seg.content_url);
      if (!streamable && !ready) continue;

      if (!session.queuedSegmentIds.has(seg.segment_id)) {
        session.queuedSegmentIds.add(seg.segment_id);
        session.playQueue.push({
          turnId: turn.turn_id,
          segmentId: seg.segment_id,
          index: seg.index,
          text: seg.text,
          speakableStart: seg.speakable_start,
          speakableEnd: seg.speakable_end,
          contentUrl: seg.content_url || null,
          streamUrl: seg.stream_url || null,
          speakableText: turn.speakable_text || "",
        });
      } else {
        const queuedItem = session.playQueue.find((q) => q.segmentId === seg.segment_id);
        if (queuedItem) {
          if (seg.content_url) queuedItem.contentUrl = seg.content_url;
          if (seg.stream_url) queuedItem.streamUrl = seg.stream_url;
          if (turn.speakable_text) queuedItem.speakableText = turn.speakable_text;
        }
        if (session.playingSegment?.segmentId === seg.segment_id) {
          if (seg.content_url) session.playingSegment.contentUrl = seg.content_url;
          if (turn.speakable_text) session.playingSegment.speakableText = turn.speakable_text;
        }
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
      session.statusEl.textContent = hasPendingTts ? "正在等待首声…" : "正在思考…";
    } else if (turn.status === "speaking") {
      const hasPendingTts = segments.some((s) => s.status === "pending" || s.status === "processing");
      if (hasPendingTts || session.playingAudio || session.playQueue.length > 0) {
        session.phase = "synthesizing";
        session.screen.dataset.callPhase = "synthesizing";
        session.statusEl.textContent = "正在等待首声…";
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
    if (session.ended || session.candidate || session.playingAudio || session.playQueue.length === 0) return;
    const item = session.playQueue.shift();
    if (!item || item.turnId !== session.activeTurnId) {
      void playNextSegment(session);
      return;
    }

    const canUseMse = Boolean(
      item.streamUrl &&
        typeof global.MediaSource !== "undefined" &&
        typeof global.MediaSource.isTypeSupported === "function" &&
        global.MediaSource.isTypeSupported("audio/mpeg"),
    );

    const turnStartPerf = session.turnStartPerfMs.get(item.turnId) ?? performance.now();
    let firstBytePerf = null;
    let playbackStarted = false;
    let settled = false;

    const audio = new Audio();
    audio.preload = "auto";
    session.playingAudio = audio;
    session.playingSegment = item;

    const streamAbort = new AbortController();
    session.streamAbortController = streamAbort;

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

    const markPlaying = () => {
      playbackStarted = true;
      if (!session.isCapturingSpeech) {
        session.phase = "assistant_speaking";
        session.screen.dataset.callPhase = "assistant_speaking";
        session.statusEl.textContent = `${session.partnerName} 正在说话…`;
      }
      if (!session.turnFirstPlayReported.has(item.turnId)) {
        session.turnFirstPlayReported.add(item.turnId);
        const nowPerf = performance.now();
        const firstPlayMs = Math.max(0, Math.round(nowPerf - turnStartPerf));
        const clientFirstByteMs = firstBytePerf !== null ? Math.max(0, Math.round(firstBytePerf - turnStartPerf)) : undefined;
        const clientDecodeMs = firstBytePerf !== null ? Math.max(0, Math.round(nowPerf - firstBytePerf)) : undefined;
        void reportTurnProgress(session, item.turnId, {
          played_segment_index: Math.max(-1, session.playedSegmentIndex),
          played_char_offset: session.playedCharOffset,
          heard_text: session.heardText,
          first_play_ms: firstPlayMs,
          ...(clientFirstByteMs !== undefined ? { client_first_audio_byte_ms: clientFirstByteMs } : {}),
          ...(clientDecodeMs !== undefined ? { client_decode_ms: clientDecodeMs } : {}),
        });
      }
    };

    audio.addEventListener("playing", markPlaying, { once: true });

    const onSegmentFinished = () => {
      if (settled || session.playingAudio !== audio) return;
      if(session.candidate?.turn===item.turnId) { audio.pause(); return; }
      settled = true;
      try {
        streamAbort.abort();
      } catch {}
      if (session.streamAbortController === streamAbort) session.streamAbortController = null;
      session.playingAudio = null;
      session.playingSegment = null;
      session.ttsAnalyser = null;
      if (session.playingObjectUrl) {
        try {
          URL.revokeObjectURL(session.playingObjectUrl);
        } catch {}
        session.playingObjectUrl = null;
      }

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
        firstPlayPayload.first_play_ms = Math.max(0, Math.round(performance.now() - turnStartPerf));
      }

      void reportTurnProgress(session, item.turnId, {
        played_segment_index: session.playedSegmentIndex,
        played_char_offset: session.playedCharOffset,
        heard_text: session.heardText,
        ...firstPlayPayload,
      });

      if (session.playQueue.length > 0) {
        void playNextSegment(session);
      } else if (session.activeTurnData) {
        syncTurnSegmentsAndPhase(session, session.activeTurnData);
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

    const fallbackToStaticUrl = () => {
      if (settled || session.playingAudio !== audio || playbackStarted) return false;
      const fallbackSrc = item.contentUrl || item.streamUrl;
      if (!fallbackSrc || audio.dataset.fallbackUsed === "true") return false;
      audio.dataset.fallbackUsed = "true";
      if (session.playingObjectUrl) {
        try {
          URL.revokeObjectURL(session.playingObjectUrl);
        } catch {}
        session.playingObjectUrl = null;
      }
      audio.src = fallbackSrc;
      void audio.play().catch(() => {
        const fallbackMs = Math.min(1800, Math.max(180, item.text.length * 45));
        setTimeout(onSegmentFinished, fallbackMs);
      });
      return true;
    };

    audio.addEventListener("ended", onSegmentFinished);
    audio.addEventListener(
      "error",
      () => {
        if (!fallbackToStaticUrl()) onSegmentFinished();
      },
      { once: true },
    );

    if (canUseMse) {
      const ms = new global.MediaSource();
      const objUrl = URL.createObjectURL(ms);
      session.playingObjectUrl = objUrl;
      audio.src = objUrl;

      ms.addEventListener(
        "sourceopen",
        async () => {
          if (settled || session.playingAudio !== audio || streamAbort.signal.aborted) return;
          let sourceBuffer;
          try {
            sourceBuffer = ms.addSourceBuffer("audio/mpeg");
          } catch {
            fallbackToStaticUrl();
            return;
          }

          const pendingChunks = [];
          let streamEnded = false;
          let playTriggered = false;

          const pump = () => {
            if (settled || session.playingAudio !== audio || streamAbort.signal.aborted) return;
            if (sourceBuffer.updating) return;
            if (pendingChunks.length > 0) {
              const next = pendingChunks.shift();
              try {
                sourceBuffer.appendBuffer(next);
                if (!playTriggered) {
                  playTriggered = true;
                  void audio.play().catch(() => {
                    const fallbackMs = Math.min(1800, Math.max(180, item.text.length * 45));
                    setTimeout(onSegmentFinished, fallbackMs);
                  });
                }
              } catch {
                if (!fallbackToStaticUrl()) onSegmentFinished();
              }
              return;
            }
            if (streamEnded && ms.readyState === "open") {
              try {
                ms.endOfStream();
              } catch {}
            }
          };

          sourceBuffer.addEventListener("updateend", pump);

          try {
            const resp = await fetch(item.streamUrl, { signal: streamAbort.signal, credentials: "same-origin" });
            if (!resp.ok || !resp.body) {
              if (!fallbackToStaticUrl()) onSegmentFinished();
              return;
            }
            const reader = resp.body.getReader();
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (settled || streamAbort.signal.aborted) {
                await reader.cancel().catch(() => {});
                return;
              }
              if (value && value.byteLength > 0) {
                if (firstBytePerf === null) firstBytePerf = performance.now();
                pendingChunks.push(value);
                pump();
              }
            }
            streamEnded = true;
            pump();
          } catch {
            if (!streamAbort.signal.aborted && !fallbackToStaticUrl()) {
              onSegmentFinished();
            }
          }
        },
        { once: true },
      );
      return;
    }

    audio.src = item.streamUrl || item.contentUrl;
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

  function startCallEventStream(session, setPhase, endCall) {
    if (session.ended || !session.callId) return;
    let backoffMs = 500;

    const startPollingFallback = () => {
      if (session.ended) return;
      const schedule = () => {
        if (session.ended) return;
        const fast =
          session.submittingCount > 0 ||
          ["transcribing", "thinking", "using_tool", "synthesizing", "assistant_speaking"].includes(session.phase);
        session.pollTimer = setTimeout(async () => {
          await pollCallState(session, setPhase, endCall);
          schedule();
        }, fast ? 450 : 1500);
      };
      void pollCallState(session, setPhase, endCall).then(schedule);
    };

    const handleSseEvent = (eventType, data) => {
      if (session.ended || !data || typeof data !== "object") return;
      if (session.phase === "reconnecting") {
        setPhase("listening", "正在聆听…", "");
      }
      if (eventType === "call.snapshot") {
        if (data.call?.status === "ended") {
          const reason = data.call.end_reason || "user_hangup";
          const msg =
            reason === "assistant_hangup"
              ? `${session.partnerName}已挂断通话`
              : reason === "idle_timeout"
                ? "10 分钟未说话，通话已自动挂断"
                : "";
          void endCall(reason, msg);
          return;
        }
        if (data.active_turn) activateTurnOnClient(session, data.active_turn);
        return;
      }
      if (eventType === "call.ended") {
        const reason = data.reason || data.call?.end_reason || "user_hangup";
        const msg =
          reason === "assistant_hangup"
            ? `${session.partnerName}已挂断通话`
            : reason === "idle_timeout"
              ? "10 分钟未说话，通话已自动挂断"
              : "";
        void endCall(reason, msg);
        return;
      }
      if (eventType === "turn.started" && data.turn) {
        activateTurnOnClient(session, data.turn);
        return;
      }
      if (eventType === "turn.updated") {
        if (session.activeTurnData && session.activeTurnData.turn_id === data.turn_id) {
          session.activeTurnData = {
            ...session.activeTurnData,
            ...(data.status !== undefined ? { status: data.status } : {}),
            ...(data.speakable_text !== undefined ? { speakable_text: data.speakable_text } : {}),
            ...(data.assistant_hangup_requested !== undefined
              ? { assistant_hangup_requested: data.assistant_hangup_requested }
              : {}),
            ...(data.using_tool !== undefined ? { using_tool: data.using_tool } : {}),
          };
          syncTurnSegmentsAndPhase(session, session.activeTurnData);
        }
        return;
      }
      if (
        (eventType === "segment.created" || eventType === "segment.audio_started" || eventType === "segment.ready") &&
        data.segment
      ) {
        if (session.activeTurnData && session.activeTurnData.turn_id === data.turn_id) {
          session.activeTurnData.tts_segments = mergeSegments(session.activeTurnData.tts_segments, [data.segment]);
          syncTurnSegmentsAndPhase(session, session.activeTurnData);
        } else if (data.turn_id) {
          void pollCallState(session, setPhase, endCall);
        }
        return;
      }
      if (eventType === "segment.failed") {
        if (session.activeTurnData && session.activeTurnData.turn_id === data.turn_id) {
          session.activeTurnData.tts_segments = mergeSegments(session.activeTurnData.tts_segments, [
            { segment_id: data.segment_id, index: data.index, status: "failed", error_code: data.error_code },
          ]);
          syncTurnSegmentsAndPhase(session, session.activeTurnData);
        }
        return;
      }
      if (eventType === "turn.interrupted" || eventType === "turn.completed" || eventType === "turn.failed") {
        if (data.turn) {
          activateTurnOnClient(session, data.turn);
        } else if (session.activeTurnData && session.activeTurnData.turn_id === data.turn_id) {
          session.activeTurnData.status =
            eventType === "turn.interrupted" ? "interrupted" : eventType === "turn.failed" ? "failed" : "completed";
          if (eventType === "turn.interrupted") session.activeTurnData.interrupted = true;
          syncTurnSegmentsAndPhase(session, session.activeTurnData);
        }
      }
    };

    const connect = async () => {
      if (session.ended) return;
      const ctrl = new AbortController();
      session.eventsAbortController = ctrl;
      try {
        const headers = { Accept: "text/event-stream" };
        if (session.lastEventId !== null) headers["Last-Event-ID"] = String(session.lastEventId);
        const resp = await fetch(`/api/v1/calls/${encodeURIComponent(session.callId)}/events`, {
          headers,
          credentials: "same-origin",
          signal: ctrl.signal,
        });
        if (session.ended) return;
        const ct = resp.headers.get("content-type") || "";
        if (resp.status === 404 || !resp.ok || !ct.includes("text/event-stream") || !resp.body) {
          if (resp.status === 404 || (resp.ok && !ct.includes("text/event-stream"))) {
            startPollingFallback();
            return;
          }
          throw new Error(`events_http_${resp.status}`);
        }

        backoffMs = 500;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done || session.ended) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          let splitIdx;
          while ((splitIdx = buffer.indexOf("\n\n")) >= 0) {
            const rawFrame = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 2);
            if (!rawFrame.trim()) continue;
            let evType = "message";
            let evId = null;
            const dataLines = [];
            for (const line of rawFrame.split("\n")) {
              if (line.startsWith(":")) continue;
              if (line.startsWith("event:")) evType = line.slice(6).trim();
              else if (line.startsWith("id:")) evId = line.slice(3).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (evId && /^\d+$/.test(evId)) session.lastEventId = Number(evId);
            if (dataLines.length > 0 && evType !== "ping") {
              try {
                handleSseEvent(evType, JSON.parse(dataLines.join("\n")));
              } catch {}
            }
          }
        }
        if (!session.ended && !ctrl.signal.aborted) {
          throw new Error("events_stream_closed");
        }
      } catch {
        if (session.ended || ctrl.signal.aborted) return;
        if (session.phase !== "reconnecting") {
          setPhase("reconnecting", "正在重连…");
        }
        const wait = backoffMs;
        backoffMs = Math.min(4000, backoffMs * 2);
        session.pollTimer = setTimeout(() => void connect(), wait);
      }
    };

    void connect();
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
    if (activeCallSession && !activeCallSession.ended && !activeCallSession.minimized) {
      minimizeCall(activeCallSession);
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
      if (activeCallSession && !activeCallSession.ended && !activeCallSession.minimized) {
        e.preventDefault();
        minimizeCall(activeCallSession);
        return;
      }
      if (morePanelOpen) {
        e.preventDefault();
        setMorePanelOpen(false);
      }
    }
  });

  global.YanlanCall = Object.freeze({
    async reconnectNative(){
      const native=global.YanlanNative?.audioCall, live=global.YanlanDiaryLive;
      if(!native || !live?.isAuthenticated() || openingCall || activeCallSession) return;
      const current=await native.state();
      if(current.callId && !current.locked && !activeCallSession)
        await startCallFlow({cid:current.cid,live,api:live.api,notice:msg=>global.YanlanStatus?.notice(msg)},current);
    },
    mount,
    leave,
    clear,
    closeTop,
    syncComposerButton,
    hasComposerSendableContent,
    encodeMonoWav16k,
    isCallMessage,
    renderCallBubble,
    minimizeCall: () => (activeCallSession ? minimizeCall(activeCallSession) : false),
    restoreCall: () => (activeCallSession ? restoreCall(activeCallSession) : false),
    isCallActive: () => Boolean(activeCallSession && !activeCallSession.ended),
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
