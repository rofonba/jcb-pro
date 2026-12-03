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
