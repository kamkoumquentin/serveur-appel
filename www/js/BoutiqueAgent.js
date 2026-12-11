(async function () {
  "use strict";

  const status = document.getElementById("boutique-agent-status");
  const callId = new URLSearchParams(window.location.search).get("callId");
  const userId = localStorage.getItem("myUserID");
  const authToken = localStorage.getItem("app_auth_token");
  const { hostname, port, origin, protocol } = window.location;
  const localHost = hostname === "localhost" || hostname === "127.0.0.1";
  const apiBaseUrl = window.cordova || protocol === "file:" || (localHost && port !== "3001")
    ? "http://localhost:3001"
    : origin;
  let livekit = null;
  let room = null;
  let audioContext = null;
  let answerChannel = null;
  let noticePoll = null;
  let activePlayback = null;
  let isAnswered = false;
  let isFinished = false;
  let replyStarted = false;

  try {
    if (!callId || !userId || !authToken) {
      throw new Error("Connexion locale absente ou identifiant d'appel manquant.");
    }

    const tokenResponse = await fetch(`${apiBaseUrl}/api/boutique-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${authToken}`,
        "X-User-Id": userId,
      },
      body: JSON.stringify({ callId, role: "agent" }),
    });
    if (!tokenResponse.ok) {
      const error = await tokenResponse.json().catch(() => ({}));
      throw new Error(error.error || `HTTP ${tokenResponse.status}`);
    }

    const tokenData = await tokenResponse.json();
    livekit = new window.LiveKitManager();
    room = await livekit.join({
      url: tokenData.url,
      token: tokenData.token,
      video: false,
      audio: false,
    });
    audioContext = new (window.AudioContext || window.webkitAudioContext)();

    answerChannel = new BroadcastChannel(`boutique-${callId}`);
    answerChannel.onmessage = (event) => {
      if (event.data?.callId !== callId) return;
      if (event.data.type === "answer") {
        isAnswered = true;
        stopActivePlayback().catch((error) => console.error("Arrêt de la voix impossible:", error));
        status.textContent = "Amina décroche…";
      } else if (
        event.data.type === "question-result" &&
        !isAnswered &&
        !isFinished &&
        !replyStarted &&
        ["hours", "fallback"].includes(event.data.response)
      ) {
        replyStarted = true;
        const replyFile = event.data.response === "hours"
          ? "audio/boutique-horaires.wav"
          : "audio/boutique-repli.wav";
        playAudio(replyFile, finishAfterReply).catch(failCall);
      }
    };

    noticePoll = window.setInterval(async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
          cache: "no-store",
          headers: {
            "Authorization": `Bearer ${authToken}`,
            "X-User-Id": userId,
          },
        });
        if (!response.ok) throw new Error(`Lecture de l’avis impossible (HTTP ${response.status})`);
        const data = await response.json();
        if (data.notice?.callId !== callId) return;

        if (data.notice.state === "answering" || data.notice.state === "answered") {
          isAnswered = true;
          await stopActivePlayback();
          status.textContent = data.notice.state === "answered" ? "Amina est en ligne" : "Amina décroche…";
        } else if (data.notice.state === "ended") {
          await finishCall();
        }
      } catch (error) {
        console.error("Lecture de l’avis boutique impossible:", error);
      }
    }, 150);

    await playAudio("audio/boutique-salutation.wav", () => {
      status.textContent = "En attente de la question.";
      answerChannel.postMessage({ type: "salutation-ended", callId });
    });
  } catch (error) {
    await failCall(error);
  }

  async function playAudio(file, onEnded) {
    if (isAnswered || isFinished) return;

    const response = await fetch(file);
    if (!response.ok) throw new Error(`Lecture du fichier audio impossible (HTTP ${response.status})`);
    const audioBuffer = await audioContext.decodeAudioData(await response.arrayBuffer());
    if (isAnswered || isFinished) return;

    const source = audioContext.createBufferSource();
    const destination = audioContext.createMediaStreamDestination();
    source.buffer = audioBuffer;
    source.connect(destination);

    const playback = {
      source,
      destination,
      track: destination.stream.getAudioTracks()[0],
      onEnded,
    };
    activePlayback = playback;

    const { Track } = window.LivekitClient || window.LiveKit;
    await room.localParticipant.publishTrack(playback.track, {
      name: "boutique-soleil",
      source: Track.Source.Microphone,
    });
    if (activePlayback !== playback || isAnswered || isFinished) {
      await stopPlayback(playback);
      return;
    }

    source.onended = () => {
      completePlayback(playback).catch((error) => console.error("Fin de la phrase audio impossible:", error));
    };
    source.start(0);
    status.textContent = file.endsWith("salutation.wav") ? "La voix boutique salue." : "La voix boutique répond.";
  }

  async function completePlayback(playback) {
    if (activePlayback !== playback) return;
    activePlayback = null;
    await releasePlayback(playback, true);
    if (!isAnswered && !isFinished && typeof playback.onEnded === "function") {
      await playback.onEnded();
    }
  }

  async function stopActivePlayback() {
    const playback = activePlayback;
    if (!playback) return;
    activePlayback = null;
    await stopPlayback(playback);
  }

  async function stopPlayback(playback) {
    if (playback.source && audioContext && audioContext.state !== "closed") {
      try {
        playback.source.stop();
      } catch (error) {
        if (error.name !== "InvalidStateError") throw error;
      }
    }
    await releasePlayback(playback, true);
  }

  async function releasePlayback(playback, unpublish) {
    if (unpublish && room && playback.track) {
      await room.localParticipant.unpublishTrack(playback.track);
    }
    playback.destination.stream.getTracks().forEach((track) => track.stop());
  }

  async function finishAfterReply() {
    if (isAnswered || isFinished) return;
    await updateNoticeEnded();
    await finishCall();
  }

  async function updateNoticeEnded() {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${authToken}`,
        "X-User-Id": userId,
      },
      body: JSON.stringify({ callId, state: "ended" }),
    });
    if (!response.ok) throw new Error(`Fin de l’avis boutique refusée (HTTP ${response.status})`);
  }

  async function finishCall() {
    if (isFinished) return;
    isFinished = true;
    if (noticePoll) window.clearInterval(noticePoll);
    if (answerChannel) {
      answerChannel.close();
      answerChannel = null;
    }
    await stopActivePlayback();
    if (livekit) await livekit.leave();
    livekit = null;
    if (audioContext && audioContext.state !== "closed") await audioContext.close();
    status.textContent = "Appel terminé";
  }

  async function failCall(error) {
    console.error("Voix boutique impossible:", error);
    status.textContent = error.message;
    if (callId && userId && authToken) {
      await fetch(`${apiBaseUrl}/api/boutique-notice`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
        body: JSON.stringify({ callId, state: "ended" }),
      }).catch((updateError) => console.error(updateError));
    }
    if (noticePoll) window.clearInterval(noticePoll);
    if (answerChannel) answerChannel.close();
    await stopActivePlayback().catch((stopError) => console.error(stopError));
    if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
    if (audioContext && audioContext.state !== "closed") {
      await audioContext.close().catch((closeError) => console.error(closeError));
    }
  }
})();
