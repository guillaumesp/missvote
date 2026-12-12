import { useSyncExternalStore } from 'react'
import { joinRoom, selfId } from 'trystero'

import data from '../assets/candidates.json'
import { NOTES } from '../utils/notes'
import { getVotes, subscribeVotes } from '../hooks/useVotes'

/**
 * Groupe pair-à-pair, sans serveur applicatif.
 *
 * Chaque appareil se connecte directement aux autres en WebRTC (maillage
 * complet). Il n'y a pas d'hôte : chaque pair garde la liste des pairs
 * connectés et leurs votes, et diffuse lui-même son profil. Quand quelqu'un
 * se déconnecte, les autres continuent sans lui ; il n'y a donc pas de
 * relais à élire.
 *
 * La mise en relation initiale (échange des offres WebRTC, chiffrées)
 * passe par des relais Nostr publics via Trystero. Une fois connectés, les
 * pairs échangent leurs données directement.
 *
 * Mémoire du groupe : chaque appareil enregistre dans son localStorage les
 * derniers votes connus de chaque participant (identifié par un id stable,
 * pas par l'id WebRTC qui change à chaque chargement). À l'arrivée d'un
 * nouveau pair, on lui envoie toute cette mémoire : il récupère ainsi les
 * votes de personnes qui ne sont plus sur l'app, même s'il ne les a jamais
 * croisées. Pour un même participant, la version la plus récente gagne
 * (horodatage posé par le participant lui-même).
 */

const APP_ID = `digitalways-missvote-${data.annee}`
const PROFILE_KEY = 'missVote_profile'
// Id stable de l'appareil, conservé même après « Quitter » pour ne pas créer de doublon
const MEMBER_ID_KEY = 'missVote_member_id'
// Mémoire des participants, par édition comme les votes
const MEMBERS_KEY = `missVote_group_${data.annee}`
const MAX_MEMBERS = 300
// Tolérance sur l'horloge d'un pair : un horodatage trop dans le futur est ramené à maintenant
const CLOCK_SKEW_MS = 5 * 60_000
const HEARTBEAT_MS = 10_000
const PEER_TIMEOUT_MS = 35_000
const RECONNECT_CHECK_MS = 20_000
// Un seul salon pour toute l'app : tous les utilisateurs connectés se voient
const ROOM_ID = 'salon-principal'
export const PSEUDO_MAX = 24

const candidateIds = new Set(data.candidates.map((c) => c.id))

function randomId() {
  try {
    if (crypto.randomUUID) return crypto.randomUUID()
  } catch {
    // contexte non sécurisé
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
}

function readMemberId() {
  try {
    const id = localStorage.getItem(MEMBER_ID_KEY)
    if (id) return id
    const fresh = randomId()
    localStorage.setItem(MEMBER_ID_KEY, fresh)
    return fresh
  } catch {
    return randomId()
  }
}

const memberId = readMemberId()

function readProfile() {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null')
    if (p && typeof p.pseudo === 'string' && p.pseudo.trim()) {
      return {
        pseudo: p.pseudo.trim().slice(0, PSEUDO_MAX),
        updatedAt: Number.isFinite(p.updatedAt) ? p.updatedAt : Date.now()
      }
    }
  } catch {
    // stockage indisponible ou corrompu
  }
  return null
}

function readMembers() {
  try {
    const raw = JSON.parse(localStorage.getItem(MEMBERS_KEY) || '{}')
    const members = {}
    if (raw && typeof raw === 'object') {
      for (const [id, m] of Object.entries(raw)) {
        const clean = sanitize({ ...m, id }, { trustClock: true })
        if (clean && id !== memberId) {
          members[id] = { ...clean, lastSeen: Number.isFinite(m.lastSeen) ? m.lastSeen : clean.updatedAt }
        }
      }
    }
    return members
  } catch {
    return {}
  }
}

function writeMembers(members) {
  try {
    localStorage.setItem(MEMBERS_KEY, JSON.stringify(members))
  } catch {
    // stockage plein ou indisponible : la mémoire reste valable pour cette session
  }
}

function writeProfile(profile) {
  try {
    if (profile) localStorage.setItem(PROFILE_KEY, JSON.stringify(profile))
    else localStorage.removeItem(PROFILE_KEY)
  } catch {
    // stockage indisponible : le profil reste en mémoire pour cette session
  }
}

