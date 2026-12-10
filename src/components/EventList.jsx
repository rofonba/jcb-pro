import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  collection, query, orderBy, onSnapshot,
  addDoc, setDoc, deleteDoc, serverTimestamp, getDocs, getDoc, where, doc, updateDoc,
} from 'firebase/firestore'
import { db } from '../firebase'
import { isPendingPayment, countsForCapacity } from '../utils/inscripciones'
import { getPersons } from '../utils/checkIn'
import { enviarNotificacionFCM } from '../services/fcmService'
import { useAuth } from '../contexts/AuthContext'
import {
  Plus, MapPin, Calendar, Users, ChevronRight,
  X, Check, AlertCircle, Loader2, BarChart2, Pencil, Trash2,
} from 'lucide-react'
import AdminEventControl from './AdminEventControl'
import { getDirectImageUrl } from '../utils/imageUtils'
import logoFalla from '../assets/logo-falla.png'
import { loadStripe } from '@stripe/stripe-js'
import {
  Elements, useStripe, useElements,
  CardElement, PaymentRequestButtonElement,
} from '@stripe/react-stripe-js'
import { useFamilia } from '../hooks/useFamilia'
import { checkStripeMode } from '../utils/stripeMode'
import { apiUrl } from '../utils/api'
import EventRegistrationModal from './EventRegistrationModal'

// Singleton Stripe — se carga una sola vez fuera de cualquier render.
// La publishable key viaja al cliente; nunca la secret.
const stripePromise = loadStripe(import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY)

const GOLD  = '#D4AF37'
const RED   = '#CE1126'
const GREEN = '#10b981'
const CARD  = '#141414'

const EVENT_TYPES = {
  comida:  { emoji: '🍽️', label: 'Comida',  color: GOLD },
  cena:    { emoji: '🌙', label: 'Cena',    color: '#6366f1' },
  acto:    { emoji: '🎭', label: 'Acto',    color: RED },
  reunion: { emoji: '📋', label: 'Reunión', color: '#6B7280' },
  festivo: { emoji: '🚩', label: 'Festivo', color: '#2563EB' },
}

const sharedInput = {
  width: '100%', padding: '0.8rem 1rem',
  background: 'rgba(255,255,255,0.05)',
  border: '1px solid rgba(255,255,255,0.1)',
  borderRadius: '12px', color: 'white', fontSize: '1rem',
  outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit',
}
const sharedLabel = {
  display: 'block', color: 'rgba(255,255,255,0.45)',
  fontSize: '0.7rem', fontWeight: '700',
  letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: '0.4rem',
}

function normalizeName(str) {
  return (str ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '')
}

// Tarifa por edad (años cumplidos): ≤ 14 → niño, ≥ 15 → adulto (`age < CHILD_AGE_LIMIT` ⇒ niño).
// DEBE coincidir con CHILD_MAX_AGE de api/_lib/pricing.js: el servidor es quien decide el cobro.
const CHILD_AGE_LIMIT = 15

// Evento pasado: comparación día a día contra "hoy" normalizado a las 00:00.
// Evita problemas de huso horario y de horas raras del evento. Un evento de
// HOY no se considera pasado (todavía se puede asistir/registrar durante el día).
function isEventPast(eventDate) {
  if (!eventDate) return false
  const d = eventDate?.toDate ? eventDate.toDate() : new Date(eventDate)
  if (!d || isNaN(d.getTime())) return false
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const evDay = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  return evDay.getTime() < today.getTime()
}

function calcAgeFromDate(fechaNacimiento) {
  if (!fechaNacimiento) return null
  const birth = new Date(fechaNacimiento)
  if (isNaN(birth.getTime())) return null
  const today = new Date()
  let age = today.getFullYear() - birth.getFullYear()
  const m = today.getMonth() - birth.getMonth()
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--
  return age
}

const TIME_OPTIONS = Array.from({ length: 48 }, (_, i) => {
  const h = Math.floor(i / 2)
  return `${String(h).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`
})

function fmtDate(f) {
  if (!f) return '—'
  const d = f?.toDate ? f.toDate() : new Date(f)
  return d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })
}
function fmtTime(f) {
  if (!f) return ''
  const d = f?.toDate ? f.toDate() : new Date(f)
  return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
}

