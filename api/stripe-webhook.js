// Webhook de Stripe — ÚNICA vía por la que una inscripción pasa a pagado: true.
//
// Seguridad:
//   - Verifica la firma con STRIPE_WEBHOOK_SECRET sobre el body RAW (sin parsear).
//   - Sólo actúa con payment_intent.succeeded.
//   - Los importes salen del propio PaymentIntent (amount_received) y de los metadata
//     que escribió nuestro backend en createPaymentIntent; nunca del cliente.
//   - Comprueba que las personas pagadas coinciden con las de la inscripción
//     (si no, NO marca pagado y deja el caso en `pagosPendientesRevision`).
//   - Idempotente: Stripe puede reenviar el mismo evento.
//
// Configuración (Stripe Dashboard → Developers → Webhooks):
//   Endpoint: https://<tu-dominio>/api/stripe-webhook   Evento: payment_intent.succeeded
//   Variable de entorno en Vercel: STRIPE_WEBHOOK_SECRET (whsec_...)

import Stripe from 'stripe'
import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app'
import { getFirestore, FieldValue }             from 'firebase-admin/firestore'
import { getMessaging }                         from 'firebase-admin/messaging'
import { computeBreakdown, netCents, companionsFromInscription } from './_lib/pricing.js'
import { sumNeto, tarifaInversa } from './_lib/pedidos.js'
import { buildMessage, sendToTokens } from './sendPush.js'
import { sendApns } from './_lib/apns.js'

