import { db, transaction, makeId, nowIso } from '../database/db.js';
import { HttpError, requireValue, getViolationSummary, inHubOperatingHours, auditChange, addViolation, restingVehicleStatus } from './commonService.js';
import { enqueueSharedVehicle, settleBookedChargingVehicles } from './chargingService.js';
import { notifyOperators } from './notificationService.js';


import { now as clockNow } from '../clock.js';
import { config } from '../config.js';
export function listVehicles({ kind, hubId, user }) {
  let sql = `SELECT v.*, h.name AS hub_name FROM vehicles v LEFT JOIN hubs h ON h.id=v.hub_id WHERE v.status<>'Retired'`;
  const params = [];
  if (kind) { sql += ' AND v.kind=?'; params.push(kind); }
  if (hubId) { sql += ' AND v.hub_id=?'; params.push(hubId); }
  if (user?.role === 'Student' && kind !== 'shared') {
    // A student sees the shared fleet and only their own personal vehicles (BR-07).
    sql += ` AND (v.kind='shared' OR v.owner_id=?)`; params.push(user.id);
  }
  sql += ' ORDER BY v.kind, v.hub_id, v.plate';
  return db.prepare(sql).all(...params);
}

/*
 * Vietnamese motorcycle plate: 2 digits for the province (11-99), 1 or 2 series letters (optionally followed by a digit),
 * then 5 digits written as 000.01 to 999.99. Examples: 59A-123.45, 62AN-116.30, 59X1-123.45. Spaces and the dash are optional
 * when typing. The letters I, J, O, Q and W are not used in series. Returns the plate in the form "59A-123.45", or null.
 */
const VN_PLATE = /^(1[1-9]|[2-9]\d)-?([ABCDEFGHKLMNPRSTUVXYZ]{1,2})(\d)?[-\s]?(\d{3})\.?(\d{2})$/;
export function normalizeVnMotorcyclePlate(value) {
  const match = VN_PLATE.exec(String(value || '').trim().toUpperCase());
  if (!match || match[4] + match[5] === '00000') return null;
  return `${match[1]}${match[2]}${match[3] || ''}-${match[4]}.${match[5]}`;
}

export function createPersonalVehicle({ user, plate, vehicleType = 'Motorcycle', connectorType = 'Type2', hubId }) {
  requireValue(user?.role === 'Student', 403, 'Only students can add a personal vehicle.');
  const cleanPlate = normalizeVnMotorcyclePlate(plate);
  requireValue(cleanPlate, 400, 'Enter a Vietnamese motorcycle plate, for example 59A-123.45 or 62AN-116.30.');
  requireValue(vehicleType === 'Motorcycle', 400, 'Only motorcycles are supported.');
  requireValue(['Type2', 'GB/T'].includes(connectorType), 400, 'Choose a supported connector type.');
  requireValue(db.prepare('SELECT id FROM hubs WHERE id=?').get(hubId), 404, 'Hub not found.');
  const id = makeId('vehicle');
  try {
    db.prepare(`INSERT INTO vehicles
      (id, plate, vehicle_type, connector_type, kind, hub_id, owner_id, battery_level, status, updated_at)
      VALUES (?, ?, ?, ?, 'personal', ?, ?, 50, 'Available', ?)`)
      .run(id, cleanPlate, vehicleType, connectorType, hubId, user.id, nowIso());
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) throw new HttpError(409, 'This license plate is already registered.');
    throw error;
  }
  auditChange('Vehicle', id, 'PERSONAL_VEHICLE_CREATED', { plate: cleanPlate }, user.id);
  return db.prepare('SELECT * FROM vehicles WHERE id=?').get(id);
}

export function listBookings(user) {
  requireValue(user, 401, 'You must be logged in to view bookings.');
  const sql = `SELECT b.*, v.plate, v.battery_level, v.status AS vehicle_status,
    h.name AS hub_name, h.location AS hub_location, dh.name AS destination_hub_name
    FROM bookings b JOIN vehicles v ON v.id=b.vehicle_id JOIN hubs h ON h.id=b.hub_id LEFT JOIN hubs dh ON dh.id=b.destination_hub_id
    ${user.role === 'Student' ? 'WHERE b.user_id=?' : ''}
    ORDER BY b.created_at DESC LIMIT 100`;
  return user.role === 'Student' ? db.prepare(sql).all(user.id) : db.prepare(sql).all();
}

