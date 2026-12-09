import { db, makeId, nowIso } from '../database/db.js';

import { now as clockNow } from '../clock.js';
import { config } from '../config.js';
export class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function requireValue(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}

// Violation points (UC-019 / BR-52): 1 point for an unused booking, reservation or charger assignment, and for an overstay.
// Points expire after 14 days; 5 active points suspend the student from new bookings, parking reservations and charging
// requests (BR-59) until enough points expire. Set to false to stop recording.
const RECORD_VIOLATIONS = true;

// Feedback 1 (Submission #3): the status of a shared vehicle that is parked and not booked follows one rule, used by every
// service that puts a vehicle back to rest (return, end of charging, end of a move, end of a transfer, incident restored).
export function restingVehicleStatus(battery) {
  return Number(battery) >= config.booking.minimumBatteryToBookPercent ? 'Available' : 'Needs Charging';
}

export function addViolation(userId, points, reason, sourceType, sourceId) {
  if (!RECORD_VIOLATIONS || !userId || points <= 0) return;
  const recordedAt = nowIso();
  const expiresAt = new Date(clockNow() + 14 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`INSERT INTO violations
    (id, user_id, points, reason, source_type, source_id, recorded_at, expires_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Recorded')`)
    .run(makeId('vio'), userId, points, reason, sourceType, sourceId, recordedAt, expiresAt);
}

export function isStudentSuspended(userId) {
  if (!userId) return false;
  const result = db.prepare(`SELECT COALESCE(SUM(points),0) AS total FROM violations
    WHERE user_id=? AND status IN ('Recorded','Upheld') AND expires_at > ?`).get(userId, nowIso());
  return result.total >= 5;
}

// What a student sees in the profile: active points (not expired, not dismissed), the 5-point limit and each violation.
export function getViolationSummary(userId) {
  if (!userId) {
    return { total: 0, activePoints: 0, totalPoints: 0, threshold: 5, isSuspended: false, suspended: false,
      suspendedUntil: null, suspendedUntilText: null, activeCount: 0, violations: [] };
  }
  const violations = db.prepare(`SELECT * FROM violations
    WHERE user_id=? AND status IN ('Recorded','Upheld') AND expires_at > ?
    ORDER BY recorded_at DESC`).all(userId, nowIso());
  const total = violations.reduce((sum, item) => sum + (item.points || 0), 0);
  const isSuspended = total >= 5;
  const suspendedUntil = isSuspended ? suspensionEnd(violations, total) : null;
  return {
    total,
    activePoints: total,
    totalPoints: total,
    threshold: 5,
    isSuspended,
    suspended: isSuspended,
    suspendedUntil,
    suspendedUntilText: suspendedUntil ? formatVnDateTime(suspendedUntil) : null,
    activeCount: violations.length,
    violations
  };
}

// BR-59: the suspension ends when the active points drop below the limit. Points are removed in the order they expire;
// the expiry time of the point that brings the total under the limit is the end of the suspension.
function suspensionEnd(violations, total, threshold = 5) {
  let remaining = total;
  for (const v of [...violations].sort((a, b) => a.expires_at.localeCompare(b.expires_at))) {
    remaining -= v.points || 0;
    if (remaining < threshold) return v.expires_at;
  }
  return null;
}

// Date and time in Vietnam time for messages shown to students, for example "13/12/2026, 14:50".
export function formatVnDateTime(iso) {
  return new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit',
    year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function inHubOperatingHours(hub, start, end = start) {
  if (!hub) return false;
  const fmt = (value) => new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(value));
  const startTime = fmt(start);
  const endTime = fmt(end);
  return startTime >= hub.open_time && endTime <= hub.close_time;
}

export function overlap(aStart, aEnd, bStart, bEnd) {
  return new Date(aStart).getTime() < new Date(bEnd).getTime()
    && new Date(bStart).getTime() < new Date(aEnd).getTime();
}

export function auditChange(entityType, entityId, action, details, userId = 'system') {
  db.prepare(`INSERT INTO audit_logs
    (id, entity_type, entity_id, action, details_json, responsible_user, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(makeId('audit'), entityType, String(entityId), action, JSON.stringify(details ?? {}), userId, nowIso());
}

export function requireRole(user, roles) {
  if (!user || !roles.includes(user.role)) {
    throw new HttpError(403, `This action requires one of these roles: ${roles.join(', ')}.`);
  }
}

export function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}
