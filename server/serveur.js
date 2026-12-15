const express = require("express");
const http = require("http");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { WebSocketServer, WebSocket } = require("ws");
const { AccessToken, WebhookReceiver } = require("livekit-server-sdk");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

// Charger server/.env en local (Node 20.12+ / 22+), sans échouer en prod (Render)
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(path.join(__dirname, ".env"));
  } catch (_) {}
}

// Configuration LiveKit (SFU) depuis variables d'environnement
const LIVEKIT_URL = process.env.LIVEKIT_URL || "";
const LIVEKIT_HTTP_URL = process.env.LIVEKIT_HTTP_URL || "";
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "";
const MEETINGS_ENGINE = process.env.MEETINGS_ENGINE === "mesh" ? "mesh" : "livekit";
const CALLS_ENGINE = process.env.CALLS_ENGINE === "mesh" ? "mesh" : "livekit";
console.log(`🎥 [LIVEKIT] Moteur réunions: ${MEETINGS_ENGINE} | Moteur 1-à-1: ${CALLS_ENGINE} | Serveur LiveKit: ${LIVEKIT_URL || "NON CONFIGURÉ"}`);

// Imports Firebase Admin v10+ / v11+
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const MAX_TIMEOUT_MS = 2147483647;
function safeSetTimeout(fn, delay) {
  if (delay > MAX_TIMEOUT_MS) return setTimeout(() => safeSetTimeout(fn, delay - MAX_TIMEOUT_MS), MAX_TIMEOUT_MS);
  return setTimeout(fn, Math.max(0, delay));
}
// Configuration TURN depuis variables d'environnement
const TURN_CONFIG = {
  iceServers: [
    {
      urls: "stun:stun.relay.metered.ca:80"
    },
    {
      urls: process.env.TURN_URL || "turn:socialstatus.furthermarket.com:80",
      username: process.env.TURN_USERNAME || "coturn",
      credential: process.env.TURN_CREDENTIAL || "Fm@camtel2026coturn"
    },
    {
      urls: process.env.TURN_URL_UDP || "turn:socialstatus.furthermarket.com:443?transport=udp",
      username: process.env.TURN_USERNAME || "coturn",
      credential: process.env.TURN_CREDENTIAL || "Fm@camtel2026coturn"
    },
    {
      urls: process.env.TURN_URL_TCP || "turn:socialstatus.furthermarket.com:443?transport=tcp",
      username: process.env.TURN_USERNAME || "coturn",
      credential: process.env.TURN_CREDENTIAL || "Fm@camtel2026coturn"
    }
  ],
  iceTransportPolicy: "relay",
  bundlePolicy: "max-bundle"
};

// Initialisation de Firebase
// Essayer de lire depuis une variable d'environnement (Render) ou depuis un fichier local
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  // Pour Render : la clé est stockée dans une variable d'environnement
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
  // Pour le développement local : lire depuis un fichier
  try {
    serviceAccount = require("../serviceAccountKey.json");
  } catch (error) {
    console.error("❌ Erreur : Impossible de charger la clé Firebase. Veuillez définir la variable d'environnement FIREBASE_SERVICE_ACCOUNT ou placer un fichier serviceAccountKey.json");
    process.exit(1);
  }
}

initializeApp({
  credential: cert(serviceAccount),
});

// Initialisation de Firestore pour la persistance des réunions
const db = getFirestore();

const app = express();

// Webhook LiveKit (doit être monté AVANT express.json() pour garder le corps brut pour la signature HMAC)
const livekitWebhookReceiver =
  LIVEKIT_API_KEY && LIVEKIT_API_SECRET
    ? new WebhookReceiver(LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
    : null;

app.post(
  "/api/livekit-webhook",
  express.raw({ type: () => true, limit: "1mb" }),
  async (req, res) => {
    try {
      if (!livekitWebhookReceiver) {
        return res.status(503).json({ error: "Webhook LiveKit non configuré" });
      }
      const authHeader = req.get("Authorization") || "";
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : String(req.body || "");

      const event = await livekitWebhookReceiver.receive(rawBody, authHeader);
      const roomName = event?.room?.name;

      if (event?.event === "room_finished" && roomName) {
        console.log(`📡 [LIVEKIT][Webhook] room_finished: ${roomName}`);
        if (roomName.startsWith("call_")) {
          activeOneToOneCalls.delete(roomName);
          pendingCalls.delete(roomName);
        } else {
          const docRef = db.collection("meetings").doc(roomName);
          const doc = await docRef.get();
          if (doc.exists) {
            const meeting = doc.data();
            if (meeting.status !== "ended" && meeting.status !== "cancelled") {
              await docRef.update({ status: "ended", endedAt: Date.now() });
              meetingWaitingMusic.delete(roomName);
              waitingMusicTokenCache.delete(roomName);
              if (typeof meetingManager !== "undefined") {
                await meetingManager._sendMeetingEnded(roomName, "Réunion terminée");
              }
            }
          }
        }
      }

      return res.sendStatus(200);
    } catch (error) {
      console.warn("⚠️ [LIVEKIT][Webhook] Requête invalide ou signature incorrecte:", error.message);
      return res.status(401).json({ error: "Signature webhook invalide" });
    }
  },
);

// Nettoie les schémas PATCH/POST REST (qui étaient cassés : req.body undefined → 500)
app.use(express.json({ limit: "2mb" }));

// Middleware CORS permissif pour wake-up Render + tests
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-User-Id, X-Auth-Token");
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.static(path.join(__dirname, "..", "www")));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Carte globale persistante (RAM) pour conserver les utilisateurs et leurs tokens FCM
const users = new Map();
// Noms d'affichage (userId -> nom), alimentés à l'enregistrement
const userDisplayNames = new Map();
function getUserDisplayName(userId) {
  const n = userDisplayNames.get(userId);
  return n && n !== userId ? n : null;
}

// Carte des tokens d'authentification utilisateur (userId → {token, createdAt})
// Permet d'empêcher l'usurpation d'identité
const userAuthTokens = new Map();

// Durée de validité des tokens (24 heures)
const TOKEN_VALIDITY_MS = 24 * 60 * 60 * 1000;

/**
 * Génère un token d'authentification cryptographiquement aléatoire pour un utilisateur
 * (64 caractères hexadécimaux / 256 bits d'entropie).
 */
function generateAuthToken(userId) {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * Vérifie si un token est valide (existe et n'est pas expiré)
 */
function validateAuthToken(userId, token) {
  if (!userId || !token) {
    return false;
  }
  const stored = userAuthTokens.get(userId);
  if (!stored || stored.token !== token) {
    return false;
  }

  // Vérifier l'expiration
  const now = Date.now();
  if (now - stored.createdAt > TOKEN_VALIDITY_MS) {
    console.warn(`⚠️ Token expiré pour ${userId}`);
    userAuthTokens.delete(userId);
    return false;
  }

  return true;
}

/**
 * Middleware Express d'authentification stricte via validateAuthToken.
 * Accepte le token dans `Authorization: Bearer <token>`, `X-Auth-Token`, `req.query.token` ou `req.body.authToken`,
 * et l'identifiant dans `X-User-Id`, `req.query.userId` ou `req.body.userId`.
 */
function requireAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || "");
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const token = String(
    bearerToken ||
    req.headers["x-auth-token"] ||
    req.query?.token ||
    req.body?.authToken ||
    ""
  ).trim();

  const userId = String(
    req.headers["x-user-id"] ||
    req.query?.userId ||
    req.body?.userId ||
    ""
  ).trim();

  if (!userId || !token || !validateAuthToken(userId, token)) {
    return res.status(401).json({ error: "Authentification invalide ou expirée" });
  }

  req.authUserId = userId;
  next();
}

// Stockage temporaire en mémoire RAM pour les offres d'appel (évite de surcharger FCM)
const pendingCalls = new Map();
// Appels 1-à-1 LiveKit actifs (callId -> { from, targetId, isVideo, status, engine, roomName })
const activeOneToOneCalls = new Map();

// Rate limiter pour les tentatives de join de réunion (IP → {count, lastAttempt})
const meetingJoinRateLimiter = new Map();
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const RATE_LIMIT_MAX_ATTEMPTS = 10; // 10 tentatives par minute

/**
 * Vérifie si une IP a dépassé la limite de tentatives de join
 * @param {string} ip - Adresse IP du client
 * @returns {boolean} true si autorisé, false si rate limit atteint
 */
function checkMeetingJoinRateLimit(ip) {
  const now = Date.now();
  const record = meetingJoinRateLimiter.get(ip);

  if (!record) {
    meetingJoinRateLimiter.set(ip, { count: 1, lastAttempt: now });
    return true;
  }

  // Si la fenêtre de temps est expirée, réinitialiser
  if (now - record.lastAttempt > RATE_LIMIT_WINDOW) {
    meetingJoinRateLimiter.set(ip, { count: 1, lastAttempt: now });
    return true;
  }

  // Vérifier si la limite est atteinte
  if (record.count >= RATE_LIMIT_MAX_ATTEMPTS) {
    console.warn(`⚠️ Rate limit atteint pour IP ${ip}: ${record.count} tentatives`);
    return false;
  }

  // Incrémenter le compteur
  record.count++;
  record.lastAttempt = now;
  meetingJoinRateLimiter.set(ip, record);
  return true;
}

/**
 * Valide et sanitize une chaîne de caractères
 * @param {string} str - Chaîne à valider
 * @param {number} maxLength - Longueur maximale
 * @returns {string} Chaîne sanitizée
 */
function sanitizeString(str, maxLength = 1000) {
  if (typeof str !== 'string') return '';
  // Tronquer si trop long
  if (str.length > maxLength) str = str.substring(0, maxLength);
  // Supprimer les caractères dangereux
  return str.replace(/[<>]/g, '');
}

/**
 * Valide les données d'un message de réunion
 * @param {object} data - Données du message
 * @param {string} type - Type de message
 * @returns {object} {valid: boolean, reason: string}
 */
function validateMeetingMessage(data, type) {
  if (!data || typeof data !== 'object') {
    return { valid: false, reason: 'Données invalides' };
  }

  switch (type) {
    case 'meeting-create':
      if (!data.title || typeof data.title !== 'string' || data.title.length > 100) {
        return { valid: false, reason: 'Titre invalide (max 100 caractères)' };
      }
      if (data.description && typeof data.description === 'string' && data.description.length > 500) {
        return { valid: false, reason: 'Description trop longue (max 500 caractères)' };
      }
      if (data.scheduledAt && typeof data.scheduledAt !== 'number') {
        return { valid: false, reason: 'Date invalide' };
      }
      if (data.durationMin && (typeof data.durationMin !== 'number' || data.durationMin < 15 || data.durationMin > 480)) {
        return { valid: false, reason: 'Durée invalide (entre 15 et 480 minutes)' };
      }
      break;

    case 'meeting-join':
    case 'meeting-force-start':
      if (!data.code || typeof data.code !== 'string' || data.code.length > 20) {
        return { valid: false, reason: 'Code invalide' };
      }
      break;

    case 'meeting-cancel':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de réunion invalide' };
      }
      break;

    case 'meeting-approve':
    case 'meeting-reject':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de réunion invalide' };
      }
      if (!data.userId || typeof data.userId !== 'string' || data.userId.length > 100) {
        return { valid: false, reason: 'ID utilisateur invalide' };
      }
      break;

    case 'meeting-end':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de réunion invalide' };
      }
      break;

    case 'meeting-chat-message':
      if (!data.message || typeof data.message !== 'string' || data.message.length > 1000) {
        return { valid: false, reason: 'Message invalide (max 1000 caractères)' };
      }
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de réunion invalide' };
      }
      if (!data.roomId || typeof data.roomId !== 'string' || data.roomId.length > 100) {
        return { valid: false, reason: 'ID de salle invalide' };
      }
      break;

    case 'meeting-participant-state':
      if (!data.roomId || typeof data.roomId !== 'string' || data.roomId.length > 100) {
        return { valid: false, reason: 'ID de salle invalide' };
      }
      if (!data.userId || typeof data.userId !== 'string' || data.userId.length > 100) {
        return { valid: false, reason: 'ID utilisateur invalide' };
      }
      if (!data.state || typeof data.state !== 'object') {
        return { valid: false, reason: 'État invalide' };
      }
      break;

    default:
      break;
  }

  return { valid: true };
}

/**
 * Sanitize une chaîne pour éviter les injections XSS
 * NB : il existait DEUX définitions de sanitizeString ; la seconde écrasait
 * la première et rendait maxLength inopérant. Fusionnées ici.
 */
function escapeHtmlServer(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// =========================================================
// APPEL DE GROUPE — RoomManager (Style WhatsApp)
// =========================================================
/**
 * =========================================================
 *   GESTION DES APPELS DE GROUPE - SERVEUR
 * =========================================================
 * 
 * Classe RoomManager : Gère les salles d'appel de groupe en maillage (mesh)
 * 
 * ARCHITECTURE WEBRTC MESH :
 * - Chaque participant est connecté directement à tous les autres (maillage complet)
 * - Pas de serveur de médias central : les flux vidéo/audio circulent directement entre pairs
 * - Le serveur ne sert qu'à la signalisation (échange des offres/réponses SDP et candidats ICE)
 * 
 * COMPORTEMENT STYLE WHATSAPP :
 * - Pas d'hôte : la salle vit tant qu'au moins 1 participant est JOINED
 * - Chaque invité accepte ou refuse indépendamment
 * - Les invités peuvent rejoindre même après avoir refusé (tant que la salle est active)
 * - Chaque invitation expire après INVITE_TIMEOUT_MS (45 secondes)
 * 
 * ÉTATS D'UN PARTICIPANT :
 * - RINGING : L'utilisateur est invité et n'a pas encore répondu
 * - JOINED : L'utilisateur a accepté et participe activement à l'appel
 * - LEFT : L'utilisateur a quitté l'appel volontairement
 * - DECLINED : L'utilisateur a refusé l'invitation
 * - MISSED : L'invitation a expiré (l'utilisateur n'a pas répondu à temps)
 * 
 * CYCLE DE VIE D'UN PARTICIPANT :
 * RINGING -> JOINED -> LEFT
 * RINGING -> DECLINED
 * RINGING -> MISSED (expiration du timer)
 * DECLINED/MISSED/LEFT -> JOINED (rejoindre possible)
 * 
 * CAPACITÉ :
 * - Maximum 6 participants simultanés (JOINED + RINGING comptés ensemble)
 * - WhatsApp limite à 8, mais 6 est raisonnable pour le maillage complet
 */
class RoomManager {
  constructor() {
    // Map globale de toutes les salles actives
    // Clé : roomId (identifiant unique de la salle)
    // Valeur : { roomId, creatorId, isVideo, createdAt, participants: Map<userId, {state, invitedBy, inviteTimer}>, isMeeting: boolean }
    this.rooms = new Map();
    
    // Maximum de participants par salle (JOINED + RINGING)
    // Aligné sur le client (CallManager.GROUP_MAX_PARTICIPANTS = 6)
    // Limite pratique du maillage WebRTC (mesh) pour garder de bonnes performances
    this.MAX_PARTICIPANTS = 6;
    
    // Délai d'expiration d'une invitation (45 secondes comme WhatsApp)
    this.INVITE_TIMEOUT_MS = 45000;
    
    // Délai de grâce avant de marquer un utilisateur LEFT lors d'une déconnexion (30 secondes)
    this.DISCONNECT_GRACE_MS = 30000;
    
    // Map des timers de grâce pour les déconnexions (userId → timer)
    this.disconnectGraceTimers = new Map();
  }

  /**
   * =========================================================
   *   CRÉATION DE SALLE
   * =========================================================
   * 
   * Crée une nouvelle salle d'appel de groupe
   * 
   * UTILISATION : Quand un utilisateur lance un appel de groupe
   * - Le créateur est automatiquement ajouté comme JOINED
   * - L'ID de salle est généré : room_<timestamp>_<creatorId>
   * 
   * @param {string} creatorId - Identifiant unique du créateur de la salle
   * @param {boolean} isVideo - Type d'appel (true = vidéo, false = audio uniquement)
   * @returns {object} La salle créée avec tous ses détails
   */
  createRoom(creatorId, isVideo, isMeeting = false) {
    // Génération d'un ID unique pour la salle
    const roomId = `room_${Date.now()}_${creatorId}`;
    
    // Création de l'objet salle
    const room = {
      roomId,           // Identifiant unique de la salle
      creatorId,        // ID de l'utilisateur qui a créé la salle
      isVideo,          // true = appel vidéo, false = appel audio
      isMeeting,        // true = salle de réunion planifiée (ne ferme pas quand vide)
      createdAt: Date.now(),  // Timestamp de création
      endsAt: null,     // Timestamp de fin (pour les réunions)
      participants: new Map(), // Pour les réunions, salle vide au départ
    };
    
    // Pour les appels de groupe instantanés, le créateur est JOINED immédiatement
    // Pour les réunions, la salle est vide et chacun JOINED via group-join
    if (!isMeeting) {
      room.participants.set(creatorId, {
        state: "JOINED",
        invitedBy: creatorId,
        inviteTimer: null,
      });
    }
    
    // Ajout de la salle à la Map globale
    this.rooms.set(roomId, room);
    console.log(`🏠 Salle créée : ${roomId} par ${creatorId} (${isVideo ? "vidéo" : "audio"}) ${isMeeting ? "[RÉUNION]" : "[GROUPE]"}`);
    return room;
  }

  /**
   * =========================================================
   *   INVITATION DE PARTICIPANTS
   * =========================================================
   * 
   * Invite des utilisateurs à une salle existante
   * 
   * VALIDATIONS :
   * - L'inviteur doit être JOINED dans la salle
   * - L'invité ne doit pas déjà être JOINED ou RINGING dans cette salle
   * - L'invité ne doit pas être occupé dans une autre salle
   * - La salle ne doit pas être pleine (max 6 participants)
   * 
   * RÉINVITATION :
   * - Si un utilisateur a LEFT/DECLINED/MISSED, il peut être réinvité
   * - Son timer est réinitialisé et son état repasse à RINGING
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {Array<string>} invitedIds - Liste des identifiants à inviter
   * @param {string} inviterId - Identifiant de celui qui invite (doit être JOINED)
   * @returns {Array<{userId, success, reason}>} Résultat pour chaque invitation
   */
  invite(roomId, invitedIds, inviterId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return [];
    }

    // Garde-fou : invitedIds doit être un tableau
    const ids = Array.isArray(invitedIds) ? invitedIds : [];
    const results = [];
    const inviterState = room.participants.get(inviterId);

    // Vérifier que l'inviteur est JOINED (autorisation)
    if (!inviterState || inviterState.state !== "JOINED") {
      return ids.map((id) => ({
        userId: id,
        success: false,
        reason: "Non autorisé",
      }));
    }

    // Traitement de chaque invitation
    for (const invitedId of ids) {
      // Vérifier que l'invité n'est pas déjà dans la salle (sauf LEFT/DECLINED/MISSED qu'on peut réinviter)
      const existingParticipant = room.participants.get(invitedId);
      if (existingParticipant && (existingParticipant.state === "JOINED" || existingParticipant.state === "RINGING")) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "Déjà dans la salle",
        });
        continue;
      }

      // Vérifier que l'invité n'est pas déjà dans une autre salle (seulement JOINED/RINGING bloquent)
      if (this.isUserInAnyRoom(invitedId)) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "Occupé",
        });
        continue;
      }

      // Vérifier la capacité maximale de la salle
      const totalParticipants = room.participants.size;
      if (totalParticipants >= this.MAX_PARTICIPANTS) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "Salle pleine",
        });
        continue;
      }

      // Cas 1 : L'utilisateur existe déjà (LEFT/DECLINED/MISSED) -> réinviter
      if (existingParticipant) {
        // Annuler l'ancien timer d'invitation s'il existe
        if (existingParticipant.inviteTimer) {
          clearTimeout(existingParticipant.inviteTimer);
        }

        // Réinitialiser à RINGING avec nouveau timer d'expiration
        const inviteTimer = setTimeout(() => {
          this.markMissed(roomId, invitedId);
        }, this.INVITE_TIMEOUT_MS);

        existingParticipant.state = "RINGING";
        existingParticipant.invitedBy = inviterId;
        existingParticipant.inviteTimer = inviteTimer;

        console.log(`📩 ${invitedId} réinvité à la salle ${roomId} par ${inviterId} (état précédent: ${existingParticipant.state})`);
        results.push({
          userId: invitedId,
          success: true,
        });
      } else {
        // Cas 2 : Nouvel invité -> ajouter avec état RINGING
        const inviteTimer = setTimeout(() => {
          this.markMissed(roomId, invitedId);
        }, this.INVITE_TIMEOUT_MS);

        room.participants.set(invitedId, {
          state: "RINGING",
          invitedBy: inviterId,
          inviteTimer,
        });

        console.log(`📩 ${invitedId} invité à la salle ${roomId} par ${inviterId}`);
        results.push({
          userId: invitedId,
          success: true,
        });
      }
    }

    // Diffuser le roster mis à jour à tous les participants JOINED
    this.broadcastRoster(roomId);

    return results;
  }

  /**
   * =========================================================
   *   REJOINDRE UNE SALLE
   * =========================================================
   * 
   * Un utilisateur rejoint une salle (accepte l'invitation ou rejoint après avoir refusé)
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - Si l'utilisateur n'est pas dans la salle : vérifier la capacité
   * - Si l'utilisateur n'est pas dans la salle : vérifier qu'il n'est pas dans une autre salle
   * 
   * EFFETS :
   * - L'état passe à JOINED
   * - Le timer d'invitation est annulé
   * - Le roster est diffusé à tous les participants
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si rejoint avec succès, false sinon
   */
  join(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);

    // Cas 1 : L'utilisateur n'est pas encore dans la salle
    if (!participant) {
      // Vérifier la capacité maximale
      if (room.participants.size >= this.MAX_PARTICIPANTS) {
        return false;
      }

      // Vérifier qu'il n'est pas déjà dans une autre salle
      if (this.isUserInAnyRoom(userId)) {
        return false;
      }

      // Ajouter comme JOINED
      room.participants.set(userId, {
        state: "JOINED",
        invitedBy: userId,
        inviteTimer: null,
      });
      console.log(`👤 ${userId} a rejoint la salle ${roomId}`);
    } else {
      // Cas 2 : L'utilisateur est déjà dans la salle (LEFT/DECLINED/MISSED/RINGING)
      // Changer son état à JOINED
      // Annuler le timer d'invitation s'il existe
      if (participant.inviteTimer) {
        clearTimeout(participant.inviteTimer);
        participant.inviteTimer = null;
      }

      participant.state = "JOINED";
      console.log(`👤 ${userId} a rejoint la salle ${roomId} (état mis à jour)`);
    }

    // Diffuser le roster mis à jour à tous les participants JOINED
    this.broadcastRoster(roomId);

    return true;
  }

  /**
   * =========================================================
   *   REFUSER UNE INVITATION
   * =========================================================
   * 
   * Un utilisateur refuse une invitation d'appel de groupe
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit être en état RINGING
   * 
   * EFFETS :
   * - L'état passe à DECLINED
   * - Le timer d'invitation est annulé
   * - Le roster est diffusé à tous les participants
   * - La salle peut être fermée si plus personne n'est actif
   * 
   * NOTE : L'utilisateur peut être réinvité plus tard
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si refusé avec succès, false sinon
   */
  decline(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);
    if (!participant || participant.state !== "RINGING") {
      return false;
    }

    // Annuler le timer d'invitation
    if (participant.inviteTimer) {
      clearTimeout(participant.inviteTimer);
      participant.inviteTimer = null;
    }

    participant.state = "DECLINED";
    console.log(`🚫 ${userId} a refusé l'invitation à la salle ${roomId}`);

    // Diffuser le roster mis à jour à tous les participants JOINED
    this.broadcastRoster(roomId);

    // Vérifier si la salle doit être fermée (plus personne actif)
    this.checkRoomClosure(roomId);

    return true;
  }

  /**
   * =========================================================
   *   QUITTER UNE SALLE
   * =========================================================
   * 
   * Un utilisateur quitte volontairement une salle en cours d'appel
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit être dans la salle
   * 
   * EFFETS :
   * - L'état passe à LEFT
   * - Le timer d'invitation est annulé
   * - Le roster est diffusé à tous les participants
   * - La salle peut être fermée si plus personne n'est actif
   * 
   * NOTE : L'utilisateur peut être réinvité plus tard
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si quitté avec succès, false sinon
   */
  leave(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);
    if (!participant) {
      return false;
    }

    // Annuler le timer d'invitation s'il existe
    if (participant.inviteTimer) {
      clearTimeout(participant.inviteTimer);
      participant.inviteTimer = null;
    }

    participant.state = "LEFT";
    console.log(`👋 ${userId} a quitté la salle ${roomId}`);

    // Diffuser le roster mis à jour à tous les participants JOINED
    this.broadcastRoster(roomId);

    // Vérifier si la salle doit être fermée (plus personne actif)
    this.checkRoomClosure(roomId);

    return true;
  }

  /**
   * =========================================================
   *   MARQUER APPEL MANQUÉ
   * =========================================================
   * 
   * Marque un utilisateur comme MISSED quand son invitation expire
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit être en état RINGING
   * 
   * EFFETS :
   * - L'état passe à MISSED
   * - Le timer est supprimé
   * - Une notification FCM est envoyée (appel manqué)
   * - Le roster est diffusé à tous les participants
   * - La salle peut être fermée si plus personne n'est actif
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   */
  markMissed(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    const participant = room.participants.get(userId);
    if (!participant || participant.state !== "RINGING") {
      return;
    }

    participant.state = "MISSED";
    participant.inviteTimer = null;
    console.log(`⏰ Invitation expirée pour ${userId} dans la salle ${roomId}`);

    // Envoyer notification FCM d'appel manqué
    const user = users.get(userId);
    if (user?.pushToken) {
      envoyerNotificationAppelManque(
        user.pushToken,
        room.creatorId,
        room.isVideo,
        null, // Pas de notId spécifique pour les appels de groupe
      );
    }

    // Diffuser le roster mis à jour à tous les participants JOINED
    this.broadcastRoster(roomId);

    // Vérifier si la salle doit être fermée (plus personne actif)
    this.checkRoomClosure(roomId);
  }

  /**
   * =========================================================
   *   RÉCUPÉRER LE ROSTER
   * =========================================================
   * 
   * Récupère la liste de tous les participants avec leur état
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {Array<{userId, state}>} Roster ou null si salle inexistante
   */
  getRoster(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return null;
    }

    const roster = [];
    for (const [userId, data] of room.participants.entries()) {
        roster.push({
        userId,
        name: getUserDisplayName(userId),
        state: data.state,
      });
    }
    return roster;
  }

  /**
   * =========================================================
   *   COMPTER LES PARTICIPANTS ACTIFS
   * =========================================================
   * 
   * Compte le nombre de participants JOINED dans une salle
   * 
   * UTILISATION : Pour vérifier si l'appel est en cours
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {number} Nombre de participants JOINED
   */
  countJoined(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return 0;
    }

    let count = 0;
    for (const participant of room.participants.values()) {
      if (participant.state === "JOINED") {
        count++;
      }
    }
    return count;
  }

  /**
   * =========================================================
   *   COMPTER LES PARTICIPANTS EN ATTENTE
   * =========================================================
   * 
   * Compte le nombre de participants RINGING dans une salle
   * 
   * UTILISATION : Pour vérifier combien de personnes sont en train de sonner
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {number} Nombre de participants RINGING
   */
  countRinging(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return 0;
    }

    let count = 0;
    for (const participant of room.participants.values()) {
      if (participant.state === "RINGING") {
        count++;
      }
    }
    return count;
  }

  /**
   * =========================================================
   *   DIFFUSER LE ROSTER
   * =========================================================
   * 
   * Diffuse le roster à tous les participants JOINED d'une salle
   * 
   * BUT : Informer tous les participants actifs des changements
   *       (quelqu'un a rejoint, quitté, refusé, etc.)
   * 
   * MESSAGE : { type: "group-roster", roomId, roster }
   * 
   * IMPORTANT : 
   * - Seuls les participants JOINED reçoivent le message
   * - Le roster envoyé ne contient QUE les participants JOINED
   *   (pas RINGING, LEFT, DECLINED, MISSED) pour éviter que les participants
   *   existants ne voient l'interface de ceux qui sonnent
   * 
   * @param {string} roomId - Identifiant de la salle
   */
  broadcastRoster(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    // IMPORTANT : Filtrer le roster pour n'envoyer que les participants JOINED
    // Cela évite que les participants existants ne voient ceux qui sonnent
    const joinedRoster = [];
    for (const [userId, data] of room.participants.entries()) {
      if (data.state === "JOINED") {
          joinedRoster.push({
          userId,
          name: getUserDisplayName(userId),
          state: data.state,
        });
      }
    }

    const message = {
      type: "group-roster",
      roomId,
      roster: joinedRoster,
    };

    // Envoyer uniquement aux participants JOINED
    for (const [userId, data] of room.participants.entries()) {
      if (data.state === "JOINED") {
        const user = users.get(userId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify(message));
        }
      }
    }
  }

  /**
   * =========================================================
   *   VÉRIFIER LA FERMETURE DE SALLE
   * =========================================================
   * 
   * Vérifie si une salle doit être fermée et la ferme si nécessaire
   * 
   * CONDITION DE FERMETURE :
   * - Pour les salles de groupe instantanés : countJoined === 0 ET countRinging === 0
   * - Pour les salles de réunion : endsAt dépassé
   * 
   * @param {string} roomId - Identifiant de la salle
   */
  checkRoomClosure(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    const joinedCount = this.countJoined(roomId);
    const ringingCount = this.countRinging(roomId);
    const now = Date.now();

    // Pour les réunions : fermer seulement si endsAt est dépassé
    if (room.isMeeting) {
      if (room.endsAt && now > room.endsAt) {
        this.closeRoom(roomId, "Durée de réunion expirée");
      }
      return;
    }

    // Pour les groupes instantanés : fermer si vide
    if (joinedCount === 0 && ringingCount === 0) {
      this.closeRoom(roomId, "Plus aucun participant");
    }
  }

  /**
   * =========================================================
   *   FERMER UNE SALLE
   * =========================================================
   *
   * Ferme une salle et notifie tous les participants
   *
   * EFFETS :
   * - Annule tous les timers d'invitation
   * - Notifie tous les participants (y compris LEFT, DECLINED, MISSED)
   * - Supprime la salle de la Map globale
   * - Notifie le MeetingManager si c'est une salle de réunion
   *
   * MESSAGE : { type: "group-ended", roomId, reason }
   *
   * @param {string} roomId - Identifiant de la salle
   * @param {string} reason - Raison de la fermeture
   */
  closeRoom(roomId, reason) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    console.log(`🗑️ Fermeture de la salle ${roomId} : ${reason}`);

    // Annuler tous les timers d'invitation en cours
    for (const participant of room.participants.values()) {
      if (participant.inviteTimer) {
        clearTimeout(participant.inviteTimer);
      }
    }

    // Notifier tous les participants (y compris LEFT, DECLINED, MISSED)
    const message = {
      type: "group-ended",
      roomId,
      reason,
    };

    for (const userId of room.participants.keys()) {
      const user = users.get(userId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify(message));
      }
    }

    // Supprimer la salle de la Map globale
    this.rooms.delete(roomId);

    // Notifier le MeetingManager si c'est une salle de réunion
    if (typeof meetingManager !== 'undefined') {
      meetingManager.markEndedByRoom(roomId);
    }
  }

  /**
   * =========================================================
   *   CRÉER UNE SALLE DE RÉUNION (VIDE)
   * =========================================================
   * 
   * Crée une salle vide pour une réunion planifiée
   * 
   * @param {string} meetingId - ID de la réunion
   * @param {boolean} isVideo - Type d'appel
   * @param {number} endsAt - Timestamp de fin
   * @returns {object} La salle créée
   */
  createMeetingRoom(meetingId, isVideo, endsAt) {
    const roomId = `room_meeting_${meetingId}`;
    
    const room = {
      roomId,
      creatorId: null, // Pas de créateur pour les réunions
      isVideo,
      isMeeting: true,
      createdAt: Date.now(),
      endsAt,
      participants: new Map(), // Salle vide
    };
    
    this.rooms.set(roomId, room);
    console.log(`🏠 Salle de réunion créée : ${roomId} (fin à ${new Date(endsAt).toISOString()})`);
    return room;
  }

  /**
   * =========================================================
   *   VÉRIFIER SI UTILISATEUR OCCUPÉ
   * =========================================================
   * 
   * Vérifie si un utilisateur est activement dans une salle
   * 
   * CONDITIONS :
   * - Retourne true si l'utilisateur est JOINED ou RINGING dans une salle
   * - LEFT / DECLINED / MISSED ne bloquent pas les nouvelles invitations
   * 
   * UTILISATION : Empêcher un utilisateur d'être invité à une autre salle
   *             alors qu'il est déjà occupé
   * 
  */
  // A deliberate meeting join moves the user out of any previous call room.
  leaveUserFromOtherRooms(userId, keepRoomId) {
    for (const [roomId, room] of this.rooms.entries()) {
      if (roomId === keepRoomId) continue;
      const participant = room.participants.get(userId);
      if (participant && (participant.state === "JOINED" || participant.state === "RINGING")) {
        this.leave(roomId, userId);
        console.log(`[MEETING] Moved ${userId} out of previous room ${roomId}`);
      }
    }
  }

  /**
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si l'utilisateur est JOINED ou RINGING dans une salle
   */
  isUserInAnyRoom(userId) {
    for (const room of this.rooms.values()) {
      const p = room.participants.get(userId);
      if (p && (p.state === "JOINED" || p.state === "RINGING")) {
        return true;
      }
    }
    return false;
  }

  /**
   * =========================================================
   *   VÉRIFIER SI UTILISATEUR DANS SALLE SPÉCIFIQUE
   * =========================================================
   * 
   * Vérifie si un utilisateur est dans une salle spécifique avec un état JOINED
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si l'utilisateur est JOINED dans la salle
   */
  isJoinedInRoom(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }
    const participant = room.participants.get(userId);
    return participant && participant.state === "JOINED";
  }

  /**
   * =========================================================
   *   RÉCUPÉRER LES SALLES D'UN UTILISATEUR
   * =========================================================
   * 
   * Récupère toutes les salles dans lesquelles un utilisateur participe
   * 
   * UTILISATION : Pour quitter toutes les salles lors d'une déconnexion
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {Array<string>} Liste des roomId des salles de l'utilisateur
   */
  getUserRooms(userId) {
    const userRooms = [];
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.participants.has(userId)) {
        userRooms.push(roomId);
      }
    }
    return userRooms;
  }

  /**
   * =========================================================
   *   MARQUER UTILISATEUR PARTI TOUTES LES SALLES
   * =========================================================
   * 
   * Marque un utilisateur comme LEFT dans toutes ses salles AVEC un délai de grâce
   * 
   * UTILISATION : Appelé automatiquement lors d'une déconnexion WebSocket
   *             pour nettoyer proprement l'état de l'utilisateur
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   */
  markLeftInAllRooms(userId) {
    const userRooms = this.getUserRooms(userId);
    
    // Annuler le timer de grâce existant si présent
    const existingTimer = this.disconnectGraceTimers.get(userId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    
    // Démarrer un nouveau timer de grâce
    const graceTimer = setTimeout(() => {
      console.log(`⏰ Délai de grâce expiré pour ${userId}, marquage LEFT dans toutes les salles`);
      for (const roomId of userRooms) {
        this.leave(roomId, userId);
      }
      this.disconnectGraceTimers.delete(userId);
    }, this.DISCONNECT_GRACE_MS);
    
    this.disconnectGraceTimers.set(userId, graceTimer);
    console.log(`⏰ Délai de grâce de ${this.DISCONNECT_GRACE_MS / 1000}s démarré pour ${userId}`);
  }

  /**
   * =========================================================
   *   ANNULER LE DÉLAI DE GRÂCE
   * =========================================================
   * 
   * Annule le timer de grâce si l'utilisateur se reconnecte
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   */
  cancelGracePeriod(userId) {
    const timer = this.disconnectGraceTimers.get(userId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectGraceTimers.delete(userId);
      console.log(`✅ Délai de grâce annulé pour ${userId} (reconnexion)`);
    }
  }
}

