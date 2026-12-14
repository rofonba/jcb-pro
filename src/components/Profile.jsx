import { useState, useEffect, useCallback, useMemo } from 'react'
import {
  collection, query, orderBy, getDocs, getDoc, where,
  doc, updateDoc, arrayUnion, arrayRemove, onSnapshot, writeBatch,
} from 'firebase/firestore'
import { db } from '../firebase'
import { isPendingPayment } from '../utils/inscripciones'
import { syncDirectorio } from '../utils/directorio'
import { formatDistintivo, nextBunyolFromDistintivo, calculateNextBunyol } from '../utils/distintivo'
import { useAuth } from '../contexts/AuthContext'
import { usePushNotifications } from '../hooks/usePushNotifications'
import { useFamilia } from '../hooks/useFamilia'
import { QRCodeSVG } from 'qrcode.react'
import QrPass from './QrPass'
import DeleteAccount from './DeleteAccount'
import { getCheckInState } from '../utils/checkIn'
import { useMisHijos, useMigrarHijosAntiguos, crearHijo, actualizarHijo, vincularHijo, compartirConFamilia, edadDe, esInfantil } from '../utils/hijos'
import { enviarNotificacionFCM } from '../services/fcmService'
import {
  Download, Users, ChevronRight, X, Loader2,
  Shield, Star, Flame, Plus, Trash2, Baby, Bell, Phone, Check, Zap,
  Pencil, Search, UserPlus, UserMinus,
} from 'lucide-react'

const GOLD  = '#D4AF37'
const RED   = '#CE1126'
const WHITE = '#FFFFFF'
const TEXT  = '#111827'
const TEXT2 = '#6B7280'
const MUTED = '#9CA3AF'
const BORDER = '#F3F4F6'
const BG    = '#F9FAFB'

// ─── Card primitive ───────────────────────────────────────────────────────────
function Card({ children, style = {} }) {
  return (
    <div style={{
      background: WHITE, borderRadius: 20, padding: '18px 20px',
      border: `1.5px solid ${BORDER}`, boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
      ...style,
    }}>
      {children}
    </div>
  )
}

function InfoRow({ label, value, last = false }) {
  return (
    <div style={{
      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      paddingBottom: last ? 0 : '0.65rem', marginBottom: last ? 0 : '0.65rem',
      borderBottom: last ? 'none' : `1px solid ${BORDER}`,
    }}>
      <span style={{ fontSize: 13, color: TEXT2 }}>{label}</span>
      <span style={{ fontSize: 13, color: TEXT, fontWeight: 600 }}>{value}</span>
    </div>
  )
}

function calcAge(fechaNacimiento) {
  if (!fechaNacimiento) return null
  const birth = new Date(fechaNacimiento)
  const today = new Date()
  let age = today.getFullYear() - birth.getFullYear()
  const m = today.getMonth() - birth.getMonth()
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--
  return age
}

// ─── Contact info (phone + birthdate, editable) ───────────────────────────────
function EditableRow({ label, displayValue, editValue, onEditStart, onSave, onCancel, saving, inputProps, last = false }) {
  const [editing, setEditing] = useState(false)
  const [val, setVal]         = useState(editValue)

  const handleEdit = () => { setVal(editValue); setEditing(true); onEditStart?.() }
  const handleSave = async () => { await onSave(val); setEditing(false) }
  const handleCancel = () => { setEditing(false); onCancel?.() }

  const { style: extraStyle, ...restInputProps } = inputProps ?? {}

  return (
    <div style={{
      paddingBottom: last ? 0 : '0.65rem', marginBottom: last ? 0 : '0.65rem',
      borderBottom: last ? 'none' : `1px solid ${BORDER}`,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 13, color: TEXT2 }}>{label}</span>
        {!editing ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 13, color: TEXT, fontWeight: 600 }}>{displayValue}</span>
            <button
              onClick={handleEdit}
              style={{ fontSize: 11, color: GOLD, background: `${GOLD}14`, border: `1px solid ${GOLD}30`, borderRadius: 8, padding: '3px 8px', cursor: 'pointer', minHeight: 'auto', fontWeight: 700 }}
            >
              ✏️
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              autoFocus value={val} onChange={e => setVal(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleSave(); if (e.key === 'Escape') handleCancel() }}
              style={{ padding: '6px 10px', background: BG, border: `1.5px solid ${GOLD}50`, borderRadius: 10, fontSize: 13, color: TEXT, outline: 'none', fontFamily: 'inherit', width: 120, ...extraStyle }}
              {...restInputProps}
            />
            <button onClick={handleSave} disabled={saving} style={{ background: GOLD, border: 'none', borderRadius: 8, padding: '6px 8px', cursor: saving ? 'not-allowed' : 'pointer', display: 'flex', minHeight: 'auto' }}>
              {saving ? <Loader2 size={13} color="white" style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : <Check size={13} color="white" strokeWidth={2.5} />}
            </button>
            <button onClick={handleCancel} style={{ background: BORDER, border: 'none', borderRadius: 8, padding: '6px 8px', cursor: 'pointer', display: 'flex', minHeight: 'auto' }}>
              <X size={13} color={MUTED} />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function fmtBirthDisplay(fecha) {
  if (!fecha) return null
  const d = new Date(fecha + 'T00:00:00')
  const fmt = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })
  const age = calcAge(fecha)
  return age != null ? `${fmt} · ${age} años` : fmt
}

function ContactSection({ fallero, userId, onUpdate }) {
  const [savingPhone,  setSavingPhone]  = useState(false)
  const [savingBirth,  setSavingBirth]  = useState(false)


  const savePhone = async (val) => {
    setSavingPhone(true)
    try {
      await updateDoc(doc(db, 'falleros', userId), { telefono: val.trim() })
      onUpdate({ telefono: val.trim() })
    } finally { setSavingPhone(false) }
  }

  const saveBirth = async (val) => {
    if (!val) return
    setSavingBirth(true)
    try {
      await updateDoc(doc(db, 'falleros', userId), { fechaNacimiento: val })
      await syncDirectorio(userId, { ...fallero, fechaNacimiento: val })
      onUpdate({ fechaNacimiento: val })
    } finally { setSavingBirth(false) }
  }

  const birthDisplay = fmtBirthDisplay(fallero?.fechaNacimiento)

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <Phone size={15} color={GOLD} />
        <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Contacto</span>
      </div>

      {/* Teléfono */}
      <EditableRow
        label="Teléfono"
        displayValue={
          fallero?.telefono
            ? <a href={`tel:${fallero.telefono}`} style={{ fontSize: 13, color: TEXT, fontWeight: 600, textDecoration: 'none' }}>{fallero.telefono}</a>
            : <span style={{ color: MUTED }}>Sin teléfono</span>
        }
        editValue={fallero?.telefono ?? ''}
        onSave={savePhone}
        saving={savingPhone}
        inputProps={{ type: 'tel', placeholder: '6XX XXX XXX', style: { width: 130 } }}
      />

      {/* Fecha de nacimiento (editable) */}
      <EditableRow
        label="Fecha de nacimiento"
        displayValue={birthDisplay ?? <span style={{ color: MUTED }}>Sin registrar</span>}
        editValue={fallero?.fechaNacimiento ?? ''}
        onSave={saveBirth}
        saving={savingBirth}
        inputProps={{ type: 'date', style: { width: 150 } }}
        last
      />
    </Card>
  )
}

// ─── Entradas vinculadas al QR (para el modal ampliado): mías o pagadas por otro, de hoy en adelante
function useMyQrEvents(uid, open) {
  const [events, setEvents] = useState([])
  // Entradas vinculadas (para el modal ampliado): mías o pagadas por otro, de hoy en adelante
  useEffect(() => {
    if (!open || !uid) return
    let alive = true
    ;(async () => {
      try {
        const col = collection(db, 'inscripciones')
        const snaps = await Promise.all([
          getDocs(query(col, where('asistenteUid', '==', uid))),
          getDocs(query(col, where('uid', '==', uid))),
          getDocs(query(col, where('beneficiariosUids', 'array-contains', uid))),
        ])
        const byId = new Map()
        for (const s of snaps) for (const d of s.docs) byId.set(d.id, { id: d.id, ...d.data() })
        const paid = [...byId.values()].filter(i => i.pagado === true && !i.esManual && i.eventId)
        const eventIds = [...new Set(paid.map(i => i.eventId))]
        const evs = await Promise.all(eventIds.map(id => getDoc(doc(db, 'eventos', id)).catch(() => null)))
        const evById = new Map(evs.filter(e => e?.exists()).map(e => [e.id, e.data()]))
        const start = new Date(); start.setHours(0, 0, 0, 0)
        const list = paid.map(i => {
          const ev = evById.get(i.eventId)
          const isPayer = i.modelo === 2 ? i.pagadorUid === uid : i.uid === uid
          return { id: i.id, titulo: ev?.titulo ?? i.eventoTitulo ?? 'Evento', fecha: ev?.fecha ?? null,
            entered: getCheckInState(i, uid).entered, pagadoPor: isPayer ? null : (i.pagadorNombre ?? i.nombre ?? null) }
        }).filter(e => { const d = e.fecha?.toDate ? e.fecha.toDate() : null; return !d || d.getTime() >= start.getTime() })
        if (alive) setEvents(list)
      } catch { if (alive) setEvents([]) }
    })()
    return () => { alive = false }
  }, [open, uid])
  return events
}

