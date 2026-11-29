import { db, transaction, makeId, nowIso } from '../database/db.js';
import { HttpError, requireValue, auditChange, parseJson } from './commonService.js';

import { config } from '../config.js';
import { calculatePriority, compareRanked, chargeMinutesNeeded, outranksEnough } from './chargingService.js';
/*
 * What-if simulation (UC-023, UC-024, UC-025; BR-32, BR-33, BR-34).
 * A run reads a baseline snapshot and writes ONLY simulation_runs, recommendations, recommendation_handoffs
 * and audit rows. It never changes bookings, vehicles, slots, chargers or charging requests.
 */

const UNUSABLE_STATUSES = new Set(['Out of Service', 'Status Unknown', 'Connection Lost']); // BR-28

const scenarioLabels = {
  arrival_surge: 'Arrival surge (personal vehicles arrive and shared vehicles are returned)',
  capacity_pressure: 'Hub approaching full parking capacity',
  booking_rush: 'Booking rush (many shared-vehicle bookings at one Hub)',
  charger_outage: 'Charger outage',
  charging_demand: 'Increased charging demand'
};

// "Sudden increase of arrivals" (parking_surge) and "Vehicle concentration at one Hub" (vehicle_imbalance) were merged into
// arrival_surge. The old names are still accepted by the API and mapped here; runs stored under the old names keep their name.
function normalizeScenario(scenarioType, input) {
  if (scenarioType === 'parking_surge') {
    requireValue(input.slotType === undefined || ['Personal', 'Shared'].includes(input.slotType), 400, 'slotType must be Personal or Shared.');
    const n = input.demandDelta ?? 2;
    const shared = input.slotType === 'Shared';
    return ['arrival_surge', { personalArrivals: shared ? 0 : n, sharedReturns: shared ? n : 0, ...input }];
  }
  if (scenarioType === 'vehicle_imbalance') return ['arrival_surge', { personalArrivals: 0, sharedReturns: input.demandDelta ?? 2, ...input }];
  return [scenarioType, input];
}

const isOperator = user => user?.role === 'Simulation Operator' || user?.role === 'Admin';

/* ----------------------------------------------------------------------------------------------
 * Pure calculations on snapshot data
 * -------------------------------------------------------------------------------------------- */
// `extra` vehicles arrive on top of the occupied slots. `minOccupied` lets a scenario assume a fuller starting point
// than the baseline (capacity_pressure); the current values always stay the real baseline values.
function slotStats(slots, type, extra = 0, minOccupied = 0) {
  const usable = slots.filter(s => s.slot_type === type && !UNUSABLE_STATUSES.has(s.status));
  const total = usable.length;
  const occupied = usable.filter(s => s.status !== 'Available').length;
  const startOccupied = Math.min(total, Math.max(occupied, minOccupied));
  const projectedOccupied = Math.min(total, startOccupied + extra);
  return {
    total, occupied, free: total - occupied,
    percent: total ? Math.round((occupied / total) * 100) : 0,
    startOccupied,
    projectedPercent: total ? Math.round((projectedOccupied / total) * 100) : 0,
    unserved: Math.max(0, startOccupied + extra - total)
  };
}

const usableChargers = chargers => chargers.filter(c => !UNUSABLE_STATUSES.has(c.status));
const byCode = (a, b) => String(a.code).localeCompare(String(b.code), undefined, { numeric: true });

function levelOf(percent) {
  if (percent >= config.thresholds.parkingCriticalPercent) return 'Critical';
  if (percent >= config.thresholds.parkingWarningPercent) return 'Warning';
  return 'Normal';
}

// How many chargers can run at the same time without exceeding the Hub Power Limit (BR-47):
// chargers are added, lowest power first, until the sum would exceed the limit. Same rule as the Charging Scheduler.
function chargingCapacity(chargers, powerLimitKw) {
  const usable = chargers.filter(c => !UNUSABLE_STATUSES.has(c.status)).sort((a, b) => a.power_kw - b.power_kw);
  let sum = 0;
  let concurrent = 0;
  for (const charger of usable) {
    if (sum + charger.power_kw > powerLimitKw + 1e-6) break;
    sum += charger.power_kw;
    concurrent++;
  }
  return { usable: usable.length, concurrent };
}

function reserveSlots(slotType, total) {
  return slotType === 'Shared' ? Math.ceil(total * config.parking.sharedReturnReservePercent / 100) : 0; // BR-40
}

// A Hub that can receive vehicles or users: open, enough free slots (BR-40 reserve kept) and below warning level (BR-31).
function pickDestinationHub(network, sourceHubId, slotType, needed) {
  return network
    .filter(h => h.id !== sourceHubId && h.status === 'Open')
    .map(h => ({ hub: h, stats: h.slots[slotType] }))
    .filter(({ stats }) => stats.total > 0
      && stats.free - needed >= reserveSlots(slotType, stats.total)
      && Math.round(((stats.occupied + needed) / stats.total) * 100) < config.thresholds.parkingWarningPercent)
    .sort((a, b) => a.stats.percent - b.stats.percent || String(a.hub.id).localeCompare(String(b.hub.id)))[0]?.hub ?? null;
}

// How many vehicles a Hub can still take in one slot type: it keeps the return reserve (BR-40) and stays below warning level (BR-31).
function receivingRoom(stats, slotType) {
  if (!stats?.total) return 0;
  const byReserve = stats.free - reserveSlots(slotType, stats.total);
  const byWarning = Math.ceil(stats.total * config.thresholds.parkingWarningPercent / 100) - 1 - stats.occupied;
  return Math.max(0, Math.min(byReserve, byWarning));
}

// The Hub with the most room, so a move can still be proposed when no single Hub can take every vehicle.
function bestReceivingHub(network, sourceHubId, slotType) {
  return network
    .filter(h => h.id !== sourceHubId && h.status === 'Open')
    .map(h => ({ ...h, room: receivingRoom(h.slots[slotType], slotType) }))
    .filter(h => h.room >= 1)
    .sort((a, b) => b.room - a.room || String(a.id).localeCompare(String(b.id)))[0] ?? null;
}

// Shared-vehicle shortage, the same rule as the Hub dashboard: at most sharedVehicleShortagePercent of the fleet can be booked.
const shortageLimit = fleet => Math.floor(fleet * config.thresholds.sharedVehicleShortagePercent / 100);
function availabilityLevel(bookable, fleet, unservedBookings = 0) {
  if (unservedBookings > 0 || bookable === 0) return 'Critical';
  if (fleet && bookable <= shortageLimit(fleet)) return 'Warning';
  return 'Normal';
}

// A Hub that can give shared vehicles (booking rush, UC-018): open, and still above its own shortage level after giving them.
// `spare` is how many bookable vehicles it can give.
function pickDonorHub(network, receivingHubId) {
  return network
    .filter(h => h.id !== receivingHubId && h.status === 'Open')
    .map(h => ({ ...h, spare: (h.bookableSharedVehicles ?? 0) - (shortageLimit(h.sharedFleet ?? 0) + 1) }))
    .filter(h => h.spare >= 1)
    .sort((a, b) => b.spare - a.spare || String(a.id).localeCompare(String(b.id)))[0] ?? null;
}

/* ----------------------------------------------------------------------------------------------
 * Baseline snapshot (BR-32): the selected Hub in detail, and a summary of every Hub for destinations.
 * -------------------------------------------------------------------------------------------- */
function captureBaseline(hubId) {
  const hub = db.prepare('SELECT * FROM hubs WHERE id=?').get(hubId);
  requireValue(hub, 404, 'Hub not found.');
  const vehicles = db.prepare(`SELECT id,plate,kind,vehicle_type,battery_level,status FROM vehicles WHERE hub_id=?`).all(hubId);
  const slots = db.prepare(`SELECT id,code,slot_type,status FROM parking_slots WHERE hub_id=?`).all(hubId);
  const chargers = db.prepare(`SELECT id,code,power_kw,status FROM chargers WHERE hub_id=?`).all(hubId);
  // The live charging requests: registration time, battery and vehicle type let the simulation rank them like the Scheduler.
  const chargingQueue = db.prepare(`SELECT r.id,r.vehicle_id,r.request_type,r.status,r.battery_level,r.next_required_usage_at,r.registered_at,r.charger_id,
      v.vehicle_type,v.kind,v.status AS vehicle_status,v.battery_level AS vehicle_battery_level,v.next_required_usage_at AS vehicle_next_use_at
    FROM charging_requests r JOIN vehicles v ON v.id=r.vehicle_id
    WHERE r.hub_id=? AND r.status IN ('Queued','Assigned','Charging')`).all(hubId);
  const network = db.prepare('SELECT id,name,status FROM hubs ORDER BY id').all().map(h => {
    const hubSlots = db.prepare('SELECT slot_type,status FROM parking_slots WHERE hub_id=?').all(h.id);
    return {
      id: h.id, name: h.name, status: h.status,
      slots: { Shared: slotStats(hubSlots, 'Shared'), Personal: slotStats(hubSlots, 'Personal') },
      availableSharedVehicles: db.prepare(`SELECT COUNT(*) AS c FROM vehicles WHERE hub_id=? AND kind='shared' AND status='Available'`).get(h.id).c,
      // Bookable = Available with at least the minimum battery to book (BR-10); the fleet is every shared vehicle at the Hub.
      bookableSharedVehicles: db.prepare(`SELECT COUNT(*) AS c FROM vehicles WHERE hub_id=? AND kind='shared' AND status='Available' AND battery_level>=?`)
        .get(h.id, config.booking.minimumBatteryToBookPercent).c,
      sharedFleet: db.prepare(`SELECT COUNT(*) AS c FROM vehicles WHERE hub_id=? AND kind='shared'`).get(h.id).c
    };
  });
  return { hub, vehicles, slots, chargers, chargingQueue, network, capturedAt: nowIso() };
}