// =========================================================
// RÉUNIONS PLANIFIÉES — MeetingManager
// =========================================================
/**
 * =========================================================
 *   GESTION DES RÉUNIONS PLANIFIÉES - SERVEUR
 * =========================================================
 *
 * Classe MeetingManager : Gère les réunions planifiées (type Google Meet)
 *
 * ARCHITECTURE :
 * - Les réunions sont persistées dans Firebase Firestore (collection "meetings")
 * - À l'heure programmée, la réunion ouvre une salle live via RoomManager
 * - Les participants rejoignent via un code court unique (ex: ABC-123-XYZ)
 *
 * ÉTATS D'UNE RÉUNION :
 * - scheduled : Réunion programmée, pas encore commencée
 * - live : Réunion en cours (salle live ouverte)
 * - ended : Réunion terminée (tous partis ou time-out)
 * - cancelled : Réunion annulée par l'hôte
 *
 * RÈGLES MÉTIER :
 * - Fenêtre d'accès : 15 minutes avant scheduledAt jusqu'à endsAt
 * - Host = créateur (seul peut annuler)
 * - Code unique non devinable (9 caractères alphanumériques)
 * - MAX participants = 6 (aligné sur CallManager.GROUP_MAX_PARTICIPANTS, mesh WebRTC)
 * - Transition scheduled→live automatique à l'heure ou premier join
 */
class MeetingManager {
  constructor() {
    // Fenêtre d'accès avant l'heure programmée (15 minutes)
    this.ACCESS_WINDOW_BEFORE_MS = 15 * 60 * 1000;

    // Code unique déjà utilisés (éviter collisions)
    this.usedCodes = new Set();

    // Map en RAM pour les timers de transition scheduled→live
    this.scheduleTimers = new Map();
  }