// ─── Carnet Digital (dark — es un carnet físico) ──────────────────────────────
function CarnetDigital({ uid, nombre, numeroCenso, distintivo, altaYear, rol, isLoading }) {
  const isAdmin   = rol === 'admin'
  // Mini-tarjeta QR (pase permanente JCB-USER:<uid>) integrada en el carnet; al tocar, modal ampliado
  const [qrOpen, setQrOpen] = useState(false)
  const qrEvents = useMyQrEvents(uid, qrOpen)
  // Nº del censo oficial de la falla (volcado desde el Excel). Sin número todavía → '---'
  const numDisplay = numeroCenso != null ? String(numeroCenso).padStart(3, '0') : '---'
  const dist = formatDistintivo(distintivo)
  // Gamificación: próxima recompensa por antigüedad. Fuente preferente: altaYear oficial del censo;
  // si no existe, se deduce del distintivo actual. null → ya tiene Brillants o no hay dato (se oculta).
  const nextBunyol = Number.isInteger(altaYear)
    ? calculateNextBunyol(altaYear)
    : nextBunyolFromDistintivo(distintivo)
  return (
    <div style={{
      borderRadius: 20, overflow: 'hidden',
      background: 'linear-gradient(145deg, #1a1a1a 0%, #0f0f0f 100%)',
      border: `1.5px solid rgba(212,175,55,0.35)`,
      boxShadow: '0 20px 60px rgba(0,0,0,0.15), 0 0 0 1px rgba(212,175,55,0.1)',
      marginBottom: 20, position: 'relative',
      animation: 'falla-fadeIn 0.4s ease-out',
    }}>
      {/* Header band */}
      <div style={{
        background: 'linear-gradient(90deg, #CE1126, #8a0a1a 40%, #D4AF37 100%)',
        padding: '0.75rem 1.25rem',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Flame size={16} color="white" strokeWidth={2} />
          <div>
            <div style={{ fontSize: '0.72rem', fontWeight: '800', color: 'white', letterSpacing: '0.12em', textTransform: 'uppercase' }}>
              Falla Joaquín Costa
            </div>
            <div style={{ fontSize: '0.55rem', color: 'rgba(255,255,255,0.7)', letterSpacing: '0.2em', textTransform: 'uppercase' }}>
              Burriana · Valencia
            </div>
          </div>
        </div>
        {isAdmin && (
          <div style={{
            background: 'rgba(255,255,255,0.2)', borderRadius: '6px', padding: '0.15rem 0.5rem',
            display: 'flex', alignItems: 'center', gap: '0.3rem',
          }}>
            <Shield size={10} color="white" fill="white" />
            <span style={{ fontSize: '0.58rem', fontWeight: '800', color: 'white', letterSpacing: '0.1em' }}>ADMIN</span>
          </div>
        )}
      </div>

      {/* Body: datos a la izquierda · mini-tarjeta QR a la derecha (baja de línea si no cabe) */}
      <div style={{ padding: '1.5rem 1.25rem', display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: '1rem 1.25rem' }}>
      <div style={{ flex: '1 1 180px', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1.25rem', marginBottom: '1.25rem' }}>
          <div style={{
            width: 64, height: 64, flexShrink: 0,
            background: 'linear-gradient(135deg, rgba(212,175,55,0.2), rgba(206,17,38,0.2))',
            border: `1.5px solid rgba(212,175,55,0.3)`, borderRadius: '50%',
            display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.6rem',
          }}>
            👤
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '0.65rem', color: 'rgba(255,255,255,0.4)', letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: '0.2rem' }}>
              Nº de Censo
            </div>
            <div style={{
              fontSize: '2.4rem', fontWeight: '900', lineHeight: 1, letterSpacing: '-0.02em',
              background: isLoading
                ? 'rgba(255,255,255,0.12)'
                : 'linear-gradient(180deg, #F5D06A 0%, #D4AF37 60%, #A07C1C 100%)',
              WebkitBackgroundClip: isLoading ? undefined : 'text',
              WebkitTextFillColor: isLoading ? 'transparent' : 'transparent',
              backgroundClip: isLoading ? undefined : 'text',
              borderRadius: isLoading ? 8 : 0,
              minWidth: isLoading ? 80 : undefined,
              minHeight: isLoading ? 38 : undefined,
              animation: isLoading ? 'falla-pulse 1.4s ease-in-out infinite' : undefined,
            }}>
              {isLoading ? ' ' : numDisplay}
            </div>
          </div>
        </div>

        <div style={{ borderTop: '1px solid rgba(255,255,255,0.07)', paddingTop: '1rem' }}>
          <div style={{
            fontSize: '1.05rem', fontWeight: '800', color: 'white', marginBottom: '0.4rem',
            ...(isLoading ? { background: 'rgba(255,255,255,0.1)', borderRadius: 6, color: 'transparent', minWidth: 120, animation: 'falla-pulse 1.4s ease-in-out infinite' } : {}),
          }}>{isLoading ? ' ' : nombre}</div>
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: '0.3rem',
            padding: '0.2rem 0.6rem',
            background: isAdmin ? 'rgba(212,175,55,0.15)' : 'rgba(255,255,255,0.07)',
            border: isAdmin ? '1px solid rgba(212,175,55,0.35)' : '1px solid rgba(255,255,255,0.1)',
            borderRadius: '100px',
          }}>
            {isAdmin
              ? <Shield size={10} color={GOLD} fill={GOLD} />
              : <Star size={10} color={GOLD} fill={GOLD} />}
            <span style={{ fontSize: '0.65rem', fontWeight: '700', color: isAdmin ? GOLD : 'rgba(255,255,255,0.6)', letterSpacing: '0.08em', textTransform: 'uppercase' }}>
              {isAdmin ? 'Administrador' : 'Fallero'}
            </span>
          </span>
          {/* Distintivo (recompensa) del censo */}
          {!isLoading && dist && (
            <div style={{ marginTop: '0.5rem' }}>
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                padding: '0.25rem 0.7rem',
                background: 'linear-gradient(135deg, rgba(212,175,55,0.22), rgba(212,175,55,0.08))',
                border: '1px solid rgba(212,175,55,0.55)',
                borderRadius: '100px',
                boxShadow: '0 0 12px rgba(212,175,55,0.15)',
              }}>
                <span style={{ fontSize: '0.75rem', lineHeight: 1 }}>🏅</span>
                <span style={{ fontSize: '0.65rem', fontWeight: '800', color: GOLD, letterSpacing: '0.04em' }}>
                  {dist.label}
                </span>
                {dist.year && (
                  <span style={{ fontSize: '0.6rem', fontWeight: '700', color: 'rgba(212,175,55,0.7)' }}>· {dist.year}</span>
                )}
              </span>
            </div>
          )}
          {/* Próximo Bunyol: logro BLOQUEADO (fuera del chip: también lo ven quienes aún no tienen
              distintivo pero sí altaYear). Inactivo pero legible sobre el fondo oscuro del carnet. */}
          {!isLoading && nextBunyol && (
            <div className="mt-2">
              <span
                className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-neutral-500/60 bg-neutral-500/10 px-2.5 py-1 text-[0.62rem] font-semibold tracking-wide text-neutral-400 opacity-90 grayscale"
                title={nextBunyol.overdue ? 'Según tu último distintivo ya te correspondería: consulta con la directiva' : undefined}
              >
                <span aria-hidden="true">🔒</span>
                <span>
                  Próximo: <span className="font-bold text-neutral-300">{nextBunyol.label}</span>
                  {!nextBunyol.overdue && <> en {nextBunyol.year}</>}
                </span>
              </span>
            </div>
          )}
        </div>
      </div>

        {/* Mini-tarjeta QR: blanco puro con margen para lectura rápida por cámara */}
        {uid && !isLoading && (
          <button type="button" onClick={() => setQrOpen(true)} aria-label="Ampliar pase QR"
            className="bg-white p-2.5 rounded-xl shadow-md"
            style={{ flex: '0 0 auto', alignSelf: 'center', margin: '0 auto', border: 'none', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
            <QRCodeSVG value={`JCB-USER:${uid}`} size={124} level="M" bgColor="#ffffff" fgColor="#000000" includeMargin={false} />
            <span style={{ fontSize: '0.55rem', fontWeight: 800, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#374151', whiteSpace: 'nowrap' }}>Pase QR · Toca para ampliar</span>
          </button>
        )}
      </div>

      {qrOpen && uid && (
        <QrPass uid={uid} nombre={nombre} rol={rol} numeroCenso={numeroCenso} events={qrEvents} onClose={() => setQrOpen(false)} />
      )}

      {/* Bottom strip */}
      <div style={{ height: '4px', background: 'linear-gradient(90deg, #CE1126, #D4AF37, #F5D06A, #D4AF37, #CE1126)' }} />

      {/* Shimmer */}
      <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'hidden', borderRadius: 20 }}>
        <div style={{
          position: 'absolute', top: 0, bottom: 0, width: '35%',
          background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.055), transparent)',
          animation: 'falla-cardShimmer 5s ease-in-out infinite',
        }} />
      </div>
    </div>
  )
}