// Ne garde que des données valides venant d'un pair (personne n'est de confiance)
function sanitize(payload, { trustClock = false } = {}) {
  if (!payload || typeof payload !== 'object') return null
  const pseudo = typeof payload.pseudo === 'string' ? payload.pseudo.trim().slice(0, PSEUDO_MAX) : ''
  if (!pseudo) return null
  const id = typeof payload.id === 'string' && payload.id.length <= 64 ? payload.id : null
  const votes = {}
  if (payload.votes && typeof payload.votes === 'object') {
    for (const [cid, note] of Object.entries(payload.votes)) {
      if (candidateIds.has(cid) && Object.hasOwn(NOTES, note)) votes[cid] = note
    }
  }
  let updatedAt = Number.isFinite(payload.updatedAt) ? payload.updatedAt : 0
  if (!trustClock) updatedAt = Math.min(updatedAt, Date.now() + CLOCK_SKEW_MS)
  return { id, pseudo, votes, updatedAt }
}

// ---- Store ----

let state = {
  profile: readProfile(),
  memberId,
  status: 'idle', // 'idle' | 'searching' | 'connected'
  peers: {}, // peerId -> { memberId, seen } : qui est connecté en ce moment
  members: readMembers() // memberId -> { pseudo, votes, updatedAt, lastSeen } : mémoire persistante
}
const listeners = new Set()

function setState(patch) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

