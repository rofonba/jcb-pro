// Inscripciones de pago online: mientras el webhook de Stripe no confirma el cobro,
// la inscripción está "pendiente" (estadoPago: 'pendiente', sin pagado:true).

// Una reserva pendiente sólo protege el aforo este tiempo; pasado, se considera abandonada.
export const PENDING_TTL_MS = 15 * 60 * 1000

export const isPendingPayment = (ins) => ins?.pagado !== true && ins?.estadoPago === 'pendiente'

// ¿Cuenta para el aforo al RESERVAR? Confirmadas + pendientes recientes (no abandonadas).
export function countsForCapacity(ins) {
  if (!isPendingPayment(ins)) return true
  const t = ins.createdAt?.toMillis?.()
  return t == null || Date.now() - t <= PENDING_TTL_MS   // t == null: escritura local aún sin servidor
}

// Reserva de pago ABANDONADA: pendiente (v1 `uid` o v2 `pagadorUid`) con más de PENDING_TTL_MS.
// Ya no ocupa plaza; se puede borrar sin más (el dueño/pagador tiene permiso en las reglas).
export function isStalePending(ins, now = Date.now()) {
  if (!isPendingPayment(ins)) return false
  const t = ins.createdAt?.toMillis?.()
  return t != null && now - t > PENDING_TTL_MS
}

// ─── Persona de una inscripción (¡no confundir con quien paga!) ────────────────────────────
// En el modelo de grupo cada doc es UNA persona (`asistenteNombre`) y `nombre` guarda al PAGADOR
// (compatibilidad con "pagada por…"). Toda lista de inscritos debe usar estos helpers.
export const nombreAsistente = ins =>
  ins?.modelo === 2 ? (ins.asistenteNombre || ins.nombre || '—') : (ins?.nombre ?? '—')

export const uidAsistente = ins =>
  ins?.modelo === 2 ? (ins.asistenteUid ?? null) : (ins?.uid && ins.uid !== 'manual' ? ins.uid : null)

// "Apuntado por X" cuando la plaza la puso otra persona (familiar o amigo); null si se apuntó ella misma.
export function apuntadoPor(ins) {
  if (ins?.modelo !== 2) return null
  if (ins.asistenteUid && ins.asistenteUid === ins.pagadorUid) return null
  return ins.pagadorNombre ?? ins.nombre ?? null
}

// Una persona registrada = 1 plaza por evento. Deduplica VISUALMENTE por (eventId, uid) —por si
// existiera algún doble registro— conservando: check-in hecho → pagada → la más antigua.
// Los documentos sin uid (hijos, sin app, invitados, manuales) nunca se fusionan.
export function dedupeInscripciones(list) {
  const rank = i => (i.checkIn === true ? 0 : 1) * 4 + (i.pagado === true ? 0 : 1) * 2
  const best = new Map(), out = []
  for (const ins of list) {
    const uid = uidAsistente(ins)
    if (!uid || !ins.eventId) { out.push(ins); continue }
    const k = `${ins.eventId}::${uid}`
    const cur = best.get(k)
    const older = (ins.createdAt?.toMillis?.() ?? 0) < (cur?.createdAt?.toMillis?.() ?? 0)
    if (!cur || rank(ins) < rank(cur) || (rank(ins) === rank(cur) && older)) best.set(k, ins)
  }
  return [...out, ...best.values()]
}

// ─── Asistentes INDIVIDUALES y ÚNICOS de un evento ─────────────────────────────────────────
// Una fila por persona real (para la compra de comida, el control de inscritos y los CSV):
//   · modelo de grupo → 1 doc = 1 persona (asistenteNombre, categoria)
//   · modelo clásico  → titular + cada acompañante adulto + cada acompañante niño
// Adulto / infantil: lo que dice la inscripción (categoria · esHijo · lista de niños) cruzado con la
// fecha de nacimiento del perfil cuando la persona tiene cuenta (≤ 14 años = infantil).
// Sin duplicados: clave = uid, o nombre normalizado si no tiene cuenta.
const CHILD_MAX_AGE = 14
export const normNombre = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function edad(fechaNacimiento) {
  if (!fechaNacimiento) return null
  const b = new Date(fechaNacimiento); if (isNaN(b.getTime())) return null
  const t = new Date(); let a = t.getFullYear() - b.getFullYear()
  if (t.getMonth() < b.getMonth() || (t.getMonth() === b.getMonth() && t.getDate() < b.getDate())) a--
  return a
}