  normalizeCode(code) {
    if (!code && code !== 0) return "";
    const cleaned = String(code).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleaned) return "";
    if (cleaned.length === 9) {
      return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6, 9)}`;
    }
    if (cleaned.length === 11) {
      return cleaned.replace(/(.{3})(?=.)/g, "$1-");
    }
    return cleaned;
  }

  /**
   * =========================================================
   *   GÉNÉRER UN CODE COURT UNIQUE
   * =========================================================
   *
   * Génère un code court de 9 caractères (format: XXX-XXX-XXX)
   * Utilise crypto.randomBytes (cryptographiquement sécurisé)
   * Caractères sans ambiguïté : pas de 0/O/1/I
   *
   * @returns {string} Code unique (ex: "ABC-123-XYZ")
   */
  _generateCode() {
    const chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32 caractères, sans 0/O/1/I
    let code;
    let attempts = 0;
    const maxAttempts = 100;

    do {
      // 9 octets aléatoires cryptographiquement sûrs : 1 octet par caractère
      const bytes = crypto.randomBytes(9);
      const parts = [];
      for (let i = 0; i < 3; i++) {
        let part = "";
        for (let j = 0; j < 3; j++) {
          // Modulo 32 : sans biais notable car 256 % 32 === 0
          part += chars.charAt(bytes[i * 3 + j] % chars.length);
        }
        parts.push(part);
      }
      code = parts.join("-");
      attempts++;
      
      // Vérifier dans le set local (optimisation)
      if (!this.usedCodes.has(code)) {
        this.usedCodes.add(code);
        return code;
      }
    } while (attempts < maxAttempts);

    throw new Error("Impossible de générer un code unique après 100 tentatives");
  }

  /**
   * =========================================================
   *   CRÉER UNE RÉUNION
   * =========================================================
   *
   * Crée une nouvelle réunion planifiée et la persiste dans Firestore
   *
   * @param {object} params - Paramètres de la réunion
   * @param {string} params.title - Titre de la réunion
   * @param {number} params.scheduledAt - Timestamp de l'heure programmée
   * @param {number} params.durationMin - Durée en minutes
   * @param {boolean} params.isVideo - true = vidéo, false = audio
   * @param {string} params.createdBy - ID du créateur (host)
   * @param {Array<string>} params.participants - Liste des participants invités
   * @returns {Promise<object>} Réunion créée avec meetingId, code, link
   */
  async create({ title, description, scheduledAt, durationMin, isVideo, createdBy, participants, accessPolicy }) {
    // Validation des paramètres
    if (!title || title.trim().length === 0) {
      return { success: false, reason: "Le titre est requis" };
    }

    if (title.length > 100) {
      return { success: false, reason: "Le titre ne peut pas dépasser 100 caractères" };
    }

    if (description && description.length > 500) {
      return { success: false, reason: "La description ne peut pas dépasser 500 caractères" };
    }

    // Validation de la date: doit être dans le futur OU dans les 5 dernières secondes (réunion immédiate)
    const now = Date.now();
    if (!scheduledAt || (scheduledAt <= now - 5000 && scheduledAt < now + 60000)) {
      return { success: false, reason: "L'heure doit être dans le futur (au moins 1 minute)" };
    }

    if (!durationMin || durationMin < 15 || durationMin > 480) {
      return { success: false, reason: "La durée doit être entre 15 et 480 minutes" };
    }

    if (participants && (!Array.isArray(participants) || participants.length > 14)) {
      return { success: false, reason: "Maximum 14 participants" };
    }
    
    const meetingId = `meeting_${Date.now()}_${createdBy}`;
    const code = await this._generateCode();
    const endsAt = scheduledAt + (durationMin * 60 * 1000);
    const link = `https://app-appel.onrender.com/join/${code}`;

    const meeting = {
      meetingId,
      code,
      title: title.trim(),
      description: description ? description.trim() : "",
      scheduledAt,
      durationMin,
      endsAt,
      isVideo: !!isVideo,
      createdBy,
      participants: participants || [],
      status: "scheduled",
      engine: MEETINGS_ENGINE, // "mesh" | "livekit" (piloté par MEETINGS_ENGINE)
      roomId: null,
      waitingUsers: [],
      accessPolicy: accessPolicy || "direct", // "direct" ou "approval"
      pendingRequests: [], // Demandes d'accès en attente
      approvedUsers: [], // Users déjà approuvés (reconnexion)
      createdAt: Date.now(),
      link,
      success: true,
    };

    // Persister dans Firestore
    await db.collection("meetings").doc(meetingId).set(meeting);

    // Programmer les notifications de rappel
    this._scheduleMeetingNotifications(meetingId, scheduledAt, participants || []);

    console.log(`📅 Réunion créée: ${meetingId} avec code ${code}`);

    return meeting;
  }

  /**
   * =========================================================
   *   PROGRAMMER LES NOTIFICATIONS DE RAPPEL
   * =========================================================
   */
  _scheduleMeetingNotifications(meetingId, scheduledAt, participants) {
    const reminderTime = scheduledAt - (10 * 60 * 1000); // 10 min avant
    const now = Date.now();
    
    // Rappel T-10 min
    if (reminderTime > now) {
      safeSetTimeout(async () => {
        try {
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (doc.exists && doc.data().status === "scheduled") {
          const meeting = doc.data();
          const message = {
            type: "meeting-reminder",
            meetingId,
            code: meeting.code,
            title: meeting.title,
            scheduledAt: meeting.scheduledAt,
          };

          for (const userId of participants) {
            const user = users.get(userId);
            if (user?.pushToken) {
              await envoyerNotificationPush(
                user.pushToken,
                "Rappel de réunion",
                `${meeting.title} commence dans 10 minutes`,
                meeting.code,
                null,
                false,
                null,
                "meeting-reminder"
              );
            }
          }
        }
        } catch (error) {
          console.error(`❌ Erreur notification rappel ${meetingId} :`, error);
        }
      }, reminderTime - now);
    }
    
    // Notification "commence maintenant" à l'heure H
    if (scheduledAt > now) {
      safeSetTimeout(async () => {
        try {
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (doc.exists && doc.data().status === "scheduled") {
          const meeting = doc.data();
          const message = {
            type: "meeting-start",
            meetingId,
            code: meeting.code,
            title: meeting.title,
          };

          for (const userId of participants) {
            const user = users.get(userId);
            if (user?.pushToken) {
              await envoyerNotificationPush(
                user.pushToken,
                "Réunion en cours",
                `${meeting.title} commence maintenant`,
                meeting.code,
                null,
                false,
                null,
                "meeting-start"
              );
            }
          }
        }
        } catch (error) {
          console.error(`❌ Erreur notification démarrage ${meetingId} :`, error);
        }
      }, scheduledAt - now);
    }
  }

  /**
   * =========================================================
   *   ENVOYER MEETING-ENDED À TOUS LES PARTICIPANTS
   * =========================================================
   */
  async _sendMeetingEnded(meetingId, reason) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return;
    
    const meeting = doc.data();
    const message = {
      type: "meeting-ended",
      meetingId,
      reason,
    };
    
    // Envoyer à tous les participants enregistrés
    for (const userId of meeting.participants) {
      const user = users.get(userId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify(message));
      }
    }
  }

  /**
   * =========================================================
   *   RÉCUPÉRER UNE RÉUNION PAR CODE
   * =========================================================
   *
   * @param {string} code - Code de la réunion (normalisé : majuscules, sans tirets)
   * @returns {Promise<object|null>} Réunion ou null si introuvable
   */
  async getByCode(code) {
    const normalizedCode = this.normalizeCode(code);
    const normalizedDigits = normalizedCode.replace(/-/g, "");
    const candidateCodes = [...new Set([
      normalizedCode,
      normalizedDigits,
      code ? String(code).trim() : "",
      code ? String(code).trim().toUpperCase() : "",
    ].filter(Boolean))];

    // Utiliser une requête where pour optimiser (nécessite un index Firestore sur 'code')
    // Fallback: si la requête échoue, utiliser la méthode get() complète
    try {
      for (const candidate of candidateCodes) {
        const snapshot = await db.collection("meetings").where("code", "==", candidate).limit(1).get();
        if (!snapshot.empty) {
          const doc = snapshot.docs[0];
          return { id: doc.id, ...doc.data() };
        }
      }
    } catch (error) {
      console.warn("⚠️ Index Firestore sur 'code' manquant, utilisation du fallback");
    }

    try {
      const snapshot = await db.collection("meetings").get();
      const doc = snapshot.docs.find((d) => {
        const currentCode = d.data().code;
        if (!currentCode) return false;
        return this.normalizeCode(currentCode).replace(/-/g, "") === normalizedDigits;
      });
      if (doc) {
        return { id: doc.id, ...doc.data() };
      }
    } catch (error) {
      console.error("❌ Erreur fallback getByCode:", error);
    }

    return null;
  }

  async _addWaitingUser(meetingId, userId) {
    // arrayUnion : atomique — deux arrivées simultanées ne s'écrasent plus
    // (précédemment read-modify-write → lost update, un utilisateur pouvait
    // disparaître de la liste et ne jamais être intégré à la salle live).
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: FieldValue.arrayUnion(userId),
    });
  }

  async _removeWaitingUser(meetingId, userId) {
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: FieldValue.arrayRemove(userId),
    });
  }

  async _addPendingRequest(meetingId, userId) {
    const meetingDoc = await db.collection("meetings").doc(meetingId).get();
    if (!meetingDoc.exists) return;

    const current = meetingDoc.data();
    const pendingRequests = Array.isArray(current.pendingRequests) ? current.pendingRequests.filter(Boolean) : [];

    // Vérifier si déjà en attente (la liste contient des objets, impossible avec arrayUnion)
    if (pendingRequests.some(req => req.userId === userId)) {
      return;
    }

    await db.collection("meetings").doc(meetingId).update({
      pendingRequests: FieldValue.arrayUnion({
        userId,
        requestedAt: Date.now(),
      }),
    });
  }

  async _removePendingRequest(meetingId, userId) {
    const meetingDoc = await db.collection("meetings").doc(meetingId).get();
    if (!meetingDoc.exists) return;

    const current = meetingDoc.data();
    const pendingRequests = Array.isArray(current.pendingRequests) ? current.pendingRequests.filter(Boolean) : [];
    const requestToRemove = pendingRequests.find((req) => req.userId === userId);
    if (!requestToRemove) return;

    await db.collection("meetings").doc(meetingId).update({
      pendingRequests: FieldValue.arrayRemove(requestToRemove),
    });
  }

  async _notifyHostOfPendingRequest(meetingId, userId, hostId, title) {
    const hostUser = users.get(hostId);
    if (hostUser?.ws && hostUser.ws.readyState === WebSocket.OPEN) {
      hostUser.ws.send(JSON.stringify({
        type: "meeting-pending-request",
        meetingId,
        userId,
        title,
      }));
      console.log(`📅 Notification de demande d'accès envoyée à l'hôte ${hostId}`);
    }
  }

  async _notifyWaitingUsersStarted(meetingId, roomId, title, isVideo, excludeUserId = null, waitingUsersParam = null) {
    const room = roomManager.rooms.get(roomId);

    // Utiliser la liste passée en paramètre si disponible, sinon la lire depuis Firestore
    let waitingUsers = waitingUsersParam;
    if (!waitingUsers) {
      const meetingDoc = await db.collection("meetings").doc(meetingId).get();
      if (!meetingDoc.exists) return;

      const meeting = meetingDoc.data();
      waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    }

    // Lire la politique d'accès
    const meetingSnap = await db.collection("meetings").doc(meetingId).get();
    const meetingData = meetingSnap.exists ? meetingSnap.data() : {};
    const needsApproval = meetingData.accessPolicy === "approval";

    // Préparer la map des notifications pour Firestore
    const notifiedUsers = {};
    for (const waitingUserId of waitingUsers) {
      if (excludeUserId && waitingUserId === excludeUserId) continue;

      // Mode approbation : ne PAS auto-joindre — demander l'accord de l'hôte
      if (needsApproval) {
        await this._addPendingRequest(meetingId, waitingUserId);
        await this._notifyHostOfPendingRequest(meetingId, waitingUserId, meetingData.createdBy || excludeUserId, title);
        const user = users.get(waitingUserId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify({
            type: "meeting-pending-approval",
            meetingId,
            reason: "En attente d'approbation de l'hôte",
          }));
        }
        notifiedUsers[waitingUserId] = true;
        continue;
      }

      // Mode direct : rejoindre immédiatement la salle live
      if (room) {
        // Leave this meeting's waiting room before adding the participant live.
        const waitingRoomId = `room_waiting_${meetingId}`;
        const waitingRoom = roomManager.rooms.get(waitingRoomId);
        if (waitingRoom?.participants.has(waitingUserId)) {
          roomManager.leave(waitingRoomId, waitingUserId);
        }
        roomManager.join(roomId, waitingUserId);
        // Vérifier le résultat réel du join : sans cela, un utilisateur occupé
        // ou une salle pleine recevait meeting-joined sans être dans la salle
        // (écran "Connexion..." figé).
        if (!room.participants.has(waitingUserId)) {
          notifiedUsers[waitingUserId] = false;
          continue;
        }
      }

      const user = users.get(waitingUserId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify({
          type: "meeting-joined",
          meetingId,
          roomId,
          isVideo,
          title,
          code: meetingData.code,
          createdBy: excludeUserId,
          engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (meetingData.engine || MEETINGS_ENGINE),
        }));
        notifiedUsers[waitingUserId] = true;
      } else {
        notifiedUsers[waitingUserId] = false;
      }
    }

    // Mettre à jour Firestore avec le statut de notification
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: [],
      notifiedUsers: notifiedUsers,
      roomId: roomId,
      status: "live"
    });

    // Ne vider waitingUsers que si on ne l'a pas déjà fait dans forceStart
    if (!waitingUsersParam) {
      await db.collection("meetings").doc(meetingId).update({ waitingUsers: [] });
    }
  }

  /**
   * =========================================================
   *   DÉMARRER FORCÉMENT UNE RÉUNION (CRÉATEUR)
   * =========================================================
   *
   * Permet au créateur de démarrer la réunion avant l'heure programmée
   * (comme Google Meet)
   *
   * IMPORTANT : Recalculate endsAt = now + duration (Google Meet behaviour)
   *
   * @param {string} code - Code de la réunion
   * @param {string} userId - ID du créateur
   * @returns {Promise<object>} Résultat
   */
  async forceStart(code, userId) {
    const meeting = await this.getByCode(code);

    if (!meeting) {
      return { success: false, reason: "Code invalide" };
    }

    if (meeting.createdBy !== userId) {
      return { success: false, reason: "Non autorisé" };
    }

    if (meeting.status === "cancelled") {
      return { success: false, reason: "Réunion annulée" };
    }

    if (meeting.status === "ended") {
      return { success: false, reason: "Réunion terminée" };
    }

    if (meeting.status === "live" && meeting.roomId) {
      // Déjà live, retourner la salle existante
      return {
        success: true,
        meetingId: meeting.id,
        roomId: meeting.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
        
      };
    }

    // Recalculer endsAt = maintenant + durée (comportement Google Meet)
    const newEndsAt = Date.now() + (meeting.durationMin * 60 * 1000);

    // Sauvegarder la liste des utilisateurs en attente AVANT de la vider
    const meetingDoc = await db.collection("meetings").doc(meeting.id).get();
    const currentMeeting = meetingDoc.data();
    const waitingUsers = Array.isArray(currentMeeting.waitingUsers) ? currentMeeting.waitingUsers.filter(Boolean) : [];

    // Créer la salle live immédiatement comme une vraie salle de réunion vide,
    // puis ajouter explicitement l'hôte pour éviter le cas où la réunion est créée
    // sans participant malgré des personnes déjà en attente.
    const room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, newEndsAt);
    roomManager.leaveUserFromOtherRooms(userId, room.roomId);
    roomManager.join(room.roomId, userId);

    // Mettre à jour Firestore avec le nouveau endsAt
    await db.collection("meetings").doc(meeting.id).update({
      status: "live",
      roomId: room.roomId,
      endsAt: newEndsAt,
      waitingUsers: [],
    });

    await this._removeWaitingUser(meeting.id, userId);
    // NOTE : notifyWaitingMusicStopped + _notifyWaitingUsersStarted +
    // meeting-host-started sont exécutés APRÈS l'envoi de la réponse
    // meeting-joined à l'hôte (postJoin ci-dessous) — sinon les invités
    // basculent dans la salle live pendant que le client de l'hôte n'a pas
    // encore de groupRoomId : ses signaux WebRTC sont jetés et il reste
    // hors connexion (les invités, eux, se connectent entre eux).

    console.log(`📅 Réunion ${meeting.id} démarrée manuellement (salle ${room.roomId}), fin à ${new Date(newEndsAt).toISOString()}`);

    // Le transfert des utilisateurs en attente vers la salle live n'est PAS
    // exécuté ici : la réponse meeting-joined doit d'abord atteindre l'hôte
    // (voir handoffWaitingUsers et le handler meeting-force-start).
    return {
      success: true,
      meetingId: meeting.id,
      roomId: room.roomId,
      isVideo: meeting.isVideo,
      title: meeting.title,
      code: meeting.code,
      createdBy: meeting.createdBy,
      // Exécuté par le handler UNIQUEMENT APRÈS l'envoi de la réponse à l'hôte
      postJoin: {
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        accessPolicy: currentMeeting.accessPolicy || meeting.accessPolicy,
        waitingUsers,
      },
    };
  }

  /**
   * =========================================================
   *   TRANSFERT DE LA SALLE D'ATTENTE VERS LA SALLE LIVE
   * =========================================================
   *
   * À appeler UNIQUEMENT APRÈS que la réponse meeting-joined a été envoyée
   * à l'hôte (ordre critique) : sinon les invités basculent dans la salle
   * live et démarrent leur maillage WebRTC pendant que le client de l'hôte
   * n'a pas encore de groupRoomId — ses signaux sont jetés et il reste
   * hors connexion (les invités, eux, se connectent entre eux).
   *
   * @param {object} postJoin - { meetingId, roomId, isVideo, title, accessPolicy, waitingUsers }
   * @param {string} hostUserId - ID de l'hôte
   */
  async handoffWaitingUsers(postJoin, hostUserId) {
    const { meetingId, roomId, isVideo, title, accessPolicy, waitingUsers } = postJoin;
    try {
      // 1) Arrêter la musique d'attente chez tout le monde
      notifyWaitingMusicStopped(meetingId, waitingUsers, hostUserId);

      // 2) Notifier et/ou intégrer les utilisateurs en attente
      //    (mode direct: les rejoint ; mode approval: demandes en attente)
      await this._notifyWaitingUsersStarted(meetingId, roomId, title, isVideo, hostUserId, waitingUsers);

      // 3) Filet de sécurité pour anciens clients : "l'hôte a démarré"
      if (accessPolicy !== "approval") {
        for (const waitingUserId of waitingUsers) {
          const user = users.get(waitingUserId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify({
              type: "meeting-host-started",
              meetingId,
              roomId,
              hostId: hostUserId,
              title,
              isVideo,
            }));
          }
        }
      }
    } catch (error) {
      console.error(`❌ Erreur transfert salle d'attente -> live (${meetingId}) :`, error);
    }
  }

  /**
   * =========================================================
   *   REJOINDRE UNE RÉUNION
   * =========================================================
   *
   * Valide l'accès à une réunion et ouvre la salle live si nécessaire
   *
   * VALIDATIONS :
   * - La réunion doit exister
   * - Statut doit être scheduled ou live
   * - Doit être dans la fenêtre d'accès (15 min avant → endsAt)
   *
   * TRANSITION :
   * - Si status=scheduled et dans la fenêtre → passer à live, créer salle RoomManager
   * - Si status=live → retourner roomId existant (recréer salle si n'existe pas en RAM)
   *
   * @param {string} code - Code de la réunion
   * @param {string} userId - ID de l'utilisateur qui rejoint
   * @returns {Promise<object>} Résultat (waiting, joined, error)
   */
  async join(code, userId) {
    const normalizedCode = this.normalizeCode(code);
    const meeting = await this.getByCode(normalizedCode);

    if (!meeting) {
      return { success: false, reason: "Code invalide" };
    }

    if (meeting.status === "cancelled") {
      return { success: false, reason: "Réunion annulée" };
    }

    if (meeting.status === "ended") {
      return { success: false, reason: "Réunion terminée" };
    }

    const now = Date.now();
    const meetingStart = meeting.scheduledAt;

    console.log(`📅 [MEETING] join() - code: ${code}, userId: ${userId}`);
    console.log(`📅 [MEETING] - scheduledAt: ${new Date(meeting.scheduledAt).toISOString()}`);
    console.log(`📅 [MEETING] - now: ${new Date(now).toISOString()}`);
    console.log(`📅 [MEETING] - status: ${meeting.status}`);
    console.log(`📅 [MEETING] - isCreator: ${meeting.createdBy === userId}`);

    const isCreator = meeting.createdBy === userId;
    const canStartEarly = isCreator && now < meetingStart;
    const approvedUsers = Array.isArray(meeting.approvedUsers) ? meeting.approvedUsers : [];
    const isApproved = approvedUsers.includes(userId);

    // Trop tard : réunion expirée
    if (now > meeting.endsAt) {
      await this._updateStatus(meeting.id, "ended");
      return { success: false, reason: "Réunion expirée" };
    }

    // Politique d'approbation : TOUJOURS avant la salle d'attente / join live
    // (sauf hôte et utilisateurs déjà approuvés)
    if (meeting.accessPolicy === "approval" && !isCreator && !isApproved) {
      await this._addPendingRequest(meeting.id, userId);
      await this._notifyHostOfPendingRequest(meeting.id, userId, meeting.createdBy, meeting.title);
      console.log(`📅 [MEETING] - Demande d'approbation pour ${userId}`);
      return {
        success: false,
        status: "pending_approval",
        reason: "En attente d'approbation de l'hôte",
        meetingId: meeting.id,
        title: meeting.title,
      };
    }

    // RÉUNION DÉJÀ LIVE : rejoindre DIRECTEMENT la salle en cours, JAMAIS la
    // salle d'attente. Cas principal : l'hôte a démarré en avance, et un
    // participant arrive alors que l'heure programmée n'est pas encore
    // atteinte — l'ancien code le renvoyait en salle d'attente jusqu'à
    // scheduledAt alors que la réunion tournait déjà.
    if (meeting.status === "live" && meeting.roomId && now <= meeting.endsAt) {
      let room = roomManager.rooms.get(meeting.roomId);
      if (!room) {
        console.log(`📅 Salle ${meeting.roomId} introuvable en RAM, recréation...`);
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
      }
      // Quitter la salle d'attente éventuelle (arrivé avant l'hôte)
      roomManager.leaveUserFromOtherRooms(userId, meeting.roomId);
      const joinedNow = roomManager.join(meeting.roomId, userId);
      if (!joinedNow) {
        return { success: false, reason: "Salle pleine ou utilisateur occupé" };
      }
      // Nettoyer la liste d'attente Firestore (non bloquant)
      db.collection("meetings").doc(meeting.id).update({
        waitingUsers: FieldValue.arrayRemove(userId),
      }).catch((error) => console.warn("⚠️ Purge waitingUsers:", error.message));
      console.log(`📅 Réunion ${meeting.id} déjà live : ${userId} rejoint directement la salle`);
      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
      };
    }

    // TROP TÔT (mode direct uniquement, ou déjà approuvé) : salle d'attente
    if (now < meetingStart && !isCreator) {
      const waitTimeMs = meetingStart - now;
      const waitTimeMin = Math.ceil(waitTimeMs / 60000);
      await this._addWaitingUser(meeting.id, userId);
      // Salle temporaire r?serv?e aux visiteurs; son identifiant n'est jamais
      // transmis ? l'h?te, qui ne peut donc pas voir leurs flux vid?o.
      const waitingRoomId = `room_waiting_${meeting.id}`;
      if (!roomManager.rooms.has(waitingRoomId)) {
        roomManager.rooms.set(waitingRoomId, { roomId: waitingRoomId, creatorId: null, isVideo: meeting.isVideo, isMeeting: true, isWaitingRoom: true, createdAt: now, endsAt: meeting.endsAt, participants: new Map() });
      }
      console.log(`📅 [MEETING] - En attente de démarrage : ${waitTimeMin}min restantes`);
      return {
        success: false,
        status: "waiting",
        reason: "Réunion pas encore commencée",
        waitTimeMs,
        waitTimeMin,
        scheduledAt: meeting.scheduledAt,
        code: meeting.code,
        meetingId: meeting.id,
        code: meeting.code,
        createdBy: meeting.createdBy,
        serverNow: now,
        opensAt: meetingStart,
        startsAt: meetingStart,
        waitingRoomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        createdBy: meeting.createdBy,
      };
    }

    // Dans la fenêtre d'accès : ouvrir ou utiliser la salle live
    if (meeting.status === "scheduled") {
      // Si le créateur démarre tôt, recalculer endsAt
      let finalEndsAt = meeting.endsAt;
      if (canStartEarly) {
        finalEndsAt = Date.now() + (meeting.durationMin * 60 * 1000);
        console.log(`📅 Créateur démarre tôt, endsAt recalculé à ${new Date(finalEndsAt).toISOString()}`);
      }

      // Sauvegarder la liste des utilisateurs en attente AVANT de la vider
      const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];

      // Déterminer le roomId de manière déterministe
      const roomId = `room_meeting_${meeting.id}`;

      // Réservation du roomId dans Firestore via transaction
      const roomRef = db.collection("meetings").doc(meeting.id);

      let room;
      await db.runTransaction(async (transaction) => {
        const freshMeeting = await transaction.get(roomRef);
        if (!freshMeeting.exists) {
          throw "Réunion introuvable";
        }

        const freshData = freshMeeting.data();

        // Si quelqu'un d'autre a déjà créé la salle, l'utiliser
        if (freshData.status === "live" && freshData.roomId) {
          const existingRoom = roomManager.rooms.get(freshData.roomId);
          if (existingRoom) {
            room = existingRoom;
            console.log(`📅 Salle existante réutilisée: ${freshData.roomId}`);
            return;
          }
        }

        // Créer la salle vide pour réunion et forcer l'ajout du créateur dans la salle
        // afin de garantir que le host voit bien la réunion ouverte et que les participants
        // en attente soient ensuite correctement ajoutés à la salle live.
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, finalEndsAt);
        roomManager.leaveUserFromOtherRooms(userId, room.roomId);
        roomManager.join(room.roomId, userId);

        // Mettre à jour Firestore dans la transaction
        transaction.update(roomRef, {
          status: "live",
          roomId: room.roomId,
          endsAt: finalEndsAt,
          waitingUsers: [],
        });
      }).catch((error) => {
        console.error(`❌ Erreur transaction Firestore:`, error);
        throw error;
      });

      // NOTE : le transfert des utilisateurs en attente (musique stop,
      // _notifyWaitingUsersStarted) est différé au handler via postJoin :
      // la réponse meeting-joined doit d'abord atteindre le demandeur.
      await this._removeWaitingUser(meeting.id, userId);
      console.log(`📅 Réunion ${meeting.id} passée à live (salle ${room.roomId})`);

      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
        // Exécuté par le handler UNIQUEMENT APRÈS l'envoi de la réponse
        postJoin: {
          meetingId: meeting.id,
          roomId: room.roomId,
          isVideo: meeting.isVideo,
          title: meeting.title,
          accessPolicy: meeting.accessPolicy || "direct",
          waitingUsers,
        },
      };
    }

    // Status déjà live : vérifier si la salle existe en RAM
    if (meeting.status === "live" && meeting.roomId) {
      // Vérifier si endsAt est dépassé
      if (now > meeting.endsAt) {
        await this._updateStatus(meeting.id, "ended");
        return { success: false, reason: "Réunion expirée" };
      }
      
      let room = roomManager.rooms.get(meeting.roomId);
      
      // Si la salle n'existe pas en RAM (redémarrage serveur), la recréer
      if (!room) {
        console.log(`📅 Salle ${meeting.roomId} introuvable en RAM, recréation...`);
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
        // roomId est déjà dans Firestore, pas besoin de mettre à jour
      }
      
      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
      };
    }

    return { success: false, reason: "État invalide" };
  }

  /**
   * =========================================================
   *   ANNULER UNE RÉUNION
   * =========================================================
   *
   * Annule une réunion (réservé à l'hôte)
   *
   * @param {string} meetingId - ID de la réunion
   * @param {string} userId - ID de l'utilisateur qui demande l'annulation
   * @returns {Promise<object>} Résultat
   */
  async cancel(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();

    if (!doc.exists) {
      return { success: false, reason: "Réunion introuvable" };
    }

    const meeting = doc.data();

    // Vérifier que l'utilisateur est l'hôte
    if (meeting.createdBy !== userId) {
      return { success: false, reason: "Non autorisé (seul l'hôte peut annuler)" };
    }

    // Vérifier que la réunion n'est pas déjà terminée
    if (meeting.status === "ended" || meeting.status === "cancelled") {
      return { success: false, reason: "Réunion déjà terminée" };
    }

    // Annuler le timer de transition si existant
    const timer = this.scheduleTimers.get(meetingId);
    if (timer) {
      clearTimeout(timer);
      this.scheduleTimers.delete(meetingId);
    }

    // Fermer la salle live si elle existe
    if (meeting.status === "live" && meeting.roomId) {
      roomManager.closeRoom(meeting.roomId, "Réunion annulée");
    }

    // Mettre à jour Firestore
    await db.collection("meetings").doc(meetingId).update({
      status: "cancelled",
    });

    // Arrêter la musique d'attente pour tous les participants
    const waitingUsersCancel = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    if (waitingUsersCancel.length) {
      notifyWaitingMusicStopped(meetingId, waitingUsersCancel, userId);
    }

    console.log(`📅 Réunion ${meetingId} annulée par ${userId}`);
    return { success: true };
  }

  async approveRequest(meetingId, userId, hostId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { success: false, reason: "Réunion introuvable" };

    const meeting = doc.data();
    if (meeting.createdBy !== hostId) {
      return { success: false, reason: "Non autorisé (seul l'hôte peut approuver)" };
    }

    await this._removePendingRequest(meetingId, userId);

    // Mémoriser l'approbation pour les reconnexions
    const approvedUsers = Array.isArray(meeting.approvedUsers) ? meeting.approvedUsers.filter(Boolean) : [];
    if (!approvedUsers.includes(userId)) {
      approvedUsers.push(userId);
      await db.collection("meetings").doc(meetingId).update({ approvedUsers });
    }

    let roomId = meeting.roomId;
    let hostNeedsJoin = false;
    if (meeting.status === "scheduled" || !roomId) {
      const endsAt = meeting.endsAt || (Date.now() + (meeting.durationMin || 60) * 60 * 1000);
      const room = roomManager.createMeetingRoom(meetingId, meeting.isVideo, endsAt);
      roomManager.join(room.roomId, hostId); // hôte aussi si salle créée
      roomManager.leaveUserFromOtherRooms(userId, room.roomId);
      roomManager.join(room.roomId, userId);
      roomId = room.roomId;
      hostNeedsJoin = true;
      await db.collection("meetings").doc(meetingId).update({ status: "live", roomId });
    } else {
      if (!roomManager.rooms.get(roomId)) {
        roomManager.createMeetingRoom(meetingId, meeting.isVideo, meeting.endsAt);
        roomManager.join(roomId, hostId);
        hostNeedsJoin = true;
      }
      roomManager.join(roomId, userId);
    }

    return {
      success: true,
      roomId,
      isVideo: meeting.isVideo,
      title: meeting.title,
      code: meeting.code,
      createdBy: meeting.createdBy,
      meetingId,
      hostNeedsJoin,
    };
  }

  async rejectRequest(meetingId, userId, hostId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { success: false, reason: "Réunion introuvable" };

    const meeting = doc.data();
    if (meeting.createdBy !== hostId) {
      return { success: false, reason: "Non autorisé (seul l'hôte peut refuser)" };
    }

    await this._removePendingRequest(meetingId, userId);
    return { success: true };
  }

  /**
   * Vérifier si un utilisateur est l'hôte d'une réunion
   */
  async isHost(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return false;
    const meeting = doc.data();
    return meeting.createdBy === userId;
  }

  /**
   * Vérifier si un utilisateur est autorisé à rejoindre une réunion
   */
  async canJoin(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { allowed: false, reason: "Réunion introuvable" };

    const meeting = doc.data();

    // Vérifier le statut
    if (meeting.status === "cancelled") {
      return { allowed: false, reason: "Réunion annulée" };
    }
    if (meeting.status === "ended") {
      return { allowed: false, reason: "Réunion terminée" };
    }

    // L'hôte peut toujours rejoindre
    if (meeting.createdBy === userId) {
      return { allowed: true, isHost: true };
    }

    // Vérifier si l'utilisateur est dans la liste des participants
    if (meeting.participants && meeting.participants.includes(userId)) {
      return { allowed: true, isHost: false };
    }

    // Politique d'accès direct : autoriser si meeting est live
    if (meeting.accessPolicy === "direct" && meeting.status === "live") {
      return { allowed: true, isHost: false };
    }

    // Politique d'approbation : retourner "pending"
    if (meeting.accessPolicy === "approval") {
      return { allowed: false, requiresApproval: true, reason: "Nécessite l'approbation de l'hôte" };
    }

    return { allowed: false, reason: "Non autorisé" };
  }

  /**
   * =========================================================
   *   LISTER LES RÉUNIONS D'UN UTILISATEUR
   * =========================================================
   *
   * @param {string} userId - ID de l'utilisateur
   * @returns {Promise<Array>} Liste des réunions (à venir et passées)
   */
  async listForUser(userId) {
    const now = Date.now();

    // Réunions créées par l'utilisateur (filtrer par statut pour éviter cancelled/ended)
    const createdSnapshot = await db
      .collection("meetings")
      .where("createdBy", "==", userId)
      .where("status", "in", ["scheduled", "live", "cancelled", "ended"])
      .orderBy("scheduledAt", "desc")
      .get();

    // Réunions où l'utilisateur est participant
    const participatedSnapshot = await db
      .collection("meetings")
      .where("participants", "array-contains", userId)
      .where("status", "in", ["scheduled", "live", "cancelled", "ended"])
      .orderBy("scheduledAt", "desc")
      .get();

    const meetings = new Map();

    // Fusionner les résultats (éviter les doublons)
    createdSnapshot.forEach((doc) => {
      meetings.set(doc.id, { id: doc.id, ...doc.data() });
    });

    participatedSnapshot.forEach((doc) => {
      if (!meetings.has(doc.id)) {
        meetings.set(doc.id, { id: doc.id, ...doc.data() });
      }
    });

    // Séparer en à venir et passées
    const upcoming = [];
    const past = [];

    for (const meeting of meetings.values()) {
      if (meeting.scheduledAt > now && meeting.status !== "cancelled" && meeting.status !== "ended") {
        upcoming.push(meeting);
      } else {
        past.push(meeting);
      }
    }

    return { upcoming, past };
  }

  /**
   * =========================================================
   *   PROGRAMMER LA TRANSITION SCHEDULED→LIVE
   * =========================================================
   *
   * ❌ PLUS UTILISÉ - La salle est créée quand le premier participant rejoint
   * (comportement Google Meet/Zoom)
   *
   * @param {string} meetingId - ID de la réunion
   * @param {number} scheduledAt - Timestamp de l'heure programmée
   */
  _scheduleMeetingTransition(meetingId, scheduledAt) {
    // Plus de transition automatique
    console.log(`ℹ️ Réunion ${meetingId} : pas de transition automatique (salle créée au premier join)`);
  }

  /**
   * =========================================================
   *   TRANSITION AUTOMATIQUE SCHEDULED→LIVE
   * =========================================================
   *
   * ❌ PLUS UTILISÉ - La salle est créée dans join() quand le premier participant arrive
   *
   * @param {string} meetingId - ID de la réunion
   */
  async _transitionToLive(meetingId) {
    // Plus utilisé
    console.log(`ℹ️ _transitionToLive appelé mais plus utilisé`);
  }

  /**
   * =========================================================
   *   METTRE À JOUR LE STATUT D'UNE RÉUNION
   * =========================================================
   *
   * @param {string} meetingId - ID de la réunion
   * @param {string} status - Nouveau statut
   */
  async _updateStatus(meetingId, status) {
    await db.collection("meetings").doc(meetingId).update({ status });
  }

  /**
   * =========================================================
   *   MARQUER UNE RÉUNION COMME TERMINÉE
   * =========================================================
   *
   * Appelé quand la salle live est fermée (plus de participants)
   *
   * @param {string} roomId - ID de la salle live
   */
  async markEndedByRoom(roomId) {
    const snapshot = await db.collection("meetings").where("roomId", "==", roomId).limit(1).get();

    if (!snapshot.empty) {
      const doc = snapshot.docs[0];
      await db.collection("meetings").doc(doc.id).update({
        status: "ended",
      });
      console.log(`📅 Réunion ${doc.id} marquée ended (salle ${roomId} fermée)`);

      // Purger la musique d'attente éventuelle
      const waitingUsers = Array.isArray(doc.data().waitingUsers) ? doc.data().waitingUsers.filter(Boolean) : [];
      if (waitingUsers.length) {
        notifyWaitingMusicStopped(doc.id, waitingUsers, null);
      }

      // Envoyer meeting-ended à tous les participants
      await this._sendMeetingEnded(doc.id, "Salle fermée");
    }
  }

  /**
   * =========================================================
   *   VÉRIFIER LES NOTIFICATIONS EN ATTENTE
   * =========================================================
   *
   * Vérifie si un utilisateur a des notifications de meeting en attente
   * et les envoie lors de la reconnexion
   *
   * @param {string} userId - ID de l'utilisateur qui se reconnecte
   */
  async _checkPendingMeetingNotifications(userId) {
    try {
      // Chercher les réunions où l'utilisateur est dans notifiedUsers mais n'a pas reçu la notification
      const snapshot = await db.collection("meetings")
        .where("notifiedUsers." + userId, "==", false)
        .where("status", "==", "live")
        .get();

      if (snapshot.empty) {
        return;
      }

      for (const doc of snapshot.docs) {
        const meeting = doc.data();
        const user = users.get(userId);

        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          // Envoyer la notification maintenant
          user.ws.send(JSON.stringify({
            type: "meeting-joined",
            meetingId: doc.id,
            roomId: meeting.roomId,
            isVideo: meeting.isVideo,
            title: meeting.title,
             code: meeting.code,
            engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (meeting.engine || MEETINGS_ENGINE),
          }));

          // Marquer comme notifié
          await db.collection("meetings").doc(doc.id).update({
            [`notifiedUsers.${userId}`]: true
          });

          console.log(`📅 Notification de réunion envoyée à ${userId} lors de la reconnexion`);
        }
      }
    } catch (error) {
      console.error("❌ Erreur vérification notifications en attente:", error);
    }
  }

  /**
   * =========================================================
   *   NOTIFIER RECONNEXION RÉUNION
   * =========================================================
   *
   * Notifie tous les participants d'une réunion que la salle a été recréée
   * après un crash serveur
   *
   * @param {string} meetingId - ID de la réunion
   * @param {string} roomId - ID de la salle
   * @param {boolean} isVideo - Type d'appel
   * @param {string} title - Titre de la réunion
   */
  async _notifyMeetingReconnect(meetingId, roomId, isVideo, title) {
    try {
      const meetingDoc = await db.collection("meetings").doc(meetingId).get();
      if (!meetingDoc.exists) return;

      const meeting = meetingDoc.data();
      const participants = meeting.participants || [];

      for (const userId of participants) {
        const user = users.get(userId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify({
            type: "meeting-reconnect",
            meetingId,
            roomId,
            isVideo,
            title,
          }));
          console.log(`📅 Notification de reconnexion envoyée à ${userId}`);
        }
      }
    } catch (error) {
      console.error("❌ Erreur notification reconnexion:", error);
    }
  }
}

// Instance globale du RoomManager
const roomManager = new RoomManager();

// Instance globale du MeetingManager
const meetingManager = new MeetingManager();
// Musique d'attente transmise en direct aux appareils (non persistée entre redémarrages).
// ARCHITECTURE ANTI-BLOCAGE : le serveur décode les dataUrls en Buffer UNE SEULE
// fois à la réception, puis ne transmetPLUS JAMAIS le binaire par WebSocket —
// les clients reçoivent des URLs HTTP légères
// (/api/meeting/:meetingId/waiting-music/:idx?token=...).
// Avant : JSON.stringify de 30-90 Mo par destinataire gelait l'event loop,
// _y compris pendant meeting-create d'un invité (symptôme "le serveur bloque
// et la réunion ne se crée pas").
const meetingWaitingMusic = new Map();
const MAX_WAITING_MUSIC_TRANSFER_BYTES = 100 * 1024 * 1024; // aligné sur le client (Meetings.WAITING_MUSIC_MAX_TOTAL_BYTES)

// Auth légère des flux audio : token éphémère, redistribué à chaque set/arrivée.
const waitingMusicTokenCache = new Map(); // meetingId -> token

function getWaitingMusicToken(meetingId) {
  let token = waitingMusicTokenCache.get(meetingId);
  if (!token) {
    token = crypto.randomBytes(24).toString("hex");
    waitingMusicTokenCache.set(meetingId, token);
  }
  return token;
}

