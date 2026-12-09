import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowIso as clockNowIso } from '../clock.js';

const here = dirname(fileURLToPath(import.meta.url));
export const projectRoot = resolve(here, '../../..');
export const dataDirectory = resolve(projectRoot, 'data');

// SMART_EMOBILITY_DB lets the tests use their own database (for example ':memory:' or a temporary file),
// so `npm test` never reads or changes the demo data. Without it the demo file is used.
const override = process.env.SMART_EMOBILITY_DB;
export const databasePath = override
  ? (override === ':memory:' ? override : resolve(override))
  : resolve(dataDirectory, 'smart_e_mobility.sqlite');
if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });

export const db = new DatabaseSync(databasePath);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

// schema.sql runs at every start, so it must use CREATE ... IF NOT EXISTS (tables, indexes, triggers).
// A changed column definition is NOT applied to an existing file: delete the database file to reseed.
try {
  db.exec(readFileSync(resolve(here, 'schema.sql'), 'utf8'));
} catch (error) {
  throw new Error(`Could not apply schema.sql (${error.message}). If the schema changed, delete ${databasePath} and its -wal/-shm files to reseed the demo data.`, { cause: error });
}

// Hand-off outcomes (feedback 14 on Submission #3): an older database has a status CHECK with Pending and Completed only.
// SQLite cannot change a CHECK in place, so the table is rebuilt once with its rows (the old rows keep their status).
{
  const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='recommendation_handoffs'`).get()?.sql || '';
  if (!sql.includes('Partly Completed')) {
    const hasNote = sql.includes('outcome_note');
    db.exec(`PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE recommendation_handoffs_v2 (
        id TEXT PRIMARY KEY,
        recommendation_id TEXT NOT NULL REFERENCES recommendations(id),
        target_workflow TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Completed','Partly Completed','Failed','Cancelled')),
        prefilled_payload_json TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        completed_at TEXT,
        outcome_note TEXT);
      INSERT INTO recommendation_handoffs_v2 (id,recommendation_id,target_workflow,status,prefilled_payload_json,created_by,created_at,completed_at${hasNote ? ',outcome_note' : ''})
        SELECT id,recommendation_id,target_workflow,status,prefilled_payload_json,created_by,created_at,completed_at${hasNote ? ',outcome_note' : ''} FROM recommendation_handoffs;
      DROP TABLE recommendation_handoffs;
      ALTER TABLE recommendation_handoffs_v2 RENAME TO recommendation_handoffs;
      COMMIT;
      PRAGMA foreign_keys = ON;`);
  }
}

// Parking model change (feedback on Submission #3): a reservation no longer marks its Personal slot Reserved and a slot
// may carry several reservations. An older database drops the one-reservation-per-slot index and frees such slots.
db.exec(`DROP INDEX IF EXISTS ux_pending_reservation_per_slot;
  UPDATE parking_slots SET status='Available' WHERE slot_type='Personal' AND status='Reserved' AND current_vehicle_id IS NULL;`);

// A database file created by an earlier version keeps its old tables, so columns added later are added here (CREATE TABLE IF NOT EXISTS does not).
function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
for (const [column, definition] of [
  ['category', "TEXT NOT NULL DEFAULT 'Vehicle fault'"],
  ['severity', "TEXT NOT NULL DEFAULT 'Medium'"],
  ['source', "TEXT NOT NULL DEFAULT 'operator'"],
  ['charger_id', 'TEXT REFERENCES chargers(id)'],
  ['slot_id', 'TEXT REFERENCES parking_slots(id)'],
  ['reported_by', 'TEXT'],
  ['assigned_to', 'TEXT'],
  ['resolution_note', 'TEXT'],
  ['updated_at', 'TEXT'],
  ['resolved_at', 'TEXT']
]) addColumnIfMissing('incidents', column, definition);
// Columns the timers added to tables that an earlier demo database already has.
for (const [table, column, definition] of [
  ['users', 'status', "TEXT NOT NULL DEFAULT 'Active'"],
  ['bookings', 'start_battery', 'INTEGER'],
  ['bookings', 'overdue_at', 'TEXT'],
  ['bookings', 'destination_hub_id', 'TEXT REFERENCES hubs(id)'],
  ['parking_reservations', 'overstay_flagged_at', 'TEXT'],
  ['charging_requests', 'start_battery', 'INTEGER'],
  ['charging_requests', 'end_battery', 'INTEGER'],
  ['charging_requests', 'overstay_flagged_at', 'TEXT'],
  ['charging_requests', 'available_from', 'TEXT'],
  ['bookings', 'pickup_from', 'TEXT'],
  ['bookings', 'pickup_slot_code', 'TEXT'],
  ['vehicles', 'battery_measured_at', 'TEXT'],          // when a charger or the vehicle last reported the level (NULL: only typed)
  ['charging_requests', 'vehicle_reading', 'INTEGER'],  // last measured level when the student typed theirs (checked at connection)   // the Shared slot where the vehicle waits for its student
  ['move_vehicle_requests', 'auto_send_at', 'TEXT'],
  ['move_vehicle_requests', 'sent_at', 'TEXT'],
  ['move_vehicle_requests', 'destination', "TEXT NOT NULL DEFAULT 'Slot'"]
]) addColumnIfMissing(table, column, definition);

// end_battery was added later: completed sessions of an older demo database take it from their CHARGING_COMPLETED audit entry.
db.exec(`UPDATE charging_requests SET end_battery = (
    SELECT CAST(json_extract(a.details_json, '$.finalBatteryLevel') AS INTEGER) FROM audit_logs a
    WHERE a.entity_type='ChargingRequest' AND a.entity_id=charging_requests.id AND a.action='CHARGING_COMPLETED'
    ORDER BY a.created_at DESC LIMIT 1)
  WHERE end_battery IS NULL AND status='Completed'`);

/*
 * All-or-nothing unit of work (BR-36). The callback must be synchronous: a transaction cannot wait for a promise.
 * Calls may be nested: the outermost call is a real transaction, inner calls are savepoints, so an inner failure
 * undoes only the inner work and an outer failure undoes everything.
 */
let transactionDepth = 0;
export function transaction(fn) {
  const nested = transactionDepth > 0;
  const savepoint = `sp_${transactionDepth}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  transactionDepth++;
  let finished = false;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {}); // avoid an unhandled rejection of the discarded work
      throw new TypeError('transaction() needs a synchronous callback; an async callback would be committed too early.');
    }
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    finished = true;
    return result;
  } catch (error) {
    if (!finished) {
      try {
        db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      } catch { /* the original error is the useful one */ }
    }
    throw error;
  } finally {
    transactionDepth--;
  }
}

export function closeDatabase() {
  db.close();
}

// The demo clock (server/src/clock.js): equal to the real time at speed x1.
export function nowIso() {
  return clockNowIso();
}

export function makeId(prefix = 'id') {
  return `${prefix}_${randomUUID()}`;
}

export function audit(entityType, entityId, action, details = {}, responsibleUser = 'system') {
  db.prepare(`INSERT INTO audit_logs
    (id, entity_type, entity_id, action, details_json, responsible_user, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(makeId('audit'), entityType, String(entityId), action,
      JSON.stringify(details ?? {}), responsibleUser ?? 'system', nowIso());
}

export function json(value, fallback = {}) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}
