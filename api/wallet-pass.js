// Pase oficial de Apple Wallet (.pkpass) del carnet digital de fallero.
//
//   POST /api/wallet-pass   (formulario con campo `idToken`, o cabecera Authorization: Bearer <ID token>)
//     → 200 application/vnd.apple.pkpass   (Safari en iOS abre la hoja nativa "Añadir a Wallet")
//   GET  /api/wallet-pass?check=1   (Authorization: Bearer …)  → 200 { ok:true } | 503 WALLET_NOT_CONFIGURED
//   POST /api/wallet-pass?ticket=1  (Authorization: Bearer …)  → { ticket }  código de UN SOLO USO, 5 min
//   GET  /api/wallet-pass?t=<ticket>                           → el .pkpass, sin cabeceras: es la URL que la app
//        nativa (Capacitor) abre en Safari, donde no existe la sesión del WebView.
//
// Variables de entorno (Vercel) — exactamente estas cinco:
//   APPLE_PASS_CERTIFICATES_BASE64   el .p12 del Pass Type ID (certificado + clave privada), en base64
//   APPLE_PASS_PASSWORD              la contraseña de ese .p12
//   APPLE_WWDR_BASE64                el intermedio Apple WWDR G4 (.cer, binario DER) en base64
//                                    (si se pega ya en PEM —o PEM en base64— también se acepta)
//   APPLE_TEAM_ID                    A6X3GU4X4L
//   APPLE_PASS_TYPE_ID               pass.es.fallajcb.carnet
//
// passkit-generator espera los tres certificados en PEM: aquí se convierte el .p12 (PKCS#12) a
// certificado + clave PEM y el WWDR de DER a PEM. El QR del pase es el pase permanente de la app:
// JCB-USER:<uid> (lo lee el escáner de Control de Accesos).

import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app'
import { getAuth }      from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { PKPass }       from 'passkit-generator'
import forge            from 'node-forge'
import { ageYears }     from './_lib/pricing.js'
import { WALLET_IMAGES } from './_lib/walletAssets.js'

const REQUIRED = ['APPLE_PASS_CERTIFICATES_BASE64', 'APPLE_PASS_PASSWORD', 'APPLE_WWDR_BASE64', 'APPLE_TEAM_ID', 'APPLE_PASS_TYPE_ID']
const clean = v => String(v ?? '').replace(/\s+/g, '')   // base64 pegado con saltos de línea / espacios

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

// .p12 (base64) → { signerCert, signerKey } en PEM. Se elige el certificado HOJA (el del Pass Type ID),
// no un intermedio que pudiera venir en la misma cadena del .p12.
export function pemFromP12(p12b64, password) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.decode64(clean(p12b64))), false, password ?? '')
  const certs = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? []).map(b => b.cert).filter(Boolean)
  const keyBag = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]
    ?? p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0]
  if (!certs.length || !keyBag?.key) throw new Error('El .p12 no contiene certificado y clave privada (expórtalo desde Acceso a Llaveros incluyendo la clave)')
  const leaf = certs.find(c => !c.getExtension('basicConstraints')?.cA) ?? certs[0]
  return { signerCert: forge.pki.certificateToPem(leaf), signerKey: forge.pki.privateKeyToPem(keyBag.key), leaf }
}

// WWDR → PEM. Acepta: .cer DER en base64 (lo normal) · PEM en base64 · PEM en claro.
export function wwdrToPem(value) {
  const raw = String(value ?? '').trim()
  if (raw.includes('-----BEGIN CERTIFICATE-----')) return raw
  const bytes = Buffer.from(clean(raw), 'base64')
  const text  = bytes.toString('utf8')
  if (text.includes('-----BEGIN CERTIFICATE-----')) return text.trim()
  // DER binario → PEM
  return forge.pki.certificateToPem(forge.pki.certificateFromAsn1(forge.asn1.fromDer(bytes.toString('binary'))))
}

// Ejercicio fallero: del 1 de abril al 31 de marzo (p. ej. dic-2026 → "2026-2027")
export function ejercicioFallero(now = new Date()) {
  const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1
  return `${y}-${y + 1}`
}

const DISTINTIVOS = {
  'BUN.COURE': "Bunyol de Coure", 'BUN.ARGENT': "Bunyol d'Argent", 'BUN.OR': "Bunyol d'Or",
  'BUN.FULLES': "Bunyol d'Or amb Fulles de Llorer", 'BUN.BRILLANTS': "Bunyol d'Or i Brillants amb Fulles de Llorer",
}
const distintivoLabel = raw => { const m = /^(\d{4})\s*-\s*(.+)$/.exec(String(raw ?? '').trim()); return m ? `${DISTINTIVOS[m[2].trim().toUpperCase()] ?? m[2]} (${m[1]})` : (raw ? String(raw) : null) }

