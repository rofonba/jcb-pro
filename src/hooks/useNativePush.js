// Notificaciones push en la APP NATIVA de iOS (Capacitor). En el navegador / PWA no hace nada:
// allí sigue funcionando el push web de usePushNotifications.js.
//
// Al entrar con sesión: pide permiso de notificaciones (una vez; iOS recuerda la respuesta),
// registra el dispositivo en APNs y guarda el token en la ficha del fallero:
//   falleros/{uid} = { apnsToken, apnsPlatform: 'ios', apnsTokenUpdatedAt }
// (junto al `fcmToken` del push web; es la colección donde viven las cuentas de la app).
import { useEffect } from 'react'
import { Capacitor } from '@capacitor/core'
import { PushNotifications } from '@capacitor/push-notifications'
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore'
import { db } from '../firebase'

export function useNativePush(uid) {
  useEffect(() => {
    if (!uid || !Capacitor.isNativePlatform()) return
    let alive = true
    const handles = []
    ;(async () => {
      try {
        handles.push(await PushNotifications.addListener('registration', async ({ value }) => {
          if (!alive || !value) return
          try {
            await updateDoc(doc(db, 'falleros', uid), {
              apnsToken: value, apnsPlatform: Capacitor.getPlatform(), apnsTokenUpdatedAt: serverTimestamp(),
            })
          } catch (err) { console.warn('[push nativo] no se pudo guardar el token:', err?.code ?? err?.message) }
        }))
        handles.push(await PushNotifications.addListener('registrationError', err => {
          console.warn('[push nativo] registro en APNs fallido:', err?.error ?? err)
        }))
        let perm = await PushNotifications.checkPermissions()
        if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await PushNotifications.requestPermissions()
        if (perm.receive === 'granted' && alive) await PushNotifications.register()
      } catch (err) {
        console.warn('[push nativo]', err?.message ?? err)
      }
    })()
    return () => { alive = false; handles.forEach(h => h?.remove?.()) }
  }, [uid])
}
