(function () {
  "use strict";

  const button = document.getElementById("btn-boutique-test");
  const contact = document.getElementById("boutique-contact");
  const remoteAudio = document.getElementById("remoteAudio");
  const apiBaseUrl = "https://serveur-appel.onrender.com";
  let livekit = null;
  let agentWindow = null;
  let agentFrame = null;
  let callId = null;
  let noticeStarted = false;
  let noticeEnded = false;
  let answerChannel = null;
  let recognition = null;
  let speakButton = null;
  let recognitionAttempts = 0;
  let responseSent = false;
  let aminaAnswered = false;
  let currentBoutiqueId = "BOUTIQUE-SOLEIL";

  async function updateNotice(state, keepalive) {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      keepalive: !!keepalive,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${callManager.authToken}`,
        "X-User-Id": callManager.myId,
      },
      body: JSON.stringify({ callId, state, boutiqueId: currentBoutiqueId }),
    });
    if (!response.ok) throw new Error(`Impossible de mettre à jour l’avis boutique (HTTP ${response.status})`);
  }

  async function finishCall() {
    if (!livekit) return;
    noticeEnded = true;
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
    button.disabled = false;
    await activeLiveKit.leave();
  }

  window.addEventListener("pagehide", () => {
    if (noticeStarted && !noticeEnded) {
      noticeEnded = true;
      updateNotice("ended", true).catch((error) => console.error(error));
    }
    stopRecognition();
    if (answerChannel) answerChannel.close();
    closeAgentHost();
  });

  async function startBoutiqueCall(boutiqueId) {
    const normalizedBoutiqueId = String(boutiqueId || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    currentBoutiqueId = normalizedBoutiqueId;
    if (button.disabled) return;
    button.disabled = true;

    try {
      if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        throw new Error("La reconnaissance vocale fr-FR est absente de ce navigateur.");
      }

      openAgentHost();

      if (!window.callManager || !callManager.myId || !callManager.authToken) {
        throw new Error("Connectez-vous au serveur local avant l'appel boutique.");
      }

      const boutique = window.BOUTIQUES.soleil;
      callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      answerChannel = new BroadcastChannel(`boutique-${callId}`);
      answerChannel.onmessage = (event) => {
        if (event.data?.callId !== callId) return;
        if (event.data.type === "salutation-ended") {
          showSpeakButton();
        } else if (event.data.type === "answer") {
          aminaAnswered = true;
          stopRecognition();
          disableSpeakButton();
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
      await updateNotice("listening");
      noticeStarted = true;
      livekit = new window.LiveKitManager({
        onTrackSubscribed: ({ track }) => {
          if (track.kind === "audio") {
            track.attach(remoteAudio);
            remoteAudio.muted = false;
            remoteAudio.volume = 1;
            remoteAudio.play().catch((error) => console.error("Lecture de la piste distante bloquée:", error));
          }
        },
        onParticipantJoined: ({ identity }) => {
          if (identity === `Amina-${callId}`) {
            aminaAnswered = true;
            stopRecognition();
            disableSpeakButton();
            contact.textContent = "Amina est en ligne";
            livekit.toggleMute(false).catch((error) => {
              console.error("Activation du micro de l'appelant impossible:", error);
            });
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
          }
        },
      });
      await livekit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      });

      contact.textContent = `Personne à contacter : ${boutique.agentHumain} — ${boutique.roleAgent}`;
      contact.hidden = false;
      const agentUrl = `boutique-agent.html?callId=${encodeURIComponent(callId)}&boutiqueId=${encodeURIComponent(normalizedBoutiqueId)}`;
      if (agentFrame) {
        agentFrame.src = agentUrl;
      } else {
        agentWindow.location.href = agentUrl;
      }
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
      button.disabled = false;
    }
  }

  window.startBoutiqueCall = startBoutiqueCall;
  button.addEventListener("click", () => {
    startBoutiqueCall("BOUTIQUE-SOLEIL");
  });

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
    if (responseSent || noticeEnded || aminaAnswered || recognition || recognitionAttempts >= 2) return;
    disableSpeakButton();
    startRecognitionAttempt();
  }

  function startRecognitionAttempt() {
    if (responseSent || noticeEnded || aminaAnswered || recognitionAttempts >= 2) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      contact.textContent = "La reconnaissance vocale fr-FR est absente de ce navigateur.";
      contact.hidden = false;
      updateSpeakButton();
      return;
    }

    recognitionAttempts += 1;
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
      if (!transcript && !responseSent && !noticeEnded && !aminaAnswered) {
        showNoTranscript(errorCode);
      }
      updateSpeakButton();
    };

    try {
      activeRecognition.start();
    } catch (error) {
      recognition = null;
      console.error("Démarrage de la reconnaissance vocale impossible:", error);
      showNoTranscript(error.name || error.message);
      updateSpeakButton();
    }
  }

  function showSpeakButton() {
    if (!speakButton) {
      speakButton = document.createElement("button");
      speakButton.type = "button";
      speakButton.textContent = "Parler";
      speakButton.addEventListener("click", startQuestionRecognition);
      contact.parentNode.insertBefore(speakButton, contact.nextSibling);
    }
    speakButton.hidden = false;
    updateSpeakButton();
  }

  function showNoTranscript(errorCode) {
    contact.textContent = errorCode ? `Rien entendu (${errorCode})` : "Rien entendu";
    contact.hidden = false;
  }

  function updateSpeakButton() {
    if (speakButton) {
      speakButton.disabled =
        !!recognition || recognitionAttempts >= 2 || responseSent || noticeEnded || aminaAnswered;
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
    if (responseSent || aminaAnswered || noticeEnded || !answerChannel) return;
    responseSent = true;
    disableSpeakButton();
    contact.textContent = phrase;
    contact.hidden = false;

    const normalized = phrase
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const response = ["ouvert", "horaire", "heure"].some((keyword) => normalized.includes(keyword))
      ? "hours"
      : normalized.includes("adresse") || /\bou\b/.test(normalized)
        ? "address"
        : "fallback";
    answerChannel.postMessage({ type: "question-result", response, callId });
    stopRecognition();
  }

  function stopRecognition() {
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
