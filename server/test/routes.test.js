import '../testSetup.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/database/db.js';
import app from '../src/app.js';

/*
 * HTTP tests: they go through Express like the web client does. The service tests call the services directly,
 * so they cannot see a route that drops a field (each route only passes the body fields it lists with pick()).
 */
let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => new Promise(resolve => server.close(resolve)));

const userId = role => db.prepare('SELECT id FROM users WHERE role=? AND status=? ORDER BY created_at LIMIT 1').get(role, 'Active').id;
async function post(path, role, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-id': userId(role) },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('POST /simulation/runs passes the Arrival surge inputs to the simulation', async () => {
  const { status, body } = await post('/simulation/runs', 'Simulation Operator',
    { hubId: 'hub-central', scenarioType: 'arrival_surge', personalArrivals: 3, sharedReturns: 2, label: 'route test' });
  assert.equal(status, 201, body.error);
  assert.equal(body.run.scenario_type, 'arrival_surge');
  assert.equal(body.run.parameters.personalArrivals, 3);
  assert.equal(body.run.parameters.sharedReturns, 2);
  assert.equal(body.run.parameters.runName, 'route test');
});

test('POST /simulation/runs passes the Booking rush input (not the default)', async () => {
  const { status, body } = await post('/simulation/runs', 'Simulation Operator',
    { hubId: 'hub-central', scenarioType: 'booking_rush', bookingRequests: 20 });
  assert.equal(status, 201, body.error);
  assert.equal(body.run.parameters.bookingRequests, 20);
  assert.equal(body.run.results.bookingRequests, 20);
});

test('POST /simulation/runs still refuses an Arrival surge without arrivals, and other roles', async () => {
  const empty = await post('/simulation/runs', 'Simulation Operator', { hubId: 'hub-central', scenarioType: 'arrival_surge' });
  assert.equal(empty.status, 400);
  const student = await post('/simulation/runs', 'Student', { hubId: 'hub-central', scenarioType: 'booking_rush', bookingRequests: 3 });
  assert.equal(student.status, 403);
});