/* ----------------------------------------------------------------------------------------------
 * Parameter validation (UC-023 E1): invalid input is rejected with the field to correct, never silently changed.
 * -------------------------------------------------------------------------------------------- */
function readInteger(value, name, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  requireValue(Number.isInteger(n) && n >= min && n <= max, 400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

// Scheduler weights to test (TDD 2.2): need, urgency and waiting, each 0..1, together 1. Default: the configured weights.
const WEIGHT_KEYS = ['need', 'urgency', 'waiting'];
const configuredWeights = () => ({ ...config.charging.scheduler.weights });
const sameWeights = (a, b) => WEIGHT_KEYS.every(k => Math.abs(Number(a?.[k]) - Number(b?.[k])) < 1e-9);
function readWeights(input) {
  if (input === undefined || input === null || input === '') return configuredWeights();
  requireValue(typeof input === 'object' && !Array.isArray(input), 400, 'weights must be an object with need, urgency and waiting.');
  const weights = {};
  for (const key of WEIGHT_KEYS) {
    const n = Number(input[key]);
    requireValue(Number.isFinite(n) && n >= 0 && n <= 1, 400, `weights.${key} must be a number from 0 to 1.`);
    weights[key] = Math.round(n * 1000) / 1000;
  }
  const sum = WEIGHT_KEYS.reduce((total, key) => total + weights[key], 0);
  requireValue(Math.abs(sum - 1) <= 0.01, 400, `The three weights must add up to 1 (100%); they add up to ${Math.round(sum * 100)}%.`);
  return weights;
}

function readParameters(scenarioType, input, baseline) {
  const parameters = {};
  const name = String(input.label ?? '').trim().slice(0, 80);
  if (name) parameters.runName = name;
  const hasValue = value => value !== undefined && value !== null && value !== '';
  if (scenarioType === 'arrival_surge') {
    // Everything that arrives at the Hub in one situation: personal vehicles that come to park (Personal slots) and shared
    // vehicles whose trips end here (Shared slots; they can be booked again afterwards).
    parameters.personalArrivals = readInteger(input.personalArrivals, 'personalArrivals (personal vehicles arriving to park)', 0, 200, 0);
    parameters.sharedReturns = readInteger(input.sharedReturns, 'sharedReturns (shared vehicles returned to this Hub)', 0, 200, 0);
    requireValue(parameters.personalArrivals + parameters.sharedReturns > 0, 400,
      'Enter at least one personal vehicle arriving to park or one shared vehicle returned to this Hub.');
    if (parameters.sharedReturns) parameters.assumption = 'Returned shared vehicles that find a Shared slot are counted as available; their battery after the trip is not modelled.';
  } else if (scenarioType === 'capacity_pressure') {
    parameters.demandDelta = readInteger(input.demandDelta, 'demandDelta (extra arriving vehicles)', 1, 200, 2);
    const slotType = input.slotType ?? 'Personal';
    requireValue(['Personal', 'Shared'].includes(slotType), 400, 'slotType must be Personal or Shared.');
    parameters.slotType = slotType;
    if (scenarioType === 'capacity_pressure') {
      // The Hub is assumed to start this full (or fuller, if the baseline already is) before the extra vehicles arrive.
      parameters.startOccupancyPercent = readInteger(input.startOccupancyPercent, 'startOccupancyPercent (starting occupancy)', 50, 100, 90);
    }
  } else if (scenarioType === 'booking_rush') {
    // Extra shared-vehicle bookings at this Hub in a short period (before any vehicle can be moved in or returned).
    parameters.bookingRequests = readInteger(input.bookingRequests ?? input.demandDelta, 'bookingRequests (shared-vehicle bookings at this Hub)', 1, 200, 5);
  } else {
    if (scenarioType === 'charging_demand') {
      parameters.demandDelta = readInteger(input.demandDelta, 'demandDelta (extra charging requests)', 1, 200, 2);
      parameters.urgentSharePercent = readInteger(input.urgentSharePercent, 'urgentSharePercent (share of requests with a tight deadline)', 0, 100, 30);
      parameters.demandSeed = readInteger(input.demandSeed, 'demandSeed (demand sample number)', 1, 9999, 1);
      // MVP rule: the Hub Power Limit is a what-if input of the outage scenario only; a normal Hub runs all its chargers.
      requireValue(!hasValue(input.powerLimitKw), 400, 'A different Hub Power Limit can only be tested in the Charger outage scenario.');
    } else {
      const usable = usableChargers(baseline.chargers).sort(byCode);
      requireValue(usable.length > 0, 400, 'This Hub has no usable charger to put out of service.');
      let out;
      if (Array.isArray(input.outageChargerIds) && input.outageChargerIds.length) {
        const ids = [...new Set(input.outageChargerIds.map(String))];
        out = ids.map(id => usable.find(c => c.id === id));
        requireValue(out.every(Boolean), 400, 'Choose chargers of this Hub that are currently usable (not already out of service).');
      } else {
        // No charger chosen: the first chargers by code are assumed out of service (deterministic and repeatable).
        out = usable.slice(0, readInteger(input.chargerOutageCount, 'chargerOutageCount', 1, usable.length, 1));
      }
      // Optional busy-hour demand during the outage; 0 = only the live requests.
      parameters.demandDelta = readInteger(input.demandDelta, 'demandDelta (extra charging requests)', 0, 200, 0);
      if (parameters.demandDelta > 0) {
        parameters.urgentSharePercent = readInteger(input.urgentSharePercent, 'urgentSharePercent (share of requests with a tight deadline)', 0, 100, 30);
        parameters.demandSeed = readInteger(input.demandSeed, 'demandSeed (demand sample number)', 1, 9999, 1);
      }
      parameters.chargerOutageCount = out.length;
      parameters.outageChargerIds = out.map(c => c.id);
      parameters.outageChargerCodes = out.map(c => c.code);
      if (hasValue(input.powerLimitKw)) {
        const limit = Number(input.powerLimitKw);
        requireValue(Number.isFinite(limit) && limit > 0 && limit <= 1000, 400, 'powerLimitKw must be a number above 0 and at most 1000.');
        parameters.powerLimitKw = limit; // what-if on a different Hub Power Limit; comparable with other runs (UC-024)
      }
    }
    parameters.weights = readWeights(input.weights);
  }
  parameters.note = 'Scenario assumptions affect this stored simulation only; live resources are not changed.';
  return parameters;
}

/* ----------------------------------------------------------------------------------------------
 * Simulation
 * -------------------------------------------------------------------------------------------- */
/* ----------------------------------------------------------------------------------------------
 * Charging queue simulation (charger_outage, charging_demand).
 * It replays the Smart Charging rules of chargingService.js (docs/Smart_Charging_Explain.docx) on a copy of the Hub:
 *  - ranking: calculatePriority() and compareRanked() with the weights of the run (class H, then L, then X; score);
 *  - Hub Power Limit: only as many chargers run at the same time as the limit allows (BR-47);
 *  - shared vehicles: a shared vehicle at 90% (sharedStopPercent) or more always gives way to a personal request; one
 *    that reaches 90% while someone waits stops there; a personal request displaces a shared vehicle below 90% only if
 *    outranksEnough() (better class, or a score higher by preemptMarginPoints); a booked shared vehicle is never displaced;
 *    a shared vehicle below 60% (sharedMandatoryBelowPercent) that waits takes the charger of a shared vehicle that only
 *    uses idle time. A stopped or displaced shared vehicle is planned again only when a charger is free and nobody
 *    waits (enqueueIdleShared), so it does not come back while someone waits;
 *  - Holding: a new personal request that would have to wait is refused when the waiting personal requests and the
 *    vehicles in Holding exceed the usable part of the Holding area (holdingFreeReservePercent stays free);
 *  - moves: a Move Vehicle Request takes moveAutoSendSeconds + fieldMoveSeconds before charging starts and after it ends;
 *    a personal vehicle keeps its charger pickupGraceMinutes after it is full (then it goes to Holding).
 * All simulated requests arrive at the baseline moment (registered up to 30 minutes earlier), in registration order.
 * Simplifications: no request arrives later; the Scheduler is re-run every 5 simulated minutes and at every change.
 * -------------------------------------------------------------------------------------------- */
const MINUTE = 60000;
const TICK_MS = 5 * MINUTE;
const HORIZON_MS = 72 * 60 * MINUTE;
const TIGHT_SLACK_MINUTES = 120; // "tight deadline": at most 2 hours to spare before the usage time (not the Scheduler's class H)

// Small seeded random generator (mulberry32): the same seed always gives the same simulated demand.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Extra personal requests. Tight-deadline ones are needed 15-120 minutes after they could be fully charged; the others
// have 3-10 hours to spare. Battery 10-70%. They registered up to 30 minutes before the baseline.
function simulatedRequests(count, tightSharePercent, seed, startMs) {
  const random = seededRandom(seed);
  const between = (min, max) => min + Math.floor(random() * (max - min + 1));
  const tightCount = Math.round(count * tightSharePercent / 100);
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const tight = new Set(order.slice(0, tightCount));
  return Array.from({ length: count }, (_, i) => {
    const battery = between(10, 70);
    const needed = chargeMinutesNeeded(battery, 'Motorcycle');
    const slack = tight.has(i) ? between(15, 120) : between(180, 600);
    return {
      id: `sim-${String(i + 1).padStart(3, '0')}`, label: `Simulated #${i + 1}`, source: 'simulated', kind: 'personal',
      battery, registrationBattery: battery, vehicleType: 'Motorcycle', running: false, reserved: false,
      nextUseMs: startMs + Math.round((needed + slack) * MINUTE),
      registeredMs: startMs - between(0, 30) * MINUTE
    };
  });
}

// The live requests of the baseline. A request on a charger that stays usable keeps it; one on a charger that is out of
// service in the scenario goes back to the queue.
function existingRequests(baseline, outIds) {
  return baseline.chargingQueue.map((r, i) => {
    const kind = r.kind === 'shared' || r.request_type === 'shared_automatic' ? 'shared' : 'personal';
    const onCharger = (r.status === 'Charging' || r.status === 'Assigned') && r.charger_id && !outIds.has(r.charger_id);
    const battery = Number(r.status === 'Charging' ? (r.vehicle_battery_level ?? r.battery_level) : r.battery_level);
    const nextUse = kind === 'shared' ? (r.vehicle_next_use_at || r.next_required_usage_at) : r.next_required_usage_at;
    return {
      id: r.id, label: `${kind === 'shared' ? 'Live shared' : 'Live personal'} ${i + 1}`, source: 'existing', kind,
      battery, registrationBattery: Number(r.battery_level), vehicleType: r.vehicle_type || 'Motorcycle',
      running: Boolean(onCharger), reserved: r.vehicle_status === 'Reserved',
      nextUseMs: nextUse ? Date.parse(nextUse) : null,
      registeredMs: r.registered_at ? Date.parse(r.registered_at) : Date.parse(baseline.capturedAt)
    };
  });
}

// Usable part of the Holding area and how much of it is taken at the baseline (same rule as holdingArea()).
function holdingAtBaseline(baseline) {
  const holding = baseline.slots.filter(s => s.slot_type === 'Holding' && s.status !== 'Out of Service');
  const occupied = holding.filter(s => s.status === 'Occupied' || s.status === 'Reserved').length;
  const usable = holding.length - Math.ceil(holding.length * config.parking.holdingFreeReservePercent / 100);
  return { total: holding.length, occupied, usable };
}

function simulateChargingQueue({ requests, arrivals = [], chargers, powerLimitKw, weights, startMs, holding }) {
  const C = config.charging;
  const target = C.targetBatteryPercent;
  const moveMs = (C.moveAutoSendSeconds + C.fieldMoveSeconds) * 1000;
  const minutesPerPercent = type => chargeMinutesNeeded(0, type) / target;
  const capacity = chargingCapacity(chargers, powerLimitKw).concurrent;
  const slots = Array.from({ length: capacity }, () => null);
  const queue = [];
  const records = new Map();
  let displacedShared = 0;
  let sharedStoppedAtStopLevel = 0;

  const priorityInput = (r, t) => ({ battery_level: r.battery, vehicle_type: r.vehicleType, vehicle_id: r.id,
    next_required_usage_at: r.nextUseMs ? new Date(r.nextUseMs).toISOString() : null,
    registered_at: new Date(Math.min(r.registeredMs, t)).toISOString() });
  const rank = (list, t) => list.map(r => ({ r, ...calculatePriority(priorityInput(r, t), t, weights) })).sort(compareRanked);
  const recordFor = r => {
    if (!records.has(r.id)) {
      const p = calculatePriority(priorityInput(r, startMs), startMs, weights);
      const slack = p.components.slack === null ? null : Math.round(p.components.slack);
      records.set(r.id, { id: r.id, label: r.label, source: r.source, kind: r.kind, battery: r.battery, priorityClass: p.cls,
        slackMinutes: slack, tightDeadline: r.kind === 'personal' && slack !== null && slack <= TIGHT_SLACK_MINUTES,
        dueInMinutes: r.nextUseMs ? Math.round((r.nextUseMs - startMs) / MINUTE) : null,
        waitMinutes: null, readyInMinutes: null, onTime: r.nextUseMs ? false : null, alreadyCharging: r.running,
        outcome: 'waiting', startOrder: null });
    }
    return records.get(r.id);
  };
  let started = 0;
  const liveBattery = (s, t) => (t <= s.chargeFrom ? s.startBattery
    : Math.min(target, s.startBattery + (t - s.chargeFrom) / MINUTE / minutesPerPercent(s.r.vehicleType)));
  const timeTo = (s, percent) => s.chargeFrom + Math.max(0, percent - s.startBattery) * minutesPerPercent(s.r.vehicleType) * MINUTE;

  function start(r, slot, t, alreadyOn = false) {
    const s = { r, slot, startBattery: r.battery, chargeFrom: alreadyOn ? t : t + moveMs };
    s.fullAt = timeTo(s, target);
    s.releaseAt = s.fullAt + (r.kind === 'personal' ? C.pickupGraceMinutes * MINUTE : 0) + moveMs;
    slots[slot] = s;
    const rec = recordFor(r);
    if (rec.waitMinutes === null) { rec.waitMinutes = Math.round((t - startMs) / MINUTE); rec.startOrder = ++started; }
    rec.readyInMinutes = Math.round((s.fullAt - startMs) / MINUTE);
    rec.onTime = r.nextUseMs ? s.fullAt <= r.nextUseMs : null;
    rec.outcome = 'charging';
  }

  // A shared session stops at its live battery. Like enqueueIdleShared(), it is planned again only when a charger is free
  // and nobody waits, which ends the simulation, so it does not come back here.
  function stopShared(s, t, outcome) {
    const battery = Math.round(liveBattery(s, t));
    slots[s.slot] = null;
    const rec = recordFor(s.r);
    rec.outcome = `${outcome} at ${battery}%`;
    rec.readyInMinutes = null;
  }
  const sessions = () => slots.filter(Boolean);
  const freeSlot = () => slots.indexOf(null);
  // Only uses idle charger time: started at 60% or more, or already at the stop level (opportunisticSessions()).
  const opportunistic = t => sessions().filter(s => s.r.kind === 'shared' && !s.r.reserved
    && (s.r.registrationBattery >= C.sharedMandatoryBelowPercent || liveBattery(s, t) >= C.sharedStopPercent))
    .sort((a, b) => liveBattery(b, t) - liveBattery(a, t));

  // One pass of the Scheduler at time t: fill free chargers in rank order, then the displacement rules.
  function schedule(t) {
    for (let guard = 0; guard < 500; guard++) {
      const slot = freeSlot();
      if (slot !== -1 && queue.length) {
        const next = rank(queue, t)[0].r;
        queue.splice(queue.indexOf(next), 1);
        start(next, slot, t);
        continue;
      }
      if (slot !== -1) return;
      const personal = rank(queue.filter(r => r.kind === 'personal'), t);
      let changed = false;
      for (const request of personal) {
        const topUp = opportunistic(t).find(s => liveBattery(s, t) >= C.sharedStopPercent);
        if (topUp) { stopShared(topUp, t, 'gave way'); sharedStoppedAtStopLevel++; changed = true; break; }
        const victims = sessions().filter(s => s.r.kind === 'shared' && !s.r.reserved && liveBattery(s, t) < C.scheduler.preemptMaxBatteryPercent)
          .map(s => ({ s, vehicle_id: s.r.id, next_required_usage_at: s.r.nextUseMs ? new Date(s.r.nextUseMs).toISOString() : null,
            ...calculatePriority({ battery_level: liveBattery(s, t), vehicle_type: s.r.vehicleType, vehicle_id: s.r.id,
              next_required_usage_at: s.r.nextUseMs ? new Date(s.r.nextUseMs).toISOString() : null,
              registered_at: new Date(t).toISOString() }, t, weights) }))
          .sort(compareRanked);
        const victim = victims[victims.length - 1];
        if (victim && outranksEnough(request, victim)) { stopShared(victim.s, t, 'displaced'); displacedShared++; changed = true; break; }
      }
      if (!changed && queue.some(r => r.kind === 'shared' && r.battery < C.sharedMandatoryBelowPercent)) {
        const victim = opportunistic(t)[0];
        if (victim) { stopShared(victim, t, 'gave way'); displacedShared++; changed = true; }
      }
      if (!changed) return;
    }
  }

  // Release finished sessions and stop shared vehicles at the stop level while someone waits.
  function settle(t) {
    for (const s of sessions()) {
      // Same as the live tick: a shared vehicle at the stop level or above stops when someone waits.
      if (s.r.kind === 'shared' && queue.length && liveBattery(s, t) >= C.sharedStopPercent - 1e-9 && t < s.fullAt) {
        slots[s.slot] = null;
        // finishCharging(): a vehicle that started below the stop level stops at it; one that started above keeps its level.
        recordFor(s.r).outcome = `stopped at ${s.startBattery >= C.sharedStopPercent ? Math.round(liveBattery(s, t)) : C.sharedStopPercent}%`;
        recordFor(s.r).readyInMinutes = null;
        sharedStoppedAtStopLevel++;
        continue;
      }
      if (s.releaseAt <= t) {
        slots[s.slot] = null;
        recordFor(s.r).outcome = s.r.kind === 'personal' ? 'charged' : 'full';
      }
    }
  }

  // Baseline: vehicles already on a usable charger keep it while the Power Limit allows; the others queue.
  for (const r of requests) {
    recordFor(r);
    const slot = freeSlot();
    if (r.running && slot !== -1) start(r, slot, startMs, true); else queue.push({ ...r, running: false });
  }
  settle(startMs);
  schedule(startMs);

  // Arrivals in registration order; a personal request that must wait is refused when Holding has no usable place left.
  let refused = 0;
  for (const r of [...arrivals].sort((a, b) => a.registeredMs - b.registeredMs)) {
    const rec = recordFor(r);
    queue.push(r);
    settle(startMs);
    schedule(startMs);
    if (queue.includes(r)) {
      const waitingPersonal = queue.filter(x => x.kind === 'personal').length;
      if (waitingPersonal + holding.occupied > holding.usable) {
        queue.splice(queue.indexOf(r), 1);
        rec.outcome = 'refused (Holding full)'; rec.onTime = null; refused++;
      }
    }
  }

  let t = startMs;
  while (queue.length && t < startMs + HORIZON_MS) {
    const candidates = [];
    for (const s of sessions()) {
      candidates.push(s.releaseAt);
      if (s.r.kind === 'shared' && s.startBattery < C.sharedStopPercent) candidates.push(timeTo(s, C.sharedStopPercent));
    }
    if (freeSlot() === -1 && capacity) candidates.push(t + TICK_MS);
    const next = Math.min(...candidates.filter(c => c > t));
    if (!Number.isFinite(next)) break;
    t = next;
    settle(t);
    schedule(t);
  }

  const list = [...records.values()];
  const personalWaiting = list.filter(x => x.kind === 'personal' && !x.alreadyCharging && !x.outcome.startsWith('refused'));
  const waits = personalWaiting.map(x => x.waitMinutes);
  const withUse = list.filter(x => x.onTime !== null);
  const tight = personalWaiting.filter(x => x.tightDeadline);
  const average = items => (items.length ? Math.round(items.reduce((a, b) => a + b, 0) / items.length) : 0);
  const never = items => items.some(w => w === null);
  return {
    capacity,
    requests: list.length,
    personalRequests: list.filter(x => x.kind === 'personal').length,
    refused,
    displacedShared,
    sharedStoppedAtStopLevel,
    holdingUsable: holding.usable,
    holdingOccupied: holding.occupied,
    longestWait: never(waits) ? null : Math.max(0, ...waits),
    averageWait: never(waits) ? null : average(waits),
    tightAverageWait: never(tight.map(x => x.waitMinutes)) ? null : (tight.length ? average(tight.map(x => x.waitMinutes)) : null),
    withUsageTime: withUse.length,
    late: withUse.filter(x => !x.onTime).length,
    onTimePercent: withUse.length ? Math.round(withUse.filter(x => x.onTime).length / withUse.length * 100) : null,
    timeline: list.sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity))
  };
}

