/* =========================================================
   BoutiqueSettings — personnalisation des messages vocaux
   et de la voix d'une boutique réservée (Firestore).
========================================================= */
(function () {
  "use strict";

  const TEXT_KEYS = ["salutation", "horaires", "adresse", "repli", "indisponible"];
  const TEXT_LABELS = {
    salutation: "Accueil",
    horaires: "Horaires",
    adresse: "Adresse",
    repli: "Repli",
    indisponible: "Indisponible (après 1 min sans question)",
  };
  const ALLOWED_VOICES = ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"];
  const DEFAULT_VOICE = "fr-FR-DeniseNeural";
  const MAX_LENGTH = 300;
  const CATALOG_TTL_MS = 60000;
  const apiBaseUrl = (() => {
    try {
      if (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) {
        return CallManager.HTTP_SERVER_URL;
      }
    } catch (_) {}
    return "https://serveur-appel.onrender.com";
  })();

  const dom = {};
  let catalog = [];
  let catalogFetchedAt = 0;
  let currentBoutique = null;
  let activeAudio = null;
  let activeAudioUrl = null;
  let previewSeq = 0;
  let lastFocus = null;
  let identitySnapshot = "";

  function byId(id) {
    return document.getElementById(id);
  }

  function hasNativeTts() {
    return Boolean(window.TTS && typeof window.TTS.speak === "function");
  }

  function getMyId() {
    const manager = window.callManager;
    if (manager) {
      return normalizeId(manager.activeUserId || manager.myId || "");
    }
    return normalizeId(
      localStorage.getItem("myUserID") ||
      localStorage.getItem("app_user_id") ||
      "",
    );
  }

  function getAuthToken() {
    if (window.callManager && window.callManager.authToken) {
      return String(window.callManager.authToken);
    }
    return String(localStorage.getItem("app_auth_token") || "");
  }

  function normalizeId(value) {
    return String(value || "").trim().toUpperCase();
  }

  function findBoutique(id) {
    const normalized = normalizeId(id);
    return catalog.find((boutique) => normalizeId(boutique && boutique.id) === normalized) || null;
  }

  function setStatus(message, tone) {
    if (!dom.status) return;
    dom.status.textContent = message || "";
    if (tone) {
      dom.status.dataset.tone = tone;
    } else {
      delete dom.status.dataset.tone;
    }
  }

  async function readError(response) {
    try {
      const data = await response.json();
      if (data && typeof data.error === "string" && data.error.trim()) {
        return data.error.trim();
      }
    } catch (_) {}
    return `HTTP ${response.status}`;
  }

  async function fetchCatalog() {
    const response = await fetch(`${apiBaseUrl}/api/boutiques?_=${Date.now()}`, {
      cache: "no-store",
      headers: { "Accept": "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Catalogue boutiques indisponible (HTTP ${response.status})`);
    }
    const data = await response.json();
    catalog = Array.isArray(data) ? data : Object.values(data || {});
    catalogFetchedAt = Date.now();
    return catalog;
  }

  async function refreshVisibility(force) {
    if (!dom.button) return;
    const myId = getMyId();
    if (!myId) {
      dom.button.hidden = true;
      return;
    }

    try {
      if (force || !catalog.length || Date.now() - catalogFetchedAt > CATALOG_TTL_MS) {
        await fetchCatalog();
      }
    } catch (error) {
      if (!catalog.length) {
        dom.button.hidden = true;
        console.warn("Visibilité du bouton boutique impossible:", error);
        return;
      }
    }

    dom.button.hidden = !findBoutique(myId);
  }

  function updateCounter(key) {
    const textarea = dom.textareas[key];
    const counter = dom.counters[key];
    if (!textarea || !counter) return;
    counter.textContent = `${textarea.value.length} / ${MAX_LENGTH}`;
  }

  function updateAllCounters() {
    TEXT_KEYS.forEach(updateCounter);
  }

  function stopPreview() {
    previewSeq += 1;

    if (activeAudio) {
      try {
        activeAudio.pause();
        activeAudio.currentTime = 0;
      } catch (_) {}
      activeAudio = null;
    }
    if (activeAudioUrl) {
      try {
        URL.revokeObjectURL(activeAudioUrl);
      } catch (_) {}
      activeAudioUrl = null;
    }
    if (hasNativeTts() && typeof window.TTS.stop === "function") {
      try {
        window.TTS.stop();
      } catch (_) {}
    }
  }

  function fillForm(boutique, boutiqueId) {
    currentBoutique = boutique;
    if (dom.name) dom.name.textContent = boutique.nom || boutiqueId;
    if (dom.id) dom.id.textContent = boutiqueId ? `— ${boutiqueId}` : "";
    if (dom.voice) {
      dom.voice.value = ALLOWED_VOICES.includes(boutique.voix) ? boutique.voix : DEFAULT_VOICE;
    }

    const textes = boutique.textes && typeof boutique.textes === "object" ? boutique.textes : {};
    TEXT_KEYS.forEach((key) => {
      const textarea = dom.textareas[key];
      if (!textarea) return;
      textarea.value = typeof textes[key] === "string" ? textes[key] : "";
    });
    updateAllCounters();
  }

  async function openModal() {
    if (!dom.modal || dom.modal.hidden === false) return;

    lastFocus = document.activeElement;
    stopPreview();
    setStatus("");
    dom.modal.hidden = false;
    dom.modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("boutique-messages-open");

    const myId = getMyId();
    if (!myId) {
      setStatus("Identifiez-vous avec l'ID de votre boutique pour continuer.", "error");
      return;
    }

    let boutique = findBoutique(myId);
    let offline = false;
    setStatus("Chargement de votre fiche boutique…", "info");

    try {
      await fetchCatalog();
      boutique = findBoutique(myId);
    } catch (error) {
      offline = true;
      console.warn("Chargement de la fiche boutique impossible:", error);
    }

    if (!boutique) {
      setStatus(
        offline
          ? "Réseau indisponible et aucune fiche en cache. Réessayez dans un instant."
          : "Cet identifiant ne correspond à aucune boutique réservée.",
        "error",
      );
      return;
    }

    fillForm(boutique, myId);
    if (offline) {
      setStatus("Réseau indisponible : affichage de la dernière fiche connue.", "warning");
    } else {
      setStatus("");
    }

    const firstField = dom.textareas.salutation || dom.voice;
    if (firstField && typeof firstField.focus === "function") {
      firstField.focus();
    }
  }

  function closeModal() {
    if (!dom.modal || dom.modal.hidden) return;
    stopPreview();
    dom.modal.hidden = true;
    dom.modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("boutique-messages-open");
    setStatus("");
    if (lastFocus && typeof lastFocus.focus === "function") {
      lastFocus.focus();
    }
    lastFocus = null;
  }

  async function previewText(key) {
    const textarea = dom.textareas[key];
    const text = String(textarea && textarea.value || "").trim();
    if (!text) {
      setStatus(`${TEXT_LABELS[key]} : saisissez un texte avant d'écouter.`, "error");
      if (textarea) textarea.focus();
      return;
    }
    if (text.length > MAX_LENGTH) {
      setStatus(`${TEXT_LABELS[key]} : ${MAX_LENGTH} caractères maximum.`, "error");
      if (textarea) textarea.focus();
      return;
    }

    const voice = dom.voice ? dom.voice.value : DEFAULT_VOICE;
    if (!ALLOWED_VOICES.includes(voice)) {
      setStatus("Choisissez une voix valide avant d'écouter.", "error");
      return;
    }

    stopPreview();
    const seq = ++previewSeq;

    if (hasNativeTts()) {
      setStatus("Lecture sur le téléphone…", "info");
      try {
        await window.TTS.speak({
          text,
          locale: "fr-FR",
          rate: 1.0,
          cancel: true,
        });
        if (seq === previewSeq) setStatus("");
      } catch (error) {
        if (seq === previewSeq) setStatus("Lecture audio impossible sur cet appareil.", "error");
        console.warn("Aperçu TTS natif impossible:", error);
      }
      return;
    }

    const token = getAuthToken();
    if (!token) {
      setStatus("Session expirée. Réidentifiez-vous avant d'écouter.", "error");
      return;
    }

    setStatus("Génération de l'aperçu…", "info");
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutique-tts/preview`, {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "X-User-Id": getMyId(),
          "X-Auth-Token": token,
        },
        body: JSON.stringify({ text, voix: voice }),
      });

      if (!response.ok) {
        const detail = await readError(response);
        if (seq === previewSeq) setStatus(`Aperçu indisponible : ${detail}`, "error");
        return;
      }

      const blob = await response.blob();
      if (seq !== previewSeq) return;

      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      activeAudio = audio;
      activeAudioUrl = url;
      audio.onended = () => {
        if (activeAudio === audio) activeAudio = null;
        if (activeAudioUrl === url) {
          try {
            URL.revokeObjectURL(url);
          } catch (_) {}
          activeAudioUrl = null;
        }
        if (seq === previewSeq) setStatus("");
      };
      audio.onerror = () => {
        if (seq === previewSeq) setStatus("Lecture de l'aperçu impossible.", "error");
      };

      await audio.play();
      if (seq === previewSeq) setStatus("Lecture en cours…", "info");
    } catch (error) {
      if (seq === previewSeq) {
        setStatus("Aperçu impossible : vérifiez votre connexion réseau.", "error");
      }
      console.warn("Aperçu TTS navigateur impossible:", error);
    }
  }

  function updateCatalogEntry(updated) {
    const index = catalog.findIndex(
      (boutique) => normalizeId(boutique && boutique.id) === normalizeId(updated && updated.id),
    );
    if (index >= 0) {
      catalog[index] = { ...catalog[index], ...updated };
    } else {
      catalog.push(updated);
    }
  }

  async function saveMessages() {
    const myId = getMyId();
    if (!myId) {
      setStatus("Identifiez-vous avec l'ID de votre boutique avant d'enregistrer.", "error");
      return;
    }

    const token = getAuthToken();
    if (!token) {
      setStatus("Session expirée. Réidentifiez-vous puis réessayez.", "error");
      return;
    }

    const textes = {};
    for (const key of TEXT_KEYS) {
      const textarea = dom.textareas[key];
      const value = String(textarea && textarea.value || "").trim();
      if (!value) {
        setStatus(`${TEXT_LABELS[key]} : le texte ne peut pas être vide.`, "error");
        if (textarea) textarea.focus();
        return;
      }
      if (value.length > MAX_LENGTH) {
        setStatus(`${TEXT_LABELS[key]} : ${MAX_LENGTH} caractères maximum.`, "error");
        if (textarea) textarea.focus();
        return;
      }
      textes[key] = value;
    }

    const voix = dom.voice ? dom.voice.value : DEFAULT_VOICE;
    if (!ALLOWED_VOICES.includes(voix)) {
      setStatus("Choisissez une voix valide avant d'enregistrer.", "error");
      return;
    }

    if (dom.save) dom.save.disabled = true;
    setStatus("Enregistrement en cours…", "info");

    try {
      const response = await fetch(
        `${apiBaseUrl}/api/boutiques/${encodeURIComponent(myId)}/messages`,
        {
          method: "PUT",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "X-User-Id": myId,
            "X-Auth-Token": token,
          },
          body: JSON.stringify({ voix, textes }),
        },
      );

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        if (response.status === 401) {
          setStatus("Session expirée ou invalide. Réidentifiez-vous puis réessayez.", "error");
        } else if (response.status === 403) {
          setStatus("Ce compte n'est pas autorisé à modifier cette boutique.", "error");
        } else if (response.status === 400) {
          setStatus(data && data.error || "Vérifiez les 5 textes (300 caractères maximum).", "error");
        } else {
          setStatus(`Enregistrement impossible (HTTP ${response.status}).`, "error");
        }
        return;
      }

      if (!data || typeof data !== "object") {
        setStatus("Réponse du serveur invalide. Réessayez.", "error");
        return;
      }

      const savedTexts = data.textes && typeof data.textes === "object" ? data.textes : textes;
      fillForm(
        {
          ...currentBoutique,
          ...data,
          textes: { ...textes, ...savedTexts },
        },
        myId,
      );
      updateCatalogEntry(data);
      updateAllCounters();

      if (data.persisted === false) {
        setStatus(
          "Modifications appliquées, mais la sauvegarde Firestore a échoué : elles pourraient être perdues au redémarrage du serveur.",
          "warning",
        );
      } else {
        setStatus("Messages enregistrés. Ils seront lus dès le prochain appel.", "success");
      }
    } catch (error) {
      console.warn("Enregistrement des messages boutique impossible:", error);
      setStatus("Enregistrement impossible : vérifiez votre connexion réseau.", "error");
    } finally {
      if (dom.save) dom.save.disabled = false;
    }
  }

  function wrapConnectWebSocket() {
    const original = window.connectWebSocket;
    if (typeof original !== "function" || original.__boutiqueSettingsWrapped) return;

    const wrapped = function (...args) {
      const result = original.apply(this, args);
      Promise.resolve(result)
        .catch(() => {})
        .finally(() => {
          window.setTimeout(() => {
            refreshVisibility(true).catch(() => {});
          }, 1500);
        });
      return result;
    };
    wrapped.__boutiqueSettingsWrapped = true;
    window.connectWebSocket = wrapped;
  }

  function installIdentityWatchers() {
    wrapConnectWebSocket();

    window.addEventListener("callmanager:registered", () => {
      const manager = window.callManager;
      const activeId = manager && (manager.activeUserId || manager.myId);
      if (activeId && manager.isBoutiqueId && !manager.isBoutiqueId(activeId)) {
        if (dom.button) dom.button.hidden = true;
      }
      refreshVisibility(true).catch(() => {});
    });

    const identifyButton = byId("btn-identify-user");
    if (identifyButton) {
      identifyButton.addEventListener("click", () => {
        window.setTimeout(() => refreshVisibility(true).catch(() => {}), 1600);
      });
    }

    const idDisplay = byId("my-id-display");
    if (idDisplay && typeof MutationObserver === "function") {
      const observer = new MutationObserver(() => {
        refreshVisibility(true).catch(() => {});
      });
      observer.observe(idDisplay, { childList: true, characterData: true, subtree: true });
    }

    window.addEventListener("storage", () => {
      refreshVisibility(true).catch(() => {});
    });

    window.addEventListener("focus", () => {
      refreshVisibility(false).catch(() => {});
    });

    identitySnapshot = getMyId();
    window.setInterval(() => {
      const myId = getMyId();
      if (myId === identitySnapshot) return;
      identitySnapshot = myId;
      refreshVisibility(true).catch(() => {});
    }, 2000);
  }

  function cacheDom() {
    dom.button = byId("btn-boutique-messages");
    dom.modal = byId("boutique-messages-modal");
    dom.name = byId("boutique-messages-name");
    dom.id = byId("boutique-messages-id");
    dom.voice = byId("boutique-messages-voice");
    dom.status = byId("boutique-messages-status");
    dom.save = byId("boutique-messages-save");
    dom.textareas = {};
    dom.counters = {};

    TEXT_KEYS.forEach((key) => {
      dom.textareas[key] = byId(`boutique-text-${key}`);
      dom.counters[key] = byId(`boutique-count-${key}`);
    });
  }

  function init() {
    cacheDom();
    if (!dom.button || !dom.modal) return;

    installIdentityWatchers();

    dom.button.addEventListener("click", () => {
      openModal().catch((error) => {
        console.warn("Ouverture de la modale boutique impossible:", error);
        setStatus("Impossible d'ouvrir la personnalisation pour le moment.", "error");
      });
    });

    dom.modal.querySelectorAll("[data-boutique-messages-close]").forEach((element) => {
      element.addEventListener("click", closeModal);
    });

    dom.modal.querySelectorAll("[data-boutique-preview]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.getAttribute("data-boutique-preview");
        if (TEXT_KEYS.includes(key)) previewText(key);
      });
    });

    TEXT_KEYS.forEach((key) => {
      const textarea = dom.textareas[key];
      if (!textarea) return;
      textarea.addEventListener("input", () => updateCounter(key));
    });

    if (dom.save) {
      dom.save.addEventListener("click", saveMessages);
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && dom.modal && dom.modal.hidden === false) {
        event.preventDefault();
        closeModal();
      }
    });

    window.addEventListener("pagehide", () => {
      stopPreview();
    });

    refreshVisibility(true).catch((error) => {
      console.warn("Initialisation de la visibilité boutique impossible:", error);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
