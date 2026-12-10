// Base de la API. En la web las rutas son relativas (/api/…, mismo origen de Vercel). En la app
// nativa (Capacitor) la web va empaquetada en el binario y se sirve desde capacitor://localhost,
// así que las funciones serverless hay que llamarlas en el dominio de producción.
import { Capacitor } from '@capacitor/core'

export const API_ORIGIN = 'https://jcb-pro.vercel.app'
export const apiUrl = path => (Capacitor.isNativePlatform() ? API_ORIGIN : '') + path