/* ----------------------------------------------------------------------------------------------
 * Simulation
 * -------------------------------------------------------------------------------------------- */
const LEVEL_RANK = { Normal: 0, Warning: 1, Critical: 2 };

function simulate(scenarioType, baseline, parameters) {
  const demand = parameters.demandDelta ?? 0;
  const isArrival = scenarioType === 'arrival_surge';
  const isBooking = scenarioType === 'booking_rush';
  const slotType = parameters.slotType ?? 'Personal'; // capacity_pressure
  // Vehicles that arrive on top of the occupied slots: one number per slot type in arrival_surge, one for the chosen type in capacity_pressure.
  const extraFor = type => (isArrival ? (type === 'Personal' ? parameters.personalArrivals : parameters.sharedReturns) || 0
    : scenarioType === 'capacity_pressure' && type === slotType ? demand : 0);
  const startFor = type => {
    if (scenarioType !== 'capacity_pressure' || type !== slotType) return 0;
    const total = baseline.slots.filter(s => s.slot_type === type && !UNUSABLE_STATUSES.has(s.status)).length;
    return Math.ceil(total * parameters.startOccupancyPercent / 100);
  };
  const personal = slotStats(baseline.slots, 'Personal', extraFor('Personal'), startFor('Personal'));
  const shared = slotStats(baseline.slots, 'Shared', extraFor('Shared'), startFor('Shared'));
  // arrival_surge: the slot type in the worse position is the "affected" one; a type without arrivals is never chosen.
  const sharedWorse = (shared.unserved - personal.unserved)
    || (LEVEL_RANK[levelOf(shared.projectedPercent)] - LEVEL_RANK[levelOf(personal.projectedPercent)])
    || (shared.projectedPercent - personal.projectedPercent);
  const affectedType = isBooking ? 'Shared' : !isArrival ? slotType
    : !parameters.sharedReturns ? 'Personal' : !parameters.personalArrivals ? 'Shared' : sharedWorse > 0 ? 'Shared' : 'Personal';
  const affected = affectedType === 'Shared' ? shared : personal;

  const availableSharedVehicles = baseline.vehicles.filter(v => v.kind === 'shared' && v.status === 'Available').length;
  const minBattery = config.booking.minimumBatteryToBookPercent;
  const bookable = baseline.vehicles.filter(v => v.kind === 'shared' && v.status === 'Available' && v.battery_level >= minBattery).length;
  const fleet = baseline.vehicles.filter(v => v.kind === 'shared').length;
  const returnReserve = reserveSlots('Shared', shared.total); // BR-40
  // arrival_surge: returned vehicles that found a Shared slot are at the Hub and available again.
  const acceptedReturns = isArrival ? (parameters.sharedReturns || 0) - shared.unserved : 0;
  // booking_rush: each booking takes one bookable vehicle; a booked vehicle frees its Shared slot when it is booked (BR-39).
  const bookings = isBooking ? parameters.bookingRequests : 0;
  const served = Math.min(bookings, bookable);
  const sharedOccupiedAfter = isBooking ? Math.max(0, shared.occupied - served) : Math.min(shared.total, shared.startOccupied + extraFor('Shared'));
  const projectedSharedPercent = isBooking ? (shared.total ? Math.round((sharedOccupiedAfter / shared.total) * 100) : 0) : shared.projectedPercent;
  // Most vehicles the Shared slots can hold while staying below warning level (BR-31) and keeping the return reserve (BR-40).
  const sharedOkOccupied = Math.max(0, Math.min(Math.ceil(shared.total * config.thresholds.parkingWarningPercent / 100) - 1, shared.total - returnReserve));
  const availableChargers = baseline.chargers.filter(c => c.status === 'Available').length;
  const hubLimitKw = Number(baseline.hub.power_limit_kw);
  const powerLimitKw = parameters.powerLimitKw ?? hubLimitKw;
  const startMs = Date.parse(baseline.capturedAt);
  const charging = scenarioType === 'charger_outage' || scenarioType === 'charging_demand';
  const weights = parameters.weights ?? configuredWeights();

  // "Now": the live requests on all usable chargers with the configured weights. "Scenario": the scenario's assumptions.
  const outIds = new Set(scenarioType === 'charger_outage' ? parameters.outageChargerIds ?? [] : []);
  const holding = holdingAtBaseline(baseline);
  const now = simulateChargingQueue({ requests: existingRequests(baseline, new Set()), chargers: usableChargers(baseline.chargers),
    powerLimitKw: hubLimitKw, weights: configuredWeights(), startMs, holding });
  const live = existingRequests(baseline, outIds);
  const arrivals = charging && demand > 0 ? simulatedRequests(demand, parameters.urgentSharePercent, parameters.demandSeed, startMs) : [];
  const remaining = usableChargers(baseline.chargers).filter(c => !outIds.has(c.id));
  const projected = charging
    ? simulateChargingQueue({ requests: live, arrivals, chargers: remaining, powerLimitKw, weights, startMs, holding })
    : now;
  // Same demand with the configured weights, so a run with other weights shows what the change gains or loses.
  const withConfigured = charging && !sameWeights(weights, configuredWeights())
    ? simulateChargingQueue({ requests: live, arrivals, chargers: remaining, powerLimitKw, weights: configuredWeights(), startMs, holding })
    : projected;
  const outAvailable = baseline.chargers.filter(c => outIds.has(c.id) && c.status === 'Available').length;

  const results = {
    label: 'Simulated',
    scenarioName: scenarioLabels[scenarioType],
    hubName: baseline.hub.name,
    baselineCapturedAt: baseline.capturedAt,
    warningPercent: config.thresholds.parkingWarningPercent,
    criticalPercent: config.thresholds.parkingCriticalPercent,
    currentAvailablePersonalSlots: personal.free,
    currentPersonalSlotOccupancyPercent: personal.percent,
    projectedPersonalSlotOccupancyPercent: personal.projectedPercent,
    currentSharedSlotOccupancyPercent: shared.percent,
    projectedSharedSlotOccupancyPercent: projectedSharedPercent,
    affectedSlotType: affectedType,
    currentOccupancyLevel: levelOf(affected.percent),
    occupancyLevel: isBooking ? levelOf(projectedSharedPercent) : levelOf(affected.projectedPercent),
    unservedVehicles: isArrival ? personal.unserved + shared.unserved : isBooking ? 0 : affected.unserved,
    currentAvailableSharedVehicles: availableSharedVehicles,
    projectedAvailableSharedVehicles: isBooking ? Math.max(0, availableSharedVehicles - served) : availableSharedVehicles + acceptedReturns,
    ...(isArrival ? {
      personalArrivals: parameters.personalArrivals,
      sharedReturns: parameters.sharedReturns,
      currentPersonalOccupancyLevel: levelOf(personal.percent),
      personalOccupancyLevel: levelOf(personal.projectedPercent),
      currentSharedOccupancyLevel: levelOf(shared.percent),
      sharedOccupancyLevel: levelOf(shared.projectedPercent),
      unservedPersonalVehicles: personal.unserved,
      unservedSharedVehicles: shared.unserved,
      sharedReturnReserveSlots: returnReserve,
      projectedFreeSharedSlots: shared.total - sharedOccupiedAfter,
      sharedReserveBroken: (parameters.sharedReturns || 0) > 0 && shared.total - sharedOccupiedAfter < returnReserve,
      sharedVehiclesToMove: (parameters.sharedReturns || 0) > 0 ? Math.max(0, shared.startOccupied + parameters.sharedReturns - sharedOkOccupied) : 0
    } : {}),
    ...(isBooking ? {
      bookingRequests: bookings,
      minimumBatteryToBookPercent: minBattery,
      sharedFleetAtHub: fleet,
      shortageThresholdPercent: config.thresholds.sharedVehicleShortagePercent,
      currentBookableSharedVehicles: bookable,
      projectedBookableSharedVehicles: bookable - served,
      servedBookings: served,
      unservedBookings: bookings - served,
      currentVehicleAvailabilityLevel: availabilityLevel(bookable, fleet),
      vehicleAvailabilityLevel: availabilityLevel(bookable - served, fleet, bookings - served),
      sharedReturnReserveSlots: returnReserve,
      currentFreeSharedSlots: shared.free,
      projectedFreeSharedSlots: shared.total - sharedOccupiedAfter
    } : {}),
    currentAvailableChargers: availableChargers,
    projectedAvailableChargers: Math.max(0, availableChargers - outAvailable),
    outageChargerCodes: parameters.outageChargerCodes ?? [],
    currentHubPowerLimitKw: hubLimitKw,
    hubPowerLimitKw: powerLimitKw,
    weights,
    usesConfiguredWeights: sameWeights(weights, configuredWeights()),
    currentConcurrentChargingCapacity: now.capacity,
    projectedConcurrentChargingCapacity: projected.capacity,
    currentChargingQueue: now.requests,
    projectedChargingQueue: projected.requests,
    currentLongestWaitMinutes: now.longestWait,
    projectedLongestWaitMinutes: projected.longestWait,
    currentAverageWaitMinutes: now.averageWait,
    projectedAverageWaitMinutes: projected.averageWait,
    projectedTightDeadlineAverageWaitMinutes: projected.tightAverageWait,
    currentRefusedRequests: now.refused,
    projectedRefusedRequests: projected.refused,
    projectedDisplacedSharedSessions: projected.displacedShared,
    projectedSharedStoppedForOthers: projected.sharedStoppedAtStopLevel,
    holdingUsablePlaces: holding.usable,
    holdingOccupiedAtBaseline: holding.occupied,
    currentVehiclesWithUsageTime: now.withUsageTime,
    projectedVehiclesWithUsageTime: projected.withUsageTime,
    currentLateVehicles: now.late,
    projectedLateVehicles: projected.late,
    currentOnTimePercent: now.onTimePercent,
    projectedOnTimePercent: projected.onTimePercent,
    configuredWeightsLateVehicles: withConfigured.late,
    configuredWeightsRefusedRequests: withConfigured.refused,
    configuredWeightsAverageWaitMinutes: withConfigured.averageWait,
    chargingTimeline: charging ? projected.timeline.slice(0, 60) : []
  };
  results.summary = buildSummary(scenarioType, results, parameters);
  return results;
}