// BR-11: a shared vehicle can be booked for a pickup time at most 30 minutes ahead (it is held from the moment of booking).
const MAX_PICKUP_AHEAD_MINUTES = 30;

// UC-005. Every state-dependent check runs inside the transaction that writes the booking (BR-08, BR-36).
export function createBooking({ user, vehicleId, destinationHubId = null, pickupInMinutes = 0 }) {
  // The student picks a pickup time on the clock; the client sends it as whole minutes from now (0 = now), at most 30.
  const ahead = Number(pickupInMinutes);
  requireValue(Number.isInteger(ahead) && ahead >= 0 && ahead <= MAX_PICKUP_AHEAD_MINUTES, 400,
    `Choose a pickup time from now to ${MAX_PICKUP_AHEAD_MINUTES} minutes from now.`);
  requireValue(user?.role === 'Student', 403, 'Only students can book shared vehicles.');
  const restriction = getViolationSummary(user.id);
  requireValue(!restriction.suspended, 403,
    `Your account is suspended from creating new bookings until ${restriction.suspendedUntilText} (BR-59).`);
  const bookingId = makeId('booking');

  transaction(() => {
    const now = nowIso();
    const vehicle = db.prepare(`SELECT v.*, h.open_time, h.close_time, h.status AS hub_status
      FROM vehicles v JOIN hubs h ON h.id=v.hub_id WHERE v.id=? AND v.kind='shared'`).get(vehicleId);
    requireValue(vehicle, 404, 'Shared vehicle not found.');
    requireValue(vehicle.hub_status === 'Open', 409,
      `The selected Hub is closed. Operating hours: ${vehicle.open_time}–${vehicle.close_time}.`);
    requireValue(inHubOperatingHours({ open_time: vehicle.open_time, close_time: vehicle.close_time }, now), 409,
      `New bookings are accepted only during Hub operating hours: ${vehicle.open_time}–${vehicle.close_time} (BR-42).`);
    const existing = db.prepare(`SELECT id FROM bookings WHERE user_id=? AND status IN ('Confirmed','In Progress','Overdue')`).get(user.id);
    if (existing) throw new HttpError(409, 'You already have an active shared-vehicle booking (BR-09).', { bookingId: existing.id });
    requireValue(vehicle.status === 'Available' && vehicle.battery_level >= config.booking.minimumBatteryToBookPercent, 409,
      `Only an Available shared vehicle with at least ${config.booking.minimumBatteryToBookPercent}% battery can be booked (BR-10).`);

    const pickupFrom = new Date(clockNow() + Number(pickupInMinutes) * 60 * 1000).toISOString();
    const deadline = new Date(clockNow() + (Number(pickupInMinutes) + config.booking.pickupHoldMinutes) * 60 * 1000).toISOString();
    const reserved = db.prepare(`UPDATE vehicles SET status='Reserved', updated_at=?
      WHERE id=? AND status='Available' AND battery_level>=?`).run(now, vehicleId, config.booking.minimumBatteryToBookPercent);
    requireValue(reserved.changes === 1, 409, 'Vehicle availability changed. Please select another vehicle.');
    // BR-39: the Shared slot kept for the vehicle is released when a student books it. A vehicle that is on a charger
    // keeps its slot until the student picks it up (it is moved back to that slot first).
    // The slot is remembered on the booking so the student can be told where to find the vehicle.
    const pickupSlotCode = db.prepare(`SELECT code FROM parking_slots WHERE current_vehicle_id=? AND slot_type='Shared'`).get(vehicleId)?.code ?? null;
    const onCharger = db.prepare(`SELECT 1 FROM charging_requests WHERE vehicle_id=? AND status IN ('Assigned','Charging')`).get(vehicleId);
    if (!onCharger) db.prepare(`UPDATE parking_slots SET status='Available', current_vehicle_id=NULL, updated_at=?
      WHERE current_vehicle_id=? AND slot_type='Shared'`).run(now, vehicleId);
    if (destinationHubId) {
      const destination = db.prepare('SELECT * FROM hubs WHERE id=?').get(destinationHubId);
      requireValue(destination, 404, 'Destination Hub not found.');
      requireValue(destination.status === 'Open', 409, 'The destination Hub is closed. Choose another Hub.');
      const freeSlots = db.prepare(`SELECT COUNT(*) AS n FROM parking_slots WHERE hub_id=? AND slot_type='Shared' AND status='Available'`).get(destinationHubId).n;
      // A round trip (same Hub) is allowed: the slot the vehicle leaves at pickup is free again when it comes back.
      const roundTrip = destinationHubId === vehicle.hub_id ? 1 : 0;
      requireValue(freeSlots + roundTrip > 0, 409, `${destination.name} has no free Shared slot right now. Choose another Hub.`);
    }
    db.prepare(`INSERT INTO bookings (id,user_id,vehicle_id,hub_id,status,pickup_deadline,created_at,destination_hub_id,pickup_from,pickup_slot_code)
      VALUES (?,?,?,?, 'Confirmed', ?, ?, ?, ?, ?)`)
      .run(bookingId, user.id, vehicleId, vehicle.hub_id, deadline, now, destinationHubId || null, pickupFrom, pickupSlotCode);
    // The vehicle's next use is the pickup time; a booked vehicle never keeps a place in the charging queue.
    db.prepare('UPDATE vehicles SET next_required_usage_at=? WHERE id=?').run(pickupFrom, vehicleId);
    auditChange('Booking', bookingId, 'BOOKING_CONFIRMED', { vehicleId, pickupFrom, pickupDeadline: deadline, destinationHubId }, user.id);
  });
  settleBookedChargingVehicles();
  return db.prepare(`SELECT b.*, v.plate, h.name AS hub_name FROM bookings b
    JOIN vehicles v ON v.id=b.vehicle_id JOIN hubs h ON h.id=b.hub_id WHERE b.id=?`).get(bookingId);
}

