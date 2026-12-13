// Performance measurement for the NFR-01 to NFR-04 targets (Submission #1, Section 5.2).
// Run from the project root with `npm run perf` (or `node scripts/measure-performance.mjs` in server/).
// It starts the real Express app on a free localhost port with its own in-memory database and the demo seed,
// so data/smart_e_mobility.sqlite is never touched. Each request goes through HTTP like the web client;
// the time is measured from sending the request until the JSON reply is read (the browser drawing the
// screen is not included). Setup steps between samples (new test student, battery reset, clean-up) are not timed.
// Optional: SAMPLES_READ, SAMPLES_WRITE, SAMPLES_RUN change the number of samples.
process.env.SMART_EMOBILITY_DB = ':memory:';
process.env.NODE_ENV = 'test';

import os from 'node:os';

const { db, makeId, nowIso } = await import('../src/database/db.js');
const { seedDatabase } = await import('../src/database/seed.js');
seedDatabase();
const { default: app } = await import('../src/app.js');

const READS = Number(process.env.SAMPLES_READ) || 200;
const WRITES = Number(process.env.SAMPLES_WRITE) || 100;
const RUNS = Number(process.env.SAMPLES_RUN) || 50;
const WARM_UP = 5;

const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;

// The measurement runs at any time of day: in this in-memory copy every Hub is open all day.
db.prepare("UPDATE hubs SET open_time='00:00', close_time='23:59'").run();

const firstUser = role => db.prepare("SELECT id FROM users WHERE role=? AND status='Active' ORDER BY created_at LIMIT 1").get(role).id;
const newStudent = () => {
  const id = makeId('perf-student');
  db.prepare('INSERT INTO users (id,full_name,role,created_at) VALUES (?,?,?,?)').run(id, `Perf ${id.slice(-6)}`, 'Student', nowIso());
  return id;
};