// ─── 👶 Mis hijos/as: perfiles infantiles con ID permanente (users/{childId}) ──────────────
// Cada hijo/a es una entidad propia desde el alta: su ID no cambiará nunca y será el de su cuenta
// cuando la active, conservando historial y carnet. Ver src/utils/hijos.js.
function HijosSection({ fallero, userId, onUpdate }) {
  const { familiaUids } = useFamilia(userId, fallero?.familiaUids ?? [])
  const { hijos, deFamilia, loading } = useMisHijos(userId)
  // Los hijos guardados con el formato antiguo se convierten solos a perfiles con ID permanente
  useMigrarHijosAntiguos({ uid: userId, fallero, hijos, deFamilia, familiaUids, loading })
  // Mi familia actual debe poder verlos (para apuntarlos a eventos o vincularse como progenitor)
  const famKey = familiaUids.join(',')
  useEffect(() => { hijos.forEach(c => compartirConFamilia(c, familiaUids)) }, [hijos, famKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const cubiertas = new Set(hijos.flatMap(c => c.legacyKeys ?? []))
  const pendientesLegacy = (Array.isArray(fallero?.hijos) ? fallero.hijos : [])
    .map((h, i) => ({ key: `${userId}|h${i}`, nombre: typeof h === 'string' ? h : (h?.nombre ?? ''), fechaNacimiento: typeof h === 'object' ? (h?.fechaNacimiento ?? null) : null }))
    .filter(h => h.nombre && !cubiertas.has(h.key))

  const EMPTY = { nombre: '', fechaNacimiento: '', alergias: '' }
  const [form,    setForm]    = useState(null)      // alta: { nombre, fechaNacimiento, alergias }
  const [editing, setEditing] = useState(null)      // { id, nombre, fechaNacimiento, alergias }
  const [busy,    setBusy]    = useState(false)
  const [error,   setError]   = useState('')
  const [info,    setInfo]    = useState('')

  const run = async (fn) => {
    setBusy(true); setError(''); setInfo('')
    try { await fn() } catch (err) { setError(err?.message || 'No se pudo guardar.') } finally { setBusy(false) }
  }
  const add = () => run(async () => {
    const r = await crearHijo({ uid: userId, fallero, familiaUids, deFamilia, ...form })
    onUpdate({ hijos: r.hijos })
    setInfo(r.vinculado ? 'Ya estaba dado de alta por un familiar: lo hemos vinculado a tu perfil, con su mismo ID.' : 'Hijo/a añadido con su ID permanente.')
    setForm(null)
  })
  const save = () => run(async () => {
    const child = hijos.find(c => c.id === editing.id)
    const r = await actualizarHijo({ uid: userId, fallero, child, ...editing })
    onUpdate({ hijos: r.hijos })
    setEditing(null)
  })
  const link = (child) => run(async () => {
    await vincularHijo({ uid: userId, child })
    setInfo(`${child.nombre} vinculado a tu perfil, con su mismo ID.`)
  })

  const input = { padding: '10px 14px', background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 12, fontSize: 14, color: TEXT, outline: 'none', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' }
  const fields = (v, set) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <input value={v.nombre} onChange={e => set({ ...v, nombre: e.target.value })} placeholder="Nombre y apellidos" style={input} />
      <label style={{ fontSize: 11, fontWeight: 600, color: TEXT2 }}>Fecha de nacimiento (obligatoria)
        <input type="date" value={v.fechaNacimiento ?? ''} max={new Date().toISOString().slice(0, 10)} onChange={e => set({ ...v, fechaNacimiento: e.target.value })} style={{ ...input, marginTop: 4 }} />
      </label>
      <input value={v.alergias ?? ''} onChange={e => set({ ...v, alergias: e.target.value })} placeholder="Alergias / intolerancias (opcional)" style={input} />
    </div>
  )
  const actions = (onOk, okLabel, onCancel, ok) => (
    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
      <button type="button" onClick={onCancel} style={{ flex: 1, minHeight: 42, background: BORDER, color: MUTED, border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>Cancelar</button>
      <button type="button" onClick={onOk} disabled={busy || !ok}
        style={{ flex: 2, minHeight: 42, background: busy || !ok ? `${GOLD}50` : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, color: WHITE, border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: busy || !ok ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
        {busy ? <Loader2 size={14} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : okLabel}
      </button>
    </div>
  )
  const valid = v => v && v.nombre.trim().length >= 2 && !!v.fechaNacimiento

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Baby size={16} color={GOLD} />
          <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>👶 Mis hijos/as</span>
          {hijos.length > 0 && (
            <span style={{ background: `${GOLD}18`, color: GOLD, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, border: `1px solid ${GOLD}35` }}>{hijos.length}</span>
          )}
        </div>
        {!form && (
          <button onClick={() => { setForm(EMPTY); setEditing(null); setError(''); setInfo('') }}
            style={{ background: `${GOLD}14`, color: GOLD, border: `1.5px solid ${GOLD}40`, borderRadius: 10, padding: '6px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer', minHeight: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Plus size={13} /> Añadir hijo/a
          </button>
        )}
      </div>

      {info  && <p style={{ margin: '0 0 10px', fontSize: 12, fontWeight: 600, color: GREEN }}>✅ {info}</p>}
      {error && <p style={{ margin: '0 0 10px', fontSize: 12, fontWeight: 600, color: RED }}>⚠️ {error}</p>}
      {loading && <p style={{ margin: 0, fontSize: 12, color: MUTED }}>Cargando…</p>}

      {hijos.map(c => {
        const edad = edadDe(c.fechaNacimiento)
        const infantil = esInfantil(c)
        const isEd = editing?.id === c.id
        return (
          <div key={c.id} style={{ padding: '12px 0', borderTop: `1px solid ${BORDER}` }}>
            {isEd ? (
              <>
                {fields(editing, setEditing)}
                {actions(save, '💾 Guardar', () => setEditing(null), valid(editing))}
              </>
            ) : (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                <div style={{ width: 34, height: 34, flexShrink: 0, background: 'rgba(16,185,129,0.1)', borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 17 }}>{infantil ? '🧒' : '🧑'}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>{c.nombre}</span>
                    <span style={{ padding: '1px 7px', borderRadius: 20, fontSize: 9, fontWeight: 800, letterSpacing: '0.05em', color: infantil ? GREEN : GOLD, background: infantil ? 'rgba(16,185,129,0.1)' : `${GOLD}14`, border: `1px solid ${infantil ? 'rgba(16,185,129,0.3)' : `${GOLD}40`}` }}>
                      {infantil ? 'INFANTIL' : 'ADULTO'}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: TEXT2, marginTop: 2 }}>
                    {c.fechaNacimiento ? `${fmtBirthDisplay(c.fechaNacimiento) ?? c.fechaNacimiento}${edad != null ? ` · ${edad} años` : ''}` : '⚠️ Falta la fecha de nacimiento'}
                    {c.alergias ? ` · 🌾 ${c.alergias}` : ''}
                  </div>
                  <div style={{ fontSize: 10, color: MUTED, marginTop: 4, lineHeight: 1.4 }}>
                    🪪 ID permanente asignado · Conservará su historial y carnet cuando active su propia cuenta
                  </div>
                </div>
                <button onClick={() => { setEditing({ id: c.id, nombre: c.nombre ?? '', fechaNacimiento: c.fechaNacimiento ?? '', alergias: c.alergias ?? '' }); setForm(null); setError(''); setInfo('') }}
                  aria-label={`Editar a ${c.nombre}`}
                  style={{ background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 8, padding: 6, cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', display: 'flex', color: TEXT2 }}>
                  <Pencil size={13} />
                </button>
              </div>
            )}
          </div>
        )
      })}

      {/* Hijos del formato antiguo que aún no tienen perfil con ID (se convierten solos; mientras, no desaparecen) */}
      {pendientesLegacy.map(h => (
        <div key={h.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderTop: `1px solid ${BORDER}` }}>
          <div style={{ width: 34, height: 34, flexShrink: 0, background: BG, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 17 }}>🧒</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>{h.nombre}</div>
            <div style={{ fontSize: 11, color: MUTED }}>{h.fechaNacimiento ? (fmtBirthDisplay(h.fechaNacimiento) ?? h.fechaNacimiento) : 'Sin fecha de nacimiento'} · asignando ID permanente…</div>
          </div>
        </div>
      ))}

      {/* Hijos que ya dio de alta un familiar vinculado (p. ej. el otro progenitor): mismo ID, sin duplicar */}
      {deFamilia.map(c => (
        <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', marginTop: 8, background: `${GOLD}0d`, border: `1.5px dashed ${GOLD}55`, borderRadius: 12 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: TEXT }}>{c.nombre}</div>
            <div style={{ fontSize: 11, color: TEXT2 }}>Dado de alta por un familiar tuyo. ¿También es tu hijo/a?</div>
          </div>
          <button onClick={() => link(c)} disabled={busy}
            style={{ flexShrink: 0, background: GOLD, color: WHITE, border: 'none', borderRadius: 8, padding: '7px 11px', fontSize: 11, fontWeight: 700, cursor: busy ? 'not-allowed' : 'pointer', minHeight: 'auto' }}>
            Vincular
          </button>
        </div>
      ))}

      {form && (
        <div style={{ marginTop: hijos.length ? 12 : 0, paddingTop: hijos.length ? 12 : 0, borderTop: hijos.length ? `1px solid ${BORDER}` : 'none' }}>
          {fields(form, setForm)}
          {actions(add, '➕ Añadir', () => { setForm(null); setError('') }, valid(form))}
        </div>
      )}

      {!loading && hijos.length === 0 && deFamilia.length === 0 && pendientesLegacy.length === 0 && !form && (
        <p style={{ fontSize: 13, color: MUTED, margin: 0 }}>
          Añade a tus hijos/as para apuntarlos a los eventos. Aunque aún no estén en el censo, tendrán su propio ID desde hoy.
        </p>
      )}
    </Card>
  )
}

// ─── Vínculos familiares ──────────────────────────────────────────────────────
function normalizeSearch(str) {
  return (str ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

function FamiliaSection({ fallero, userId, onUpdate }) {
  const ownUids = fallero?.familiaUids ?? []
  // Familia = mis familiaUids ∪ quienes me han añadido (vínculo automático y bidireccional)
  const { familiaUids, members: familiaData, addedMeUids, loading: loadingFam } = useFamilia(userId, ownUids)
  const [showSearch,     setShowSearch]     = useState(false)
  const [fallerosList,   setFallerosList]   = useState([])
  const [search,         setSearch]         = useState('')
  const [linking,        setLinking]        = useState(false)
  const [unlinking,      setUnlinking]      = useState(null)
  const [linkError,      setLinkError]      = useState('')
  const [linkInfo,       setLinkInfo]       = useState('')  // mensaje verde post-vinculación

  const familiaKey = familiaUids.join(',')

  const openSearch = async () => {
    setShowSearch(true); setSearch(''); setLinkError(''); setLinkInfo('')
    if (fallerosList.length === 0) {
      try {
        // Buscador: `directorio` (copia reducida, legible por todos), nunca la colección `falleros`
        const snap = await getDocs(collection(db, 'directorio'))
        setFallerosList(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      } catch (err) {
        setLinkError(err?.message || 'No se pudo cargar el censo.')
      }
    }
  }

  const filtered = useMemo(() => {
    const key = normalizeSearch(search)
    return fallerosList
      .filter(f => f.id !== userId && !familiaUids.includes(f.id))
      .filter(f => !key || normalizeSearch(`${f.nombre ?? ''} ${f.apellidos ?? ''}`).includes(key))
      .slice(0, 20)
  }, [fallerosList, search, userId, familiaKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Vincular = añadirlo a MI familiaUids. Con eso basta: el otro me verá automáticamente
  // como familiar (consulta inversa), sin invitación ni aceptación.
  const linkFamiliar = async (targetId, targetData) => {
    setLinking(true); setLinkError(''); setLinkInfo('')
    try {
      await updateDoc(doc(db, 'falleros', userId), { familiaUids: arrayUnion(targetId) })
      onUpdate({ familiaUids: [...ownUids.filter(u => u !== targetId), targetId] })
      setLinkInfo(`Vinculado con ${targetData.nombre}.`)
      setShowSearch(false)
    } catch (err) {
      setLinkError('No se pudo guardar el vínculo. ' + (err?.message ?? ''))
    } finally {
      setLinking(false)
    }
  }

  // Desvincular rompe el vínculo por las DOS vías:
  //   · si está en mi lista → lo quito de mi familiaUids;
  //   · si él me añadió     → quito MI uid de su familiaUids (lo único que permiten las reglas).
  const unlinkFamiliar = async (targetId) => {
    setUnlinking(targetId); setLinkError(''); setLinkInfo('')
    try {
      if (ownUids.includes(targetId)) {
        await updateDoc(doc(db, 'falleros', userId), { familiaUids: arrayRemove(targetId) })
        onUpdate({ familiaUids: ownUids.filter(uid => uid !== targetId) })
      }
      if (addedMeUids.has(targetId)) {
        await updateDoc(doc(db, 'falleros', targetId), { familiaUids: arrayRemove(userId) })
      }
    } catch (err) {
      setLinkError('No se pudo desvincular. ' + (err?.message ?? ''))
    } finally {
      setUnlinking(null)
    }
  }

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: familiaData.length > 0 || showSearch ? 14 : 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Users size={16} color={GOLD} />
          <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Vínculos familiares</span>
          {familiaData.length > 0 && (
            <span style={{ background: `${GOLD}18`, color: GOLD, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, border: `1px solid ${GOLD}35` }}>
              {familiaData.length}
            </span>
          )}
        </div>
        {!showSearch && (
          <button onClick={openSearch} style={{ background: `${GOLD}14`, color: GOLD, border: `1.5px solid ${GOLD}40`, borderRadius: 10, padding: '6px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer', minHeight: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
            <UserPlus size={13} /> Vincular
          </button>
        )}
      </div>

      {loadingFam && <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>Cargando…</p>}

      {linkInfo && !showSearch && (
        <p style={{ fontSize: 12, color: GREEN, margin: '0 0 10px', fontWeight: 600, padding: '8px 10px', background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: 10 }}>
          ✅ {linkInfo}
        </p>
      )}

      {familiaData.map(m => (
        <div key={m.uid} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderTop: `1px solid ${BORDER}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 32, height: 32, background: 'rgba(99,102,241,0.1)', borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16 }}>👫</div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, color: TEXT }}>{m.nombre} {m.apellidos ?? ''}</div>
              <div style={{ fontSize: 11, color: GREEN, fontWeight: 600 }}>✅ Familiar activo</div>
            </div>
          </div>
          <button onClick={() => unlinkFamiliar(m.uid)} disabled={unlinking === m.uid} title="Desvincular"
            style={{ background: 'rgba(239,68,68,0.08)', color: '#EF4444', border: '1.5px solid rgba(239,68,68,0.2)', borderRadius: 8, padding: '6px', cursor: unlinking === m.uid ? 'not-allowed' : 'pointer', minHeight: 'auto', minWidth: 'auto', display: 'flex', alignItems: 'center' }}>
            {unlinking === m.uid
              ? <Loader2 size={13} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
              : <UserMinus size={13} />}
          </button>
        </div>
      ))}

      {linkError && !showSearch && <p style={{ fontSize: 12, color: RED, margin: '8px 0 0', fontWeight: 600 }}>⚠️ {linkError}</p>}

      {familiaData.length === 0 && !showSearch && !loadingFam && (
        <p style={{ fontSize: 13, color: MUTED, margin: '8px 0 0' }}>
          Vincula a tu pareja u otros adultos de tu familia para gestionar inscripciones juntos.
        </p>
      )}

      {showSearch && (
        <div style={{ marginTop: familiaData.length > 0 ? 4 : 0 }}>
          <div style={{ position: 'relative', marginBottom: 8 }}>
            <Search size={13} color={MUTED} style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }} />
            <input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar por nombre…" style={{ width: '100%', padding: '9px 14px 9px 32px', background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 11, fontSize: 13, color: TEXT, outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box' }} onFocus={e => e.target.style.borderColor = GOLD} onBlur={e => e.target.style.borderColor = BORDER} />
          </div>
          {linkError && <p style={{ fontSize: 12, color: RED, margin: '0 0 8px', fontWeight: 600 }}>⚠️ {linkError}</p>}
          <div style={{ maxHeight: 196, overflowY: 'auto', border: `1.5px solid ${BORDER}`, borderRadius: 11, background: WHITE, marginBottom: 8 }}>
            {filtered.length === 0 ? (
              <p style={{ textAlign: 'center', fontSize: 13, color: MUTED, padding: '14px' }}>
                {search.length < 1 ? 'Empieza a escribir un nombre' : 'Sin resultados'}
              </p>
            ) : filtered.map(f => (
              <button key={f.id} type="button" onClick={() => linkFamiliar(f.id, f)} disabled={linking}
                style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', borderBottom: `1px solid ${BORDER}`, padding: '9px 14px', cursor: linking ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontFamily: 'inherit' }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: TEXT }}>{f.nombre} {f.apellidos ?? ''}</div>
                  {f.numero && <div style={{ fontSize: 11, color: MUTED }}>Nº {f.numero}</div>}
                </div>
                {linking
                  ? <Loader2 size={14} color={GOLD} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
                  : <span style={{ fontSize: 11, color: GOLD, fontWeight: 700 }}>Vincular →</span>
                }
              </button>
            ))}
          </div>
          <button onClick={() => { setShowSearch(false); setLinkError('') }} style={{ width: '100%', background: BORDER, color: MUTED, border: 'none', borderRadius: 10, padding: '8px', fontSize: 12, fontWeight: 600, cursor: 'pointer', minHeight: 'auto' }}>
            Cancelar
          </button>
        </div>
      )}
    </Card>
  )
}

// ─── Notification Preferences ────────────────────────────────────────────────

const NOTIF_PREFS = [
  { key: 'recordatorioEventos',       emoji: '⏰', label: 'Recordatorio de eventos',        desc: '24h antes del acto' },
  { key: 'nuevosAvisos',              emoji: '📢', label: 'Nuevos avisos de la directiva',   desc: 'Cuando se publique un aviso' },
  { key: 'confirmacionInscripciones', emoji: '✅', label: 'Confirmación de inscripciones',   desc: 'Al apuntarte a un evento' },
]

function NotificationPreferences({ fallero, userId, onUpdate }) {
  const prefs = fallero?.notificaciones ?? {}
  const [saving, setSaving] = useState(null)
  const { permission, loading: pushLoading, error: pushError, tokenSaved, enableNotifications } = usePushNotifications(userId)

  const toggle = async (key) => {
    const newVal = !(prefs[key] ?? true)
    setSaving(key)
    try {
      await updateDoc(doc(db, 'falleros', userId), { [`notificaciones.${key}`]: newVal })
      onUpdate({ notificaciones: { ...prefs, [key]: newVal } })
    } finally {
      setSaving(null)
    }
  }

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <Bell size={15} color={GOLD} />
        <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Configuración de Avisos</span>
      </div>

      {NOTIF_PREFS.map((p, i) => {
        const isOn   = prefs[p.key] ?? true
        const isLast = i === NOTIF_PREFS.length - 1
        return (
          <div
            key={p.key}
            style={{
              display: 'flex', alignItems: 'center', gap: 12,
              paddingTop: 12, paddingBottom: isLast ? 0 : 12,
              borderTop: `1px solid ${BORDER}`,
            }}
          >
            <div style={{
              width: 36, height: 36, flexShrink: 0,
              background: BG, borderRadius: 10,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 17,
            }}>
              {p.emoji}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{ fontSize: 13, fontWeight: 600, color: TEXT, margin: '0 0 1px' }}>{p.label}</p>
              <p style={{ fontSize: 11, color: MUTED, margin: 0 }}>{p.desc}</p>
            </div>
            {/* Toggle pill */}
            <button
              onClick={() => toggle(p.key)}
              disabled={saving === p.key}
              style={{
                flexShrink: 0, width: 44, height: 24,
                background: isOn ? GOLD : '#D1D5DB',
                border: 'none', borderRadius: 12,
                cursor: saving === p.key ? 'not-allowed' : 'pointer',
                minHeight: 'auto', minWidth: 'auto',
                position: 'relative',
                transition: 'background 0.25s',
              }}
            >
              <div style={{
                position: 'absolute', top: 2,
                left: isOn ? 22 : 2,
                width: 20, height: 20,
                background: WHITE, borderRadius: '50%',
                boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                transition: 'left 0.25s',
              }} />
            </button>
          </div>
        )
      })}

      {/* Push permission button */}
      <div style={{ borderTop: `1px solid ${BORDER}`, marginTop: 14, paddingTop: 14 }}>
        {permission === 'unsupported' ? (
          <p style={{ fontSize: 11, color: MUTED, margin: 0 }}>
            Tu navegador no soporta notificaciones push.
          </p>
        ) : permission === 'denied' ? (
          <p style={{ fontSize: 11, color: RED, margin: 0 }}>
            🔕 Notificaciones bloqueadas. Actívalas en los ajustes del navegador.
          </p>
        ) : tokenSaved ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Check size={13} color={GREEN} strokeWidth={2.5} />
            <span style={{ fontSize: 12, color: GREEN, fontWeight: 600 }}>Notificaciones push activas</span>
          </div>
        ) : (
          <button
            onClick={enableNotifications}
            disabled={pushLoading}
            style={{
              width: '100%', minHeight: 42,
              background: pushLoading ? `${GOLD}40` : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`,
              border: 'none', borderRadius: 12,
              color: WHITE, fontSize: 13, fontWeight: 700,
              cursor: pushLoading ? 'not-allowed' : 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
              boxShadow: pushLoading ? 'none' : `0 4px 14px rgba(212,175,55,0.3)`,
            }}
          >
            {pushLoading
              ? <Loader2 size={15} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
              : <><Bell size={14} /> Activar notificaciones push</>}
          </button>
        )}
        {pushError && <p style={{ fontSize: 11, color: RED, margin: '6px 0 0' }}>{pushError}</p>}
      </div>
    </Card>
  )
}

// ─── Admin: Quick Actions (push notifications) ────────────────────────────────

const GREEN = '#10b981'

function AdminQuickActions() {
  const [sending, setSending] = useState(null)
  const [result,  setResult]  = useState(null)

  const send = useCallback(async (title, body) => {
    setSending(title); setResult(null)
    try {
      const res = await enviarNotificacionFCM(title, body)
      setResult(`✅ Enviado a ${res.sent} dispositivo${res.sent !== 1 ? 's' : ''}`)
    } catch (err) {
      setResult(`❌ ${err?.message || 'Error al enviar'}`)
    } finally { setSending(null) }
  }, [])

  const actions = [
    {
      id: 'comida',
      emoji: '🥘',
      label: '¡Comida lista!',
      title: '🥘 ¡A COMER!',
      body: 'La comida ya está servida en el casal. ¡Ven antes de que se enfríe!',
      color: '#f97316',
    },
    {
      id: 'reunion',
      emoji: '📋',
      label: 'Convocar reunión',
      title: '📋 Convocatoria de reunión',
      body: 'Hay una reunión en el casal. ¡Os esperamos!',
      color: '#6366f1',
    },
  ]

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <Zap size={15} color={RED} fill={`${RED}40`} />
        <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Acciones Rápidas</span>
        <span style={{ background: 'rgba(206,17,38,0.08)', color: RED, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, border: `1px solid rgba(206,17,38,0.22)` }}>
          PUSH
        </span>
      </div>
      <p style={{ fontSize: 12, color: MUTED, margin: '0 0 14px' }}>
        Envía una notificación push a todos los falleros con la app instalada.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {actions.map(a => (
          <button
            key={a.id}
            onClick={() => send(a.title, a.body)}
            disabled={!!sending}
            style={{
              width: '100%', minHeight: 52,
              background: sending === a.title ? `${a.color}30` : `${a.color}12`,
              border: `1.5px solid ${a.color}${sending === a.title ? '60' : '30'}`,
              borderRadius: 14, cursor: sending ? 'not-allowed' : 'pointer',
              display: 'flex', alignItems: 'center', gap: 12, padding: '0 16px',
              transition: 'all 0.15s',
            }}
            onMouseEnter={e => { if (!sending) e.currentTarget.style.background = `${a.color}22` }}
            onMouseLeave={e => { if (!sending) e.currentTarget.style.background = `${a.color}12` }}
          >
            <span style={{ fontSize: 24, flexShrink: 0 }}>{a.emoji}</span>
            <div style={{ flex: 1, textAlign: 'left' }}>
              <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: TEXT }}>{a.label}</p>
              <p style={{ margin: 0, fontSize: 11, color: MUTED }}>{a.body.slice(0, 48)}…</p>
            </div>
            {sending === a.title
              ? <Loader2 size={17} color={a.color} style={{ animation: 'falla-spin 0.8s linear infinite', flexShrink: 0 }} />
              : <Bell size={15} color={a.color} style={{ flexShrink: 0 }} />
            }
          </button>
        ))}
      </div>
      {result && (
        <p style={{ margin: '12px 0 0', fontSize: 12, fontWeight: 600, color: result.startsWith('✅') ? GREEN : RED, textAlign: 'center' }}>
          {result}
        </p>
      )}
    </Card>
  )
}

// ─── Admin: Modal lista de inscritos ─────────────────────────────────────────
function AttendeesModal({ event, onClose }) {
  const [attendees, setAttendees] = useState([])
  const [loading, setLoading]     = useState(true)

  useEffect(() => {
    const q = query(
      collection(db, 'inscripciones'),
      where('eventId', '==', event.id),
      orderBy('createdAt', 'asc'),
    )
    const unsub = onSnapshot(q, snap => {
      setAttendees(snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(a => !isPendingPayment(a)))
      setLoading(false)
    }, () => setLoading(false))
    return unsub
  }, [event.id])

  const totalPersonas = attendees.reduce((s, a) => s + (a.totalPersonas ?? 1), 0)

  const formatFecha = ts => {
    if (!ts) return ''
    const d = ts.toDate ? ts.toDate() : new Date(ts)
    return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' })
  }

  const acompNames = a => {
    const adultos = (a.acompañantesAdultos ?? []).map(x => x.nombre).filter(Boolean)
    const ninos   = (a.acompañantesNinos   ?? []).map(x => x.nombre).filter(Boolean)
    return [...adultos, ...ninos].join(', ') || '—'
  }

  const handleDownload = () => {
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
    const header = ['Nº Orden', 'Nombre', 'Acomp. adultos', 'Acomp. niños', 'Total personas', 'Nota', 'Alergias', 'Teléfono', 'Fecha inscripción', 'Delegación']
    const rows = attendees.map(a => [
      a.numeroOrden ?? '',
      a.nombre ?? '',
      (a.acompañantesAdultos ?? []).map(x => x.tipoRegistro ? `${x.nombre} [${x.tipoRegistro}]` : x.nombre).join(' | '),
      (a.acompañantesNinos   ?? []).map(x => x.tipoRegistro ? `${x.nombre} [${x.tipoRegistro}]` : x.nombre).join(' | '),
      a.totalPersonas ?? 1,
      a.nota      ?? '',
      a.alergias  ?? '',
      a.telefono  ?? '',
      formatFecha(a.createdAt),
      event.delegacion ?? 'General',
    ])
    const csv = [header, ...rows].map(r => r.map(esc).join(';')).join('\r\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `inscritos-${event.titulo.replace(/[^a-zA-Z0-9]/g, '-')}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
      onClick={onClose}
    >
      <div
        style={{ width: '100%', maxWidth: '520px', background: WHITE, borderRadius: '24px 24px 0 0', padding: `1.25rem 1.25rem calc(1.25rem + env(safe-area-inset-bottom))`, animation: 'falla-slideUp 0.25s ease-out', maxHeight: '88dvh', display: 'flex', flexDirection: 'column', boxShadow: '0 -4px 40px rgba(0,0,0,0.18)' }}
        onClick={e => e.stopPropagation()}
      >
        {/* Handle */}
        <div style={{ width: 40, height: 4, background: BORDER, borderRadius: 2, margin: '0 auto 1rem' }} />

        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '1rem', flexShrink: 0 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: '800', color: TEXT }}>{event.titulo}</h3>
            <p style={{ margin: '0.25rem 0 0', fontSize: '0.78rem', color: TEXT2 }}>
              {loading ? '…' : `${attendees.length} inscripción${attendees.length !== 1 ? 'es' : ''} · ${totalPersonas} persona${totalPersonas !== 1 ? 's' : ''} en total`}
            </p>
          </div>
          <button onClick={onClose} style={{ background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 10, padding: '0.45rem', color: MUTED, display: 'flex', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', flexShrink: 0 }}>
            <X size={17} />
          </button>
        </div>

        {/* Table */}
        <div style={{ flex: 1, overflowY: 'auto', marginBottom: '0.875rem', borderRadius: 14, border: `1.5px solid ${BORDER}`, overflow: 'hidden' }}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: '2.5rem 0' }}>
              <Loader2 size={22} color={GOLD} style={{ animation: 'falla-spin 0.8s linear infinite', display: 'inline-block' }} />
            </div>
          ) : attendees.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '2.5rem 1rem', color: MUTED, fontSize: '0.85rem' }}>
              Nadie apuntado todavía
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
              <thead>
                <tr style={{ background: BG, borderBottom: `1.5px solid ${BORDER}` }}>
                  {['Nº', 'Nombre', 'Acompañantes', 'Total'].map(h => (
                    <th key={h} style={{ padding: '9px 10px', textAlign: 'left', fontWeight: 700, color: TEXT2, fontSize: '0.72rem', letterSpacing: '0.03em', whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {attendees.map((a, i) => (
                  <tr key={a.id} style={{ borderBottom: i < attendees.length - 1 ? `1px solid ${BORDER}` : 'none', background: i % 2 === 0 ? WHITE : BG }}>
                    <td style={{ padding: '9px 10px', color: MUTED, fontWeight: 600, whiteSpace: 'nowrap' }}>{a.numeroOrden ?? i + 1}</td>
                    <td style={{ padding: '9px 10px', fontWeight: 600, color: TEXT, minWidth: 100 }}>
                      {a.nombre}
                      {a.nota && <div style={{ fontSize: '0.68rem', color: MUTED, fontWeight: 400, marginTop: 1 }}>{a.nota}</div>}
                    </td>
                    <td style={{ padding: '9px 10px', color: TEXT2, maxWidth: 140, wordBreak: 'break-word' }}>
                      {(a.acompañantes ?? 0) === 0 ? <span style={{ color: MUTED }}>—</span> : acompNames(a)}
                    </td>
                    <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>
                      <span style={{ background: `${GOLD}18`, color: GOLD, fontWeight: 700, fontSize: '0.75rem', padding: '2px 8px', borderRadius: 20, border: `1px solid ${GOLD}30` }}>
                        {a.totalPersonas ?? 1}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ background: `${GOLD}08`, borderTop: `1.5px solid ${BORDER}` }}>
                  <td colSpan={3} style={{ padding: '8px 10px', fontWeight: 700, color: TEXT, fontSize: '0.78rem' }}>Total personas</td>
                  <td style={{ padding: '8px 10px' }}>
                    <span style={{ background: GOLD, color: WHITE, fontWeight: 700, fontSize: '0.78rem', padding: '2px 9px', borderRadius: 20 }}>{totalPersonas}</span>
                  </td>
                </tr>
              </tfoot>
            </table>
          )}
        </div>

        {/* CSV button */}
        {!loading && attendees.length > 0 && (
          <button
            onClick={handleDownload}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem',
              width: '100%', minHeight: '50px', flexShrink: 0,
              background: `linear-gradient(135deg, ${GOLD}, #8a6f1a)`,
              border: 'none', borderRadius: '14px',
              color: WHITE, fontSize: '0.9rem', fontWeight: '700',
              cursor: 'pointer', boxShadow: `0 4px 18px ${GOLD}40`,
            }}
          >
            <Download size={17} />
            📥 Descargar CSV
          </button>
        )}
      </div>
    </div>
  )
}

// ─── Admin: vinculación manual con el censo oficial ───────────────────────────
// Para los casos que el cruce automático (scripts/syncCenso.js) no resuelve: variantes de nombre,
// apellidos distintos, etc. Sólo ADMIN (las reglas permiten a admin editar numeroCenso/distintivo/altaYear).
// Si el censo está subido a Firestore (--upload-censo), se puede buscar la fila y vincularla con un toque.
function CensoAdminCard() {
  const [open,    setOpen]    = useState(false)
  const [users,   setUsers]   = useState(null)   // todos los falleros (admin los lee)
  const [censo,   setCenso]   = useState(null)   // censo/{nº} (si está subido)
  const [search,  setSearch]  = useState('')
  const [sel,     setSel]     = useState(null)
  const [form,    setForm]    = useState({ numeroCenso: '', distintivo: '', altaYear: '' })
  const [censoQ,  setCensoQ]  = useState('')
  const [saving,  setSaving]  = useState(false)
  const [msg,     setMsg]     = useState('')

  const load = async () => {
    setOpen(true)
    if (users) return
    try {
      const [u, c] = await Promise.all([
        getDocs(collection(db, 'falleros')),
        getDocs(collection(db, 'censo')).catch(() => null),
      ])
      setUsers(u.docs.map(d => ({ id: d.id, ...d.data() })))
      setCenso(c ? c.docs.map(d => ({ id: d.id, ...d.data() })) : [])
    } catch (e) { setMsg('❌ ' + (e?.message || 'No se pudo cargar la lista de falleros')) }
  }

  const filtered = useMemo(() => {
    const k = normalizeSearch(search)
    if (!users || k.length < 2) return []
    return users.filter(f => normalizeSearch(`${f.nombre ?? ''} ${f.apellidos ?? ''} ${f.email ?? ''}`).includes(k)).slice(0, 8)
  }, [users, search])

  const censoHits = useMemo(() => {
    const k = normalizeSearch(censoQ)
    if (!censo || k.length < 2) return []
    return censo.filter(c => normalizeSearch(`${c.nombre ?? ''} ${c.apellidos ?? ''} ${c.numeroCenso ?? ''}`).includes(k)).slice(0, 6)
  }, [censo, censoQ])

  const pick = f => {
    setSel(f); setMsg('')
    setForm({ numeroCenso: f.numeroCenso ?? '', distintivo: f.distintivo ?? '', altaYear: f.altaYear ?? '' })
    setCensoQ((f.apellidos ?? '').trim())
  }
  const link = c => { setForm({ numeroCenso: c.numeroCenso ?? '', distintivo: c.distintivo ?? '', altaYear: c.altaYear ?? '' }); setMsg('') }

  const save = async () => {
    if (!sel || saving) return
    const numeroCenso = form.numeroCenso === '' ? null : Number(form.numeroCenso)
    const altaYear    = form.altaYear    === '' ? null : Number(form.altaYear)
    if ((numeroCenso != null && !(Number.isInteger(numeroCenso) && numeroCenso > 0)) ||
        (altaYear != null && !(Number.isInteger(altaYear) && altaYear >= 1900 && altaYear <= new Date().getFullYear()))) {
      setMsg('❌ Nº de censo o año de alta no válido'); return
    }
    setSaving(true); setMsg('')
    try {
      const patch = { numeroCenso, distintivo: String(form.distintivo).trim() || null, altaYear }
      await updateDoc(doc(db, 'falleros', sel.id), patch)
      setUsers(u => u.map(f => f.id === sel.id ? { ...f, ...patch } : f))
      setSel(s => ({ ...s, ...patch }))
      setMsg('✅ Guardado. El fallero lo verá en su carnet al recargar.')
    } catch (e) { setMsg('❌ ' + (e?.message || 'Error al guardar')) }
    finally { setSaving(false) }
  }

  const input = { width: '100%', padding: '9px 12px', background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 10, fontSize: 13, color: TEXT, outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box' }
  const dist = sel ? formatDistintivo(form.distintivo) : null

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: open ? 12 : 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Shield size={15} color={GOLD} fill={`${GOLD}40`} />
          <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Censo oficial · vincular a mano</span>
        </div>
        {!open && (
          <button onClick={load} style={{ background: `${GOLD}14`, color: GOLD, border: `1.5px solid ${GOLD}40`, borderRadius: 10, padding: '6px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer', minHeight: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Search size={13} /> Abrir
          </button>
        )}
      </div>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, fontSize: 11, color: TEXT2, lineHeight: 1.45 }}>
            Para quien el cruce automático no encuentra (Ferran / Fernando, apellidos distintos…). Busca al fallero, rellena o vincula su fila del censo y guarda.
          </p>
          {users == null && !msg && <p style={{ margin: 0, fontSize: 12, color: MUTED }}>Cargando falleros…</p>}
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar fallero por nombre o email…" style={input} />
          {filtered.map(f => (
            <button key={f.id} type="button" onClick={() => pick(f)}
              style={{ textAlign: 'left', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 12px', background: sel?.id === f.id ? `${GOLD}14` : WHITE, border: `1.5px solid ${sel?.id === f.id ? GOLD : BORDER}`, borderRadius: 10, cursor: 'pointer', minHeight: 'auto', fontFamily: 'inherit' }}>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: TEXT }}>{f.nombre} {f.apellidos ?? ''}</span>
                <span style={{ display: 'block', fontSize: 11, color: MUTED }}>{f.email}</span>
              </span>
              <span style={{ fontSize: 11, fontWeight: 700, color: f.numeroCenso != null ? GREEN : MUTED, flexShrink: 0 }}>
                {f.numeroCenso != null ? `Nº ${String(f.numeroCenso).padStart(3, '0')}` : 'sin censo'}
              </span>
            </button>
          ))}

          {sel && (
            <div style={{ padding: '12px', background: BG, border: `1.5px solid ${GOLD}40`, borderRadius: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p style={{ margin: 0, fontSize: 12, fontWeight: 700, color: GOLD }}>{sel.nombre} {sel.apellidos ?? ''}</p>

              {censo && censo.length > 0 ? (
                <>
                  <input value={censoQ} onChange={e => setCensoQ(e.target.value)} placeholder="Buscar en el censo oficial (apellidos, nombre o nº)…" style={{ ...input, background: WHITE }} />
                  {censoHits.map(c => (
                    <button key={c.id} type="button" onClick={() => link(c)}
                      style={{ textAlign: 'left', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 9, cursor: 'pointer', minHeight: 'auto', fontFamily: 'inherit' }}>
                      <span style={{ fontSize: 12, color: TEXT }}>
                        <strong>Nº {c.numeroCenso}</strong> · {c.nombre} {c.apellidos}{c.distintivo ? <span style={{ color: MUTED }}> · {c.distintivo}</span> : null}
                      </span>
                      <span style={{ fontSize: 11, color: GOLD, fontWeight: 700, flexShrink: 0 }}>Vincular →</span>
                    </button>
                  ))}
                </>
              ) : censo && (
                <p style={{ margin: 0, fontSize: 11, color: MUTED }}>
                  El censo no está subido a Firestore: rellena los campos a mano (o ejecuta <code>node scripts/syncCenso.js --upload-censo</code>).
                </p>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <p style={{ margin: '0 0 4px', fontSize: 11, fontWeight: 600, color: TEXT2 }}>Nº de censo</p>
                  <input type="number" min="1" value={form.numeroCenso} onChange={e => setForm(f => ({ ...f, numeroCenso: e.target.value }))} placeholder="—" style={{ ...input, background: WHITE }} />
                </div>
                <div>
                  <p style={{ margin: '0 0 4px', fontSize: 11, fontWeight: 600, color: TEXT2 }}>Año de alta</p>
                  <input type="number" min="1900" max={new Date().getFullYear()} value={form.altaYear} onChange={e => setForm(f => ({ ...f, altaYear: e.target.value }))} placeholder="—" style={{ ...input, background: WHITE }} />
                </div>
              </div>
              <div>
                <p style={{ margin: '0 0 4px', fontSize: 11, fontWeight: 600, color: TEXT2 }}>Distintivo (formato del censo: <code>2024-BUN.OR</code>)</p>
                <input value={form.distintivo} onChange={e => setForm(f => ({ ...f, distintivo: e.target.value }))} placeholder="Vacío = sin distintivo" style={{ ...input, background: WHITE }} />
                {dist && <p style={{ margin: '4px 0 0', fontSize: 11, color: GOLD }}>🏅 {dist.label}{dist.year ? ` · ${dist.year}` : ''}</p>}
              </div>
              {msg && <p style={{ margin: 0, fontSize: 12, fontWeight: 600, color: msg.startsWith('✅') ? GREEN : RED }}>{msg}</p>}
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" onClick={() => { setSel(null); setMsg('') }} style={{ flex: 1, minHeight: 40, background: BORDER, color: MUTED, border: 'none', borderRadius: 10, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Cerrar</button>
                <button type="button" onClick={save} disabled={saving} style={{ flex: 2, minHeight: 40, background: saving ? `${GOLD}50` : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, color: WHITE, border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: saving ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                  {saving ? <Loader2 size={14} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : <><Check size={14} /> Guardar en su ficha</>}
                </button>
              </div>
            </div>
          )}
          {msg && !sel && <p style={{ margin: 0, fontSize: 12, color: RED }}>{msg}</p>}
        </div>
      )}
    </Card>
  )
}

// ─── Panel de Admin ───────────────────────────────────────────────────────────
function AdminPanel() {
  const [events, setEvents]          = useState([])
  const [loading, setLoading]        = useState(true)
  const [selectedEvent, setSelected] = useState(null)
  const [inscCountMap, setInscCountMap] = useState({})
  const [search,   setSearch]   = useState('')
  const [showPast, setShowPast] = useState(false)
  const [startOfToday] = useState(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() })

  useEffect(() => {
    // Sin orderBy en la consulta: así no se pierden los eventos que no tengan fecha (se ordena aquí)
    getDocs(collection(db, 'eventos'))
      .then(snap => setEvents(snap.docs.map(d => ({ id: d.id, ...d.data() }))))
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'inscripciones'), snap => {
      const map = {}
      snap.forEach(d => {
        if (isPendingPayment(d.data())) return
        const { eventId, totalPersonas = 1 } = d.data()
        if (eventId) map[eventId] = (map[eventId] ?? 0) + totalPersonas
      })
      setInscCountMap(map)
    })
    return unsub
  }, [])

  // Próximos (hoy 00:00 en adelante, o sin fecha) ↑ cronológico · Pasados ↓ del más reciente al más antiguo
  const { proximos, pasados } = useMemo(() => {
    const ms = ev => { const d = ev.fecha?.toDate ? ev.fecha.toDate() : ev.fecha ? new Date(ev.fecha) : null; return d && !isNaN(d) ? d.getTime() : null }
    const k = normalizeSearch(search)
    const list = events.map(ev => ({ ...ev, _ms: ms(ev) })).filter(ev => !k || normalizeSearch(ev.titulo ?? '').includes(k))
    return {
      proximos: list.filter(ev => ev._ms == null || ev._ms >= startOfToday).sort((a, b) => (a._ms ?? Infinity) - (b._ms ?? Infinity)),
      pasados:  list.filter(ev => ev._ms != null && ev._ms < startOfToday).sort((a, b) => b._ms - a._ms),
    }
  }, [events, search, startOfToday])
  const buscando = search.trim().length > 0
  const pastOpen = showPast || (buscando && pasados.length > 0)   // con texto, los pasados con resultados se despliegan solos
  const fmtFecha = ms => ms == null ? 'Sin fecha' : new Date(ms).toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

  const renderEvento = (ev, past = false) => (
    <button
      key={ev.id}
      onClick={() => setSelected(ev)}
      style={{
        width: '100%', textAlign: 'left',
        background: BG, border: `1.5px solid ${BORDER}`,
        borderRadius: 14, padding: '12px 14px',
        cursor: 'pointer', minHeight: 'auto',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem',
        transition: 'border-color 0.15s', opacity: past ? 0.85 : 1,
      }}
      onMouseEnter={e => e.currentTarget.style.borderColor = `${GOLD}60`}
      onMouseLeave={e => e.currentTarget.style.borderColor = BORDER}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: TEXT, marginBottom: 2, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{ev.titulo}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <Users size={11} color={GOLD} />
          <span style={{ fontSize: 11, color: GOLD, fontWeight: 600 }}>{inscCountMap[ev.id] ?? 0} inscritos</span>
          <span style={{ fontSize: 11, color: MUTED, textTransform: 'capitalize' }}>· {fmtFecha(ev._ms)}</span>
          <span style={{ fontSize: 11, color: MUTED }}>· Ver lista y CSV</span>
        </div>
      </div>
      <ChevronRight size={15} color={MUTED} />
    </button>
  )
  const sectionTitle = { margin: '0 0 8px', fontSize: 11, fontWeight: 800, color: TEXT2, letterSpacing: '0.08em', textTransform: 'uppercase' }

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <Shield size={15} color={GOLD} fill={`${GOLD}40`} />
        <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>Panel de Administración</span>
        <span style={{ background: `${GOLD}18`, color: GOLD, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, border: `1px solid ${GOLD}35` }}>
          ADMIN
        </span>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: '1.5rem 0' }}>
          <Loader2 size={20} color={GOLD} style={{ animation: 'falla-spin 0.8s linear infinite', display: 'inline-block' }} />
        </div>
      ) : events.length === 0 ? (
        <p style={{ color: MUTED, fontSize: 13, textAlign: 'center', padding: '1rem 0', margin: 0 }}>
          No hay eventos creados
        </p>
      ) : (
        <>
          {/* Buscador instantáneo (sin distinguir mayúsculas ni tildes) */}
          <div style={{ position: 'relative', marginBottom: 14 }}>
            <Search size={14} color={MUTED} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }} />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar evento por nombre..."
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px 38px 10px 34px', background: BG, border: `1.5px solid ${BORDER}`, borderRadius: 12, fontSize: 14, color: TEXT, outline: 'none', fontFamily: 'inherit' }}
              onFocus={e => e.target.style.borderColor = GOLD} onBlur={e => e.target.style.borderColor = BORDER} />
            {buscando && (
              <button onClick={() => setSearch('')} aria-label="Limpiar búsqueda"
                style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', width: 28, height: 28, minHeight: 'auto', minWidth: 'auto', background: BORDER, border: 'none', borderRadius: 8, color: TEXT2, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <X size={14} />
              </button>
            )}
          </div>

          {buscando && proximos.length === 0 && pasados.length === 0 && (
            <p style={{ color: MUTED, fontSize: 13, textAlign: 'center', padding: '0.75rem 0', margin: 0 }}>Ningún evento coincide con «{search.trim()}»</p>
          )}

          {/* Sección 1 · Próximos (abierta por defecto) */}
          {(!buscando || proximos.length > 0) && (
            <div style={{ marginBottom: 14 }}>
              <p style={sectionTitle}>Próximos eventos ({proximos.length})</p>
              {proximos.length === 0
                ? <p style={{ color: MUTED, fontSize: 12, margin: 0 }}>No hay eventos próximos.</p>
                : <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>{proximos.map(ev => renderEvento(ev))}</div>}
            </div>
          )}

          {/* Sección 2 · Pasados (plegada por defecto; se abre sola si la búsqueda encuentra algo) */}
          {pasados.length > 0 && (
            <div>
              <button onClick={() => setShowPast(v => !v)} aria-expanded={pastOpen}
                style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 12px', background: 'transparent', border: `1.5px dashed ${BORDER}`, borderRadius: 12, cursor: 'pointer', minHeight: 'auto', marginBottom: pastOpen ? 8 : 0 }}>
                <span style={{ ...sectionTitle, margin: 0 }}>Eventos pasados ({pasados.length})</span>
                <span style={{ fontSize: 12, color: MUTED }}>{pastOpen ? '▾' : '▸'}</span>
              </button>
              {pastOpen && <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>{pasados.map(ev => renderEvento(ev, true))}</div>}
            </div>
          )}
        </>
      )}

      {selectedEvent && (
        <AttendeesModal event={selectedEvent} onClose={() => setSelected(null)} />
      )}
    </Card>
  )
}

// ─── Profile (main export) ────────────────────────────────────────────────────
export default function Profile() {
  const { user, fallero, loading, logout, updateFallero } = useAuth()

  // Support all field name variants across app versions
  const nombre       = fallero ? `${fallero.nombre} ${fallero.apellidos ?? ''}`.trim() : user?.displayName || user?.email?.split('@')[0] || 'Fallero'
  const rol          = fallero?.rol ?? 'fallero'
  const isAdmin      = rol === 'admin'
  const isPrivileged = rol === 'admin' || rol === 'directiva'

  return (
    <div style={{ padding: '24px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h2 style={{ fontSize: 26, fontWeight: 700, color: TEXT, margin: '0 0 4px', letterSpacing: '-0.02em' }}>Mi Perfil</h2>
        <p style={{ fontSize: 13, color: TEXT2, margin: 0 }}>Tu carnet digital de fallero</p>
      </div>

      <CarnetDigital uid={user?.uid ?? null} nombre={nombre} numeroCenso={fallero?.numeroCenso ?? null} distintivo={fallero?.distintivo ?? null} altaYear={fallero?.altaYear ?? null} rol={rol} isLoading={loading} />


      {/* Info */}
      <Card>
        <InfoRow label="Email" value={user?.email ?? '—'} />
        <InfoRow label="Rol" value={isAdmin ? '👑 Administrador' : '🔥 Fallero'} />
        <InfoRow label="Estado" value={fallero?.estaActivo ? '✅ Activo' : '⏸ Inactivo'} last />
      </Card>

      {/* Contact info */}
      {user && fallero && (
        <ContactSection
          fallero={fallero}
          userId={user.uid}
          onUpdate={updateFallero}
        />
      )}

      {/* Hijos */}
      {user && (
        <HijosSection
          fallero={fallero}
          userId={user.uid}
          onUpdate={updateFallero}
        />
      )}

      {/* Vínculos familiares */}
      {user && (
        <FamiliaSection
          fallero={fallero}
          userId={user.uid}
          onUpdate={updateFallero}
        />
      )}

      {/* Notification preferences */}
      {user && (
        <NotificationPreferences
          fallero={fallero}
          userId={user.uid}
          onUpdate={updateFallero}
        />
      )}

      {/* Admin quick actions + panel */}
      {isPrivileged && <AdminQuickActions />}
      {isPrivileged && <AdminPanel />}
      {isAdmin && <CensoAdminCard />}

      {/* Logout */}
      <button
        onClick={() => { if (window.confirm('¿Cerrar sesión? Tendrás que volver a entrar con tu email y contraseña.')) logout() }}
        style={{
          width: '100%', minHeight: '50px', marginTop: 4,
          background: 'rgba(239,68,68,0.06)',
          border: '1.5px solid rgba(239,68,68,0.2)',
          borderRadius: 16, color: '#EF4444',
          fontSize: 14, fontWeight: 700, cursor: 'pointer',
        }}
      >
        Cerrar sesión
      </button>

      {/* Eliminar cuenta (App Store 5.1.1(v)): separado de «Cerrar sesión», con confirmación explícita */}
      {user && <DeleteAccount email={user.email} />}

      {/* Legal: enlace discreto a la política de privacidad (ruta pública /privacidad) */}
      <p style={{ textAlign: 'center', margin: '14px 0 0', fontSize: 11, color: MUTED }}>
        <a href="/privacidad" style={{ color: MUTED, textDecoration: 'underline', textDecorationColor: `${MUTED}66`, textUnderlineOffset: 3 }}>
          Política de privacidad
        </a>
      </p>
    </div>
  )
}
