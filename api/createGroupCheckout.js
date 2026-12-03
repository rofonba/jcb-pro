// Checkout de GRUPO: UN pago para varios asistentes (modelo v2: un doc por asistente).
//
// POST { eventId, asistentes:[...] }  (Authorization: Bearer <Firebase ID token>)
//   → { pedidoId, clientSecret, paymentIntentId, inscripcionIds, lineas, totalNeto, totalConComision, gastosGestion }
//
// Seguridad:
//   - uid SIEMPRE del token. pagadorUid = uid; nadie paga "en nombre de" otro.
//   - Precios, categorías (edad) e importes: sólo el servidor (api/_lib/pedidos.js).
//   - Todo en UNA transacción: duplicados (ids deterministas), aforo y creación de las
//     inscripciones en 'pendiente'. El webhook es el único que las pasa a pagadas.
//   - Una reserva pendiente caduca a los 15 min: entonces otro puede inscribir a esa persona.

import Stripe from 'stripe'
import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app'
import { getAuth }      from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { PricingError } from './_lib/pricing.js'
import { resolveLineas, sumNeto, tarifaInversa, inscripcionId, buildInscripcion, ocupaPlaza } from './_lib/pedidos.js'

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

let _stripe = null
function stripeClient() {
  if (_stripe) return _stripe
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('Falta STRIPE_SECRET_KEY en variables de entorno.')
  _stripe = new Stripe(key, { apiVersion: '2024-06-20' })
  return _stripe
}