const pctWeights = w => `${Math.round(w.need * 100)}/${Math.round(w.urgency * 100)}/${Math.round(w.waiting * 100)}`;

function buildSummary(type, r, parameters) {
  if (type === 'arrival_surge') {
    const parts = [];
    if (parameters.personalArrivals) {
      parts.push(`${parameters.personalArrivals} personal vehicle(s) arrive to park: Personal-slot occupancy reaches ${r.projectedPersonalSlotOccupancyPercent}% (${r.personalOccupancyLevel})${r.unservedPersonalVehicles ? ` and ${r.unservedPersonalVehicles} find no free Personal slot` : ''}.`);
    }
    if (parameters.sharedReturns) {
      parts.push(`${parameters.sharedReturns} shared vehicle(s) are returned here: Shared-slot occupancy reaches ${r.projectedSharedSlotOccupancyPercent}% (${r.sharedOccupancyLevel})${r.unservedSharedVehicles ? ` and ${r.unservedSharedVehicles} cannot be returned (no free Shared slot)` : ''}.`
        + `${r.sharedReserveBroken ? ` Only ${Math.max(0, r.projectedFreeSharedSlots)} Shared slot(s) stay free, fewer than the ${r.sharedReturnReserveSlots} kept for returns (BR-40).` : ''}`
        + ` ${r.projectedAvailableSharedVehicles} shared vehicle(s) would be available at this Hub.`);
    }
    return `${parts.join(' ')} This is a simulated forecast, not a live status change.`;
  }
  if (type === 'booking_rush') {
    const unserved = r.unservedBookings ? ` ${r.unservedBookings} booking(s) find no bookable vehicle.` : '';
    return `${r.bookingRequests} shared-vehicle booking(s) at ${r.hubName}: ${r.servedBookings} can be served from ${r.currentBookableSharedVehicles} bookable vehicle(s) (Available, at least ${r.minimumBatteryToBookPercent}% battery).${unserved}`
      + ` ${r.projectedBookableSharedVehicles} of ${r.sharedFleetAtHub} shared vehicle(s) stay bookable (${r.vehicleAvailabilityLevel}; shortage at ${r.shortageThresholdPercent}% of the fleet or less).`
      + ` Booked vehicles free their Shared slots: occupancy goes from ${r.currentSharedSlotOccupancyPercent}% to ${r.projectedSharedSlotOccupancyPercent}%. This is a simulated forecast, not a live status change.`;
  }
  if (type === 'parking_surge' || type === 'capacity_pressure') {
    const start = type === 'capacity_pressure' ? `Starting from at least ${parameters.startOccupancyPercent}% occupancy, the` : 'The';
    const unserved = r.unservedVehicles ? ` ${r.unservedVehicles} vehicle(s) would find no free ${r.affectedSlotType} slot.` : '';
    return `${start} simulated ${r.affectedSlotType}-slot occupancy reaches ${r.affectedSlotType === 'Shared' ? r.projectedSharedSlotOccupancyPercent : r.projectedPersonalSlotOccupancyPercent}% (${r.occupancyLevel}).${unserved} This is a simulated forecast, not a live status change.`;
  }
  if (type === 'charger_outage' || type === 'charging_demand') {
    const demand = parameters.demandDelta ? ` (${parameters.demandDelta} simulated, ${parameters.urgentSharePercent}% with a tight deadline)` : '';
    const opening = type === 'charger_outage'
      ? `${parameters.chargerOutageCount} charger(s) (${r.outageChargerCodes.join(', ')}) are out of service: ${r.projectedConcurrentChargingCapacity} charger(s) can run under a ${r.hubPowerLimitKw} kW limit${r.projectedChargingQueue ? ` for ${r.projectedChargingQueue} request(s)${demand}` : ' and there is no live charging request'}.`
      : `${r.projectedChargingQueue} charging request(s)${demand} share ${r.projectedConcurrentChargingCapacity} charger(s) under the Hub's ${r.hubPowerLimitKw} kW limit.`;
    const refused = r.projectedRefusedRequests
      ? ` ${r.projectedRefusedRequests} personal request(s) are refused because the Holding area has only ${r.holdingUsablePlaces} usable place(s) for waiting vehicles.` : '';
    const shared = r.projectedDisplacedSharedSessions || r.projectedSharedStoppedForOthers
      ? ` Shared vehicles give way ${r.projectedDisplacedSharedSessions + r.projectedSharedStoppedForOthers} time(s) (stop level or displacement).` : '';
    const wait = r.projectedLongestWaitMinutes === null ? ' Some requests never get a charger.'
      : !r.projectedChargingQueue ? ' Add charging demand to see the effect on waiting.'
      : r.projectedLongestWaitMinutes === 0 ? ' No personal request has to wait.'
      : ` Personal requests wait ${r.projectedAverageWaitMinutes} min on average, ${r.projectedLongestWaitMinutes} min at most.`;
    const late = r.projectedVehiclesWithUsageTime
      ? ` ${r.projectedLateVehicles} of ${r.projectedVehiclesWithUsageTime} accepted vehicle(s) with a usage time would not be fully charged in time.` : '';
    const compare = r.usesConfiguredWeights ? '' : ` With the configured weights the same demand gives ${r.configuredWeightsLateVehicles} late and ${r.configuredWeightsRefusedRequests} refused.`;
    return `${opening} Scheduler weights need/urgency/waiting = ${pctWeights(r.weights)}.${refused}${shared}${wait}${late}${compare} Live requests are unchanged.`;
  }
  return `${r.projectedAvailableSharedVehicles} shared vehicle(s) would be available at this Hub and its Shared-slot occupancy reaches ${r.projectedSharedSlotOccupancyPercent}% (${r.occupancyLevel}). The scenario highlights a possible distribution imbalance.`;
}