// Décode [{dataUrl, name, ...}] en buffers + métadonnées (une fois par set).
// Lève si une piste est invalide (dataUrl malformée) ou si le total dépasse la limite.
function decodeWaitingMusicTracks(rawTracks) {
  const totalLen = rawTracks.reduce((s, t) => s + (t?.dataUrl?.length || 0), 0);
  if (totalLen > MAX_WAITING_MUSIC_TRANSFER_BYTES) throw new Error("too-large");
  const dec = [];
  let totalBytes = 0;
  for (const t of rawTracks) {
    const m = /^data:(audio\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(t.dataUrl || "");
    if (!m) throw new Error("invalid-track");
    const buf = Buffer.from(m[2], "base64");
    totalBytes += buf.length;
    if (totalBytes > MAX_WAITING_MUSIC_TRANSFER_BYTES) throw new Error("too-large");
    dec.push({ buf, mime: m[1], name: String(t.name || "Musique d’attente").slice(0, 120) });
  }
  return dec;
}

// Message WS LÉGER envoyé aux clients : uniquement des URLs, aucun binaire.
function buildWaitingMusicPayload(meetingId) {
  const entry = meetingWaitingMusic.get(meetingId);
  if (!entry) return null;
  const token = getWaitingMusicToken(meetingId);
  return {
    syncAt: entry.syncAt,
    tracks: entry.tracks.map((t, idx) => ({
      idx,
      name: t.name,
      mime: t.mime,
      size: t.buf.length,
      url: `/api/meeting/${encodeURIComponent(meetingId)}/waiting-music/${idx}?token=${token}`,
    })),
  };
}

// Idempotence de meeting-create : si le client rejoue une demande (reconnexion
// WebSocket survenue juste après l'envoi), on RÉENVOIE LA MÊME réponse au
// lieu de créer une seconde réunion. Clé = userId:requestId, TTL 60 s.
const recentMeetingCreates = new Map();
const MEETING_CREATE_DEDUP_TTL_MS = 60000;
function pruneRecentMeetingCreates() {
  const now = Date.now();
  for (const [key, entry] of recentMeetingCreates) {
    if (now - entry.at > MEETING_CREATE_DEDUP_TTL_MS) recentMeetingCreates.delete(key);
  }
}

function notifyWaitingMusicStopped(meetingId, waitingUsers = [], hostId = null) {
  meetingWaitingMusic.delete(meetingId);
  waitingMusicTokenCache.delete(meetingId);
  waitingMusicUploads.delete(meetingId); // uploads en cours : inutiles désormais
  const targets = new Set([...(Array.isArray(waitingUsers) ? waitingUsers : []), hostId].filter(Boolean));
  for (const userId of targets) {
    const user = users.get(userId);
    if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
      user.ws.send(JSON.stringify({ type: "meeting-waiting-music-stop", meetingId }));
    }
  }
}

// =========================================================
// CHARGEMENT DES RÉUNIONS AU DÉMARRAGE
// =========================================================
// Charger les réunions scheduled/live encore valides et reprogrammer leurs timers
async function loadMeetingsOnStartup() {
  try {
    const now = Date.now();
    const snapshot = await db.collection("meetings")
      .where("status", "in", ["scheduled", "live"])
      .get();
    
    console.log(`📅 Chargement de ${snapshot.size} réunions au démarrage...`);
    
    for (const doc of snapshot.docs) {
      const meeting = { id: doc.id, ...doc.data() };
      
      // Charger les codes existants pour éviter les collisions
      if (meeting.code) {
        meetingManager.usedCodes.add(meeting.code);
      }
      
      // Nettoyer les réunions expirées
      if (meeting.endsAt && now > meeting.endsAt) {
        await db.collection("meetings").doc(meeting.id).update({ status: "ended" });
        // Purger la musique d'attente éventuelle
        meetingWaitingMusic.delete(meeting.id);
        waitingMusicTokenCache.delete(meeting.id);
        console.log(`📅 Réunion expirée nettoyée: ${meeting.id}`);
        continue;
      }
      
      // Si live et roomId existe, recréer la salle en RAM
      if (meeting.status === "live" && meeting.roomId) {
        const existingRoom = roomManager.rooms.get(meeting.roomId);
        if (!existingRoom) {
          roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
          console.log(`📅 Salle live recréée: ${meeting.roomId}`);

          // Envoyer un message de reconnexion à tous les participants
          await meetingManager._notifyMeetingReconnect(meeting.id, meeting.roomId, meeting.isVideo, meeting.title);
        }
      }
      
      // Programmer le timer de fin si endsAt existe
      if (meeting.endsAt && now < meeting.endsAt) {
        const timeUntilEnd = meeting.endsAt - now;
        setTimeout(async () => {
          const freshDoc = await db.collection("meetings").doc(meeting.id).get();
          if (freshDoc.exists) {
            const freshMeeting = freshDoc.data();
            if (freshMeeting.status === "live" && freshMeeting.roomId) {
              roomManager.closeRoom(freshMeeting.roomId, "Durée de réunion expirée");
            }
            await db.collection("meetings").doc(meeting.id).update({ status: "ended" });
            // Purger la musique d'attente éventuelle
            const waitingUsersEndTimer = Array.isArray(freshMeeting.waitingUsers) ? freshMeeting.waitingUsers.filter(Boolean) : [];
            if (waitingUsersEndTimer.length) {
              notifyWaitingMusicStopped(meeting.id, waitingUsersEndTimer, null);
            }
            // Envoyer meeting-ended si la réunion était live
            if (freshMeeting.status === "live") {
              await meetingManager._sendMeetingEnded(meeting.id, "Durée de réunion expirée");
            }
          }
        }, timeUntilEnd);
        console.log(`📅 Timer de fin programmé pour ${meeting.id} dans ${timeUntilEnd / 1000}s`);
      }
      
      // Reprogrammer les notifications de rappel pour les réunions scheduled
      if (meeting.status === "scheduled") {
        meetingManager._scheduleMeetingNotifications(meeting.id, meeting.scheduledAt, meeting.participants || []);
        console.log(`📅 Notifications reprogrammées pour ${meeting.id}`);
      }
    }
  } catch (error) {
    console.error("❌ Erreur lors du chargement des réunions:", error);
  }
}

// Lancer le chargement au démarrage
loadMeetingsOnStartup();

app.get("/", (req, res) => {
  res.send("Serveur WebSocket actif");
});

// Route pour les liens de partage de réunion
app.get("/join/:code", (req, res) => {
  const { code } = req.params;
  const normalizedCode = code.toUpperCase().replace(/-/g, "");
  // Caractères autorisés pour l'affichage et le deep link : uniquement A-Z 0-9 -
  // (corrige la XSS réflexive : le code brut venait du client et était
  // interpolé tel quel dans le HTML).
  const safeCode = code.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
  const safeLinkCode = encodeURIComponent(safeCode);
  
  res.send(`
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Rejoindre une réunion</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b141a;
      color: #fff;
      margin: 0;
      padding: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .container {
      max-width: 400px;
      text-align: center;
      background: #1f2c34;
      padding: 30px;
      border-radius: 20px;
    }
    h1 {
      margin: 0 0 10px 0;
      font-size: 24px;
    }
    .code {
      font-size: 32px;
      font-weight: 600;
      color: #00a884;
      letter-spacing: 2px;
      margin: 20px 0;
    }
    .btn {
      display: inline-block;
      padding: 14px 28px;
      background: #00a884;
      color: white;
      text-decoration: none;
      border-radius: 24px;
      font-weight: 500;
      margin: 10px;
    }
    .btn-secondary {
      background: #374045;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>📅 Réunion</h1>
    <div class="code">${safeCode}</div>
    <p style="color: #8696a0; margin-bottom: 20px;">
      Pour rejoindre cette réunion, ouvrez l'application App Appel
    </p>
    <a href="callapp://join/${safeLinkCode}" class="btn">Ouvrir dans l'application</a>
    <br>
    <a href="https://app-appel.onrender.com" class="btn btn-secondary">Télécharger l'application</a>
  </div>
</body>
</html>
  `);
});

// Assetlinks pour Android
app.get("/.well-known/assetlinks.json", (req, res) => {
  const assetlinks = process.env.ASSETLINKS_JSON || JSON.stringify([]);
  res.set("Content-Type", "application/json");
  res.send(assetlinks);
});

// Apple App Site Association
app.get("/.well-known/apple-app-site-association", (req, res) => {
  const aasa = process.env.AASA_JSON || JSON.stringify({});
  res.set("Content-Type", "application/json");
  res.send(aasa);
});

// =========================================================
// API REST POUR MEETING SERVICE
// =========================================================

