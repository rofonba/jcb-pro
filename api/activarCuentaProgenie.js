// Transición de un perfil infantil (users/{childId}) a CUENTA PROPIA conservando el mismo ID.
//
// POST { childId, email }  (Authorization: Bearer <ID token de un progenitor gestor o de admin/directiva>)
//   → crea el usuario de Firebase Auth con uid = childId (mismo ID de siempre),
//     crea su ficha falleros/{childId} y marca users/{childId}.hasAuthAccount = true.
//   → devuelve { ok, uid, resetLink } para que el hijo/a fije su contraseña.
//
// Sus inscripciones ya llevan asistenteUid = childId, así que historial, ranking y carnet siguen
// siendo los suyos sin migrar nada. Requisito de edad: 14 años cumplidos (edad mínima de la app).

import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app'
import { getAuth }                  from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { ageYears } from './_lib/pricing.js'

const EDAD_MINIMA = 14
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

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
  catch { return res.status(401).json({ error: 'Token inválido' }) }

  const { childId, email } = req.body ?? {}
  const mail = String(email ?? '').trim().toLowerCase()
  if (!childId || typeof childId !== 'string') return res.status(400).json({ error: 'Falta childId' })
  if (!EMAIL_RE.test(mail)) return res.status(400).json({ error: 'Email no válido' })

  const db = getFirestore(adminApp())
  const [childSnap, callerSnap] = await Promise.all([
    db.collection('users').doc(childId).get(),
    db.collection('falleros').doc(decoded.uid).get(),
  ])
  if (!childSnap.exists) return res.status(404).json({ error: 'Perfil infantil no encontrado' })
  const child = childSnap.data()
  const staff = ['admin', 'directiva'].includes(callerSnap.data()?.rol)
  if (!staff && !(child.managedBy ?? []).includes(decoded.uid)) return res.status(403).json({ error: 'Sólo su madre/padre o la directiva pueden activar esta cuenta' })
  if (child.hasAuthAccount === true) return res.status(409).json({ error: 'Esta cuenta ya está activada' })
  const edad = ageYears(child.fechaNacimiento)
  if (edad == null || edad < EDAD_MINIMA) return res.status(400).json({ error: `La cuenta propia se puede activar a partir de los ${EDAD_MINIMA} años.` })

  // 1. Usuario de acceso con EL MISMO ID
  try {
    await getAuth(adminApp()).createUser({ uid: childId, email: mail, displayName: child.nombre })
  } catch (err) {
    if (err.code === 'auth/uid-already-exists') { /* reintento tras fallo parcial: seguimos */ }
    else if (err.code === 'auth/email-already-exists') return res.status(409).json({ error: 'Ese email ya está en uso por otra cuenta' })
    else return res.status(500).json({ error: 'No se pudo crear el acceso: ' + err.message })
  }

  // 2. Ficha de fallero (mismo id) + número interno por el contador atómico, y marca en users/{childId}
  const [nombre, ...resto] = String(child.nombre ?? '').trim().split(/\s+/)
  await db.runTransaction(async (tx) => {
    const counterRef = db.collection('metadata').doc('counters')
    const falleroRef = db.collection('falleros').doc(childId)
    const [cSnap, fSnap] = await Promise.all([tx.get(counterRef), tx.get(falleroRef)])
    if (!fSnap.exists) {
      const numeroFallero = (cSnap.data()?.ultimoNumeroFallero ?? 0) + 1
      tx.set(counterRef, { ultimoNumeroFallero: numeroFallero }, { merge: true })
      tx.set(falleroRef, {
        nombre: nombre ?? '', apellidos: resto.join(' '), email: mail, rol: 'fallero', estaActivo: true,
        hijos: [], telefono: '', fechaNacimiento: child.fechaNacimiento ?? '', numeroFallero,
        familiaUids: child.managedBy ?? [],                       // sigue vinculado a su familia
        ...(child.numeroCenso != null && { numeroCenso: child.numeroCenso }),
        ...(child.distintivo && { distintivo: child.distintivo }),
        ...(child.altaYear != null && { altaYear: child.altaYear }),
        perfilInfantilDesde: child.createdAt ?? null,             // antigüedad del perfil original
        createdAt: FieldValue.serverTimestamp(),
      })
      tx.set(db.collection('directorio').doc(childId), {
        uid: childId, nombre: nombre ?? '', apellidos: resto.join(' '), numeroFallero,
        fechaNacimiento: child.fechaNacimiento ?? '', hijos: [],
      })
    }
    tx.update(childSnap.ref, { hasAuthAccount: true, esInfantil: false, rol: 'fallero', email: mail, activadaAt: FieldValue.serverTimestamp(), activadaPor: decoded.uid })
  })

  // 3. Enlace para fijar contraseña
  let resetLink = null
  try { resetLink = await getAuth(adminApp()).generatePasswordResetLink(mail) } catch { /* se puede pedir desde «¿Has olvidado tu contraseña?» */ }
  return res.status(200).json({ ok: true, uid: childId, resetLink })
}