// ─── Overlay / bottom sheet ──────────────────────────────────────────────────
function Overlay({ children, onClose, scrollable = false }) {
  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 310, background: 'rgba(0,0,0,0.78)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
      onClick={onClose}
    >
      <div
        style={{ width: '100%', maxWidth: '480px', background: CARD, border: '1px solid rgba(212,175,55,0.18)', borderRadius: '24px 24px 0 0', padding: `1.5rem 1.5rem calc(1.5rem + env(safe-area-inset-bottom))`, animation: 'falla-slideUp 0.25s ease-out', ...(scrollable ? { maxHeight: '90dvh', overflowY: 'auto' } : {}) }}
        onClick={e => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}

// ─── Event card ───────────────────────────────────────────────────────────────
function EventCard({ event, onPress, isRegistered, isPaid = false, isAdmin, onAdminPress, onEditPress, onCancelPress, onDeletePress, index = 0, liveCount = 0, inscribedByOther = null }) {
  const [imgError, setImgError] = useState(false)
  const t        = EVENT_TYPES[event.tipo] ?? EVENT_TYPES.acto
  const ocupadas = liveCount > 0 ? liveCount : (event.plazasOcupadas ?? 0)
  const pct      = event.plazasTotal ? Math.min(100, (ocupadas / event.plazasTotal) * 100) : null
  const isFull   = event.plazasTotal && ocupadas >= event.plazasTotal && !isRegistered
  const imgSrc   = getDirectImageUrl(event.imagenUrl)
  if (imgSrc) console.log('Cargando imagen de:', imgSrc)
  const hasBanner = Boolean(imgSrc)

  // Fecha límite: cerrado si la hora actual ha pasado del fin del día límite
  const isClosed = event.fechaLimite
    ? Date.now() > new Date(`${event.fechaLimite}T23:59:59`).getTime()
    : false
  const fmtLimite = event.fechaLimite
    ? new Date(`${event.fechaLimite}T00:00:00`).toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })
    : null

  // Evento ya celebrado: día anterior a hoy. Congela la tarjeta.
  const isPast = isEventPast(event.fecha)

  const metaRows = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.28rem', marginBottom: '0.65rem' }}>
      {event.fecha && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
          <Calendar size={12} color="rgba(255,255,255,0.28)" />
          <span style={{ fontSize: '0.77rem', color: 'rgba(255,255,255,0.45)', textTransform: 'capitalize' }}>
            {fmtDate(event.fecha)}
          </span>
          {fmtTime(event.fecha) && (
            <span style={{ display: 'inline-block', padding: '0.1rem 0.45rem', background: 'rgba(212,175,55,0.14)', border: '1px solid rgba(212,175,55,0.28)', borderRadius: '6px', fontSize: '0.68rem', fontWeight: '700', color: GOLD, letterSpacing: '0.04em' }}>
              {fmtTime(event.fecha)}
            </span>
          )}
        </div>
      )}
      {event.lugar && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <MapPin size={12} color="rgba(255,255,255,0.28)" />
          <a
            href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(event.lugar)}`}
            target="_blank" rel="noopener noreferrer"
            onClick={e => e.stopPropagation()}
            style={{ fontSize: '0.77rem', color: 'rgba(212,175,55,0.7)', textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: '2px' }}
          >
            {event.lugar}
          </a>
        </div>
      )}
      {event.plazasTotal && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <Users size={12} color="rgba(255,255,255,0.28)" />
          <span style={{ fontSize: '0.77rem', color: 'rgba(255,255,255,0.45)' }}>{ocupadas} / {event.plazasTotal} plazas</span>
        </div>
      )}
      {fmtLimite && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <span style={{ fontSize: 12 }}>{isClosed ? '🔒' : '⏰'}</span>
          <span style={{ fontSize: '0.77rem', color: isClosed ? 'rgba(206,17,38,0.78)' : 'rgba(212,175,55,0.78)', fontWeight: 600 }}>
            {isClosed ? `Plazo cerrado el ${fmtLimite}` : `Plazo hasta el ${fmtLimite}`}
          </span>
        </div>
      )}
    </div>
  )

  const descBlock = event.descripcion ? (
    <p style={{ margin: '0 0 0.65rem', fontSize: '0.78rem', color: 'rgba(255,255,255,0.42)', lineHeight: 1.55, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
      {event.descripcion}
    </p>
  ) : null

  const menuBlock = event.menu ? (
    <div style={{ marginBottom: '0.65rem', padding: '0.7rem 0.9rem', background: 'rgba(212,175,55,0.06)', border: '1px solid rgba(212,175,55,0.18)', borderRadius: '12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.35rem' }}>
        <span style={{ fontSize: '0.85rem' }}>📜</span>
        <span style={{ fontSize: '0.68rem', fontWeight: '700', color: GOLD, textTransform: 'uppercase', letterSpacing: '0.1em' }}>Menú</span>
      </div>
      <p style={{ margin: 0, fontSize: '0.78rem', color: 'rgba(255,255,255,0.55)', lineHeight: 1.55, whiteSpace: 'pre-line' }}>{event.menu}</p>
    </div>
  ) : null

  const aforoBar = pct !== null ? (
    <div style={{ marginBottom: '0.65rem' }}>
      <div style={{ background: 'rgba(255,255,255,0.07)', borderRadius: '4px', height: '3px' }}>
        <div style={{ width: `${pct}%`, height: '100%', borderRadius: '4px', background: pct >= 100 ? RED : pct > 80 ? RED : pct > 50 ? GOLD : GREEN, transition: 'width 0.4s ease' }} />
      </div>
    </div>
  ) : null

  return (
    <div
      role="button" tabIndex={0}
      onClick={() => onPress(event)}
      onKeyDown={e => e.key === 'Enter' && onPress(event)}
      style={{
        width: '100%', textAlign: 'left',
        background: isRegistered ? 'rgba(16,185,129,0.04)' : CARD,
        border: `1px solid ${isRegistered ? 'rgba(16,185,129,0.35)' : 'rgba(255,255,255,0.07)'}`,
        borderRadius: '18px', padding: 0,
        marginBottom: '0.75rem', cursor: 'pointer',
        transition: 'border-color 0.15s, transform 0.12s',
        animation: 'falla-cardEnter 0.35s ease-out both',
        animationDelay: `${index * 0.07}s`,
        outline: 'none', overflow: 'hidden',
      }}
      onMouseEnter={e => { e.currentTarget.style.borderColor = isRegistered ? 'rgba(16,185,129,0.6)' : 'rgba(212,175,55,0.35)'; e.currentTarget.style.transform = 'translateY(-1px)' }}
      onMouseLeave={e => { e.currentTarget.style.borderColor = isRegistered ? 'rgba(16,185,129,0.35)' : 'rgba(255,255,255,0.07)'; e.currentTarget.style.transform = 'translateY(0)' }}
    >
      {hasBanner ? (
        /* ── Concert / Roig Arena style ───────────────────────── */
        <>
          <div style={{ position: 'relative', aspectRatio: '16/9', overflow: 'hidden' }}>
            {/* Image or fallback gradient */}
            {imgError ? (
              <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(135deg, #1c0509 0%, #080818 60%, #0d0d20 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <img src={logoFalla} alt="" style={{ width: 72, opacity: 0.18, filter: 'grayscale(1)', pointerEvents: 'none' }} />
              </div>
            ) : (
              <img
                src={imgSrc} alt={event.titulo}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                onError={() => setImgError(true)}
              />
            )}
            {/* Dark gradient overlay — starts at 40%, fully dark by bottom */}
            <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(to bottom, transparent 35%, rgba(0,0,0,0.55) 60%, rgba(0,0,0,0.96) 100%)', pointerEvents: 'none' }} />

            {/* Type badge — top left, floating */}
            <div style={{ position: 'absolute', top: 12, left: 12 }}>
              <span style={{
                background: `${t.color}e0`, backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
                borderRadius: '6px', padding: '4px 10px',
                fontSize: '0.58rem', fontWeight: 800, color: 'white',
                letterSpacing: '0.12em', textTransform: 'uppercase',
                boxShadow: '0 2px 8px rgba(0,0,0,0.35)',
              }}>
                {t.emoji} {t.label}
              </span>
              {isRegistered && (
                <span style={{ marginLeft: 5, background: 'rgba(16,185,129,0.88)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)', borderRadius: '6px', padding: '4px 10px', fontSize: '0.58rem', fontWeight: 800, color: 'white', letterSpacing: '0.1em' }}>
                  ✅ APUNTADO
                </span>
              )}
              {isFull && (
                <span style={{ marginLeft: 5, background: 'rgba(206,17,38,0.88)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)', borderRadius: '6px', padding: '4px 10px', fontSize: '0.58rem', fontWeight: 800, color: 'white', letterSpacing: '0.1em' }}>
                  COMPLETO
                </span>
              )}
            </div>

            {/* Admin buttons — top right, glass-morphism */}
            {isAdmin && (
              <div style={{ position: 'absolute', top: 10, right: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <button onClick={e => { e.stopPropagation(); onAdminPress(event) }}
                  style={{ background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '8px', padding: '5px 9px', color: 'rgba(255,255,255,0.9)', display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: 700 }}>
                  <BarChart2 size={10} /><span>Inscritos</span>
                </button>
                <button onClick={e => { e.stopPropagation(); onEditPress(event) }}
                  style={{ background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '8px', padding: '5px 9px', color: 'rgba(255,255,255,0.72)', display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: 700 }}>
                  <Pencil size={10} /><span>Editar</span>
                </button>
                <button onClick={e => { e.stopPropagation(); onDeletePress(event) }}
                  style={{ background: 'rgba(206,17,38,0.6)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', padding: '5px 9px', color: 'white', display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: 700 }}>
                  <Trash2 size={10} /><span>Borrar</span>
                </button>
              </div>
            )}

            {/* Overlaid title + price + CTA — anchored to bottom */}
            <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, padding: '14px 16px' }}>
              <div style={{
                fontSize: '1.25rem', fontWeight: 900, color: 'white',
                lineHeight: 1.2, letterSpacing: '-0.02em',
                textShadow: '0 2px 12px rgba(0,0,0,0.8), 0 1px 3px rgba(0,0,0,0.9)',
                marginBottom: '10px',
                fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif',
              }}>
                {event.titulo}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: '1.1rem', fontWeight: 800, color: GOLD, textShadow: '0 1px 6px rgba(0,0,0,0.7)', letterSpacing: '-0.01em' }}>
                  {event.precio != null ? `${event.precio} €` : 'Gratuito'}
                </span>
                {isRegistered && isPast ? (
                  <span style={{ padding: '7px 12px', background: 'rgba(16,185,129,0.18)', backdropFilter: 'blur(6px)', border: '1px solid rgba(16,185,129,0.4)', borderRadius: '9px', fontSize: '0.7rem', fontWeight: 700, color: '#34d399', display: 'flex', alignItems: 'center', gap: 4 }}>
                    ✓ Inscripción consolidada
                  </span>
                ) : isRegistered && isPaid ? (
                  <PaidNotice variant="dark" compact />
                ) : isRegistered ? (
                  <button onClick={e => { e.stopPropagation(); onCancelPress(event) }}
                    style={{ padding: '7px 14px', background: 'rgba(206,17,38,0.65)', backdropFilter: 'blur(6px)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '9px', fontSize: '0.75rem', fontWeight: 700, color: 'white', cursor: 'pointer', minHeight: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <X size={12} /> Anular
                  </button>
                ) : isPast ? (
                  <span style={{ padding: '7px 14px', background: 'rgba(60,60,60,0.7)', borderRadius: '9px', fontSize: '0.72rem', fontWeight: 700, color: 'rgba(255,255,255,0.55)' }}>
                    🔒 Inscripciones cerradas
                  </span>
                ) : inscribedByOther ? (
                  <span style={{ padding: '7px 12px', background: 'rgba(99,102,241,0.78)', backdropFilter: 'blur(6px)', borderRadius: '9px', fontSize: '0.7rem', fontWeight: 700, color: 'white', lineHeight: 1.3, maxWidth: '70%', textAlign: 'right' }}>
                    🔒 {inscribedByOther.byName} te ha apuntado{inscribedByOther.byDate ? ` el ${inscribedByOther.byDate}` : ''}
                  </span>
                ) : isClosed ? (
                  <span style={{ padding: '7px 14px', background: 'rgba(60,60,60,0.7)', borderRadius: '9px', fontSize: '0.72rem', fontWeight: 700, color: 'rgba(255,255,255,0.55)' }}>
                    🔒 Inscripciones cerradas
                  </span>
                ) : isFull ? (
                  <span style={{ padding: '7px 14px', background: 'rgba(206,17,38,0.6)', borderRadius: '9px', fontSize: '0.75rem', fontWeight: 700, color: 'white' }}>
                    Aforo completo
                  </span>
                ) : (
                  <button onClick={e => { e.stopPropagation(); onPress(event) }}
                    className="btn-shimmer"
                    style={{ padding: '8px 18px', background: `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: '9px', fontSize: '0.8rem', fontWeight: 800, color: 'white', cursor: 'pointer', minHeight: 'auto', boxShadow: `0 4px 16px rgba(212,175,55,0.5), 0 2px 6px rgba(0,0,0,0.4)`, letterSpacing: '0.01em' }}>
                    Apuntarse →
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Compact meta strip below the image */}
          {(event.fecha || event.lugar || event.plazasTotal || event.menu || event.descripcion || pct !== null) && (
            <div style={{ padding: '0.85rem 1.1rem 0.9rem' }} data-concert>
              {metaRows}
              {descBlock}
              {menuBlock}
              {aforoBar}
            </div>
          )}
        </>
      ) : (
        /* ── Standard card layout ─────────────────────────────── */
        <div style={{ padding: '1rem 1.1rem' }}>
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem', marginBottom: '0.75rem' }}>
            <div style={{ width: '44px', height: '44px', flexShrink: 0, background: `${t.color}1a`, border: `1px solid ${t.color}28`, borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.3rem' }}>
              {t.emoji}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: '0.95rem', fontWeight: '700', color: 'white', lineHeight: 1.3, marginBottom: '0.2rem' }}>
                {event.titulo}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                <span style={{ display: 'inline-block', padding: '0.1rem 0.45rem', background: `${t.color}20`, borderRadius: '6px', fontSize: '0.6rem', fontWeight: '700', letterSpacing: '0.08em', color: t.color, textTransform: 'uppercase' }}>
                  {t.label}
                </span>
                {isRegistered && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.22rem 0.65rem', background: 'rgba(16,185,129,0.15)', border: '1.5px solid rgba(16,185,129,0.5)', borderRadius: '8px', fontSize: '0.65rem', fontWeight: '800', color: GREEN, letterSpacing: '0.05em' }}>
                    ✅ ESTÁS APUNTADO
                  </span>
                )}
                {isFull && (
                  <span style={{ display: 'inline-block', padding: '0.1rem 0.45rem', background: 'rgba(206,17,38,0.15)', border: '1px solid rgba(206,17,38,0.3)', borderRadius: '6px', fontSize: '0.6rem', fontWeight: '800', color: RED, letterSpacing: '0.08em' }}>
                    COMPLETO
                  </span>
                )}
              </div>
            </div>
            {/* Admin buttons or chevron */}
            {isAdmin ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', flexShrink: 0 }}>
                <button onClick={e => { e.stopPropagation(); onAdminPress(event) }}
                  style={{ background: 'rgba(212,175,55,0.1)', border: '1px solid rgba(212,175,55,0.25)', borderRadius: '8px', padding: '0.35rem 0.55rem', color: GOLD, display: 'flex', alignItems: 'center', gap: '0.25rem', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: '700', transition: 'background 0.15s' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'rgba(212,175,55,0.2)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'rgba(212,175,55,0.1)'}
                >
                  <BarChart2 size={12} /><span>Inscritos</span>
                </button>
                <button onClick={e => { e.stopPropagation(); onEditPress(event) }}
                  style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', padding: '0.35rem 0.55rem', color: 'rgba(255,255,255,0.5)', display: 'flex', alignItems: 'center', gap: '0.25rem', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: '700', transition: 'background 0.15s' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.1)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'rgba(255,255,255,0.06)'}
                >
                  <Pencil size={12} /><span>Editar</span>
                </button>
                <button onClick={e => { e.stopPropagation(); onDeletePress(event) }}
                  style={{ background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.25)', borderRadius: '8px', padding: '0.35rem 0.55rem', color: RED, display: 'flex', alignItems: 'center', gap: '0.25rem', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto', fontSize: '0.6rem', fontWeight: '700', transition: 'background 0.15s' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'rgba(206,17,38,0.18)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'rgba(206,17,38,0.08)'}
                >
                  <Trash2 size={12} /><span>Borrar</span>
                </button>
              </div>
            ) : (
              <ChevronRight size={17} color="rgba(255,255,255,0.2)" style={{ flexShrink: 0, marginTop: '3px' }} />
            )}
          </div>

          {metaRows}
          {descBlock}
          {menuBlock}
          {aforoBar}

          {/* Footer */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '0.7rem', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
            <span style={{ fontSize: '1.1rem', fontWeight: '800', color: GOLD }}>
              {event.precio != null ? `${event.precio} €` : 'Gratuito'}
            </span>
            {isRegistered && isPast ? (
              <span style={{ padding: '0.38rem 0.85rem', background: 'rgba(16,185,129,0.1)', border: '1.5px solid rgba(16,185,129,0.35)', borderRadius: '8px', fontSize: '0.7rem', fontWeight: '700', color: GREEN, display: 'flex', alignItems: 'center', gap: 5 }}>
                ✓ Inscripción consolidada (evento pasado)
              </span>
            ) : isRegistered && isPaid ? (
              <PaidNotice variant="dark" compact />
            ) : isRegistered ? (
              <button
                onClick={e => { e.stopPropagation(); onCancelPress(event) }}
                style={{ padding: '0.38rem 1rem', background: 'transparent', border: `1.5px solid rgba(206,17,38,0.38)`, borderRadius: '8px', fontSize: '0.73rem', fontWeight: '700', color: 'rgba(220,38,38,0.8)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.3rem', minHeight: 'auto', transition: 'background 0.15s' }}
                onMouseEnter={e => e.currentTarget.style.background = 'rgba(206,17,38,0.08)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <X size={12} /> Anular inscripción
              </button>
            ) : isPast ? (
              <span style={{ padding: '0.38rem 0.9rem', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', fontSize: '0.72rem', fontWeight: '700', color: 'rgba(255,255,255,0.45)' }}>
                🔒 Inscripciones cerradas
              </span>
            ) : inscribedByOther ? (
              <span style={{ padding: '0.4rem 0.7rem', background: 'rgba(99,102,241,0.1)', border: '1.5px solid rgba(99,102,241,0.35)', borderRadius: '8px', fontSize: '0.7rem', fontWeight: '700', color: '#818cf8', lineHeight: 1.35, maxWidth: '75%', textAlign: 'right' }}>
                🔒 {inscribedByOther.byName} te ha apuntado{inscribedByOther.byDate ? ` el ${inscribedByOther.byDate}` : ''}
              </span>
            ) : isClosed ? (
              <span style={{ padding: '0.38rem 0.9rem', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', fontSize: '0.72rem', fontWeight: '700', color: 'rgba(255,255,255,0.45)' }}>
                🔒 Inscripciones cerradas
              </span>
            ) : isFull ? (
              <span style={{ padding: '0.38rem 0.9rem', background: 'rgba(206,17,38,0.1)', border: '1px solid rgba(206,17,38,0.25)', borderRadius: '8px', fontSize: '0.73rem', fontWeight: '700', color: 'rgba(206,17,38,0.7)' }}>
                Aforo completo
              </span>
            ) : (
              <button
                onClick={e => { e.stopPropagation(); onPress(event) }}
                style={{ padding: '0.38rem 1rem', background: `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: '8px', fontSize: '0.73rem', fontWeight: '700', color: 'white', cursor: 'pointer', minHeight: 'auto', boxShadow: `0 2px 10px rgba(212,175,55,0.28)` }}
              >
                Apuntarse →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Companion picker (Census + Manual) ──────────────────────────────────────
function CompanionPicker({ value, onChange, fallerosList, occupiedUids, error, placeholder, externalOnly = false, externalsBlocked = false, ageLabel = null, categoriaDefault = 'adulto' }) {
  const [search, setSearch] = useState('')
  const [open,   setOpen]   = useState(false)

  const filtered = useMemo(() => {
    const key = normalizeName(search)
    const pool = key
      ? fallerosList.filter(f => normalizeName(`${f.nombre}${f.parentNombre ?? ''}`).includes(key))
      : fallerosList
    return pool.slice(0, 40)
  }, [fallerosList, search])

  if (value.type === 'censo_app' || value.type === 'censo_hijo') {
    const isHijo = value.type === 'censo_hijo'
    const bgChip = isHijo ? 'rgba(99,102,241,0.08)'  : 'rgba(16,185,129,0.08)'
    const brChip = isHijo ? 'rgba(99,102,241,0.3)'   : 'rgba(16,185,129,0.3)'
    const tagBg  = isHijo ? 'rgba(99,102,241,0.18)'  : 'rgba(16,185,129,0.15)'
    const tagCol = isHijo ? '#818cf8' : GREEN
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.6rem 0.9rem', background: bgChip, border: `1.5px solid ${brChip}`, borderRadius: '12px' }}>
        <span style={{ flex: 1, fontSize: '0.87rem', fontWeight: '700', color: 'white' }}>{value.nombre}</span>
        <span style={{ fontSize: '0.58rem', fontWeight: '800', letterSpacing: '0.08em', color: tagCol, background: tagBg, borderRadius: '4px', padding: '2px 6px', flexShrink: 0 }}>
          {isHijo ? '🧒 HIJO/A CENSO' : '📋 CENSO'}{ageLabel ? ` · ${ageLabel(value)}` : ''}
        </span>
        <button type="button" onClick={() => onChange({ type: null, nombre: '', falleroId: null, uid: null })}
          style={{ background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '6px', padding: '3px 5px', color: 'rgba(255,255,255,0.4)', cursor: 'pointer', display: 'flex', alignItems: 'center', minHeight: 'auto', minWidth: 'auto', flexShrink: 0 }}>
          <X size={12} />
        </button>
      </div>
    )
  }

  if (value.type === 'manual') {
    const categoria = value.categoria === 'nino' ? 'nino' : 'adulto'
    return (
      <div>
      <div style={{ position: 'relative' }}>
        <input
          value={value.nombre}
          onChange={e => onChange({ ...value, nombre: e.target.value })}
          placeholder={externalOnly ? 'Nombre y apellidos del externo' : 'Nombre completo'}
          autoFocus
          style={{
            ...sharedInput, paddingRight: '5.5rem',
            borderColor: error ? 'rgba(206,17,38,0.75)' : 'rgba(249,115,22,0.45)',
            boxShadow: error ? '0 0 0 2px rgba(206,17,38,0.18)' : '0 0 0 1px rgba(249,115,22,0.12)',
          }}
          onFocus={e => { if (!error) e.target.style.borderColor = '#f97316' }}
          onBlur={e => { e.target.style.borderColor = error ? 'rgba(206,17,38,0.75)' : 'rgba(249,115,22,0.45)' }}
        />
        <span style={{ position: 'absolute', right: '2.6rem', top: '50%', transform: 'translateY(-50%)', fontSize: '0.58rem', fontWeight: '800', letterSpacing: '0.06em', color: '#f97316', background: 'rgba(249,115,22,0.12)', borderRadius: '4px', padding: '2px 5px', pointerEvents: 'none' }}>{externalOnly ? '🎟️ EXTERNO' : '✍️ MANUAL'}</span>
        <button type="button" onClick={() => onChange({ type: null, nombre: '', falleroId: null, uid: null })}
          style={{ position: 'absolute', right: '0.5rem', top: '50%', transform: 'translateY(-50%)', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.2)', borderRadius: '6px', padding: '3px 5px', color: 'rgba(220,38,38,0.7)', cursor: 'pointer', display: 'flex', alignItems: 'center', minHeight: 'auto', minWidth: 'auto' }}>
          <X size={12} />
        </button>
      </div>
      {/* Externo: el fallero declara si es adulto o niño/a (determina la tarifa) */}
      {externalOnly && (
        <div style={{ display: 'flex', gap: '0.4rem', marginTop: '0.4rem' }}>
          {[['adulto', '👤 Adulto'], ['nino', '🧒 Niño/a']].map(([k, label]) => {
            const on = categoria === k
            return (
              <button key={k} type="button" onClick={() => onChange({ ...value, categoria: k })}
                style={{ flex: 1, minHeight: 'auto', padding: '0.45rem 0.5rem', cursor: 'pointer',
                  background: on ? 'rgba(249,115,22,0.16)' : 'rgba(255,255,255,0.04)',
                  border: `1.5px solid ${on ? 'rgba(249,115,22,0.6)' : 'rgba(255,255,255,0.1)'}`,
                  borderRadius: 10, fontSize: '0.78rem', fontWeight: on ? 800 : 600,
                  color: on ? '#f97316' : 'rgba(255,255,255,0.45)' }}>
                {label}
              </button>
            )
          })}
        </div>
      )}
      </div>
    )
  }

  // type === null → searchable input
  return (
    <div style={{ position: 'relative' }}>
      <input
        value={search}
        onChange={e => { setSearch(e.target.value); setOpen(true) }}
        placeholder={placeholder}
        style={{
          ...sharedInput,
          borderColor: error ? 'rgba(206,17,38,0.75)' : 'rgba(255,255,255,0.1)',
          boxShadow: error ? '0 0 0 2px rgba(206,17,38,0.18)' : 'none',
        }}
        onFocus={e => { setOpen(true); if (!error) e.target.style.borderColor = GOLD }}
        onBlur={e => { e.target.style.borderColor = error ? 'rgba(206,17,38,0.75)' : 'rgba(255,255,255,0.1)'; setTimeout(() => setOpen(false), 150) }}
      />
      {open && (
        <div style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, background: '#1a1a1a', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '12px', zIndex: 360, maxHeight: '240px', overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.5)' }}>
          {filtered.map(f => {
            const isHijo = f.kind === 'hijo'
            const isOccupied = occupiedUids.has(f.id)
            const targetType = isHijo ? 'censo_hijo' : 'censo_app'
            return (
              <button key={f.id} type="button" disabled={isOccupied}
                onMouseDown={() => {
                  onChange({ type: targetType, nombre: f.nombre, falleroId: f.falleroId, uid: f.id })
                  setSearch('')
                  setOpen(false)
                }}
                style={{ width: '100%', textAlign: 'left', background: isHijo ? 'rgba(99,102,241,0.04)' : 'none', border: 'none', padding: '0.55rem 0.9rem', color: isOccupied ? 'rgba(255,255,255,0.25)' : 'white', fontSize: '0.83rem', cursor: isOccupied ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid rgba(255,255,255,0.05)', fontFamily: 'inherit', gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.nombre}</span>
                    {isHijo && (
                      <span style={{ fontSize: '0.54rem', fontWeight: 800, letterSpacing: '0.08em', color: '#818cf8', background: 'rgba(99,102,241,0.18)', borderRadius: 4, padding: '1px 5px', flexShrink: 0 }}>🧒 HIJO/A</span>
                    )}
                  </span>
                  {isHijo && f.parentNombre && (
                    <span style={{ fontSize: '0.62rem', color: 'rgba(255,255,255,0.35)' }}>de {f.parentNombre}</span>
                  )}
                </div>
                {isOccupied && <span style={{ fontSize: '0.62rem', color: RED, flexShrink: 0 }}>Ya inscrito</span>}
              </button>
            )
          })}
          {externalsBlocked ? (
            <p style={{ margin: 0, padding: '0.6rem 1rem', borderTop: '1px solid rgba(255,255,255,0.07)', fontSize: '0.66rem', lineHeight: 1.4, color: 'rgba(255,255,255,0.45)' }}>
              🔒 En este evento el pago es en el casal: los invitados externos no se pueden inscribir desde la app. Contacta con la directiva.
            </p>
          ) : (
          <button type="button"
            onMouseDown={() => {
              onChange({ type: 'manual', categoria: categoriaDefault, nombre: search, falleroId: null, uid: null })
              setOpen(false)
            }}
            style={{ width: '100%', textAlign: 'left', background: 'rgba(249,115,22,0.06)', border: 'none', borderTop: '1px solid rgba(255,255,255,0.07)', padding: '0.6rem 1rem', color: 'rgba(249,115,22,0.85)', fontSize: '0.78rem', fontWeight: '700', cursor: 'pointer', fontFamily: 'inherit', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.15rem' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>{externalOnly ? '🎟️ Añadir externo' : '✍️ Añadir manualmente'}</span>
            <span style={{ fontSize: '0.62rem', color: 'rgba(249,115,22,0.55)', fontWeight: 600 }}>
              {externalOnly
                ? 'Sólo personas de fuera de la falla · nombre y apellidos obligatorios · los falleros se buscan arriba'
                : 'Sólo para invitados externos a la falla'}
            </span>
          </button>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Stripe payment section ──────────────────────────────────────────────────
// Renderizada dentro del modal cuando el evento tiene precio > 0.
// Pide al backend un PaymentIntent (cuyo importe se calcula server-side a partir
// de los precios reales del evento) y muestra:
//   · Desglose (Subtotal · Gastos de Gestión · Total)
//   · Apple Pay / Google Pay si el dispositivo lo soporta (PaymentRequest API)
//   · Fallback CardElement para todo lo demás (WhatsApp/Instagram in-app browsers,
//     Firefox, equipos sin Apple/Google Pay configurado, etc.)
function EventPaymentSection({ event, user, fallero, adultCount, childCount, companions, isReady, onPrepare, onAbort, onConfirmed }) {
  const stripe   = useStripe()
  const elements = useElements()

  const [loading,          setLoading]          = useState(false)
  const [error,            setError]            = useState('')
  const [clientSecret,     setClientSecret]     = useState(null)
  const [intentTotals,     setIntentTotals]     = useState(null)  // {total, neto, gastos} en céntimos
  const [paymentRequest,   setPaymentRequest]   = useState(null)
  const [canPay,           setCanPay]           = useState(false)
  const [processing,       setProcessing]       = useState(false)
  const [showCard,         setShowCard]         = useState(false)
  const [paymentSucceeded, setPaymentSucceeded] = useState(false)
  const [acceptedNoRefund, setAcceptedNoRefund]   = useState(false)
  const companionsKey = JSON.stringify(companions ?? [])
  // Tras el cobro, esperamos a que el webhook marque la inscripción como pagado:true.
  const [awaitingWebhook,  setAwaitingWebhook]  = useState(false)
  const [confirmDelayed,   setConfirmDelayed]   = useState(false)
  const [paidIntentId,     setPaidIntentId]     = useState(null)

  // Callbacks del padre en una ref: el efecto de PaymentRequest no se recrea en cada render.
  const cb = useRef({})
  useEffect(() => { cb.current = { onPrepare, onAbort, onConfirmed } })

  // Reserva la plaza (inscripción pendiente, SIN campos financieros) antes de cobrar.
  const prepareReservation = async () => {
    const r = await cb.current.onPrepare()
    if (!r?.ok) setError('No se pudo reservar tu plaza antes del pago. No se ha realizado ningún cobro. Revisa el formulario.')
    return !!r?.ok
  }

  // Cobro realizado en Stripe → pasamos a esperar la confirmación del servidor.
  const startAwaiting = (intentId) => {
    setPaymentSucceeded(true)
    setPaidIntentId(intentId)
    setAwaitingWebhook(true)
    setProcessing(false)
  }

  // Listener en tiempo real: cuando el backend (webhook) pone pagado:true, terminamos.
  useEffect(() => {
    if (!awaitingWebhook || !user?.uid) return
    const unsub = onSnapshot(doc(db, 'inscripciones', `${user.uid}_${event.id}`), snap => {
      if (snap.exists() && snap.data().pagado === true) {
        setAwaitingWebhook(false)
        cb.current.onConfirmed()
      }
    })
    const t = setTimeout(() => setConfirmDelayed(true), 40000)
    return () => { unsub(); clearTimeout(t) }
  }, [awaitingWebhook, user?.uid, event.id])

  // 1) Crea / refresca el PaymentIntent siempre que cambien las cantidades.
  //    El backend recalcula y devuelve los importes "reales" — el frontend
  //    sólo los muestra. Si la cuenta cambia mientras está en vuelo,
  //    cancellamos el setState anterior con el flag `cancelled`.
  useEffect(() => {
    if (!isReady || paymentSucceeded || (adultCount + childCount) === 0) return
    let cancelled = false
    setLoading(true); setError('')

    ;(async () => {
      try {
        const idToken = await user.getIdToken()
        const res = await fetch(apiUrl('/api/createPaymentIntent'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
          // Sin adultCount/childCount: el servidor deduce adulto/niño por edad
          body: JSON.stringify({ eventId: event.id, companions: JSON.parse(companionsKey), email: user.email ?? undefined }),
        })
        const data = await res.json()
        if (cancelled) return
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
        const modeErr = checkStripeMode(data.livemode)
        if (modeErr) throw new Error(modeErr)
        setClientSecret(data.clientSecret)
        setIntentTotals({
          total:  data.totalConComision,
          neto:   data.totalNeto,
          gastos: data.gastosGestion,
        })
      } catch (err) {
        if (!cancelled) setError(err.message || 'Error preparando el pago.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => { cancelled = true }
  }, [event.id, adultCount, childCount, companionsKey, isReady, user, paymentSucceeded])

  // 2) Cuando llegan stripe + clientSecret + total, prepara PaymentRequest
  //    (Apple Pay / Google Pay). Si canMakePayment devuelve nada, queda canPay=false
  //    y caemos al CardElement.
  useEffect(() => {
    if (!stripe || !intentTotals || !clientSecret) return
    let cancelled = false

    const pr = stripe.paymentRequest({
      country:  'ES',
      currency: 'eur',
      total: { label: event.titulo || 'Inscripción', amount: intentTotals.total },
      displayItems: [
        { label: 'Inscripción', amount: intentTotals.neto },
        ...(intentTotals.gastos > 0 ? [{ label: 'Gastos de gestión', amount: intentTotals.gastos }] : []),
      ],
      requestPayerName:  true,
      requestPayerEmail: false,
    })

    pr.canMakePayment().then(result => {
      if (cancelled) return
      if (result) { setPaymentRequest(pr); setCanPay(true) }
      else        { setPaymentRequest(null); setCanPay(false) }
    })

    pr.on('paymentmethod', async (ev) => {
      try {
        // 1) Reserva de plaza (pendiente) antes de cobrar
        if (!(await prepareReservation())) { ev.complete('fail'); return }

        const { paymentIntent, error: confirmErr } = await stripe.confirmCardPayment(
          clientSecret,
          { payment_method: ev.paymentMethod.id },
          { handleActions: false },
        )

        if (confirmErr) {
          ev.complete('fail')
          await cb.current.onAbort()
          setError(confirmErr.message || 'Pago rechazado.')
          return
        }

        // Cierra el modal nativo del OS inmediatamente — el cobro está autorizado.
        ev.complete('success')

        // Si el banco pide 3DS, dispara la acción adicional ahora (ya con el sheet cerrado).
        let finalIntent = paymentIntent
        if (finalIntent.status === 'requires_action' || finalIntent.status === 'requires_confirmation') {
          const { paymentIntent: pi2, error: actErr } = await stripe.confirmCardPayment(clientSecret)
          if (actErr) { await cb.current.onAbort(); setError(actErr.message || 'Autenticación bancaria fallida.'); return }
          finalIntent = pi2
        }

        if (finalIntent.status !== 'succeeded' && finalIntent.status !== 'processing') {
          await cb.current.onAbort()
          setError(`Pago no completado (${finalIntent.status}).`)
          return
        }

        startAwaiting(finalIntent.id)
      } catch (err) {
        ev.complete('fail')
        setError(err?.message || 'Error procesando el pago.')
      }
    })

    return () => { cancelled = true }
  }, [stripe, clientSecret, intentTotals, event.titulo])

  // 3) Pago manual con CardElement (fallback universal)
  const payWithCard = async () => {
    if (!stripe || !elements || !clientSecret || processing || !acceptedNoRefund) return
    setProcessing(true); setError('')
    try {
      if (!(await prepareReservation())) { setProcessing(false); return }

      const card = elements.getElement(CardElement)
      const { paymentIntent, error: confirmErr } = await stripe.confirmCardPayment(clientSecret, {
        payment_method: {
          card,
          billing_details: { name: fallero ? `${fallero.nombre ?? ''} ${fallero.apellidos ?? ''}`.trim() : undefined },
        },
      })
      if (confirmErr) {
        await cb.current.onAbort()
        setError(confirmErr.message || 'Tarjeta rechazada.'); setProcessing(false); return
      }
      if (paymentIntent.status !== 'succeeded' && paymentIntent.status !== 'processing') {
        await cb.current.onAbort()
        setError(`Pago no completado (${paymentIntent.status}).`); setProcessing(false); return
      }
      // El cliente NO marca nada como pagado: lo hará el webhook.
      startAwaiting(paymentIntent.id)
    } catch (err) {
      setError(err?.message || 'Error procesando el pago.')
      setProcessing(false)
    }
  }

  const fmtEur = c => (c / 100).toFixed(2).replace('.', ',') + ' €'

  // Cobro hecho: esperando que el servidor (webhook de Stripe) confirme el pago.
  if (awaitingWebhook) {
    return (
      <div style={{ padding: '1.1rem 1rem', background: 'rgba(212,175,55,0.07)', border: '1px solid rgba(212,175,55,0.3)', borderRadius: 14, textAlign: 'center' }}>
        <Loader2 size={26} color={GOLD} style={{ animation: 'falla-spin 0.8s linear infinite', marginBottom: 8 }} />
        <p style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800, color: 'white' }}>Procesando confirmación…</p>
        <p style={{ margin: '0.35rem 0 0', fontSize: '0.78rem', color: 'rgba(255,255,255,0.55)', lineHeight: 1.5 }}>
          Estamos esperando la confirmación del banco. No cierres esta pantalla ni vuelvas a pagar.
        </p>
        {confirmDelayed && (
          <p style={{ margin: '0.75rem 0 0', fontSize: '0.76rem', color: '#fbbf24', lineHeight: 1.5 }}>
            ⚠️ La confirmación está tardando más de lo normal. Tu pago está registrado en Stripe
            (ID <span style={{ fontFamily: 'monospace' }}>{paidIntentId}</span>) y tu inscripción se
            confirmará sola en cuanto llegue. Si pasados unos minutos no aparece en «Check-in»,
            contacta con la directiva con ese ID.
          </p>
        )}
      </div>
    )
  }

  // (processing: no desmontar CardElement a mitad de un cobro aunque el formulario cambie)
  if (!isReady && !processing) {
    return (
      <div style={{ padding: '0.85rem 1rem', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', textAlign: 'center', color: 'rgba(255,255,255,0.45)', fontSize: '0.78rem' }}>
        Completa la lista de acompañantes para continuar al pago.
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      {/* Desglose */}
      <div style={{ padding: '0.85rem 1rem', background: 'rgba(212,175,55,0.06)', border: '1px solid rgba(212,175,55,0.22)', borderRadius: '12px' }}>
        <p style={{ margin: '0 0 0.55rem', fontSize: '0.65rem', fontWeight: 700, color: 'rgba(255,255,255,0.45)', letterSpacing: '0.12em', textTransform: 'uppercase' }}>Resumen del pago</p>
        {loading || !intentTotals ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'rgba(255,255,255,0.45)', fontSize: '0.82rem' }}>
            <Loader2 size={14} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
            Calculando importe…
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.32rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: 'rgba(255,255,255,0.6)' }}>
              <span>Inscripción ({adultCount + childCount} {adultCount + childCount === 1 ? 'persona' : 'personas'})</span>
              <span style={{ fontWeight: 600 }}>{fmtEur(intentTotals.neto)}</span>
            </div>
            {/* Sin recargo: la comisión de Stripe la asume la Falla. La línea sólo aparece si el servidor devolviera gastos > 0 */}
            {intentTotals.gastos > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: 'rgba(255,255,255,0.45)' }}>
                <span>Gastos de gestión</span>
                <span style={{ fontWeight: 600 }}>{fmtEur(intentTotals.gastos)}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.4rem', borderTop: '1px solid rgba(255,255,255,0.08)', marginTop: '0.15rem' }}>
              <span style={{ fontSize: '0.85rem', color: 'rgba(255,255,255,0.55)' }}>Total a pagar</span>
              <span style={{ fontSize: '1.15rem', fontWeight: 800, color: GOLD }}>{fmtEur(intentTotals.total)}</span>
            </div>
          </div>
        )}
      </div>

      {error && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', padding: '0.7rem 0.9rem', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '10px' }}>
          <AlertCircle size={14} color={RED} style={{ flexShrink: 0, marginTop: 1 }} />
          <span style={{ color: '#ff8080', fontSize: '0.8rem', lineHeight: 1.4 }}>{error}</span>
        </div>
      )}

      {/* Política de no devolución — obligatoria antes de mostrar cualquier método de pago */}
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem', padding: '0.85rem 1rem', background: acceptedNoRefund ? 'rgba(16,185,129,0.07)' : 'rgba(206,17,38,0.07)', border: `1.5px solid ${acceptedNoRefund ? 'rgba(16,185,129,0.35)' : 'rgba(206,17,38,0.3)'}`, borderRadius: 12, cursor: 'pointer' }}>
        <input
          type="checkbox" checked={acceptedNoRefund}
          onChange={e => setAcceptedNoRefund(e.target.checked)}
          style={{ width: 20, height: 20, marginTop: 2, flexShrink: 0, accentColor: GOLD, cursor: 'pointer' }}
        />
        <span style={{ fontSize: '0.78rem', lineHeight: 1.5, color: 'rgba(255,255,255,0.75)' }}>
          <span style={{ display: 'block', marginBottom: '0.5rem', color: 'rgba(255,255,255,0.55)' }}>
            Para garantizar la correcta organización y compra de provisiones, las inscripciones a los eventos de pago son definitivas y no admiten devolución. ¡Gracias por tu comprensión y colaboración con la falla!
          </span>
          <strong style={{ color: 'white' }}>He revisado los asistentes y consiento que NO se realizarán devoluciones del importe pagado bajo ninguna circunstancia.</strong>
        </span>
      </label>

      {/* Apple/Google Pay — sólo si el dispositivo lo soporta y se ha aceptado la política */}
      {acceptedNoRefund && canPay && paymentRequest && clientSecret && (
        <div style={{ position: 'relative' }}>
          <PaymentRequestButtonElement
            options={{ paymentRequest, style: { paymentRequestButton: { theme: 'dark', height: '48px' } } }}
          />
          {processing && (
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.45)', borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Loader2 size={20} color="white" style={{ animation: 'falla-spin 0.8s linear infinite' }} />
            </div>
          )}
        </div>
      )}

      {/* Toggle tarjeta + CardElement (fallback universal) */}
      <div>
        {!showCard ? (
          <button type="button" onClick={() => setShowCard(true)}
            style={{ width: '100%', minHeight: 48, background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.14)', borderRadius: 12, color: 'rgba(255,255,255,0.78)', fontSize: '0.88rem', fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
            💳 {canPay ? 'Pagar con tarjeta' : 'Pagar con tarjeta'}
          </button>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ padding: '0.75rem 0.9rem', background: 'rgba(255,255,255,0.05)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 12 }}>
              <CardElement options={{
                style: {
                  base: { fontSize: '15px', color: '#fff', '::placeholder': { color: 'rgba(255,255,255,0.35)' } },
                  invalid: { color: '#ff8080' },
                },
                hidePostalCode: true,
              }} />
            </div>
            <button type="button" onClick={payWithCard} disabled={!stripe || !clientSecret || processing || !acceptedNoRefund}
              style={{ width: '100%', minHeight: 52, background: processing || !clientSecret || !acceptedNoRefund ? 'rgba(212,175,55,0.4)' : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: 14, color: 'white', fontSize: '1rem', fontWeight: 800, cursor: processing || !acceptedNoRefund ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              {processing
                ? <Loader2 size={18} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
                : `Pagar ${intentTotals ? fmtEur(intentTotals.total) : ''}`}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Aviso para inscripciones pagadas: sólo la directiva puede cancelarlas ──
export function PaidNotice({ variant = 'light', compact = false }) {
  const dark = variant === 'dark'
  return (
    <div style={{
      padding: compact ? '6px 10px' : '0.75rem 0.9rem',
      background: dark ? 'rgba(16,185,129,0.12)' : 'rgba(16,185,129,0.08)',
      border: `1px solid ${dark ? 'rgba(16,185,129,0.35)' : 'rgba(16,185,129,0.3)'}`,
      borderRadius: compact ? 9 : 12,
      textAlign: compact ? 'right' : 'center',
      maxWidth: compact ? 170 : 'none',
      marginBottom: compact ? 0 : '0.5rem',
      fontSize: compact ? '0.62rem' : '0.8rem', lineHeight: 1.4, fontWeight: 600,
      color: dark ? '#34d399' : '#047857',
    }}>
      ✅ Asistencia confirmada. Para cancelar, contacta con la directiva.
    </div>
  )
}

// ─── Justificante de pago (visible para el fallero cuando pagado === true) ───
export function PaymentReceipt({ inscription, variant = 'dark' }) {
  if (!inscription?.pagado) return null
  const light = variant === 'light'
  const txt   = light ? '#111827' : 'white'
  const muted = light ? '#6B7280' : 'rgba(255,255,255,0.55)'
  const d = inscription.pagadoAt?.toDate ? inscription.pagadoAt.toDate() : null
  const fecha = d
    ? d.toLocaleString('es-ES', { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Procesando…'
  const total = inscription.totalConComision != null
    ? Number(inscription.totalConComision).toFixed(2).replace('.', ',')
    : '—'
  const gastos = Number(inscription.gastosGestion ?? 0)
  // Pagado por + personas apuntadas: modelo de grupo (pedidoResumen) o clásico (titular + acompañantes)
  const resumen  = inscription.pedidoResumen ?? null
  const pagadoPor = resumen?.pagadorNombre ?? inscription.pagadorNombre ?? inscription.nombre ?? '—'
  const personas = resumen
    ? resumen.asistentes.map(a => ({ nombre: a.nombre, detalle: `${a.tipo === 'invitado' ? 'invitado' : a.tipo === 'hijo' ? 'hijo/a' : 'fallero/a'} · ${a.categoria === 'nino' ? 'infantil' : 'adulto'}` }))
    : getPersons(inscription).map(p => ({ nombre: p.nombre, detalle: p.isPayer ? 'titular' : p.tipo === 'censo_hijo' ? 'hijo/a' : p.tipo === 'manual' ? 'invitado' : 'fallero/a' }))
  return (
    <div style={{ padding: '0.9rem 1rem', background: 'rgba(16,185,129,0.1)', border: '1.5px solid rgba(16,185,129,0.45)', borderRadius: 14, marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>
        <span style={{ fontSize: '1.5rem', lineHeight: 1 }}>✅</span>
        <span style={{ fontSize: '1rem', fontWeight: 800, color: GREEN }}>Pagado: {total} €</span>
        <span style={{ fontSize: '0.68rem', color: muted }}>· gastos de gestión {gastos.toFixed(2).replace('.', ',')} €</span>
      </div>
      {inscription.eventoTitulo && <div style={{ fontSize: '0.8rem', fontWeight: 700, color: txt, marginBottom: 4 }}>🎟️ {inscription.eventoTitulo}</div>}
      <div style={{ fontSize: '0.75rem', color: muted, lineHeight: 1.6 }}>
        <div>👤 Pagado por: <span style={{ color: txt, fontWeight: 600 }}>{pagadoPor}</span></div>
        <div style={{ marginTop: 2 }}>👥 Personas apuntadas ({personas.length}):</div>
        <ul style={{ margin: '2px 0 4px', paddingLeft: '1.1rem' }}>
          {personas.map((p, i) => <li key={i}><span style={{ color: txt }}>{p.nombre}</span> <span style={{ opacity: 0.7 }}>· {p.detalle}</span></li>)}
        </ul>
        <div>📅 {fecha}</div>
        {inscription.stripePaymentId && (
          <div style={{ wordBreak: 'break-all' }}>🧾 ID transacción: <span style={{ fontFamily: 'monospace', color: txt }}>{inscription.stripePaymentId}</span></div>
        )}
      </div>
    </div>
  )
}

// ─── Registration / Cancellation modal ───────────────────────────────────────
// Wrapper público que mete <Elements> alrededor — así cualquier hook
// `useStripe` / `useElements` dentro del modal tiene contexto. Los callers
// (CalendarView, Delegaciones, EventList) lo importan tal cual, sin saber
// que se está usando Stripe internamente.
function RegistrationModal(props) {
  // Punto ÚNICO de decisión: todos los callers (Dashboard, Calendario, Delegaciones,
  // DetalleEvento, lista) pasan por aquí. Evento con inscripción de grupo → modal nuevo.
  if (props.event?.inscripcionGrupo === true) {
    return <EventRegistrationModal event={props.event} onClose={props.onClose} onSuccess={props.onSuccess} />
  }
  return (
    <Elements stripe={stripePromise}>
      <RegistrationModalContent {...props} />
    </Elements>
  )
}

function RegistrationModalContent({ event, isRegistered, inscribedByOther = null, onClose, onSuccess, onCancelled }) {
  const { user, fallero } = useAuth()
  const isAdmin = fallero?.rol === 'admin'
  const myName  = fallero
    ? `${fallero.nombre} ${fallero.apellidos ?? ''}`.trim()
    : (user?.email?.split('@')[0] ?? 'Yo')

  const [adultos,    setAdultos]    = useState([]) // [{type, nombre, falleroId, uid}]
  const [ninos,      setNinos]      = useState([]) // [{type, nombre, falleroId, uid}]
  const [nota,       setNota]       = useState('')
  const [alergias,   setAlergias]   = useState('')
  const [status,     setStatus]     = useState(isRegistered ? 'duplicate' : 'clean')
  const [saving,     setSaving]     = useState(false)

  // Familia = mis familiaUids ∪ quienes me han añadido (vínculo automático y bidireccional)
  const { familiaUids, members: familiaMembers } = useFamilia(user?.uid, fallero?.familiaUids ?? [])
  const hijosNormalized = (fallero?.hijos ?? []).map(h => typeof h === 'string' ? { nombre: h, fechaNacimiento: null } : h)

  const [fallerosList,        setFallerosList]        = useState([])
  const [familyInscribedByUid, setFamilyInscribedByUid] = useState(new Map()) // normalizedName → uid
  const [inscritosCount, setInscritosCount] = useState(null)
  const [takenNames,     setTakenNames]     = useState(new Set())
  const [takenUids,      setTakenUids]      = useState(new Set())
  const [myIns,       setMyIns]     = useState(null)
  const [loadingMine, setLoadingMine] = useState(isRegistered)
  const [cancelling,  setCancelling] = useState(false)

  // Modify-count flow
  const [modMode,  setModMode]  = useState(false)
  const [newAcomp, setNewAcomp] = useState(0)
  const [updating, setUpdating] = useState(false)

  const [cancelErr,  setCancelErr]  = useState('')
  const [saveError,  setSaveError]  = useState('')

  // Admin external inscription
  const [showExt,   setShowExt]   = useState(false)
  const [extNombre, setExtNombre] = useState('')
  const [extEsHijo, setExtEsHijo] = useState(false)
  const [savingExt, setSavingExt] = useState(false)
  const [extDone,   setExtDone]   = useState(false)

  useEffect(() => {
    // Buscador de acompañantes: lee `directorio` (copia reducida y no sensible), NUNCA `falleros`
    getDocs(collection(db, 'directorio'))
      .then(snap => setFallerosList(snap.docs.map(d => ({ id: d.id, ...d.data() }))))
      .catch(() => {})
  }, [])

  // uid → nombre completo de cada familiar (del directorio, vía useFamilia)
  const familiaFalleros = useMemo(
    () => Object.fromEntries(familiaMembers.map(m => [m.uid, `${m.nombre ?? ''} ${m.apellidos ?? ''}`.trim()])),
    [familiaMembers],
  )

  useEffect(() => {
    const q = query(collection(db, 'inscripciones'), where('eventId', '==', event.id))
    return onSnapshot(q, snap => {
      setInscritosCount(snap.docs.reduce((s, d) => s + (countsForCapacity(d.data()) && d.data().uid !== user?.uid ? (d.data().totalPersonas ?? 1) : 0), 0))
      const names = new Set()
      const uids  = new Set()
      const fimByUid = new Map() // normalizedName → inscriber uid (family member)
      snap.forEach(d => {
        const data = d.data()
        const isFamilyMember = familiaUids.includes(data.uid)
        if (data.nombre) names.add(normalizeName(data.nombre))
        if (data.uid && data.uid !== 'manual') uids.add(data.uid)
        if (data.asistenteUid) uids.add(data.asistenteUid)                       // plaza del modelo de grupo
        if (data.asistenteNombre) names.add(normalizeName(data.asistenteNombre))
        ;(data.acompañantesAdultos ?? []).forEach(a => {
          if (a.nombre) { names.add(normalizeName(a.nombre)); if (isFamilyMember) fimByUid.set(normalizeName(a.nombre), data.uid) }
          if (a.uid)    uids.add(a.uid)
        })
        ;(data.acompañantesNinos ?? []).forEach(a => {
          if (a.nombre) { names.add(normalizeName(a.nombre)); if (isFamilyMember) fimByUid.set(normalizeName(a.nombre), data.uid) }
          if (a.uid)    uids.add(a.uid)
        })
      })
      setTakenNames(names)
      setTakenUids(uids)
      setFamilyInscribedByUid(fimByUid)
    })
  }, [event.id, familiaUids.join(',')]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isRegistered || !user?.uid) return
    getDocs(query(
      collection(db, 'inscripciones'),
      where('eventId', '==', event.id),
      where('uid', '==', user.uid),
    )).then(snap => {
      const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      const mine = docs.find(d => !d.esManual) ?? docs[0] ?? null
      setMyIns(mine)
      if (mine) setNewAcomp(mine.acompañantes ?? 0)
    }).finally(() => setLoadingMine(false))
  }, [event.id, user?.uid, isRegistered])

  const validAdultos = adultos.filter(a => a.type !== null)
  const validNinos   = ninos.filter(n => n.type !== null)

  // Census list: falleros + their hijos (sub-objects). Used by CompanionPicker.
  const censusList = useMemo(() => {
    const list = []
    for (const f of fallerosList) {
      const fullName = `${f.nombre ?? ''} ${f.apellidos ?? ''}`.trim()
      list.push({
        id: f.id,
        kind: 'adulto',
        nombre: fullName,
        fechaNacimiento: f.fechaNacimiento ?? null,
        falleroId: f.id,
        parentNombre: null,
      })
      const hijos = Array.isArray(f.hijos) ? f.hijos : []
      hijos.forEach((h, i) => {
        const nombre = typeof h === 'string' ? h : (h?.nombre ?? '')
        if (!nombre) return
        const fechaNacimiento = typeof h === 'object' ? (h?.fechaNacimiento ?? null) : null
        list.push({
          id: `${f.id}|h${i}`,
          kind: 'hijo',
          nombre,
          fechaNacimiento,
          falleroId: f.id,
          parentNombre: fullName,
        })
      })
    }
    return list
  }, [fallerosList])

  // Evento de pago: los falleros sólo se añaden desde el buscador del censo (nunca a mano);
  // lo escrito a mano es un EXTERNO y debe llevar nombre y apellidos.
  const paidEvent = event.precio != null && event.precio > 0
  const censusNames = useMemo(() => new Set(censusList.map(c => normalizeName(c.nombre))), [censusList])
  // Evento con precio pero SIN cobro online (pago en el casal): no se admiten externos desde la app.
  // Sólo se inscriben externos en eventos de pago online (pasan por Stripe + webhook) o gratuitos.
  const externalsBlocked = paidEvent && event.pagoApp !== true
  const externalError = (entry) => {
    if (entry.type !== 'manual') return ''
    if (externalsBlocked) return 'Los externos sólo se pueden inscribir en eventos con pago online. Contacta con la directiva.'
    if (!paidEvent) return ''
    const nombre = entry.nombre.trim()
    if (!nombre) return 'Escribe el nombre completo del externo'
    if (nombre.split(/\s+/).filter(Boolean).length < 2) return 'Escribe nombre y apellidos del externo'
    if (censusNames.has(normalizeName(nombre))) return 'Esta persona figura en el censo de la falla: búscala en el buscador para añadirla'
    return ''
  }

  // Lookup by uid (real or synthetic) → census entry — used for age/price logic.
  const censusById = useMemo(() => {
    const m = new Map()
    for (const c of censusList) m.set(c.id, c)
    return m
  }, [censusList])

  // Sub-lista del censo filtrada para el selector de "Acompañantes niños/as":
  // sólo hijos virtuales (kind === 'hijo') o usuarios con edad estricta < 14.
  // Ningún adulto/perfil sin fecha de nacimiento conocida aparecerá aquí.
  const childCensusList = useMemo(() => {
    return censusList.filter(c => {
      if (c.kind === 'hijo') return true
      const age = calcAgeFromDate(c.fechaNacimiento)
      return age != null && age < CHILD_AGE_LIMIT
    })
  }, [censusList])

  const occupiedUids = useMemo(() => {
    const set = new Set(takenUids)
    for (const a of [...adultos, ...ninos]) { if (a.uid) set.add(a.uid) }
    return set
  }, [takenUids, adultos, ninos])

  // Map normalizedName → "nombre del familiar que ya inscribió"
  const familyInscribedMap = useMemo(() => {
    const m = new Map()
    for (const [name, uid] of familyInscribedByUid) {
      m.set(name, familiaFalleros[uid] || 'tu familiar')
    }
    return m
  }, [familyInscribedByUid, familiaFalleros])

  const plazasTotal   = event.plazasTotal ?? null
  const disponibles   = plazasTotal != null ? Math.max(0, plazasTotal - (inscritosCount ?? 0)) : Infinity
  const totalPersonas = 1 + validAdultos.length + validNinos.length
  const wouldExceed   = plazasTotal != null && totalPersonas > disponibles
  const isAforoFull   = plazasTotal != null && disponibles <= 0
  const t             = EVENT_TYPES[event.tipo] ?? EVENT_TYPES.acto

  // Evento ya celebrado: congelado. Bloquea form, cancel y modificar.
  const isPast = isEventPast(event.fecha)

  // ¿Cuenta como niño en el cálculo de precios? Automático por EDAD EXACTA (fechaNacimiento
  // del directorio), sin importar en qué sección del formulario se haya puesto:
  //   · fallero con app: niño si ≤ 14 años; sin fecha de nacimiento → adulto
  //   · hijo del censo: por su fecha; sin fecha → niño
  //   · externo (manual): lo que declare el fallero (adulto / niño/a) — buena fe, no verificable
  // El servidor repite este cálculo (api/_lib/pricing.js) y es el que manda.
  const isChildEntry = useCallback((entry) => {
    const age = calcAgeFromDate(censusById.get(entry.uid)?.fechaNacimiento)
    if (entry.type === 'censo_hijo') return age == null || age < CHILD_AGE_LIMIT
    if (entry.type === 'censo_app')  return age != null && age < CHILD_AGE_LIMIT
    return entry.type === 'manual' && entry.categoria === 'nino'
  }, [censusById])

  // Edad del usuario principal → determina su tarifa por defecto.
  const myAge     = calcAgeFromDate(fallero?.fechaNacimiento)
  const myIsChild = myAge != null && myAge < CHILD_AGE_LIMIT
  const myDefaultPrice = event.precio == null
    ? null
    : (myIsChild ? (event.precioNino ?? event.precio) : event.precio)

  // Cálculo de precios dinámico por edad (controla catering)
  const priceBreakdown = useMemo(() => {
    if (event.precio == null) return null
    const precioAdulto = event.precio
    const precioNino   = event.precioNino != null ? event.precioNino : event.precio

    let nAdultos = 0, nNinos = 0

    // Usuario principal (yo) — preselecciona tarifa por edad del perfil
    if (myIsChild) nNinos++
    else nAdultos++

    // Sección "Acompañantes adultos" — detectar edad
    for (const a of validAdultos) {
      if (isChildEntry(a)) nNinos++
      else nAdultos++
    }
    // Sección "Acompañantes niños/as" — siempre niño
    for (const n of validNinos) {
      if (isChildEntry(n)) nNinos++
      else nAdultos++
    }

    const total = nAdultos * precioAdulto + nNinos * precioNino
    return { total, nAdultos, nNinos, precioAdulto, precioNino, distinct: precioAdulto !== precioNino }
  }, [event.precio, event.precioNino, myIsChild, validAdultos, validNinos, isChildEntry])

  const totalCost = priceBreakdown?.total ?? null

  // Lo único que se envía al servidor para cobrar: QUIÉN va. El desglose adulto/niño lo decide él.
  const paymentCompanions = useMemo(
    () => [...validAdultos, ...validNinos].map(c => (
      c.type === 'manual'
        ? { type: 'manual', categoria: c.categoria === 'nino' ? 'nino' : 'adulto' }   // externo_adulto / externo_nino
        : { type: c.type, uid: c.uid ?? null }
    )),
    [validAdultos, validNinos],
  )

  const adultoErrors = useMemo(() => {
    const seen = new Set()
    return adultos.map(a => {
      if (a.type === null) return ''
      if (a.type === 'manual' && !a.nombre.trim()) return 'Escribe el nombre del acompañante'
      if (externalError(a)) return externalError(a)
      const key = normalizeName(a.nombre)
      if (!key) return ''
      if (seen.has(key)) return 'Nombre repetido en el formulario'
      seen.add(key)
      if ((a.type === 'censo_app' || a.type === 'censo_hijo') && takenUids.has(a.uid)) {
        const por = familyInscribedMap.get(key)
        return por ? `Ya inscrito por ${por}` : 'Esta persona ya figura en la lista.'
      }
      if (familyInscribedMap.has(key)) return `Ya inscrito por ${familyInscribedMap.get(key)}`
      if (takenNames.has(key)) return 'Esta persona ya figura en la lista. Revisa si un familiar ya la ha apuntado.'
      return ''
    })
  }, [adultos, takenNames, takenUids, familyInscribedMap, paidEvent, censusNames]) // eslint-disable-line react-hooks/exhaustive-deps

  const ninoErrors = useMemo(() => {
    const seenAdultos = new Set(
      adultos.filter(a => a.type !== null).map(a => normalizeName(a.nombre)).filter(Boolean)
    )
    const seen = new Set()
    return ninos.map(n => {
      if (n.type === null) return ''
      if (n.type === 'manual' && !n.nombre.trim()) return 'Escribe el nombre del acompañante'
      if (externalError(n)) return externalError(n)
      const key = normalizeName(n.nombre)
      if (!key) return ''
      if (seen.has(key) || seenAdultos.has(key)) return 'Nombre repetido en el formulario'
      seen.add(key)
      if ((n.type === 'censo_app' || n.type === 'censo_hijo') && takenUids.has(n.uid)) {
        const por = familyInscribedMap.get(key)
        return por ? `Ya inscrito por ${por}` : 'Esta persona ya figura en la lista.'
      }
      if (familyInscribedMap.has(key)) return `Ya inscrito por ${familyInscribedMap.get(key)}`
      if (takenNames.has(key)) return 'Esta persona ya figura en la lista. Revisa si un familiar ya la ha apuntado.'
      return ''
    })
  }, [ninos, adultos, takenNames, takenUids, familyInscribedMap, paidEvent, censusNames]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasPendingEntries  = [...adultos, ...ninos].some(e => e.type === null)
  const hasCompanionErrors = adultoErrors.some(Boolean) || ninoErrors.some(Boolean) || hasPendingEntries

  // writeInscription: lógica atómica de escritura en Firestore.
  //   - Eventos gratuitos / pago en casal: writeInscription() → inscripción definitiva.
  //   - Eventos de pago online: writeInscription({ pending: true }) ANTES de cobrar (reserva
  //     la plaza como pendiente). El cobro lo confirma el webhook de Stripe, que es quien
  //     escribe pagado:true e importes. Aquí el cliente nunca escribe campos financieros.
  // Devuelve { ok, error }.
  const writeInscription = async (opts = null) => {
    const pending = opts?.pending === true
    if (saving) return { ok: false, error: 'En curso' }
    if (isPast) {
      setSaveError('Este evento ya se ha celebrado. No es posible realizar nuevas inscripciones.')
      return { ok: false, error: 'past' }
    }
    if (event.fechaLimite && Date.now() > new Date(`${event.fechaLimite}T23:59:59`).getTime()) {
      setSaveError('Las inscripciones están cerradas para este evento.')
      return { ok: false, error: 'closed' }
    }
    if (wouldExceed || isAforoFull || hasCompanionErrors) {
      setSaveError('Revisa el formulario antes de confirmar.')
      return { ok: false, error: 'validation' }
    }
    // Candado: sin cobro online en un evento de pago, jamás se guarda una inscripción con externos
    if (externalsBlocked && [...validAdultos, ...validNinos].some(c => c.type === 'manual')) {
      setSaveError('Los externos sólo se pueden inscribir en eventos con pago online. Contacta con la directiva.')
      return { ok: false, error: 'externos-bloqueados' }
    }
    setSaving(true)
    setSaveError('')
    try {
      const snap = await getDocs(query(collection(db, 'inscripciones'), where('eventId', '==', event.id)))
      if (plazasTotal) {
        // Aforo: confirmadas + reservas pendientes recientes (no abandonadas); mi propia pendiente se reemplaza
        const live = snap.docs.reduce((s, d) => {
          const x = d.data()
          return s + (countsForCapacity(x) && !(x.uid === user.uid && !x.esManual) ? (x.totalPersonas ?? 1) : 0)
        }, 0)
        if (live + totalPersonas > plazasTotal) {
          setInscritosCount(live); setSaving(false)
          return { ok: false, error: 'aforo' }
        }
      }

      // UID duplicate guard (race-condition safety)
      if (snap.docs.some(d => d.data().uid === user.uid && !d.data().esManual && !isPendingPayment(d.data()))) {
        setSaveError('Ya estás inscrito en este evento.')
        setSaving(false)
        return { ok: false, error: 'duplicate-uid' }
      }

      // Defensa cross-device: ¿alguien ya me ha apuntado como acompañante?
      // Compruebo por uid (más fiable) y por nombre normalizado contra el snapshot fresco.
      {
        const myNorm = normalizeName(myName)
        for (const d of snap.docs) {
          const data = d.data()
          if (data.uid === user.uid && !data.esManual) continue
          const comps = [
            ...(Array.isArray(data.acompañantesAdultos) ? data.acompañantesAdultos : []),
            ...(Array.isArray(data.acompañantesNinos)   ? data.acompañantesNinos   : []),
          ]
          const matchUid  = comps.some(c => c?.uid === user.uid)
          const matchName = myNorm && comps.some(c => c?.nombre && normalizeName(c.nombre) === myNorm)
          if (matchUid || matchName) {
            const firstName = (data.nombre ?? '').split(' ')[0] || 'Otro fallero'
            const created = data.createdAt?.toDate ? data.createdAt.toDate() : (data.createdAt ? new Date(data.createdAt) : null)
            const fechaTxt = created ? created.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' }) : null
            setSaveError(`${firstName} ya te ha apuntado a este evento${fechaTxt ? ` el ${fechaTxt}` : ''}. No puedes inscribirte de nuevo.`)
            setSaving(false)
            return { ok: false, error: 'inscribed-by-other' }
          }
        }
      }

      // Companion name collision (live re-check against fresh snapshot)
      const liveNames = new Set()
      const liveUids  = new Set()
      snap.forEach(d => {
        const data = d.data()
        if (data.nombre) liveNames.add(normalizeName(data.nombre))
        if (data.uid && data.uid !== 'manual') liveUids.add(data.uid)
        ;(data.acompañantesAdultos ?? []).forEach(a => {
          if (a.nombre) liveNames.add(normalizeName(a.nombre))
          if (a.uid)    liveUids.add(a.uid)
        })
        ;(data.acompañantesNinos ?? []).forEach(a => {
          if (a.nombre) liveNames.add(normalizeName(a.nombre))
          if (a.uid)    liveUids.add(a.uid)
        })
      })
      const allCompanions = [...validAdultos, ...validNinos]
      for (const c of allCompanions) {
        const nombre = c.nombre.trim() || (c.type === 'manual' ? 'Acompañante' : c.nombre)
        if (c.uid && liveUids.has(c.uid)) {
          setSaveError(`El acompañante "${nombre}" ya ha sido inscrito por otra persona.`)
          setSaving(false)
          return { ok: false, error: 'companion-collision' }
        }
        if (liveNames.has(normalizeName(nombre))) {
          setSaveError(`El acompañante "${nombre}" ya ha sido inscrito por otra persona.`)
          setSaving(false)
          return { ok: false, error: 'companion-collision' }
        }
      }

      const numeroOrden = snap.docs.length + 1
      let extN = 0   // contador de externos (ext_1, ext_2…)
      const payload = {
        eventId:      event.id,
        eventoTitulo: event.titulo,
        uid:          user.uid,
        nombre:       myName || 'Fallero',
        numFallero:   fallero?.numero ?? null,
        esHijo:       false,
        esManual:     false,
        // Se reparten por tarifa real (edad / categoría declarada del externo), no por la sección
        // del formulario, para que los contadores adulto/niño de administración cuadren con lo cobrado.
        acompañantesAdultos: allCompanions.filter(c => !isChildEntry(c)).map(a => ({
          nombre:       a.nombre.trim() || 'Adulto',
          tipoRegistro: a.type,
          categoria:    a.type === 'manual' ? 'adulto' : null,
          falleroId:    a.falleroId ?? null,
          uid:          a.uid ?? null,
        })),
        acompañantesNinos: allCompanions.filter(c => isChildEntry(c)).map(n => ({
          nombre:       n.nombre.trim() || 'Niño/a',
          tipoRegistro: n.type,
          categoria:    n.type === 'manual' ? 'nino' : null,
          falleroId:    n.falleroId ?? null,
          uid:          n.uid ?? null,
        })),
        // Beneficiarios: personas cuya entrada paga este usuario. `beneficiariosUids`
        // (sólo usuarios reales de la app) permite consultarlos con array-contains.
        beneficiarios: allCompanions.map((c) => ({
          id:     c.uid ?? `ext_${++extN}`,   // clave en checkInEstado: uid, o ext_1, ext_2… para externos
          uid:    c.type === 'censo_app' ? (c.uid ?? null) : null,
          nombre: c.nombre.trim() || 'Acompañante',
          tipo:   c.type,
        })),
        beneficiariosUids: allCompanions
          .filter(c => c.type === 'censo_app' && c.uid)
          .map(c => c.uid),
        acompañantes:  validAdultos.length + validNinos.length,
        totalPersonas,
        nota:          nota.trim() || null,
        alergias:      (['comida', 'cena'].includes(event.tipo)) ? (alergias.trim() || null) : null,
        telefono:      fallero?.telefono ?? null,
        numeroOrden,
        createdAt:     serverTimestamp(),
        // Eventos de pago: la plaza queda reservada como pendiente. Los campos financieros
        // (pagado, pagadoAt, stripePaymentId, importes) los escribe SÓLO el webhook de Stripe;
        // las reglas de Firestore impiden que el cliente los escriba.
        ...(pending && { estadoPago: 'pendiente' }),
      }
      await setDoc(doc(db, 'inscripciones', `${user.uid}_${event.id}`), payload)
      if (pending) {
        setSaving(false)   // el pago sigue en curso; la UI se cierra al confirmar el webhook
        return { ok: true }
      }
      setStatus('saved')
      setTimeout(onSuccess, 900)
      return { ok: true }
    } catch (err) {
      const msg = err?.message ?? ''
      const isPermission = msg.includes('permission') || msg.includes('PERMISSION') || err?.code === 'permission-denied'
      const isOffline    = msg.includes('ERR_BLOCKED') || msg.includes('Failed to fetch') || err?.code === 'unavailable'
      const friendly =
        isPermission ? 'Sin permisos para inscribirse. Contacta con la directiva.' :
        isOffline    ? 'Sin conexión. Comprueba tu red e inténtalo de nuevo.' :
        msg || 'Error al guardar la inscripción. Inténtalo de nuevo.'
      setSaveError(friendly)
      setSaving(false)
      return { ok: false, error: friendly }
    }
  }

  // Pago fallido/rechazado: libera la plaza reservada (el dueño puede borrar su inscripción).
  const abortPendingInscription = async () => {
    try { await deleteDoc(doc(db, 'inscripciones', `${user.uid}_${event.id}`)) } catch { /* sin cobro: nada que revisar */ }
  }

  // Form submit. Cubre dos casos:
  //   - Evento gratuito → writeInscription() directo
  //   - Evento con precio pero pagoApp OFF → writeInscription(), pago físico en casal
  //   - Evento con pagoApp ON → defensa: ese caso no usa handleSubmit, va por
  //     EventPaymentSection → webhook. Si llega aquí, abortar.
  const handleSubmit = (e) => {
    e.preventDefault()
    if (event.pagoApp === true && event.precio != null && event.precio > 0) {
      setSaveError('Este evento requiere pago online. Completa el cobro para confirmar.')
      return
    }
    writeInscription()
  }

  const handleCancel = async () => {
    if (!myIns || cancelling) return
    if (isPast) {
      setCancelErr('No puedes anular: el evento ya se ha celebrado y tu inscripción queda consolidada en el histórico.')
      return
    }
    setCancelling(true)
    setCancelErr('')
    try {
      await deleteDoc(doc(db, 'inscripciones', myIns.id))
      setStatus('cancelled')
      setTimeout(() => onCancelled(event.id), 800)
    } catch (err) {
      setCancelErr(err?.message || 'Error al anular. Inténtalo de nuevo.')
    } finally { setCancelling(false) }
  }

  const handleModify = async () => {
    if (!myIns || updating) return
    if (paidEvent && !isAdmin) {
      setCancelErr('En los eventos de pago no se puede modificar el número de asistentes sin pasar por el pago. Contacta con la directiva.')
      return
    }
    if (myIns.pagado === true) {
      setCancelErr('Esta inscripción ya está pagada: no se pueden modificar los asistentes. Contacta con la directiva.')
      return
    }
    if (isPast) {
      // Modificar acompañantes también queda congelado en eventos pasados
      setCancelErr('No puedes modificar: el evento ya se ha celebrado.')
      return
    }
    setUpdating(true)
    try {
      await updateDoc(doc(db, 'inscripciones', myIns.id), {
        acompañantes: newAcomp,
        totalPersonas: 1 + newAcomp,
      })
      setMyIns(prev => ({ ...prev, acompañantes: newAcomp, totalPersonas: 1 + newAcomp }))
      setModMode(false)
    } catch {} finally { setUpdating(false) }
  }

  const handleExternal = async (e) => {
    e.preventDefault()
    const nombre = extNombre.trim()
    if (!nombre || savingExt) return
    setSavingExt(true)
    try {
      await addDoc(collection(db, 'inscripciones'), {
        eventId: event.id, eventoTitulo: event.titulo,
        uid: 'manual', nombre, numFallero: '—',
        esHijo: extEsHijo, esManual: true,
        ...(paidEvent && { pagoManual: true }),   // alta por admin en evento de pago: pago manual / efectivo
        acompañantes: 0, totalPersonas: 1,
        nota: null, alergias: null, createdAt: serverTimestamp(),
      })
      setExtDone(true)
      setTimeout(() => { setExtDone(false); setExtNombre(''); setExtEsHijo(false); setShowExt(false) }, 1400)
    } catch {} finally { setSavingExt(false) }
  }

  const showAdminSection = isAdmin && status !== 'saved' && status !== 'cancelled'

  return (
    <Overlay onClose={onClose} scrollable>
      <div style={{ width: '40px', height: '4px', background: 'rgba(255,255,255,0.12)', borderRadius: '2px', margin: '0 auto 1.25rem' }} />

      {/* Event header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '1.25rem' }}>
        <div style={{ width: '50px', height: '50px', flexShrink: 0, background: `${t.color}1a`, border: `1px solid ${t.color}28`, borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.4rem' }}>
          {t.emoji}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: '800', color: 'white', lineHeight: 1.25 }}>{event.titulo}</h3>
          <p style={{ margin: '0.15rem 0 0', fontSize: '0.75rem', color: 'rgba(255,255,255,0.38)', textTransform: 'capitalize' }}>
            {fmtDate(event.fecha)}{fmtTime(event.fecha) && ` · ${fmtTime(event.fecha)}`}
          </p>
        </div>
        <button onClick={onClose} style={{ background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '10px', padding: '0.5rem', color: 'rgba(255,255,255,0.35)', display: 'flex', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto' }}>
          <X size={18} />
        </button>
      </div>

      {/* ── Evento pasado: ya celebrado, congelado ─── */}
      {isPast && !isRegistered && status === 'clean' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '1.5rem 1rem 0.5rem', gap: '0.85rem' }}>
          <div style={{ width: '58px', height: '58px', background: 'rgba(156,163,175,0.15)', border: '1.5px solid rgba(156,163,175,0.35)', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.6rem' }}>
            📅
          </div>
          <div style={{ textAlign: 'center' }}>
            <p style={{ margin: 0, fontWeight: 800, fontSize: '0.95rem', color: 'white' }}>
              Evento ya celebrado
            </p>
            <p style={{ margin: '0.45rem 0 0', fontSize: '0.83rem', color: 'rgba(255,255,255,0.55)', lineHeight: 1.45 }}>
              Este evento ya se ha celebrado. No es posible realizar nuevas inscripciones.
            </p>
          </div>
          <button type="button" onClick={onClose}
            style={{ marginTop: '0.4rem', minWidth: 140, minHeight: 44, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '10px', color: 'rgba(255,255,255,0.6)', fontSize: '0.82rem', fontWeight: '700', cursor: 'pointer' }}>
            Entendido
          </button>
        </div>
      )}

      {/* ── Bloqueado: otro fallero ya me apuntó como acompañante ─── */}
      {!isPast && inscribedByOther && !isRegistered && status === 'clean' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '1.5rem 1rem 0.5rem', gap: '0.85rem' }}>
          <div style={{ width: '58px', height: '58px', background: 'rgba(99,102,241,0.15)', border: '1.5px solid rgba(99,102,241,0.35)', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.6rem' }}>
            🔒
          </div>
          <div style={{ textAlign: 'center' }}>
            <p style={{ margin: 0, fontWeight: 800, fontSize: '0.95rem', color: 'white' }}>
              Ya te han apuntado a este evento
            </p>
            <p style={{ margin: '0.45rem 0 0', fontSize: '0.83rem', color: 'rgba(255,255,255,0.55)', lineHeight: 1.45 }}>
              <strong style={{ color: '#a5b4fc', fontWeight: 700 }}>{inscribedByOther.byName}</strong> te ha apuntado a este evento{inscribedByOther.byDate ? <> el <strong style={{ color: 'white', fontWeight: 700 }}>{inscribedByOther.byDate}</strong></> : null}.
            </p>
            <p style={{ margin: '0.6rem 0 0', fontSize: '0.72rem', color: 'rgba(255,255,255,0.35)', lineHeight: 1.5 }}>
              Si necesitas anular tu plaza, pídele que lo haga desde su perfil.
            </p>
          </div>
          <button type="button" onClick={onClose}
            style={{ marginTop: '0.4rem', minWidth: 140, minHeight: 44, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '10px', color: 'rgba(255,255,255,0.6)', fontSize: '0.82rem', fontWeight: '700', cursor: 'pointer' }}>
            Entendido
          </button>
        </div>
      )}

      {/* ── Duplicate: my inscription + modify / cancel ─── */}
      {status === 'duplicate' && (
        <div>
          <p style={{ margin: '0 0 0.75rem', fontSize: '0.78rem', fontWeight: '700', color: GREEN, letterSpacing: '0.04em' }}>
            {event.pagoApp === true && myIns && myIns.pagado !== true
              ? '⏳ Pago pendiente de confirmación. Si ya has pagado, se confirmará sola en unos instantes; si no, puedes anularla.'
              : '✅ Tu inscripción confirmada:'}
          </p>
          {loadingMine ? (
            <div style={{ textAlign: 'center', padding: '1rem', color: 'rgba(255,255,255,0.3)', fontSize: '0.85rem' }}>Cargando…</div>
          ) : myIns ? (
            <div>
              <PaymentReceipt inscription={myIns} />
              <div style={{ padding: '0.85rem 1rem', background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: '14px', marginBottom: '0.75rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', marginBottom: modMode ? '0.9rem' : 0 }}>
                  <span style={{ fontSize: '1.1rem' }}>👤</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: '0.9rem', fontWeight: '700', color: 'white' }}>{myIns.nombre}</div>
                    <div style={{ fontSize: '0.73rem', color: GREEN, marginTop: 2 }}>
                      {(myIns.acompañantes ?? 0) > 0
                        ? `Tú + ${myIns.acompañantes} acompañante${myIns.acompañantes > 1 ? 's' : ''} · Total ${1 + myIns.acompañantes} personas`
                        : 'Solo tú · 1 persona confirmada'}
                    </div>
                  </div>
                </div>
                {modMode && (
                  <div style={{ paddingTop: '0.9rem', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                    <label style={{ ...sharedLabel, marginBottom: '0.5rem' }}>Nuevo número de acompañantes</label>
                    <select
                      value={newAcomp}
                      onChange={e => setNewAcomp(Number(e.target.value))}
                      style={{ ...sharedInput, marginBottom: '0.75rem', cursor: 'pointer' }}
                    >
                      {[0,1,2,3,4,5].map(n => (
                        <option key={n} value={n} style={{ background: CARD }}>
                          {n === 0 ? '0 acompañantes (solo yo)' : `${n} acompañante${n > 1 ? 's' : ''} · ${1+n} personas`}
                        </option>
                      ))}
                    </select>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <button type="button" onClick={handleModify} disabled={updating}
                        style={{ flex: 1, minHeight: '42px', background: updating ? 'rgba(212,175,55,0.2)' : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: '10px', color: 'white', fontSize: '0.85rem', fontWeight: '700', cursor: updating ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
                      >
                        {updating ? <Loader2 size={15} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : '💾 Confirmar'}
                      </button>
                      <button type="button" onClick={() => setModMode(false)}
                        style={{ minHeight: '42px', padding: '0 1rem', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '10px', color: 'rgba(255,255,255,0.5)', fontSize: '0.82rem', fontWeight: '600', cursor: 'pointer' }}
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                )}
              </div>
              {!modMode && !isPast && myIns.pagado === true && <PaidNotice variant="dark" />}
              {!modMode && !isPast && myIns.pagado !== true && (
                <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}>
                  {/* Evento de pago: sumar asistentes exige pasar por el pago (sólo admin lo cambia a mano) */}
                  {(!paidEvent || isAdmin) && <button type="button" onClick={() => { setNewAcomp(myIns.acompañantes ?? 0); setModMode(true) }}
                    style={{ flex: 1, minHeight: '44px', background: 'rgba(212,175,55,0.08)', border: '1px solid rgba(212,175,55,0.25)', borderRadius: '10px', color: GOLD, fontSize: '0.82rem', fontWeight: '700', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
                  >
                    ✏️ Modificar número
                  </button>}
                  <button type="button" onClick={handleCancel} disabled={cancelling}
                    style={{ flex: 1, minHeight: '44px', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '10px', color: RED, fontSize: '0.82rem', fontWeight: '700', cursor: cancelling ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
                  >
                    {cancelling ? <Loader2 size={14} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : <><X size={13} /> Anular</>}
                  </button>
                </div>
              )}
              {isPast && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '0.7rem 0.9rem', background: 'rgba(16,185,129,0.08)', border: '1.5px solid rgba(16,185,129,0.3)', borderRadius: 12, marginBottom: '0.5rem' }}>
                  <span style={{ fontSize: '1rem' }}>✓</span>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: GREEN, letterSpacing: '0.01em' }}>
                    Inscripción consolidada (evento pasado)
                  </span>
                </div>
              )}
            </div>
          ) : null}
          {cancelErr && (
            <p style={{ margin: '0.5rem 0 0', fontSize: '0.72rem', color: RED, textAlign: 'center' }}>
              ⚠️ {cancelErr}
            </p>
          )}
          {!isPast && (
            <p style={{ margin: '0.5rem 0 0', fontSize: '0.7rem', color: 'rgba(255,255,255,0.22)', textAlign: 'center' }}>
              Al anular, la plaza queda libre automáticamente.
            </p>
          )}
        </div>
      )}

      {/* ── Cancelled ─── */}
      {status === 'cancelled' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '2rem 1rem', gap: '0.75rem' }}>
          <div style={{ width: '58px', height: '58px', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Check size={28} color="rgba(255,255,255,0.5)" strokeWidth={2.5} />
          </div>
          <p style={{ margin: 0, fontWeight: '800', fontSize: '1rem', color: 'rgba(255,255,255,0.55)' }}>
            Inscripción anulada correctamente
          </p>
        </div>
      )}

      {/* ── Pago confirmado (webhook) ─── */}
      {status === 'paid' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '1.25rem 0 0.25rem', gap: '0.85rem' }}>
          <div style={{ width: '58px', height: '58px', background: `${GREEN}18`, border: `1px solid ${GREEN}35`, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Check size={28} color={GREEN} strokeWidth={2.5} />
          </div>
          <p style={{ margin: 0, fontWeight: '800', fontSize: '1.05rem', color: GREEN }}>Pago confirmado 🎉</p>
          <p style={{ margin: 0, fontSize: '0.8rem', color: 'rgba(255,255,255,0.55)', textAlign: 'center' }}>
            Tu inscripción a <strong style={{ color: 'white' }}>{event.titulo}</strong> está confirmada. La tienes en «Check-in».
          </p>
          <div style={{ width: '100%' }}>
            {myIns ? <PaymentReceipt inscription={myIns} /> : <p style={{ fontSize: '0.78rem', color: 'rgba(255,255,255,0.45)', textAlign: 'center' }}>Justificante disponible en unos instantes…</p>}
          </div>
          <button type="button" onClick={onSuccess}
            style={{ width: '100%', minHeight: 50, background: `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: 14, color: 'white', fontSize: '1rem', fontWeight: 800, cursor: 'pointer' }}>
            Entendido
          </button>
        </div>
      )}

      {/* ── Saved ─── */}
      {status === 'saved' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '2rem 1rem', gap: '0.75rem' }}>
          <div style={{ width: '58px', height: '58px', background: `${GREEN}18`, border: `1px solid ${GREEN}35`, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Check size={28} color={GREEN} strokeWidth={2.5} />
          </div>
          <p style={{ margin: 0, fontWeight: '800', fontSize: '1rem', color: GREEN }}>
            ¡{totalPersonas > 1 ? `${totalPersonas} personas inscritas` : 'Inscripción confirmada'}! 🎉
          </p>
        </div>
      )}

      {/* ── Form (clean) ─── */}
      {status === 'clean' && !inscribedByOther && !isPast && (
        <form onSubmit={handleSubmit}>
          {plazasTotal && inscritosCount !== null && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.6rem 0.9rem', background: isAforoFull ? 'rgba(206,17,38,0.1)' : 'rgba(255,255,255,0.04)', border: `1px solid ${isAforoFull ? 'rgba(206,17,38,0.3)' : 'rgba(255,255,255,0.08)'}`, borderRadius: '10px', marginBottom: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Users size={13} color={isAforoFull ? RED : 'rgba(255,255,255,0.4)'} />
                <span style={{ fontSize: '0.78rem', color: isAforoFull ? RED : 'rgba(255,255,255,0.45)' }}>
                  {isAforoFull ? 'Aforo completo' : `${disponibles} ${disponibles === 1 ? 'plaza disponible' : 'plazas disponibles'}`}
                </span>
              </div>
              <span style={{ fontSize: '0.72rem', fontWeight: '700', color: isAforoFull ? RED : GOLD }}>
                {inscritosCount} / {plazasTotal}
              </span>
            </div>
          )}
          {isAforoFull ? (
            <div style={{ display: 'flex', gap: '0.65rem', padding: '1rem 1.1rem', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '14px' }}>
              <AlertCircle size={20} color={RED} style={{ flexShrink: 0, marginTop: '1px' }} />
              <div>
                <p style={{ margin: 0, fontWeight: '800', fontSize: '0.92rem', color: RED }}>Lo sentimos, aforo completo</p>
                <p style={{ margin: '0.3rem 0 0', fontSize: '0.78rem', color: 'rgba(255,255,255,0.38)', lineHeight: 1.4 }}>
                  No quedan plazas disponibles para este evento.
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Fixed "yo" row */}
              <label style={{ ...sharedLabel, marginBottom: '0.6rem' }}>Tu inscripción</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', padding: '0.75rem 1rem', background: 'rgba(212,175,55,0.08)', border: '1.5px solid rgba(212,175,55,0.3)', borderRadius: '14px', marginBottom: '0.75rem' }}>
                <span style={{ fontSize: '1.2rem' }}>{myIsChild ? '🧒' : '👤'}</span>
                <span style={{ flex: 1, fontSize: '0.9rem', fontWeight: '600', color: GOLD, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {myName} <span style={{ fontSize: '0.7rem', color: 'rgba(255,255,255,0.3)', fontWeight: 400 }}>· tú</span>
                </span>
                {myDefaultPrice != null && (
                  <span style={{ fontSize: '0.62rem', fontWeight: 800, letterSpacing: '0.06em', color: myIsChild ? '#818cf8' : GOLD, background: myIsChild ? 'rgba(99,102,241,0.15)' : 'rgba(212,175,55,0.18)', border: `1px solid ${myIsChild ? 'rgba(99,102,241,0.3)' : 'rgba(212,175,55,0.35)'}`, borderRadius: 6, padding: '3px 7px', whiteSpace: 'nowrap' }}>
                    {myIsChild ? 'NIÑO/A' : 'ADULTO'} · {myDefaultPrice} €
                  </span>
                )}
                <Check size={14} color={GOLD} strokeWidth={3} />
              </div>

              {/* ── Adult companions ───────────────────────────── */}
              <label style={{ ...sharedLabel, marginBottom: '0.5rem' }}>👤 Acompañantes adultos</label>
              {adultos.map((a, i) => {
                const pickerOccupied = new Set(occupiedUids)
                if (a.uid) pickerOccupied.delete(a.uid)
                return (
                  <div key={i} style={{ marginBottom: adultoErrors[i] ? '0.15rem' : '0.4rem' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'flex-start' }}>
                      <div style={{ flex: 1 }}>
                        <CompanionPicker
                          value={a}
                          onChange={val => { const next = [...adultos]; next[i] = val; setAdultos(next) }}
                          fallerosList={censusList}
                          externalOnly={paidEvent}
                          externalsBlocked={externalsBlocked}
                          categoriaDefault="adulto"
                          ageLabel={event.precio != null ? (v => (isChildEntry(v) ? 'NIÑO/A' : 'ADULTO')) : null}
                          occupiedUids={pickerOccupied}
                          error={adultoErrors[i]}
                          placeholder={`Buscar adulto ${i + 1}…`}
                        />
                      </div>
                      <button type="button" onClick={() => setAdultos(adultos.filter((_, j) => j !== i))}
                        style={{ background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.2)', borderRadius: '8px', padding: '0.65rem 0.55rem', color: 'rgba(220,38,38,0.7)', cursor: 'pointer', display: 'flex', alignItems: 'center', minHeight: 'auto', minWidth: 'auto', flexShrink: 0 }}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                    {adultoErrors[i] && (
                      <p style={{ margin: '3px 0 5px', fontSize: '0.68rem', color: RED, paddingLeft: 2 }}>
                        ⚠️ {adultoErrors[i]}
                      </p>
                    )}
                  </div>
                )
              })}
              <button type="button" onClick={() => setAdultos([...adultos, { type: null, nombre: '', falleroId: null, uid: null }])}
                style={{ width: '100%', background: 'rgba(255,255,255,0.04)', border: '1px dashed rgba(255,255,255,0.14)', borderRadius: '10px', padding: '0.45rem', color: 'rgba(255,255,255,0.4)', fontSize: '0.78rem', fontWeight: '600', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', minHeight: 'auto', marginBottom: '1rem' }}>
                + Añadir adulto
              </button>

              {/* ── Child companions ────────────────────────────── */}
              <label style={{ ...sharedLabel, marginBottom: '0.5rem' }}>🧒 Acompañantes niños/as</label>
              {ninos.map((n, i) => {
                const pickerOccupied = new Set(occupiedUids)
                if (n.uid) pickerOccupied.delete(n.uid)
                return (
                  <div key={i} style={{ marginBottom: ninoErrors[i] ? '0.15rem' : '0.4rem' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'flex-start' }}>
                      <div style={{ flex: 1 }}>
                        <CompanionPicker
                          value={n}
                          onChange={val => { const next = [...ninos]; next[i] = val; setNinos(next) }}
                          fallerosList={childCensusList}
                          externalOnly={paidEvent}
                          externalsBlocked={externalsBlocked}
                          categoriaDefault="nino"
                          ageLabel={event.precio != null ? (v => (isChildEntry(v) ? 'NIÑO/A' : 'ADULTO')) : null}
                          occupiedUids={pickerOccupied}
                          error={ninoErrors[i]}
                          placeholder={`Buscar niño/a ${i + 1}…`}
                        />
                      </div>
                      <button type="button" onClick={() => setNinos(ninos.filter((_, j) => j !== i))}
                        style={{ background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.2)', borderRadius: '8px', padding: '0.65rem 0.55rem', color: 'rgba(220,38,38,0.7)', cursor: 'pointer', display: 'flex', alignItems: 'center', minHeight: 'auto', minWidth: 'auto', flexShrink: 0 }}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                    {ninoErrors[i] && (
                      <p style={{ margin: '3px 0 5px', fontSize: '0.68rem', color: RED, paddingLeft: 2 }}>
                        ⚠️ {ninoErrors[i]}
                      </p>
                    )}
                  </div>
                )
              })}
              <button type="button" onClick={() => setNinos([...ninos, { type: null, nombre: '', falleroId: null, uid: null }])}
                style={{ width: '100%', background: 'rgba(249,115,22,0.05)', border: '1px dashed rgba(249,115,22,0.22)', borderRadius: '10px', padding: '0.45rem', color: 'rgba(249,115,22,0.6)', fontSize: '0.78rem', fontWeight: '600', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', minHeight: 'auto', marginBottom: hijosNormalized.length > 0 ? '0.5rem' : '1rem' }}>
                + Añadir niño/a
              </button>

              {/* ── Tus hijos registrados ─── */}
              {hijosNormalized.length > 0 && (
                <div style={{ marginBottom: '1rem' }}>
                  <p style={{ fontSize: '0.6rem', fontWeight: '700', color: 'rgba(255,255,255,0.3)', letterSpacing: '0.1em', textTransform: 'uppercase', margin: '0 0 0.35rem' }}>Tus hijos registrados</p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                    {hijosNormalized.map((h, i) => {
                      const key = normalizeName(h.nombre)
                      const alreadyAdded  = ninos.some(n => n.nombre && normalizeName(n.nombre) === key)
                      const familyInscribed = familyInscribedMap.get(key)
                      const selfInscribed   = !familyInscribed && takenNames.has(key)
                      const isBlocked = alreadyAdded || !!familyInscribed || selfInscribed
                      return (
                        <button key={i} type="button" disabled={isBlocked}
                          onClick={() => {
                            if (isBlocked) return
                            if (paidEvent) {
                              // Evento de pago: el hijo debe venir del censo (Firestore), no escrito a mano
                              const c = censusList.find(x => x.kind === 'hijo' && x.falleroId === user.uid && normalizeName(x.nombre) === key)
                              if (c) setNinos(prev => [...prev, { type: 'censo_hijo', nombre: c.nombre, falleroId: c.falleroId, uid: c.id }])
                              return
                            }
                            setNinos(prev => [...prev, { type: 'manual', nombre: h.nombre, falleroId: null, uid: null }])
                          }}
                          style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', padding: '4px 10px', background: isBlocked ? 'rgba(255,255,255,0.03)' : 'rgba(249,115,22,0.1)', border: `1px solid ${isBlocked ? 'rgba(255,255,255,0.08)' : 'rgba(249,115,22,0.35)'}`, borderRadius: '8px', color: isBlocked ? 'rgba(255,255,255,0.2)' : 'rgba(249,115,22,0.9)', fontSize: '0.75rem', fontWeight: '600', cursor: isBlocked ? 'not-allowed' : 'pointer', minHeight: 'auto' }}>
                          🧒 {h.nombre}
                          {familyInscribed && <span style={{ fontSize: '0.6rem', color: 'rgba(255,165,0,0.5)' }}>· {familyInscribed}</span>}
                          {selfInscribed  && <span style={{ fontSize: '0.6rem', color: 'rgba(255,255,255,0.2)' }}>· ya inscrito</span>}
                          {alreadyAdded   && <span style={{ fontSize: '0.6rem', color: 'rgba(255,255,255,0.2)' }}>· añadido</span>}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* ── Breakdown summary ───────────────────────────── */}
              {(validAdultos.length > 0 || validNinos.length > 0) && (
                <div style={{ padding: '0.85rem 1rem', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', marginBottom: '1rem' }}>
                  <p style={{ margin: '0 0 0.5rem', fontSize: '0.65rem', fontWeight: '700', color: 'rgba(255,255,255,0.35)', letterSpacing: '0.12em', textTransform: 'uppercase' }}>Resumen</p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.28rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: 'rgba(255,255,255,0.6)' }}>
                      <span>👤</span><span style={{ flex: 1 }}>Tú (Adulto)</span><span style={{ fontWeight: '800', color: GOLD }}>1</span>
                    </div>
                    {validAdultos.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: 'rgba(255,255,255,0.6)' }}>
                        <span>👤</span><span style={{ flex: 1 }}>Adultos extra</span><span style={{ fontWeight: '800', color: '#3b82f6' }}>{validAdultos.length}</span>
                      </div>
                    )}
                    {validNinos.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: 'rgba(255,255,255,0.6)' }}>
                        <span>🧒</span><span style={{ flex: 1 }}>Niños/as</span><span style={{ fontWeight: '800', color: '#f97316' }}>{validNinos.length}</span>
                      </div>
                    )}
                    <div style={{ borderTop: '1px solid rgba(255,255,255,0.07)', paddingTop: '0.35rem', marginTop: '0.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.88rem', fontWeight: '800', color: 'white' }}>
                      <span>👥</span><span style={{ flex: 1 }}>Total</span><span style={{ color: GOLD }}>{totalPersonas} {totalPersonas === 1 ? 'persona' : 'personas'}</span>
                    </div>
                  </div>
                </div>
              )}

              {wouldExceed && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.9rem', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '10px', marginBottom: '1rem' }}>
                  <AlertCircle size={14} color={RED} style={{ flexShrink: 0 }} />
                  <span style={{ color: '#ff8080', fontSize: '0.78rem' }}>
                    Solo {disponibles === 1 ? 'queda 1 plaza' : `quedan ${disponibles} plazas`}. Reduce el número.
                  </span>
                </div>
              )}

              {(event.tipo === 'comida' || event.tipo === 'cena') && (
                <>
                  <label style={sharedLabel}>🌾 Alergias / Restricciones</label>
                  <textarea
                    value={alergias} onChange={e => setAlergias(e.target.value)}
                    placeholder="Sin gluten, vegetariano, alergia a frutos secos…"
                    rows={2}
                    style={{ ...sharedInput, resize: 'vertical', marginBottom: '1rem' }}
                    onFocus={e => e.target.style.borderColor = GOLD}
                    onBlur={e => e.target.style.borderColor = 'rgba(255,255,255,0.1)'}
                  />
                </>
              )}

              <label style={sharedLabel}>Nota (opcional)</label>
              <textarea value={nota} onChange={e => setNota(e.target.value)} placeholder="Menú infantil, silla de ruedas…" rows={2} style={{ ...sharedInput, resize: 'vertical', marginBottom: '1.25rem' }} onFocus={e => e.target.style.borderColor = GOLD} onBlur={e => e.target.style.borderColor = 'rgba(255,255,255,0.1)'} />

              {totalCost !== null && priceBreakdown && (
                <div style={{ padding: '0.75rem 1rem', background: 'rgba(212,175,55,0.07)', border: '1px solid rgba(212,175,55,0.18)', borderRadius: '12px', marginBottom: '1.25rem' }}>
                  {priceBreakdown.distinct ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                      {priceBreakdown.nAdultos > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: 'rgba(255,255,255,0.5)' }}>
                          <span>👤 {priceBreakdown.nAdultos} × {priceBreakdown.precioAdulto} € (adulto)</span>
                          <span style={{ fontWeight: 700, color: 'rgba(255,255,255,0.7)' }}>{priceBreakdown.nAdultos * priceBreakdown.precioAdulto} €</span>
                        </div>
                      )}
                      {priceBreakdown.nNinos > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: 'rgba(255,255,255,0.5)' }}>
                          <span>🧒 {priceBreakdown.nNinos} × {priceBreakdown.precioNino} € (niño/a)</span>
                          <span style={{ fontWeight: 700, color: 'rgba(255,255,255,0.7)' }}>{priceBreakdown.nNinos * priceBreakdown.precioNino} €</span>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.35rem', borderTop: '1px solid rgba(255,255,255,0.07)' }}>
                        <span style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.5)' }}>Total</span>
                        <span style={{ fontSize: '1.1rem', fontWeight: '800', color: GOLD }}>{totalCost} €</span>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.4)' }}>{totalPersonas} × {event.precio} €</span>
                      <span style={{ fontSize: '1.1rem', fontWeight: '800', color: GOLD }}>Total: {totalCost} €</span>
                    </div>
                  )}
                </div>
              )}

              {saveError && (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', padding: '0.7rem 0.9rem', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '10px', marginBottom: '0.25rem' }}>
                  <AlertCircle size={14} color={RED} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span style={{ color: '#ff8080', fontSize: '0.8rem', lineHeight: 1.4 }}>{saveError}</span>
                </div>
              )}
              {event.pagoApp === true && event.precio != null && event.precio > 0 ? (
                <EventPaymentSection
                  event={event}
                  user={user}
                  fallero={fallero}
                  adultCount={priceBreakdown?.nAdultos ?? 0}
                  childCount={priceBreakdown?.nNinos ?? 0}
                  companions={paymentCompanions}
                  isReady={!saving && !wouldExceed && !isAforoFull && !hasCompanionErrors && !isPast}
                  onPrepare={() => writeInscription({ pending: true })}
                  onAbort={abortPendingInscription}
                  onConfirmed={async () => {
                    // Pago confirmado por el webhook: releo la inscripción (ya con importes y justificante)
                    // y muestro una pantalla explícita de confirmación; el modal NO se cierra solo.
                    setSaving(false)
                    try { const s = await getDoc(doc(db, 'inscripciones', `${user.uid}_${event.id}`)); if (s.exists()) setMyIns({ id: s.id, ...s.data() }) } catch { /* se muestra sin detalle */ }
                    setStatus('paid')
                  }}
                />
              ) : (
                <button type="submit" disabled={saving || wouldExceed || hasCompanionErrors}
                  className={saving || wouldExceed || hasCompanionErrors ? '' : 'btn-shimmer'}
                  style={{
                    width: '100%', minHeight: '52px',
                    background: saving || wouldExceed || hasCompanionErrors ? 'rgba(206,17,38,0.35)' : `linear-gradient(135deg, ${RED}, #a00d1e)`,
                    border: 'none', borderRadius: '14px', color: 'white', fontSize: '1rem', fontWeight: '800',
                    cursor: saving || wouldExceed || hasCompanionErrors ? 'not-allowed' : 'pointer',
                    boxShadow: saving || wouldExceed || hasCompanionErrors ? 'none' : `0 6px 24px rgba(206,17,38,0.35)`,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem',
                  }}>
                  {saving
                    ? <Loader2 size={18} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
                    : `✅ Confirmar${totalPersonas > 1 ? ` (${totalPersonas} personas)` : ''}`}
                </button>
              )}
            </>
          )}
        </form>
      )}

      {/* ── Admin: inscribir externo ─── */}
      {showAdminSection && (
        <div style={{ marginTop: '1.25rem', paddingTop: '1.25rem', borderTop: '1px solid rgba(255,255,255,0.07)' }}>
          <button
            type="button"
            onClick={() => { setShowExt(v => !v); setExtDone(false) }}
            style={{
              width: '100%', minHeight: '42px',
              background: showExt ? 'rgba(129,140,248,0.12)' : 'rgba(255,255,255,0.04)',
              border: `1px solid ${showExt ? 'rgba(129,140,248,0.35)' : 'rgba(255,255,255,0.1)'}`,
              borderRadius: '12px', color: showExt ? '#818cf8' : 'rgba(255,255,255,0.45)',
              fontSize: '0.82rem', fontWeight: '700', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem',
              transition: 'all 0.2s',
            }}
          >
            ➕ Inscribir externo{paidEvent ? ' · Pago manual / Efectivo' : ''}
          </button>
          {showExt && (
            <form
              onSubmit={handleExternal}
              style={{ marginTop: '0.75rem', padding: '1rem', background: 'rgba(129,140,248,0.06)', border: '1px solid rgba(129,140,248,0.2)', borderRadius: '14px', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
            >
              {extDone ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', padding: '0.5rem 0', color: GREEN, fontSize: '0.88rem', fontWeight: '700' }}>
                  <Check size={16} strokeWidth={2.5} /> Inscripción añadida
                </div>
              ) : (
                <>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.65rem', fontWeight: '700', color: 'rgba(255,255,255,0.4)', letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: '0.35rem' }}>
                      Nombre completo *
                    </label>
                    <input
                      required autoFocus
                      value={extNombre} onChange={e => setExtNombre(e.target.value)}
                      placeholder="Ej: María García López"
                      style={sharedInput}
                      onFocus={e => e.target.style.borderColor = '#818cf8'}
                      onBlur={e => e.target.style.borderColor = 'rgba(255,255,255,0.1)'}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.65rem', fontWeight: '700', color: 'rgba(255,255,255,0.4)', letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: '0.35rem' }}>
                      Tipo
                    </label>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      {[{ val: false, label: '👤 Adulto' }, { val: true, label: '👦 Infantil' }].map(({ val, label }) => (
                        <button key={String(val)} type="button" onClick={() => setExtEsHijo(val)}
                          style={{ flex: 1, padding: '0.55rem 0.5rem', background: extEsHijo === val ? 'rgba(129,140,248,0.15)' : 'rgba(255,255,255,0.04)', border: `1.5px solid ${extEsHijo === val ? 'rgba(129,140,248,0.5)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '10px', color: extEsHijo === val ? '#818cf8' : 'rgba(255,255,255,0.4)', fontSize: '0.78rem', fontWeight: '700', cursor: 'pointer', minHeight: 'auto' }}>
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button type="submit" disabled={savingExt}
                    style={{ minHeight: '44px', background: savingExt ? 'rgba(129,140,248,0.2)' : 'rgba(129,140,248,0.85)', border: 'none', borderRadius: '12px', color: 'white', fontSize: '0.88rem', fontWeight: '700', cursor: savingExt ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}>
                    {savingExt ? <Loader2 size={15} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : '➕ Añadir como invitado'}
                  </button>
                </>
              )}
            </form>
          )}
        </div>
      )}
    </Overlay>
  )
}

// ─── Admin event form (create & edit) ────────────────────────────────────────
function EventFormModal({ onClose, onCreated, event: editEvent = null, initialDelegacion = 'General', initialFecha = '' }) {
  const isEditing = !!editEvent
  const { fallero } = useAuth()
  const isPrivileged = fallero?.rol === 'admin' || fallero?.rol === 'directiva'

  const [form, setForm] = useState(() => {
    if (!editEvent) return { titulo: '', tipo: 'comida', fecha: initialFecha, hora: '', fechaLimite: '', notificarFechaLimite: false, lugar: '', precio: '', precioNino: '', pagoApp: false, inscripcionGrupo: false, plazasTotal: '', descripcion: '', imagenUrl: '', videoUrl: '', menu: '', notificar: false, delegacion: initialDelegacion }
    const d = editEvent.fecha?.toDate ? editEvent.fecha.toDate() : editEvent.fecha ? new Date(editEvent.fecha) : null
    const pad = n => String(n).padStart(2, '0')
    return {
      titulo:               editEvent.titulo ?? '',
      tipo:                 editEvent.tipo ?? 'comida',
      fecha:                d ? `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}` : '',
      hora:                 d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '',
      fechaLimite:          editEvent.fechaLimite ?? '',
      notificarFechaLimite: editEvent.notificarFechaLimite ?? false,
      pagoApp:              editEvent.pagoApp === true,
      inscripcionGrupo:     editEvent.inscripcionGrupo === true,
      lugar:                editEvent.lugar ?? '',
      precio:               editEvent.precio != null ? String(editEvent.precio) : '',
      precioNino:           editEvent.precioNino != null ? String(editEvent.precioNino) : '',
      plazasTotal:          editEvent.plazasTotal != null ? String(editEvent.plazasTotal) : '',
      descripcion:          editEvent.descripcion ?? '',
      imagenUrl:            editEvent.imagenUrl ?? '',
      videoUrl:             editEvent.videoUrl ?? '',
      menu:                 editEvent.menu ?? '',
      notificar:            editEvent.notificar ?? false,
      delegacion:           editEvent.delegacion ?? 'General',
    }
  })
  const [loading,       setLoading]       = useState(false)
  const [error,         setError]         = useState('')
  const [pushStatus,    setPushStatus]    = useState(null) // null | 'sending' | 'done' | 'error'
  const [confirmDelete, setConfirmDelete] = useState(false)

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const fg  = e => e.target.style.borderColor = GOLD
  const fb  = e => e.target.style.borderColor = 'rgba(255,255,255,0.1)'

  const handleDelete = async () => {
    setLoading(true)
    try {
      const insSnap = await getDocs(query(collection(db, 'inscripciones'), where('eventId', '==', editEvent.id)))
      await Promise.all(insSnap.docs.map(d => deleteDoc(d.ref)))
      await deleteDoc(doc(db, 'eventos', editEvent.id))
      onCreated()
    } catch {
      setError('Error al eliminar el evento.')
      setLoading(false)
      setConfirmDelete(false)
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault(); setError(''); setLoading(true)
    try {
      const fechaDate = (form.fecha && form.hora)
        ? new Date(`${form.fecha}T${form.hora}`)
        : form.fecha ? new Date(`${form.fecha}T00:00`) : null
      const payload = {
        titulo:               form.titulo.trim(),
        tipo:                 form.tipo,
        fecha:                fechaDate,
        fechaLimite:          form.fechaLimite || null,
        notificarFechaLimite: Boolean(form.notificarFechaLimite),
        pagoApp:              Boolean(form.pagoApp),
        inscripcionGrupo:     Boolean(form.inscripcionGrupo),
        lugar:                form.lugar.trim() || null,
        precio:               form.precio !== '' ? parseFloat(form.precio) : null,
        precioNino:           form.precioNino !== '' ? parseFloat(form.precioNino) : null,
        plazasTotal:          form.plazasTotal !== '' ? parseInt(form.plazasTotal) : null,
        descripcion:          form.descripcion.trim() || null,
        imagenUrl:            form.imagenUrl.trim() || null,
        videoUrl:             form.videoUrl.trim() || null,
        menu:                 (['comida', 'cena'].includes(form.tipo)) ? (form.menu.trim() || null) : null,
        notificar:            isPrivileged ? Boolean(form.notificar) : false,
        timestampNotificacion: isPrivileged && form.notificar ? serverTimestamp() : null,
        delegacion:           form.delegacion,
      }
      if (isEditing) {
        await updateDoc(doc(db, 'eventos', editEvent.id), payload)
        onCreated()
      } else {
        await addDoc(collection(db, 'eventos'), { ...payload, plazasOcupadas: 0, createdAt: serverTimestamp() })
        const needsPush = form.notificar && ['comida', 'cena'].includes(form.tipo)
        if (needsPush) {
          setPushStatus('sending')
          const tipo  = form.tipo === 'cena' ? 'Cena' : 'Comida'
          try {
            await enviarNotificacionFCM(
              `🍴 ¡Nueva ${tipo}!`,
              `Se ha publicado "${form.titulo.trim()}". ¡Ya puedes inscribirte!`,
            )
            setPushStatus('done')
          } catch { setPushStatus('error') }
          await new Promise(r => setTimeout(r, 900))
        }
        onCreated()
      }
    } catch {
      setError(isEditing ? 'Error al guardar los cambios.' : 'Error al crear el evento.')
    } finally { setLoading(false) }
  }

  return (
    <Overlay onClose={onClose} scrollable>
      <div style={{ width: '40px', height: '4px', background: 'rgba(255,255,255,0.12)', borderRadius: '2px', margin: '0 auto 1.25rem' }} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
        <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: '800', color: GOLD }}>
          {isEditing ? '✏️ Editar evento' : '➕ Nuevo evento'}
        </h3>
        <button onClick={onClose} style={{ background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '10px', padding: '0.5rem', color: 'rgba(255,255,255,0.35)', display: 'flex', cursor: 'pointer', minHeight: 'auto', minWidth: 'auto' }}>
          <X size={18} />
        </button>
      </div>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <div>
          <label style={sharedLabel}>Título *</label>
          <input required style={sharedInput} value={form.titulo} onChange={e => set('titulo', e.target.value)} placeholder="Ej: Paella de la Falla" onFocus={fg} onBlur={fb} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
          <div>
            <label style={sharedLabel}>Tipo</label>
            <select value={form.tipo} onChange={e => set('tipo', e.target.value)} style={{ ...sharedInput, cursor: 'pointer' }}>
              {Object.entries(EVENT_TYPES).map(([k, v]) => (
                <option key={k} value={k} style={{ background: CARD }}>{v.emoji} {v.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={sharedLabel}>Delegación</label>
            <select value={form.delegacion} onChange={e => set('delegacion', e.target.value)} style={{ ...sharedInput, cursor: 'pointer' }}>
              <option value="General" style={{ background: CARD }}>General</option>
              {['Baile','Deportes','Falla','Falla (Monumento)','Festejos','Infantiles','Juveniles','Lotería','Perchero','Protocolo','Redes'].map(d => (
                <option key={d} value={d} style={{ background: CARD }}>{d}</option>
              ))}
            </select>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
          <div>
            <label style={sharedLabel}>Fecha</label>
            <input type="date" style={sharedInput} value={form.fecha} onChange={e => set('fecha', e.target.value)} onFocus={fg} onBlur={fb} />
          </div>
          <div>
            <label style={sharedLabel}>Hora</label>
            <select value={form.hora} onChange={e => set('hora', e.target.value)} style={{ ...sharedInput, cursor: 'pointer' }}>
              <option value="" style={{ background: CARD }}>— Sin hora —</option>
              {TIME_OPTIONS.map(t => <option key={t} value={t} style={{ background: CARD }}>{t}</option>)}
            </select>
          </div>
        </div>
        <div>
          <label style={sharedLabel}>📅 Fecha límite de inscripción *</label>
          <input required type="date" style={sharedInput} value={form.fechaLimite} onChange={e => set('fechaLimite', e.target.value)} onFocus={fg} onBlur={fb} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1rem', background: form.notificarFechaLimite ? 'rgba(212,175,55,0.07)' : 'rgba(255,255,255,0.03)', border: `1.5px solid ${form.notificarFechaLimite ? 'rgba(212,175,55,0.38)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '14px', transition: 'all 0.2s' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <span style={{ fontSize: '1.1rem' }}>🔔</span>
            <div>
              <p style={{ margin: 0, fontSize: '0.82rem', fontWeight: '700', color: 'white', lineHeight: 1.2 }}>Notificar 24h antes del cierre</p>
              <p style={{ margin: '2px 0 0', fontSize: '0.67rem', color: 'rgba(255,255,255,0.35)' }}>Genera un aviso automático un día antes</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => set('notificarFechaLimite', !form.notificarFechaLimite)}
            style={{
              width: '46px', height: '26px', flexShrink: 0,
              background: form.notificarFechaLimite ? GOLD : 'rgba(255,255,255,0.18)',
              border: 'none', borderRadius: '13px',
              position: 'relative', cursor: 'pointer',
              transition: 'background 0.22s', minHeight: 'auto', minWidth: 'auto',
            }}
            aria-checked={form.notificarFechaLimite}
            role="switch"
          >
            <div style={{
              position: 'absolute', top: '3px',
              left: form.notificarFechaLimite ? '23px' : '3px',
              width: '20px', height: '20px',
              background: 'white', borderRadius: '50%',
              transition: 'left 0.22s',
              boxShadow: '0 1px 4px rgba(0,0,0,0.35)',
            }} />
          </button>
        </div>
        <div>
          <label style={sharedLabel}>Lugar</label>
          <input style={sharedInput} value={form.lugar} onChange={e => set('lugar', e.target.value)} placeholder="Carpa de la Falla" onFocus={fg} onBlur={fb} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
          <div>
            <label style={sharedLabel}>Precio adulto (€)</label>
            <input type="number" min="0" step="0.5" style={sharedInput} value={form.precio} onChange={e => set('precio', e.target.value)} placeholder="Gratis" onFocus={fg} onBlur={fb} />
          </div>
          <div>
            <label style={sharedLabel}>Precio niño/a (€)</label>
            <input type="number" min="0" step="0.5" style={sharedInput} value={form.precioNino} onChange={e => set('precioNino', e.target.value)} placeholder="Igual que adulto" onFocus={fg} onBlur={fb} />
          </div>
        </div>
        <div>
          <label style={sharedLabel}>Plazas</label>
          <input type="number" min="1" style={sharedInput} value={form.plazasTotal} onChange={e => set('plazasTotal', e.target.value)} placeholder="Ilimitado" onFocus={fg} onBlur={fb} />
        </div>

        {/* Toggle: cobro online obligatorio vs cobro físico en casal.
            Sólo tiene sentido si hay un precio > 0; con eventos gratuitos lo ocultamos. */}
        {form.precio !== '' && parseFloat(form.precio) > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1rem', background: form.pagoApp ? 'rgba(212,175,55,0.07)' : 'rgba(255,255,255,0.03)', border: `1.5px solid ${form.pagoApp ? 'rgba(212,175,55,0.38)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '14px', transition: 'all 0.2s' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <span style={{ fontSize: '1.15rem' }}>{form.pagoApp ? '💳' : '🤝'}</span>
              <div>
                <p style={{ margin: 0, fontSize: '0.82rem', fontWeight: '700', color: 'white', lineHeight: 1.2 }}>Pago online obligatorio</p>
                <p style={{ margin: '2px 0 0', fontSize: '0.67rem', color: 'rgba(255,255,255,0.4)', lineHeight: 1.4 }}>
                  {form.pagoApp
                    ? 'Apple Pay / Google Pay / tarjeta. Sin cobro no hay inscripción.'
                    : 'Apuntarse es libre. Pago en mano en el casal.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => set('pagoApp', !form.pagoApp)}
              style={{
                width: '46px', height: '26px', flexShrink: 0,
                background: form.pagoApp ? GOLD : 'rgba(255,255,255,0.18)',
                border: 'none', borderRadius: '13px',
                position: 'relative', cursor: 'pointer',
                transition: 'background 0.22s', minHeight: 'auto', minWidth: 'auto',
              }}
              aria-checked={form.pagoApp}
              role="switch"
            >
              <div style={{
                position: 'absolute', top: '3px',
                left: form.pagoApp ? '23px' : '3px',
                width: '20px', height: '20px',
                background: 'white', borderRadius: '50%',
                transition: 'left 0.22s',
                boxShadow: '0 1px 4px rgba(0,0,0,0.35)',
              }} />
            </button>
          </div>
        )}

        {/* Toggle: inscripción de GRUPO (modelo v2: un asistente por documento, un solo pago).
            Mientras conviven los dos modelos, se activa evento a evento. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1rem', background: form.inscripcionGrupo ? 'rgba(99,102,241,0.08)' : 'rgba(255,255,255,0.03)', border: `1.5px solid ${form.inscripcionGrupo ? 'rgba(99,102,241,0.45)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '14px', transition: 'all 0.2s' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <span style={{ fontSize: '1.15rem' }}>👨‍👩‍👧</span>
            <div>
              <p style={{ margin: 0, fontSize: '0.82rem', fontWeight: '700', color: 'white', lineHeight: 1.2 }}>Inscripción de grupo (nuevo)</p>
              <p style={{ margin: '2px 0 0', fontSize: '0.67rem', color: 'rgba(255,255,255,0.4)', lineHeight: 1.4 }}>
                {form.inscripcionGrupo
                  ? 'Familia, otros falleros e invitados en un solo pago. Sin duplicados.'
                  : 'Formulario clásico de titular + acompañantes.'}
              </p>
            </div>
          </div>
          <button type="button" onClick={() => set('inscripcionGrupo', !form.inscripcionGrupo)} role="switch" aria-checked={form.inscripcionGrupo}
            style={{ width: '46px', height: '26px', flexShrink: 0, background: form.inscripcionGrupo ? '#6366f1' : 'rgba(255,255,255,0.18)', border: 'none', borderRadius: '13px', position: 'relative', cursor: 'pointer', transition: 'background 0.22s', minHeight: 'auto', minWidth: 'auto' }}>
            <div style={{ position: 'absolute', top: '3px', left: form.inscripcionGrupo ? '23px' : '3px', width: '20px', height: '20px', background: 'white', borderRadius: '50%', transition: 'left 0.22s', boxShadow: '0 1px 4px rgba(0,0,0,0.35)' }} />
          </button>
        </div>

        <div>
          <label style={sharedLabel}>Descripción</label>
          <textarea rows={2} style={{ ...sharedInput, resize: 'vertical' }} value={form.descripcion} onChange={e => set('descripcion', e.target.value)} placeholder="Detalles…" onFocus={fg} onBlur={fb} />
        </div>
        <div>
          <label style={sharedLabel}>🖼 URL Imagen / Cartel</label>
          <input style={sharedInput} value={form.imagenUrl} onChange={e => set('imagenUrl', e.target.value)} placeholder="https://…" onFocus={fg} onBlur={fb} />
        </div>
        <div>
          <label style={sharedLabel}>🎬 URL Vídeo (YouTube / Vimeo)</label>
          <input style={sharedInput} value={form.videoUrl} onChange={e => set('videoUrl', e.target.value)} placeholder="https://youtube.com/…" onFocus={fg} onBlur={fb} />
        </div>
        {(form.tipo === 'comida' || form.tipo === 'cena') && (
          <div>
            <label style={sharedLabel}>📜 Menú detallado</label>
            <textarea rows={3} style={{ ...sharedInput, resize: 'vertical' }} value={form.menu} onChange={e => set('menu', e.target.value)} placeholder={'Primer plato: …\nSegundo plato: …\nPostre: …'} onFocus={fg} onBlur={fb} />
          </div>
        )}
        {/* Notify toggle — privileged only */}
        {isPrivileged && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.9rem 1rem', background: form.notificar ? 'rgba(212,175,55,0.07)' : 'rgba(255,255,255,0.03)', border: `1.5px solid ${form.notificar ? 'rgba(212,175,55,0.38)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '14px', transition: 'all 0.2s' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <span style={{ fontSize: '1.15rem' }}>📢</span>
              <div>
                <p style={{ margin: 0, fontSize: '0.82rem', fontWeight: '700', color: 'white', lineHeight: 1.2 }}>Notificar a la comisión</p>
                <p style={{ margin: '2px 0 0', fontSize: '0.67rem', color: 'rgba(255,255,255,0.35)' }}>Muestra un aviso urgente a todos</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => set('notificar', !form.notificar)}
              style={{
                width: '46px', height: '26px', flexShrink: 0,
                background: form.notificar ? GOLD : 'rgba(255,255,255,0.18)',
                border: 'none', borderRadius: '13px',
                position: 'relative', cursor: 'pointer',
                transition: 'background 0.22s', minHeight: 'auto', minWidth: 'auto',
              }}
              aria-checked={form.notificar}
              role="switch"
            >
              <div style={{
                position: 'absolute', top: '3px',
                left: form.notificar ? '23px' : '3px',
                width: '20px', height: '20px',
                background: 'white', borderRadius: '50%',
                transition: 'left 0.22s',
                boxShadow: '0 1px 4px rgba(0,0,0,0.35)',
              }} />
            </button>
          </div>
        )}

        {error && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.75rem 1rem', background: 'rgba(206,17,38,0.08)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '10px' }}>
            <AlertCircle size={15} color={RED} />
            <span style={{ color: '#ff8080', fontSize: '0.82rem' }}>{error}</span>
          </div>
        )}

        {pushStatus && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.75rem 1rem', background: pushStatus === 'error' ? 'rgba(206,17,38,0.08)' : 'rgba(212,175,55,0.07)', border: `1px solid ${pushStatus === 'error' ? 'rgba(206,17,38,0.28)' : 'rgba(212,175,55,0.25)'}`, borderRadius: '10px' }}>
            {pushStatus === 'sending'
              ? <Loader2 size={14} color={GOLD} style={{ animation: 'falla-spin 0.8s linear infinite', flexShrink: 0 }} />
              : pushStatus === 'done'
              ? <Check size={14} color={GREEN} style={{ flexShrink: 0 }} />
              : <AlertCircle size={14} color={RED} style={{ flexShrink: 0 }} />
            }
            <span style={{ fontSize: '0.82rem', fontWeight: 600, color: pushStatus === 'error' ? '#ff8080' : pushStatus === 'done' ? GREEN : GOLD }}>
              {pushStatus === 'sending' ? 'Enviando notificaciones…' : pushStatus === 'done' ? 'Notificaciones enviadas ✓' : 'Error al enviar notificaciones'}
            </span>
          </div>
        )}

        <button type="submit" disabled={loading || pushStatus === 'sending'} style={{ minHeight: '52px', background: loading ? `rgba(212,175,55,0.35)` : `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: '14px', color: 'white', fontSize: '1rem', fontWeight: '800', cursor: loading ? 'not-allowed' : 'pointer', boxShadow: loading ? 'none' : `0 6px 20px rgba(212,175,55,0.3)`, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem' }}>
          {loading
            ? <Loader2 size={18} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
            : isEditing ? '💾 Guardar cambios' : '🔥 Crear evento'}
        </button>

        {/* Delete section — only when editing */}
        {isEditing && !confirmDelete && (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            style={{ minHeight: '44px', background: 'transparent', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '12px', color: 'rgba(206,17,38,0.7)', fontSize: '0.82rem', fontWeight: '700', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
          >
            <Trash2 size={14} /> Eliminar evento
          </button>
        )}

        {isEditing && confirmDelete && (
          <div style={{ padding: '1rem', background: 'rgba(206,17,38,0.07)', border: '1px solid rgba(206,17,38,0.28)', borderRadius: '14px' }}>
            <p style={{ margin: '0 0 0.75rem', fontSize: '0.85rem', fontWeight: '700', color: '#ff8080', lineHeight: 1.4 }}>
              ⚠️ ¿Eliminar este evento? Se borrarán también <strong>todos los inscritos</strong>.
            </p>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <button type="button" onClick={() => setConfirmDelete(false)} disabled={loading}
                style={{ flex: 1, minHeight: '42px', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '10px', color: 'rgba(255,255,255,0.55)', fontSize: '0.82rem', fontWeight: '700', cursor: loading ? 'not-allowed' : 'pointer' }}>
                Cancelar
              </button>
              <button type="button" onClick={handleDelete} disabled={loading}
                style={{ flex: 1, minHeight: '42px', background: loading ? 'rgba(206,17,38,0.35)' : `linear-gradient(135deg, ${RED}, #a00d1e)`, border: 'none', borderRadius: '10px', color: 'white', fontSize: '0.82rem', fontWeight: '700', cursor: loading ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}>
                {loading ? <Loader2 size={14} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : <><Trash2 size={14} /> Sí, eliminar</>}
              </button>
            </div>
          </div>
        )}
      </form>
    </Overlay>
  )
}

// ─── Cancel confirmation modal ────────────────────────────────────────────────
function CancelConfirmModal({ event, onConfirm, onCancel, deleting }) {
  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 310, background: 'rgba(0,0,0,0.75)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 1.5rem' }}
      onClick={!deleting ? onCancel : undefined}
    >
      <div
        style={{ width: '100%', maxWidth: '340px', background: CARD, border: '1px solid rgba(206,17,38,0.22)', borderRadius: '20px', padding: '1.5rem', animation: 'falla-slideUp 0.22s ease-out' }}
        onClick={e => e.stopPropagation()}
      >
        <div style={{ textAlign: 'center', marginBottom: '1.25rem' }}>
          <div style={{ fontSize: '2.2rem', marginBottom: '0.6rem' }}>⚠️</div>
          <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem', fontWeight: '800', color: 'white' }}>
            ¿Anular inscripción?
          </h3>
          <p style={{ margin: 0, fontSize: '0.8rem', color: 'rgba(255,255,255,0.48)', lineHeight: 1.55 }}>
            Se eliminarán tu inscripción y la de tus acompañantes en:
            <br />
            <strong style={{ color: 'rgba(255,255,255,0.82)', fontWeight: '700' }}>{event.titulo}</strong>
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.65rem' }}>
          <button
            type="button" onClick={onCancel} disabled={deleting}
            style={{ flex: 1, minHeight: '46px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', color: 'rgba(255,255,255,0.55)', fontSize: '0.9rem', fontWeight: '700', cursor: deleting ? 'not-allowed' : 'pointer' }}
          >
            Mantener
          </button>
          <button
            type="button" onClick={onConfirm} disabled={deleting}
            style={{ flex: 1, minHeight: '46px', background: deleting ? 'rgba(206,17,38,0.35)' : `linear-gradient(135deg, ${RED}, #a00d1e)`, border: 'none', borderRadius: '12px', color: 'white', fontSize: '0.9rem', fontWeight: '700', cursor: deleting ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', boxShadow: deleting ? 'none' : '0 4px 16px rgba(206,17,38,0.28)' }}
          >
            {deleting ? <Loader2 size={16} style={{ animation: 'falla-spin 0.8s linear infinite' }} /> : 'Sí, anular'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Delete event confirmation modal ─────────────────────────────────────────
function DeleteEventModal({ event, onConfirm, onCancel, deleting }) {
  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 310, background: 'rgba(0,0,0,0.80)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 1.5rem' }}
      onClick={!deleting ? onCancel : undefined}
    >
      <div
        style={{ width: '100%', maxWidth: '340px', background: CARD, border: '1px solid rgba(206,17,38,0.28)', borderRadius: '20px', padding: '1.5rem', animation: 'falla-slideUp 0.22s ease-out' }}
        onClick={e => e.stopPropagation()}
      >
        <div style={{ textAlign: 'center', marginBottom: '1.25rem' }}>
          <div style={{ fontSize: '2.4rem', marginBottom: '0.6rem' }}>🗑️</div>
          <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem', fontWeight: '800', color: 'white' }}>
            ¿Eliminar este evento?
          </h3>
          <p style={{ margin: '0 0 0.6rem', fontSize: '0.8rem', color: 'rgba(255,255,255,0.45)', lineHeight: 1.55 }}>
            Se borrarán todas las inscripciones asociadas.
            <br />
            <strong style={{ color: '#ff8080' }}>Esta acción no se puede deshacer.</strong>
          </p>
          <p style={{ margin: 0, fontSize: '0.9rem', fontWeight: '700', color: 'rgba(255,255,255,0.85)', lineHeight: 1.35 }}>
            {event.titulo}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.65rem' }}>
          <button
            type="button" onClick={onCancel} disabled={deleting}
            style={{ flex: 1, minHeight: '46px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', color: 'rgba(255,255,255,0.55)', fontSize: '0.9rem', fontWeight: '700', cursor: deleting ? 'not-allowed' : 'pointer' }}
          >
            Cancelar
          </button>
          <button
            type="button" onClick={onConfirm} disabled={deleting}
            style={{ flex: 1, minHeight: '46px', background: deleting ? 'rgba(206,17,38,0.35)' : `linear-gradient(135deg, ${RED}, #a00d1e)`, border: 'none', borderRadius: '12px', color: 'white', fontSize: '0.9rem', fontWeight: '700', cursor: deleting ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', boxShadow: deleting ? 'none' : '0 4px 16px rgba(206,17,38,0.3)' }}
          >
            {deleting
              ? <Loader2 size={16} style={{ animation: 'falla-spin 0.8s linear infinite' }} />
              : <><Trash2 size={14} /> Eliminar</>}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Success toast ────────────────────────────────────────────────────────────
function SuccessToast({ message, onDismiss }) {
  useEffect(() => {
    const id = setTimeout(onDismiss, 3200)
    return () => clearTimeout(id)
  }, [onDismiss])
  return (
    <div style={{ position: 'fixed', top: '1rem', left: '50%', transform: 'translateX(-50%)', zIndex: 320, display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.7rem 1.25rem', background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.38)', borderRadius: '50px', color: '#6ee7b7', fontSize: '0.85rem', fontWeight: '600', backdropFilter: 'blur(14px)', boxShadow: '0 4px 24px rgba(0,0,0,0.4)', animation: 'falla-slideDown 0.3s ease-out', whiteSpace: 'nowrap' }}>
      <Check size={15} />
      {message}
    </div>
  )
}

// ─── EventList (main export) ──────────────────────────────────────────────────
export default function EventList() {
  const { user, fallero } = useAuth()
  const isAdmin = fallero?.rol === 'admin' || fallero?.rol === 'directiva'

  const [events, setEvents]               = useState([])
  const [loading, setLoading]             = useState(true)
  const [registeredIds, setRegisteredIds] = useState(new Set())
  const [paidIds, setPaidIds]             = useState(new Set())
  const [inscCountMap, setInscCountMap]   = useState({})
  const [inscribedByOtherMap, setInscribedByOtherMap] = useState({}) // eventId → { byName, byDate }
  const [selectedEvent, setSelectedEvent] = useState(null)
  const [adminEvent, setAdminEvent]       = useState(null)
  const [showForm, setShowForm]           = useState(false)
  const [editEvent, setEditEvent]         = useState(null)
  const [toast, setToast]                 = useState(null)
  const [cancelTarget, setCancelTarget]   = useState(null)
  const [deleting, setDeleting]           = useState(false)
  const [deleteTarget, setDeleteTarget]   = useState(null)
  const [deletingEvt, setDeletingEvt]     = useState(false)

  useEffect(() => {
    const q = query(collection(db, 'eventos'), orderBy('fecha', 'asc'))
    return onSnapshot(q, snap => { setEvents(snap.docs.map(d => ({ id: d.id, ...d.data() }))); setLoading(false) }, () => setLoading(false))
  }, [])

  useEffect(() => {
    if (!user?.uid) return
    // En vivo: confirmadas (registeredIds) y, dentro de ellas, las pagadas (paidIds: sólo la directiva puede anularlas)
    // Dos fuentes: inscripciones clásicas (uid) y del modelo de grupo (asistenteUid = yo).
    let v1 = { reg: new Set(), paid: new Set() }, v2 = { reg: new Set(), paid: new Set() }
    const publish = () => {
      setRegisteredIds(new Set([...v1.reg, ...v2.reg]))
      setPaidIds(new Set([...v1.paid, ...v2.paid]))
    }
    const collect = snap => {
      const reg = new Set(), paid = new Set()
      for (const d of snap.docs) {
        const x = d.data()
        if (isPendingPayment(x)) continue
        reg.add(x.eventId)
        if (x.pagado === true) paid.add(x.eventId)
      }
      return { reg, paid }
    }
    const u1 = onSnapshot(query(collection(db, 'inscripciones'), where('uid', '==', user.uid)), snap => { v1 = collect(snap); publish() }, () => {})
    const u2 = onSnapshot(query(collection(db, 'inscripciones'), where('asistenteUid', '==', user.uid)), snap => { v2 = collect(snap); publish() }, () => {})
    return () => { u1(); u2() }
  }, [user?.uid])

  // Real-time inscription counts + "already-inscribed-by-someone-else" detector.
  // Cuando otro usuario me ha añadido como acompañante (por uid o por nombre),
  // calculamos un mapa eventId → { byName, byDate } para poder bloquear el botón
  // de Apuntarse en mi tarjeta del evento, mostrando un mensaje personalizado.
  useEffect(() => {
    const myUid      = user?.uid ?? null
    const myFullName = fallero ? `${fallero.nombre ?? ''} ${fallero.apellidos ?? ''}`.trim() : ''
    const myNorm     = myFullName ? normalizeName(myFullName) : null

    return onSnapshot(collection(db, 'inscripciones'), snap => {
      const map = {}
      const inscByOther = {}

      for (const d of snap.docs) {
        const data = d.data()
        const { eventId, totalPersonas } = data
        if (isPendingPayment(data)) continue   // pendientes de pago no cuentan como confirmados
        if (eventId) map[eventId] = (map[eventId] ?? 0) + (totalPersonas ?? 1)
        if (!eventId) continue

        // Modelo de grupo: un doc por asistente. "Me han apuntado" = soy el asistente y no el pagador.
        if (data.modelo === 2) {
          if (!myUid || data.asistenteUid !== myUid || data.pagadorUid === myUid) continue
          const createdRaw = data.createdAt?.toDate ? data.createdAt.toDate() : null
          const existing = inscByOther[eventId]
          if (!existing || (createdRaw && existing._rawDate && createdRaw < existing._rawDate)) {
            inscByOther[eventId] = {
              byName: (data.pagadorNombre ?? '').split(' ')[0] || 'Alguien',
              byDate: createdRaw ? createdRaw.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' }) : null,
              _rawDate: createdRaw,
            }
          }
          continue
        }

        // Si la inscripción principal soy YO mismo, no es un caso de "me han apuntado"
        if (myUid && data.uid === myUid && !data.esManual) continue

        // ¿Estoy yo entre sus acompañantes? Comprobamos por uid (más fiable) y por
        // nombre normalizado (cuando alguien me añadió como manual antes del censo).
        const allComps = [
          ...(Array.isArray(data.acompañantesAdultos) ? data.acompañantesAdultos : []),
          ...(Array.isArray(data.acompañantesNinos)   ? data.acompañantesNinos   : []),
        ]
        const matchByUid  = myUid  && allComps.some(c => c?.uid === myUid)
        const matchByName = myNorm && allComps.some(c => c?.nombre && normalizeName(c.nombre) === myNorm)
        if (!matchByUid && !matchByName) continue

        const firstName = (data.nombre ?? '').split(' ')[0] || 'Alguien'
        const createdRaw = data.createdAt?.toDate ? data.createdAt.toDate() : (data.createdAt ? new Date(data.createdAt) : null)
        const byDate = createdRaw
          ? createdRaw.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })
          : null

        // Si ya hay una entrada para este evento, conserva la más antigua (la 1ª que me apuntó)
        const existing = inscByOther[eventId]
        if (!existing || (createdRaw && existing._rawDate && createdRaw < existing._rawDate)) {
          inscByOther[eventId] = { byName: firstName, byDate, _rawDate: createdRaw }
        }
      }

      setInscCountMap(map)
      setInscribedByOtherMap(inscByOther)
    })
  }, [user?.uid, fallero?.nombre, fallero?.apellidos])

  // Auto-aviso: genera un aviso 24h antes del cierre de inscripción.
  // Usa un ID determinista para idempotencia. Solo admins, para respetar reglas Firestore.
  useEffect(() => {
    if (!isAdmin || !events.length) return
    const now = Date.now()
    events.forEach(async (ev) => {
      if (!ev.notificarFechaLimite || !ev.fechaLimite) return
      const limitMs = new Date(`${ev.fechaLimite}T23:59:59`).getTime()
      const diff = limitMs - now
      if (diff <= 0 || diff > 24 * 60 * 60 * 1000) return // sólo en las últimas 24h previas
      const avisoId = `auto_${ev.id}_fechaLimite24h`
      try {
        const existing = await getDoc(doc(db, 'avisos', avisoId))
        if (existing.exists()) return
        const dateStr = new Date(`${ev.fechaLimite}T00:00:00`).toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })
        await setDoc(doc(db, 'avisos', avisoId), {
          titulo:       `⏰ Última oportunidad: ${ev.titulo}`,
          contenido:    `Las inscripciones para "${ev.titulo}" cierran el ${dateStr}. ¡Apúntate antes de que sea tarde!`,
          delegacion:   ev.delegacion ?? 'General',
          esUrgente:    true,
          importante:   true,
          autoGenerado: true,
          tipoAuto:     'fechaLimite24h',
          eventoId:     ev.id,
          createdAt:    serverTimestamp(),
        })
      } catch { /* silenciar permisos/red */ }
    })
  }, [events, isAdmin])

  const handleRegistered = useCallback((eventId) => {
    setSelectedEvent(null)
    setRegisteredIds(prev => new Set([...prev, eventId]))
    setToast('¡Inscripción confirmada! 🎉')
  }, [])

  const handleCancelled = useCallback((eventId) => {
    setSelectedEvent(null)
    setRegisteredIds(prev => { const next = new Set(prev); next.delete(eventId); return next })
    setToast('Inscripción anulada correctamente')
  }, [])

  const handleConfirmCancel = useCallback(async () => {
    if (!cancelTarget || deleting) return
    setDeleting(true)
    try {
      const snap = await getDocs(query(
        collection(db, 'inscripciones'),
        where('eventId', '==', cancelTarget.id),
        where('uid', '==', user.uid),
      ))
      await Promise.all(snap.docs.map(d => deleteDoc(d.ref)))
      setRegisteredIds(prev => { const next = new Set(prev); next.delete(cancelTarget.id); return next })
      setCancelTarget(null)
      setToast('Inscripción anulada correctamente')
    } catch (err) {
      setCancelTarget(null)
      setToast(err?.message || 'Error al anular. Inténtalo de nuevo.')
    } finally { setDeleting(false) }
  }, [cancelTarget, deleting, user?.uid])

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deletingEvt) return
    setDeletingEvt(true)
    try {
      const insSnap = await getDocs(query(collection(db, 'inscripciones'), where('eventId', '==', deleteTarget.id)))
      await Promise.all(insSnap.docs.map(d => deleteDoc(d.ref)))
      await deleteDoc(doc(db, 'eventos', deleteTarget.id))
      setDeleteTarget(null)
      setToast('Evento eliminado correctamente 🗑️')
    } catch (err) {
      setDeleteTarget(null)
      setToast(err?.message || 'Error al eliminar el evento.')
    } finally { setDeletingEvt(false) }
  }, [deleteTarget, deletingEvt])

  const handleCreated = useCallback(() => { setShowForm(false); setToast('Evento creado correctamente 🔥') }, [])

  return (
    <>
      <div style={{ marginBottom: '1.25rem' }}>
        <h2 style={{ margin: 0, fontSize: '1.3rem', fontWeight: '900', color: 'white' }}>Eventos</h2>
        <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: 'rgba(255,255,255,0.32)' }}>
          Pulsa en un evento para apuntarte
        </p>
      </div>

      {loading ? (
        <>{[1, 2, 3].map(i => (
          <div key={i} style={{ height: '148px', background: '#1a1a1a', borderRadius: '18px', marginBottom: '0.75rem', animation: 'falla-pulse 1.6s ease-in-out infinite' }} />
        ))}</>
      ) : events.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '3.5rem 1rem', background: CARD, border: '1px dashed rgba(212,175,55,0.12)', borderRadius: '18px' }}>
          <div style={{ fontSize: '2.5rem', marginBottom: '0.75rem' }}>🎭</div>
          <p style={{ margin: 0, color: 'rgba(255,255,255,0.28)', fontSize: '0.9rem' }}>No hay eventos próximos</p>
          {isAdmin && <p style={{ margin: '0.5rem 0 0', color: 'rgba(255,255,255,0.18)', fontSize: '0.78rem' }}>Pulsa + para crear el primero</p>}
        </div>
      ) : (
        events.map((ev, i) => (
          <EventCard
            key={ev.id} event={ev} index={i}
            isRegistered={registeredIds.has(ev.id)}
            isPaid={paidIds.has(ev.id)}
            isAdmin={isAdmin}
            liveCount={inscCountMap[ev.id] ?? 0}
            inscribedByOther={inscribedByOtherMap[ev.id] ?? null}
            onPress={setSelectedEvent}
            onAdminPress={setAdminEvent}
            onEditPress={setEditEvent}
            onCancelPress={setCancelTarget}
            onDeletePress={setDeleteTarget}
          />
        ))
      )}

      {/* FAB admin */}
      {isAdmin && (
        <button onClick={() => setShowForm(true)} style={{ position: 'fixed', bottom: 'calc(76px + env(safe-area-inset-bottom))', right: '1.25rem', width: '56px', height: '56px', background: `linear-gradient(135deg, ${GOLD}, #8a6f1a)`, border: 'none', borderRadius: '18px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', minHeight: 'auto', boxShadow: `0 8px 28px rgba(212,175,55,0.4)`, zIndex: 40 }}>
          <Plus size={26} color="white" strokeWidth={2.5} />
        </button>
      )}

      {selectedEvent && (
        <RegistrationModal
          event={selectedEvent}
          isRegistered={registeredIds.has(selectedEvent.id)}
          inscribedByOther={inscribedByOtherMap[selectedEvent.id] ?? null}
          onClose={() => setSelectedEvent(null)}
          onSuccess={() => handleRegistered(selectedEvent.id)}
          onCancelled={handleCancelled}
        />
      )}
      {adminEvent && (
        <AdminEventControl event={adminEvent} onClose={() => setAdminEvent(null)} />
      )}
      {showForm  && <EventFormModal onClose={() => setShowForm(false)} onCreated={handleCreated} />}
      {editEvent && <EventFormModal event={editEvent} onClose={() => setEditEvent(null)} onCreated={() => { setEditEvent(null); setToast('Evento actualizado ✓') }} />}
      {toast && <SuccessToast message={toast} onDismiss={() => setToast(null)} />}
      {cancelTarget && (
        <CancelConfirmModal
          event={cancelTarget}
          onConfirm={handleConfirmCancel}
          onCancel={() => !deleting && setCancelTarget(null)}
          deleting={deleting}
        />
      )}
      {deleteTarget && (
        <DeleteEventModal
          event={deleteTarget}
          onConfirm={handleConfirmDelete}
          onCancel={() => !deletingEvt && setDeleteTarget(null)}
          deleting={deletingEvt}
        />
      )}
    </>
  )
}

export { RegistrationModal, EventFormModal, SuccessToast, CancelConfirmModal, DeleteEventModal }