// Obtenir une réunion par code
app.get("/api/meeting/by-code/:code", requireAuth, async (req, res) => {
  try {
    const { code } = req.params;
    const meeting = await meetingManager.getByCode(code);
    if (!meeting) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    res.json(meeting);
  } catch (error) {
    console.error("❌ Erreur API /api/meeting/by-code:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Flux audio de la musique d'attente (légère : service du Buffer décodé).
// Auth légère : token éphémère redistribué avec chaque diffusion WS.
app.get("/api/meeting/:meetingId/waiting-music/:idx", (req, res) => {
  const { meetingId, idx } = req.params;
  const token = String(req.query.token || "");
  if (!token || token !== waitingMusicTokenCache.get(meetingId)) {
    return res.status(403).json({ error: "Token de musique invalide ou expiré" });
  }
  const entry = meetingWaitingMusic.get(meetingId);
  const i = parseInt(idx, 10);
  if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.tracks.length) {
    return res.status(404).json({ error: "Morceau introuvable" });
  }
  const track = entry.tracks[i];
  res.setHeader("Content-Type", track.mime);
  res.setHeader("Content-Length", track.buf.length);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.end(track.buf);
});

// ============================================================
// UPLOAD MUSIQUE D'ATTENTE VIA HTTP (binaire brut, HORS WebSocket)
// Pourquoi : les dataUrls de dizaines de Mo en WebSocket saturaient
// le socket (création impossible, socket coupé, « Aucune réponse du
// serveur » répétée). L'hôte téléverse chaque morceau en binaire
// brut, puis finalise : le serveur diffuse ensuite le payload léger
// (URLs) aux visiteurs en salle d'attente.
// ============================================================
// Staging : meetingId -> { tracks: [{name, mime, buf}], updatedAt }
const waitingMusicUploads = new Map();
const WAITING_MUSIC_UPLOAD_TTL_MS = 30 * 60 * 1000; // abandon si non finalisé
const WAITING_MUSIC_MAX_TRACK_BYTES = 30 * 1024 * 1024; // aligné sur le client (30 Mo / morceau)
function pruneWaitingMusicUploads() {
  const now = Date.now();
  for (const [key, entry] of waitingMusicUploads) {
    if (now - entry.updatedAt > WAITING_MUSIC_UPLOAD_TTL_MS) waitingMusicUploads.delete(key);
  }
}

// Auth partagée des deux routes : utilisateur enregistré + token valide + hôte.
async function authorizeWaitingMusicUpload(req, res, meetingId) {
  const userId = String(req.query.userId || "");
  const token = String(req.query.token || "");
  if (!userId || !validateAuthToken(userId, token)) {
    res.status(403).json({ error: "Authentification invalide ou expirée" });
    return null;
  }
  const doc = await db.collection("meetings").doc(meetingId).get();
  if (!doc.exists) {
    res.status(404).json({ error: "Réunion introuvable" });
    return null;
  }
  const meeting = doc.data();
  if (meeting.createdBy !== userId) {
    res.status(403).json({ error: "Seul l'hôte peut déposer la musique d'attente" });
    return null;
  }
  if (meeting.status === "ended" || meeting.status === "cancelled") {
    res.status(409).json({ error: "Réunion terminée ou annulée" });
    return null;
  }
  return meeting;
}

// 1) Dépôt d'un morceau (corps = octets audio bruts)
app.post(
  "/api/meeting/:meetingId/waiting-music-upload",
  express.raw({ type: () => true, limit: `${WAITING_MUSIC_MAX_TRACK_BYTES}b` }),
  async (req, res) => {
    try {
      const { meetingId } = req.params;
      const meeting = await authorizeWaitingMusicUpload(req, res, meetingId);
      if (!meeting) return;
      pruneWaitingMusicUploads();
      const name = String(req.query.name || "Musique d'attente").slice(0, 120);
      const mime = String(req.query.mime || "audio/mpeg").slice(0, 60);
      if (!/^audio\/[a-zA-Z0-9.+-]+$/.test(mime)) {
        return res.status(400).json({ error: "Type MIME audio invalide" });
      }
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buf.length) return res.status(400).json({ error: "Corps audio vide" });
      if (buf.length > WAITING_MUSIC_MAX_TRACK_BYTES) {
        return res.status(413).json({ error: "Morceau trop volumineux (max 30 Mo)" });
      }
      const entry = waitingMusicUploads.get(meetingId) || { tracks: [], updatedAt: Date.now() };
      const replaceIdx = parseInt(req.query.replaceIdx, 10);
      const trackMeta = { name, mime, buf };
      if (Number.isInteger(replaceIdx) && replaceIdx >= 0 && replaceIdx < entry.tracks.length) {
        // Reprise : remplace le morceau partiellement envoyé
        entry.tracks[replaceIdx] = trackMeta;
      } else {
        entry.tracks.push(trackMeta);
      }
      entry.updatedAt = Date.now();
      const total = entry.tracks.reduce((sum, t) => sum + t.buf.length, 0);
      if (total > MAX_WAITING_MUSIC_TRANSFER_BYTES) {
        waitingMusicUploads.delete(meetingId);
        return res.status(413).json({ error: "Playlist trop volumineuse (max 100 Mo au total)" });
      }
      waitingMusicUploads.set(meetingId, entry);
      console.log(`[MEETING] Musique d'attente : morceau téléversé (${name}, ${buf.length} o, total ${Math.round(total / 1024)} Kio)`);
      res.json({ ok: true, idx: entry.tracks.indexOf(trackMeta), size: buf.length });
    } catch (error) {
      console.error("❌ Erreur upload musique d'attente :", error);
      res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

// 2) Finalisation : vidéo de la playlist mémorisée + diffusion légère aux visiteurs
app.post("/api/meeting/:meetingId/waiting-music-finalize", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await authorizeWaitingMusicUpload(req, res, meetingId);
    if (!meeting) return;
    pruneWaitingMusicUploads();
    const staged = waitingMusicUploads.get(meetingId);
    if (!staged || !staged.tracks.length) {
      return res.status(404).json({ error: "Aucun morceau téléversé pour cette réunion" });
    }
    const decoded = staged.tracks.map((t) => ({ buf: t.buf, mime: t.mime, name: t.name }));
    waitingMusicUploads.delete(meetingId);
    // syncAt : horodatage serveur pour la synchronisation de lecture.
    meetingWaitingMusic.set(meetingId, { syncAt: Date.now(), tracks: decoded });
    getWaitingMusicToken(meetingId);
    const lightPayload = buildWaitingMusicPayload(meetingId);
    const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    const recipients = new Set(waitingUsers);
    for (const recipientId of recipients) {
      const user = users.get(recipientId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify({ type: "meeting-waiting-music-set", meetingId, ...lightPayload }));
      }
    }
    console.log(`[MEETING] Musique d'attente finalisée : ${decoded.length} morceau(x) diffusé(s) à ${recipients.size} visiteur(s)`);
    res.json({ ok: true, count: decoded.length });
  } catch (error) {
    console.error("❌ Erreur finalisation musique d'attente :", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

/**
 * Vérifie si un utilisateur est membre autorisé d'une réunion (hôte, participant, approuvé ou présent en salle live).
 */
function isMeetingMember(meeting, userId) {
  if (!meeting || !userId) return false;
  if (meeting.createdBy === userId) return true;
  if (Array.isArray(meeting.participants) && meeting.participants.includes(userId)) return true;
  if (Array.isArray(meeting.approvedUsers) && meeting.approvedUsers.includes(userId)) return true;
  if (meeting.roomId && roomManager.isJoinedInRoom(meeting.roomId, userId)) return true;
  return false;
}

// Obtenir une réunion par ID
app.get("/api/meeting/:meetingId", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    const meeting = doc.data();
    if (!isMeetingMember(meeting, req.authUserId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    res.json({ id: doc.id, ...meeting });
  } catch (error) {
    console.error("❌ Erreur API /api/meeting:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Modifier une réunion
app.patch("/api/meeting/:meetingId", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const updates = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    
    // Vérifier que l'utilisateur authentifié est bien le créateur
    if (meeting.createdBy !== req.authUserId) {
      return res.status(403).json({ error: "Non autorisé" });
    }
    
    // Mettre à jour les champs autorisés
    const allowedUpdates = ['title', 'description', 'scheduledAt', 'durationMin', 'isVideo'];
    const sanitizedUpdates = {};
    for (const key of allowedUpdates) {
      if (updates[key] !== undefined) {
        sanitizedUpdates[key] = updates[key];
      }
    }
    
    await db.collection("meetings").doc(meetingId).update(sanitizedUpdates);
    
    const updatedDoc = await db.collection("meetings").doc(meetingId).get();
    res.json({ id: updatedDoc.id, ...updatedDoc.data() });
  } catch (error) {
    console.error("❌ Erreur API PATCH /api/meeting:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Obtenir les participants d'une réunion
app.get("/api/meeting/:meetingId/participants", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    const participants = [];
    
    // Participants depuis la salle live si live
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        for (const [userId, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            participants.push({ userId, state: data.state });
          }
        }
      }
    }
    
    // Ajouter les participants listés dans la réunion
    if (meeting.participants) {
      meeting.participants.forEach(userId => {
        if (!participants.find(p => p.userId === userId)) {
          participants.push({ userId, state: "INVITED" });
        }
      });
    }
    
    res.json(participants);
  } catch (error) {
    console.error("❌ Erreur API /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Ajouter un participant
app.post("/api/meeting/:meetingId/participants", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const targetUserId = String(req.body?.targetUserId || req.body?.userId || "").trim();
    if (!targetUserId) {
      return res.status(400).json({ error: "Identifiant participant requis" });
    }
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    if (meeting.createdBy !== req.authUserId) {
      return res.status(403).json({ error: "Seul l'hôte peut ajouter un participant" });
    }
    const participants = meeting.participants || [];
    
    if (!participants.includes(targetUserId)) {
      participants.push(targetUserId);
      await db.collection("meetings").doc(meetingId).update({ participants });
    }
    
    res.json({ userId: targetUserId, meetingId });
  } catch (error) {
    console.error("❌ Erreur API POST /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Retirer un participant
app.delete("/api/meeting/:meetingId/participants/:userId", requireAuth, async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    if (meeting.createdBy !== req.authUserId && req.authUserId !== userId) {
      return res.status(403).json({ error: "Non autorisé à retirer ce participant" });
    }
    const participants = (meeting.participants || []).filter(id => id !== userId);
    
    await db.collection("meetings").doc(meetingId).update({ participants });
    
    // Si la réunion est live, retirer de la salle
    if (meeting.status === "live" && meeting.roomId) {
      roomManager.leave(meeting.roomId, userId);
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Erreur API DELETE /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Chat de réunion - Envoyer un message
app.post("/api/meeting/:meetingId/chat", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { message, timestamp } = req.body;
    const cleanMessage = sanitizeString(message, 1000);
    if (!cleanMessage) {
      return res.status(400).json({ error: "Message invalide ou vide" });
    }

    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    const meeting = doc.data();
    if (!isMeetingMember(meeting, req.authUserId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    
    const chatRef = db.collection("meetings").doc(meetingId).collection("chat");
    const newMessage = {
      message: cleanMessage,
      userId: req.authUserId,
      timestamp: timestamp || Date.now(),
      id: `msg_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`
    };
    
    await chatRef.doc(newMessage.id).set(newMessage);
    
    // Diffuser le message aux participants en salle live
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-chat",
          meetingId,
          message: newMessage
        };
        for (const [userId, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(userId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json(newMessage);
  } catch (error) {
    console.error("❌ Erreur API POST /api/meeting/chat:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Chat de réunion - Obtenir l'historique
app.get("/api/meeting/:meetingId/chat", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meetingDoc = await db.collection("meetings").doc(meetingId).get();
    if (!meetingDoc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    if (!isMeetingMember(meetingDoc.data(), req.authUserId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    const chatRef = db.collection("meetings").doc(meetingId).collection("chat");
    const snapshot = await chatRef.orderBy("timestamp", "desc").limit(100).get();
    
    const messages = snapshot.docs.map(doc => doc.data()).reverse();
    res.json(messages);
  } catch (error) {
    console.error("❌ Erreur API GET /api/meeting/chat:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Lever la main
app.post("/api/meeting/:meetingId/raise-hand", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const userId = req.authUserId;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    if (!isMeetingMember(meeting, userId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-hand-raised",
          meetingId,
          userId
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Erreur API POST /api/meeting/raise-hand:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Baisser la main
app.post("/api/meeting/:meetingId/lower-hand", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const userId = req.authUserId;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    if (!isMeetingMember(meeting, userId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-hand-lowered",
          meetingId,
          userId
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Erreur API POST /api/meeting/lower-hand:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Envoyer une réaction
app.post("/api/meeting/:meetingId/reaction", requireAuth, async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { reaction, timestamp } = req.body;
    const userId = req.authUserId;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    if (!isMeetingMember(meeting, userId)) {
      return res.status(403).json({ error: "Accès refusé à cette réunion" });
    }
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-reaction",
          meetingId,
          userId,
          reaction,
          timestamp: timestamp || Date.now()
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Erreur API POST /api/meeting/reaction:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Obtenir les permissions d'un utilisateur
app.get("/api/meeting/:meetingId/permissions/:userId", requireAuth, async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    const isCreator = meeting.createdBy === userId;
    
    // Pour l'instant, permissions simples
    const permissions = {
      canModify: isCreator,
      canRemoveParticipants: isCreator,
      canEndMeeting: isCreator,
      canMuteOthers: isCreator, // Hôte peut forcer mute micro/cam via signal
      canChat: true
    };
    
    res.json(permissions);
  } catch (error) {
    console.error("❌ Erreur API GET /api/meeting/permissions:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Mettre à jour les permissions
app.patch("/api/meeting/:meetingId/permissions/:userId", requireAuth, async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    const permissions = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }
    
    const meeting = doc.data();
    const isCreator = meeting.createdBy === req.authUserId;
    
    // Seul le créateur peut modifier les permissions
    if (!isCreator) {
      return res.status(403).json({ error: "Non autorisé" });
    }
    
    // Stocker les permissions personnalisées dans Firestore
    const permissionsRef = db.collection("meetings").doc(meetingId).collection("permissions").doc(userId);
    await permissionsRef.set(permissions, { merge: true });
    
    res.json(permissions);
  } catch (error) {
    console.error("❌ Erreur API PATCH /api/meeting/permissions:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// =========================================================
// LIVEKIT (SFU) — GÉNÉRATION DE TOKENS
// =========================================================

/**
 * Génère un JWT LiveKit signé pour autoriser un utilisateur à rejoindre une room.
 * Note : `toJwt()` est asynchrone dans livekit-server-sdk v2+.
 *
 * @param {object} params
 * @param {string} params.userId - Identifiant unique de l'utilisateur (identity LiveKit)
 * @param {string} [params.displayName] - Nom affiché aux autres participants
 * @param {string} params.roomName - Nom unique de la room LiveKit
 * @param {boolean} [params.canPublish=true] - Droit de publier audio/vidéo/écran
 * @returns {Promise<string>} JWT LiveKit
 */
async function createLiveKitToken({ userId, displayName, roomName, canPublish = true }) {
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    throw new Error("Configuration LiveKit manquante (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET)");
  }

  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity: userId,
    name: displayName || userId,
    ttl: "2h",
  });

  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: !!canPublish,
    canSubscribe: true,
    canPublishData: true,
  });

  return await token.toJwt();
}

/**
 * POST /api/livekit-token
 * Génère un jeton LiveKit pour rejoindre une réunion existante OU un appel 1-à-1 LiveKit.
 * Body : { meetingId?, code?, callId?, userId? } (userId ou X-User-Id requis par requireAuth)
 */
app.post("/api/livekit-token", requireAuth, async (req, res) => {
  try {
    const userId = req.authUserId;
    const rawCallId = String(req.body?.callId || "").trim();
    const rawMeetingId = String(req.body?.meetingId || "").trim();
    const rawCode = String(req.body?.code || "").trim();

    // Cas 1 : Appel 1-à-1 LiveKit (sans écriture Firestore)
    if (rawCallId) {
      const callData = activeOneToOneCalls.get(rawCallId) || pendingCalls.get(rawCallId);
      if (!callData) {
        return res.status(404).json({ error: "Appel introuvable ou expiré" });
      }
      if (callData.from !== userId && callData.targetId !== userId) {
        return res.status(403).json({ error: "Accès refusé à cet appel" });
      }
      const roomName = callData.roomName || rawCallId;
      const displayName = getUserDisplayName(userId) || userId;
      const token = await createLiveKitToken({
        userId,
        displayName,
        roomName,
        canPublish: true,
      });
      console.log(`🔑 [LIVEKIT] Token 1-à-1 généré pour ${userId} -> room ${roomName} (${LIVEKIT_URL})`);
      return res.json({
        token,
        url: LIVEKIT_URL,
        roomName,
        callId: rawCallId,
      });
    }

    if (!rawMeetingId && !rawCode) {
      return res.status(400).json({ error: "meetingId, code ou callId requis" });
    }

    // Récupérer la réunion par meetingId ou par code (XXX-XXX-XXX)
    let meeting = null;
    if (rawMeetingId) {
      const doc = await db.collection("meetings").doc(rawMeetingId).get();
      if (doc.exists) {
        meeting = { id: doc.id, ...doc.data() };
      }
    } else {
      meeting = await meetingManager.getByCode(rawCode);
    }

    if (!meeting) {
      return res.status(404).json({ error: "Réunion introuvable" });
    }

    // Vérifier que la réunion n'est pas terminée ni annulée
    if (meeting.status === "ended" || meeting.status === "cancelled") {
      return res.status(409).json({ error: "Cette réunion est terminée ou annulée" });
    }

    // Respecter la salle d'attente si accessPolicy === "approval"
    const isHost = meeting.createdBy === userId;
    if (meeting.accessPolicy === "approval" && !isHost) {
      const isApproved =
        Array.isArray(meeting.approvedUsers) && meeting.approvedUsers.includes(userId);
      const isParticipant =
        Array.isArray(meeting.participants) && meeting.participants.includes(userId);

      if (!isApproved && !isParticipant) {
        return res.status(403).json({ error: "En attente d'approbation par l'hôte" });
      }
    }

    const roomName = meeting.id || meeting.meetingId;
    const displayName = getUserDisplayName(userId) || userId;
    const token = await createLiveKitToken({
      userId,
      displayName,
      roomName,
      canPublish: true,
    });

    console.log(`🔑 [LIVEKIT] Token généré pour ${userId} -> room ${roomName} (${LIVEKIT_URL})`);

    return res.json({
      token,
      url: LIVEKIT_URL,
      roomName,
      meetingId: roomName,
      isHost,
    });
  } catch (error) {
    console.error("❌ Erreur API POST /api/livekit-token :", error);
    return res.status(500).json({ error: "Impossible de générer le token LiveKit" });
  }
});

const FALLBACK_BOUTIQUE = {
  id: "BOUTIQUE-SOLEIL",
  nom: "Boutique Soleil",
  agentHumain: "Amina",
  roleAgent: "Responsable",
  textes: {
    salutation: "Bonjour, vous appelez la boutique Soleil.",
    horaires: "Nous sommes ouverts du lundi au samedi, de 8 h à 18 h.",
    adresse: "Nous sommes situés au marché central.",
    repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique.",
    indisponible: "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.",
  },
  audios: {
    salutation: "audio/boutique-salutation.wav",
    horaires: "audio/boutique-horaires.wav",
    adresse: "audio/boutique-adresse.wav",
    repli: "audio/boutique-repli.wav",
  },
  faq: [
    {
      id: "faq-livraison",
      label: "Livraison",
      motsCles: ["livraison", "livrer", "domicile", "expedition"],
      reponse: "Nous livrons partout en ville sous 24 heures.",
    },
  ],
};
const RESERVED_BOUTIQUES = {};

try {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "boutiques.json"), "utf8"));
  for (const boutique of catalog) {
    if (boutique?.id) RESERVED_BOUTIQUES[String(boutique.id).trim().toUpperCase()] = boutique;
  }
} catch (error) {
  console.error("Chargement du catalogue boutiques impossible:", error);
}

if (!RESERVED_BOUTIQUES["BOUTIQUE-SOLEIL"]) {
  RESERVED_BOUTIQUES["BOUTIQUE-SOLEIL"] = FALLBACK_BOUTIQUE;
}

// Personnalisation des messages vocaux des boutiques (Firestore + catalogue mémoire)
const BOUTIQUES_COLLECTION = "boutiques";
const BOUTIQUE_TEXT_KEYS = ["salutation", "horaires", "adresse", "repli"];
const BOUTIQUE_OPTIONAL_TEXT_KEYS = ["indisponible"];
const BOUTIQUE_ALL_TEXT_KEYS = [...BOUTIQUE_TEXT_KEYS, ...BOUTIQUE_OPTIONAL_TEXT_KEYS];
const BOUTIQUE_ALLOWED_VOICES = ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"];
const BOUTIQUE_TEXT_MAX_LENGTH = 300;
const BOUTIQUE_FAQ_MAX_ITEMS = 5;
const BOUTIQUE_FAQ_LABEL_MAX_LENGTH = 40;
const BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS = 8;
const BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH = 30;
const BOUTIQUE_FAQ_ANSWER_MAX_LENGTH = 300;
const BOUTIQUE_FAQ_ID_MAX_LENGTH = 40;
const BOUTIQUE_MISSED_CALLS_SUBCOLLECTION = "appels_manques";
const BOUTIQUE_MISSED_CALL_REASONS = [
  "inactivity_60s",
  "caller_hangup",
  "boutique_refused",
  "boutique_offline",
];
const BOUTIQUE_NAME_MIN_LENGTH = 2;
const BOUTIQUE_NAME_MAX_LENGTH = 60;
const BOUTIQUE_FIELD_MAX_LENGTH = 250;
const BOUTIQUE_SLUG_MAX_LENGTH = 28;
const DEFAULT_BOUTIQUE_AUDIOS = {
  salutation: "audio/boutique-salutation.wav",
  horaires: "audio/boutique-horaires.wav",
  adresse: "audio/boutique-adresse.wav",
  repli: "audio/boutique-repli.wav",
};
const DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT =
  "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.";

function buildDefaultBoutiqueTexts(nom, overrides = {}) {
  const safeNom = cleanBoutiqueFaqLine(nom).slice(0, BOUTIQUE_NAME_MAX_LENGTH) || "notre boutique";
  const customHoraires = cleanBoutiqueText(overrides.horaires).slice(0, BOUTIQUE_TEXT_MAX_LENGTH);
  const customAdresse = cleanBoutiqueText(overrides.adresse).slice(0, BOUTIQUE_TEXT_MAX_LENGTH);
  return {
    salutation: `Bienvenue chez ${safeNom}. Un conseiller va vous répondre dans un instant. Vous pouvez me demander nos horaires ou notre adresse.`.slice(0, BOUTIQUE_TEXT_MAX_LENGTH),
    horaires: (customHoraires || `${safeNom} est ouvert du lundi au samedi de 8 heures à 19 heures.`).slice(0, BOUTIQUE_TEXT_MAX_LENGTH),
    adresse: (customAdresse || `Contactez un conseiller de ${safeNom} pour connaître notre adresse exacte.`).slice(0, BOUTIQUE_TEXT_MAX_LENGTH),
    repli: `Je transmets votre appel à un conseiller de ${safeNom}. En attendant, vous pouvez me demander nos horaires ou notre adresse.`.slice(0, BOUTIQUE_TEXT_MAX_LENGTH),
    indisponible: `Votre correspondant chez ${safeNom} est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.`.slice(0, BOUTIQUE_TEXT_MAX_LENGTH),
  };
}

function buildBoutiqueSlug(nom) {
  const normalized = cleanBoutiqueFaqLine(nom)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const withoutPrefix = normalized
    .replace(/^BOUTIQUES?(?:-+|$)/, "")
    .replace(/^-+|-+$/g, "");
  const slug = (withoutPrefix || "COMMERCE")
    .slice(0, BOUTIQUE_SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
  return slug || "COMMERCE";
}

function normalizeDynamicBoutique(boutiqueId, data = {}) {
  const id = normalizeBoutiqueId(boutiqueId || data.id);
  const nom = cleanBoutiqueFaqLine(data.nom).slice(0, BOUTIQUE_NAME_MAX_LENGTH) || id;
  const voix = BOUTIQUE_ALLOWED_VOICES.includes(data.voix)
    ? data.voix
    : BOUTIQUE_ALLOWED_VOICES[0];
  const defaultTexts = buildDefaultBoutiqueTexts(nom);
  const rawTexts = data.textes && typeof data.textes === "object" ? data.textes : {};
  const textes = {};
  for (const key of BOUTIQUE_ALL_TEXT_KEYS) {
    const cleaned = cleanBoutiqueText(rawTexts[key]).slice(0, BOUTIQUE_TEXT_MAX_LENGTH);
    textes[key] = cleaned || defaultTexts[key];
  }
  const agentHumain = cleanBoutiqueFaqLine(data.agentHumain).slice(0, BOUTIQUE_NAME_MAX_LENGTH) || "Conseiller";
  const roleAgent = cleanBoutiqueFaqLine(data.roleAgent).slice(0, BOUTIQUE_NAME_MAX_LENGTH) || nom;
  const audios = { ...DEFAULT_BOUTIQUE_AUDIOS };
  if (data.audios && typeof data.audios === "object") {
    for (const key of Object.keys(DEFAULT_BOUTIQUE_AUDIOS)) {
      if (typeof data.audios[key] === "string" && data.audios[key].trim()) {
        audios[key] = data.audios[key].trim();
      }
    }
  }
  return {
    id,
    nom,
    agentHumain,
    roleAgent,
    voix,
    textes,
    audios,
    faq: normalizeStoredBoutiqueFaq(data.faq),
  };
}

async function generateUniqueBoutiqueId(nom) {
  const baseId = `BOUTIQUE-${buildBoutiqueSlug(nom)}`;
  let suffix = 1;
  while (suffix <= 1000) {
    const candidateId = suffix === 1 ? baseId : `${baseId}-${suffix}`;
    if (RESERVED_BOUTIQUES[candidateId]) {
      suffix += 1;
      continue;
    }
    try {
      const existingDoc = await withBoutiqueTimeout(
        db.collection(BOUTIQUES_COLLECTION).doc(candidateId).get(),
        "Délai Firestore dépassé pour la vérification d'ID boutique",
        3000,
      );
      if (existingDoc && existingDoc.exists) {
        suffix += 1;
        continue;
      }
    } catch (_) {
      // Firestore indisponible : on s'appuie sur le catalogue mémoire.
    }
    return candidateId;
  }
  return `${baseId}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

function broadcastBoutiquesUpdated(boutiqueId) {
  const payload = JSON.stringify({
    type: "boutiques-updated",
    boutiqueId: normalizeBoutiqueId(boutiqueId),
  });
  wss.clients.forEach((client) => {
    if (client && client.readyState === WebSocket.OPEN) {
      try {
        client.send(payload);
      } catch (error) {
        console.warn("⚠️ Envoi boutiques-updated impossible:", error?.message || error);
      }
    }
  });
}

// Garantit le repli même pour un catalogue JSON plus ancien.
for (const boutique of Object.values(RESERVED_BOUTIQUES)) {
  boutique.textes = { ...(boutique.textes || {}) };
  if (!boutique.textes.indisponible) {
    boutique.textes.indisponible = DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT;
  }
  boutique.faq = normalizeStoredBoutiqueFaq(boutique.faq);
}

function cleanBoutiqueText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeBoutiqueId(value) {
  return String(value || "").trim().toUpperCase();
}

function cleanBoutiqueFaqLine(value) {
  return cleanBoutiqueText(value).replace(/\s+/g, " ");
}

function sanitizeFaqId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, BOUTIQUE_FAQ_ID_MAX_LENGTH);
}

function generateUniqueFaqId(usedIds) {
  let index = 1;
  while (usedIds.has(`faq-${index}`)) index += 1;
  return `faq-${index}`;
}

function ensureUniqueFaqId(rawId, usedIds) {
  let id = sanitizeFaqId(rawId);
  if (!id) {
    id = generateUniqueFaqId(usedIds);
  } else if (usedIds.has(id)) {
    const base = id;
    let suffix = 2;
    while (usedIds.has(`${base}-${suffix}`)) suffix += 1;
    id = `${base}-${suffix}`;
  }
  usedIds.add(id);
  return id;
}

function validateBoutiqueFaq(rawFaq) {
  if (!Array.isArray(rawFaq)) {
    return { ok: false, error: "Le champ faq doit être un tableau" };
  }
  if (rawFaq.length > BOUTIQUE_FAQ_MAX_ITEMS) {
    return {
      ok: false,
      error: `La FAQ ne peut pas contenir plus de ${BOUTIQUE_FAQ_MAX_ITEMS} questions`,
    };
  }

  const usedIds = new Set();
  const faq = [];
  for (let index = 0; index < rawFaq.length; index += 1) {
    const entry = rawFaq[index];
    const position = index + 1;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `FAQ ${position} : entrée invalide` };
    }

    const label = cleanBoutiqueFaqLine(entry.label);
    if (!label) {
      return { ok: false, error: `FAQ ${position} : le libellé (label) est requis` };
    }
    if (label.length > BOUTIQUE_FAQ_LABEL_MAX_LENGTH) {
      return {
        ok: false,
        error: `FAQ ${position} : le libellé dépasse ${BOUTIQUE_FAQ_LABEL_MAX_LENGTH} caractères`,
      };
    }

    if (!Array.isArray(entry.motsCles)) {
      return { ok: false, error: `FAQ ${position} : motsCles doit être un tableau` };
    }
    if (
      entry.motsCles.length < 1 ||
      entry.motsCles.length > BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS
    ) {
      return {
        ok: false,
        error: `FAQ ${position} : motsCles doit contenir entre 1 et ${BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS} éléments`,
      };
    }
    const motsCles = [];
    for (const rawKeyword of entry.motsCles) {
      const keyword = cleanBoutiqueFaqLine(rawKeyword);
      if (!keyword) {
        return { ok: false, error: `FAQ ${position} : un mot-clé est vide` };
      }
      if (keyword.length > BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH) {
        return {
          ok: false,
          error: `FAQ ${position} : un mot-clé dépasse ${BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH} caractères`,
        };
      }
      motsCles.push(keyword);
    }

    const reponse = cleanBoutiqueText(entry.reponse);
    if (!reponse) {
      return { ok: false, error: `FAQ ${position} : la réponse est requise` };
    }
    if (reponse.length > BOUTIQUE_FAQ_ANSWER_MAX_LENGTH) {
      return {
        ok: false,
        error: `FAQ ${position} : la réponse dépasse ${BOUTIQUE_FAQ_ANSWER_MAX_LENGTH} caractères`,
      };
    }

    const id = ensureUniqueFaqId(entry.id, usedIds);
    faq.push({ id, label, motsCles, reponse });
  }

  return { ok: true, faq };
}

// Version tolérante pour les données déjà stockées dans Firestore ou le JSON.
function normalizeStoredBoutiqueFaq(rawFaq) {
  if (!Array.isArray(rawFaq)) return [];
  const usedIds = new Set();
  const faq = [];
  for (const raw of rawFaq) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const label = cleanBoutiqueFaqLine(raw.label).slice(0, BOUTIQUE_FAQ_LABEL_MAX_LENGTH);
    const reponse = cleanBoutiqueText(raw.reponse).slice(0, BOUTIQUE_FAQ_ANSWER_MAX_LENGTH);
    const motsCles = Array.isArray(raw.motsCles)
      ? raw.motsCles
          .map((keyword) =>
            cleanBoutiqueFaqLine(keyword).slice(0, BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH),
          )
          .filter(Boolean)
          .slice(0, BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS)
      : [];
    if (!label || !reponse || motsCles.length < 1) continue;
    const id = ensureUniqueFaqId(raw.id, usedIds);
    faq.push({ id, label, motsCles, reponse });
    if (faq.length >= BOUTIQUE_FAQ_MAX_ITEMS) break;
  }
  return faq;
}

function withBoutiqueTimeout(promise, message, delay = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(message || "Délai dépassé")), delay);
    }),
  ]);
}

function applyBoutiqueOverride(boutique, data) {
  if (!boutique || !data || typeof data !== "object") return boutique;

  const nom = cleanBoutiqueText(data.nom);
  if (nom) boutique.nom = nom.slice(0, 120);

  if (BOUTIQUE_ALLOWED_VOICES.includes(data.voix)) {
    boutique.voix = data.voix;
  }

  if (data.textes && typeof data.textes === "object") {
    boutique.textes = { ...(boutique.textes || {}) };
    for (const key of BOUTIQUE_ALL_TEXT_KEYS) {
      const text = cleanBoutiqueText(data.textes[key]);
      if (text) boutique.textes[key] = text.slice(0, BOUTIQUE_TEXT_MAX_LENGTH);
    }
  }

  // Repli systématique : un document Firestore plus ancien peut ne pas
  // contenir encore le message d'indisponibilité.
  boutique.textes = { ...(boutique.textes || {}) };
  if (!boutique.textes.indisponible) {
    boutique.textes.indisponible = DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT;
  }

  if (data.faq !== undefined) {
    boutique.faq = normalizeStoredBoutiqueFaq(data.faq);
  }
  if (!Array.isArray(boutique.faq)) {
    boutique.faq = [];
  }

  return boutique;
}

function extractBoutiqueAuthToken(req) {
  const authHeader = String(req.headers.authorization || "");
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  return String(
    bearerToken ||
    req.headers["x-auth-token"] ||
    req.query?.token ||
    req.body?.authToken ||
    ""
  ).trim();
}

function findBoutiqueTokenOwner(token) {
  if (!token) return null;
  for (const userId of userAuthTokens.keys()) {
    if (validateAuthToken(userId, token)) {
      return userId;
    }
  }
  return null;
}

function authorizeBoutiqueOwner(req, boutiqueId) {
  const token = extractBoutiqueAuthToken(req);
  if (!token) {
    return { status: 401, error: "Authentification requise" };
  }
  const owner = findBoutiqueTokenOwner(token);
  if (!owner) {
    return { status: 401, error: "Token d'authentification invalide ou expiré" };
  }
  if (owner !== boutiqueId) {
    return { status: 403, error: "Ce token n'appartient pas à cette boutique" };
  }
  return { ok: true, userId: owner };
}

let boutiqueCatalogReady = Promise.resolve();

async function loadBoutiqueOverrides() {
  try {
    const snapshot = await withBoutiqueTimeout(
      db.collection(BOUTIQUES_COLLECTION).get(),
      "Délai Firestore dépassé pour le catalogue boutiques",
    );

    let merged = 0;
    let added = 0;
    snapshot.forEach((doc) => {
      const data = doc.data() || {};
      const boutiqueId = normalizeBoutiqueId(doc.id || data.id);
      if (!boutiqueId) return;
      const existing = RESERVED_BOUTIQUES[boutiqueId];
      if (existing) {
        applyBoutiqueOverride(existing, data);
        merged += 1;
      } else {
        RESERVED_BOUTIQUES[boutiqueId] = normalizeDynamicBoutique(boutiqueId, data);
        added += 1;
      }
    });
    console.log(
      `🏪 Catalogue boutiques Firestore chargé (${merged} fusionnée(s), ${added} dynamique(s) ajoutée(s))`,
    );
  } catch (error) {
    console.warn(
      "⚠️ Firestore indisponible pour les boutiques, catalogue server/boutiques.json conservé :",
      error?.message || error,
    );
  }
}

boutiqueCatalogReady = loadBoutiqueOverrides();

const boutiqueTtsCache = new Map();

app.get("/api/boutiques", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  res.set("Cache-Control", "no-store");
  res.json(Object.values(RESERVED_BOUTIQUES));
});

app.post("/api/boutiques", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}

  const token = extractBoutiqueAuthToken(req);
  if (!token) {
    return res.status(401).json({ error: "Authentification requise" });
  }
  const headerUserId = String(req.headers["x-user-id"] || "").trim();
  const callerId = headerUserId && validateAuthToken(headerUserId, token)
    ? headerUserId
    : findBoutiqueTokenOwner(token);
  if (!callerId) {
    return res.status(401).json({ error: "Token d'authentification invalide ou expiré" });
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body
    : {};

  const nom = cleanBoutiqueFaqLine(body.nom);
  if (!nom || nom.length < BOUTIQUE_NAME_MIN_LENGTH || nom.length > BOUTIQUE_NAME_MAX_LENGTH) {
    return res.status(400).json({
      error: `Le nom de la boutique doit contenir entre ${BOUTIQUE_NAME_MIN_LENGTH} et ${BOUTIQUE_NAME_MAX_LENGTH} caractères`,
    });
  }

  let horaires = "";
  if (body.horaires !== undefined && body.horaires !== null) {
    if (typeof body.horaires !== "string") {
      return res.status(400).json({ error: "Le champ horaires est invalide" });
    }
    horaires = cleanBoutiqueText(body.horaires);
    if (horaires.length > BOUTIQUE_FIELD_MAX_LENGTH) {
      return res.status(400).json({
        error: `Les horaires dépassent la limite de ${BOUTIQUE_FIELD_MAX_LENGTH} caractères`,
      });
    }
  }

  let adresse = "";
  if (body.adresse !== undefined && body.adresse !== null) {
    if (typeof body.adresse !== "string") {
      return res.status(400).json({ error: "Le champ adresse est invalide" });
    }
    adresse = cleanBoutiqueText(body.adresse);
    if (adresse.length > BOUTIQUE_FIELD_MAX_LENGTH) {
      return res.status(400).json({
        error: `L'adresse dépasse la limite de ${BOUTIQUE_FIELD_MAX_LENGTH} caractères`,
      });
    }
  }

  let voix = BOUTIQUE_ALLOWED_VOICES[0];
  if (body.voix !== undefined && body.voix !== null && String(body.voix).trim() !== "") {
    const requestedVoice = String(body.voix).trim();
    if (!BOUTIQUE_ALLOWED_VOICES.includes(requestedVoice)) {
      return res.status(400).json({
        error: `Voix invalide. Valeurs acceptées : ${BOUTIQUE_ALLOWED_VOICES.join(", ")}`,
      });
    }
    voix = requestedVoice;
  }

  try {
    const boutiqueId = await generateUniqueBoutiqueId(nom);
    const textes = buildDefaultBoutiqueTexts(nom, { horaires, adresse });
    const boutique = normalizeDynamicBoutique(boutiqueId, {
      id: boutiqueId,
      nom,
      voix,
      textes,
      faq: [],
    });

    let persisted = true;
    try {
      const firestoreDoc = {
        id: boutiqueId,
        nom,
        voix,
        textes: {
          salutation: textes.salutation,
          horaires: textes.horaires,
          adresse: textes.adresse,
          repli: textes.repli,
          indisponible: textes.indisponible,
        },
        faq: [],
        createdBy: String(callerId),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      await withBoutiqueTimeout(
        db.collection(BOUTIQUES_COLLECTION).doc(boutiqueId).set(firestoreDoc),
        "Délai Firestore dépassé pour la création de la boutique",
      );
    } catch (error) {
      persisted = false;
      console.warn(
        `⚠️ Création Firestore impossible pour ${boutiqueId}, ajout en mémoire uniquement :`,
        error?.message || error,
      );
    }

    RESERVED_BOUTIQUES[boutiqueId] = boutique;
    broadcastBoutiquesUpdated(boutiqueId);

    console.log(`🏪 Nouvelle boutique créée : ${boutiqueId} (${nom}) par ${callerId} [persisted=${persisted}]`);
    return res.status(201).json({ boutique, persisted });
  } catch (error) {
    console.error("Erreur API POST /api/boutiques :", error);
    return res.status(500).json({ error: "Impossible de créer la boutique pour le moment" });
  }
});

app.put("/api/boutiques/:id/messages", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  const boutiqueId = normalizeBoutiqueId(req.params?.id);
  const boutique = RESERVED_BOUTIQUES[boutiqueId];
  if (!boutique) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }

  const auth = authorizeBoutiqueOwner(req, boutiqueId);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};

  let voice = BOUTIQUE_ALLOWED_VOICES.includes(boutique.voix)
    ? boutique.voix
    : BOUTIQUE_ALLOWED_VOICES[0];
  if (body.voix !== undefined) {
    const requestedVoice = String(body.voix || "").trim();
    if (!BOUTIQUE_ALLOWED_VOICES.includes(requestedVoice)) {
      return res.status(400).json({
        error: `Voix invalide. Valeurs acceptées : ${BOUTIQUE_ALLOWED_VOICES.join(", ")}`,
      });
    }
    voice = requestedVoice;
  }

  if (!body.textes || typeof body.textes !== "object" || Array.isArray(body.textes)) {
    return res.status(400).json({ error: "Le champ textes est requis" });
  }

  const textes = {};
  for (const key of BOUTIQUE_TEXT_KEYS) {
    if (!(key in body.textes)) {
      return res.status(400).json({ error: `Le texte "${key}" est manquant` });
    }
    const cleaned = cleanBoutiqueText(body.textes[key]);
    if (!cleaned) {
      return res.status(400).json({ error: `Le texte "${key}" ne peut pas être vide` });
    }
    if (cleaned.length > BOUTIQUE_TEXT_MAX_LENGTH) {
      return res.status(400).json({
        error: `Le texte "${key}" dépasse la limite de ${BOUTIQUE_TEXT_MAX_LENGTH} caractères (${cleaned.length} reçus)`,
      });
    }
    textes[key] = cleaned;
  }

  // Le 5e message est optionnel pour rester rétrocompatible avec les
  // clients qui n'envoient encore que les quatre textes historiques.
  for (const key of BOUTIQUE_OPTIONAL_TEXT_KEYS) {
    if (!(key in body.textes)) continue;
    const cleaned = cleanBoutiqueText(body.textes[key]);
    if (!cleaned) {
      return res.status(400).json({ error: `Le texte "${key}" ne peut pas être vide` });
    }
    if (cleaned.length > BOUTIQUE_TEXT_MAX_LENGTH) {
      return res.status(400).json({
        error: `Le texte "${key}" dépasse la limite de ${BOUTIQUE_TEXT_MAX_LENGTH} caractères (${cleaned.length} reçus)`,
      });
    }
    textes[key] = cleaned;
  }

  let faq = null;
  if (body.faq !== undefined) {
    const faqResult = validateBoutiqueFaq(body.faq);
    if (!faqResult.ok) {
      return res.status(400).json({ error: faqResult.error });
    }
    faq = faqResult.faq;
  }

  let persisted = true;
  try {
    const firestorePayload = {
      voix: voice,
      textes,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (faq !== null) {
      firestorePayload.faq = faq;
    }
    await withBoutiqueTimeout(
      db.collection(BOUTIQUES_COLLECTION).doc(boutiqueId).set(
        firestorePayload,
        { merge: true },
      ),
      "Délai Firestore dépassé pour la sauvegarde des messages",
    );

  } catch (error) {
    persisted = false;
    console.warn(
      `⚠️ Sauvegarde Firestore impossible pour ${boutiqueId}, mise à jour en mémoire uniquement :`,
      error?.message || error,
    );
  }

  boutique.voix = voice;
  boutique.textes = { ...(boutique.textes || {}), ...textes };
  if (faq !== null) {
    boutique.faq = faq;
  } else if (!Array.isArray(boutique.faq)) {
    boutique.faq = [];
  }

  for (const key of Array.from(boutiqueTtsCache.keys())) {
    if (key.startsWith(`${boutiqueId}:`)) {
      boutiqueTtsCache.delete(key);
    }
  }

  return res.status(200).json({ ...boutique, persisted });
});

async function generateBoutiqueTts(voice, text) {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 7000,
    synthesisTimeoutMs: 7000,
  });
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text);
  const chunks = [];

  return new Promise((resolve, reject) => {
    audioStream.on("data", (chunk) => chunks.push(chunk));
    audioStream.on("end", () => resolve(Buffer.concat(chunks)));
    audioStream.on("error", reject);
  });
}

app.get("/api/boutique-tts", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  const boutiqueId = getBoutiqueId(req.query?.boutiqueId);
  const type = String(req.query?.type || "");
  const isFaq = type === "faq";
  const validTypes = [...BOUTIQUE_ALL_TEXT_KEYS];
  if (!isFaq && !validTypes.includes(type)) {
    return res.status(400).json({ error: "Type de texte boutique invalide" });
  }

  const boutique = RESERVED_BOUTIQUES[boutiqueId];
  let text = "";
  let faqId = "";
  if (isFaq) {
    faqId = String(req.query?.faqId || "").trim();
    const faqList = Array.isArray(boutique?.faq) ? boutique.faq : [];
    const faqItem = faqId
      ? faqList.find((item) => item && item.id === faqId)
      : null;
    if (!boutique || !faqItem) {
      return res.status(404).json({ error: "Question FAQ introuvable" });
    }
    text = faqItem.reponse;
  } else {
    const fallbackText = type === "indisponible" ? DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT : "";
    text = boutique?.textes?.[type] || fallbackText;
    if (!boutique || !text) {
      return res.status(404).json({ error: "Texte boutique introuvable" });
    }
  }

  const voice = boutique.voix || "fr-FR-DeniseNeural";
  const cacheKey = isFaq
    ? `${boutiqueId}:faq:${faqId}:${voice}:${text}`
    : `${boutiqueId}:${type}:${voice}:${text}`;
  let generation = boutiqueTtsCache.get(cacheKey);
  if (!generation) {
    generation = Promise.race([
      generateBoutiqueTts(voice, text),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Délai TTS dépassé")), 7000);
      }),
    ]);
    boutiqueTtsCache.set(cacheKey, generation);
    generation.catch(() => {
      if (boutiqueTtsCache.get(cacheKey) === generation) boutiqueTtsCache.delete(cacheKey);
    });
  }

  try {
    const buffer = await generation;
    res.set({
      "Content-Type": "audio/mpeg",
      "Cache-Control": "public, max-age=3600",
    });
    return res.send(buffer);
  } catch (error) {
    console.error("Génération TTS boutique impossible:", error);
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
});

app.post("/api/boutique-tts/preview", async (req, res) => {
  const token = extractBoutiqueAuthToken(req);
  const owner = findBoutiqueTokenOwner(token);
  if (!owner) {
    return res.status(401).json({ error: "Authentification invalide ou expirée" });
  }

  const voice = String(req.body?.voix || BOUTIQUE_ALLOWED_VOICES[0]).trim();
  if (!BOUTIQUE_ALLOWED_VOICES.includes(voice)) {
    return res.status(400).json({ error: "Voix invalide pour l'aperçu" });
  }

  const text = cleanBoutiqueText(req.body?.text);
  if (!text) {
    return res.status(400).json({ error: "Le texte de l'aperçu ne peut pas être vide" });
  }
  if (text.length > BOUTIQUE_TEXT_MAX_LENGTH) {
    return res.status(400).json({
      error: `Le texte de l'aperçu dépasse la limite de ${BOUTIQUE_TEXT_MAX_LENGTH} caractères`,
    });
  }

  try {
    const buffer = await Promise.race([
      generateBoutiqueTts(voice, text),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Délai TTS dépassé")), 7000);
      }),
    ]);
    res.set({
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
    });
    return res.send(buffer);
  } catch (error) {
    console.error("Aperçu TTS boutique impossible:", error);
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
});


app.post("/api/boutique-token", async (req, res) => {
  try {
    const callId = String(req.body?.callId || "");
    const role = String(req.body?.role || "");
    if (!/^[a-z0-9-]{8,40}$/i.test(callId) || !["caller", "agent", "amina"].includes(role)) {
      return res.status(400).json({ error: "Paramètres d'appel boutique invalides" });
    }

    const roomName = `boutique-${callId}`;
    const userId = role === "agent"
      ? `boutique-soleil-${callId}`
      : role === "amina"
        ? `Amina-${callId}`
        : `boutique-caller-${req.authUserId}-${callId}`;
    const token = await createLiveKitToken({
      userId,
      displayName: role === "agent"
        ? "Boutique Soleil"
        : role === "amina"
          ? "Amina"
          : getUserDisplayName(req.authUserId) || req.authUserId,
      roomName,
      canPublish: true,
    });

    return res.json({ token, url: LIVEKIT_URL, roomName });
  } catch (error) {
    console.error("Erreur API POST /api/boutique-token :", error);
    return res.status(500).json({ error: "Impossible de générer le token LiveKit boutique" });
  }
});

const boutiqueNotices = new Map();

function getBoutiqueId(value) {
  return String(value || "BOUTIQUE-SOLEIL").trim().toUpperCase();
}

app.get("/api/boutique-notice", (req, res) => {
  const callId = String(req.query?.callId || "").trim();
  const boutiqueNotice = boutiqueNotices.get(callId) || null;
  res.json({ notice: boutiqueNotice });
});

app.post("/api/boutique-notice", (req, res) => {
  const boutiqueId = getBoutiqueId(req.body?.boutiqueId);
  const callId = String(req.body?.callId || "");
  const state = String(req.body?.status || req.body?.state || "");
  if (!/^[a-z0-9-]{8,40}$/i.test(callId) || !["listening", "answering", "answered", "ended"].includes(state)) {
    return res.status(400).json({ error: "État d'appel boutique invalide" });
  }

  let boutiqueNotice = boutiqueNotices.get(callId) || null;

  if (state === "listening") {
    boutiqueNotice = {
      callId,
      state,
      status: state,
      boutiqueId,
      message: `Appel en cours pour la ${RESERVED_BOUTIQUES[boutiqueId]?.nom || boutiqueId}. Quelqu’un écoute le message. Tu n’es pas en ligne.`,
    };
  } else if (boutiqueNotice?.callId === callId) {
    if (state === "answering") {
      boutiqueNotice = { ...boutiqueNotice, state, status: state };
    } else {
      boutiqueNotice = {
        callId,
        state,
        status: state,
        boutiqueId,
        message: state === "answered" ? "Amina est en ligne" : "Appel terminé",
      };
    }
  }

  boutiqueNotices.set(callId, boutiqueNotice);
  return res.json({ notice: boutiqueNotice });
});

// =========================================================
// APPELS MANQUÉS DES BOUTIQUES
// =========================================================
const boutiqueMissedCallsFallback = new Map();

function getBoutiqueMissedCallsFallbackMap(boutiqueId) {
  let entries = boutiqueMissedCallsFallback.get(boutiqueId);
  if (!entries) {
    entries = new Map();
    boutiqueMissedCallsFallback.set(boutiqueId, entries);
  }
  return entries;
}

function getBoutiqueMissedCallsCollection(boutiqueId) {
  return db
    .collection(BOUTIQUES_COLLECTION)
    .doc(boutiqueId)
    .collection(BOUTIQUE_MISSED_CALLS_SUBCOLLECTION);
}

function safeBoutiqueMissedCallId(callId) {
  const safe = String(callId || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 120);
  return safe || `call_${Date.now()}`;
}

function missedCallTimestampToMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function serializeBoutiqueMissedCall(record, docId) {
  const data = record && typeof record === "object" ? record : {};
  const createdAtMs = missedCallTimestampToMillis(data.createdAt);
  const calledBackAtMs = missedCallTimestampToMillis(data.calledBackAt);
  return {
    id: docId || safeBoutiqueMissedCallId(data.callId),
    callId: typeof data.callId === "string" ? data.callId : "",
    boutiqueId: typeof data.boutiqueId === "string" ? data.boutiqueId : "",
    callerId: typeof data.callerId === "string" ? data.callerId : "",
    reason: typeof data.reason === "string" ? data.reason : "",
    questions: Array.isArray(data.questions)
      ? data.questions.filter((question) => typeof question === "string")
      : [],
    seen: data.seen === true,
    calledBack: data.calledBack === true,
    createdAt: createdAtMs ? new Date(createdAtMs).toISOString() : null,
    calledBackAt: calledBackAtMs ? new Date(calledBackAtMs).toISOString() : null,
  };
}

function notifyBoutiqueMissedCallUpdated(boutiqueId) {
  const user = users.get(boutiqueId);
  const targetWs = user?.ws;
  if (targetWs && targetWs.readyState === WebSocket.OPEN) {
    try {
      targetWs.send(
        JSON.stringify({ type: "boutique-missed-call-updated", boutiqueId }),
      );
    } catch (error) {
      console.warn("Notification WebSocket appel manqué impossible:", error?.message || error);
    }
  }
}

async function upsertBoutiqueMissedCall(boutiqueId, payload) {
  const docId = safeBoutiqueMissedCallId(payload.callId);
  const fallbackMap = getBoutiqueMissedCallsFallbackMap(boutiqueId);
  const createdAtFallback = new Date().toISOString();

  try {
    const docRef = getBoutiqueMissedCallsCollection(boutiqueId).doc(docId);
    let existing = null;
    try {
      const snapshot = await withBoutiqueTimeout(
        docRef.get(),
        "Délai Firestore dépassé pour la lecture de l'appel manqué",
        2500,
      );
      if (snapshot.exists) existing = snapshot.data() || null;
    } catch (_) {
      existing = null;
    }

    const payloadData = {
      callId: payload.callId,
      boutiqueId,
      callerId: payload.callerId,
      reason: payload.reason,
      questions: payload.questions,
      seen: existing ? existing.seen === true : false,
      calledBack: existing ? existing.calledBack === true : false,
      createdAt:
        existing && existing.createdAt ? existing.createdAt : FieldValue.serverTimestamp(),
    };
    if (existing && existing.calledBackAt) {
      payloadData.calledBackAt = existing.calledBackAt;
    }

    await withBoutiqueTimeout(
      docRef.set(payloadData, { merge: true }),
      "Délai Firestore dépassé pour l'enregistrement de l'appel manqué",
    );
    fallbackMap.delete(docId);
    return serializeBoutiqueMissedCall(
      existing
        ? { ...existing, ...payloadData }
        : { ...payloadData, createdAt: createdAtFallback },
      docId,
    );
  } catch (error) {
    console.warn(
      `⚠️ Firestore indisponible pour l'appel manqué ${boutiqueId}/${docId}, repli mémoire :`,
      error?.message || error,
    );
    const existing = fallbackMap.get(docId) || null;
    const record = existing
      ? {
          ...existing,
          callId: payload.callId,
          boutiqueId,
          callerId: payload.callerId,
          reason: payload.reason,
          questions: payload.questions,
        }
      : {
          callId: payload.callId,
          boutiqueId,
          callerId: payload.callerId,
          reason: payload.reason,
          questions: payload.questions,
          seen: false,
          calledBack: false,
          createdAt: createdAtFallback,
        };
    fallbackMap.set(docId, record);
    return serializeBoutiqueMissedCall(record, docId);
  }
}

async function readBoutiqueMissedCalls(boutiqueId) {
  const fallbackMap = boutiqueMissedCallsFallback.get(boutiqueId) || new Map();
  const records = [];
  const seenDocIds = new Set();

  try {
    const snapshot = await withBoutiqueTimeout(
      getBoutiqueMissedCallsCollection(boutiqueId).get(),
      "Délai Firestore dépassé pour la lecture des appels manqués",
    );
    snapshot.forEach((doc) => {
      records.push(serializeBoutiqueMissedCall(doc.data() || {}, doc.id));
      seenDocIds.add(doc.id);
    });
  } catch (error) {
    console.warn(
      `⚠️ Firestore indisponible pour les appels manqués de ${boutiqueId}, lecture du repli mémoire :`,
      error?.message || error,
    );
  }

  for (const [docId, record] of fallbackMap.entries()) {
    if (seenDocIds.has(docId)) continue;
    records.push(serializeBoutiqueMissedCall(record, docId));
  }

  records.sort(
    (a, b) =>
      missedCallTimestampToMillis(b.createdAt) - missedCallTimestampToMillis(a.createdAt),
  );
  const unseenCount = records.filter((record) => record.seen === false).length;
  return { records, unseenCount };
}

async function markAllBoutiqueMissedCallsSeen(boutiqueId) {
  const fallbackMap = boutiqueMissedCallsFallback.get(boutiqueId) || new Map();
  let updated = 0;

  try {
    const collectionRef = getBoutiqueMissedCallsCollection(boutiqueId);
    const snapshot = await withBoutiqueTimeout(
      collectionRef.get(),
      "Délai Firestore dépassé pour la lecture des appels manqués",
    );
    const unseenRefs = [];
    snapshot.forEach((doc) => {
      const data = doc.data() || {};
      if (data.seen !== true) unseenRefs.push(doc.ref);
    });
    if (unseenRefs.length > 0) {
      const batch = db.batch();
      unseenRefs.forEach((docRef) => batch.update(docRef, { seen: true }));
      await withBoutiqueTimeout(
        batch.commit(),
        "Délai Firestore dépassé pour le marquage des appels manqués",
      );
    }
    updated = unseenRefs.length;
  } catch (error) {
    console.warn(
      `⚠️ Firestore indisponible pour marquer les appels manqués de ${boutiqueId} comme vus, repli mémoire :`,
      error?.message || error,
    );
  }

  for (const record of fallbackMap.values()) {
    if (record.seen !== true) {
      record.seen = true;
      updated += 1;
    }
  }
  return updated;
}

async function markBoutiqueMissedCallCalledBack(boutiqueId, callId) {
  const docId = safeBoutiqueMissedCallId(callId);
  const fallbackMap = boutiqueMissedCallsFallback.get(boutiqueId) || new Map();
  const calledBackAtFallback = new Date().toISOString();

  try {
    const docRef = getBoutiqueMissedCallsCollection(boutiqueId).doc(docId);
    await withBoutiqueTimeout(
      docRef.set(
        {
          seen: true,
          calledBack: true,
          calledBackAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
      "Délai Firestore dépassé pour le rappel de l'appel manqué",
    );
    const existingFallback = fallbackMap.get(docId);
    if (existingFallback) {
      existingFallback.seen = true;
      existingFallback.calledBack = true;
      existingFallback.calledBackAt = calledBackAtFallback;
    }
    try {
      const snapshot = await docRef.get();
      if (snapshot.exists) {
        return serializeBoutiqueMissedCall(snapshot.data() || {}, docId);
      }
    } catch (_) {}
    return serializeBoutiqueMissedCall(
      {
        id: docId,
        callId,
        boutiqueId,
        seen: true,
        calledBack: true,
        calledBackAt: calledBackAtFallback,
      },
      docId,
    );
  } catch (error) {
    console.warn(
      `⚠️ Firestore indisponible pour le rappel de ${boutiqueId}/${docId}, repli mémoire :`,
      error?.message || error,
    );
    const existing = fallbackMap.get(docId) || {
      callId,
      boutiqueId,
      callerId: "",
      reason: "",
      questions: [],
      createdAt: calledBackAtFallback,
    };
    const record = {
      ...existing,
      callId,
      boutiqueId,
      seen: true,
      calledBack: true,
      calledBackAt: calledBackAtFallback,
    };
    fallbackMap.set(docId, record);
    return serializeBoutiqueMissedCall(record, docId);
  }
}

app.post("/api/boutiques/:id/missed-calls", requireAuth, async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  const boutiqueId = normalizeBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const callId = String(body.callId || "").trim();
  if (!callId) {
    return res.status(400).json({ error: "callId requis" });
  }
  const reason = String(body.reason || "").trim();
  if (!BOUTIQUE_MISSED_CALL_REASONS.includes(reason)) {
    return res.status(400).json({ error: "Motif d'appel manqué invalide" });
  }

  let questions = [];
  if (body.questions !== undefined) {
    if (!Array.isArray(body.questions)) {
      return res.status(400).json({ error: "questions doit être un tableau" });
    }
    if (body.questions.length > 10) {
      return res.status(400).json({ error: "Maximum 10 questions" });
    }
    questions = body.questions
      .map((question) =>
        typeof question === "string"
          ? cleanBoutiqueText(question).replace(/\s+/g, " ").trim().slice(0, 80)
          : "",
      )
      .filter(Boolean);
  }

  try {
    const missedCall = await upsertBoutiqueMissedCall(boutiqueId, {
      callId,
      callerId: req.authUserId,
      reason,
      questions,
    });
    notifyBoutiqueMissedCallUpdated(boutiqueId);
    return res.json({ success: true, missedCall });
  } catch (error) {
    console.error("Erreur API POST /api/boutiques/:id/missed-calls :", error);
    return res.status(500).json({ error: "Enregistrement de l'appel manqué impossible" });
  }
});

app.get("/api/boutiques/:id/missed-calls", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  const boutiqueId = normalizeBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }
  const auth = authorizeBoutiqueOwner(req, boutiqueId);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  try {
    const { records, unseenCount } = await readBoutiqueMissedCalls(boutiqueId);
    return res.json({ missedCalls: records.slice(0, 30), unseenCount });
  } catch (error) {
    console.error("Erreur API GET /api/boutiques/:id/missed-calls :", error);
    return res.status(500).json({ error: "Lecture des appels manqués impossible" });
  }
});

app.patch("/api/boutiques/:id/missed-calls", async (req, res) => {
  try {
    await boutiqueCatalogReady;
  } catch (_) {}
  const boutiqueId = normalizeBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }
  const auth = authorizeBoutiqueOwner(req, boutiqueId);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(body.action || "").trim();

  try {
    if (action === "mark-all-seen") {
      const updated = await markAllBoutiqueMissedCallsSeen(boutiqueId);
      notifyBoutiqueMissedCallUpdated(boutiqueId);
      return res.json({ success: true, action, updated });
    }

    if (action === "mark-called-back") {
      const callId = String(body.callId || "").trim();
      if (!callId) {
        return res.status(400).json({ error: "callId requis pour mark-called-back" });
      }
      const missedCall = await markBoutiqueMissedCallCalledBack(boutiqueId, callId);
      notifyBoutiqueMissedCallUpdated(boutiqueId);
      return res.json({ success: true, action, missedCall });
    }

    return res.status(400).json({ error: "Action invalide" });
  } catch (error) {
    console.error("Erreur API PATCH /api/boutiques/:id/missed-calls :", error);
    return res.status(500).json({ error: "Mise à jour des appels manqués impossible" });
  }
});

// =========================================================
// HEARTBEAT (Garde les connexions actives)
// =========================================================
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.missedHeartbeatIntervals = (ws.missedHeartbeatIntervals || 0) + 1;
      if (ws.missedHeartbeatIntervals >= 2) {
        console.log(`[HEARTBEAT] Client removed after 2 missed checks: ${ws.userId || "unknown"}`);
        if (ws.userId && users.get(ws.userId)?.ws === ws) {
          const existingUser = users.get(ws.userId);
          users.set(ws.userId, { ws: null, pushToken: existingUser.pushToken });
          roomManager.markLeftInAllRooms(ws.userId);
        }
        return ws.terminate();
      }
      console.warn(`[HEARTBEAT] Missed check for ${ws.userId || "unknown"}; verifying again before disconnect.`);
    } else {
      ws.missedHeartbeatIntervals = 0;
    }

    ws.isAlive = false;

    try {
      ws.ping();
      ws.send(JSON.stringify({ type: "ping" }));
    } catch (e) {
      console.error("Erreur envoi ping :", e);
    }
  });
}, 30000);

wss.on("close", () => {
  clearInterval(interval);
});

// =========================================================
// GESTION DES CONNEXIONS WEBSOCKET
// =========================================================
wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.missedHeartbeatIntervals = 0;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", async (message) => {
    ws.isAlive = true;

    try {
      const data = JSON.parse(message);
      // Récupération de la propriété isVideo transmise par le client
      const {
        type,
        userId,
        pushToken,
        targetId,
        offer,
        answer,
        candidate,
        isVideo,
        isVideoUpgrade,
        callId,
      } = data;

      if (type === "pong") {
        return;
      }

      // 1. Enregistrement / Reconnexion de l'utilisateur
      if (type === "register-user") {
        const { authToken } = data;

        if (typeof data.displayName === "string") {
          const cleanName = data.displayName.replace(/[<>"'`]/g, "").trim().slice(0, 40);
          if (cleanName) userDisplayNames.set(userId, cleanName);
        }

        // VÉRIFICATION DE LA PRÉSENCE DANS LA MAP
        if (users.has(userId)) {
          const existingUser = users.get(userId);
          const storedTokenData = userAuthTokens.get(userId);

          // Vérifier le token d'authentification avec expiration
          if (storedTokenData && !validateAuthToken(userId, authToken)) {
            // Auto-réparation : si aucune session VIVANTE n'existe pour ce
            // compte (socket null, fermé, ou CE socket-ci), ré-émettre un
            // token neuf au lieu d'enfermer le client dans un rejet infini.
            // Un appareil au token périmé (vieille appli, stockage vidé,
            // redéploiement Render) peut ainsi se réinscrire tout seul.
            // La protection anti-usurpation est conservée : si une AUTRE
            // socket vivante utilise déjà ce compte, le rejet reste ferme.
            const liveSocket =
              existingUser.ws && existingUser.ws.readyState === WebSocket.OPEN
                ? existingUser.ws
                : null;
            const isHijackAttempt = !!(liveSocket && liveSocket !== ws);

            if (!isHijackAttempt) {
              const reissued = generateAuthToken(userId);
              userAuthTokens.set(userId, { token: reissued, createdAt: Date.now() });
              console.warn(
                `🔁 Token inconnu/expiré pour ${userId} mais session inactive : ré-émission d'un token neuf`,
              );
            } else {
              console.warn(`⚠️ Token invalide ou expiré pour ${userId}, rejet de l'enregistrement (session active ailleurs)`);
              ws.send(
                JSON.stringify({
                  type: "registration-error",
                  reason: "Token d'authentification invalide ou expiré",
                }),
              );
              return;
            }
          }

          console.log(
            `🔄 Utilisateur ${userId} déjà présent dans la Map. Mise à jour de la connexion...`,
          );

          // Fermer l'ancien socket s'il existe et qu'il est encore actif
          if (existingUser.ws && existingUser.ws !== ws) {
            existingUser.ws.userId = null;
            existingUser.ws.terminate();
          }

          // Mise à jour : Nouveau socket + mise à jour du token
          users.set(userId, {
            ws: ws,
            pushToken: pushToken || existingUser.pushToken || null,
          });
          
          // IMPORTANT: Définir ws.userId pour les vérifications ultérieures
          ws.userId = userId;
        } else {
          // Nouvel utilisateur : générer un token
          const newToken = generateAuthToken(userId);
          userAuthTokens.set(userId, { token: newToken, createdAt: Date.now() });

          console.log(
            `✨ Nouvel utilisateur enregistré dans la Map : ${userId} avec token`,
          );
          users.set(userId, {
            ws: ws,
            pushToken: pushToken || null,
          });

          // IMPORTANT: Définir ws.userId pour les vérifications ultérieures
          ws.userId = userId;
        }

        const currentUser = users.get(userId);
        const currentTokenData = userAuthTokens.get(userId);
        const currentToken = currentTokenData ? currentTokenData.token : null;

        console.log(
          `👤 Statut : ${userId} | Token FCM : ${currentUser.pushToken || "Aucun"} | Token Auth : ${currentToken ? "existant" : "généré"}`,
        );
        console.log(
          "👥 Liste globale des utilisateurs enregistrés :",
          Array.from(users.keys()),
        );

        // Annuler le délai de grâce si l'utilisateur se reconnecte
        roomManager.cancelGracePeriod(userId);

        // IMPORTANT: Définir ws.userId pour les vérifications ultérieures
        ws.userId = userId;

        // Vérifier si l'utilisateur a des notifications de meeting en attente
        if (typeof meetingManager !== 'undefined') {
          await meetingManager._checkPendingMeetingNotifications(userId);
        }

        ws.send(
          JSON.stringify({
            type: "registered",
            userId: userId,
            authToken: currentToken,
          }),
        );
        return;
      }

      // 2. Fournir les iceServers TURN (credentials sécurisés)
      if (type === "get-ice-servers") {
        if (!ws.userId) {
          ws.send(JSON.stringify({ type: "error", reason: "Authentification requise (register-user)" }));
          return;
        }
        ws.send(
          JSON.stringify({
            type: "ice-servers",
            iceServers: TURN_CONFIG.iceServers,
          }),
        );
        return;
      }

      // 1. Mise à jour dans 'call-user' pour inclure le statut RINGING et le notId
      // Dans wss.on("message"):
      if (type === "call-user") {
        if (!ws.userId) {
          ws.send(JSON.stringify({ type: "error", reason: "Authentification requise (register-user)" }));
          return;
        }
        const targetUser = users.get(targetId);
        const targetWs = targetUser?.ws;
        const callTypeLabel = isVideo ? "vidéo" : "audio";
        const callEngine = data.engine === "livekit" ? "livekit" : (data.engine === "mesh" ? "mesh" : CALLS_ENGINE);

        const newCallId = `call_${Date.now()}_${ws.userId}`;
        const notificationId =
          data.notId || Math.floor(100000 + Math.random() * 900000);

        const callRecord = {
          from: ws.userId,
          targetId: targetId,
          offer: offer || null,
          isVideo: !!isVideo,
          status: "RINGING",
          notId: notificationId,
          engine: callEngine,
          roomName: newCallId,
        };

        // Enregistrement de l'appel avec le statut RINGING
        pendingCalls.set(newCallId, callRecord);
        if (callEngine === "livekit") {
          activeOneToOneCalls.set(newCallId, callRecord);
          ws.send(JSON.stringify({
            type: "livekit-call-ready",
            callId: newCallId,
            roomName: newCallId,
            targetId,
          }));
        }

        setTimeout(() => pendingCalls.delete(newCallId), 45000);

        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "incoming-call",
              callId: newCallId,
              from: ws.userId,
              offer: offer || null,
              isVideo: !!isVideo,
              notId: notificationId,
              engine: callEngine,
              roomName: newCallId,
            }),
          );

          if (targetUser.pushToken) {
            await envoyerNotificationPush(
              targetUser.pushToken,
              ws.userId,
              `Appel ${callTypeLabel} de ${ws.userId}`,
              ws.userId,
              newCallId,
              isVideo,
              notificationId,
            );
          }
        } else if (targetUser?.pushToken) {
          await envoyerNotificationPush(
            targetUser.pushToken,
            ws.userId,
            `Appel ${callTypeLabel} de ${ws.userId}`,
            ws.userId,
            newCallId,
            isVideo,
            notificationId,
          );

          ws.send(JSON.stringify({ type: "user-offline", targetId: targetId }));
        } else {
          ws.send(JSON.stringify({ type: "user-offline", targetId: targetId }));
        }
        return;
      }

      // 3. Récupérer l'offre SDP complète si l'application est ouverte via la notification FCM
      if (type === "get-offer") {
        const callData = pendingCalls.get(callId) || activeOneToOneCalls.get(callId);
        if (callData) {
          ws.send(
            JSON.stringify({
              type: "call-offer-details",
              callId: callId,
              from: callData.from,
              offer: callData.offer,
              isVideo: callData.isVideo,
              engine: callData.engine || "mesh",
              roomName: callData.roomName || callId,
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              type: "call-expired",
              callId: callId,
            }),
          );
        }
        return;
      }

      // 4. Transmettre la réponse (B -> A)
      // Envoyé par : B (celui qui répond) -> Reçu par : A (l'appelant)
      // Pourquoi : Transmettre la réponse SDP à l'appelant
      if (type === "answer-call") {
        // Retrouver l'appel associé et passer son statut à ACCEPTED
        let matchedCall = null;
        for (const [cId, callData] of pendingCalls.entries()) {
          if (callData.from === targetId || callData.targetId === ws.userId) {
            callData.status = "ACCEPTED";
            matchedCall = callData;
            break;
          }
        }
        if (!matchedCall && data.callId && activeOneToOneCalls.has(data.callId)) {
          matchedCall = activeOneToOneCalls.get(data.callId);
          matchedCall.status = "ACCEPTED";
        }

        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-answered",
              answer: answer || null,
              from: ws.userId, // Ajout de l'identifiant de l'expéditeur
              engine: data.engine || matchedCall?.engine || "mesh",
              roomName: data.roomName || matchedCall?.roomName || data.callId || null,
            }),
          );
        }
        return;
      }

      // 5. Échanger les candidats ICE
      // Envoyé par : A ou B -> Reçu par : l'autre participant
      // Pourquoi : Relayer les candidats ICE pour établir la connexion WebRTC
      if (type === "ice-candidate") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "ice-candidate",
              candidate: candidate,
              from: ws.userId, // Ajout de l'identifiant de l'expéditeur
            }),
          );
        }
        return;
      }

      // 6. Refus d'un appel
      if (type === "call-refused") {
        for (const [cId, callData] of activeOneToOneCalls.entries()) {
          if ((callData.from === targetId && callData.targetId === ws.userId) ||
              (callData.from === ws.userId && callData.targetId === targetId)) {
            activeOneToOneCalls.delete(cId);
            break;
          }
        }
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-refused",
              from: ws.userId,
            }),
          );
        }
        return;
      }

      // 7. Fin d'un appel
      if (type === "call-end") {
        for (const [cId, callData] of activeOneToOneCalls.entries()) {
          if ((callData.from === ws.userId && callData.targetId === targetId) ||
              (callData.from === targetId && callData.targetId === ws.userId)) {
            activeOneToOneCalls.delete(cId);
            break;
          }
        }
        // Recherche si l'appel était toujours au statut RINGING lors du raccrochage
        for (const [cId, callData] of pendingCalls.entries()) {
          if (callData.from === ws.userId && callData.targetId === targetId) {
            if (callData.status === "RINGING") {
              const targetUser = users.get(targetId);
              if (targetUser && targetUser.pushToken) {
                // Envoi de la notification d'appel manqué avec le même notId pour remplacer l'ancienne
                envoyerNotificationAppelManque(
                  targetUser.pushToken,
                  ws.userId,
                  callData.isVideo,
                  callData.notId,
                );
              }
            }
            pendingCalls.delete(cId);
            break;
          }
        }

        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: type,
              from: ws.userId,
              target: targetId,
            }),
          );
        }
        return;
      }

      // 8. Restart ICE
      // Envoyé par : A ou B -> Reçu par : l'autre participant
      // Pourquoi : Relancer la négociation ICE suite à un changement de réseau
      if (type === "restart-offer") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "restart-offer",
              offer: offer,
              from: ws.userId, // Ajout de l'identifiant de l'expéditeur
              isVideo: data.isVideo,
              isVideoUpgrade: data.isVideoUpgrade, // Relayé pour gérer la transition audio → vidéo
            }),
          );
        }
        return;
      }

      // 9. Partage d'écran (1-à-1)
      // Envoyé par : A ou B -> Reçu par : l'autre participant
      // Pourquoi : Relayer l'état du partage d'écran
      if (type === "screen-share-state") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "screen-share-state",
              active: !!data.active,
              from: ws.userId,
            }),
          );
        }
        return;
      }

      // 10. Like pour appel vidéo 1-à-1
      // Envoyé par : A ou B -> Reçu par : l'autre participant
      // Pourquoi : Relayer les likes pendant les appels vidéo
      if (type === "call-like") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-like",
              emoji: data.emoji,
              userId: ws.userId,
            }),
          );
          console.log(`[LIKE-1TO1] Like relayé de ${ws.userId} vers ${targetId}`);
        }
        return;
      }

      // =========================================================
      // APPEL DE GROUPE — Gestion des messages de groupe (Style WhatsApp)
      // =========================================================

      // 9. Création d'une salle d'appel de groupe
      // Envoyé par : Créateur -> Reçu par : Créateur (confirmation) + Invités (invitation)
      // Pourquoi : Créer une nouvelle salle et inviter les participants simultanément
      if (type === "group-create") {
        try {
          const { isVideo, invitedIds } = data;

          console.log(`[GROUPE] group-create reçu de ${ws.userId || "?"} avec invitedIds:`, invitedIds);

          // a. Vérifier que ws.userId est défini (utilisateur enregistré via register-user)
          if (!ws.userId) {
            console.error(`[GROUPE] group-create refusé : utilisateur non enregistré`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId: null,
                reason: "Non enregistré",
              }),
            );
            return;
          }

          // b. Valider invitedIds : Array.isArray && length > 0
          if (!Array.isArray(invitedIds) || invitedIds.length === 0) {
            console.error(`[GROUPE] group-create refusé : invitedIds invalide`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId: null,
                reason: "invitedIds invalide",
              }),
            );
            return;
          }

          // c. createRoom(ws.userId, isVideo)
          const room = roomManager.createRoom(ws.userId, isVideo);
          console.log(`[GROUPE] Salle créée : ${room.roomId}`);

          // d. invite(roomId, invitedIds, ws.userId) AVANT de construire le roster
          const inviteResults = roomManager.invite(room.roomId, invitedIds, ws.userId);
          console.log(`[GROUPE] Résultats invitation :`, inviteResults);

          // e. getRoster(roomId) → roster COMPLET (créateur JOINED + invités RINGING)
          const roster = roomManager.getRoster(room.roomId);
          console.log(`[GROUPE] Roster complet :`, roster);

          // f. Envoyer IMMÉDIATEMENT au créateur, AVANT toute notif push
          ws.send(
            JSON.stringify({
              type: "group-created",
              roomId: room.roomId,
              roster,
            }),
          );
          console.log(`[GROUPE] group-created envoyé au créateur ${ws.userId}`);

          // g. Ensuite seulement : boucle invitations (ws ouvert → group-invite, sinon pushToken → push, sinon group-error)
          for (const result of inviteResults) {
            if (result.success) {
              const invitedUser = users.get(result.userId);
              if (invitedUser?.ws && invitedUser.ws.readyState === WebSocket.OPEN) {
                invitedUser.ws.send(
                  JSON.stringify({
                    type: "group-invite",
                    roomId: room.roomId,
                    from: ws.userId,
                    isVideo: isVideo,
                    roster,
                  }),
                );
                console.log(`[GROUPE] group-invite envoyé à ${result.userId} (WebSocket)`);
              } else if (invitedUser?.pushToken) {
                // Utilisateur hors-ligne : envoyer notification Push
                const notId = Math.floor(100000 + Math.random() * 900000);
                await envoyerNotificationPush(
                  invitedUser.pushToken,
                  ws.userId,
                  `Appel ${isVideo ? "vidéo" : "audio"} de groupe`,
                  ws.userId,
                  room.roomId,
                  isVideo,
                  notId,
                  "group-invite",
                );
                console.log(`[GROUPE] notification push envoyée à ${result.userId}`);
              } else {
                // Ni connecté ni token FCM → introuvable
                ws.send(
                  JSON.stringify({
                    type: "group-error",
                    roomId: room.roomId,
                    reason: `Introuvable: ${result.userId}`,
                  }),
                );
                console.log(`[GROUPE] utilisateur introuvable : ${result.userId}`);
              }
            } else if (result.reason === "Occupé") {
              // h. Pour reason === "Occupé" → envoyer group-busy au créateur
              ws.send(
                JSON.stringify({
                  type: "group-busy",
                  roomId: room.roomId,
                  userId: result.userId,
                }),
              );
              console.log(`[GROUPE] utilisateur occupé : ${result.userId}`);
            }
          }
        } catch (error) {
          // i. Tout le handler dans un try/catch : en cas d'exception, envoyer group-error au créateur
          console.error(`[GROUPE] Erreur dans group-create :`, error);
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId: null,
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 10. Ajouter des participants à une salle existante
      // Envoyé par : Participant JOINED -> Reçu par : Nouveaux invités (invitation)
      // Pourquoi : Permettre d'ajouter des personnes pendant l'appel
      if (type === "group-add") {
        try {
          const { roomId, invitedIds } = data;

          console.log(`[GROUPE] group-add reçu de ${ws.userId || "?"} pour salle ${roomId} avec invitedIds:`, invitedIds);

          // Vérifier que l'émetteur est JOINED dans la salle
          if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
            console.error(`[GROUPE] group-add refusé : ${ws.userId || "?"} n'est pas JOINED dans ${roomId}`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Non autorisé",
              }),
            );
            return;
          }

          // Validation : invitedIds doit être un tableau non vide
          if (!Array.isArray(invitedIds) || invitedIds.length === 0) {
            console.error(`[GROUPE] group-add refusé : invitedIds invalide`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "invitedIds invalide",
              }),
            );
            return;
          }

          const room = roomManager.rooms.get(roomId);
          if (!room) {
            console.error(`[GROUPE] group-add refusé : salle ${roomId} introuvable`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Salle introuvable",
              }),
            );
            return;
          }

          // Inviter AVANT de lire le roster → roster complet
          const inviteResults = roomManager.invite(roomId, invitedIds, ws.userId);
          console.log(`[GROUPE] Résultats invitation (group-add) :`, inviteResults);

          const roster = roomManager.getRoster(roomId);
          console.log(`[GROUPE] Roster complet (group-add) :`, roster);

          // Envoyer les invitations
          for (const result of inviteResults) {
            if (result.success) {
              const invitedUser = users.get(result.userId);
              if (invitedUser?.ws && invitedUser.ws.readyState === WebSocket.OPEN) {
                invitedUser.ws.send(
                  JSON.stringify({
                    type: "group-invite",
                    roomId,
                    from: ws.userId,
                    isVideo: room.isVideo,
                    roster,
                  }),
                );
                console.log(`[GROUPE] group-invite envoyé à ${result.userId} (WebSocket)`);
              } else if (invitedUser?.pushToken) {
                const notId = Math.floor(100000 + Math.random() * 900000);
                await envoyerNotificationPush(
                  invitedUser.pushToken,
                  ws.userId,
                  `Appel ${room.isVideo ? "vidéo" : "audio"} de groupe`,
                  ws.userId,
                  roomId,
                  room.isVideo,
                  notId,
                  "group-invite",
                );
                console.log(`[GROUPE] notification push envoyée à ${result.userId}`);
              } else {
                // Ni connecté ni token FCM → introuvable
                ws.send(
                  JSON.stringify({
                    type: "group-error",
                    roomId,
                    reason: `Introuvable: ${result.userId}`,
                  }),
                );
                console.log(`[GROUPE] utilisateur introuvable : ${result.userId}`);
              }
            } else if (result.reason === "Occupé") {
              ws.send(
                JSON.stringify({
                  type: "group-busy",
                  roomId,
                  userId: result.userId,
                }),
              );
              console.log(`[GROUPE] utilisateur occupé : ${result.userId}`);
            }
          }
        } catch (error) {
          console.error(`[GROUPE] Erreur dans group-add :`, error);
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId: data.roomId || null,
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 11. Rejoindre une salle (accepter l'invitation ou rejoindre après refus)
      // Envoyé par : Invité -> Reçu par : Invité (confirmation) + Autres JOINED (roster)
      // Pourquoi : Accepter une invitation ou rejoindre une salle active
      if (type === "group-join") {
        const { roomId } = data;

        // Vérifier que la salle existe
        // Après un redémarrage, restaurer une salle live depuis Firestore si le
        // client se reconnecte avant la restauration générale au démarrage.
        let room = roomManager.rooms.get(roomId);
        if (!room && typeof roomId === "string" && roomId.startsWith("room_meeting_")) {
          const meetingId = roomId.slice("room_meeting_".length);
          try {
            const meetingDoc = await db.collection("meetings").doc(meetingId).get();
            if (meetingDoc.exists) {
              const meeting = meetingDoc.data();
              if (meeting.status === "live" && meeting.roomId === roomId && meeting.endsAt > Date.now()) {
                // Plusieurs personnes peuvent revenir simultanément : réutiliser
                // la salle créée par la première requête arrivée après la lecture.
                room = roomManager.rooms.get(roomId) ||
                  roomManager.createMeetingRoom(meetingId, meeting.isVideo, meeting.endsAt);
                console.log(`[MEETING] Salle live restaurée à la demande: ${roomId}`);
              }
            }
          } catch (error) {
            console.error(`[MEETING] Échec restauration salle ${roomId}:`, error);
          }
        }
        // Restaurer une salle d'ATTENTE après redémarrage : seule la salle
        // live était restaurée, la room_waiting_* devenait introuvable =>
        // les visiteurs reconnectés ne rejoignaient plus la salle et ne
        // se voyaient plus entre eux (aucun roster => aucune offre WebRTC).
        if (!room && typeof roomId === "string" && roomId.startsWith("room_waiting_")) {
          const meetingId = roomId.slice("room_waiting_".length);
          try {
            const meetingDoc = await db.collection("meetings").doc(meetingId).get();
            if (meetingDoc.exists) {
              const meeting = meetingDoc.data();
              if (meeting.status === "scheduled" && (!meeting.endsAt || meeting.endsAt > Date.now())) {
                room = roomManager.rooms.get(roomId);
                if (!room) {
                  roomManager.rooms.set(roomId, { roomId, creatorId: null, isVideo: !!meeting.isVideo, isMeeting: true, isWaitingRoom: true, createdAt: Date.now(), endsAt: meeting.endsAt || (Date.now() + 24 * 3600 * 1000), participants: new Map() });
                  room = roomManager.rooms.get(roomId);
                  console.log(`[MEETING] Salle d'attente restaurée à la demande: ${roomId}`);
                }
              }
            }
          } catch (error) {
            console.error(`[MEETING] Échec restauration salle d'attente ${roomId}:`, error);
          }
        }
        if (!room) {
          ws.send(JSON.stringify({
            type: "group-error",
            roomId,
            reason: "Salle introuvable ou réunion terminée",
          }));
          return;
        }
        if (room.isMeeting && !room.isWaitingRoom) {
          roomManager.leaveUserFromOtherRooms(ws.userId, roomId);
        }
        // Recover a stale membership in this meeting's own waiting room.
        if (room.isMeeting && !room.isWaitingRoom && String(roomId).startsWith("room_meeting_")) {
          const meetingId = String(roomId).slice("room_meeting_".length);
          const waitingRoomId = `room_waiting_${meetingId}`;
          const waitingRoom = roomManager.rooms.get(waitingRoomId);
          if (waitingRoom?.participants.has(ws.userId)) {
            roomManager.leave(waitingRoomId, ws.userId);
            console.log(`[MEETING] ${ws.userId} moved from ${waitingRoomId} to ${roomId}`);
          }
        }

        if (room.isWaitingRoom) {
          const waitingMeetingId = roomId.slice("room_waiting_".length);
          const waitingMeetingDoc = await db.collection("meetings").doc(waitingMeetingId).get();
          const waitingMeeting = waitingMeetingDoc.exists ? waitingMeetingDoc.data() : null;
          const waitingUsers = Array.isArray(waitingMeeting?.waitingUsers) ? waitingMeeting.waitingUsers : [];
          if (!waitingMeeting || waitingMeeting.status !== "scheduled" || waitingMeeting.createdBy === ws.userId || !waitingUsers.includes(ws.userId)) {
            ws.send(JSON.stringify({ type: "group-error", roomId, reason: "Acc?s r?serv? aux visiteurs en attente" }));
            return;
          }
        }
        if (roomManager.isUserInAnyRoom(ws.userId) && !room.participants.has(ws.userId)) {
          if (!room.isWaitingRoom) {
            // Salle de groupe / réunion live : conflit réel, on refuse.
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Occupé",
              }),
            );
            return;
          }
          // Salle d'ATTENTE : une appartenance résiduelle (reconnexion WebSocket,
          // crash, room RAM non nettoyée) ne doit PAS empêcher le join, sinon
          // les visiteurs n'obtiennent jamais de roster et ne se voient pas
          // (aucune offre WebRTC échangée). On purge les autres salles.
          console.log(`[GROUP] ${ws.userId} nettoyage présence obsolète avant join salle d'attente ${roomId}`);
          roomManager.leaveUserFromOtherRooms(ws.userId, roomId);
        }

        // Rejoindre la salle
        const joined = roomManager.join(roomId, ws.userId);
        if (!joined) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de rejoindre",
            }),
          );
          return;
        }

        // Répondre au participant avec le roster
        const roster = roomManager.getRoster(roomId);
        ws.send(
          JSON.stringify({
            type: "group-joined",
            roomId,
            roster,
          }),
        );

        // Notifier les autres participants de l'arrivée (pour Meeting)
        const meetingRoom = roomManager.rooms.get(roomId);
        if (meetingRoom) {
          for (const [participantId, participant] of meetingRoom.participants) {
            if (participantId !== ws.userId) {
              const user = users.get(participantId);
              if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
                user.ws.send(JSON.stringify({
                  type: "meeting-participant-joined",
                  userId: ws.userId,
                }));
              }
            }
          }
        }
        return;
      }

      // 12. Refuser une invitation
      // Envoyé par : Invité -> Reçu par : Tous JOINED (roster mis à jour)
      // Pourquoi : Refuser une invitation sans fermer l'appel pour les autres
      if (type === "group-decline") {
        const { roomId } = data;

        const declined = roomManager.decline(roomId, ws.userId);
        if (!declined) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de refuser",
            }),
          );
        }
        return;
      }

      // 13. Quitter une salle
      // Envoyé par : Participant JOINED -> Reçu par : Tous JOINED (roster mis à jour)
      // Pourquoi : Quitter l'appel sans couper pour les autres
      if (type === "group-leave") {
        const { roomId } = data;

        // Vérifier que l'utilisateur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Non JOINED dans cette salle",
            }),
          );
          return;
        }

        const left = roomManager.leave(roomId, ws.userId);
        if (!left) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de quitter",
            }),
          );
        }

        // Notifier les autres participants du départ (pour Meeting)
        const room = roomManager.rooms.get(roomId);
        if (room) {
          for (const [participantId, participant] of room.participants) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({
                type: "meeting-participant-left",
                userId: ws.userId,
              }));
            }
          }
        }
        return;
      }

      // 14. Demander les informations d'une salle (application ouverte via notification)
      // Envoyé par : Utilisateur -> Reçu par : Utilisateur (infos) ou group-ended (si fermée)
      // Pourquoi : Récupérer les infos de la salle quand l'app est ouverte via notification
      if (type === "group-get-info") {
        const { roomId } = data;

        const room = roomManager.rooms.get(roomId);
        if (!room) {
          ws.send(
            JSON.stringify({
              type: "group-ended",
              roomId,
              reason: "Salle fermée",
            }),
          );
          return;
        }

        const roster = roomManager.getRoster(roomId);
        ws.send(
          JSON.stringify({
            type: "group-info",
            roomId,
            isVideo: room.isVideo,
            roster,
          }),
        );
        return;
      }

      // 15. Signal WebRTC entre participants d'un groupe
      // Envoyé par : Participant A JOINED -> Reçu par : Participant B JOINED
      // Pourquoi : Relayer les signaux WebRTC (offer, answer, ICE candidate) entre participants
      if (type === "group-signal") {
        const { roomId, targetId, payload } = data;

        // Vérifier que l'expéditeur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          console.warn(`⚠️ Utilisateur ${ws.userId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // Vérifier que le destinataire est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, targetId)) {
          console.warn(`⚠️ Destinataire ${targetId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // Relayer le signal vers le destinataire
        const targetUser = users.get(targetId);
        if (targetUser?.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(
            JSON.stringify({
              type: "group-signal",
              roomId,
              from: ws.userId,
              payload,
            }),
          );
        }
        return;
      }

      // 16. Like entre participants d'un groupe
      // Envoyé par : Participant A JOINED -> Reçu par : Tous les participants JOINED (sauf expéditeur)
      // Pourquoi : Permettre aux participants d'envoyer des likes (❤️) pendant l'appel
      if (type === "group-like") {
        const { roomId, emoji, userId } = data;

        console.log(`[LIKE] group-like reçu de ${userId} dans salle ${roomId}: ${emoji}`);

        // Vérifier que l'expéditeur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          console.warn(`⚠️ [LIKE] Utilisateur ${ws.userId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // Relayer le like à tous les participants JOINED de la salle (sauf l'expéditeur)
        const room = roomManager.rooms.get(roomId);
        if (!room) {
          console.warn(`⚠️ [LIKE] Salle ${roomId} introuvable`);
          return;
        }

        for (const [participantId, participant] of room.participants) {
          if (participantId !== userId && participant.state === "JOINED") {
            const participantUser = users.get(participantId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(
                JSON.stringify({
                  type: "group-like",
                  roomId,
                  emoji,
                  userId,
                }),
              );
              console.log(`✅ [LIKE] Like relayé à ${participantId}`);
            }
          }
        }
        return;
      }

      // =========================================================
      // RÉUNIONS PLANIFIÉES — Gestion des messages meeting-*
      // =========================================================

      // 16. Créer une réunion planifiée
      // Envoyé par : Utilisateur -> Reçu par : Utilisateur (confirmation)
      // Pourquoi : Créer une réunion planifiée avec un code partageable
      if (type === "meeting-create") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-create");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-create refusé : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { title, description, scheduledAt, durationMin, isVideo, participants, accessPolicy } = data;

          // Idempotence : rejeu d'une demande déjà servie (reconnexion client)
          // -> réenvoyer la MÊME réponse au lieu de créer une 2e réunion.
          const createRequestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : null;
          if (createRequestId) {
            pruneRecentMeetingCreates();
            const dedupKey = `${ws.userId}:${createRequestId}`;
            const previous = recentMeetingCreates.get(dedupKey);
            if (previous && previous.response) {
              console.log(`[MEETING] meeting-create rejoué par ${ws.userId} (requestId connu) : réenvoi de la réponse d'origine`);
              ws.send(JSON.stringify(previous.response));
              return;
            }
          }

          const waitingMusicTracks = Array.isArray(data.waitingMusicTracks) ? data.waitingMusicTracks : [];
          let decodedWaitingMusic = null;
          let waitingMusicSkipped = null;
          if (waitingMusicTracks.length) {
            const validWaitingMusic = waitingMusicTracks.every((track) =>
              track && typeof track.dataUrl === "string" && /^data:audio\/[a-zA-Z0-9.+-]+;base64,/.test(track.dataUrl)
            );
            if (!validWaitingMusic) {
              ws.send(JSON.stringify({ type: "meeting-error", reason: "La liste audio est invalide ou trop volumineuse pour être transmise" }));
              return;
            }
            try {
              // Décodage UNE fois ici : après ce point le serveur ne manipule
              // plus jamais les dataUrls (le binaire ne circule plus en WS).
              decodedWaitingMusic = decodeWaitingMusicTracks(waitingMusicTracks);
            } catch (e) {
              // ANTI-BLOCAGE : la musique ne doit JAMAIS empêcher la création
              // de la réunion (régression signalée : 3 morceaux => meeting-create
              // rejeté). On ignore la playlist et on prévient l'hôte.
              decodedWaitingMusic = null;
              waitingMusicSkipped = e.message === "too-large"
                ? "Musique d'attente ignorée : liste trop volumineuse (max 100 Mo au total)"
                : "Musique d'attente ignorée : un des morceaux est invalide";
              console.warn(`[MEETING] ${waitingMusicSkipped}`);
            }
          }

          console.log(`[MEETING] meeting-create reçu de ${ws.userId || "?"} accessPolicy=${accessPolicy || "direct"}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-create refusé : utilisateur non enregistré`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistré",
              }),
            );
            return;
          }

          // Sanitiser les chaînes
          const sanitizedTitle = sanitizeString(title, 100);
          const sanitizedDescription = description ? sanitizeString(description, 500) : "";
          const policy = (accessPolicy === "approval") ? "approval" : "direct";

          // Créer la réunion
          const meeting = await meetingManager.create({
            title: sanitizedTitle,
            description: sanitizedDescription,
            scheduledAt,
            durationMin,
            isVideo: !!isVideo,
            createdBy: ws.userId,
            participants: participants || [],
            accessPolicy: policy,
          });

          // Vérifier si la création a réussi
          if (meeting.success === false) {
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: meeting.reason,
              }),
            );
            console.log(`[MEETING] meeting-create refusé: ${meeting.reason}`);
            return;
          }

          if (decodedWaitingMusic) {
            meetingWaitingMusic.set(meeting.meetingId, {
              syncAt: Date.now(),
              tracks: decodedWaitingMusic,
            });
          }


          const createdResponse = {
            type: "meeting-created",
            meetingId: meeting.meetingId,
            code: meeting.code,
            link: meeting.link,
            title: meeting.title,
            description: meeting.description,
            scheduledAt: meeting.scheduledAt,
            endsAt: meeting.endsAt,
            durationMin: meeting.durationMin,
            isVideo: meeting.isVideo,
            engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (meeting.engine || MEETINGS_ENGINE),
            // Musique ignorée (trop volumineuse/invalide) : la réunion existe
            // quand même, l'hôte est simplement informé.
            ...(waitingMusicSkipped ? { musicSkipped: true, musicSkippedReason: waitingMusicSkipped } : {}),
          };
          ws.send(JSON.stringify(createdResponse));
          // Mémoriser pour la déduplication d'un éventuel rejeu client.
          if (createRequestId) {
            recentMeetingCreates.set(`${ws.userId}:${createRequestId}`, {
              at: Date.now(),
              response: createdResponse,
            });
            // Taille bornée : on purge si la map grossit trop.
            if (recentMeetingCreates.size > 1000) pruneRecentMeetingCreates();
          }
          console.log(`[MEETING] meeting-created envoyé à ${ws.userId}`);
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-create :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 17. Rejoindre une réunion par code
      // Envoyé par : Utilisateur -> Reçu par : Utilisateur (waiting/joined/error)
      // Pourquoi : Rejoindre une réunion planifiée via son code
      if (type === "meeting-join") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-join");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-join refusé : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { code } = data;

          console.log(`[MEETING] meeting-join reçu de ${ws.userId || "?"} pour code ${code}`);

          // Extraire l'IP du client pour le rate limiting
          const clientIP = ws._socket.remoteAddress || "unknown";

          // Vérifier le rate limiting
          if (!checkMeetingJoinRateLimit(clientIP)) {
            console.warn(`[MEETING] meeting-join refusé : rate limit atteint pour IP ${clientIP}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Trop de tentatives, réessayez plus tard",
              }),
            );
            return;
          }

          if (!ws.userId) {
            console.error(`[MEETING] meeting-join refusé : utilisateur non enregistré`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistré",
              }),
            );
            return;
          }

          // Vérification supplémentaire des permissions avant le join
          const meetingDoc = await db.collection("meetings").where("code", "==", code).limit(1).get();
          if (meetingDoc.empty) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Réunion introuvable" }));
            return;
          }
          const meeting = meetingDoc.docs[0].data();

          // Vérifier si la réunion est annulée ou terminée
          if (meeting.status === "cancelled") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Réunion annulée" }));
            return;
          }
          if (meeting.status === "ended") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Réunion terminée" }));
            return;
          }

          const result = await meetingManager.join(code, ws.userId);

          if (result.success) {
            // Réunion live : retourner roomId pour enchaîner sur group-join
            ws.send(
              JSON.stringify({
                type: "meeting-joined",
                meetingId: result.meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
                engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (result.engine || MEETINGS_ENGINE),
              }),
            );
            console.log(`[MEETING] meeting-joined envoyé à ${ws.userId} (salle ${result.roomId})`);

            // ORDRE CRITIQUE : le client du demandeur est maintenant informé de
            // la salle live. On transfère seulement maintenant les utilisateurs
            // en attente vers la salle live (voir handoffWaitingUsers).
            if (result.postJoin) {
              meetingManager.handoffWaitingUsers(result.postJoin, ws.userId).catch((error) => {
                console.error("❌ Erreur postJoin meeting-join :", error);
              });
            }
          } else if (result.status === "waiting") {
            // Trop tôt : afficher compte à rebours
            ws.send(
              JSON.stringify({
                type: "meeting-waiting",
                waitTimeMs: result.waitTimeMs,
                waitTimeMin: result.waitTimeMin,
                scheduledAt: result.scheduledAt,
                code: result.code,
                meetingId: result.meetingId,
                serverNow: result.serverNow,
                opensAt: result.opensAt,
                waitingRoomId: result.waitingRoomId,
                isVideo: result.isVideo,
                title: result.title,
                createdBy: result.createdBy,
                // PAYLOAD LÉGER : URLs de flux, jamais le binaire (anti-blocage).
                waitingMusic: buildWaitingMusicPayload(result.meetingId),
              }),
            );
            console.log(`[MEETING] meeting-waiting envoyé à ${ws.userId} (${result.waitTimeMin}min restantes)`);
          } else if (result.status === "pending_approval") {
            // En attente d'approbation de l'hôte
            ws.send(
              JSON.stringify({
                type: "meeting-pending-approval",
                meetingId: result.meetingId,
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-pending-approval envoyé à ${ws.userId}`);
          } else {
            // Erreur (code invalide, expiré, etc.)
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-error envoyé à ${ws.userId} (${result.reason})`);
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-join :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 18. Démarrer une réunion avant l'heure prévue (hôte)
      // Envoyé par : Host -> Reçu par : Host + participants en attente
      // Pourquoi : Forcer le lancement de la réunion et intégrer les utilisateurs en attente
      if (type === "meeting-waiting-music-set" || type === "meeting-waiting-music-stop") {
        try {
          const meetingId = typeof data.meetingId === "string" ? data.meetingId : "";
          if (!ws.userId || !meetingId || meetingId.length > 100) return;
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          if (!meetingDoc.exists) return;
          const meeting = meetingDoc.data();
          if (meeting.createdBy !== ws.userId || meeting.status !== "scheduled") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l’hôte peut contrôler la musique d’attente" }));
            return;
          }
          const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
          if (type === "meeting-waiting-music-stop") {
            notifyWaitingMusicStopped(meetingId, waitingUsers, ws.userId);
            return;
          }
          const tracks = Array.isArray(data.tracks) ? data.tracks : [{ dataUrl: data.dataUrl, name: data.name }];
          const validTracks = tracks.length > 0 && tracks.every((track) =>
            track && typeof track.dataUrl === "string" && /^data:audio\/[a-zA-Z0-9.+-]+;base64,/.test(track.dataUrl)
          );
          if (!validTracks) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Liste audio invalide ou trop volumineuse pour être transmise" }));
            return;
          }
          // Décodage UNE fois : buffers en RAM, diffusion par URLs légères.
          let decoded;
          try {
            decoded = decodeWaitingMusicTracks(tracks);
          } catch (e) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: e.message === "too-large" ? "Liste audio trop volumineuse" : "Un des morceaux audio est invalide" }));
            return;
          }
          // syncAt : horodatage serveur => les clients calculent la position
          // de lecture (seek) via leur clockOffset pour écouter le même
          // morceau au même moment.
          const music = { syncAt: Date.now(), tracks: decoded };
          meetingWaitingMusic.set(meetingId, music);
          // Guardar el token para validar las peticiones HTTP posteriores
          getWaitingMusicToken(meetingId);
          const lightPayload = buildWaitingMusicPayload(meetingId);
          const recipients = new Set(waitingUsers);
          for (const recipientId of recipients) {
            const user = users.get(recipientId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({ type: "meeting-waiting-music-set", meetingId, ...lightPayload }));
            }
          }
        } catch (error) {
          console.error("[MEETING] Erreur musique d’attente:", error);
        }
        return;
      }

      if (type === "meeting-force-start") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-force-start");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-force-start refusé : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { code } = data;

          console.log(`[MEETING] meeting-force-start reçu de ${ws.userId || "?"} pour code ${code}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistré" }));
            return;
          }

          // Vérifier que l'utilisateur est autorisé (hôte)
          const meetingDoc = await db.collection("meetings").where("code", "==", code).limit(1).get();
          if (meetingDoc.empty) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Réunion introuvable" }));
            return;
          }
          const meeting = meetingDoc.docs[0].data();
          if (meeting.createdBy !== ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autorisé (seul l'hôte peut démarrer)" }));
            return;
          }

          const result = await meetingManager.forceStart(code, ws.userId);

          if (result.success) {
            ws.send(JSON.stringify({
              type: "meeting-joined",
              meetingId: result.meetingId,
              roomId: result.roomId,
              isVideo: result.isVideo,
              title: result.title,
              code: result.code,
              createdBy: result.createdBy || ws.userId,
              engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (result.engine || MEETINGS_ENGINE),
            }));
            console.log(`[MEETING] meeting-force-start OK: ${result.roomId} pour ${ws.userId}`);

            // ORDRE CRITIQUE : le client de l'hôte est maintenant informé de la
            // salle live. On transfère THEN seulement les utilisateurs en
            // attente (sinon leurs signaux WebRTC arrivent avant que l'hôte
            // n'ait groupRoomId et sont jetés : les invités se connectent
            // entre eux, l'hôte reste isolé).
            if (result.postJoin) {
              meetingManager.handoffWaitingUsers(result.postJoin, ws.userId).catch((error) => {
                console.error("❌ Erreur postJoin force-start :", error);
              });
            }
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-force-start :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 19. Annuler une réunion
      // Envoyé par : Host -> Reçu par : Host (confirmation)
      // Pourquoi : Annuler une réunion planifiée (réservé à l'hôte)
      // Retirer un visiteur de la liste d'attente lorsqu'il quitte.
      if (type === "meeting-waiting-leave") {
        if (!ws.userId || typeof data.meetingId !== "string" || data.meetingId.length > 100) return;
        const meetingDoc = await db.collection("meetings").doc(data.meetingId).get();
        if (!meetingDoc.exists) return;
        const waitingUsers = Array.isArray(meetingDoc.data().waitingUsers) ? meetingDoc.data().waitingUsers : [];
        if (waitingUsers.includes(ws.userId)) await meetingManager._removeWaitingUser(data.meetingId, ws.userId);
        return;
      }

      if (type === "meeting-cancel") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-cancel");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-cancel refusé : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { meetingId } = data;

          console.log(`[MEETING] meeting-cancel reçu de ${ws.userId || "?"} pour ${meetingId}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-cancel refusé : utilisateur non enregistré`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistré",
              }),
            );
            return;
          }

          // Vérifier que l'utilisateur est l'hôte
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autorisé (seul l'hôte peut annuler)" }));
            return;
          }

          const result = await meetingManager.cancel(meetingId, ws.userId);

          if (result.success) {
            ws.send(
              JSON.stringify({
                type: "meeting-cancelled",
                meetingId,
              }),
            );
            console.log(`[MEETING] meeting-cancelled envoyé à ${ws.userId}`);
          } else {
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-error envoyé à ${ws.userId} (${result.reason})`);
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-cancel :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 20. Approuver une demande d'accès (hôte)
      // Envoyé par : Host -> Reçu par : Participant + Host (confirmation)
      // Pourquoi : Permettre à l'hôte d'approuver un participant en attente
      if (type === "meeting-approve") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-approve");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-approve refusé : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId, userId } = data;

          console.log(`[MEETING] meeting-approve reçu de ${ws.userId} pour ${userId} dans ${meetingId}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistré" }));
            return;
          }

          // Vérifier que l'utilisateur est l'hôte
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autorisé (seul l'hôte peut approuver)" }));
            return;
          }

          const result = await meetingManager.approveRequest(meetingId, userId, ws.userId);

          if (result.success) {
            // Si l'approbation a démarré la salle, l'hôte doit aussi rejoindre
            // le client WebRTC ; l'ajout côté serveur seul laisse l'invité sur
            // « Connexion… » sans aucun pair actif.
            if (result.hostNeedsJoin) {
              ws.send(JSON.stringify({
                type: "meeting-joined",
                meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
                engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (result.engine || MEETINGS_ENGINE),
              }));
            }

            // Notifier le participant
            const participantUser = users.get(userId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(JSON.stringify({
                type: "meeting-approval-granted",
                meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
                engine: MEETINGS_ENGINE === "livekit" ? "livekit" : (result.engine || MEETINGS_ENGINE),
              }));
            }
            // Confirmer à l'hôte
            ws.send(JSON.stringify({
              type: "meeting-approval-sent",
              meetingId,
              userId,
            }));
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-approve :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 21. Refuser une demande d'accès (hôte)
      // Envoyé par : Host -> Reçu par : Participant + Host (confirmation)
      // Pourquoi : Permettre à l'hôte de refuser un participant
      if (type === "meeting-reject") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-reject");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-reject refusé : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId, userId } = data;

          console.log(`[MEETING] meeting-reject reçu de ${ws.userId} pour ${userId} dans ${meetingId}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistré" }));
            return;
          }

          // Vérifier que l'utilisateur est l'hôte
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autorisé (seul l'hôte peut refuser)" }));
            return;
          }

          const result = await meetingManager.rejectRequest(meetingId, userId, ws.userId);

          if (result.success) {
            // Notifier le participant
            const participantUser = users.get(userId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(JSON.stringify({
                type: "meeting-approval-denied",
                meetingId,
                reason: result.reason || "Accès refusé par l'hôte",
              }));
            }
            // Confirmer à l'hôte
            ws.send(JSON.stringify({
              type: "meeting-rejection-sent",
              meetingId,
              userId,
            }));
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-reject :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 22. Synchronisation de l'état des participants
      // Envoyé par : Participant -> Reçu par : Tous les participants de la salle
      // Pourquoi : Synchroniser en temps réel l'état média (mic, caméra, etc.)
      if (type === "meeting-participant-state") {
        const { roomId, userId, state } = data;

        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          return;
        }

        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        // SÉCURITÉ : un participant ne peut publier que SON état. Un userId du
        // payload différent de l'expéditeur permittrait de falsifier l'état
        // (micro/caméra) d'un autre participant.
        if (userId && userId !== ws.userId) return;
        // Ne relayer qu'un état borné (micro / caméra / partage) : évite
        // d'injecter des objets arbitraires dans l'UI des autres clients.
        const safeState = {
          micEnabled: state?.micEnabled === true,
          camEnabled: state?.camEnabled === true,
          screenSharing: state?.screenSharing === true,
        };

        for (const [participantId, participant] of room.participants) {
          if (participantId !== ws.userId) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({
                type: "meeting-participant-state",
                userId: ws.userId,
                state: safeState,
              }));
            }
          }
        }
        return;
      }

      // 23. Message de chat de réunion
      // Envoyé par : Participant -> Reçu par : Tous les participants de la salle
      // Pourquoi : Chat temps réel pendant la réunion
      if (type === "meeting-chat-message") {
        const validation = validateMeetingMessage(data, type);
        if (!validation.valid) {
          ws.send(JSON.stringify({ type: "meeting-chat-error", reason: validation.reason, clientMessageId: data.clientMessageId || null }));
          return;
        }

        const { roomId, meetingId, message, clientMessageId } = data;
        const room = roomManager.rooms.get(roomId);
        if (!ws.userId || !roomManager.isJoinedInRoom(roomId, ws.userId) ||
            !room || !room.isMeeting || roomId !== `room_meeting_${meetingId}`) {
          ws.send(JSON.stringify({ type: "meeting-chat-error", reason: "Vous n'êtes pas dans cette réunion.", clientMessageId: data.clientMessageId || null }));
          return;
        }

        const cleanMessage = sanitizeString(message).slice(0, 1000).trim();
        if (!cleanMessage) return;
        const chatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`,
          clientMessageId: typeof clientMessageId === "string" ? clientMessageId.slice(0, 100) : null,
          meetingId,
          message: cleanMessage,
          userId: ws.userId,
          displayName: getUserDisplayName(ws.userId) || ws.userId,
          timestamp: Date.now(),
        };

        try {
          await db.collection("meetings").doc(meetingId)
            .collection("chat").doc(chatMessage.id).set(chatMessage);
        } catch (error) {
          console.error("[MEETING CHAT] Échec de sauvegarde :", error);
          ws.send(JSON.stringify({
            type: "meeting-chat-error",
            reason: "Le message n'a pas pu être enregistré. Réessayez.",
            clientMessageId: chatMessage.clientMessageId,
          }));
          return;
        }

        // Persister avant de diffuser, puis envoyer l'écho à l'expéditeur aussi.
        for (const [participantId, participant] of room.participants) {
          if (participant.state !== "JOINED") continue;
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify({
              type: "meeting-chat-message",
              ...chatMessage,
            }));
          }
        }
        return;
      }

      // 23b. Lever / baisser la main (WebSocket)
      if (type === "meeting-hand-raise" || type === "meeting-hand-lower") {
        const { roomId, meetingId } = data;
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) return;
        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        const msg = {
          type: type === "meeting-hand-raise" ? "meeting-hand-raised" : "meeting-hand-lowered",
          meetingId,
          roomId,
          userId: ws.userId,
        };
        for (const [participantId] of room.participants) {
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify(msg));
          }
        }
        return;
      }

      // 23c. Réaction emoji
      if (type === "meeting-reaction") {
        const { roomId, meetingId, reaction } = data;
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) return;
        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        const msg = {
          type: "meeting-reaction",
          meetingId,
          roomId,
          userId: ws.userId,
          reaction: String(reaction || "").slice(0, 8),
          timestamp: Date.now(),
        };
        for (const [participantId] of room.participants) {
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify(msg));
          }
        }
        return;
      }

      // 23d. Hôte coupe micro / caméra d'un participant
      if (type === "meeting-kick") {
        try {
          const { meetingId, roomId, targetUserId } = data;
          if (!ws.userId || !targetUserId || typeof targetUserId !== "string" || targetUserId.length > 100) return;
          if (!meetingId || typeof meetingId !== "string" || meetingId.length > 100
              || !roomId || typeof roomId !== "string" || roomId.length > 100) return;
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l'hôte peut retirer un participant" }));
            return;
          }
          // SÉCURITÉ : la salle ciblée doit être celle de la réunion de l'hôte.
          // Sans cette liaison, n'importe quel organisateur pouvait éjecter
          // quelqu'un de N'IMPORTE QUELLE salle (roomIds prévisibles).
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          const expectedRoomId = meetingDoc.exists ? meetingDoc.data().roomId : null;
          if (!expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle de réunion introuvable" }));
            return;
          }
          if (roomId !== expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle invalide pour cette réunion" }));
            return;
          }
          const room = roomManager.rooms.get(roomId);
          if (!room) return;
          // La cible doit être un participant réel de CETTE salle ; par sécurité
          // on empêche aussi l'hôte de s'éjecter lui-même par commande forgée.
          if (!room.participants.has(targetUserId) || targetUserId === ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Participant introuvable dans cette réunion" }));
            return;
          }
          roomManager.leave(roomId, targetUserId);
          const target = users.get(targetUserId);
          if (target?.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify({
              type: "meeting-kicked",
              meetingId,
              roomId,
              reason: "Vous avez été retiré de la réunion par l'hôte",
            }));
          }
          // Notifier les autres
          for (const [pid] of room.participants) {
            const u = users.get(pid);
            if (u?.ws && u.ws.readyState === WebSocket.OPEN) {
              u.ws.send(JSON.stringify({
                type: "meeting-participant-left",
                userId: targetUserId,
              }));
            }
          }
          console.log(`📅 [MEETING] ${targetUserId} retiré par l'hôte ${ws.userId}`);
        } catch (e) {
          console.error("[MEETING] kick error:", e);
        }
        return;
      }

      if (type === "meeting-host-mute") {
        try {
          const { meetingId, roomId, targetUserId, media, muted } = data;
          if (!ws.userId) return;
          if (!meetingId || typeof meetingId !== "string" || meetingId.length > 100
              || !roomId || typeof roomId !== "string" || roomId.length > 100
              || !targetUserId || typeof targetUserId !== "string" || targetUserId.length > 100) return;
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l'hôte peut couper micro/caméra" }));
            return;
          }
          if (!["mic", "cam"].includes(media)) return;
          // SÉCURITÉ : même liaison que meeting-kick — la salle ciblée doit être
          // celle de la réunion de l'hôte, et la cible un participant réel.
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          const expectedRoomId = meetingDoc.exists ? meetingDoc.data().roomId : null;
          if (!expectedRoomId || roomId !== expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle invalide pour cette réunion" }));
            return;
          }
          const room = roomManager.rooms.get(roomId);
          if (!room || !room.participants.has(targetUserId)) return;

          // Envoyer l'ordre au participant ciblé
          const target = users.get(targetUserId);
          if (target?.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify({
              type: "meeting-force-mute",
              meetingId,
              roomId,
              media,
              muted: muted !== false,
              byHost: ws.userId,
            }));
          }

          // Notifier tous les autres pour maj UI
          const broadcast = {
            type: "meeting-participant-state",
            userId: targetUserId,
            state: media === "mic"
              ? { micEnabled: muted === false }
              : { camEnabled: muted === false },
          };
          for (const [participantId] of room.participants) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcast));
            }
          }
        } catch (e) {
          console.error("[MEETING] host-mute error:", e);
        }
        return;
      }

      // 24. Terminer une réunion pour tous (hôte)
      // Envoyé par : Host -> Reçu par : Tous les participants
      // Pourquoi : Terminer la réunion et déconnecter tous les participants
      if (type === "meeting-end") {
        try {
          // Validation des données
          const validation = validateMeetingMessage(data, "meeting-end");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-end refusé : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId } = data;

          if (!ws.userId) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistré" }));
          return;
        }

        // Vérifier que l'utilisateur est l'hôte
        const isHost = await meetingManager.isHost(meetingId, ws.userId);
        if (!isHost) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autorisé (seul l'hôte peut terminer)" }));
          return;
        }

        // Récupérer la réunion
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (!doc.exists) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "Réunion introuvable" }));
          return;
        }

        const meeting = doc.data();

        // Notifier tous les participants AVANT de fermer la salle
        if (meeting.roomId) {
          const room = roomManager.rooms.get(meeting.roomId);
          if (room) {
            for (const [participantId] of room.participants) {
              const user = users.get(participantId);
              if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
                user.ws.send(JSON.stringify({
                  type: "meeting-ended",
                  meetingId,
                  reason: "Réunion terminée par l'hôte",
                }));
              }
            }
          }
        }

        // Marquer comme terminée
        await db.collection("meetings").doc(meetingId).update({ status: "ended" });

        // Arrêter la musique d'attente pour tous les participants
        const waitingUsersEnd = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
        if (waitingUsersEnd.length) {
          notifyWaitingMusicStopped(meetingId, waitingUsersEnd, ws.userId);
        }

        // Fermer la salle
        if (meeting.roomId) {
          roomManager.closeRoom(meeting.roomId, "Réunion terminée par l'hôte");
        }

        console.log(`📅 Réunion ${meetingId} terminée par ${ws.userId}`);
        return;
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-end :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 19. Lister les réunions d'un utilisateur
      // Envoyé par : Utilisateur -> Reçu par : Utilisateur (liste)
      // Pourquoi : Récupérer les réunions à venir et passées
      if (type === "meeting-list") {
        try {
          console.log(`[MEETING] meeting-list reçu de ${ws.userId || "?"}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-list refusé : utilisateur non enregistré`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistré",
              }),
            );
            return;
          }

          const { upcoming, past } = await meetingManager.listForUser(ws.userId);

          ws.send(
            JSON.stringify({
              type: "meeting-list",
              upcoming,
              past,
            }),
          );
          console.log(`[MEETING] meeting-list envoyé à ${ws.userId} (${upcoming.length} à venir, ${past.length} passées)`);
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-list :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }
    } catch (error) {
      console.error("❌ Erreur de lecture du message :", error);
    }
  });

  // Nettoyage à la déconnexion
  ws.on("close", () => {
    if (ws.userId) {
      const existingUser = users.get(ws.userId);
      if (existingUser?.ws === ws) {
        users.set(ws.userId, {
          ws: null,
          pushToken: existingUser.pushToken,
        });
        console.log(
          `❌ Socket déconnecté pour ${ws.userId} (Utilisateur et Token FCM conservés)`,
        );

        // =========================================================
        // APPEL DE GROUPE — Nettoyage des salles à la déconnexion
        // =========================================================
        // Marquer l'utilisateur comme LEFT dans toutes ses salles
        roomManager.markLeftInAllRooms(ws.userId);
      }
    }
  });

  ws.on("error", (error) => {
    console.error(
      `❌ Erreur WebSocket sur l'utilisateur ${ws.userId || "Inconnu"} :`,
      error,
    );
  });
});

