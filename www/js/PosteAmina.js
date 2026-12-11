(function () {
  "use strict";

  const notice = document.getElementById("boutique-notice");
  const answerButton = document.getElementById("boutique-answer");
  const { hostname, port, origin, protocol } = window.location;
  const localHost = hostname === "localhost" || hostname === "127.0.0.1";
  const apiBaseUrl = window.cordova || protocol === "file:" || (localHost && port !== "3001")
    ? "http://localhost:3001"
    : origin;
  let activeCallId = null;
  let answeredCallId = null;
  let livekit = null;
  let microphoneStream = null;
  let remoteAudioContainer = null;
  let isConnecting = false;

  async function refreshNotice() {
    const userId = localStorage.getItem("myUserID");
    const authToken = localStorage.getItem("app_auth_token");
    if (!userId || !authToken) {
      notice.textContent = "Ouvre d’abord l’application d’appel avec le compte local.";
      return;
    }

    try {
      const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
        cache: "no-store",
        headers: {
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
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

      if (currentNotice?.state === "ended" && currentNotice.callId === answeredCallId) {
        if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
        microphoneStream = null;
        if (livekit) await livekit.leave();
        livekit = null;
        if (remoteAudioContainer) remoteAudioContainer.remove();
        remoteAudioContainer = null;
        answeredCallId = null;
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
        "Authorization": `Bearer ${localStorage.getItem("app_auth_token") || ""}`,
        "X-User-Id": localStorage.getItem("myUserID") || "",
      },
      body: JSON.stringify({ callId, state }),
    });
    if (!response.ok) throw new Error(`Mise à jour de l’avis impossible (HTTP ${response.status})`);
  }

  answerButton.addEventListener("click", async () => {
    const callId = activeCallId;
    const userId = localStorage.getItem("myUserID");
    const authToken = localStorage.getItem("app_auth_token");
    if (!callId || !userId || !authToken || isConnecting) return;

    isConnecting = true;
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
      await setNoticeState(callId, "answering");
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

      const tokenResponse = await fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
        body: JSON.stringify({ callId, role: "amina" }),
      });
      if (!tokenResponse.ok) {
        const error = await tokenResponse.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${tokenResponse.status}`);
      }
      const tokenData = await tokenResponse.json();

      await loadLiveKit();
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
      const { Track } = window.LivekitClient || window.LiveKit;
      for (const track of microphoneStream.getAudioTracks()) {
        await room.localParticipant.publishTrack(track, {
          name: "amina-microphone",
          source: Track.Source.Microphone,
        });
      }

      answeredCallId = callId;
      await setNoticeState(callId, "answered");
      notice.textContent = "Amina est en ligne";
      answerButton.hidden = true;
    } catch (error) {
      console.error("Impossible de rejoindre l'appel boutique:", error);
      if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
      livekit = null;
      if (remoteAudioContainer) remoteAudioContainer.remove();
      remoteAudioContainer = null;
      await setNoticeState(callId, "ended").catch((updateError) => console.error(updateError));
      notice.textContent = error.message;
    } finally {
      isConnecting = false;
      await refreshNotice();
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
    if (microphoneStream) microphoneStream.getTracks().forEach((track) => track.stop());
    if (livekit) livekit.leave().catch((error) => console.error("Déconnexion d'Amina impossible:", error));
    if (remoteAudioContainer) remoteAudioContainer.remove();
    if (answeredCallId) {
      setNoticeState(answeredCallId, "ended").catch((error) => console.error(error));
    }
  });

  refreshNotice();
  window.setInterval(refreshNotice, 300);
})();
