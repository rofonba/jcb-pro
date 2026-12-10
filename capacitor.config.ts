import type { CapacitorConfig } from '@capacitor/cli';

// App nativa de iOS (Capacitor): un WebView que carga la web de PRODUCCIÓN.
// Así cada deploy de Vercel llega a la app sin pasar por revisión de App Store; a cambio, la app
// necesita conexión y el binario sólo contiene la "cáscara" nativa (plugins, iconos, permisos).
const PROD_HOST = 'jcb-pro.vercel.app';

const config: CapacitorConfig = {
  appId: 'es.fallajcb.app',
  appName: 'Falla JCB',
  webDir: 'dist',   // copia local del build: sólo se usa si se quita `server.url`

  server: {
    url: `https://${PROD_HOST}`,
    cleartext: false,
    // Navegación INTERNA: sólo nuestro dominio se queda dentro del WebView. Cualquier otro enlace de
    // primer nivel (webs externas, mailto:, tel:…) lo abre iOS fuera, en Safari o en su app.
    // Stripe no necesita entrada aquí: el pago va embebido (Stripe Elements, en iframes), no navega.
    // El pase de Apple Wallet (.pkpass) se abre a propósito FUERA del WebView (ver QrPass.jsx):
    // WKWebView no sabe presentar la hoja de Wallet; Safari sí.
    allowNavigation: [PROD_HOST],
  },

  ios: {
    contentInset: 'never',            // la web ya gestiona las safe areas (env(safe-area-inset-*))
    preferredContentMode: 'mobile',
    backgroundColor: '#0d0d0d',
  },

  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      launchAutoHide: true,
      backgroundColor: '#ffffff',   // mismo fondo que la imagen de arranque (el logo necesita fondo claro)
      showSpinner: false,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