/**
 * Fonction d'envoi de notification Push FCM optimisée (Taille < 500 octets)
 */
async function envoyerNotificationPush(
  tokenDestinataire,
  nomExpediteur,
  texteMessage,
  from,
  callId,
  isVideo = false,
  notId = null,  // ✅ FIX : accepter le notId fourni par l'appelant
  notificationType = "incoming-call", // Type de notification (incoming-call ou group-invite)
) {
  if (!tokenDestinataire) {
    console.warn(
      "⚠️ Impossible d'envoyer la notification : Aucun token FCM fourni.",
    );
    return;
  }

  // ✅ FIX : utiliser le notId fourni, sinon en générer un
  if (notId === null) notId = Math.floor(100000 + Math.random() * 900000);

  // Construction du payload de base
  const baseData = {
    title: isVideo ? "📹 Appel vidéo entrant" : "📞 Appel entrant",
    message: texteMessage || `Appel de ${from}`,
    type: notificationType,
    callerId: String(from),
    callerName: String(nomExpediteur || from),
    isVideo: String(isVideo),
    notId: String(notId),
  };

  // Ajout de champs spécifiques selon le type de notification
  if (notificationType === "incoming-call") {
    baseData.callId = String(callId);
    baseData.actions = JSON.stringify([
      {
        title: "Refuser",
        callback: "reject",
        foreground: false,
      },
      {
        title: "Accepter",
        callback: "accept",
        foreground: true,
      },
    ]);
  } else if (notificationType === "group-invite") {
    baseData.roomId = String(callId); // Pour group-invite, callId contient le roomId
    baseData.from = String(from);
    baseData.actions = JSON.stringify([
      {
        title: "Refuser",
        callback: "reject",
        foreground: false,
      },
      {
        title: "Accepter",
        callback: "accept",
        foreground: true,
      },
    ]);
  }

  const payload = {
    token: tokenDestinataire,
    data: baseData,
    android: {
      priority: "high",
    },
  };

  try {
    const response = await getMessaging().send(payload);
    console.log("📲 Notification Push FCM envoyée avec succès, ID :", response);
  } catch (error) {
    console.error("❌ Erreur lors de l'envoi FCM :", error);
  }
}

