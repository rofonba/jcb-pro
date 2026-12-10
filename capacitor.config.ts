import type { CapacitorConfig } from '@capacitor/cli';

// App nativa de iOS (Capacitor): el build de Vite (dist/) va EMPAQUETADO dentro del binario y se
// sirve en local (capacitor://localhost). No se carga ninguna web remota (lo que pide la guía 4.2
// de App Store). Las funciones /api se llaman en producción (src/utils/api.js).
// Cada cambio de la web exige `npm run build && npx cap sync ios` y una nueva versión en App Store.
// Los enlaces a otros dominios los abre iOS fuera (Safari); el pase de Wallet se abre con Browser.
const config: CapacitorConfig = {
  appId: 'es.fallajcb.app',
  appName: 'Falla JCB',
  webDir: 'dist',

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
