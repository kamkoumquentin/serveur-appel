(function () {
  "use strict";

  const button = document.getElementById("btn-call");
  const contact = document.getElementById("boutique-contact");
  const remoteAudio = document.getElementById("remoteAudio");
  const callScreen = document.getElementById("boutique-call-screen");
  const screenName = document.getElementById("boutique-screen-name");
  const screenBadge = document.getElementById("boutique-screen-badge");
  const callTimer = document.getElementById("boutique-call-timer");
  const interactiveZone = document.getElementById("boutique-interactive-zone");
  const faqChips = document.getElementById("boutique-faq-chips");
  const hangupButton = document.getElementById("btn-boutique-hangup");
  const keypad = document.getElementById("boutique-keypad");
  const speakButton = document.getElementById("btn-boutique-speak");
  const voiceWave = document.getElementById("boutique-voice-wave");
  const transcriptQuestion = document.getElementById("boutique-transcript-question");
  const transcriptAnswer = document.getElementById("boutique-transcript-answer");
  const questionInput = document.getElementById("boutique-question-input");
  const sendQuestionButton = document.getElementById("btn-boutique-send");
  const screenAvatar = callScreen ? callScreen.querySelector(".boutique-avatar") : null;
  const apiBaseUrl = "https://serveur-appel.onrender.com";
  let livekit = null;
  let agentWindow = null;
  let agentFrame = null;
  let callId = null;
  let noticeStarted = false;
  let noticeEnded = false;
  let answerChannel = null;
  let recognition = null;
  let aminaAnswered = false;
  let currentBoutiqueId = "BOUTIQUE-SOLEIL";
  let timerInterval = null;
  let callSeconds = 0;
  let screenHideTimer = null;
  let callCancelled = false;
  let noticePollInterval = null;
  let nativeMode = false;
  let nativeTexts = null;
  let inactivityTimer = null;
  let salutationFallbackTimer = null;
  let salutationCompleted = false;
  let isClosingUnavailable = false;
  let unavailableAckResolver = null;
  let nativeVoicesLogged = false;
  let currentFaq = [];
  let askedQuestions = [];
  let humanAnswered = false;
  const reportedMissedCallIds = new Set();

  const INACTIVITY_TIMEOUT_MS = 60000;
  const SALUTATION_FALLBACK_MS = 12000;
  const UNAVAILABLE_READ_TIMEOUT_MS = 12000;
  const UNAVAILABLE_TEXT_DEFAULT =
    "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.";
  const VOICE_WAVE_STATES = [
    "state-speaking",
    "state-listening",
    "state-ringing",
    "state-closing",
  ];

  function setVoiceWaveState(state) {
    if (!voiceWave) return;
    voiceWave.classList.remove(...VOICE_WAVE_STATES);
    if (VOICE_WAVE_STATES.includes(state)) {
      voiceWave.classList.add(state);
    }
  }

  function setTranscript(questionText, answerText) {
    if (transcriptQuestion && questionText !== undefined) {
      const cleanQuestion = String(questionText || "").trim();
      transcriptQuestion.textContent = cleanQuestion;
      transcriptQuestion.hidden = !cleanQuestion;
    }
    if (transcriptAnswer && answerText !== undefined) {
      transcriptAnswer.textContent = String(answerText || "").trim();
    }
  }

  function setMicListeningState(listening) {
    if (!speakButton) return;
    const active = Boolean(listening);
    speakButton.classList.toggle("is-listening", active);
    speakButton.setAttribute("aria-pressed", active ? "true" : "false");
  }

  const hasNativeTts = () =>
    typeof window !== "undefined" &&
    Boolean(window.TTS && typeof window.TTS.speak === "function");

  const fallbackNativeBoutiques = {
    "BOUTIQUE-SOLEIL": {
      nom: "Boutique Soleil",
      textes: {
        salutation: "Bonjour, vous appelez la boutique Soleil.",
        horaires: "Nous sommes ouverts du lundi au samedi, de 8 h à 18 h.",
        adresse: "Nous sommes situés au marché central.",
        repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique.",
        indisponible: "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.",
      },
      faq: [
        {
          id: "faq-livraison",
          label: "Livraison",
          motsCles: ["livraison", "livrer", "domicile", "expedition"],
          reponse: "Nous livrons partout en ville sous 24 heures.",
        },
      ],
    },
    "BOUTIQUE-LUNE": {
      nom: "Boutique Lune",
      textes: {
        salutation: "Bonjour, vous appelez la boutique Lune.",
        horaires: "Nous sommes ouverts du lundi au samedi, de 9 h à 19 h.",
        adresse: "Nous sommes situés avenue de l'Indépendance.",
        repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique.",
        indisponible: "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.",
      },
      faq: [],
    },
  };

  async function updateNotice(state, keepalive) {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      keepalive: !!keepalive,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${callManager.authToken}`,
        "X-User-Id": callManager.myId,
      },
      body: JSON.stringify({
        callId,
        status: state,
        boutiqueId: currentBoutiqueId,
      }),
    });
    if (!response.ok) throw new Error(`Impossible de mettre à jour l’avis boutique (HTTP ${response.status})`);
  }

  async function fetchBoutique(boutiqueId) {
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutiques?_=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Catalogue boutiques impossible (HTTP ${response.status})`);
      const catalog = await response.json();
      const boutiques = Array.isArray(catalog) ? catalog : Object.values(catalog);
      return boutiques.find((boutique) =>
        String(boutique?.id || "").trim().toUpperCase() === boutiqueId
      ) || fallbackNativeBoutiques[boutiqueId] || fallbackNativeBoutiques["BOUTIQUE-SOLEIL"];
    } catch (error) {
      console.warn("Chargement de la fiche boutique impossible:", error);
      return fallbackNativeBoutiques[boutiqueId] || fallbackNativeBoutiques["BOUTIQUE-SOLEIL"];
    }
  }

  function normalizeSearchText(value) {
    return String(value || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function normalizeFaqList(rawFaq) {
    if (!Array.isArray(rawFaq)) return [];
    return rawFaq
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const id = String(item.id || "").trim();
        const reponse = String(item.reponse || "").trim();
        if (!id || !reponse) return null;
        const label = String(item.label || id).trim().slice(0, 40) || id;
        const motsCles = Array.isArray(item.motsCles)
          ? item.motsCles.map((keyword) => String(keyword || "").trim()).filter(Boolean)
          : [];
        return { id, label, motsCles, reponse };
      })
      .filter(Boolean)
      .slice(0, 5);
  }

  function findFaqMatch(text) {
    const normalized = normalizeSearchText(text);
    if (!normalized) return null;
    for (const item of currentFaq) {
      const keywords = Array.isArray(item.motsCles) ? item.motsCles : [];
      const matched = keywords.some((keyword) => {
        const cleaned = normalizeSearchText(keyword).trim();
        return Boolean(cleaned) && normalized.includes(cleaned);
      });
      if (matched) return item;
    }
    return null;
  }

  function recordAskedQuestion(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!text) return;
    if (askedQuestions.length >= 10) askedQuestions.shift();
    askedQuestions.push(text);
  }

  function renderFaqChips(faqList) {
    if (!faqChips) return;
    faqChips.replaceChildren();
    const items = Array.isArray(faqList) ? faqList : [];
    items.forEach((item) => {
      if (!item || !item.id || !item.reponse) return;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "boutique-faq-chip";
      chip.dataset.faqId = item.id;
      chip.textContent = item.label || item.id;
      faqChips.appendChild(chip);
    });
    faqChips.hidden = faqChips.children.length === 0;
  }

  async function logFrenchTtsVoices() {
      if (nativeVoicesLogged || typeof window.TTS.getVoices !== "function") return;
      nativeVoicesLogged = true;
      try {
        const voices = await window.TTS.getVoices();
        console.log("Voix françaises TTS:", (voices || []).filter((voice) =>
          String(voice?.locale || voice?.language || voice?.id || "").toLowerCase().includes("fr")
        ));
      } catch (error) {
        console.warn("Liste des voix TTS indisponible:", error);
      }
    }

  async function speakLocalTts(text) {
      if (!nativeMode || !text) return;
      stopRecognition();
      setVoiceWaveState("state-speaking");
      try {
        await window.TTS.speak({
          text,
          locale: "fr-FR",
          rate: 1.0,
          cancel: true,
        });
      } catch (error) {
        console.warn("Lecture TTS native impossible:", error);
      } finally {
        if (!noticeEnded && !callCancelled && !isClosingUnavailable) {
          setVoiceWaveState("state-listening");
          startQuestionRecognition();
        }
      }
    }

  function stopLocalTts() {
      if (!nativeMode || !window.TTS || typeof window.TTS.stop !== "function") return;
      try {
        window.TTS.stop();
      } catch (_) {}
  }

  async function reportMissedCallOnce(reason) {
    if (!callId || humanAnswered) return;
    if (reportedMissedCallIds.has(callId)) return;
    const manager = window.callManager;
    const token = manager && typeof manager.getActiveAuthToken === "function"
      ? String(manager.getActiveAuthToken() || "")
      : manager && manager.authToken
        ? String(manager.authToken)
        : "";
    if (!token) {
      console.warn("Signalement de l'appel manqué impossible : jeton absent");
      return;
    }
    reportedMissedCallIds.add(callId);
    const callerId = manager && (manager.myId || manager.activeUserId)
      ? String(manager.myId || manager.activeUserId)
      : "";
    try {
      const response = await fetch(
        `${apiBaseUrl}/api/boutiques/${encodeURIComponent(currentBoutiqueId)}/missed-calls`,
        {
          method: "POST",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "X-Auth-Token": token,
            "X-User-Id": callerId,
          },
          body: JSON.stringify({
            callId,
            reason,
            questions: askedQuestions.slice(0, 10),
          }),
        },
      );
      if (!response.ok) {
        console.warn(`Signalement de l'appel manqué refusé (HTTP ${response.status})`);
      }
    } catch (error) {
      console.warn("Signalement de l'appel manqué impossible:", error);
    }
  }

  function respondWithFaq(faqItem, displayLabel) {
    if (!faqItem || !faqItem.reponse) return;
    if (aminaAnswered || noticeEnded || isClosingUnavailable) return;
    recordAskedQuestion(faqItem.label || displayLabel || faqItem.id);
    if (contact) {
      contact.textContent = displayLabel || faqItem.label || "Question";
      contact.hidden = false;
    }
    setTranscript(displayLabel || faqItem.label || "Question", faqItem.reponse);
    setVoiceWaveState("state-speaking");
    stopInactivityTimer();
    if (nativeMode) {
      stopRecognition();
      disableSpeakButton();
      speakLocalTts(faqItem.reponse).finally(() => {
        if (!noticeEnded && !callCancelled && !isClosingUnavailable) {
          startInactivityTimer();
        }
      });
      return;
    }
    stopRecognition();
    updateSpeakButton();
    if (answerChannel) {
      contact.textContent = displayLabel || faqItem.label || "Question";
      contact.hidden = false;
      answerChannel.postMessage({ type: "play-faq", faqId: faqItem.id, callId });
      startInactivityTimer();
    }
  }

  function clearInactivityTimer() {
    if (inactivityTimer !== null) {
      window.clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
  }

  function stopInactivityTimer() {
    clearInactivityTimer();
  }

  function startInactivityTimer() {
    if (isClosingUnavailable || noticeEnded || aminaAnswered || callCancelled) return;
    clearInactivityTimer();
    inactivityTimer = window.setTimeout(() => {
      inactivityTimer = null;
      if (!humanAnswered) {
        reportMissedCallOnce("inactivity_60s");
      }
      triggerUnavailableClosure().catch((error) =>
        console.error("Clôture pour indisponibilité impossible:", error)
      );
    }, INACTIVITY_TIMEOUT_MS);
  }

  function clearSalutationFallback() {
    if (salutationFallbackTimer !== null) {
      window.clearTimeout(salutationFallbackTimer);
      salutationFallbackTimer = null;
    }
  }

  function scheduleSalutationFallback() {
    if (salutationCompleted || isClosingUnavailable || noticeEnded) return;
    if (salutationFallbackTimer !== null) return;
    salutationFallbackTimer = window.setTimeout(() => {
      salutationFallbackTimer = null;
      // Si l'événement de fin de salutation n'arrive pas, on démarre
      // malgré tout le compte à rebours d'inactivité.
      startInactivityTimer();
    }, SALUTATION_FALLBACK_MS);
  }

  function setQuestionControlsDisabled(disabled) {
    if (keypad) {
      keypad.querySelectorAll("button").forEach((button) => {
        button.disabled = disabled;
      });
    }
    if (faqChips) {
      faqChips.querySelectorAll("button").forEach((button) => {
        button.disabled = disabled;
      });
    }
    if (speakButton) speakButton.disabled = disabled;
    if (questionInput) questionInput.disabled = disabled;
    if (sendQuestionButton) sendQuestionButton.disabled = disabled;
  }

  function speakUnavailableNative(text) {
    return new Promise((resolve) => {
      if (!nativeMode || !window.TTS || typeof window.TTS.speak !== "function") {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = window.setTimeout(finish, UNAVAILABLE_READ_TIMEOUT_MS);
      try {
        Promise.resolve(
          window.TTS.speak({
            text,
            locale: "fr-FR",
            rate: 1.0,
            cancel: true,
          }),
        )
          .catch((error) => console.warn("Lecture du message d'indisponibilité impossible:", error))
          .finally(finish);
      } catch (error) {
        console.warn("Lecture du message d'indisponibilité impossible:", error);
        finish();
      }
    });
  }

  function playUnavailableInBrowser() {
    return new Promise((resolve) => {
      if (!answerChannel) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(safetyTimer);
        if (unavailableAckResolver === finish) unavailableAckResolver = null;
        resolve();
      };
      const safetyTimer = window.setTimeout(finish, UNAVAILABLE_READ_TIMEOUT_MS);
      unavailableAckResolver = finish;
      try {
        answerChannel.postMessage({ type: "play-unavailable", callId });
      } catch (error) {
        console.warn("Commande de lecture d'indisponibilité impossible:", error);
        finish();
      }
    });
  }

  async function triggerUnavailableClosure() {
    if (isClosingUnavailable || noticeEnded || aminaAnswered) return;
    isClosingUnavailable = true;
    clearInactivityTimer();
    clearSalutationFallback();
    stopRecognition();
    setQuestionControlsDisabled(true);
    if (hangupButton) hangupButton.disabled = true;

    const unavailableText = (nativeTexts && nativeTexts.indisponible) || UNAVAILABLE_TEXT_DEFAULT;
    setVoiceWaveState("state-closing");
    setMicListeningState(false);
    setTranscript("", unavailableText);
    if (screenBadge) screenBadge.textContent = "Correspondant indisponible";
    contact.textContent = "Correspondant indisponible — fin de l'appel...";
    contact.hidden = false;
    callScreen.hidden = false;
    callScreen.setAttribute("aria-hidden", "false");
    callScreen.classList.add("is-visible");

    // Stopper la sonnerie 1-1 côté boutique sans fermer l'écran boutique.
    if (typeof window.hangUp === "function") {
      try {
        window.hangUp(true);
      } catch (error) {
        console.warn("Arrêt de la sonnerie boutique impossible:", error);
      }
    }

    try {
      if (nativeMode) {
        await speakUnavailableNative(unavailableText);
      } else {
        await playUnavailableInBrowser();
      }
    } finally {
      await closeUnavailableCall();
    }
  }

  async function closeUnavailableCall() {
    noticeEnded = true;
    callCancelled = true;
    clearInactivityTimer();
    clearSalutationFallback();
    stopRecognition();
    stopCallTimer();

    if (noticeStarted) {
      await updateNotice("ended", true).catch((error) =>
        console.error("Fin de l'avis boutique impossible:", error)
      );
    }

    if (nativeMode) {
      stopLocalTts();
    } else {
      if (answerChannel) {
        try {
          answerChannel.postMessage({ type: "hangup", callId });
        } catch (_) {}
        try {
          answerChannel.close();
        } catch (_) {}
        answerChannel = null;
      }
      closeAgentHost();
      const activeLiveKit = livekit;
      livekit = null;
      if (activeLiveKit) {
        await activeLiveKit.leave().catch((error) =>
          console.error("Déconnexion LiveKit après indisponibilité impossible:", error)
        );
      }
    }

    isClosingUnavailable = false;
    hideBoutiqueControls();
  }

  async function finishCall() {
    if (isClosingUnavailable) return;
    clearInactivityTimer();
    clearSalutationFallback();
    if (!livekit) {
      hideBoutiqueControls();
      return;
    }
    noticeEnded = true;
    setVoiceWaveState("state-closing");
    stopRecognition();
    disableSpeakButton();
    if (answerChannel) {
      answerChannel.close();
      answerChannel = null;
    }
    contact.textContent = "Appel terminé";
    contact.hidden = false;
    const activeLiveKit = livekit;
    livekit = null;
    hideBoutiqueControls();
    button.disabled = false;
    await activeLiveKit.leave();
  }

  window.addEventListener("pagehide", () => {
    if (noticeStarted && !noticeEnded) {
      noticeEnded = true;
      updateNotice("ended", true).catch((error) => console.error(error));
    }
    clearInactivityTimer();
    clearSalutationFallback();
    stopRecognition();
    stopBoutiqueNoticePolling();
    if (answerChannel) answerChannel.close();
    closeAgentHost();
  });

  async function startBoutiqueCall(boutiqueId) {
    const normalizedBoutiqueId = String(boutiqueId || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    currentBoutiqueId = normalizedBoutiqueId;
    if (button.disabled) return;
    window.__boutiqueCallActive = true;
    button.disabled = true;
    noticeStarted = false;
    noticeEnded = false;
    aminaAnswered = false;
    humanAnswered = false;
    askedQuestions = [];
    currentFaq = [];
    renderFaqChips([]);
    callCancelled = false;
    nativeMode = hasNativeTts();
    isClosingUnavailable = false;
    salutationCompleted = false;
    callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    clearInactivityTimer();
    clearSalutationFallback();
    if (unavailableAckResolver) {
      const previousResolver = unavailableAckResolver;
      unavailableAckResolver = null;
      previousResolver();
    }
    setQuestionControlsDisabled(false);
    if (hangupButton) hangupButton.disabled = false;

    try {
      const boutique = await fetchBoutique(normalizedBoutiqueId);
      currentFaq = normalizeFaqList(boutique?.faq);
      renderFaqChips(currentFaq);
      showBoutiqueScreen(boutique);
      hangupButton.hidden = false;
      const fallbackTexts = fallbackNativeBoutiques[normalizedBoutiqueId]?.textes || {};
      nativeTexts = {
        ...fallbackTexts,
        ...(boutique.textes || {}),
      };
      if (nativeMode) {
        logFrenchTtsVoices();
        startCallTimer();
        showBoutiqueInteractive();
        setTranscript("", nativeTexts.salutation);
        setVoiceWaveState("state-speaking");
        scheduleSalutationFallback();
        await speakLocalTts(nativeTexts.salutation);
        salutationCompleted = true;
        clearSalutationFallback();
        startInactivityTimer();
        return;
      }
      setTranscript("", nativeTexts.salutation || "Connexion à la boutique...");
      if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        throw new Error("La reconnaissance vocale fr-FR est absente de ce navigateur.");
      }

      if (!window.callManager || !callManager.myId || !callManager.authToken) {
        throw new Error("Connectez-vous au serveur local avant l'appel boutique.");
      }

      openAgentHost();
      answerChannel = new BroadcastChannel(`boutique-${callId}`);
      answerChannel.onmessage = (event) => {
        if (event.data?.callId !== callId) return;
        if (event.data.type === "salutation-ended") {
          salutationCompleted = true;
          clearSalutationFallback();
          showSpeakButton();
          setVoiceWaveState("state-listening");
          startInactivityTimer();
        } else if (event.data.type === "response-ended") {
          setVoiceWaveState("state-listening");
          startInactivityTimer();
        } else if (event.data.type === "unavailable-ended") {
          if (unavailableAckResolver) {
            const resolver = unavailableAckResolver;
            unavailableAckResolver = null;
            resolver();
          }
        } else if (event.data.type === "answer") {
          transitionToAminaOneToOne().catch((error) => console.error("Bascule vers Amina impossible:", error));
        }
      };

      const response = await fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${callManager.authToken}`,
          "X-User-Id": callManager.myId,
        },
        body: JSON.stringify({ callId, role: "caller" }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }

      const tokenData = await response.json();
      if (callCancelled) return;
      await updateNotice("listening");
      if (callCancelled) return;
      noticeStarted = true;
      startBoutiqueNoticePolling();
      livekit = new window.LiveKitManager({
        onTrackSubscribed: ({ track }) => {
          if (track.kind === "audio") {
            startCallTimer();
            setVoiceWaveState("state-speaking");
            track.attach(remoteAudio);
            remoteAudio.muted = false;
            remoteAudio.volume = 1;
            remoteAudio.play().catch((error) => console.error("Lecture de la piste distante bloquée:", error));
          }
        },
        onParticipantJoined: ({ identity }) => {
          if (identity === `Amina-${callId}`) {
            transitionToAminaOneToOne().catch((error) => console.error("Bascule vers Amina impossible:", error));
          }
        },
        onParticipantLeft: ({ identity }) => {
          if (identity === `boutique-soleil-${callId}` || identity === `Amina-${callId}`) {
            finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
        onError: (error) => console.error("Erreur LiveKit boutique:", error),
        onConnectionStateChanged: (state) => {
          if (state === "disconnected" && noticeStarted && !noticeEnded) {
            noticeEnded = true;
            updateNotice("ended").catch((error) => console.error(error));
            finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
      });
      const activeLiveKit = livekit;
      const joinPromise = activeLiveKit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      });
      const agentUrl = `boutique-agent.html?callId=${encodeURIComponent(callId)}&boutiqueId=${encodeURIComponent(normalizedBoutiqueId)}`;
      if (agentFrame) {
        agentFrame.src = agentUrl;
      } else {
        agentWindow.location.href = agentUrl;
      }
      if (!salutationCompleted) scheduleSalutationFallback();
      await joinPromise;
      if (callCancelled) {
        await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit annulée impossible:", error));
        livekit = null;
        return;
      }

      contact.textContent = `Personne à contacter : ${boutique.agentHumain} — ${boutique.roleAgent}`;
      contact.hidden = false;
    } catch (error) {
      console.error("Appel boutique impossible:", error);
      contact.textContent = error.message;
      contact.hidden = false;
      if (noticeStarted && !noticeEnded) {
        noticeEnded = true;
        await updateNotice("ended").catch((updateError) => console.error(updateError));
      }
      stopRecognition();
      if (answerChannel) {
        answerChannel.close();
        answerChannel = null;
      }
      if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
      closeAgentHost();
      hideBoutiqueControls();
      button.disabled = false;
    }
  }

  window.startBoutiqueCall = startBoutiqueCall;
  window.isBoutiqueClosingUnavailable = () => isClosingUnavailable;

  hangupButton.addEventListener("click", hangupBoutique);
  speakButton.addEventListener("click", startQuestionRecognition);

  keypad.addEventListener("click", (event) => {
    const target = event.target.closest("button[data-response]");
    if (!target || noticeEnded || aminaAnswered || isClosingUnavailable) return;
    const keypadText = (
      target.querySelector("span")?.textContent ||
      target.dataset.label ||
      target.textContent ||
      ""
    ).trim();
    const faqItem = findFaqMatch(target.dataset.label || keypadText) ||
      findFaqMatch(keypadText);
    if (faqItem) {
      respondWithFaq(faqItem, target.dataset.label || keypadText);
      return;
    }
    if (!nativeMode && !answerChannel) return;
    recordAskedQuestion(keypadText);
    const type = target.dataset.response === "hours"
      ? "horaires"
      : target.dataset.response === "address"
        ? "adresse"
        : target.dataset.response === "salutation"
          ? "salutation"
          : "repli";
    setTranscript(
      target.dataset.label || keypadText,
      (nativeTexts && nativeTexts[type]) || "",
    );
    setVoiceWaveState("state-speaking");
    if (nativeMode) {
      contact.textContent = target.dataset.label;
      contact.hidden = false;
      stopInactivityTimer();
      speakLocalTts(nativeTexts[type]).finally(startInactivityTimer);
      return;
    }
    stopRecognition();
    updateSpeakButton();
    contact.textContent = target.dataset.label;
    contact.hidden = false;
    answerChannel.postMessage({
      type: "question-result",
      response: target.dataset.response,
      callId,
    });
    startInactivityTimer();
  });

  function submitTypedQuestion() {
    if (!questionInput || noticeEnded || aminaAnswered || isClosingUnavailable) return;
    const text = String(questionInput.value || "").trim();
    if (!text) return;
    questionInput.value = "";
    sendResponse(text);
  }

  if (sendQuestionButton) {
    sendQuestionButton.addEventListener("click", submitTypedQuestion);
  }

  if (questionInput) {
    questionInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submitTypedQuestion();
      }
    });
  }

  if (faqChips) {
    faqChips.addEventListener("click", (event) => {
      const chip = event.target.closest("button[data-faq-id]");
      if (!chip || noticeEnded || aminaAnswered || isClosingUnavailable) return;
      const faqId = chip.dataset.faqId;
      const faqItem = currentFaq.find((item) => item.id === faqId);
      if (!faqItem) return;
      respondWithFaq(faqItem, faqItem.label || chip.textContent || faqItem.id);
    });
  }

  async function hangupBoutique() {
    if (isClosingUnavailable) return;
    if (!humanAnswered) {
      reportMissedCallOnce("caller_hangup");
    }
    callCancelled = true;
    noticeEnded = true;
    setVoiceWaveState("state-closing");
    clearInactivityTimer();
    clearSalutationFallback();
    stopRecognition();
    updateSpeakButton();
    if (nativeMode) {
      stopLocalTts();
      stopInactivityTimer();
      hideBoutiqueControls();
      if (typeof window.hangUp === "function") window.hangUp(true);
      return;
    }
    if (answerChannel) {
      answerChannel.postMessage({ type: "hangup", callId });
      answerChannel.close();
      answerChannel = null;
    }
    closeAgentHost();

    const activeLiveKit = livekit;
    livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.toggleMute(true).catch((error) => console.error("Coupe du micro appelant impossible:", error));
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit appelant impossible:", error));
    }

    await updateNotice("ended", true).catch((error) => console.error("Fin de l'avis boutique impossible:", error));
    hideBoutiqueControls();
    if (typeof window.hangUp === "function") window.hangUp(true);
    button.disabled = false;
    contact.textContent = "Appel terminé";
    contact.hidden = false;
  }

  function hideBoutiqueControls() {
    stopCallTimer();
    stopBoutiqueNoticePolling();
    setVoiceWaveState("state-closing");
    setMicListeningState(false);
    if (questionInput) questionInput.value = "";
    interactiveZone.hidden = true;
    hangupButton.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    contact.hidden = true;
    clearInactivityTimer();
    clearSalutationFallback();
    window.__boutiqueCallActive = false;
    button.disabled = false;
    hideBoutiqueScreen();
  }

  function startBoutiqueNoticePolling() {
    stopBoutiqueNoticePolling();
    noticePollInterval = window.setInterval(async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/api/boutique-notice?callId=${encodeURIComponent(callId)}`, {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        const notice = data.notice;
        if (notice?.callId !== callId) return;
        if (notice.status === "answered" || notice.state === "answered") {
          await transitionToAminaOneToOne();
        } else if (notice.status === "ended" || notice.state === "ended") {
          await finishCall();
        }
      } catch (error) {
        console.error("Lecture de l'avis boutique impossible:", error);
      }
    }, 300);
  }

  function stopBoutiqueNoticePolling() {
    if (noticePollInterval !== null) {
      window.clearInterval(noticePollInterval);
      noticePollInterval = null;
    }
  }

  async function transitionToAminaOneToOne() {
    await stopBoutiqueForHumanTakeover();
  }

  async function stopBoutiqueForHumanTakeover() {
    if (isClosingUnavailable || noticeEnded) return;
    humanAnswered = true;
    noticeEnded = true;
    callCancelled = true;
    clearInactivityTimer();
    clearSalutationFallback();
    if (nativeMode) {
      stopLocalTts();
      stopInactivityTimer();
      stopRecognition();
      hideBoutiqueControls();
      return;
    }
    stopRecognition();
    stopBoutiqueNoticePolling();
    if (answerChannel) {
      answerChannel.postMessage({ type: "answer", callId });
      answerChannel.close();
      answerChannel = null;
    }
    closeAgentHost();

    const activeLiveKit = livekit;
    livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit boutique impossible:", error));
    }

    await updateNotice("answered", true).catch((error) => console.error("Mise à jour de l'avis boutique impossible:", error));
    hideBoutiqueControls();
  }

  window.stopBoutiqueForHumanTakeover = stopBoutiqueForHumanTakeover;

  function showBoutiqueScreen(boutique) {
    if (screenHideTimer) {
      window.clearTimeout(screenHideTimer);
      screenHideTimer = null;
    }
    screenName.textContent = boutique.nom || "Boutique Soleil";
    if (screenAvatar) {
      const rawName = String(boutique.nom || "B").trim();
      const shortName = rawName.replace(/^boutique\s+/i, "").trim() || rawName;
      screenAvatar.textContent = shortName.charAt(0).toUpperCase() || "B";
    }
    screenBadge.textContent = "Assistante vocale";
    contact.textContent = "Connexion à la boutique...";
    contact.hidden = false;
    setVoiceWaveState("state-ringing");
    setMicListeningState(false);
    setTranscript("", "Préparation de l'appel...");
    if (questionInput) questionInput.value = "";
    interactiveZone.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    callScreen.hidden = false;
    callScreen.setAttribute("aria-hidden", "false");
    window.requestAnimationFrame(() => callScreen.classList.add("is-visible"));
    callTimer.textContent = "Connexion...";
    callTimer.dateTime = "PT0S";
  }

  function hideBoutiqueScreen() {
    callScreen.classList.remove("is-visible");
    callScreen.setAttribute("aria-hidden", "true");
    if (screenHideTimer) window.clearTimeout(screenHideTimer);
    screenHideTimer = window.setTimeout(() => {
      callScreen.hidden = true;
      screenHideTimer = null;
    }, 180);
  }

  function startCallTimer() {
    if (timerInterval !== null) return;
    stopCallTimer();
    callSeconds = 0;
    updateCallTimer();
    timerInterval = window.setInterval(() => {
      callSeconds += 1;
      updateCallTimer();
    }, 1000);
  }

  function stopCallTimer() {
    if (timerInterval !== null) {
      window.clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function updateCallTimer() {
    const minutes = String(Math.floor(callSeconds / 60)).padStart(2, "0");
    const seconds = String(callSeconds % 60).padStart(2, "0");
    callTimer.textContent = `${minutes}:${seconds}`;
    callTimer.dateTime = `PT${minutes}M${seconds}S`;
  }

  function showBoutiqueInteractive() {
    interactiveZone.hidden = false;
    if (faqChips) faqChips.hidden = faqChips.children.length === 0;
    keypad.hidden = false;
    speakButton.hidden = false;
    updateSpeakButton();
  }

  function showAminaOnline() {
    aminaAnswered = true;
    stopRecognition();
    disableSpeakButton();
    interactiveZone.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    screenBadge.textContent = "Amina est en ligne";
    startCallTimer();
    contact.textContent = "Amina est en ligne";
    contact.hidden = false;
  }

  function openAgentHost() {
    if (window.cordova) {
      agentFrame = document.createElement("iframe");
      agentFrame.title = "Voix de la boutique";
      agentFrame.tabIndex = -1;
      agentFrame.setAttribute("aria-hidden", "true");
      agentFrame.setAttribute("allow", "autoplay; microphone");
      agentFrame.style.position = "fixed";
      agentFrame.style.width = "1px";
      agentFrame.style.height = "1px";
      agentFrame.style.left = "-10000px";
      agentFrame.style.border = "0";
      document.body.appendChild(agentFrame);
      return;
    }

    agentWindow = window.open("about:blank", "boutique-agent-test", "popup,width=420,height=240");
    if (!agentWindow) {
      throw new Error("La fenêtre de la voix boutique a été bloquée par le navigateur.");
    }
  }

  function closeAgentHost() {
    if (agentFrame) {
      agentFrame.remove();
      agentFrame = null;
    }
    if (agentWindow && !agentWindow.closed) agentWindow.close();
    agentWindow = null;
  }

  function startQuestionRecognition() {
    if (noticeEnded || aminaAnswered || isClosingUnavailable || recognition) return;
    disableSpeakButton();
    startRecognitionAttempt();
  }

  function startRecognitionAttempt() {
    if (noticeEnded || aminaAnswered || isClosingUnavailable) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      contact.textContent = "La reconnaissance vocale fr-FR est absente de ce navigateur.";
      contact.hidden = false;
      updateSpeakButton();
      return;
    }

    let transcript = "";
    let errorCode = "";
    let activeRecognition;
    try {
      activeRecognition = new Recognition();
    } catch (error) {
      showNoTranscript(error.name);
      updateSpeakButton();
      return;
    }
    recognition = activeRecognition;
    activeRecognition.lang = "fr-FR";
    activeRecognition.continuous = false;
    activeRecognition.interimResults = false;
    activeRecognition.maxAlternatives = 1;
    activeRecognition.onresult = (event) => {
      transcript = (event.results?.[0]?.[0]?.transcript || "").trim();
      if (!transcript) {
        showNoTranscript();
        return;
      }
      sendResponse(transcript);
    };
    activeRecognition.onerror = (event) => {
      errorCode = event.error || "";
      console.error("Erreur de reconnaissance vocale:", errorCode);
      showNoTranscript(errorCode);
    };
    activeRecognition.onend = () => {
      if (recognition !== activeRecognition) return;
      recognition = null;
      setMicListeningState(false);
      if (!transcript && !noticeEnded && !aminaAnswered && !isClosingUnavailable) {
        showNoTranscript(errorCode);
      }
      updateSpeakButton();
    };

    try {
      activeRecognition.start();
      setMicListeningState(true);
      setVoiceWaveState("state-listening");
    } catch (error) {
      recognition = null;
      setMicListeningState(false);
      console.error("Démarrage de la reconnaissance vocale impossible:", error);
      showNoTranscript(error.name || error.message);
      updateSpeakButton();
    }
  }

  function showSpeakButton() {
    showBoutiqueInteractive();
  }

  function showNoTranscript(errorCode) {
    contact.textContent = errorCode ? `Rien entendu (${errorCode})` : "Rien entendu";
    contact.hidden = false;
  }

  function updateSpeakButton() {
    if (speakButton) {
      speakButton.disabled =
        !!recognition || noticeEnded || aminaAnswered || isClosingUnavailable;
    }
  }

  function disableSpeakButton() {
    if (speakButton) speakButton.disabled = true;
  }

  function sendResponse(transcript) {
    const phrase = transcript.trim();
    if (!phrase) {
      showNoTranscript();
      return;
    }
    if (aminaAnswered || noticeEnded || isClosingUnavailable) return;
    disableSpeakButton();
    contact.textContent = phrase;
    contact.hidden = false;

    const faqItem = findFaqMatch(phrase);
    if (faqItem) {
      stopRecognition();
      updateSpeakButton();
      respondWithFaq(faqItem, phrase);
      return;
    }
    recordAskedQuestion(phrase);
    const normalized = normalizeSearchText(phrase);
    const response = ["ouvert", "horaire", "heure"].some((keyword) => normalized.includes(keyword))
      ? "hours"
      : normalized.includes("adresse") || /\bou\b/.test(normalized)
        ? "address"
        : "fallback";
    const type = response === "hours"
      ? "horaires"
      : response === "address"
        ? "adresse"
        : "repli";
    setTranscript(phrase, (nativeTexts && nativeTexts[type]) || "");
    setVoiceWaveState("state-speaking");
    if (nativeMode) {
      stopInactivityTimer();
      speakLocalTts(nativeTexts[type]).finally(startInactivityTimer);
    } else if (answerChannel) {
      answerChannel.postMessage({ type: "question-result", response, callId });
      startInactivityTimer();
    }
    stopRecognition();
    updateSpeakButton();
  }

  function stopRecognition() {
    setMicListeningState(false);
    if (!recognition) return;
    const activeRecognition = recognition;
    recognition = null;
    activeRecognition.onend = null;
    activeRecognition.onerror = null;
    try {
      activeRecognition.abort();
    } catch (error) {
      if (error.name !== "InvalidStateError") console.error("Arrêt de la reconnaissance vocale impossible:", error);
    }
  }
})();
