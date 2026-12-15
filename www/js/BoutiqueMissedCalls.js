/* =========================================================
   BoutiqueMissedCalls — journal des appels manqués par boutique
   et rappel en un clic via CallManager.
========================================================= */
(function () {
  "use strict";

  const apiBaseUrl = (() => {
    try {
      if (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) {
        return CallManager.HTTP_SERVER_URL;
      }
    } catch (_) {}
    return "https://serveur-appel.onrender.com";
  })();

  const dom = {};
  let currentBoutiqueId = null;
  let currentMissedCalls = [];
  let lastFocus = null;
  let callbackInFlight = false;
  let catalog = [];
  let catalogFetchedAt = 0;
  let visibilitySeq = 0;
  let identitySnapshot = "";
  const CATALOG_TTL_MS = 60000;

  function byId(id) {
    return document.getElementById(id);
  }

  function normalizeId(value) {
    return String(value || "").trim().toUpperCase();
  }

  function getAuthToken() {
    const manager = window.callManager;
    if (manager && typeof manager.getActiveAuthToken === "function") {
      return String(manager.getActiveAuthToken() || "");
    }
    if (manager && manager.authToken) {
      return String(manager.authToken);
    }
    return String(localStorage.getItem("app_auth_token") || "");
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

  function findCatalogBoutique(id) {
    const normalized = normalizeId(id);
    return catalog.find((boutique) => normalizeId(boutique && boutique.id) === normalized) || null;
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

  function setStatus(message, tone) {
    if (!dom.status) return;
    dom.status.textContent = message || "";
    if (tone) {
      dom.status.dataset.tone = tone;
    } else {
      delete dom.status.dataset.tone;
    }
  }

  function setBadge(count) {
    if (!dom.badge) return;
    const numeric = Number(count);
    const value = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
    if (value <= 0) {
      dom.badge.hidden = true;
      dom.badge.textContent = "0";
      return;
    }
    dom.badge.hidden = false;
    dom.badge.textContent = value > 99 ? "99+" : String(value);
  }

  function buildHeaders(boutiqueId) {
    const token = getAuthToken();
    return {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      "X-Auth-Token": token,
      "X-User-Id": boutiqueId || "",
    };
  }

  async function fetchMissedCalls(boutiqueId) {
    const token = getAuthToken();
    if (!boutiqueId || !token) {
      throw new Error("Session boutique indisponible");
    }
    const response = await fetch(
      `${apiBaseUrl}/api/boutiques/${encodeURIComponent(boutiqueId)}/missed-calls?_=${Date.now()}`,
      {
        cache: "no-store",
        headers: buildHeaders(boutiqueId),
      },
    );
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    const missedCalls = Array.isArray(data && data.missedCalls) ? data.missedCalls : [];
    const unseenCount = typeof (data && data.unseenCount) === "number"
      ? data.unseenCount
      : missedCalls.filter((record) => record && record.seen === false).length;
    return { missedCalls, unseenCount };
  }

  async function patchMissedCalls(boutiqueId, payload) {
    const token = getAuthToken();
    if (!boutiqueId || !token) {
      throw new Error("Session boutique indisponible");
    }
    const response = await fetch(
      `${apiBaseUrl}/api/boutiques/${encodeURIComponent(boutiqueId)}/missed-calls`,
      {
        method: "PATCH",
        cache: "no-store",
        headers: buildHeaders(boutiqueId),
        body: JSON.stringify(payload || {}),
      },
    );
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    return data || {};
  }

  async function loadMissedCallsCount(boutiqueId = currentBoutiqueId) {
    if (!boutiqueId) return;
    try {
      const data = await fetchMissedCalls(boutiqueId);
      if (currentBoutiqueId !== boutiqueId) return;
      setBadge(data.unseenCount);
    } catch (error) {
      console.warn("Chargement du compteur d'appels manqués impossible:", error);
    }
  }

  function formatDateReadable(value) {
    if (!value) return "Date inconnue";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Date inconnue";
    try {
      return date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
    } catch (_) {
      return date.toLocaleString("fr-FR");
    }
  }

  function getReasonLabel(reason) {
    switch (reason) {
      case "inactivity_60s":
        return "Indisponible après 60 s";
      case "caller_hangup":
        return "Raccroché avant réponse";
      case "boutique_refused":
        return "Refusé par la boutique";
      case "boutique_offline":
        return "Boutique hors ligne";
      default:
        return "Appel non abouti";
    }
  }

  function createMissedCallItem(record) {
    const item = document.createElement("article");
    item.className = "boutique-missed-item";
    item.dataset.callId = String(record && record.callId || "");

    const meta = document.createElement("div");
    meta.className = "boutique-missed-meta";
    const caller = document.createElement("span");
    caller.className = "boutique-missed-caller";
    caller.textContent = `ID appelant : ${record && record.callerId ? record.callerId : "Inconnu"}`;
    const date = document.createElement("span");
    date.textContent = formatDateReadable(record && record.createdAt);
    meta.append(caller, date);

    const reason = document.createElement("div");
    reason.className = "boutique-missed-reason";
    reason.textContent = `Motif : ${getReasonLabel(record && record.reason)}`;

    item.append(meta, reason);

    const questions = Array.isArray(record && record.questions)
      ? record.questions.filter((question) => typeof question === "string" && question.trim())
      : [];
    if (questions.length > 0) {
      const questionsLabel = document.createElement("div");
      questionsLabel.className = "boutique-missed-reason";
      questionsLabel.textContent = "Questions posées :";
      const questionsList = document.createElement("ul");
      questionsList.className = "boutique-missed-questions";
      questions.slice(0, 10).forEach((question) => {
        const li = document.createElement("li");
        li.textContent = question.trim();
        questionsList.appendChild(li);
      });
      item.append(questionsLabel, questionsList);
    }

    const foot = document.createElement("div");
    foot.className = "boutique-missed-item-foot";
    const calledBack = Boolean(record && record.calledBack === true);
    const status = document.createElement("span");
    status.className = `boutique-missed-status ${calledBack ? "is-called-back" : "is-pending"}`;
    status.textContent = calledBack ? "Rappelé" : "À rappeler";

    const callbackButton = document.createElement("button");
    callbackButton.type = "button";
    callbackButton.className = "btn btn-primary boutique-missed-callback";
    callbackButton.textContent = "Rappeler";
    callbackButton.dataset.callbackCallId = String(record && record.callId || "");
    callbackButton.disabled = !(record && record.callId) || !(record && record.callerId);
    callbackButton.addEventListener("click", () => {
      handleCallback(record);
    });

    foot.append(status, callbackButton);
    item.appendChild(foot);
    return item;
  }

  function renderList(records) {
    if (!dom.list) return;
    dom.list.replaceChildren();
    const items = Array.isArray(records) ? records : [];
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "boutique-missed-empty";
      empty.textContent = "Aucun appel manqué pour le moment.";
      dom.list.appendChild(empty);
      return;
    }
    items.forEach((record) => {
      dom.list.appendChild(createMissedCallItem(record));
    });
  }

  async function loadMissedCallsList(options = {}) {
    const markSeen = options.markSeen === true;
    const showStatus = options.showStatus !== false;
    const boutiqueId = currentBoutiqueId;
    if (!boutiqueId) return;

    if (showStatus) setStatus("Chargement des appels manqués…", "info");
    try {
      const data = await fetchMissedCalls(boutiqueId);
      if (currentBoutiqueId !== boutiqueId) return;
      currentMissedCalls = data.missedCalls;
      renderList(currentMissedCalls);

      let unseen = data.unseenCount;
      let warning = false;
      if (markSeen) {
        try {
          await patchMissedCalls(boutiqueId, { action: "mark-all-seen" });
          currentMissedCalls = currentMissedCalls.map((record) => ({
            ...record,
            seen: true,
          }));
          unseen = 0;
        } catch (error) {
          console.warn("Marquage des appels manqués comme lus impossible:", error);
          warning = true;
          if (showStatus) {
            setStatus("Appels chargés, mais impossible de les marquer comme lus.", "warning");
          }
        }
      }
      if (currentBoutiqueId !== boutiqueId) return;
      setBadge(unseen);

      if (showStatus && !warning) {
        if (currentMissedCalls.length === 0) {
          setStatus("Aucun appel manqué pour le moment.", "info");
        } else {
          setStatus("");
        }
      }
    } catch (error) {
      console.warn("Chargement des appels manqués impossible:", error);
      if (showStatus) setStatus("Impossible de charger les appels manqués.", "error");
    }
  }

  async function openModal() {
    if (!dom.modal || dom.modal.hidden === false || !currentBoutiqueId) return;
    lastFocus = document.activeElement;
    dom.modal.hidden = false;
    dom.modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("boutique-missed-open");
    await loadMissedCallsList({ markSeen: true, showStatus: true });
  }

  function closeModal(options = {}) {
    if (!dom.modal || dom.modal.hidden) return;
    const restoreFocus = options.restoreFocus !== false;
    dom.modal.hidden = true;
    dom.modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("boutique-missed-open");
    setStatus("");
    if (restoreFocus && lastFocus && typeof lastFocus.focus === "function") {
      lastFocus.focus();
    }
    lastFocus = null;
  }

  function startAudioCallback(callerId) {
    const targetId = String(callerId || "").trim();
    if (!targetId) return;
    const input = byId("target-id-input");
    if (input) {
      input.value = targetId;
      try {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (_) {}
    }

    const manager = window.callManager;
    if (manager && typeof manager.makeCall === "function") {
      Promise.resolve(manager.makeCall(false)).catch((error) => {
        console.error("Rappel de l'appel manqué impossible:", error);
      });
      return;
    }
    if (typeof window.makeCall === "function") {
      Promise.resolve(window.makeCall(false)).catch((error) => {
        console.error("Rappel de l'appel manqué impossible:", error);
      });
      return;
    }
    const callButton = byId("btn-call");
    if (callButton) callButton.click();
  }

  async function handleCallback(record) {
    if (!record || !record.callId || !record.callerId || callbackInFlight) return;
    const boutiqueId = currentBoutiqueId;
    if (!boutiqueId) return;
    callbackInFlight = true;
    const callId = String(record.callId);
    const callerId = String(record.callerId).trim();

    const patchPromise = patchMissedCalls(boutiqueId, {
      action: "mark-called-back",
      callId,
    });

    closeModal({ restoreFocus: false });
    startAudioCallback(callerId);

    try {
      await patchPromise;
      currentMissedCalls = currentMissedCalls.map((item) =>
        String(item && item.callId) === callId
          ? { ...item, seen: true, calledBack: true }
          : item,
      );
      if (currentBoutiqueId === boutiqueId) {
        loadMissedCallsCount(boutiqueId);
      }
    } catch (error) {
      console.warn("Mise à jour de l'appel rappelé impossible:", error);
    } finally {
      callbackInFlight = false;
    }
  }

  function hideBoutiqueUi() {
    currentBoutiqueId = null;
    currentMissedCalls = [];
    if (dom.button) dom.button.hidden = true;
    setBadge(0);
    closeModal({ restoreFocus: false });
    if (dom.list) dom.list.replaceChildren();
  }

  async function refreshVisibility(force = false, options = {}) {
    const seq = ++visibilitySeq;
    const myId = getMyId();
    if (!myId) {
      hideBoutiqueUi();
      return;
    }

    try {
      if (force || !catalog.length || Date.now() - catalogFetchedAt > CATALOG_TTL_MS) {
        await fetchCatalog();
      }
    } catch (error) {
      if (seq !== visibilitySeq) return;
      if (!catalog.length) {
        hideBoutiqueUi();
        console.warn("Visibilité du bouton appels manqués impossible:", error);
        return;
      }
    }
    if (seq !== visibilitySeq) return;

    if (!findCatalogBoutique(myId)) {
      hideBoutiqueUi();
      return;
    }

    const changed = currentBoutiqueId !== myId;
    if (changed) {
      currentMissedCalls = [];
      if (dom.list) dom.list.replaceChildren();
      closeModal({ restoreFocus: false });
      setBadge(0);
      currentBoutiqueId = myId;
    }
    if (dom.button) dom.button.hidden = false;
    if (changed || options.loadCount === true) {
      loadMissedCallsCount(myId);
    }
  }

  function wrapConnectWebSocket() {
    const original = window.connectWebSocket;
    if (typeof original !== "function" || original.__boutiqueMissedCallsWrapped) return;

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
    wrapped.__boutiqueMissedCallsWrapped = true;
    window.connectWebSocket = wrapped;
  }

  function installIdentityWatchers() {
    wrapConnectWebSocket();

    const identifyButton = byId("btn-identify-user");
    if (identifyButton) {
      identifyButton.addEventListener("click", () => {
        window.setTimeout(() => {
          refreshVisibility(true).catch(() => {});
        }, 1600);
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
    dom.button = byId("btn-boutique-missed-calls");
    dom.badge = byId("badge-missed-calls");
    dom.modal = byId("boutique-missed-calls-modal");
    dom.list = byId("boutique-missed-list");
    dom.status = byId("boutique-missed-status");
    dom.refresh = byId("btn-boutique-missed-refresh");
  }

  function init() {
    cacheDom();
    if (!dom.button || !dom.modal) return;

    installIdentityWatchers();

    dom.button.addEventListener("click", () => {
      openModal().catch((error) => {
        console.warn("Ouverture des appels manqués impossible:", error);
        setStatus("Impossible d'ouvrir les appels manqués pour le moment.", "error");
      });
    });

    dom.modal.querySelectorAll("[data-boutique-missed-close]").forEach((element) => {
      element.addEventListener("click", () => closeModal());
    });

    if (dom.refresh) {
      dom.refresh.addEventListener("click", () => {
        loadMissedCallsList({ markSeen: false, showStatus: true });
      });
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && dom.modal && dom.modal.hidden === false) {
        event.preventDefault();
        closeModal();
      }
    });

    window.addEventListener("callmanager:registered", (event) => {
      const detail = event && event.detail ? event.detail : {};
      if (detail.isBoutique === false) {
        visibilitySeq += 1;
        hideBoutiqueUi();
      }
      refreshVisibility(true, { loadCount: true }).catch((error) => {
        console.warn("Actualisation de la visibilité des appels manqués impossible:", error);
      });
    });

    window.addEventListener("callmanager:registration-error", () => {
      visibilitySeq += 1;
      hideBoutiqueUi();
    });

    window.addEventListener("boutique:missed-call-updated", (event) => {
      const boutiqueId = currentBoutiqueId;
      if (!boutiqueId) return;
      const detail = event && event.detail ? event.detail : {};
      if (detail.boutiqueId && normalizeId(detail.boutiqueId) !== boutiqueId) return;
      if (dom.modal && dom.modal.hidden === false) {
        loadMissedCallsList({ markSeen: true, showStatus: false });
      } else {
        loadMissedCallsCount(boutiqueId);
      }
    });

    refreshVisibility(true).catch((error) => {
      console.warn("Initialisation du bouton appels manqués impossible:", error);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
