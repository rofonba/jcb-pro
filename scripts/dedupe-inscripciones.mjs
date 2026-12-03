#!/usr/bin/env node
/* global process */
// Limpieza puntual de plazas duplicadas: una persona registrada (uid) = 1 plaza activa por evento.
//
//   node scripts/dedupe-inscripciones.mjs                  → SIMULACRO: lista los duplicados y qué haría
//   node scripts/dedupe-inscripciones.mjs --apply          → ejecuta la limpieza
//   node scripts/dedupe-inscripciones.mjs --evento "Comida de Navidad"   → sólo eventos cuyo título contenga ese texto
//
// Una "plaza" es: un doc del modelo de grupo (asistenteUid), el titular de un doc clásico (uid) o
// un acompañante `censo_app` dentro de un doc clásico (beneficiarios / acompañantes*).
// Se CONSERVA una por (evento, uid): prioridad check-in hecho → pagada → la más antigua.
// Las sobrantes NO se destruyen sin rastro: se guarda copia íntegra en `inscripciones_duplicadas`
// (con pagado / stripePaymentId, para que tesorería decida si procede devolución) y después
//   · doc de grupo o doc clásico de 1 persona  → se elimina de `inscripciones`
//   · acompañante dentro de un doc clásico     → se quita de sus arrays y se recalcula totalPersonas
// Así todos los contadores de la app (que suman documentos/totalPersonas) quedan exactos.
//
// Credenciales: FIREBASE_* (como Vercel) · GOOGLE_APPLICATION_CREDENTIALS · o ./firebase-admin.json
import fs from 'node:fs'
import { initializeApp, cert, applicationDefault } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'

const args  = process.argv.slice(2)
const APPLY = args.includes('--apply')
const evIdx = args.indexOf('--evento')
const EV_FILTER = evIdx >= 0 ? String(args[evIdx + 1] ?? '').toLowerCase() : null