// Necesario para poder verificar la firma: Vercel no debe parsear el body.
export const config = { api: { bodyParser: false } }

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
  if (!key) throw new Error('Falta STRIPE_SECRET_KEY')
  _stripe = new Stripe(key, { apiVersion: '2024-06-20' })
  return _stripe
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(typeof c === 'string' ? Buffer.from(c) : c))
    req.on('end',  () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const round2 = n => Math.round(n * 100) / 100

// Push "plaza confirmada" al pagador y a cada asistente con app. Best-effort: nunca hace fallar el
// webhook (el pago ya está confirmado en Firestore). Reutiliza los lotes/limpieza de /api/sendPush.
async function notifyPaid(db, uids, eventoTitulo, pi) {
  try {
    const ids = [...new Set(uids.filter(u => typeof u === 'string' && u))]
    if (!ids.length) return
    const snaps = await db.getAll(...ids.map(u => db.collection('falleros').doc(u)))
    const tokens = [...new Set(snaps.map(s => s.exists ? s.data().fcmToken : null).filter(t => typeof t === 'string' && t))]
    const title = '✅ Plaza confirmada'
    const body  = `Tu plaza en "${eventoTitulo || 'el evento'}" está confirmada. Ya la tienes en Check-in.`
    let r = { sent: 0, failed: 0, stale: new Set(), errors: {} }
    if (tokens.length) r = await sendToTokens(getMessaging(adminApp()), tokens, buildMessage(title, body, `pago_${pi.id}`))
    // …y a sus iPhone con la app nativa (APNs); si no está configurado se omite
    const apnsTokens = snaps.map(s => s.exists ? s.data().apnsToken : null).filter(Boolean)
    const a = await sendApns(apnsTokens, { title, body }).catch(() => ({ sent: 0, failed: apnsTokens.length }))
    r = { ...r, sent: r.sent + a.sent, failed: r.failed + a.failed }
    await db.collection('push_logs').add({
      tipo: 'pago', title, body, adminUid: 'sistema', adminNombre: 'Webhook de Stripe', adminEmail: null,
      stripePaymentId: pi.id, destinatarios: ids.length, tokens: tokens.length,
      sent: r.sent, failed: r.failed, staleRemoved: 0, errors: r.errors, createdAt: FieldValue.serverTimestamp(),
    })
  } catch (err) {
    console.error('[stripe-webhook] push de confirmación:', err.message)
  }
}

// ── Modelo v2: checkout de GRUPO (pedidos/{pedidoId} + N inscripciones) ─────────────────────
// Verifica que lo cobrado coincide con el pedido que escribió createGroupCheckout, recalculando
// el neto con los precios ACTUALES del evento, y marca pagadas todas las inscripciones del
// pedido en la misma transacción. Cualquier discrepancia → pagosPendientesRevision.
async function handleGroupSucceeded(pi) {
  const db = getFirestore(adminApp())
  const { pedidoId, eventId, pagadorUid } = pi.metadata
  const pedidoRef   = db.collection('pedidos').doc(pedidoId)
  const revisionRef = db.collection('pagosPendientesRevision').doc(pi.id)
  const cobradoCent = pi.amount_received ?? pi.amount
  let notify = null   // { uids, eventoTitulo } si el pedido se marca pagado en esta ejecución

  await db.runTransaction(async (tx) => {
    const pSnap = await tx.get(pedidoRef)
    const revisar = (motivo, extra = {}) => tx.set(revisionRef, {
      modelo: 2, motivo, pedidoId, eventId, userId: pagadorUid, stripePaymentId: pi.id,
      totalConComision: round2(cobradoCent / 100), createdAt: FieldValue.serverTimestamp(), ...extra,
    })
    if (!pSnap.exists) return revisar('pedido-inexistente')
    const pedido = pSnap.data()
    if (pedido.estado === 'pagado' && pedido.stripePaymentId === pi.id) return   // reenvío: ya procesado
    if (pedido.stripePaymentId && pedido.stripePaymentId !== pi.id) return revisar('payment-intent-no-coincide', { esperado: pedido.stripePaymentId })

    // Importe: recalculado desde las líneas del pedido y los precios actuales del evento
    const evSnap = await tx.get(db.collection('eventos').doc(eventId))
    if (!evSnap.exists) return revisar('evento-inexistente')
    const ev = evSnap.data()
    const precioA = Math.round(Number(ev.precio ?? 0) * 100)
    const precioN = ev.precioNino != null ? Math.round(Number(ev.precioNino) * 100) : precioA
    const esperadoNeto = sumNeto(pedido.lineas.map(l => ({ precioNetoCent: l.categoria === 'nino' ? precioN : precioA })))
    const { totalConComisionCent } = tarifaInversa(esperadoNeto)
    if (esperadoNeto !== pedido.totalNetoCent || esperadoNeto !== Number(pi.metadata.totalNetoCent) || cobradoCent !== totalConComisionCent) {
      return revisar('importe-no-coincide', { cobradoCent, esperadoNeto, esperadoConComision: totalConComisionCent, pedidoNeto: pedido.totalNetoCent })
    }

    // Todas las inscripciones del pedido deben seguir existiendo y pertenecer a este pedido
    const insRefs = pedido.lineas.map(l => db.collection('inscripciones').doc(l.inscripcionId))
    const insSnaps = await tx.getAll(...insRefs)
    const perdidas = insSnaps.filter(s => !s.exists || s.data().pedidoId !== pedidoId).map(s => s.id)
    if (perdidas.length) return revisar('inscripciones-perdidas', { perdidas })

    const pagadoAt = FieldValue.serverTimestamp()
    // Resumen del pedido en CADA inscripción (justificante: "pagado por" + personas apuntadas) e
    // importes totales del pedido, para que las vistas clásicas ("pagó X €") y el recibo funcionen.
    const pedidoResumen = {
      pagadorNombre: pedido.pagadorNombre ?? null,
      asistentes: pedido.lineas.map(l => ({ nombre: l.asistenteNombre, tipo: l.tipo, categoria: l.categoria, precioNetoCent: l.precioNetoCent })),
      totalNetoCent: esperadoNeto, totalConComisionCent: cobradoCent,
    }
    insRefs.forEach(ref => tx.update(ref, {
      pagado: true, estadoPago: 'pagado', pagadoAt, stripePaymentId: pi.id,
      eventoTitulo: ev.titulo ?? '', pedidoResumen,
      totalNeto: round2(esperadoNeto / 100), totalConComision: round2(cobradoCent / 100), gastosGestion: round2((cobradoCent - esperadoNeto) / 100),
    }))
    notify = { uids: [pagadorUid, ...pedido.lineas.map(l => l.asistenteUid)], eventoTitulo: ev.titulo ?? '' }
    tx.update(pedidoRef, {
      estado: 'pagado', stripePaymentId: pi.id, pagadoAt,
      totalConComision: round2(cobradoCent / 100), totalNeto: round2(esperadoNeto / 100),
      gastosGestion: round2((cobradoCent - esperadoNeto) / 100),
    })
  })
  if (notify) await notifyPaid(db, notify.uids, notify.eventoTitulo, pi)
}

async function handleSucceeded(pi) {
  if (pi.metadata?.pedidoId) return handleGroupSucceeded(pi)
  const db = getFirestore(adminApp())
  const { eventId, userId } = pi.metadata ?? {}
  if (!eventId || !userId) {
    console.error('[stripe-webhook] PaymentIntent sin metadata eventId/userId', pi.id)
    return // 200: no es un pago de la app, no tiene sentido reintentar
  }

  const totalConComision = round2((pi.amount_received ?? pi.amount) / 100)
  const totalNeto        = round2(Number(pi.metadata.totalNeto))
  const gastosGestion    = round2(totalConComision - totalNeto)
  const personasPagadas  = Number(pi.metadata.adultCount) + Number(pi.metadata.childCount)

  const ref = db.collection('inscripciones').doc(`${userId}_${eventId}`)
  let notify = null

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const revisionRef = db.collection('pagosPendientesRevision').doc(pi.id)

    // Cobro sin inscripción (p. ej. el usuario la anuló durante el pago): revisión manual.
    if (!snap.exists) {
      tx.set(revisionRef, {
        motivo: 'sin-inscripcion', eventId, userId, stripePaymentId: pi.id,
        totalConComision, createdAt: FieldValue.serverTimestamp(),
      })
      return
    }

    const ins = snap.data()
    if (ins.pagado === true && ins.stripePaymentId === pi.id) return // reenvío: ya procesado

    // Lo cobrado debe cubrir a todas las personas inscritas.
    if (!Number.isFinite(personasPagadas) || personasPagadas !== (ins.totalPersonas ?? 1)) {
      tx.set(revisionRef, {
        motivo: 'personas-no-coinciden', eventId, userId, stripePaymentId: pi.id,
        totalConComision, personasPagadas, personasInscritas: ins.totalPersonas ?? 1,
        createdAt: FieldValue.serverTimestamp(),
      })
      return
    }

    // Verificación independiente del importe: se recalcula el precio desde la inscripción
    // REAL (quiénes van y sus edades en Firestore) y los precios actuales del evento, y debe
    // coincidir con lo cobrado. Cierra el caso "pago por A y apunto a B" o desglose manipulado.
    let esperadoCent = null, motivo = null
    try {
      const evSnap = await db.collection('eventos').doc(eventId).get()
      if (!evSnap.exists) throw new Error('evento inexistente')
      const ev = evSnap.data()
      const { adultCount, childCount, externalAdultCount, externalChildCount } =
        await computeBreakdown(db, userId, companionsFromInscription(ins))
      esperadoCent = netCents(adultCount, childCount, ev.precio, ev.precioNino != null ? ev.precioNino : ev.precio)
      if (adultCount + childCount !== (ins.totalPersonas ?? 1)) motivo = 'personas-no-coinciden'
      // Candado de externos: los que lleva la inscripción deben ser EXACTAMENTE los que se cobraron
      // al crear el PaymentIntent (nadie cuela invitados que no pasaron por el cobro).
      if (!motivo && (externalAdultCount !== Number(pi.metadata.externalAdultCount ?? 0)
                   || externalChildCount !== Number(pi.metadata.externalChildCount ?? 0))) {
        motivo = 'externos-no-coinciden'
      }
    } catch (err) {
      motivo = 'no-verificable: ' + err.message
    }
    const cobradoNetoCent = Math.round(totalNeto * 100)
    if (motivo || esperadoCent !== cobradoNetoCent) {
      tx.set(revisionRef, {
        motivo: motivo ?? 'importe-no-coincide', eventId, userId, stripePaymentId: pi.id,
        totalConComision, cobradoNetoCent, esperadoCent,
        createdAt: FieldValue.serverTimestamp(),
      })
      return
    }

    notify = { uids: [userId, ...(Array.isArray(ins.beneficiariosUids) ? ins.beneficiariosUids : [])], eventoTitulo: ins.eventoTitulo ?? '' }
    tx.update(ref, {
      pagado:           true,
      pagadoAt:         FieldValue.serverTimestamp(),
      stripePaymentId:  pi.id,
      totalNeto,
      totalConComision,
      gastosGestion,
      estadoPago:       FieldValue.delete(),
      // Invitados sin app (externos e hijos del censo) por los que el titular puede hacer check-in.
      // Los fija sólo el servidor, a partir de la inscripción ya verificada.
      checkInDelegadoIds: (Array.isArray(ins.beneficiarios) ? ins.beneficiarios : [])
        .filter(b => b?.tipo !== 'censo_app' && typeof b?.id === 'string')
        .map(b => b.id),
    })
  })
  if (notify) await notifyPaid(db, notify.uids, notify.eventoTitulo, pi)
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const secret = process.env.STRIPE_WEBHOOK_SECRET
  const sig    = req.headers['stripe-signature']
  if (!secret || !sig) return res.status(400).json({ error: 'Falta firma o secret' })

  let event
  try {
    const raw = await readRawBody(req)
    event = stripeClient().webhooks.constructEvent(raw, sig, secret)
  } catch (err) {
    console.error('[stripe-webhook] firma inválida:', err.message)
    return res.status(400).json({ error: 'Firma inválida' })
  }

  if (event.type === 'payment_intent.succeeded') {
    try {
      await handleSucceeded(event.data.object)
    } catch (err) {
      // 500 → Stripe reintenta automáticamente (hasta 3 días).
      console.error('[stripe-webhook] error procesando', event.id, err)
      return res.status(500).json({ error: 'Error procesando el evento' })
    }
  }

  return res.status(200).json({ received: true })
}
