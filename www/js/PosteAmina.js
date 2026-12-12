(function () {
  "use strict";

  const deskPanel = document.getElementById("amina-desk-panel");
  const apiBaseUrl = "https://serveur-appel.onrender.com";
  let deskBoutiqueId = "BOUTIQUE-SOLEIL";
  let deskActiveCallId = null;
  let deskCallerId = null;
  let deskPollInterval = null;
  let deskAnswerAttached = false;
  let deskCloseAttached = false;

  if (deskPanel) {
    window.startAminaDesk = startAminaDesk;
    return;
  }

  const notice = document.getElementById("boutique-notice");
  const answerButton = document.getElementById("boutique-answer");
  const hangupButton = document.getElementById("boutique-hangup");
  const backLink = document.getElementById("amina-back");
  const boutiqueId = new URLSearchParams(window.location.search).get("boutiqueId") || "BOUTIQUE-SOLEIL";
  let activeCallId = null;
  let currentCallId = null;
  let answeredCallId = null;
  let livekit = null;
  let microphoneStream = null;
  let remoteAudioContainer = null;
  let isConnecting = false;
  let connectionAttemptId = 0;

  function optionalAuthHeaders() {
    const headers = {};
    const authToken = localStorage.getItem("app_auth_token");
    const userId = localStorage.getItem("myUserID");
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (userId) headers["X-User-Id"] = userId;
    return headers;
  }

  function startAminaDesk(boutiqueId) {
    deskBoutiqueId = String(boutiqueId || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    const title = document.getElementById("amina-desk-title");
    const deskNotice = document.getElementById("amina-desk-notice");
    const answerButton = document.getElementById("amina-desk-answer");
    const closeButton = document.getElementById("amina-desk-close");

    if (title) title.textContent = `Poste d'Amina — ${deskBoutiqueId}`;
    deskPanel.hidden = false;
    deskPanel.setAttribute("aria-hidden", "false");
    deskNotice.textContent = "Recherche d'un appel boutique...";
    answerButton.hidden = true;

    if (!deskAnswerAttached) {
      deskAnswerAttached = true;
      answerButton.addEventListener("click", async () => {
        if (!deskActiveCallId || !deskCallerId) return;
        answerButton.disabled = true;
        try {
          await setDeskNoticeState(deskActiveCallId, "answered");
          if (typeof BroadcastChannel === "function") {
            const channel = new BroadcastChannel(`boutique-${deskActiveCallId}`);
            channel.postMessage({ type: "answer", callId: deskActiveCallId });
            channel.close();
          }
          deskNotice.textContent = "Appel 1-1 en cours";
          answerButton.hidden = true;
          const targetInput = document.getElementById("target-id-input");
          if (targetInput) targetInput.value = deskCallerId;
          if (typeof window.makeCall === "function") await window.makeCall(false);
        } catch (error) {
          console.error("Décrochage du poste d'Amina impossible:", error);
          deskNotice.textContent = error.message;
          answerButton.disabled = false;
        }
      });
    }

    if (!deskCloseAttached) {
      deskCloseAttached = true;
      closeButton.addEventListener("click", () => {
        stopDeskPolling();
        deskPanel.hidden = true;
        deskPanel.setAttribute("aria-hidden", "true");
        answerButton.hidden = true;
      });
    }

    stopDeskPolling();
    refreshDeskNotice();
    deskPollInterval = window.setInterval(refreshDeskNotice, 300);
  }

  async function refreshDeskNotice() {
    const deskNotice = document.getElementById("amina-desk-notice");
    const answerButton = document.getElementById("amina-desk-answer");
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutique-notice?boutiqueId=${encodeURIComponent(deskBoutiqueId)}`, {
        cache: "no-store",
        headers: optionalAuthHeaders(),
      });
      if (!response.ok) throw new Error(`Lecture de l'avis impossible (HTTP ${response.status})`);
      const data = await response.json();
      const currentNotice = data.notice;
      deskActiveCallId = currentNotice?.state === "listening" ? currentNotice.callId : null;
      deskCallerId = currentNotice?.state === "listening" ? currentNotice.callerId || null : null;
      deskNotice.textContent = currentNotice?.message || "En attente d'un appel boutique.";
      answerButton.hidden = !deskActiveCallId || !deskCallerId;
      answerButton.disabled = false;
    } catch (error) {
      console.error("Actualisation du poste d'Amina intégré impossible:", error);
      deskNotice.textContent = "Connexion au serveur impossible.";
      answerButton.hidden = true;
    }
  }

  async function setDeskNoticeState(callId, state) {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...optionalAuthHeaders(),
      },
      body: JSON.stringify({ callId, status: state, boutiqueId: deskBoutiqueId }),
    });
    if (!response.ok) throw new Error(`Mise à jour de l'avis impossible (HTTP ${response.status})`);
  }

  function stopDeskPolling() {
    if (deskPollInterval !== null) {
      window.clearInterval(deskPollInterval);
      deskPollInterval = null;
    }
  }

  function requestMicrophonePermission() {
    const permissions = window.cordova?.plugins?.permissions;
    if (!permissions?.RECORD_AUDIO || typeof permissions.requestPermission !== "function") {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const request = () => {
        permissions.requestPermission(
          permissions.RECORD_AUDIO,
          (status) => status?.hasPermission
            ? resolve()
            : reject(new Error("Permission micro refusée.")),
          (error) => reject(error instanceof Error ? error : new Error("Demande de permission micro impossible."))
        );
      };

      if (typeof permissions.checkPermission !== "function") {
        request();
        return;
      }

      permissions.checkPermission(
        permissions.RECORD_AUDIO,
        (status) => status?.hasPermission ? resolve() : request(),
        (error) => reject(error instanceof Error ? error : new Error("Vérification de la permission micro impossible."))
      );
    });
  }

  async function refreshNotice() {
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutique-notice?boutiqueId=${encodeURIComponent(boutiqueId)}`, {
        cache: "no-store",
        headers: optionalAuthHeaders(),
      });
      if (response.status === 401) {
        notice.textContent = "Reconnecte l’application d’appel avec le compte local.";
        return;
      }
      if (!response.ok) throw new Error(`Lecture de l’avis impossible (HTTP ${response.status})`);

      const data = await response.json();
      const currentNotice = data.notice;
      activeCallId = currentNotice?.state === "listening" ? currentNotice.callId : null;
      notice.textContent = currentNotice ? currentNotice.message : "En attente d’un appel boutique.";
      answerButton.hidden = !currentNotice || currentNotice.state !== "listening" || isConnecting;
      answerButton.disabled = isConnecting;
      hangupButton.hidden = !answeredCallId;

      if (currentNotice?.state === "ended" && currentNotice.callId === answeredCallId) {
        await cleanupCall();
      }

      if (currentNotice?.state === "answered" && currentNotice.callId === answeredCallId) {
        answerButton.hidden = true;
      }
    } catch (error) {
      console.error("Actualisation du poste d'Amina impossible:", error);
      notice.textContent = "Connexion au serveur local impossible.";
      answerButton.hidden = true;
    }
  }

  async function setNoticeState(callId, state) {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...optionalAuthHeaders(),
      },
      body: JSON.stringify({ callId, status: state, boutiqueId }),
    });
    if (!response.ok) throw new Error(`Mise à jour de l’avis impossible (HTTP ${response.status})`);
  }

  async function cleanupCall() {
    if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
    microphoneStream = null;
    if (livekit) {
      await livekit.leave().catch((error) => console.error("Déconnexion d'Amina impossible:", error));
    }
    livekit = null;
    if (remoteAudioContainer) remoteAudioContainer.remove();
    remoteAudioContainer = null;
    answeredCallId = null;
    currentCallId = null;
    hangupButton.hidden = true;
  }

  async function stopCall() {
    const callId = answeredCallId || currentCallId;
    connectionAttemptId += 1;
    await cleanupCall();

    if (callId) {
      try {
        await setNoticeState(callId, "ended");
        notice.textContent = "Appel terminé";
      } catch (error) {
        console.error("Impossible de signaler la fin de l'appel:", error);
        notice.textContent = "Appel arrêté localement, mais la fin n'a pas pu être signalée.";
      }
    }
  }

  answerButton.addEventListener("click", async () => {
    const callId = activeCallId;
    if (!callId || isConnecting) return;

    isConnecting = true;
    currentCallId = callId;
    const attemptId = ++connectionAttemptId;
    answerButton.disabled = true;
    answerButton.hidden = true;
    const channel = typeof BroadcastChannel === "function"
      ? new BroadcastChannel(`boutique-${callId}`)
      : null;
    if (channel) {
      channel.postMessage({ type: "answer", callId });
      channel.close();
    }

    try {
      await setNoticeState(callId, "answered");
      if (attemptId !== connectionAttemptId) return;
      await requestMicrophonePermission();
      if (attemptId !== connectionAttemptId) return;
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (attemptId !== connectionAttemptId) {
        microphoneStream.getTracks().forEach((track) => track.stop());
        microphoneStream = null;
        return;
      }

      const tokenResponse = await fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...optionalAuthHeaders(),
        },
        body: JSON.stringify({ callId, role: "amina", boutiqueId }),
      });
      if (!tokenResponse.ok) {
        const error = await tokenResponse.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${tokenResponse.status}`);
      }
      const tokenData = await tokenResponse.json();
      if (attemptId !== connectionAttemptId) return;

      await loadLiveKit();
      if (attemptId !== connectionAttemptId) return;
      remoteAudioContainer = document.createElement("div");
      remoteAudioContainer.hidden = true;
      remoteAudioContainer.id = "amina-remote-audio";
      document.body.appendChild(remoteAudioContainer);
      livekit = new window.LiveKitManager({
        remoteContainerEl: remoteAudioContainer,
        onTrackSubscribed: ({ track, element }) => {
          if (track.kind === "audio") {
            element.autoplay = true;
            element.playsInline = true;
            element.play().catch((error) => console.error("Lecture de la voix de l'appelant bloquée:", error));
          }
        },
      });
      const room = await livekit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      });
      if (attemptId !== connectionAttemptId) return;
      const { Track } = window.LivekitClient || window.LiveKit;
      for (const track of microphoneStream.getAudioTracks()) {
        await room.localParticipant.publishTrack(track, {
          name: "amina-microphone",
          source: Track.Source.Microphone,
        });
      }
      if (attemptId !== connectionAttemptId) return;

      answeredCallId = callId;
      notice.textContent = "Amina est en ligne";
      answerButton.hidden = true;
      hangupButton.hidden = false;
    } catch (error) {
      if (attemptId !== connectionAttemptId) return;
      console.error("Impossible de rejoindre l'appel boutique:", error);
      if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
      livekit = null;
      if (remoteAudioContainer) remoteAudioContainer.remove();
      remoteAudioContainer = null;
      currentCallId = null;
      await setNoticeState(callId, "ended").catch((updateError) => console.error(updateError));
      notice.textContent = error.message;
    } finally {
      isConnecting = false;
      await refreshNotice();
    }
  });

  hangupButton.addEventListener("click", stopCall);

  backLink.addEventListener("click", async (event) => {
    event.preventDefault();
    try {
      await stopCall();
    } catch (error) {
      console.error("Arrêt de l'appel avant retour impossible:", error);
    } finally {
      window.location.href = backLink.href;
    }
  });

  function loadLiveKit() {
    if (window.LiveKitManager) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sdk = document.createElement("script");
      sdk.src = "js/vendor/livekit-client.umd.js";
      sdk.onload = () => {
        const manager = document.createElement("script");
        manager.src = "js/LiveKitManager.js";
        manager.onload = resolve;
        manager.onerror = () => reject(new Error("Chargement de LiveKitManager impossible."));
        document.head.appendChild(manager);
      };
      sdk.onerror = () => reject(new Error("Chargement du client LiveKit impossible."));
      document.head.appendChild(sdk);
    });
  }

  window.addEventListener("pagehide", () => {
    stopCall().catch((error) => console.error("Arrêt de l'appel d'Amina impossible:", error));
  });

  refreshNotice();
  window.setInterval(refreshNotice, 300);
})();
