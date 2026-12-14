// Eliminar cuenta (App Store Guideline 5.1.1(v)): botón destructivo + modal de confirmación.
//
// Pasos:  confirmar (escribir ELIMINAR)  →  [contraseña, sólo si la sesión no es reciente]  →  borrado
//   1. /api/deleteAccount borra los datos personales en Firestore (exige inicio de sesión reciente).
//   2. deleteUser(auth.currentUser) elimina el acceso. Si Firebase pide `auth/requires-recent-login`,
//      se pide la contraseña, se reautentica y se reintenta solo.
//   3. Al desaparecer el usuario, la app vuelve sola a la pantalla de acceso, que muestra el aviso.
import { useState } from 'react'
import { deleteUser, reauthenticateWithCredential, EmailAuthProvider, signOut } from 'firebase/auth'
import { AlertTriangle, Loader2, Trash2, X } from 'lucide-react'
import { auth } from '../firebase'
import { apiUrl } from '../utils/api'

export const DELETED_FLAG = 'jcb_account_deleted'
const RED = '#DC2626'
const WORD = 'ELIMINAR'

const msgFor = err => {
  const c = err?.code ?? ''
  if (c === 'auth/wrong-password' || c === 'auth/invalid-credential' || c === 'auth/invalid-login-credentials') return 'La contraseña no es correcta.'
  if (c === 'auth/too-many-requests') return 'Demasiados intentos. Espera unos minutos y vuelve a probar.'
  if (c === 'auth/network-request-failed' || /Failed to fetch|NetworkError|Load failed/i.test(err?.message ?? '')) return 'Sin conexión. Comprueba tu red e inténtalo de nuevo.'
  return err?.message || 'No se pudo eliminar la cuenta. Inténtalo de nuevo.'
}

