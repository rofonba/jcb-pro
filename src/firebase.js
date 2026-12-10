import { initializeApp } from 'firebase/app'
import { getFirestore } from 'firebase/firestore'
import { getAuth, initializeAuth, setPersistence, browserLocalPersistence, indexedDBLocalPersistence } from 'firebase/auth'
import { Capacitor } from '@capacitor/core'
import { getStorage } from 'firebase/storage'
import { getMessaging } from 'firebase/messaging'

const firebaseConfig = {
  apiKey:            import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain:        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId:         import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             import.meta.env.VITE_FIREBASE_APP_ID,
}

const missing = Object.entries(firebaseConfig).filter(([, v]) => !v).map(([k]) => k)
if (missing.length) {
  console.error(
    '[firebase.js] ❌ FALTAN variables de entorno en Vercel:\n' +
    missing.map(k => `  · ${k}`).join('\n') +
    '\n→ Ve a Vercel → Project → Settings → Environment Variables y añádelas.'
  )
}

export const app     = initializeApp(firebaseConfig)
export const db      = getFirestore(app)
// App nativa (Capacitor, origen capacitor://localhost): getAuth() carga un iframe de autenticación
// por redirección que ahí no resuelve y deja la sesión colgada. Como sólo usamos email/contraseña,
// se inicializa sin ese resolver y con persistencia local explícita.
const isNative = Capacitor.isNativePlatform()
export const auth    = isNative
  ? initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] })
  : getAuth(app)
export const storage = getStorage(app)

// Force localStorage persistence so the auth session survives iPhone PWA restarts.
// Firebase defaults to IndexedDB which iOS evicts aggressively for home-screen apps,
// causing the login loop. localStorage is stable across PWA sessions on iOS Safari.
export const authReady = (isNative ? Promise.resolve() : setPersistence(auth, browserLocalPersistence))
  .catch(e => console.warn('[auth] setPersistence failed (non-fatal):', e))

let _messaging = null
try {
  if (typeof window !== 'undefined' && 'Notification' in window) {
    _messaging = getMessaging(app)
  }
} catch (_) { /* messaging no disponible en este entorno */ }
export const messaging = _messaging

