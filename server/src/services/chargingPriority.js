import { db } from '../database/db.js';
import { config } from '../config.js';
import { now as clockNow } from '../clock.js';
import { minutesToReach } from './batteryModel.js';

/*
 * Charging priority and queue ranking (UC-021, BR-20 to BR-22). Read-only: nothing here changes data.
 * It is a separate module so that Hub views (hubService) and the What-if Simulation can rank a queue without depending on
 * chargingService, which owns the state changes of requests, chargers and Move Vehicle Requests (feedback on Submission #3).
 * The Hub Power Limit is NOT part of the score: it is a hard constraint checked by runScheduler before a charger is given.
 */
const SCHED = config.charging.scheduler; // validated, with defaults, in config.js

export function chargeMinutesNeeded(battery, vehicleType) {
  return minutesToReach(config.charging.targetBatteryPercent, Number(battery), config.demoData.seedChargerPowerKw, vehicleType);
}

// `weights` defaults to the configured Scheduler weights; the What-if Simulation passes other weights to compare them (UC-023).
export function calculatePriority(request, nowMs = clockNow(), weights = SCHED.weights) {
  const battery = Number(request.battery_level);
  const hasUsageTime = Boolean(request.next_required_usage_at);
  const minutesToUse = hasUsageTime ? (Date.parse(request.next_required_usage_at) - nowMs) / 60000 : null;
  const slack = hasUsageTime ? minutesToUse - chargeMinutesNeeded(battery, request.vehicle_type) : null;
  const minutesWaited = Math.max(0, (nowMs - Date.parse(request.registered_at)) / 60000);

  const need = 100 - battery;
  const urgency = hasUsageTime
    ? 100 * Math.min(1, Math.max(0, 1 - Math.max(0, slack) / SCHED.urgencyHorizonMinutes))
    : 0;
  const waiting = Math.min(100, minutesWaited / SCHED.waitingDivisorMinutes);
  const w = weights;
  const score = w.need * need + w.urgency * urgency + w.waiting * waiting;

  const lowBattery = battery < SCHED.classH.batteryBelowPercent;
  const unsavable = !lowBattery && hasUsageTime && battery < config.charging.targetBatteryPercent && slack < SCHED.hopelessSlackMinutes;
  const isClassH = !unsavable && (lowBattery
    || (hasUsageTime && slack <= SCHED.classH.slackWithinMinutes && battery < config.charging.targetBatteryPercent));
  // tier 0 = class H (can still be saved), 1 = class L, 2 = class X (cannot be ready in time any more: it goes behind the others)
  const cls = unsavable ? 'X' : isClassH ? 'H' : 'L';
  return { cls, tier: unsavable ? 2 : isClassH ? 0 : 1, score, components: { need, urgency, waiting, slack } };
}

// Class H first, then by score (high to low).
// OD-2/OD-1: the last key is a deterministic TECHNICAL tie-break (vehicle id), not a business rule and not arrival order.
export function compareRanked(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (b.score !== a.score) return b.score - a.score;
  return String(a.vehicle_id).localeCompare(String(b.vehicle_id));
}

// One ranking used by BOTH the scheduler and the queue-time estimate.
export function rankQueue(hubId, nowMs = clockNow()) {
  const queue = db.prepare(`SELECT r.*, v.connector_type, v.vehicle_type, v.plate, v.kind, v.status AS vehicle_status
    FROM charging_requests r JOIN vehicles v ON v.id=r.vehicle_id
    WHERE r.hub_id=? AND r.status='Queued' AND (r.available_from IS NULL OR r.available_from<=?)`).all(hubId, new Date(nowMs).toISOString());
  return queue.map(r => ({ ...r, ...calculatePriority(r, nowMs) })).sort(compareRanked);
}