// Construye el .pkpass firmado. Separado del handler para poder probarlo sin Firebase.
export function buildPass({ env, uid, fallero }) {
  const f = fallero ?? {}
  const nombre = `${f.nombre ?? ''} ${f.apellidos ?? ''}`.trim() || 'Fallero/a'
  const censo  = Number.isInteger(f.numeroCenso) ? String(f.numeroCenso).padStart(3, '0') : '—'
  const edad   = ageYears(f.fechaNacimiento)
  const categoria = f.rol === 'infantil' || (edad != null && edad <= 14) ? 'Infantil' : 'Adulto'
  const rol = f.rol === 'admin' ? 'Administración' : f.rol === 'directiva' ? 'Directiva' : null
  const dist = distintivoLabel(f.distintivo)
  const ejercicio = ejercicioFallero()

  const passJson = {
    formatVersion: 1,
    passTypeIdentifier: env.APPLE_PASS_TYPE_ID.trim(),
    teamIdentifier:     env.APPLE_TEAM_ID.trim(),
    serialNumber:       uid,
    organizationName:   'Falla Joaquín Costa · Burriana',
    description:        'Carnet de fallero · Falla Joaquín Costa',
    logoText:           'Falla Joaquín Costa',
    // Colores corporativos del carnet: fondo negro, texto blanco, etiquetas en dorado
    backgroundColor:    'rgb(15, 15, 15)',
    foregroundColor:    'rgb(255, 255, 255)',
    labelColor:         'rgb(212, 175, 55)',
    sharingProhibited:  true,
    barcodes: [{ format: 'PKBarcodeFormatQR', message: `JCB-USER:${uid}`, messageEncoding: 'iso-8859-1', altText: `Nº censo ${censo}` }],
    generic: {
      headerFields:    [{ key: 'censo', label: 'Nº CENSO', value: censo }],
      primaryFields:   [{ key: 'nombre', label: 'FALLERO/A', value: nombre }],
      secondaryFields: [
        { key: 'ejercicio', label: 'EJERCICIO', value: ejercicio },
        { key: 'categoria', label: 'CATEGORÍA', value: rol ? `${categoria} · ${rol}` : categoria },
      ],
      auxiliaryFields: dist ? [{ key: 'distintivo', label: 'DISTINTIVO', value: dist }] : [],
      backFields: [
        { key: 'uso', label: 'Uso', value: 'Enseña el QR en la puerta de los actos: es tu pase permanente y vale para todas tus entradas pagadas.' },
        { key: 'comision', label: 'Comisión', value: 'Falla Joaquín Costa · Burriana' },
        { key: 'id', label: 'Identificador', value: `JCB-USER:${uid}` },
      ],
    },
  }

  const { signerCert, signerKey } = pemFromP12(env.APPLE_PASS_CERTIFICATES_BASE64, env.APPLE_PASS_PASSWORD)
  const wwdr = wwdrToPem(env.APPLE_WWDR_BASE64)
  const pass = new PKPass(
    { 'pass.json': Buffer.from(JSON.stringify(passJson)), ...WALLET_IMAGES },   // icon(@2x,@3x) · logo(@2x) · thumbnail(@2x)
    { wwdr, signerCert, signerKey },
  )
  return pass.getAsBuffer()
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const db = getFirestore(adminApp())

  // ── 0. Canje de ticket de un solo uso (app nativa → Safari) ──
  if (req.method === 'GET' && typeof req.query?.t === 'string' && req.query.t) {
    const ref = db.collection('walletTickets').doc(req.query.t)
    let uid = null
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref)
      if (!s.exists) return
      if ((s.data().expiresAt ?? 0) > Date.now()) uid = s.data().uid
      tx.delete(ref)   // un solo uso, valga o no
    })
    if (!uid) return res.status(401).send('Este enlace ha caducado. Vuelve a la app y pulsa de nuevo «Añadir a Apple Wallet».')
    const fSnap = await db.collection('falleros').doc(uid).get()
    if (!fSnap.exists) return res.status(404).send('Perfil de fallero no encontrado')
    return sendPass(res, uid, fSnap.data())
  }

  // ── 1. Auth: cabecera Bearer, o campo `idToken` del formulario (navegación nativa de Safari) ──
  const bearer = req.headers.authorization
  const token = bearer?.startsWith('Bearer ') ? bearer.slice(7) : (typeof req.body?.idToken === 'string' ? req.body.idToken : null)
  if (!token) return res.status(401).json({ error: 'Sin token' })
  let decoded
  try { decoded = await getAuth(adminApp()).verifyIdToken(token) }
  catch { return res.status(401).json({ error: 'Sesión caducada. Vuelve a abrir la app e inténtalo de nuevo.' }) }

  // ── 2. ¿Wallet configurado? ──
  const missing = REQUIRED.filter(k => !process.env[k])
  if (missing.length) {
    return res.status(503).json({ code: 'WALLET_NOT_CONFIGURED', message: 'El pase oficial para Apple Wallet se activará próximamente.', missing })
  }
  if (req.query?.check) return res.status(200).json({ ok: true })
  if (req.method === 'POST' && req.query?.ticket) {
    const ref = db.collection('walletTickets').doc()
    await ref.set({ uid: decoded.uid, expiresAt: Date.now() + 5 * 60 * 1000, createdAt: FieldValue.serverTimestamp() })
    return res.status(200).json({ ticket: ref.id })
  }

  // ── 3. Datos del fallero ──
  const snap = await db.collection('falleros').doc(decoded.uid).get()
  if (!snap.exists) return res.status(404).json({ error: 'Perfil de fallero no encontrado' })
  return sendPass(res, decoded.uid, snap.data())
}

// ── Firma y entrega ──
function sendPass(res, uid, fallero) {
  if (REQUIRED.some(k => !process.env[k])) return res.status(503).json({ code: 'WALLET_NOT_CONFIGURED', message: 'El pase oficial para Apple Wallet se activará próximamente.' })
  try {
    const buf = buildPass({ env: process.env, uid, fallero })
    res.setHeader('Content-Type', 'application/vnd.apple.pkpass')
    res.setHeader('Content-Disposition', 'attachment; filename="carnet-jcb.pkpass"')
    res.setHeader('Content-Length', String(buf.length))
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).send(buf)
  } catch (err) {
    console.error('[wallet-pass]', err)
    return res.status(500).json({ code: 'WALLET_SIGN_ERROR', error: 'No se pudo generar el pase: ' + err.message })
  }
}