// 5. Ajout de la fonction pour envoyer la notification "Appel manqué"
async function envoyerNotificationAppelManque(
  tokenDestinataire,
  nomExpediteur,
  isVideo,
  notId,
  isGroup = false, // Indique si c'est un appel de groupe
) {
  const payload = {
    token: tokenDestinataire,
    data: {
      type: "missed-call",
      title: isGroup ? "Appel de groupe manqué" : "Appel manqué",
      message: isGroup
        ? `Vous avez manqué un appel ${isVideo ? "vidéo" : "audio"} de groupe`
        : `Vous avez manqué un appel ${isVideo ? "vidéo" : "audio"} de ${nomExpediteur}`,
      callerId: String(nomExpediteur),
      notId: notId ? String(notId) : null,
      isGroup: String(isGroup),
    },
    android: {
      priority: "high",
    },
  };

  try {
    await getMessaging().send(payload);
    console.log(`📵 Notification Appel Manqué envoyée (${isGroup ? "groupe" : "1-à-1"})`);
  } catch (error) {
    console.error(
      "❌ Erreur lors de l'envoi de la notification appel manqué :",
      error,
    );
  }
}

const PORT = process.env.PORT || 3001;

// =========================================================
//  GESTION GLOBALE DES ERREURS ASYNCHRONES NON CAPTURÉES
// =========================================================
// Ne pas masquer les états fatals : on journalise seulement pour éviter
// qu'une promesse rejetée (Firestore, FCM, WebSocket…) ne fasse
// tomber tout le serveur et toutes les réunions en cours.
process.on("unhandledRejection", (reason, promise) => {
  console.error("❌ Promesse rejetée non gérée :", reason);
});

process.on("uncaughtException", (error) => {
  console.error("❌ Exception non capturée :", error);
});

server.listen(PORT, () =>
  console.log(`🚀 Serveur WebSocket actif sur le port ${PORT}`),
);