function subscribe(l) {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useGroup() {
  return useSyncExternalStore(subscribe, () => state)
}

// ---- Connexion ----

let room = null
let sendProfile = null
let timers = []
let unsubscribeVotes = null
let lastPeerSeenAt = 0

function myPayload() {
  return {
    id: memberId,
    pseudo: state.profile?.pseudo,
    votes: getVotes(),
    updatedAt: state.profile?.updatedAt || Date.now()
  }
}

// Fusionne des participants dans la mémoire : la version la plus récente gagne
function mergeMembers(list, { seenNow = false } = {}) {
  let changed = false
  const members = { ...state.members }
  const now = Date.now()
  for (const m of list) {
    if (!m?.id || m.id === memberId) continue
    const prev = members[m.id]
    if (!prev || m.updatedAt > prev.updatedAt) {
      members[m.id] = {
        pseudo: m.pseudo,
        votes: m.votes,
        updatedAt: m.updatedAt,
        lastSeen: seenNow ? now : Math.max(prev?.lastSeen || 0, m.lastSeen || m.updatedAt)
      }
      changed = true
    } else if (seenNow) {
      members[m.id] = { ...prev, lastSeen: now }
      changed = true
    }
  }
  if (!changed) return members
  // Plafond : on oublie les participants vus il y a le plus longtemps
  const ids = Object.keys(members)
  if (ids.length > MAX_MEMBERS) {
    ids
      .sort((a, b) => members[a].lastSeen - members[b].lastSeen)
      .slice(0, ids.length - MAX_MEMBERS)
      .forEach((id) => delete members[id])
  }
  writeMembers(members)
  return members
}

function upsertPeer(peerId, profile) {
  // Pair sans id stable (ancienne version de l'app) : affiché en direct, pas mémorisé
  const id = profile.id || `peer-${peerId}`
  const entry = { ...profile, id }
  const members = profile.id
    ? mergeMembers([entry], { seenNow: true })
    : { ...state.members, [id]: { ...entry, lastSeen: Date.now(), ephemeral: true } }
  const peers = { ...state.peers, [peerId]: { memberId: id, seen: Date.now() } }
  lastPeerSeenAt = Date.now()
  setState({ peers, members, status: 'connected' })
}

// Mémoire envoyée à un nouveau venu (hors participants éphémères)
function archivePayload() {
  return Object.entries(state.members)
    .filter(([, m]) => !m.ephemeral)
    .map(([id, m]) => ({ id, pseudo: m.pseudo, votes: m.votes, updatedAt: m.updatedAt, lastSeen: m.lastSeen }))
}

function removePeer(peerId) {
  if (!(peerId in state.peers)) return
  const peers = { ...state.peers }
  const gone = peers[peerId].memberId
  delete peers[peerId]
  // Les participants mémorisés restent ; seuls les éphémères disparaissent
  let members = state.members
  if (members[gone]?.ephemeral) {
    members = { ...members }
    delete members[gone]
  }
  setState({ peers, members, status: Object.keys(peers).length ? 'connected' : 'searching' })
}

function broadcast() {
  if (!sendProfile || !state.profile) return
  try {
    sendProfile(myPayload())
  } catch {
    // canal fermé pendant une reconnexion : le prochain battement réessaiera
  }
}

function connect() {
  const { profile } = state
  if (!profile || room) return

  room = joinRoom(
    { appId: APP_ID, relayConfig: { warnOnRelayFailure: false } },
    ROOM_ID
  )
  const action = room.makeAction('profile')
  sendProfile = (payload, opts) => action.send(payload, opts)

  action.onMessage = (payload, { peerId }) => {
    const p = sanitize(payload)
    if (p) upsertPeer(peerId, p)
  }

  // Mémoire du groupe : votes des participants connus, connectés ou non
  const archive = room.makeAction('archive')
  archive.onMessage = (payload) => {
    if (!Array.isArray(payload)) return
    const list = payload
      .slice(0, MAX_MEMBERS)
      .map((m) => {
        const clean = sanitize(m)
        if (!clean?.id) return null
        const lastSeen = Number.isFinite(m.lastSeen) ? Math.min(m.lastSeen, Date.now()) : clean.updatedAt
        return { ...clean, lastSeen }
      })
      .filter(Boolean)
    const members = mergeMembers(list)
    if (members !== state.members) setState({ members })
  }

  // Un nouveau venu reçoit tout de suite notre profil et notre mémoire du groupe
  room.onPeerJoin = (peerId) => {
    try {
      action.send(myPayload(), { target: peerId })
      const known = archivePayload()
      if (known.length) archive.send(known, { target: peerId })
    } catch {
      // le pair est reparti entre-temps
    }
  }
  room.onPeerLeave = removePeer

  setState({ status: 'searching', peers: {} })
  lastPeerSeenAt = Date.now()

  // Nos votes changent : on les diffuse (regroupés pour ne pas saturer)
  let debounce = null
  unsubscribeVotes = subscribeVotes(() => {
    clearTimeout(debounce)
    debounce = setTimeout(broadcast, 250)
  })

  timers = [
    // Battement de cœur : maintient les profils à jour même si un message s'est perdu
    setInterval(broadcast, HEARTBEAT_MS),
    // Retire les pairs muets (onglet fermé brutalement, réseau coupé…)
    setInterval(() => {
      const now = Date.now()
      Object.entries(state.peers).forEach(([id, p]) => {
        if (now - p.seen > PEER_TIMEOUT_MS) removePeer(id)
      })
    }, 5_000),
    // Personne depuis un moment alors que d'autres pairs étaient là : on se reconnecte
    setInterval(() => {
      if (!Object.keys(state.peers).length && Date.now() - lastPeerSeenAt > RECONNECT_CHECK_MS * 3) {
        reconnect()
      }
    }, RECONNECT_CHECK_MS)
  ]
  timers.debounce = () => clearTimeout(debounce)
}

function disconnect() {
  timers.forEach(clearInterval)
  timers.debounce?.()
  timers = []
  unsubscribeVotes?.()
  unsubscribeVotes = null
  sendProfile = null
  try {
    room?.leave()
  } catch {
    // déjà fermée
  }
  room = null
}

function reconnect() {
  if (!state.profile) return
  disconnect()
  connect()
}

export function joinGroup(pseudo) {
  const profile = { pseudo: String(pseudo).trim().slice(0, PSEUDO_MAX), updatedAt: Date.now() }
  if (!profile.pseudo) return
  writeProfile(profile)
  setState({ profile })
  // Déjà connecté : un simple changement de pseudo est diffusé aux autres
  if (room) broadcast()
  else connect()
}

export function leaveGroup() {
  disconnect()
  writeProfile(null)
  const members = Object.fromEntries(Object.entries(state.members).filter(([, m]) => !m.ephemeral))
  setState({ profile: null, status: 'idle', peers: {}, members })
}

export { selfId }

// Horodate nos votes à chaque changement (même hors connexion) : c'est ce qui
// permet aux autres de savoir quelle version de nos votes est la plus récente
subscribeVotes(() => {
  if (!state.profile) return
  const profile = { ...state.profile, updatedAt: Date.now() }
  writeProfile(profile)
  state = { ...state, profile }
})

if (typeof window !== 'undefined') {
  // Reconnexion automatique au chargement si un pseudo est enregistré
  if (state.profile) connect()

  // Retour du réseau : on repart sur une connexion propre
  window.addEventListener('online', () => setTimeout(reconnect, 1_000))
  // Retour sur l'onglet (mobile mis en veille) : on se signale tout de suite
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') broadcast()
  })
  // Fermeture / mise en cache de la page : on prévient les autres pairs,
  // et on revient si le navigateur restaure la page depuis son cache
  window.addEventListener('pagehide', disconnect)
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && state.profile) {
      setState({ peers: {} })
      connect()
    }
  })
  // Autre onglet : mémoire du groupe mise à jour
  window.addEventListener('storage', (e) => {
    if (e.key === MEMBERS_KEY) setState({ members: readMembers() })
  })
}
