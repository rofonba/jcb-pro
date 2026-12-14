// Eliminación de cuenta (App Store Guideline 5.1.1(v)): borra de forma permanente los datos personales
// del usuario en Firestore. La cuenta de acceso (Firebase Auth) la elimina después el propio cliente
// con deleteUser(); si eso falla, se llama aquí con { finalize: true } y la borra el servidor.
//
//   POST /api/deleteAccount   (Authorization: Bearer <ID token>)   body: {} | { finalize: true }
//     → 200 { ok, resumen }
//     → 401 { code: 'requires-recent-login' }   si el inicio de sesión no es reciente (el cliente
//                                               pide la contraseña, reautentica y reintenta)
//     → 409 { code: 'sole-admin' }              si es el único administrador de la app
//
// Se hace en servidor porque las reglas no dejan a un usuario borrar su ficha, su entrada del
// directorio, sus votos ni los perfiles de sus hijos, y porque hay que limpiar referencias en
// documentos de OTROS usuarios (familia, inscripciones de grupo).
//
// QUÉ SE BORRA: ficha (falleros), directorio, tokens de notificaciones, vínculos familiares, votos,
//   perfiles infantiles que sólo gestionaba él/ella, e inscripciones NO pagadas.
// QUÉ SE CONSERVA ANONIMIZADO: las inscripciones y pedidos PAGADOS (justificante contable, política
//   de no devolución): se mantiene importe, fecha, evento y referencia de pago; el nombre pasa a
//   "Cuenta eliminada" y se borran teléfono, alergias y notas. Así consta en la política de privacidad.

import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app'
import { getAuth }                  from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'

const RECENT_LOGIN_SECONDS = 10 * 60
const ANON = 'Cuenta eliminada'