// Only a scenario that shows pressure produces a recommendation; a run without one says so in its summary.
function buildRecommendations(type, baseline, results, parameters) {
  const hubId = baseline.hub.id;
  if (type === 'charger_outage' || type === 'charging_demand') {
    const recommendations = [];
    if (results.projectedLongestWaitMinutes !== 0 || results.projectedLateVehicles > 0 || results.projectedRefusedRequests > 0) {
      recommendations.push({
        type: 'ADJUST_CHARGING', title: 'Review the smart charging schedule',
        description: 'Pass a proposed charging-schedule adjustment to UC-022 for current-state validation.',
        benefit: results.projectedLateVehicles || results.projectedRefusedRequests
          ? `Helps ${[results.projectedLateVehicles && `the ${results.projectedLateVehicles} vehicle(s) that would not be ready in time`,
              results.projectedRefusedRequests && `the ${results.projectedRefusedRequests} refused request(s)`].filter(Boolean).join(' and ')}.`
          : results.projectedLongestWaitMinutes === null
            ? 'No charger can run in the scenario: the waiting requests need another plan.'
            : `Helps reduce a simulated wait of up to ${results.projectedLongestWaitMinutes} minutes.`,
        payload: { hubId, affectedHub: baseline.hub.name, projectedQueue: results.projectedChargingQueue,
          concurrentCapacity: results.projectedConcurrentChargingCapacity, longestWaitMinutes: results.projectedLongestWaitMinutes,
          lateVehicles: results.projectedLateVehicles, refusedRequests: results.projectedRefusedRequests }
      });
    }
    const notServed = results.projectedLateVehicles + results.projectedRefusedRequests;
    const notServedConfigured = results.configuredWeightsLateVehicles + results.configuredWeightsRefusedRequests;
    if (!results.usesConfiguredWeights && notServed < notServedConfigured) {
      recommendations.push({
        // Same type as other charging-schedule changes (UC-022; the recommendations table allows three types); payload.kind tells them apart.
        type: 'ADJUST_CHARGING', title: 'Review the Charging Scheduler weights',
        description: `With weights need/urgency/waiting = ${pctWeights(results.weights)} the simulation has ${notServed} vehicle(s) late or refused instead of ${notServedConfigured} with the configured ${pctWeights(configuredWeights())}. An Admin decides whether to change charging.scheduler.weights in Settings.`,
        benefit: `${notServedConfigured - notServed} fewer vehicle(s) late or refused in this scenario.`,
        payload: { kind: 'scheduler_weights', hubId, affectedHub: baseline.hub.name, testedWeights: results.weights, configuredWeights: configuredWeights(),
          lateWithTested: results.projectedLateVehicles, lateWithConfigured: results.configuredWeightsLateVehicles,
          refusedWithTested: results.projectedRefusedRequests, refusedWithConfigured: results.configuredWeightsRefusedRequests }
      });
    }
    return recommendations;
  }
  if (type === 'booking_rush') return bookingRushRecommendations(baseline, results);
  if (type === 'arrival_surge') {
    const recommendations = [];
    if (parameters.personalArrivals && (results.personalOccupancyLevel !== 'Normal' || results.unservedPersonalVehicles > 0)) {
      recommendations.push(redirectRecommendation(baseline, 'Personal', results.unservedPersonalVehicles,
        results.projectedPersonalSlotOccupancyPercent, results.personalOccupancyLevel));
    }
    if (parameters.sharedReturns && (results.sharedOccupancyLevel !== 'Normal' || results.unservedSharedVehicles > 0 || results.sharedReserveBroken)) {
      // Too many shared vehicles at one Hub: move some to a Hub with room, so returns keep finding a Shared slot (UC-018, BR-29, BR-40).
      const needed = Math.min(results.sharedVehiclesToMove, results.projectedAvailableSharedVehicles);
      const target = needed > 0 ? bestReceivingHub(baseline.network, hubId, 'Shared') : null;
      const count = target ? Math.min(needed, target.room) : 0;
      const partly = count < needed ? ` (${needed} would be needed; ${target?.name} can take only ${count} and stay below warning level)` : '';
      recommendations.push({
        type: 'REDISTRIBUTE_VEHICLES', title: 'Move shared vehicles to another Hub',
        description: target
          ? `Prepare a proposed redistribution of ${count} shared vehicle(s) from ${baseline.hub.name} to ${target.name} for UC-018${partly}, so returns keep finding a Shared slot here (${results.sharedReturnReserveSlots} kept free for returns). The Operator validates source and destination capacity.`
          : needed < 1 ? 'No available shared vehicle can be moved in the scenario. Review manually.'
          : 'No other Hub can receive shared vehicles in the baseline without reaching warning level or losing its 10% return reserve. Review manually or redirect returns.',
        benefit: `Frees Shared slots at ${baseline.hub.name}${results.unservedSharedVehicles ? ` for the ${results.unservedSharedVehicles} vehicle(s) that could not be returned` : ''}.`,
        payload: { sourceHubId: hubId, sourceHubName: baseline.hub.name, targetHubId: target?.id ?? null, targetHubName: target?.name ?? null,
          vehicleCount: count, neededVehicles: needed }
      });
    }
    return recommendations;
  }
  // capacity_pressure
  if (results.occupancyLevel === 'Normal' && results.unservedVehicles === 0) return [];
  const slotType = results.affectedSlotType;
  return [redirectRecommendation(baseline, slotType, results.unservedVehicles,
    slotType === 'Shared' ? results.projectedSharedSlotOccupancyPercent : results.projectedPersonalSlotOccupancyPercent, results.occupancyLevel)];
}