// perfiles: Map uid → { fechaNacimiento, hijos:[{ fechaNacimiento }] } (colección `directorio`)
export function asistentesDe(inscripciones, perfiles = new Map()) {
  const porPerfil = (uid, fallback) => { const e = edad(perfiles.get(uid)?.fechaNacimiento); return e == null ? fallback : e <= CHILD_MAX_AGE }
  const rows = []
  const push = (ins, p) => rows.push({
    insId: ins.id, ins, pagado: ins.pagado === true, checkIn: false, esManual: ins.esManual === true,
    stripePaymentId: ins.stripePaymentId ?? null, orden: ins.createdAt?.toMillis?.() ?? 0, ...p,
  })
  for (const ins of inscripciones) {
    if (ins.anulada === true || isPendingPayment(ins)) continue
    if (ins.modelo === 2) {
      const uid = ins.asistenteUid ?? null
      const declarado = ins.categoria === 'nino' || ins.esInfantil === true
      push(ins, { nombre: ins.asistenteNombre || '—', uid, esNino: uid ? porPerfil(uid, declarado) : declarado,
        esTitularDoc: true, checkIn: ins.checkIn === true, alergias: ins.alergias ?? null, nota: ins.nota ?? null, telefono: null,
        precio: ins.precioNetoCent != null ? ins.precioNetoCent / 100 : null })
      continue
    }
    const uid = ins.uid && ins.uid !== 'manual' ? ins.uid : null
    push(ins, { nombre: ins.nombre || '—', uid, esNino: uid ? porPerfil(uid, ins.esHijo === true) : ins.esHijo === true,
      esTitularDoc: true, checkIn: ins.checkIn === true || ins.checkInEstado?.[ins.uid]?.checkIn === true,
      alergias: ins.alergias ?? null, nota: ins.nota ?? null, telefono: ins.telefono ?? null,
      precio: ins.pagado === true && ins.totalConComision != null ? Number(ins.totalConComision) : null })
    const comp = (c, i, nino) => {
      const cu = (c?.tipoRegistro ?? c?.tipo) === 'censo_app' ? (c.uid ?? null) : null
      push(ins, { nombre: c?.nombre || `${nino ? 'Niño/a' : 'Acompañante'} ${i + 1} de ${ins.nombre ?? '—'}`, uid: cu,
        esNino: cu ? porPerfil(cu, nino) : nino, esTitularDoc: false,
        checkIn: ins.checkIn === true || ins.checkInEstado?.[c?.id ?? c?.uid]?.checkIn === true, alergias: null, nota: null, telefono: null, precio: null })
    }
    const ad = ins.acompañantesAdultos, ni = ins.acompañantesNinos
    if (Array.isArray(ad) || Array.isArray(ni)) { (ad ?? []).forEach((c, i) => comp(c, i, false)); (ni ?? []).forEach((c, i) => comp(c, i, true)) }
    else for (let i = 0; i < (ins.acompañantes ?? 0); i++) comp(null, i, false)   // formato antiguo: sólo el número
  }
  // Una persona = una fila. Se conserva: check-in hecho → pagada → la más antigua.
  const rank = r => (r.checkIn ? 0 : 2) + (r.pagado ? 0 : 1)
  const best = new Map()
  for (const r of rows) {
    const k = r.uid ? `u:${r.uid}` : `n:${normNombre(r.nombre)}`
    const cur = best.get(k)
    if (!cur || rank(r) < rank(cur) || (rank(r) === rank(cur) && r.orden < cur.orden)) best.set(k, { ...r, key: k })
  }
  return [...best.values()].sort((a, b) => a.orden - b.orden || a.nombre.localeCompare(b.nombre, 'es'))
}
