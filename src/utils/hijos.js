// Perfiles infantiles con IDENTIDAD ÚNICA Y PERMANENTE: users/{childId}
//
// Cada hijo/a es un documento propio desde el primer día. Su id (`childId`) no cambia nunca:
// es el `asistenteUid` de sus inscripciones y, cuando crezca, será el uid de su propia cuenta
// (ver api/activarCuentaProgenie.js), conservando historial, antigüedad y carnet.
//
//   users/{childId} = { uid, nombre, fechaNacimiento, alergias, rol:'infantil', esInfantil, enCenso:false,
//                       hasAuthAccount:false, managedBy:[uids de madre/padre], familiares:[uids que pueden verlo],
//                       legacyKeys:['<uidPadre>|h<i>'], createdAt }
//
// `legacyKeys` enlaza con el formato antiguo (falleros/{uid}.hijos[i]), que se mantiene sincronizado
// por compatibilidad con el directorio y el formulario clásico. El servidor traduce esas claves al childId.
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  arrayUnion, collection, doc, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where,
} from 'firebase/firestore'
import { getAuth } from 'firebase/auth'
import { db } from '../firebase'
import { syncDirectorio } from './directorio'
import { apiUrl } from './api'

export const CHILD_MAX_AGE = 14   // ≤ 14 años cumplidos = infantil (misma regla que la tarifa del servidor)

const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export function edadDe(fechaNacimiento) {
  if (!fechaNacimiento) return null
  const b = new Date(fechaNacimiento); if (isNaN(b.getTime())) return null
  const t = new Date(); let a = t.getFullYear() - b.getFullYear()
  if (t.getMonth() < b.getMonth() || (t.getMonth() === b.getMonth() && t.getDate() < b.getDate())) a--
  return a
}

// Infantil: por edad si hay fecha; si no, por el rol del perfil.
export function esInfantil(child) {
  const e = edadDe(child?.fechaNacimiento)
  return e != null ? e <= CHILD_MAX_AGE : child?.rol === 'infantil'
}

const mismoHijo = (c, nombre, fecha) =>
  norm(c.nombre) === norm(nombre) && (!c.fechaNacimiento || !fecha || c.fechaNacimiento === fecha)

// ── Lectura en vivo: hijos que gestiono + hijos de mi familia que aún no gestiono ──
export function useMisHijos(uid) {
  const [managed, setManaged] = useState([])
  const [visible, setVisible] = useState([])
  const [loaded,  setLoaded]  = useState(false)
  useEffect(() => {
    if (!uid) return
    const col = collection(db, 'users')
    const rows = s => s.docs.map(d => ({ id: d.id, ...d.data() }))
    const u1 = onSnapshot(query(col, where('managedBy', 'array-contains', uid)),  s => { setManaged(rows(s)); setLoaded(true) }, () => setLoaded(true))
    const u2 = onSnapshot(query(col, where('familiares', 'array-contains', uid)), s => setVisible(rows(s)), () => {})
    return () => { u1(); u2(); setManaged([]); setVisible([]); setLoaded(false) }
  }, [uid])
  const hijos = useMemo(() => [...managed].sort((a, b) => String(a.fechaNacimiento ?? '').localeCompare(String(b.fechaNacimiento ?? ''))), [managed])
  // Hijos de un familiar vinculado (p. ej. los dio de alta el otro progenitor) que yo aún no gestiono
  const deFamilia = useMemo(() => visible.filter(c => !(c.managedBy ?? []).includes(uid)), [visible, uid])
  return { hijos, deFamilia, loading: !loaded }
}

// ── Alta: crea el perfil con ID permanente, o vincula el que ya dio de alta un familiar ──
// fallero: mi documento (para mantener sincronizado el array antiguo `hijos`); familiaUids: mi familia actual.
export async function crearHijo({ uid, fallero, familiaUids = [], deFamilia = [], nombre, fechaNacimiento, alergias }) {
  const limpio = String(nombre ?? '').trim().replace(/\s+/g, ' ')
  if (limpio.length < 2) throw new Error('Escribe el nombre y los apellidos.')
  if (!fechaNacimiento) throw new Error('La fecha de nacimiento es obligatoria.')

  const legacy = Array.isArray(fallero?.hijos) ? fallero.hijos : []
  const legacyKey = `${uid}|h${legacy.length}`

  // ¿Ya existe (lo creó el otro progenitor)? → me añado como gestor, sin duplicar el ID
  const existente = deFamilia.find(c => mismoHijo(c, limpio, fechaNacimiento))
  let childId
  if (existente) {
    childId = existente.id
    await vincularHijo({ uid, child: existente, legacyKey })
  } else {
    const ref = doc(collection(db, 'users'))
    childId = ref.id
    await setDoc(ref, {
      uid: childId, nombre: limpio, fechaNacimiento, alergias: String(alergias ?? '').trim() || null,
      rol: 'infantil', esInfantil: true, enCenso: false, hasAuthAccount: false,
      managedBy: [uid], familiares: [...new Set([uid, ...familiaUids])], legacyKeys: [legacyKey],
      createdAt: serverTimestamp(),
    })
  }
  // Referencia rápida en mi documento + formato antiguo (directorio / formulario clásico)
  const hijosNuevo = [...legacy, { nombre: limpio, fechaNacimiento }]
  await updateDoc(doc(db, 'falleros', uid), { hijos: hijosNuevo, hijosUids: arrayUnion(childId) })
  await syncDirectorio(uid, { ...fallero, hijos: hijosNuevo })
  return { childId, hijos: hijosNuevo, vinculado: !!existente }
}