// UC-020 advisory towards a Hub with free slots of the same type (BR-31).
function redirectRecommendation(baseline, slotType, unserved, projectedOccupancy, level) {
  const hubId = baseline.hub.id;
  const target = pickDestinationHub(baseline.network, hubId, slotType, Math.max(1, unserved));
  return {
    type: 'REDIRECT_USERS', title: 'Review an alternative-Hub advisory',
    description: target
      ? `Pass a proposed redirect advisory towards ${target.name} to UC-020 for ${slotType} parking; the target Hub is checked again for warning level and free capacity.`
      : 'No other Hub is below warning level with free capacity in the baseline. Review manually.',
    benefit: 'May guide students toward Hubs with available capacity.',
    payload: { sourceHubId: hubId, targetHubId: target?.id ?? null, targetHubName: target?.name ?? null, slotType, projectedOccupancy, level }
  };
}

// Booking rush: bring bookable vehicles in from a Hub that has spare ones BEFORE the rush (UC-018) and, when students would
// miss out, point them to a Hub with bookable vehicles (UC-020), because moving vehicles takes time.
function bookingRushRecommendations(baseline, r) {
  if (r.vehicleAvailabilityLevel === 'Normal') return [];
  const hubId = baseline.hub.id;
  const hubName = baseline.hub.name;
  const recommendations = [];
  // Enough vehicles to serve the missed bookings and to keep this Hub above the shortage level.
  const needed = r.unservedBookings + Math.max(0, shortageLimit(r.sharedFleetAtHub) + 1 - r.projectedBookableSharedVehicles);
  // The vehicles arrive before the rush, so they need a Shared slot here now, keeping the return reserve (BR-29, BR-40).
  const room = Math.max(0, r.currentFreeSharedSlots - r.sharedReturnReserveSlots);
  const donor = pickDonorHub(baseline.network, hubId);
  const count = Math.min(needed, room, donor?.spare ?? 0);
  const limit = count >= needed ? ''
    : count === room ? `; limited by the ${room} Shared slot(s) free at ${hubName} after keeping ${r.sharedReturnReserveSlots} for returns`
    : `; limited by the ${donor.spare} vehicle(s) ${donor.name} can give without a shortage of its own`;
  recommendations.push({
    type: 'REDISTRIBUTE_VEHICLES', title: 'Bring shared vehicles to this Hub before the rush',
    description: donor && count > 0
      ? `Prepare a proposed redistribution of ${count} shared vehicle(s) from ${donor.name} to ${hubName} for UC-018, before the rush (${needed} needed${limit}). ${donor.name} keeps more than ${r.shortageThresholdPercent}% of its fleet bookable. The Operator validates source and destination capacity.`
      : !donor ? 'No other open Hub can give bookable shared vehicles without a shortage of its own. Review manually.'
      : `${hubName} has no free Shared slot for incoming vehicles after keeping ${r.sharedReturnReserveSlots} for returns. Review manually or point students to another Hub.`,
    benefit: count > 0 ? `Up to ${count} more booking(s) could be served at ${hubName}.` : 'Shows that redistribution alone cannot absorb this rush.',
    payload: { direction: 'into_affected_hub', sourceHubId: donor && count > 0 ? donor.id : null, sourceHubName: donor?.name ?? null,
      targetHubId: hubId, targetHubName: hubName, vehicleCount: count, neededVehicles: needed }
  });
  if (r.unservedBookings > 0) {
    const target = baseline.network
      .filter(h => h.id !== hubId && h.status === 'Open' && (h.bookableSharedVehicles ?? 0) > 0)
      .sort((a, b) => b.bookableSharedVehicles - a.bookableSharedVehicles || String(a.id).localeCompare(String(b.id)))[0] ?? null;
    recommendations.push({
      type: 'REDIRECT_USERS', title: 'Point students to a Hub with bookable vehicles',
      description: target
        ? `Pass a proposed advisory to UC-020: students who cannot book at ${baseline.hub.name} are asked to use ${target.name} (${target.bookableSharedVehicles} bookable vehicle(s) in the baseline). The target Hub is checked again before sending.`
        : 'No other open Hub has a bookable shared vehicle in the baseline. Review manually.',
      benefit: `May serve the ${r.unservedBookings} booking(s) that find no vehicle here while vehicles are being moved.`,
      payload: { kind: 'booking', sourceHubId: hubId, targetHubId: target?.id ?? null, targetHubName: target?.name ?? null,
        slotType: 'Shared', unservedBookings: r.unservedBookings }
    });
  }
  return recommendations;
}