// UC-006. BR-17: only the student who owns the booking can pick up the vehicle.
export function pickupBooking({ user, bookingId }) {
  let windowElapsed = false;
  transaction(() => {
    const now = nowIso();
    const booking = db.prepare(`SELECT b.*, v.status AS vehicle_status FROM bookings b
      JOIN vehicles v ON v.id=b.vehicle_id WHERE b.id=?`).get(bookingId);
    requireValue(booking, 404, 'Booking not found.');
    requireValue(user?.role === 'Student' && booking.user_id === user.id, 403, 'Only the booking owner can pick up this vehicle (BR-17).');
    requireValue(booking.status === 'Confirmed', 409, 'Only a Confirmed booking can be picked up.');

    if (Date.parse(booking.pickup_deadline) <= clockNow()) {
      // E3: the booking is expired now, the vehicle is released and one point is recorded (BR-11, BR-52).
      // BR-57: no point when the vehicle itself failed in the meantime.
      db.prepare(`UPDATE bookings SET status='Expired' WHERE id=? AND status='Confirmed'`).run(bookingId);
      db.prepare(`UPDATE vehicles SET status='Available', updated_at=? WHERE id=? AND status='Reserved'`).run(now, booking.vehicle_id);
      addViolation(booking.user_id, 1, `Shared vehicle was not collected within the ${config.booking.pickupHoldMinutes}-minute pickup hold.`, 'booking', bookingId,
        { exemptCause: booking.vehicle_status === 'Out of Service' ? 'vehicle failure' : undefined });
      auditChange('Booking', bookingId, 'BOOKING_EXPIRED', { detectedAt: 'pickup' }, 'system');
      windowElapsed = true;
      return; // commit the expiry
    }
    requireValue(booking.vehicle_status === 'Reserved', 409, 'The reserved vehicle is not available.');
    // A student who arrives before the chosen pickup time may take the vehicle early (UC-006): the pickup time only
    // starts the 15-minute hold, it is not a lock. The hold deadline stays the one set at booking time (a late student still gets a point).
    const from = Date.parse(booking.pickup_from || booking.created_at);
    const onCharger = db.prepare(`SELECT 1 FROM charging_requests WHERE vehicle_id=? AND status IN ('Assigned','Charging')`).get(booking.vehicle_id);
    const leavingCharger = db.prepare(`SELECT 1 FROM move_vehicle_requests WHERE vehicle_id=? AND direction='FROM_CHARGER' AND status IN ('Requested','In Progress')`).get(booking.vehicle_id);
    requireValue(!onCharger && !leavingCharger, 409, onCharger && clockNow() < from
      ? `The vehicle is still charging and will be ready at ${new Date(from).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' })}. Please wait.`
      : 'The vehicle is still being brought back from the charger. Please wait a moment.');
    const minutesEarly = Math.max(0, Math.round((from - clockNow()) / 60000));
    db.prepare(`UPDATE parking_slots SET status='Available', current_vehicle_id=NULL, updated_at=? WHERE current_vehicle_id=? AND slot_type='Shared'`).run(now, booking.vehicle_id);
    // start_battery is the starting point of the trip's battery consumption (NI-11); without it the timer would subtract from an already reduced level.
    const started = db.prepare(`UPDATE bookings SET status='In Progress', started_at=?,
      start_battery=(SELECT battery_level FROM vehicles WHERE id=bookings.vehicle_id) WHERE id=? AND status='Confirmed'`).run(now, bookingId);
    requireValue(started.changes === 1, 409, 'The booking changed. Please reload and try again.');
    const inUse = db.prepare(`UPDATE vehicles SET status='In Use', updated_at=? WHERE id=? AND status='Reserved'`).run(now, booking.vehicle_id);
    requireValue(inUse.changes === 1, 409, 'The reserved vehicle is not available.');
    auditChange('Booking', bookingId, 'SHARED_VEHICLE_PICKED_UP', { early: minutesEarly > 0, minutesEarly }, user.id);
  });
  requireValue(!windowElapsed, 409,
    `The ${config.booking.pickupHoldMinutes}-minute pickup window has elapsed. The booking is now Expired (BR-11). You may create a new booking.`);
  return db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId);
}

