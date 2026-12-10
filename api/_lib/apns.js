// Envío de notificaciones push a la app nativa de iOS, directamente a APNs por HTTP/2
// (api.push.apple.com), firmando un JWT ES256 con la clave .p8 de la cuenta de Apple Developer.
//
// Variables de entorno (Vercel):
//   APNS_KEY_BASE64   el archivo AuthKey_XXXXXXXXXX.p8 en base64 (también se acepta el PEM en claro)
//   APNS_KEY_ID       el Key ID de esa clave (10 caracteres)
//   APNS_TEAM_ID      el Team ID de la cuenta (A6X3GU4X4L)
//   APNS_TOPIC        el bundle id de la app: es.fallajcb.app
//
// Si falta alguna, el envío a iOS se omite sin error (el push web sigue funcionando igual).
// El prefijo `_lib` evita que Vercel exponga este fichero como endpoint.

import http2 from 'node:http2'
import crypto from 'node:crypto'

const REQUIRED = ['APNS_KEY_BASE64', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC']
const HOST_PROD    = 'https://api.push.apple.com'
const HOST_SANDBOX = 'https://api.sandbox.push.apple.com'   // tokens de builds instaladas desde Xcode
// Motivos de APNs que significan "este token ya no sirve": se borra de Firestore
const STALE = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'])

export const apnsConfigured = (env = process.env) => REQUIRED.every(k => !!env[k])

const b64url = buf => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

// Clave .p8 → PEM (acepta base64 del archivo, o el PEM pegado tal cual)
export function apnsKeyPem(value) {
  const raw = String(value ?? '').trim()
  if (raw.includes('BEGIN PRIVATE KEY')) return raw.replace(/\\n/g, '\n')
  return Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8').trim()
}

// JWT de proveedor (ES256). Apple lo acepta durante 1 h; se reutiliza ~50 min por instancia.
let cached = null
export function apnsJwt(env = process.env, now = Date.now()) {
  if (cached && cached.kid === env.APNS_KEY_ID && now - cached.at < 50 * 60 * 1000) return cached.jwt
  const header  = b64url(JSON.stringify({ alg: 'ES256', kid: env.APNS_KEY_ID.trim() }))
  const payload = b64url(JSON.stringify({ iss: env.APNS_TEAM_ID.trim(), iat: Math.floor(now / 1000) }))
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key: apnsKeyPem(env.APNS_KEY_BASE64), dsaEncoding: 'ieee-p1363' })
  cached = { jwt: `${header}.${payload}.${b64url(sig)}`, at: now, kid: env.APNS_KEY_ID }
  return cached.jwt
}

export function apnsPayload(title, body) {
  return JSON.stringify({ aps: { alert: { title, body: body ?? '' }, sound: 'default' } })
}

// Una sesión HTTP/2 por host; cada token es un stream.
function sendOnSession(session, token, headers, payload) {
  return new Promise((resolve) => {
    const req = session.request({ ':method': 'POST', ':path': `/3/device/${token}`, ...headers })
    let status = 0, data = ''
    req.setEncoding('utf8')
    req.on('response', h => { status = Number(h[':status']) })
    req.on('data', c => { data += c })
    req.on('end', () => { let reason = null; try { reason = JSON.parse(data || '{}').reason ?? null } catch { /* sin cuerpo */ } resolve({ status, reason }) })
    req.on('error', err => resolve({ status: 0, reason: err.code ?? err.message }))
    req.setTimeout(10000, () => { req.close(http2.constants.NGHTTP2_CANCEL); resolve({ status: 0, reason: 'timeout' }) })
    req.end(payload)
  })
}

async function sendBatch(host, tokens, headers, payload) {
  const session = http2.connect(host)
  const failed = new Promise(resolve => session.on('error', err => resolve(err)))
  try {
    const results = await Promise.race([
      Promise.all(tokens.map(t => sendOnSession(session, t, headers, payload))),
      failed.then(err => tokens.map(() => ({ status: 0, reason: err.code ?? err.message }))),
    ])
    return results
  } finally { session.close() }
}

// Envía a todos los tokens. Devuelve { sent, failed, stale:Set<token>, errors:{motivo:n}, skipped }.
export async function sendApns(tokens, { title, body }, env = process.env) {
  const out = { sent: 0, failed: 0, stale: new Set(), errors: {}, skipped: false }
  const list = [...new Set(tokens.filter(t => typeof t === 'string' && /^[0-9a-fA-F]{32,}$/.test(t)))]
  if (!list.length) return out
  if (!apnsConfigured(env)) { out.skipped = true; return out }

  const headers = {
    authorization: `bearer ${apnsJwt(env)}`,
    'apns-topic': env.APNS_TOPIC.trim(), 'apns-push-type': 'alert', 'apns-priority': '10',
    'content-type': 'application/json',
  }
  const payload = apnsPayload(title, body)
  const first = await sendBatch(HOST_PROD, list, headers, payload)

  // Un token de una build de desarrollo (Xcode) sólo existe en el entorno sandbox: se reintenta allí
  const retry = list.filter((_, i) => first[i].status === 400 && first[i].reason === 'BadDeviceToken')
  const second = retry.length ? await sendBatch(HOST_SANDBOX, retry, headers, payload) : []
  const final = new Map(list.map((t, i) => [t, first[i]]))
  retry.forEach((t, i) => final.set(t, second[i]))

  for (const [t, r] of final) {
    if (r.status === 200) { out.sent++; continue }
    out.failed++
    const reason = r.reason ?? `http-${r.status}`
    out.errors[reason] = (out.errors[reason] ?? 0) + 1
    if (r.status === 410 || STALE.has(reason)) out.stale.add(t)
  }
  return out
}