export function runSimulation({ user, hubId, scenarioType: requestedType, ...rawInput }) {
  requireValue(isOperator(user), 403, 'Only the Strategic Simulation Operator can run a what-if simulation.');
  const [scenarioType, input] = normalizeScenario(requestedType, rawInput);
  requireValue(Object.hasOwn(scenarioLabels, scenarioType), 400, 'Choose a supported scenario type.');
  const runId = makeId('sim');
  // Everything is computed first; nothing is stored unless the whole run succeeds (UC-023 failure postcondition, BR-36).
  const baseline = captureBaseline(hubId);
  const parameters = readParameters(scenarioType, input, baseline);
  const results = simulate(scenarioType, baseline, parameters);
  const recommendations = buildRecommendations(scenarioType, baseline, results, parameters);
  if (!recommendations.length) results.summary += ' No coordination recommendation is needed for this scenario.';
  const now = nowIso();
  transaction(() => {
    db.prepare(`INSERT INTO simulation_runs
      (id,scenario_type,hub_id,label,baseline_json,parameters_json,results_json,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(runId, scenarioType, hubId, 'Simulated', JSON.stringify(baseline), JSON.stringify(parameters), JSON.stringify(results), user.id, now);
    const add = db.prepare(`INSERT INTO recommendations
      (id,run_id,type,title,description,projected_benefit,payload_json,status,created_at)
      VALUES (?,?,?,?,?,?,?,'Proposed',?)`);
    for (const rec of recommendations) {
      add.run(makeId('rec'), runId, rec.type, rec.title, rec.description, rec.benefit, JSON.stringify(rec.payload), now);
    }
    auditChange('SimulationRun', runId, 'SIMULATION_RUN_CREATED', { scenarioType, hubId, recommendationCount: recommendations.length }, user.id);
  });
  return getSimulationRun(runId);
}

// Read-only context for the scenario form: the selected Hub as it is now (no vehicle plates) and the limits of each input.
export function getHubBaselineContext(hubId) {
  const baseline = captureBaseline(hubId);
  const usable = usableChargers(baseline.chargers);
  const limit = Number(baseline.hub.power_limit_kw);
  const personal = slotStats(baseline.slots, 'Personal');
  const shared = slotStats(baseline.slots, 'Shared');
  const strip = s => ({ total: s.total, occupied: s.occupied, free: s.free, percent: s.percent, level: levelOf(s.percent) });
  return {
    hub: { id: baseline.hub.id, name: baseline.hub.name, status: baseline.hub.status, powerLimitKw: limit },
    slots: { Personal: strip(personal), Shared: strip(shared) },
    chargers: [...baseline.chargers].sort(byCode).map(c => ({ id: c.id, code: c.code, powerKw: c.power_kw, status: c.status,
      usable: !UNUSABLE_STATUSES.has(c.status) })),
    usableChargerCount: usable.length,
    concurrentChargingCapacity: chargingCapacity(baseline.chargers, limit).concurrent,
    chargingQueue: baseline.chargingQueue.length,
    sharedOnChargers: baseline.chargingQueue.filter(r => r.kind === 'shared' && ['Assigned', 'Charging'].includes(r.status)).length,
    holding: holdingAtBaseline(baseline),
    availableSharedVehicles: baseline.vehicles.filter(v => v.kind === 'shared' && v.status === 'Available').length,
    bookableSharedVehicles: baseline.vehicles.filter(v => v.kind === 'shared' && v.status === 'Available'
      && v.battery_level >= config.booking.minimumBatteryToBookPercent).length,
    sharedFleet: baseline.vehicles.filter(v => v.kind === 'shared').length,
    minimumBatteryToBookPercent: config.booking.minimumBatteryToBookPercent,
    returnReserveSlots: reserveSlots('Shared', shared.total),
    thresholds: { warningPercent: config.thresholds.parkingWarningPercent, criticalPercent: config.thresholds.parkingCriticalPercent,
      sharedVehicleShortagePercent: config.thresholds.sharedVehicleShortagePercent },
    defaults: { weights: configuredWeights(), startOccupancyPercent: 90, urgentSharePercent: 30, demandSeed: 1, bookingRequests: 5 },
    capturedAt: baseline.capturedAt
  };
}

export function listSimulationRuns() {
  return db.prepare(`SELECT r.id,r.scenario_type,r.hub_id,r.label,r.created_at,h.name AS hub_name,
    json_extract(r.results_json,'$.summary') AS summary,
    json_extract(r.parameters_json,'$.runName') AS run_name,
    (SELECT COUNT(*) FROM recommendations x WHERE x.run_id=r.id) AS recommendation_count
    FROM simulation_runs r JOIN hubs h ON h.id=r.hub_id ORDER BY r.created_at DESC`).all();
}

export function getSimulationRun(runId) {
  const run = db.prepare(`SELECT r.*,h.name AS hub_name FROM simulation_runs r JOIN hubs h ON h.id=r.hub_id WHERE r.id=?`).get(runId);
  if (!run) return null;
  return {
    ...run,
    baseline: parseJson(run.baseline_json),
    parameters: parseJson(run.parameters_json),
    results: parseJson(run.results_json),
    recommendations: db.prepare('SELECT * FROM recommendations WHERE run_id=? ORDER BY created_at').all(runId)
      .map(r => ({ ...r, payload: parseJson(r.payload_json) }))
  };
}

// UC-024: only stored runs are compared; the comparison names the runs and adds the difference to the first run.
export function compareSimulationRuns({ user, runIds }) {
  requireValue(isOperator(user), 403, 'Only the Strategic Simulation Operator can compare scenarios.');
  const ids = [...new Set((runIds || []).map(String))];
  requireValue(ids.length >= 2, 400, 'Select at least two different stored simulation runs (UC-024).');
  const runs = ids.map(getSimulationRun);
  const missing = ids.filter((id, i) => !runs[i]);
  requireValue(!missing.length, 404, `These simulation runs are not available: ${missing.join(', ')}. Select other runs.`);
  requireValue(runs.every(r => r.hub_id === runs[0].hub_id), 400, 'For this MVP comparison, select runs from the same Hub.');

  const metricNames = [...new Set(runs.flatMap(r => Object.entries(r.results)
    .filter(([, v]) => typeof v === 'number' || v === null).map(([k]) => k)))];
  const metrics = metricNames.map(metric => {
    const values = Object.fromEntries(runs.map(r => [r.id, r.results[metric] ?? null]));
    const first = values[runs[0].id];
    const differenceFromFirst = Object.fromEntries(runs.map(r => [r.id,
      typeof values[r.id] === 'number' && typeof first === 'number' ? values[r.id] - first : null]));
    return { metric, values, differenceFromFirst };
  });
  return {
    label: 'Simulated',
    comparedRunIds: ids,
    runs: runs.map(r => ({ id: r.id, scenario_type: r.scenario_type, label: r.label, hub_name: r.hub_name,
      created_at: r.created_at, parameters: r.parameters, results: r.results, recommendations: r.recommendations })),
    metrics
  };
}

/* ----------------------------------------------------------------------------------------------
 * UC-025: recommendations. Applying only starts the matching workflow (BR-34); live state never changes here.
 * -------------------------------------------------------------------------------------------- */
function liveSlotStats(hubId, slotType) {
  return slotStats(db.prepare('SELECT slot_type,status FROM parking_slots WHERE hub_id=?').all(hubId), slotType);
}

// Returns a reason when the recommendation is no longer feasible in the CURRENT network state, otherwise null.
function validateRecommendationNow(type, payload) {
  const openHub = id => db.prepare(`SELECT * FROM hubs WHERE id=? AND status='Open'`).get(id);
  if (type === 'ADJUST_CHARGING' && payload.kind === 'scheduler_weights') {
    // Still useful only while the configured weights are the ones the run compared against.
    return sameWeights(payload.configuredWeights, configuredWeights())
      ? null : 'The configured Scheduler weights have changed since this run.';
  }
  if (type === 'ADJUST_CHARGING') {
    if (!openHub(payload.hubId)) return 'The affected Hub is no longer open.';
    const pending = db.prepare(`SELECT COUNT(*) AS c FROM charging_requests WHERE hub_id=? AND status IN ('Queued','Assigned')`).get(payload.hubId).c;
    return pending > 0 ? null : 'There is no waiting or assigned charging request left to adjust.';
  }
  if (type === 'REDISTRIBUTE_VEHICLES' && !payload.sourceHubId) return 'The simulation found no Hub that can give shared vehicles.';
  if (!openHub(payload.sourceHubId)) return 'The source Hub is no longer open.';
  if (!payload.targetHubId) return 'The simulation found no Hub that can receive vehicles or users.';
  if (!openHub(payload.targetHubId)) return 'The target Hub is no longer open.';
  if (type === 'REDIRECT_USERS' && payload.kind === 'booking') {
    // Booking rush: the target Hub must still have a bookable shared vehicle (BR-10).
    const bookable = db.prepare(`SELECT COUNT(*) AS c FROM vehicles WHERE hub_id=? AND kind='shared' AND status='Available' AND battery_level>=?`)
      .get(payload.targetHubId, config.booking.minimumBatteryToBookPercent).c;
    return bookable > 0 ? null : 'The target Hub has no bookable shared vehicle any more.';
  }
  if (type === 'REDIRECT_USERS') {
    const stats = liveSlotStats(payload.targetHubId, payload.slotType || 'Personal');
    return stats.free > 0 && stats.percent < config.thresholds.parkingWarningPercent
      ? null : 'The target Hub is now at warning level or has no free capacity (BR-31).';
  }
  if (type === 'REDISTRIBUTE_VEHICLES') {
    const count = Number(payload.vehicleCount) || 0;
    const available = db.prepare(`SELECT COUNT(*) AS c FROM vehicles WHERE hub_id=? AND kind='shared' AND status='Available'`).get(payload.sourceHubId).c;
    if (count < 1 || available < count) return 'The source Hub can no longer release that many available shared vehicles (BR-29).';
    const stats = liveSlotStats(payload.targetHubId, 'Shared');
    return stats.free - count >= reserveSlots('Shared', stats.total)
      ? null : 'The target Hub would not keep its 10% free Shared-slot reserve (BR-29, BR-40).';
  }
  return 'Unknown recommendation type.';
}

const WORKFLOW_TARGETS = {
  REDISTRIBUTE_VEHICLES: 'UC-018 Coordinate Vehicle Redistribution',
  ADJUST_CHARGING: 'UC-022 Adjust a Charging Schedule',
  REDIRECT_USERS: 'UC-020 Redirect Users to Alternative Hubs'
};

export function applyRecommendation({ user, recommendationId }) {
  requireValue(isOperator(user), 403, 'Only the Strategic Simulation Operator can submit a recommendation.');
  const recommendation = db.prepare('SELECT * FROM recommendations WHERE id=?').get(recommendationId);
  requireValue(recommendation, 404, 'Recommendation not found.');
  requireValue(recommendation.status === 'Proposed', 409, 'Only a Proposed recommendation can be sent for execution.');
  const payloadForTarget = parseJson(recommendation.payload_json);
  const target = payloadForTarget?.kind === 'scheduler_weights'
    ? 'UC-022 Adjust a Charging Schedule (Admin: Charging Scheduler weights)' : WORKFLOW_TARGETS[recommendation.type];
  requireValue(target, 409, 'This recommendation type has no matching workflow.');
  const payload = parseJson(recommendation.payload_json);

  // BR-34 / UC-025 step 4 and E1: validate against the current state first. A failed application is recorded as such.
  const reason = validateRecommendationNow(recommendation.type, payload);
  if (reason) {
    auditChange('Recommendation', recommendationId, 'RECOMMENDATION_VALIDATION_FAILED', { reason }, user.id);
    throw new HttpError(409, `${reason} Review the recommendation or run the simulation again.`, { reason });
  }

  const now = nowIso();
  const handoffId = makeId('handoff');
  transaction(() => {
    const decided = db.prepare(`UPDATE recommendations SET status='Sent for Execution', decided_at=? WHERE id=? AND status='Proposed'`)
      .run(now, recommendationId);
    requireValue(decided.changes === 1, 409, 'The recommendation changed. Please reload and try again.');
    db.prepare(`INSERT INTO recommendation_handoffs
      (id,recommendation_id,target_workflow,status,prefilled_payload_json,created_by,created_at)
      VALUES (?,?,?,'Pending',?,?,?)`)
      .run(handoffId, recommendationId, target, JSON.stringify(payload), user.id, now);
    auditChange('Recommendation', recommendationId, 'RECOMMENDATION_SENT_FOR_EXECUTION', { targetWorkflow: target, handoffId }, user.id);
  });
  return {
    recommendation: db.prepare('SELECT * FROM recommendations WHERE id=?').get(recommendationId),
    handoff: db.prepare('SELECT * FROM recommendation_handoffs WHERE id=?').get(handoffId),
    note: 'The matching operational workflow is pending. The recommendation is not Applied until that workflow completes.'
  };
}

export function declineRecommendation({ user, recommendationId }) {
  requireValue(isOperator(user), 403, 'Only the Strategic Simulation Operator can decline a recommendation.');
  const result = db.prepare(`UPDATE recommendations SET status='Declined', decided_at=? WHERE id=? AND status='Proposed'`)
    .run(nowIso(), recommendationId);
  requireValue(result.changes === 1, 409, 'Only a Proposed recommendation can be declined.');
  auditChange('Recommendation', recommendationId, 'RECOMMENDATION_DECLINED', {}, user.id);
  return db.prepare('SELECT * FROM recommendations WHERE id=?').get(recommendationId);
}

export function listHandoffs() {
  return db.prepare(`SELECT h.*,r.title AS recommendation_title,r.status AS recommendation_status
    FROM recommendation_handoffs h JOIN recommendations r ON r.id=h.recommendation_id
    ORDER BY h.created_at DESC`).all().map(h => ({ ...h, prefilled_payload: parseJson(h.prefilled_payload_json) }));
}

// MVP stand-in for the receiving workflow (UC-018, UC-020, UC-022): the Operator confirms it was carried out.
export function completeHandoff({ user, handoffId, completionNote = '' }) {
  requireValue(user?.role === 'Operator' || user?.role === 'Admin', 403,
    'Only the Real-time Operations Operator can confirm a receiving workflow completion.');
  const note = String(completionNote || '').trim().slice(0, 500);
  transaction(() => {
    const now = nowIso();
    const handoff = db.prepare('SELECT * FROM recommendation_handoffs WHERE id=?').get(handoffId);
    requireValue(handoff, 404, 'Recommendation hand-off not found.');
    const done = db.prepare(`UPDATE recommendation_handoffs SET status='Completed', completed_at=? WHERE id=? AND status='Pending'`).run(now, handoffId);
    requireValue(done.changes === 1, 409, 'This hand-off is no longer pending.');
    db.prepare(`UPDATE recommendations SET status='Applied', decided_at=? WHERE id=? AND status='Sent for Execution'`)
      .run(now, handoff.recommendation_id);
    auditChange('RecommendationHandoff', handoffId, 'RECEIVING_WORKFLOW_CONFIRMED', { completionNote: note }, user.id);
  });
  return db.prepare('SELECT * FROM recommendation_handoffs WHERE id=?').get(handoffId);
}