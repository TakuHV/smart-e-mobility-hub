// Tests added after the lecturer's feedback on Submission #3 (points 7, 8, 12, 13, 14 and 19).
import '../testSetup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { db, makeId, nowIso } from '../src/database/db.js';
import { jump, now as clockNow } from '../src/clock.js';
import { addUser, makeHub, addSlot, addCharger, addVehicle, row, notificationKinds } from './helpers.js';
import { createReservation, arriveReservation, listSlots } from '../src/services/parkingService.js';
import { createBooking, pickupBooking } from '../src/services/vehicleService.js';
import { runMaintenance, runScheduler, enqueueSharedVehicle, cancelMoveRequest, startMoveRequest, completeMoveRequest } from '../src/services/chargingService.js';
import { updateHub } from '../src/services/adminService.js';
import { createTask, startTask, completeTask, cancelTask, planFromHandoff } from '../src/services/redistributionService.js';
import { closeHandoff } from '../src/services/simulationService.js';
import { restingVehicleStatus } from '../src/services/commonService.js';

const fail = (fn, status) => assert.throws(fn, error => error.status === status, `expected HTTP ${status}`);
// Moves the demo clock forward to the next hh:mm in Vietnam time, so a parking period never crosses midnight.
const toVnTime = (h, m = 0) => {
  const vn = (Math.floor(clockNow() / 60000) + 7 * 60) % (24 * 60);
  jump(((h * 60 + m - vn) + 24 * 60) % (24 * 60) || 24 * 60);
};
const at = minutes => new Date(clockNow() + minutes * 60000).toISOString();
const student = () => addUser('Student');
const personal = (hub, owner) => addVehicle({ kind: 'personal', hubId: hub, ownerId: owner.id, battery: 60 });