const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } = process.env
const localKey = new URL('../firebase-admin.json', import.meta.url)
initializeApp(FIREBASE_PRIVATE_KEY
  ? { credential: cert({ projectId: FIREBASE_PROJECT_ID, clientEmail: FIREBASE_CLIENT_EMAIL, privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') }) }
  : fs.existsSync(localKey) ? { credential: cert(JSON.parse(fs.readFileSync(localKey, 'utf8'))) }
  : { credential: applicationDefault() })
const db = getFirestore()

const [evs, ins] = await Promise.all([db.collection('eventos').get(), db.collection('inscripciones').get()])
const titulo = new Map(evs.docs.map(d => [d.id, d.data().titulo ?? d.id]))
const compsOf = x => Array.isArray(x.beneficiarios) && x.beneficiarios.length
  ? x.beneficiarios
  : [...(x.acompañantesAdultos ?? []), ...(x.acompañantesNinos ?? [])]

// ── 1. Plazas ──
const seats = []
for (const d of ins.docs) {
  const x = d.data()
  if (!x.eventId || x.anulada === true) continue
  if (EV_FILTER && !String(titulo.get(x.eventId) ?? '').toLowerCase().includes(EV_FILTER)) continue
  const pendiente = x.pagado !== true && x.estadoPago === 'pendiente'
  const base = { docId: d.id, data: x, ev: x.eventId, modelo: x.modelo === 2 ? 2 : 1, pagado: x.pagado === true, pendiente, created: x.createdAt?.toMillis?.() ?? 0 }
  if (x.modelo === 2) {
    if (x.asistenteUid) seats.push({ ...base, kind: 'v2', uid: x.asistenteUid, nombre: x.asistenteNombre, via: x.asistenteUid === x.pagadorUid ? 'se apuntó él/ella' : `apuntado por ${x.pagadorNombre}`, checkIn: x.checkIn === true })
    continue
  }
  if (x.uid && x.uid !== 'manual' && !x.esManual) {
    seats.push({ ...base, kind: 'v1-titular', uid: x.uid, nombre: x.nombre, via: 'se apuntó él/ella (clásico)', checkIn: x.checkIn === true || x.checkInEstado?.[x.uid]?.checkIn === true, nPersonas: x.totalPersonas ?? 1 })
  }
  for (const c of compsOf(x)) {
    const t = c.tipo ?? c.tipoRegistro
    if (t === 'censo_app' && c.uid) seats.push({ ...base, kind: 'v1-acomp', uid: c.uid, nombre: c.nombre, via: `apuntado por ${x.nombre} (clásico)`, checkIn: x.checkIn === true || x.checkInEstado?.[c.uid]?.checkIn === true })
  }
}

// ── 2. Grupos duplicados ──
const groups = new Map()
for (const s of seats) { const k = `${s.ev}::${s.uid}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(s) }
const rank = s => (s.checkIn ? 0 : 1) * 1e15 + (s.pagado ? 0 : s.pendiente ? 2 : 1) * 1e14 + s.created
const dups = [...groups.values()].filter(g => g.length > 1).map(g => [...g].sort((a, b) => rank(a) - rank(b)))

console.log(`📄 ${ins.size} inscripciones · ${seats.length} plazas de personas con cuenta${EV_FILTER ? ` (filtro: "${EV_FILTER}")` : ''}`)
console.log(`🔁 Personas duplicadas: ${dups.length} · plazas sobrantes: ${dups.reduce((n, g) => n + g.length - 1, 0)}\n`)

const actions = []   // { seat, keep }
const byEvent = new Map()
for (const g of dups) (byEvent.get(g[0].ev) ?? byEvent.set(g[0].ev, []).get(g[0].ev)).push(g)
for (const [ev, gs] of byEvent) {
  console.log(`■ ${titulo.get(ev)} — ${gs.length} persona${gs.length === 1 ? '' : 's'} duplicada${gs.length === 1 ? '' : 's'}`)
  for (const g of gs) {
    const [keep, ...rest] = g
    console.log(`  · ${keep.nombre} ×${g.length}`)
    console.log(`      ✅ se conserva: ${keep.via} · ${keep.pagado ? 'pagada' : keep.pendiente ? 'pendiente' : 'confirmada'}${keep.checkIn ? ' · check-in hecho' : ''} · ${keep.docId}`)
    for (const s of rest) {
      const how = s.kind === 'v1-acomp' ? 'se quita del grupo de ese titular'
        : s.kind === 'v1-titular' && (s.nPersonas ?? 1) > 1 ? '⚠️ es titular con acompañantes: NO se toca (revisar a mano)'
        : 'se elimina el documento'
      console.log(`      ✂️  sobrante:    ${s.via} · ${s.pagado ? `PAGADA (${s.data.stripePaymentId ?? 'sin ref'})` : s.pendiente ? 'pendiente' : 'confirmada'}${s.checkIn ? ' · ⚠️ con check-in' : ''} · ${s.docId} → ${how}`)
      if (!(s.kind === 'v1-titular' && (s.nPersonas ?? 1) > 1)) actions.push({ seat: s, keep })
    }
  }
  console.log()
}

const pagadas = actions.filter(a => a.seat.pagado)
if (pagadas.length) console.log(`💶 ${pagadas.length} plaza(s) sobrante(s) estaban PAGADAS: quedan anotadas en inscripciones_duplicadas para que tesorería decida.\n`)

if (!APPLY) { console.log(`SIMULACRO: se limpiarían ${actions.length} plazas. Ejecuta con --apply para aplicar.`); process.exit(0) }

// ── 3. Aplicar (una transacción por documento afectado) ──
const byDoc = new Map()
for (const a of actions) (byDoc.get(a.seat.docId) ?? byDoc.set(a.seat.docId, []).get(a.seat.docId)).push(a)
let removedDocs = 0, removedEntries = 0
for (const [docId, list] of byDoc) {
  const ref = db.collection('inscripciones').doc(docId)
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists) return
    const x = snap.data()
    const backup = db.collection('inscripciones_duplicadas').doc(`${docId}__${Date.now()}`)
    tx.set(backup, { ...x, _docIdOriginal: docId, _motivo: 'duplicado (evento, uid)', _limpiadoAt: FieldValue.serverTimestamp(),
      _plazasAnuladas: list.map(a => ({ uid: a.seat.uid, nombre: a.seat.nombre ?? null, kind: a.seat.kind, seConserva: a.keep.docId, pagada: a.seat.pagado, stripePaymentId: x.stripePaymentId ?? null })) })
    if (list.some(a => a.seat.kind !== 'v1-acomp')) { tx.delete(ref); removedDocs++; return }
    // acompañantes dentro de un doc clásico: fuera de todos sus arrays
    const drop = new Set(list.map(a => a.seat.uid))
    const keepC = c => !((c.tipo ?? c.tipoRegistro) === 'censo_app' && drop.has(c.uid))
    const upd = {}
    for (const f of ['beneficiarios', 'acompañantesAdultos', 'acompañantesNinos']) if (Array.isArray(x[f])) upd[f] = x[f].filter(keepC)
    if (Array.isArray(x.beneficiariosUids)) upd.beneficiariosUids = x.beneficiariosUids.filter(u => !drop.has(u))
    const n = Math.max(0, (x.acompañantes ?? 0) - drop.size)
    upd.acompañantes = n; upd.totalPersonas = Math.max(1, (x.totalPersonas ?? 1) - drop.size)
    upd.duplicadosLimpiados = FieldValue.arrayUnion(...drop)
    tx.update(ref, upd); removedEntries += drop.size
  })
}
console.log(`🧹 Hecho: ${removedDocs} documentos eliminados · ${removedEntries} acompañantes retirados de grupos clásicos · copia en inscripciones_duplicadas.`)
