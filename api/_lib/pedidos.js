// Checkout de GRUPO (modelo v2): un documento de `inscripciones` por asistente, agrupados por
// `pedidoId`, con un único cobro en Stripe.
//
// Lo comparten /api/createGroupCheckout (crea pedido + inscripciones pendientes + PaymentIntent)
// y /api/stripe-webhook (verifica y marca pagados). El navegador sólo dice QUIÉN va; el servidor
// decide adulto/niño por edad (misma regla que pricing.js) y calcula todos los importes.
//
// Tipos de asistente que acepta el cliente:
//   { tipo:'titular' }                                       → el propio pagador
//   { tipo:'familiar'|'fallero', uid }                        → fallero con app (falleros/{uid})
//   { tipo:'hijo', key:'<uidPadre>|h<i>' }                    → hijo del censo (falleros/{padre}.hijos[i])
//   { tipo:'fallero', uid:null, nombre, apellidos, categoria } → fallero SIN app (texto libre)
//   { tipo:'invitado', nombre, apellidos, categoria }         → persona de fuera de la falla
//
// El prefijo `_` evita que Vercel exponga este fichero como endpoint.

import { FieldValue } from 'firebase-admin/firestore'
import { ageYears, madridToday, CHILD_MAX_AGE, PricingError } from './pricing.js'

export const MAX_ASISTENTES   = 30
export const PENDING_TTL_MS   = 15 * 60 * 1000   // igual que src/utils/inscripciones.js

const TIPOS = new Set(['titular', 'familiar', 'fallero', 'hijo', 'invitado'])
const HIJO_RE = /^(.+)\|h(\d+)$/

const cleanName = s => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
const fullName  = f => `${f?.nombre ?? ''} ${f?.apellidos ?? ''}`.trim()

// Importe que se cobra en Stripe = precio base del evento, SIN recargo: la comisión de la pasarela
// la asume la Falla (decisión de tesorería, nov-2026; antes se repercutía al usuario con tarifa inversa).
// Única fuente de verdad del importe para ambos checkouts (individual y de grupo) y para el webhook.
// Se mantienen los nombres de campo (totalConComision = lo cobrado, gastosGestion = 0) por compatibilidad
// con las inscripciones ya guardadas y con la UI.
export function tarifaInversa(totalNetoCent) {
  return { totalConComisionCent: totalNetoCent, gastosGestionCent: 0 }
}

// Id determinista por persona (bloqueo de duplicados en Firestore, no sólo en pantalla).
// Personas sin clave (sin app / invitados) → id por pedido.
export function inscripcionId(eventId, pedidoId, linea, idx) {
  return linea.asistenteKey ? `${eventId}_${linea.asistenteKey}` : `${eventId}_${pedidoId}_${idx}`
}