// Me añado como madre/padre gestor de un perfil que ya existe en mi familia.
export async function vincularHijo({ uid, child, legacyKey = null }) {
  await updateDoc(doc(db, 'users', child.id), {
    managedBy:  [...(child.managedBy ?? []), uid],
    familiares: arrayUnion(uid),
    ...(legacyKey && { legacyKeys: arrayUnion(legacyKey) }),
  })
}

// Edición por un gestor (el ID, el rol y los datos oficiales no se tocan desde aquí).
export async function actualizarHijo({ uid, fallero, child, nombre, fechaNacimiento, alergias }) {
  const limpio = String(nombre ?? '').trim().replace(/\s+/g, ' ')
  if (limpio.length < 2) throw new Error('Escribe el nombre y los apellidos.')
  if (!fechaNacimiento) throw new Error('La fecha de nacimiento es obligatoria.')
  await updateDoc(doc(db, 'users', child.id), {
    nombre: limpio, fechaNacimiento, alergias: String(alergias ?? '').trim() || null,
    esInfantil: (edadDe(fechaNacimiento) ?? 0) <= CHILD_MAX_AGE,
  })
  // Mantener sincronizada mi entrada del formato antiguo, si la tiene
  const mine = (child.legacyKeys ?? []).map(k => new RegExp(`^${uid}\\|h(\\d+)$`).exec(k)).find(Boolean)
  const legacy = Array.isArray(fallero?.hijos) ? fallero.hijos : []
  if (mine && legacy[Number(mine[1])] != null) {
    const hijosNuevo = legacy.map((h, i) => i === Number(mine[1]) ? { nombre: limpio, fechaNacimiento } : h)
    await updateDoc(doc(db, 'falleros', uid), { hijos: hijosNuevo })
    await syncDirectorio(uid, { ...fallero, hijos: hijosNuevo })
    return { hijos: hijosNuevo }
  }
  return { hijos: legacy }
}

// ── Migración automática de MIS hijos del formato antiguo (array) a perfiles con ID permanente ──
// Se ejecuta una vez al abrir Mi perfil. Si un familiar ya creó ese perfil, me vinculo a él.
export function useMigrarHijosAntiguos({ uid, fallero, hijos, deFamilia, familiaUids, loading }) {
  const running = useRef(false)
  useEffect(() => {
    if (!uid || loading || running.current) return
    const legacy = Array.isArray(fallero?.hijos) ? fallero.hijos : []
    const cubiertas = new Set(hijos.flatMap(c => c.legacyKeys ?? []))
    const pendientes = legacy.map((h, i) => ({ h, i, key: `${uid}|h${i}` })).filter(x => !cubiertas.has(x.key))
    if (!pendientes.length) return
    running.current = true
    ;(async () => {
      const nuevos = []
      for (const { h, key } of pendientes) {
        const nombre = (typeof h === 'string' ? h : h?.nombre ?? '').trim()
        const fecha  = typeof h === 'object' ? (h?.fechaNacimiento ?? null) : null
        if (nombre.length < 2) continue
        try {
          const existente = deFamilia.find(c => mismoHijo(c, nombre, fecha))
          if (existente) { await vincularHijo({ uid, child: existente, legacyKey: key }); nuevos.push(existente.id); continue }
          const ref = doc(collection(db, 'users'))
          await setDoc(ref, {
            uid: ref.id, nombre, fechaNacimiento: fecha, alergias: null,
            rol: 'infantil', esInfantil: true, enCenso: false, hasAuthAccount: false,
            managedBy: [uid], familiares: [...new Set([uid, ...familiaUids])], legacyKeys: [key],
            createdAt: serverTimestamp(),
          })
          nuevos.push(ref.id)
        } catch (err) { console.warn('[hijos] migración', key, err?.code ?? err?.message) }
      }
      if (nuevos.length) await updateDoc(doc(db, 'falleros', uid), { hijosUids: arrayUnion(...nuevos) }).catch(() => {})
    })().finally(() => { running.current = false })
  }, [uid, loading, fallero?.hijos, hijos, deFamilia, familiaUids])
}

// Mis familiares actuales deben poder VER a mis hijos (para apuntarlos o vincularse como progenitor).
export async function compartirConFamilia(child, familiaUids) {
  const faltan = familiaUids.filter(u => !(child.familiares ?? []).includes(u))
  if (faltan.length) await updateDoc(doc(db, 'users', child.id), { familiares: arrayUnion(...faltan) }).catch(() => {})
}

// ── Transición a cuenta propia ──
// Cuando el menor tenga edad, un progenitor (o la directiva) activa su cuenta con un email: el servidor
// crea el acceso CON EL MISMO ID (childId) y su ficha de fallero, sin tocar inscripciones ni historial.
// Devuelve { ok, resetLink } — el enlace sirve para que el hijo/a fije su contraseña.
export async function activarCuentaProgenie(childId, email) {
  const user = getAuth().currentUser
  if (!user) throw new Error('No autenticado')
  const res = await fetch(apiUrl('/api/activarCuentaProgenie'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
    body: JSON.stringify({ childId, email }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}