test('Feedback 7: one Personal slot takes several reservations at different times; a later booking does not block the slot now', () => {
  toVnTime(8);
  const hub = makeHub();
  const slot = addSlot(hub, 'Personal');
  const a = student(), b = student(), c = student();
  const afternoon = createReservation({ user: a, vehicleId: personal(hub, a).id, hubId: hub, slotId: slot, startAt: at(360), endAt: at(480) });
  assert.equal(row('SELECT status FROM parking_slots WHERE id=?', slot).status, 'Available', 'booking 14:00-16:00 at 08:00 leaves the slot free');
  const morning = createReservation({ user: b, vehicleId: personal(hub, b).id, hubId: hub, slotId: slot, startAt: at(5), endAt: at(120) });
  assert.equal(morning.status, 'Confirmed', 'the slot can still be used in the morning');

  const carC = personal(hub, c);
  fail(() => createReservation({ user: c, vehicleId: carC.id, hubId: hub, slotId: slot, startAt: at(400), endAt: at(450) }), 409);  // overlaps 14:00-16:00
  fail(() => createReservation({ user: c, vehicleId: carC.id, hubId: hub, slotId: slot, startAt: at(485), endAt: at(540) }), 409);  // inside the 15-minute turnover
  const evening = createReservation({ user: c, vehicleId: carC.id, hubId: hub, slotId: slot, startAt: at(495), endAt: at(540) });
  assert.equal(evening.status, 'Confirmed');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM parking_reservations WHERE slot_id=? AND status='Confirmed'`).get(slot).n, 3);

  const offer = (start, end) => listSlots({ hubId: hub, slotType: 'Personal', startAt: at(start), endAt: at(end) }).find(s => s.id === slot).available_for_period;
  assert.equal(offer(360, 480), false);
  assert.equal(offer(140, 200), true);

  jump(5);
  arriveReservation({ user: b, reservationId: morning.id });
  assert.equal(row('SELECT status FROM parking_slots WHERE id=?', slot).status, 'Occupied');
  assert.equal(offer(145, 175), true, 'a later free window is offered although the slot is occupied now');
  assert.equal(offer(1, 30), false, 'a period that starts now needs the slot to be physically free');
  assert.equal(row('SELECT status FROM parking_reservations WHERE id=?', afternoon.id).status, 'Confirmed');
});

test('Feedback 7: the database refuses two overlapping windows on one slot even when the service check is skipped', () => {
  const hub = makeHub();
  const slot = addSlot(hub, 'Personal');
  const owner = student();
  const car = personal(hub, owner);
  const insert = (start, end) => db.prepare(`INSERT INTO parking_reservations (id,user_id,vehicle_id,hub_id,slot_id,status,start_at,end_at,expires_at,created_at)
    VALUES (?,?,?,?,?,'Confirmed',?,?,?,?)`).run(makeId('parking'), owner.id, car.id, hub, slot, start, end, start, nowIso());
  insert(at(60), at(120));
  assert.throws(() => insert(at(90), at(150)), /PARKING_WINDOW_OVERLAP/);
  insert(at(120), at(180));   // touching windows are allowed by the database; the service adds the turnover buffer
});

test('Feedback 7: early check-in needs the moved window to be free; a blocked slot is reported and gives no point', () => {
  toVnTime(9);
  const hub = makeHub();
  const slot = addSlot(hub, 'Personal');
  const x = student(), y = student();
  const later = createReservation({ user: x, vehicleId: personal(hub, x).id, hubId: hub, slotId: slot, startAt: at(120), endAt: at(180) });
  const sooner = createReservation({ user: y, vehicleId: personal(hub, y).id, hubId: hub, slotId: slot, startAt: at(30), endAt: at(60) });
  fail(() => arriveReservation({ user: x, reservationId: later.id }), 409);
  assert.equal(row('SELECT status FROM parking_reservations WHERE id=?', later.id).status, 'Confirmed', 'a refused early check-in changes nothing');

  jump(30);
  const stranger = addVehicle({ kind: 'personal', hubId: hub, ownerId: student().id, battery: 50 });
  db.prepare(`UPDATE parking_slots SET status='Occupied', current_vehicle_id=? WHERE id=?`).run(stranger.id, slot);
  fail(() => arriveReservation({ user: y, reservationId: sooner.id }), 409);
  assert.ok(notificationKinds(null, 'Operator').includes('parking_slot_blocked'), 'the Operators are told');
  jump(20);
  runMaintenance();
  assert.equal(row('SELECT status FROM parking_reservations WHERE id=?', sooner.id).status, 'Expired');
  assert.equal(row('SELECT COUNT(*) AS n FROM violations WHERE source_id=?', sooner.id).n, 0, 'no point when the slot was blocked');
});

test('Feedback 19: two requests for the same vehicle; the database index refuses a second active booking', () => {
  const hub = makeHub();
  const vehicle = addVehicle({ kind: 'shared', hubId: hub, battery: 90, slotId: addSlot(hub, 'Shared') });
  const first = student(), second = student();
  const booking = createBooking({ user: first, vehicleId: vehicle.id });
  fail(() => createBooking({ user: second, vehicleId: vehicle.id }), 409);
  assert.throws(() => db.prepare(`INSERT INTO bookings (id,user_id,vehicle_id,hub_id,status,pickup_deadline,created_at) VALUES (?,?,?,?,'Confirmed',?,?)`)
    .run(makeId('booking'), second.id, vehicle.id, hub, booking.pickup_deadline, nowIso()), /UNIQUE constraint failed/);
});

test('Feedback 8 and 19: pickup and expiry cannot both win', () => {
  const hub = makeHub();
  const picked = addVehicle({ kind: 'shared', hubId: hub, battery: 90, slotId: addSlot(hub, 'Shared') });
  const missed = addVehicle({ kind: 'shared', hubId: hub, battery: 90, slotId: addSlot(hub, 'Shared') });
  const a = student(), b = student();
  const taken = createBooking({ user: a, vehicleId: picked.id });
  const late = createBooking({ user: b, vehicleId: missed.id });
  pickupBooking({ user: a, bookingId: taken.id });
  jump(20);                                     // both holds have ended
  runMaintenance();
  assert.equal(row('SELECT status FROM bookings WHERE id=?', taken.id).status, 'In Progress', 'a picked-up booking is never expired');
  assert.equal(row('SELECT COUNT(*) AS n FROM violations WHERE source_id=?', taken.id).n, 0);
  assert.equal(row('SELECT status FROM bookings WHERE id=?', late.id).status, 'Expired');
  fail(() => pickupBooking({ user: b, bookingId: late.id }), 409);
});

test('Feedback 19: the Scheduler and an Operator acting on the same request never double-assign', () => {
  const operator = addUser('Operator');
  const hub = makeHub();
  addCharger(hub);
  const vehicle = addVehicle({ kind: 'shared', hubId: hub, battery: 20, slotId: addSlot(hub, 'Shared') });
  enqueueSharedVehicle(vehicle.id, hub);
  runScheduler(hub);
  runScheduler(hub);                            // a second run in the same state changes nothing
  const open = () => db.prepare(`SELECT * FROM move_vehicle_requests WHERE vehicle_id=? AND status IN ('Requested','In Progress')`).all(vehicle.id);
  assert.equal(open().length, 1);
  const first = open()[0];
  cancelMoveRequest({ user: operator, moveRequestId: first.id });   // the Operator cancels; the Scheduler runs again
  assert.equal(row('SELECT status FROM move_vehicle_requests WHERE id=?', first.id).status, 'Cancelled');
  assert.equal(open().length, 1, 'one new request, never two');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM charging_requests WHERE vehicle_id=? AND status IN ('Queued','Assigned','Charging')`).get(vehicle.id).n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM chargers WHERE current_vehicle_id=?`).get(vehicle.id).n, 1);
  fail(() => startMoveRequest({ user: operator, moveRequestId: first.id }), 409);
  fail(() => completeMoveRequest({ user: operator, moveRequestId: first.id }), 409);
});

test('Feedback 12: the Hub Power Limit cannot be lowered below the power of the chargers in use', () => {
  const admin = addUser('Admin');
  const hub = makeHub({ power: 10 });
  const charger = addCharger(hub, 7.2);
  db.prepare(`UPDATE chargers SET status='Charging' WHERE id=?`).run(charger);
  fail(() => updateHub({ user: admin, hubId: hub, powerLimitKw: 5 }), 409);
  assert.equal(updateHub({ user: admin, hubId: hub, powerLimitKw: 8 }).power_limit_kw, 8);
});

test('Feedback 13: a move that cannot be finished releases the kept slot; the vehicle returns or is Out of Service', () => {
  const operator = addUser('Operator');
  const from = makeHub(), to = makeHub();
  const fromSlots = [addSlot(from), addSlot(from)];
  for (let i = 0; i < 5; i++) addSlot(to);
  const [v1, v2] = fromSlots.map(slotId => addVehicle({ kind: 'shared', hubId: from, battery: 80, slotId }));

  const back = createTask({ user: operator, vehicleId: v1.id, toHubId: to });
  startTask({ user: operator, taskId: back.id });
  cancelTask({ user: operator, taskId: back.id, outcome: 'returned' });
  assert.equal(row('SELECT status FROM parking_slots WHERE id=?', back.to_slot_id).status, 'Available');
  assert.deepEqual({ ...row('SELECT hub_id, status FROM vehicles WHERE id=?', v1.id) }, { hub_id: from, status: 'Available' });
  assert.equal(row('SELECT current_vehicle_id FROM parking_slots WHERE id=?', fromSlots[0]).current_vehicle_id, v1.id);

  const broken = createTask({ user: operator, vehicleId: v2.id, toHubId: to });
  startTask({ user: operator, taskId: broken.id });
  cancelTask({ user: operator, taskId: broken.id, outcome: 'vehicle_fault', note: 'Flat tyre on the way.' });
  assert.equal(row('SELECT status FROM parking_slots WHERE id=?', broken.to_slot_id).status, 'Available');
  assert.equal(row('SELECT status FROM vehicles WHERE id=?', v2.id).status, 'Out of Service');
  assert.equal(row(`SELECT COUNT(*) AS n FROM incidents WHERE vehicle_id=? AND status='Open'`, v2.id).n, 1);
});

test('Feedback 14: hand-off outcomes (Completed, Partly Completed, Failed, Cancelled) and a re-check before tasks are made', () => {
  const operator = addUser('Operator');
  const simOp = addUser('Simulation Operator');
  const from = makeHub(), to = makeHub();
  for (let i = 0; i < 6; i++) addSlot(to);
  const vehicles = [0, 1, 2].map(() => addVehicle({ kind: 'shared', hubId: from, battery: 80, slotId: addSlot(from) }));
  const handoff = (payload = { sourceHubId: from, targetHubId: to, vehicleCount: 1 }) => {
    const run = makeId('sim'), rec = makeId('rec'), id = makeId('handoff');
    db.prepare(`INSERT INTO simulation_runs (id,scenario_type,hub_id,baseline_json,parameters_json,results_json,created_by,created_at)
      VALUES (?, 'arrival_surge', ?, '{}', '{}', '{}', ?, ?)`).run(run, from, simOp.id, nowIso());
    db.prepare(`INSERT INTO recommendations (id,run_id,type,title,description,projected_benefit,payload_json,status,created_at)
      VALUES (?,?, 'REDISTRIBUTE_VEHICLES', 'Move vehicles', 'test', 'test', ?, 'Sent for Execution', ?)`).run(rec, run, JSON.stringify(payload), nowIso());
    db.prepare(`INSERT INTO recommendation_handoffs (id,recommendation_id,target_workflow,status,prefilled_payload_json,created_by,created_at)
      VALUES (?,?, 'UC-018', 'Pending', ?, ?, ?)`).run(id, rec, JSON.stringify(payload), simOp.id, nowIso());
    return { id, rec };
  };
  const status = h => [row('SELECT status FROM recommendation_handoffs WHERE id=?', h.id).status, row('SELECT status FROM recommendations WHERE id=?', h.rec).status];

  const partly = handoff();
  const t1 = createTask({ user: operator, vehicleId: vehicles[0].id, toHubId: to, handoffId: partly.id });
  const t2 = createTask({ user: operator, vehicleId: vehicles[1].id, toHubId: to, handoffId: partly.id });
  fail(() => closeHandoff({ user: operator, handoffId: partly.id, outcome: 'Failed' }), 409);   // tasks still open
  startTask({ user: operator, taskId: t1.id });
  completeTask({ user: operator, taskId: t1.id });
  cancelTask({ user: operator, taskId: t2.id });
  assert.deepEqual(status(partly), ['Partly Completed', 'Applied']);

  const failed = handoff();
  const t3 = createTask({ user: operator, vehicleId: vehicles[2].id, toHubId: to, handoffId: failed.id });
  cancelTask({ user: operator, taskId: t3.id });
  assert.deepEqual(status(failed), ['Failed', 'Proposed'], 'the recommendation can be sent again after a new check');

  const cancelled = handoff();
  closeHandoff({ user: operator, handoffId: cancelled.id, outcome: 'Cancelled', note: 'Not needed any more.' });
  assert.deepEqual(status(cancelled), ['Cancelled', 'Proposed']);

  // The live state is checked again when the tasks are created, not only when the recommendation was sent.
  const stale = handoff();
  db.prepare(`UPDATE hubs SET status='Closed' WHERE id=?`).run(to);
  assert.throws(() => planFromHandoff({ user: operator, handoffId: stale.id }), error => error.status === 409 && /no longer open/.test(error.message));
  assert.equal(row('SELECT status FROM recommendation_handoffs WHERE id=?', stale.id).status, 'Pending');
});

test('Feedback 1: one rule gives the status of a shared vehicle at rest', () => {
  assert.equal(restingVehicleStatus(29), 'Needs Charging');
  assert.equal(restingVehicleStatus(30), 'Available');
});