class ConflictError extends Error { constructor(msg, detail) { super(msg); this.status = 409; this.detail = detail } }

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' })

  // ── 1. Auth ───────────────────────────────────────────────────────────────
  const bearer = req.headers.authorization
  if (!bearer?.startsWith('Bearer ')) return res.status(401).json({ error: 'Sin token' })
  let decoded
  try { decoded = await getAuth(adminApp()).verifyIdToken(bearer.slice(7)) }
  catch { return res.status(401).json({ error: 'Token inválido' }) }
  const uid = decoded.uid
  const db  = getFirestore(adminApp())

  // ── 2. Evento ─────────────────────────────────────────────────────────────
  const { eventId, asistentes } = req.body ?? {}
  if (!eventId || typeof eventId !== 'string') return res.status(400).json({ error: 'Falta eventId' })
  const evSnap = await db.collection('eventos').doc(eventId).get()
  if (!evSnap.exists) return res.status(404).json({ error: 'Evento no encontrado' })
  const ev = evSnap.data()
  if (ev.pagoApp !== true || !(ev.precio > 0)) {
    return res.status(400).json({ error: 'Este evento no se cobra online: la inscripción se guarda directamente desde la app.' })
  }
  if (ev.fechaLimite && new Date(`${ev.fechaLimite}T23:59:59`) < new Date()) {
    return res.status(400).json({ error: 'El plazo de inscripción ha terminado.' })
  }

  // ── 3. Personas → líneas con categoría y precio (servidor) ────────────────
  let lineas, pagadorNombre
  try { ({ lineas, pagadorNombre } = await resolveLineas(db, uid, asistentes, ev)) }
  catch (err) {
    if (err instanceof PricingError) return res.status(err.status).json({ error: err.message })
    return res.status(500).json({ error: 'Error calculando el precio: ' + err.message })
  }
  const totalNetoCent = sumNeto(lineas)
  // Total 0 €: sólo es posible si TODAS las plazas son infantiles y el evento tiene precio infantil 0.
  // No hay nada que cobrar: las inscripciones se confirman aquí mismo (sin Stripe ni webhook).
  const gratuito = totalNetoCent === 0
  if (totalNetoCent < 0 || (gratuito && lineas.some(l => l.categoria !== 'nino'))) {
    return res.status(400).json({ error: 'El importe debe ser mayor que cero' })
  }
  const { totalConComisionCent, gastosGestionCent } = gratuito ? { totalConComisionCent: 0, gastosGestionCent: 0 } : tarifaInversa(totalNetoCent)
  if (!gratuito && totalConComisionCent < 50) return res.status(400).json({ error: 'Importe demasiado bajo para procesar el pago' })

  // ── 4. Transacción: duplicados + aforo + inscripciones pendientes + pedido ──
  const pedidoRef = db.collection('pedidos').doc()
  const pedidoId  = pedidoRef.id
  const ids       = lineas.map((l, i) => inscripcionId(eventId, pedidoId, l, i))
  const insCol    = db.collection('inscripciones')
  const adultCount = lineas.filter(l => l.categoria === 'adulto').length
  const childCount = lineas.length - adultCount

  // Reservas pendientes MÍAS anteriores en este evento (pago abandonado): se reemplazan, nunca bloquean.
  const ownPendingSnap = await insCol
    .where('eventId', '==', eventId).where('pagadorUid', '==', uid).where('estadoPago', '==', 'pendiente').get()
  const ownPendingIds = ownPendingSnap.docs.filter(d => d.data().pagado !== true).map(d => d.id)

  try {
    await db.runTransaction(async (tx) => {
      const now = Date.now()
      const esMiaPendiente = x => x.modelo === 2 && x.pagadorUid === uid && x.pagado !== true && x.estadoPago === 'pendiente'
      // Todas las inscripciones del evento: aforo + unicidad (evento, persona) entre los DOS modelos
      const all = await tx.get(insCol.where('eventId', '==', eventId))
      // uid → quién le apuntó, para plazas del modelo clásico (titular o acompañante con cuenta)
      const ocupadoV1 = new Map()
      for (const d of all.docs) {
        const x = d.data()
        if (x.modelo === 2 || x.esManual || !ocupaPlaza(x, now)) continue
        if (x.uid && x.uid !== 'manual') ocupadoV1.set(x.uid, x.nombre ?? 'él/ella mismo/a')
        const comps = Array.isArray(x.beneficiarios) && x.beneficiarios.length ? x.beneficiarios : [...(x.acompañantesAdultos ?? []), ...(x.acompañantesNinos ?? [])]
        for (const c of comps) if ((c.tipo ?? c.tipoRegistro) === 'censo_app' && c.uid) ocupadoV1.set(c.uid, x.nombre ?? 'otra persona')
      }
      const yaV1 = lineas.filter(l => l.asistenteUid && ocupadoV1.has(l.asistenteUid))
      if (yaV1.length) {
        console.warn('[createGroupCheckout] duplicado evitado (modelo clásico):', eventId, yaV1.map(l => l.asistenteUid).join(','))
        throw new ConflictError(yaV1.map(l => `${l.asistenteNombre}: ya inscrito/a · apuntado por ${ocupadoV1.get(l.asistenteUid)}`).join(' · '), { conflictos: yaV1.map(l => ({ nombre: l.asistenteNombre, por: ocupadoV1.get(l.asistenteUid) })) })
      }
      // Aforo: todo lo que ocupa plaza en el evento (v1: totalPersonas; v2: 1 por doc)
      if (ev.plazasTotal != null && ev.plazasTotal > 0) {
        let ocupadas = 0
        for (const d of all.docs) {
          const x = d.data()
          if (!ocupaPlaza(x, now) || ids.includes(d.id) || esMiaPendiente(x)) continue   // caducadas, sobrescritas o mis reservas abandonadas
          ocupadas += x.modelo === 2 ? 1 : (x.totalPersonas ?? 1)
        }
        if (ocupadas + lineas.length > ev.plazasTotal) {
          throw new ConflictError(`Sólo quedan ${Math.max(0, ev.plazasTotal - ocupadas)} plazas.`, { aforo: true })
        }
      }
      // Duplicados: la persona ya está inscrita (pagada o reserva reciente de otro)
      const existing = await tx.getAll(...ids.map(id => insCol.doc(id)))
      const conflictos = []
      existing.forEach((s, i) => {
        if (!s.exists) return
        const x = s.data()
        if (esMiaPendiente(x)) return   // mi propia reserva sin pagar: se sobrescribe
        if (ocupaPlaza(x, now)) conflictos.push({ nombre: lineas[i].asistenteNombre, por: x.pagadorNombre ?? 'otra persona', pendiente: x.pagado !== true })
      })
      if (conflictos.length) {
        console.warn('[createGroupCheckout] duplicado evitado (evento, persona):', eventId, conflictos.map(c => c.nombre).join(', '))
        throw new ConflictError(conflictos.map(c => `${c.nombre}: ${c.pendiente ? 'reserva en curso' : 'ya inscrito/a'} por ${c.por}`).join(' · '), { conflictos })
      }
      // Mis reservas pendientes anteriores que no forman parte del nuevo grupo: se liberan
      for (const id of ownPendingIds) if (!ids.includes(id)) tx.delete(insCol.doc(id))
      const confirmadaGratis = gratuito ? {
        pagado: true, estadoPago: 'pagado', metodoPago: 'gratuito_infantil', importe: 0, pagadoAt: FieldValue.serverTimestamp(),
        totalNeto: 0, totalConComision: 0, gastosGestion: 0,
        pedidoResumen: { pagadorNombre, asistentes: lineas.map(l => ({ nombre: l.asistenteNombre, tipo: l.tipo, categoria: l.categoria, precioNetoCent: 0 })), totalNetoCent: 0, totalConComisionCent: 0 },
      } : {}
      lineas.forEach((l, i) => tx.set(insCol.doc(ids[i]), { ...buildInscripcion({ eventId, eventoTitulo: ev.titulo ?? '', pedidoId, pagadorUid: uid, pagadorNombre, linea: l, cobraOnline: true }), ...confirmadaGratis }))
      tx.set(pedidoRef, {
        eventId, eventoTitulo: ev.titulo ?? '', pagadorUid: uid, pagadorNombre, estado: gratuito ? 'pagado' : 'pendiente', stripePaymentId: null,
        ...(gratuito && { metodoPago: 'gratuito_infantil', pagadoAt: FieldValue.serverTimestamp() }),
        lineas: lineas.map((l, i) => ({ inscripcionId: ids[i], ...l })),
        adultCount, childCount, totalNetoCent, totalConComisionCent, gastosGestionCent,
        createdAt: FieldValue.serverTimestamp(),
      })
    })
  } catch (err) {
    if (err instanceof ConflictError) return res.status(409).json({ error: err.message, ...err.detail })
    return res.status(500).json({ error: 'Error reservando las plazas: ' + err.message })
  }

  // Sin importe: ya están confirmadas, no se crea PaymentIntent
  if (gratuito) {
    return res.status(200).json({
      gratuito: true, pedidoId, inscripcionIds: ids,
      lineas: lineas.map((l, i) => ({ inscripcionId: ids[i], tipo: l.tipo, asistenteNombre: l.asistenteNombre, categoria: l.categoria, precioNetoCent: 0 })),
      totalNeto: 0, totalConComision: 0, gastosGestion: 0,
    })
  }

  // ── 5. PaymentIntent (una sola comisión fija para todo el grupo) ──────────
  try {
    const intent = await stripeClient().paymentIntents.create({
      amount:   totalConComisionCent,
      currency: 'eur',
      automatic_payment_methods: { enabled: true },
      ...(decoded.email && { receipt_email: decoded.email }),
      description: `Inscripción a "${ev.titulo ?? eventId}" · ${lineas.length} ${lineas.length === 1 ? 'persona' : 'personas'}`,
      metadata: {
        pedidoId, eventId, pagadorUid: uid,
        numAsistentes: String(lineas.length), adultCount: String(adultCount), childCount: String(childCount),
        totalNetoCent: String(totalNetoCent),
      },
    })
    await pedidoRef.update({ stripePaymentId: intent.id })
    return res.status(200).json({
      pedidoId, clientSecret: intent.client_secret, paymentIntentId: intent.id,
      livemode: intent.livemode,   // el cliente comprueba que su pk_ es del MISMO modo (test/live)
      inscripcionIds: ids,
      lineas: lineas.map((l, i) => ({ inscripcionId: ids[i], tipo: l.tipo, asistenteNombre: l.asistenteNombre, categoria: l.categoria, precioNetoCent: l.precioNetoCent })),
      totalNeto: totalNetoCent, totalConComision: totalConComisionCent, gastosGestion: gastosGestionCent,
    })
  } catch (err) {
    // Sin PaymentIntent no hay cobro posible: liberamos las reservas.
    const batch = db.batch()
    ids.forEach(id => batch.delete(insCol.doc(id)))
    batch.delete(pedidoRef)
    await batch.commit().catch(() => {})
    return res.status(500).json({ error: 'Error creando el pago: ' + err.message })
  }
}