async function call(method, path, userId, body) {
  const start = performance.now();
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-user-id': userId },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await response.json();
  const ms = performance.now() - start;
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${json.error}`);
  return { ms, json };
}

const results = [];
function record(nfr, name, targetMs, samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = p => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
  results.push({ nfr, name, n: sorted.length, median: at(0.5), p95: at(0.95), max: sorted.at(-1), targetMs, ok: at(0.95) <= targetMs });
}

// Repeats fn n times after a short warm-up that is not counted; fn returns the measured time of one sample.
async function sample(n, fn) {
  for (let i = 0; i < WARM_UP; i += 1) await fn(i);
  const times = [];
  for (let i = 0; i < n; i += 1) times.push(await fn(i));
  return times;
}

const student = firstUser('Student');
const operator = firstUser('Operator');
const simOperator = firstUser('Simulation Operator');

// NFR-01: read-only screens, target 1 s.
const reads = [
  ['Hub list', '/hubs', student],
  ['Hub status', '/hubs/hub-central/status', operator],
  ['Charging queue', '/charging/queue?hubId=hub-central', operator],
  ['Incidents', '/incidents', operator],
  ['Booking history', '/vehicles/bookings', student],
  ['Notifications', '/notifications', student]
];
for (const [name, path, user] of reads) {
  record('NFR-01', name, 1000, await sample(READS, async () => (await call('GET', path, user)).ms));
}

// NFR-02: confirmed actions, target 2 s. Each sample uses a new test student, so the one-active-item rules never refuse it.
const sharedVehicle = () => db.prepare(`SELECT id, hub_id FROM vehicles WHERE kind='shared' AND status='Available' ORDER BY id LIMIT 1`).get();
const otherHub = hubId => (hubId === 'hub-central' ? 'hub-engineering' : 'hub-central');
const freeSharedSlot = hubId => db.prepare(`SELECT id FROM parking_slots WHERE hub_id=? AND slot_type='Shared' AND status='Available' ORDER BY code LIMIT 1`).get(hubId).id;
const book = [], cancel = [], pickup = [], giveBack = [];
await sample(WRITES, async () => {
  db.prepare("UPDATE vehicles SET battery_level=80 WHERE kind='shared' AND status='Available'").run();
  const user = newStudent();
  let vehicle = sharedVehicle();
  let r = await call('POST', '/vehicles/bookings', user, { vehicleId: vehicle.id, destinationHubId: otherHub(vehicle.hub_id), pickupInMinutes: 0 });
  book.push(r.ms);
  r = await call('POST', `/vehicles/bookings/${r.json.booking.id}/cancel`, user, {});
  cancel.push(r.ms);
  const user2 = newStudent();
  vehicle = sharedVehicle();
  const to = otherHub(vehicle.hub_id);
  const booking = (await call('POST', '/vehicles/bookings', user2, { vehicleId: vehicle.id, destinationHubId: to, pickupInMinutes: 0 })).json.booking;
  r = await call('POST', `/vehicles/bookings/${booking.id}/pickup`, user2, { qr: `SEMH:vehicle:${vehicle.id}`, scanSource: 'simulated' });
  pickup.push(r.ms);
  r = await call('POST', `/vehicles/bookings/${booking.id}/return`, user2, { hubId: to, qr: `SEMH:slot:${freeSharedSlot(to)}`, scanSource: 'simulated' });
  giveBack.push(r.ms);
  return 0;
});
// The warm-up samples were pushed too; drop them.
for (const list of [book, cancel, pickup, giveBack]) list.splice(0, WARM_UP);
record('NFR-02', 'Book a shared vehicle', 2000, book);
record('NFR-02', 'Cancel a booking', 2000, cancel);
record('NFR-02', 'Pick up (QR scan)', 2000, pickup);
record('NFR-02', 'Return (QR scan)', 2000, giveBack);

const reserve = [], cancelReserve = [], chargeRequest = [];
let plateNo = 100;
await sample(WRITES, async () => {
  const user = newStudent();
  plateNo += 1;
  const vehicle = (await call('POST', '/vehicles/personal', user, { plate: `59A-${plateNo}.${String(plateNo % 100).padStart(2, '0')}`, hubId: 'hub-engineering' })).json.vehicle;
  const slot = db.prepare(`SELECT id FROM parking_slots WHERE hub_id='hub-engineering' AND slot_type='Personal' AND status='Available' ORDER BY code LIMIT 1`).get().id;
  const startAt = new Date(Date.now() + 2 * 3600000).toISOString();
  const endAt = new Date(Date.now() + 3 * 3600000).toISOString();
  let r = await call('POST', '/parking/reservations', user, { vehicleId: vehicle.id, hubId: 'hub-engineering', slotId: slot, startAt, endAt });
  reserve.push(r.ms);
  r = await call('POST', `/parking/reservations/${r.json.reservation.id}/cancel`, user, {});
  cancelReserve.push(r.ms);
  r = await call('POST', '/charging/requests', user, {
    vehicleId: vehicle.id, hubId: 'hub-library', batteryLevel: 40, startInMinutes: 0,
    nextRequiredUsageAt: new Date(Date.now() + 10 * 3600000).toISOString()
  });
  chargeRequest.push(r.ms);
  // Clean-up (not timed): remove the request so every sample starts from the same queue.
  db.prepare('DELETE FROM charging_requests WHERE id=?').run(r.json.request?.id ?? r.json.id);
  return 0;
});
for (const list of [reserve, cancelReserve, chargeRequest]) list.splice(0, WARM_UP);
record('NFR-02', 'Reserve a Personal slot', 2000, reserve);
record('NFR-02', 'Cancel a parking reservation', 2000, cancelReserve);
record('NFR-02', 'Register a charging request', 2000, chargeRequest);

// NFR-03: one scheduler run, target 1 s.
record('NFR-03', 'Charging Scheduler run', 1000,
  await sample(WRITES, async () => (await call('POST', '/charging/run-scheduler', operator, { hubId: 'hub-central' })).ms));

// NFR-04: what-if runs and a comparison of 10 runs, target 5 s.
const scenarios = [
  ['arrival_surge', { personalArrivals: 5, sharedReturns: 5 }],
  ['capacity_pressure', { demandDelta: 5 }],
  ['booking_rush', { bookingRequests: 8 }],
  ['charging_demand', { demandDelta: 20 }],
  ['charger_outage', { chargerOutageCount: 2, demandDelta: 10 }]
];
for (const [scenarioType, input] of scenarios) {
  record('NFR-04', `What-if ${scenarioType}`, 5000, await sample(RUNS, async () =>
    (await call('POST', '/simulation/runs', simOperator, { hubId: 'hub-central', scenarioType, ...input })).ms));
}
const runIds = db.prepare("SELECT id FROM simulation_runs WHERE hub_id='hub-central' ORDER BY created_at DESC LIMIT 10").all().map(r => r.id);
record('NFR-04', 'Compare 10 runs', 5000,
  await sample(RUNS, async () => (await call('POST', '/simulation/compare', simOperator, { runIds })).ms));

server.close();

const f = ms => ms.toFixed(1).padStart(8);
console.log(`Smart E-Mobility Hub – performance measurement (${new Date().toISOString()})`);
console.log(`Node.js ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} logical CPUs, ${os.platform()}`);
console.log(`In-memory database with the demo seed; ${WARM_UP} warm-up requests per operation are not counted.\n`);
console.log('NFR     Operation                        n   median      p95      max   target  result');
for (const r of results) {
  console.log(`${r.nfr}  ${r.name.padEnd(30)} ${String(r.n).padStart(4)} ${f(r.median)} ${f(r.p95)} ${f(r.max)} ${String(r.targetMs).padStart(8)}  ${r.ok ? 'PASS' : 'FAIL'}`);
}
console.log('\nTimes in milliseconds. PASS means the 95th percentile is within the target.');
process.exit(results.every(r => r.ok) ? 0 : 1);