// Valida la lista del cliente y resuelve cada persona contra Firestore.
// Devuelve las líneas con categoría y precio, ya listas para guardar.
export async function resolveLineas(db, payerUid, asistentes, ev) {
  if (!Array.isArray(asistentes) || asistentes.length === 0) throw new PricingError('No hay asistentes')
  if (asistentes.length > MAX_ASISTENTES) throw new PricingError('Demasiados asistentes')

  const precioAdulto = Number(ev.precio ?? 0)
  const precioNino   = ev.precioNino != null ? Number(ev.precioNino) : precioAdulto
  const priceFor     = cat => Math.round((cat === 'nino' ? precioNino : precioAdulto) * 100)

  const keys = new Set()
  const ids  = new Set([payerUid])
  const childIds = new Set()   // perfiles infantiles: users/{childId}
  const raw  = []
  for (const a of asistentes) {
    const tipo = a?.tipo
    if (!TIPOS.has(tipo)) throw new PricingError('Tipo de asistente no válido')
    if (tipo === 'titular') {
      if (keys.has(payerUid)) throw new PricingError('Asistente repetido')
      keys.add(payerUid); raw.push({ tipo, uid: payerUid }); continue
    }
    if (tipo === 'hijo' && typeof a.uid === 'string' && a.uid) {
      // Perfil infantil con ID permanente (users/{childId})
      if (keys.has(a.uid)) throw new PricingError('Asistente repetido')
      keys.add(a.uid); childIds.add(a.uid); raw.push({ tipo, childId: a.uid }); continue
    }
    if (tipo === 'hijo') {
      const key = typeof a.key === 'string' ? a.key : ''
      const m = HIJO_RE.exec(key)
      if (!m || keys.has(key)) throw new PricingError('Hijo del censo no válido o repetido')
      keys.add(key); ids.add(m[1]); raw.push({ tipo, key, parent: m[1], idx: Number(m[2]) }); continue
    }
    if (tipo === 'invitado' || (tipo === 'fallero' && a.uid == null)) {
      const nombre = cleanName(a.nombre), apellidos = cleanName(a.apellidos)
      if (nombre.length < 2 || apellidos.length < 2) throw new PricingError('Nombre y apellidos obligatorios')
      if (a.categoria !== 'adulto' && a.categoria !== 'nino') throw new PricingError('Indica si es adulto o infantil')
      raw.push({ tipo, nombre, apellidos, categoria: a.categoria }); continue
    }
    // familiar | fallero con app
    const uid = typeof a.uid === 'string' ? a.uid : ''
    if (!uid || uid === payerUid || keys.has(uid)) throw new PricingError('Fallero no válido o repetido')
    keys.add(uid); ids.add(uid); raw.push({ tipo, uid })
  }

  const snaps = await db.getAll(...[...ids].map(id => db.collection('falleros').doc(id)))
  const docs  = new Map(snaps.map(s => [s.id, s.exists ? s.data() : null]))
  // Perfiles infantiles pedidos por id…
  const children = new Map()
  if (childIds.size) {
    const cs = await db.getAll(...[...childIds].map(id => db.collection('users').doc(id)))
    for (const s of cs) if (s.exists) children.set(s.id, s.data())
  }
  // …y los que llegan con la clave antigua (`<uidPadre>|h<i>`): si ese hijo ya tiene perfil con ID
  // permanente, la plaza se guarda con SU id (una sola identidad, se le apunte por donde se le apunte).
  const legacyToChild = new Map()
  for (const r of raw) {
    if (r.tipo !== 'hijo' || !r.key) continue
    const q = await db.collection('users').where('legacyKeys', 'array-contains', r.key).limit(1).get()
    if (!q.empty) { legacyToChild.set(r.key, q.docs[0].id); children.set(q.docs[0].id, q.docs[0].data()) }
  }
  const payer = docs.get(payerUid)
  if (!payer) throw new PricingError('Tu perfil de fallero no existe')
  const today = madridToday()
  const catByAge = (dob, unknown) => { const age = ageYears(dob, today); return age == null ? unknown : (age <= CHILD_MAX_AGE ? 'nino' : 'adulto') }

  const lineas = raw.map(r => {
    let categoria, asistenteUid = null, asistenteKey = null, asistenteNombre, sinApp = false
    if (r.tipo === 'titular' || ((r.tipo === 'familiar' || r.tipo === 'fallero') && r.uid)) {
      const d = docs.get(r.uid)
      if (!d) throw new PricingError('Fallero no encontrado')
      categoria = catByAge(d.fechaNacimiento, 'adulto')      // sin fecha → adulto (no demostrable)
      asistenteUid = r.uid; asistenteKey = r.uid; asistenteNombre = fullName(d)
    } else if (r.tipo === 'hijo' && (r.childId || legacyToChild.has(r.key))) {
      const childId = r.childId ?? legacyToChild.get(r.key)
      const c = children.get(childId)
      if (!c) throw new PricingError('Perfil infantil no encontrado')
      // Por id sólo lo apunta quien lo gestiona o un familiar suyo (por clave antigua, como hasta ahora)
      if (r.childId && !(c.managedBy ?? []).includes(payerUid) && !(c.familiares ?? []).includes(payerUid)) {
        throw new PricingError('No puedes inscribir a este menor')
      }
      categoria = catByAge(c.fechaNacimiento, 'nino')        // sin fecha → infantil
      asistenteUid = childId; asistenteKey = childId; asistenteNombre = c.nombre ?? 'Hijo/a'
      sinApp = c.hasAuthAccount !== true
    } else if (r.tipo === 'hijo') {
      const h = docs.get(r.parent)?.hijos?.[r.idx]
      if (h == null) throw new PricingError('Hijo del censo no encontrado')
      categoria = catByAge(typeof h === 'object' ? h.fechaNacimiento : null, 'nino')
      asistenteKey = r.key; asistenteNombre = typeof h === 'string' ? h : (h?.nombre ?? 'Hijo/a')
    } else {
      categoria = r.categoria; asistenteNombre = `${r.nombre} ${r.apellidos}`
    }
    return { tipo: r.tipo, asistenteUid, asistenteKey, asistenteNombre, categoria, precioNetoCent: priceFor(categoria), ...(sinApp && { asistenteSinApp: true }) }
  })

  return { lineas, pagadorNombre: fullName(payer) }
}

export const sumNeto = lineas => lineas.reduce((s, l) => s + l.precioNetoCent, 0)

export function buildInscripcion({ eventId, eventoTitulo = '', pedidoId, pagadorUid, pagadorNombre, linea, cobraOnline }) {
  return {
    modelo: 2,
    eventId, eventoTitulo, pedidoId, pagadorUid, pagadorNombre,
    // Compatibilidad con las vistas del modelo clásico: `nombre` = quien paga ("Entrada pagada por…")
    nombre: pagadorNombre,
    tipo:            linea.tipo,
    asistenteUid:    linea.asistenteUid,
    asistenteKey:    linea.asistenteKey,
    asistenteNombre: linea.asistenteNombre,
    categoria:       linea.categoria,
    esInfantil:      linea.categoria === 'nino',
    // Menor con ID propio pero sin login: el check-in se lo hace quien le apuntó
    ...(linea.asistenteSinApp && { asistenteSinApp: true }),
    precioNetoCent:  linea.precioNetoCent,
    pagado:          false,
    estadoPago:      cobraOnline ? 'pendiente' : null,
    checkIn:         false,
    createdAt:       FieldValue.serverTimestamp(),
  }
}

// ¿Esta inscripción (v2) ocupa plaza? Pagada, o pendiente reciente (reserva en curso).
export function ocupaPlaza(ins, nowMs = Date.now()) {
  if (ins.pagado === true || ins.estadoPago !== 'pendiente') return true
  const t = ins.createdAt?.toMillis?.()
  return t != null && nowMs - t <= PENDING_TTL_MS
}
