import { db } from '../database/db.js';
import { HttpError, requireValue } from './commonService.js';
import { config } from '../config.js';

/*
 * QR codes on site (demo of a real deployment): every shared vehicle, parking slot and charger carries a QR code with the
 * text "SEMH:<kind>:<id>". A Student confirms that they are really at the place by scanning it:
 *  - Book a vehicle: pickup scans the vehicle; return scans the free Shared slot where the vehicle is left.
 *  - Park my vehicle: arrival scans the reserved Personal slot.
 *  - Charge my vehicle: "connected" scans the assigned charger; collecting the vehicle after charging scans the charger.
 * Operators and Admins act from the dashboard and never scan. The services stay free of QR logic; the routes call these checks.
 */
export const QR_PREFIX = 'SEMH';
export const QR_KINDS = ['vehicle', 'slot', 'charger'];
export const qrText = (kind, id) => `${QR_PREFIX}:${kind}:${id}`;

export function readQr(text) {
  requireValue(typeof text === 'string' && text.trim() !== '', 400, 'Scan the QR code to confirm.');
  const match = /^SEMH:(vehicle|slot|charger):(.+)$/.exec(text.trim());
  requireValue(match, 400, 'This is not a Smart E-Mobility Hub QR code.');
  return { kind: match[1], id: match[2] };
}

// A readable name for what a code points at ("vehicle EV-1001", "slot P-03 at Hub A", "charger CH-2 at Hub B").
function describe(kind, id) {
  if (kind === 'vehicle') {
    const v = db.prepare('SELECT plate FROM vehicles WHERE id=?').get(id);
    return v ? `vehicle ${v.plate}` : 'an unknown vehicle';
  }
  const table = kind === 'slot' ? 'parking_slots' : 'chargers';
  const row = db.prepare(`SELECT t.code, h.name AS hub_name FROM ${table} t JOIN hubs h ON h.id=t.hub_id WHERE t.id=?`).get(id);
  return row ? `${kind} ${row.code} at ${row.hub_name}` : `an unknown ${kind}`;
}

// The scanned code must be exactly the expected vehicle, slot or charger.
export function requireScan(text, kind, expectedId) {
  const code = readQr(text);
  if (code.kind !== kind || code.id !== expectedId) {
    throw new HttpError(400, `This QR code is for ${describe(code.kind, code.id)}. Scan the QR code on ${describe(kind, expectedId)}.`);
  }
}

// The demo app can send a simulated scan (scanSource 'simulated'). Outside a demo set demoData.allowSimulatedScan to false:
// then only a scan from the camera is accepted. (A real deployment would also use signed, changing codes; see README.)
export function checkScanSource(source) {
  requireValue(source !== 'simulated' || config.demoData.allowSimulatedScan, 403, 'Simulated scans are turned off. Scan the real QR code with the camera.');
}

const isStudent = user => user?.role === 'Student';

// Book a vehicle: picking up the booked shared vehicle.
export function checkPickupScan(user, bookingId, text, source) {
  if (!isStudent(user)) return;
  checkScanSource(source);
  const booking = db.prepare('SELECT vehicle_id FROM bookings WHERE id=?').get(bookingId);
  if (booking) requireScan(text, 'vehicle', booking.vehicle_id);
}

// Book a vehicle: returning it. The student leaves it in any free Shared slot and scans that slot; the slot id is used for
// the return (returnBooking then checks that the slot is a free Shared slot). With hubId the slot must be in that Hub.
export function returnSlotFromScan(user, text, hubId, source) {
  if (!isStudent(user)) return undefined;
  checkScanSource(source);
  const code = readQr(text);
  requireValue(code.kind === 'slot', 400, `This QR code is for ${describe(code.kind, code.id)}. Scan the QR code on a free Shared slot.`);
  const slot = db.prepare(`SELECT s.slot_type, s.hub_id, h.name AS hub_name FROM parking_slots s JOIN hubs h ON h.id=s.hub_id WHERE s.id=?`).get(code.id);
  requireValue(slot, 400, 'This QR code is for an unknown slot.');
  requireValue(slot.slot_type === 'Shared', 400, `This QR code is for ${describe('slot', code.id)}, which is not a Shared slot. Leave the vehicle in a free Shared slot.`);
  if (hubId) {
    const hub = db.prepare('SELECT name FROM hubs WHERE id=?').get(hubId);
    requireValue(slot.hub_id === hubId, 400, `This slot is at ${slot.hub_name}, not at ${hub?.name || 'the chosen Hub'}.`);
  }
  return code.id;
}

// Park my vehicle: arriving at the reserved Personal slot.
export function checkArriveScan(user, reservationId, text, source) {
  if (!isStudent(user)) return;
  checkScanSource(source);
  const reservation = db.prepare('SELECT slot_id FROM parking_reservations WHERE id=?').get(reservationId);
  if (reservation) requireScan(text, 'slot', reservation.slot_id);
}

// Charge my vehicle: the vehicle is connected to the assigned charger.
export function checkConnectScan(user, requestId, text, source) {
  if (!isStudent(user)) return;
  checkScanSource(source);
  const request = db.prepare('SELECT charger_id FROM charging_requests WHERE id=?').get(requestId);
  if (request?.charger_id) requireScan(text, 'charger', request.charger_id);
}

// Charge my vehicle: the owner collects the vehicle from the charger (FROM_CHARGER, not the Holding area). Bringing the
// vehicle to the charger needs no scan: the connection step right after it scans the charger.
export function checkMoveDoneScan(user, moveRequestId, text, source) {
  if (!isStudent(user)) return;
  checkScanSource(source);
  const move = db.prepare('SELECT direction, destination, charger_id FROM move_vehicle_requests WHERE id=?').get(moveRequestId);
  if (move && move.direction === 'FROM_CHARGER' && move.destination !== 'Holding') requireScan(text, 'charger', move.charger_id);
}

// Printable list of the codes of one Hub (Operator and Admin screen "QR codes").
export function listHubQrCodes(hubId) {
  const hub = db.prepare('SELECT id, name FROM hubs WHERE id=?').get(hubId);
  requireValue(hub, 404, 'Hub not found.');
  const chargers = db.prepare('SELECT id, code FROM chargers WHERE hub_id=? ORDER BY code').all(hubId)
    .map(c => ({ kind: 'charger', id: c.id, label: c.code, detail: 'Charger', qr: qrText('charger', c.id) }));
  const slots = db.prepare('SELECT id, code, slot_type FROM parking_slots WHERE hub_id=? ORDER BY slot_type, code').all(hubId)
    .map(s => ({ kind: 'slot', id: s.id, label: s.code, detail: `${s.slot_type} slot`, group: s.slot_type, qr: qrText('slot', s.id) }));
  const vehicles = db.prepare(`SELECT id, plate FROM vehicles WHERE kind='shared' AND hub_id=? ORDER BY plate`).all(hubId)
    .map(v => ({ kind: 'vehicle', id: v.id, label: v.plate, detail: 'Shared vehicle', qr: qrText('vehicle', v.id) }));
  return { hub, chargers, slots, vehicles };
}