function adminApp() {
  if (getApps().length) return getApp()
  return initializeApp({
    credential: cert({
      projectId:   process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey:  process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  })
}

// Decide qué hacer con UNA inscripción. persons = uids que se eliminan (el usuario + hijos que sólo gestionaba él).
// Devuelve { op: 'delete' } | { op: 'update', data } | null
// nombres = nombres de esas personas, para limpiarlos también de los resúmenes de pedido guardados en plazas ajenas.
export function planInscripcion(x, uid, persons, nombres = new Set()) {
  const pagada = x.pagado === true
  if (x.modelo === 2) {
    const esPersona = !!x.asistenteUid && persons.has(x.asistenteUid)
    const esPagador = x.pagadorUid === uid
    if (!esPersona && !esPagador) return null
    if (esPersona && !pagada) return { op: 'delete' }
    const data = {}
    if (esPersona) Object.assign(data, { asistenteNombre: ANON, alergias: null, nota: null, cuentaEliminada: true })
    if (esPagador) Object.assign(data, { pagadorNombre: ANON, nombre: ANON })
    if (x.pedidoResumen) {
      data.pedidoResumen = {
        ...x.pedidoResumen,
        ...(esPagador && { pagadorNombre: ANON }),
        asistentes: (x.pedidoResumen.asistentes ?? []).map(a => ((esPersona && a.nombre === x.asistenteNombre) || nombres.has(a.nombre)) ? { ...a, nombre: ANON } : a),
      }
    }
    return { op: 'update', data }
  }
  // Modelo clásico
  if (x.uid === uid) {
    if (!pagada) return { op: 'delete' }
    return { op: 'update', data: { nombre: ANON, telefono: null, alergias: null, nota: null, cuentaEliminada: true } }
  }
  // Me incluyó otro fallero como acompañante: se quita mi identidad de su inscripción
  const scrub = c => (c?.uid && persons.has(c.uid)) ? { ...c, uid: null, nombre: ANON } : c
  const mine  = [...(x.beneficiarios ?? []), ...(x.acompañantesAdultos ?? []), ...(x.acompañantesNinos ?? [])].some(c => c?.uid && persons.has(c.uid))
  const inUids = (x.beneficiariosUids ?? []).some(u => persons.has(u))
  if (!mine && !inUids) return null
  const data = {}
  for (const f of ['beneficiarios', 'acompañantesAdultos', 'acompañantesNinos']) if (Array.isArray(x[f])) data[f] = x[f].map(scrub)
  if (Array.isArray(x.beneficiariosUids)) data.beneficiariosUids = x.beneficiariosUids.filter(u => !persons.has(u))
  if (Array.isArray(x.checkInDelegadoIds)) data.checkInDelegadoIds = x.checkInDelegadoIds.filter(u => !persons.has(u))
  return { op: 'update', data }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' })

  const bearer = req.headers.authorization
  if (!bearer?.startsWith('Bearer ')) return res.status(401).json({ error: 'Sin token' })
  let decoded
  try { decoded = await getAuth(adminApp()).verifyIdToken(bearer.slice(7)) }
  catch { return res.status(401).json({ error: 'Sesión no válida. Vuelve a iniciar sesión.' }) }
  const uid = decoded.uid
  const db  = getFirestore(adminApp())
  const falleroRef = db.collection('falleros').doc(uid)

  // ── Remate: los datos ya se borraron pero el cliente no pudo eliminar el acceso ──
  if (req.body?.finalize === true) {
    if ((await falleroRef.get()).exists) return res.status(409).json({ error: 'La cuenta aún tiene datos: repite la eliminación.' })
    await getAuth(adminApp()).deleteUser(uid).catch(err => { if (err.code !== 'auth/user-not-found') throw err })
    return res.status(200).json({ ok: true, finalize: true })
  }

  // ── Inicio de sesión reciente (misma exigencia que deleteUser en Firebase Auth) ──
  if (Math.floor(Date.now() / 1000) - (decoded.auth_time ?? 0) > RECENT_LOGIN_SECONDS) {
    return res.status(401).json({ code: 'requires-recent-login', error: 'Por seguridad, confirma tu contraseña para eliminar la cuenta.' })
  }

  const falleroSnap = await falleroRef.get()
  const fallero = falleroSnap.data() ?? {}

  // No dejar la app sin administrador
  if (fallero.rol === 'admin') {
    const admins = await db.collection('falleros').where('rol', '==', 'admin').get()
    if (admins.size <= 1) return res.status(409).json({ code: 'sole-admin', error: 'Eres el único administrador de la app. Nombra a otro administrador antes de eliminar tu cuenta.' })
  }

  try {
    const ops = []                                   // (batch) => void
    const resumen = { inscripcionesBorradas: 0, inscripcionesAnonimizadas: 0, hijosBorrados: 0, hijosDesvinculados: 0, votos: 0, vinculos: 0 }

    // 1. Perfiles infantiles: se borran los que sólo gestionaba él/ella; en el resto deja de ser gestor
    const persons = new Set([uid])
    const nombres = new Set([`${fallero.nombre ?? ''} ${fallero.apellidos ?? ''}`.trim()].filter(Boolean))
    const managed = await db.collection('users').where('managedBy', 'array-contains', uid).get()
    for (const d of managed.docs) {
      const c = d.data()
      if ((c.managedBy ?? []).filter(u => u !== uid).length === 0 && c.hasAuthAccount !== true) {
        persons.add(d.id); if (c.nombre) nombres.add(c.nombre); ops.push(b => b.delete(d.ref)); resumen.hijosBorrados++
      } else {
        ops.push(b => b.update(d.ref, { managedBy: FieldValue.arrayRemove(uid), familiares: FieldValue.arrayRemove(uid) })); resumen.hijosDesvinculados++
      }
    }
    const visibles = await db.collection('users').where('familiares', 'array-contains', uid).get()
    for (const d of visibles.docs) if (!managed.docs.some(m => m.id === d.id)) ops.push(b => b.update(d.ref, { familiares: FieldValue.arrayRemove(uid) }))

    // 2. Inscripciones: propias, pagadas para otros, como acompañante, y las de los hijos que se borran
    const insCol = db.collection('inscripciones')
    const queries = [
      insCol.where('uid', '==', uid).get(), insCol.where('asistenteUid', '==', uid).get(),
      insCol.where('pagadorUid', '==', uid).get(), insCol.where('beneficiariosUids', 'array-contains', uid).get(),
      ...[...persons].filter(p => p !== uid).map(p => insCol.where('asistenteUid', '==', p).get()),
    ]
    const seen = new Map()
    for (const s of await Promise.all(queries)) for (const d of s.docs) seen.set(d.id, d)
    for (const d of seen.values()) {
      const plan = planInscripcion(d.data(), uid, persons, nombres)
      if (!plan) continue
      if (plan.op === 'delete') { ops.push(b => b.delete(d.ref)); resumen.inscripcionesBorradas++ }
      else { ops.push(b => b.update(d.ref, plan.data)); resumen.inscripcionesAnonimizadas++ }
    }

    // 3. Pedidos (checkout de grupo): justificante contable, sin nombres del usuario
    const pedidos = await db.collection('pedidos').where('pagadorUid', '==', uid).get()
    for (const d of pedidos.docs) {
      const p = d.data()
      ops.push(b => b.update(d.ref, {
        pagadorNombre: ANON,
        lineas: (p.lineas ?? []).map(l => (l.asistenteUid && persons.has(l.asistenteUid)) ? { ...l, asistenteNombre: ANON } : l),
      }))
    }

    // 4. Vínculos familiares en las fichas de otros falleros
    const familia = await db.collection('falleros').where('familiaUids', 'array-contains', uid).get()
    for (const d of familia.docs) if (d.id !== uid) { ops.push(b => b.update(d.ref, { familiaUids: FieldValue.arrayRemove(uid) })); resumen.vinculos++ }

    // 5. Votos emitidos (los recuentos agregados no son datos personales y se mantienen)
    const polls = await db.collection('votaciones').get()
    const votos = await Promise.all(polls.docs.map(p => p.ref.collection('votos').doc(uid).get()))
    for (const v of votos) if (v.exists) { ops.push(b => b.delete(v.ref)); resumen.votos++ }

    // 6. Historial de push enviados por él/ella (si era staff): se conserva el envío, no su identidad
    const logs = await db.collection('push_logs').where('adminUid', '==', uid).get()
    for (const d of logs.docs) ops.push(b => b.update(d.ref, { adminNombre: ANON, adminEmail: null }))

    // 7. Enlaces de Wallet pendientes, tokens y fichas
    const tickets = await db.collection('walletTickets').where('uid', '==', uid).get()
    for (const d of tickets.docs) ops.push(b => b.delete(d.ref))
    ops.push(b => b.delete(db.collection('fcm_tokens').doc(uid)))
    ops.push(b => b.delete(db.collection('directorio').doc(uid)))
    ops.push(b => b.delete(falleroRef))                                   // la ficha, lo último
    ops.push(b => b.set(db.collection('cuentasEliminadas').doc(), { at: FieldValue.serverTimestamp(), ...resumen }))   // registro sin datos personales

    for (let i = 0; i < ops.length; i += 400) {
      const batch = db.batch()
      ops.slice(i, i + 400).forEach(fn => fn(batch))
      await batch.commit()
    }
    return res.status(200).json({ ok: true, resumen })
  } catch (err) {
    console.error('[deleteAccount]', uid, err)
    return res.status(500).json({ error: 'No se pudieron eliminar los datos. Inténtalo de nuevo en unos minutos.' })
  }
}