// UC-007. A failed return leaves the trip active and the vehicle In Use (BR-36).
// The battery level is taken from the vehicle's own simulated level (the trip timer lowers it), so the student does not type it.
// Pass batteryLevel only to override it (tests, manual correction). Without returnSlotId the first free Shared slot of
// hubId (or of the Hub chosen at booking) is used.
export function returnBooking({ user, bookingId, returnSlotId, hubId, batteryLevel, reportProblem = false, problemNote = '' }) {
  const note = String(problemNote || '').trim().slice(0, 500);
  const incidentId = reportProblem ? makeId('incident') : null;
  let battery = null;
  let lowBattery = false;
  let nextVehicleStatus = null;
  let tripHours = null;

  transaction(() => {
    const now = nowIso();
    const booking = db.prepare(`SELECT b.*, v.status AS vehicle_status FROM bookings b
      JOIN vehicles v ON v.id=b.vehicle_id WHERE b.id=?`).get(bookingId);
    requireValue(booking, 404, 'Booking not found.');
    requireValue(user?.role === 'Student' && booking.user_id === user.id, 403, 'Only the booking owner can return this vehicle.');
    requireValue(['In Progress', 'Overdue'].includes(booking.status) && booking.vehicle_status === 'In Use', 409,
      'The vehicle does not have an active trip (BR-17).');
    const rawBattery = batteryLevel === undefined || batteryLevel === null || batteryLevel === ''
      ? db.prepare('SELECT battery_level FROM vehicles WHERE id=?').get(booking.vehicle_id).battery_level : Number(batteryLevel);
    requireValue(Number.isFinite(rawBattery) && Number.isInteger(Math.round(rawBattery)) && rawBattery >= 0 && rawBattery <= 100, 400, 'Battery level must be between 0 and 100.');
    battery = Math.round(rawBattery);
    lowBattery = battery < config.booking.minimumBatteryToBookPercent;                           // BR-18
    nextVehicleStatus = reportProblem ? 'Out of Service' : restingVehicleStatus(battery);

    let slotId = returnSlotId;
    if (!slotId) {
      const targetHub = hubId || booking.destination_hub_id;
      requireValue(targetHub, 400, 'Choose the Hub where you are returning the vehicle.');
      const free = db.prepare(`SELECT id FROM parking_slots WHERE hub_id=? AND slot_type='Shared' AND status='Available' ORDER BY code LIMIT 1`).get(targetHub);
      requireValue(free, 409, 'That Hub has no free Shared slot right now. Choose another Hub.');
      slotId = free.id;
    }
    const slot = db.prepare('SELECT * FROM parking_slots WHERE id=?').get(slotId);
    requireValue(slot && slot.slot_type === 'Shared', 400, 'A shared vehicle must be returned to a Shared slot (BR-17, BR-38).');
    requireValue(slot.status === 'Available', 409, 'The selected Shared slot is not free. Choose another slot or Hub.');

    const startedMs = Date.parse(booking.started_at);
    tripHours = Number.isFinite(startedMs) ? (clockNow() - startedMs) / 3600000 : 0;

    const slotTaken = db.prepare(`UPDATE parking_slots SET status='Occupied', current_vehicle_id=?, updated_at=?
      WHERE id=? AND status='Available'`).run(booking.vehicle_id, now, slot.id);
    requireValue(slotTaken.changes === 1, 409, 'The selected Shared slot was just taken. Choose another slot.');
    db.prepare(`UPDATE bookings SET status='Completed', returned_at=? WHERE id=?`).run(now, bookingId);
    db.prepare(`UPDATE vehicles SET hub_id=?, battery_level=?, status=?, updated_at=? WHERE id=?`)
      .run(slot.hub_id, battery, nextVehicleStatus, now, booking.vehicle_id);

    if (reportProblem) {
      // A3: the return is recorded, an Open incident is created and the vehicle is Out of Service.
      db.prepare(`INSERT INTO incidents (id,hub_id,vehicle_id,summary,status,created_at,category,severity,source,reported_by,updated_at)
        VALUES (?,?,?,?,'Open',?, 'Vehicle fault','Medium','return',?,?)`)
        .run(incidentId, slot.hub_id, booking.vehicle_id, note || 'Vehicle problem reported during return.', now, user.id, now);
      notifyOperators({ kind: 'incident_reported', entityType: 'Incident', entityId: incidentId, severity: 'warning',
        title: 'Problem reported at return', message: note || 'A student reported a vehicle problem while returning it.' });
      auditChange('Incident', incidentId, 'INCIDENT_OPENED', { vehicleId: booking.vehicle_id, source: 'return', bookingId }, user.id);
    }
    // A5 / BR-52: one point for a trip over 3 hours. The student can dispute it (BR-58, BR-57).
    if (tripHours > config.booking.maxTripHours) {
      addViolation(user.id, 1, `Shared-vehicle trip exceeded the ${config.booking.maxTripHours}-hour maximum.`, 'booking', bookingId);
    }
    // BR-25: a returned vehicle that needs charging gets a charging request automatically.
    if (lowBattery && !reportProblem) enqueueSharedVehicle(booking.vehicle_id, slot.hub_id);
    auditChange('Booking', bookingId, 'SHARED_VEHICLE_RETURNED',
      { returnSlotId: slot.id, hubId: slot.hub_id, batteryLevel: battery, lowBattery, reportProblem, tripHours: Number(tripHours.toFixed(2)) }, user.id);
  });
  return {
    booking: db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId),
    vehicleStatus: nextVehicleStatus,
    chargingQueued: lowBattery && !reportProblem,
    incidentCreated: Boolean(incidentId),
    tripHours: Number(tripHours.toFixed(2))
  };
}

// BR-13: a booking can be cancelled only before it starts (before pickup).
export function cancelBooking({ user, bookingId }) {
  transaction(() => {
    const now = nowIso();
    const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId);
    requireValue(booking, 404, 'Booking not found.');
    requireValue(user.role !== 'Student' || booking.user_id === user.id, 403, 'Only the booking owner can cancel this booking.');
    requireValue(booking.status === 'Confirmed', 409, 'Only a booking that has not started can be cancelled.');
    const cancelled = db.prepare(`UPDATE bookings SET status='Cancelled' WHERE id=? AND status='Confirmed'`).run(bookingId);
    requireValue(cancelled.changes === 1, 409, 'The booking changed. Please reload and try again.');
    // BR-15: a cancelled booking never leaves the vehicle Reserved.
    db.prepare(`UPDATE vehicles SET status='Available', updated_at=? WHERE id=? AND status='Reserved'`).run(now, booking.vehicle_id);
    auditChange('Booking', bookingId, 'BOOKING_CANCELLED', {}, user.id);
  });
  return db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId);
}