async function callApi(body = {}) {
  const user = auth.currentUser
  const res = await fetch(apiUrl('/api/deleteAccount'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken(true)}` },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.code = data.code ?? `http-${res.status}`; throw e }
  return data
}

export default function DeleteAccount({ email }) {
  const [open,  setOpen]  = useState(false)
  const [step,  setStep]  = useState('confirm')   // confirm | password
  const [typed, setTyped] = useState('')
  const [pass,  setPass]  = useState('')
  const [busy,  setBusy]  = useState(false)
  const [error, setError] = useState('')
  // ¿Los datos ya están borrados y sólo falta el acceso? (para no repetir el paso 1 tras reautenticar)
  const [dataDone, setDataDone] = useState(false)

  const close = () => { if (busy) return; setOpen(false); setStep('confirm'); setTyped(''); setPass(''); setError('') }

  const finish = async () => {
    try { sessionStorage.setItem(DELETED_FLAG, '1') } catch { /* sin almacenamiento: no hay aviso */ }
    // deleteUser ya cerró la sesión; si la borró el servidor, hay que cerrarla aquí
    if (auth.currentUser) await signOut(auth).catch(() => {})
  }

  // Borrado completo. `dataAlready` evita repetir el borrado de datos al reintentar tras reautenticar.
  const run = async (dataAlready = dataDone) => {
    setBusy(true); setError('')
    try {
      if (!dataAlready) { await callApi(); setDataDone(true) }
      try {
        await deleteUser(auth.currentUser)
      } catch (err) {
        if (err?.code === 'auth/requires-recent-login') { setStep('password'); setError(''); return }
        // Cualquier otro fallo: los datos ya no existen, así que el servidor remata el acceso
        await callApi({ finalize: true })
      }
      await finish()
    } catch (err) {
      if (err?.code === 'requires-recent-login') { setStep('password'); setError(''); return }
      setError(msgFor(err))
    } finally { setBusy(false) }
  }

  const reauthAndRun = async () => {
    if (!pass || busy) return
    setBusy(true); setError('')
    try {
      await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(auth.currentUser.email, pass))
    } catch (err) { setError(msgFor(err)); setBusy(false); return }
    await run()   // reintento automático, ya con sesión reciente
  }

  const input = { width: '100%', boxSizing: 'border-box', padding: '12px 14px', background: '#F9FAFB', border: '1.5px solid #E5E7EB', borderRadius: 12, fontSize: 15, color: '#111827', outline: 'none', fontFamily: 'inherit' }

  return (
    <>
      <button onClick={() => setOpen(true)}
        style={{ width: '100%', minHeight: 46, marginTop: 10, background: 'transparent', border: `1.5px solid ${RED}55`, borderRadius: 16, color: RED, fontSize: 13, fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
        <Trash2 size={14} /> Eliminar cuenta
      </button>

      {open && (
        <div onClick={close} role="dialog" aria-modal="true" aria-label="Eliminar cuenta"
          style={{ position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 20px' }}>
          <div onClick={e => e.stopPropagation()} style={{ width: '100%', maxWidth: 420, background: '#fff', borderRadius: 22, padding: '22px 20px 20px', boxShadow: '0 24px 70px rgba(0,0,0,0.35)' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 40, height: 40, borderRadius: 12, background: `${RED}14`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <AlertTriangle size={20} color={RED} />
                </div>
                <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, color: '#111827' }}>Eliminar cuenta</h3>
              </div>
              <button onClick={close} disabled={busy} aria-label="Cerrar" style={{ width: 34, height: 34, minHeight: 'auto', minWidth: 'auto', borderRadius: 10, border: 'none', background: '#F3F4F6', color: '#6B7280', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: busy ? 'not-allowed' : 'pointer' }}>
                <X size={16} />
              </button>
            </div>

            {step === 'confirm' ? (
              <>
                <p style={{ margin: '0 0 10px', fontSize: 14, lineHeight: 1.5, color: '#374151' }}>
                  Esta acción es <strong>irreversible</strong>. Se eliminarán de forma permanente tu perfil y tus datos de la app de la Falla JCB:
                </p>
                <ul style={{ margin: '0 0 10px', paddingLeft: 18, fontSize: 13, lineHeight: 1.55, color: '#4B5563' }}>
                  <li>Tu ficha, teléfono, fecha de nacimiento y carnet digital.</li>
                  <li>Tus vínculos familiares y los perfiles de hijos/as que sólo gestionas tú.</li>
                  <li>Tus inscripciones sin pagar, tus votos y tus notificaciones.</li>
                </ul>
                <p style={{ margin: '0 0 14px', fontSize: 12, lineHeight: 1.5, color: '#6B7280' }}>
                  Los justificantes de pagos ya realizados se conservan sin tu nombre por obligación contable. No se realizan devoluciones.
                </p>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#374151', marginBottom: 6 }}>
                  Escribe <span style={{ color: RED }}>{WORD}</span> para confirmar
                </label>
                <input value={typed} onChange={e => setTyped(e.target.value)} placeholder={WORD} autoCapitalize="characters" autoCorrect="off" spellCheck={false} disabled={busy} style={input} />
              </>
            ) : (
              <>
                <p style={{ margin: '0 0 12px', fontSize: 14, lineHeight: 1.5, color: '#374151' }}>
                  Por seguridad, confirma tu contraseña para terminar de eliminar la cuenta{email ? <> de <strong>{email}</strong></> : null}.
                </p>
                <input type="password" value={pass} onChange={e => setPass(e.target.value)} placeholder="Tu contraseña actual" autoComplete="current-password" autoFocus disabled={busy}
                  onKeyDown={e => { if (e.key === 'Enter') reauthAndRun() }} style={input} />
              </>
            )}

            {error && <p role="alert" style={{ margin: '10px 0 0', fontSize: 13, fontWeight: 600, color: RED }}>⚠️ {error}</p>}

            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button onClick={close} disabled={busy} style={{ flex: 1, minHeight: 48, background: '#F3F4F6', border: 'none', borderRadius: 12, color: '#374151', fontSize: 14, fontWeight: 700, cursor: busy ? 'not-allowed' : 'pointer' }}>Cancelar</button>
              {step === 'confirm' ? (
                <button onClick={() => run()} disabled={busy || typed.trim().toUpperCase() !== WORD}
                  style={{ flex: 1.4, minHeight: 48, background: busy || typed.trim().toUpperCase() !== WORD ? `${RED}55` : RED, border: 'none', borderRadius: 12, color: '#fff', fontSize: 14, fontWeight: 800, cursor: busy || typed.trim().toUpperCase() !== WORD ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
                  {busy ? <><Loader2 size={16} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> Eliminando…</> : 'Eliminar definitivamente'}
                </button>
              ) : (
                <button onClick={reauthAndRun} disabled={busy || !pass}
                  style={{ flex: 1.4, minHeight: 48, background: busy || !pass ? `${RED}55` : RED, border: 'none', borderRadius: 12, color: '#fff', fontSize: 14, fontWeight: 800, cursor: busy || !pass ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
                  {busy ? <><Loader2 size={16} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> Eliminando…</> : 'Confirmar y eliminar'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
