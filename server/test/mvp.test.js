import '../testSetup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { db, makeId, nowIso } from '../src/database/db.js';
import { seedDatabase } from '../src/database/seed.js';
import { createBooking, pickupBooking, returnBooking } from '../src/services/vehicleService.js';
import { createReservation, cancelReservation } from '../src/services/parkingService.js';
import { createPersonalChargingRequest, connectPersonalVehicle, completeCharging,
  runScheduler, startMoveRequest, completeMoveRequest, enqueueSharedVehicle } from '../src/services/chargingService.js';
import { runSimulation, compareSimulationRuns, applyRecommendation, completeHandoff, getHubBaselineContext } from '../src/services/simulationService.js';
import { planFromHandoff } from '../src/services/redistributionService.js';

seedDatabase();
const addUser = (role) => {
  const user = { id: makeId('test-user'), full_name: `Test ${role} ${Date.now()}`, role };
  db.prepare('INSERT INTO users (id,full_name,role,created_at) VALUES (?,?,?,?)')
    .run(user.id,user.full_name,user.role,nowIso());
  return user;
};
const addVehicle = ({ kind, hubId, ownerId = null, battery = 64, connector = 'Type2' }) => {
  const id=makeId('test-vehicle');
  db.prepare(`INSERT INTO vehicles
    (id,plate,vehicle_type,connector_type,kind,hub_id,owner_id,battery_level,status,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id,`TEST-${id.slice(-8)}`,'Motorcycle',connector,kind,hubId,ownerId,battery,
      battery < 20 ? 'Needs Charging' : 'Available',nowIso());
  return db.prepare('SELECT * FROM vehicles WHERE id=?').get(id);
};

test('UC-005/006/007: booking, pickup, low-battery return and automatic queueing', () => {
  const student=addUser('Student');
  const hubId=makeId('test-booking-hub');
  const now=nowIso();
  db.prepare(`INSERT INTO hubs (id,code,name,location,open_time,close_time,power_limit_kw,status,sensor_updated_at)
    VALUES (?,?,? ,?,'00:00','23:59',30,'Open',?)`)   // open all day, so the test does not depend on the time it runs
    .run(hubId, `TB-${hubId.slice(-8)}`, 'Test Booking Hub', 'Automated Test', now);
  const slotId=makeId('test-booking-slot');
  db.prepare(`INSERT INTO parking_slots
    (id,hub_id,code,slot_type,supported_vehicle_types_json,status,updated_at)
    VALUES (?,?,?,'Shared',?,'Available',?)`)
    .run(slotId, hubId, 'TEST-S-01', JSON.stringify(['Motorcycle']), now);
  const vehicle=addVehicle({kind:'shared',hubId,battery:64});
  const booking=createBooking({user:student,vehicleId:vehicle.id});
  assert.equal(booking.status,'Confirmed');
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE id=?').get(vehicle.id).status,'Reserved');
  pickupBooking({user:student,bookingId:booking.id});
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE id=?').get(vehicle.id).status,'In Use');
  const returned=returnBooking({user:student,bookingId:booking.id,returnSlotId:slotId,batteryLevel:15});
  assert.equal(returned.booking.status,'Completed');
  assert.equal(returned.vehicleStatus,'Needs Charging');
  assert.equal(returned.chargingQueued,true);
  assert.ok(db.prepare(`SELECT id FROM charging_requests WHERE vehicle_id=? AND request_type='shared_automatic' AND status IN ('Queued','Assigned')`).get(vehicle.id));
});

test('UC-008: a personal parking reservation takes a window on the slot timeline and cancelling frees it', () => {
  const student=addUser('Student');
  const vehicle=addVehicle({kind:'personal',hubId:'hub-library',ownerId:student.id,battery:54});
  const slot=db.prepare(`SELECT * FROM parking_slots WHERE hub_id='hub-library' AND slot_type='Personal' AND status='Available' LIMIT 1`).get();
  // Tomorrow 10:00-12:00 Vietnam time (03:00-05:00 UTC): always in the future, inside Hub hours and on one day, whatever the time of the run.
  const day=new Date(); day.setUTCDate(day.getUTCDate()+1); day.setUTCHours(3,0,0,0);
  const start=day, end=new Date(day.getTime()+120*60000);
  const reservation=createReservation({user:student,vehicleId:vehicle.id,hubId:'hub-library',slotId:slot.id,startAt:start.toISOString(),endAt:end.toISOString()});
  assert.equal(reservation.status,'Confirmed');
  assert.equal(db.prepare('SELECT status FROM parking_slots WHERE id=?').get(slot.id).status,'Available','the physical status does not change at booking');
  cancelReservation({user:student,reservationId:reservation.id});
  assert.equal(db.prepare('SELECT status FROM parking_slots WHERE id=?').get(slot.id).status,'Available');
});

test('UC-009/021 and BR-46: personal charging, removal request and charger release only after Done', () => {
  const student=addUser('Student');
  const operator=addUser('Operator');
  // The test must not depend on the time of day: the Hub is open all day and the next use is soon.
  db.prepare("UPDATE hubs SET open_time='00:00', close_time='23:59' WHERE id='hub-engineering'").run();
  // The seeded shared fleet (15 vehicles) would otherwise fill every charger; this test is about the personal flow.
  db.prepare("UPDATE vehicles SET battery_level=100, status='Available' WHERE kind='shared' AND hub_id='hub-engineering'").run();
  db.prepare("DELETE FROM charging_requests WHERE hub_id='hub-engineering'").run();
  const vehicle=addVehicle({kind:'personal',hubId:'hub-engineering',ownerId:student.id,battery:32});
  const request=createPersonalChargingRequest({user:student,vehicleId:vehicle.id,hubId:'hub-engineering',batteryLevel:32,
    nextRequiredUsageAt:new Date(Date.now()+20*60000).toISOString()});
  assert.ok(['Assigned','Queued'].includes(request.status));
  if(request.status==='Queued') runScheduler('hub-engineering');
  const assigned=db.prepare('SELECT * FROM charging_requests WHERE id=?').get(request.id);
  assert.equal(assigned.status,'Assigned');
  connectPersonalVehicle({user:student,requestId:request.id});
  const done=completeCharging({user:student,requestId:request.id,finalBatteryLevel:90});
  assert.equal(done.request.start_battery,32,'battery when charging started');
  assert.equal(done.request.end_battery,90,'battery when the session ended (charging history: 32% -> 90%)');
  const chargerId=done.request.charger_id;
  assert.equal(db.prepare('SELECT status FROM chargers WHERE id=?').get(chargerId).status,'Awaiting Removal');
  startMoveRequest({user:operator,moveRequestId:done.moveRequest.id});
  completeMoveRequest({user:operator,moveRequestId:done.moveRequest.id});
  assert.notEqual(db.prepare('SELECT status FROM chargers WHERE id=?').get(chargerId).status,'Awaiting Removal'); // released; the scheduler may give it to the next vehicle at once
});

test('UC-023/024/025: simulation snapshots stay separate from live data and recommendations hand off', () => {
  const simulationOperator=addUser('Simulation Operator');
  const operator=addUser('Operator');
  const before=db.prepare("SELECT id,status,battery_level FROM vehicles WHERE hub_id='hub-central' ORDER BY id").all();
  // A Hub that starts 90% full gets a redirect recommendation; a light surge needs none.
  const run1=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'capacity_pressure',demandDelta:1,startOccupancyPercent:90});
  const run2=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'parking_surge',demandDelta:3});
  assert.equal(run1.label,'Simulated');
  assert.equal(run1.recommendations[0].status,'Proposed');
  assert.equal(run1.recommendations[0].type,'REDIRECT_USERS');
  const comparison=compareSimulationRuns({user:simulationOperator,runIds:[run1.id,run2.id]});
  assert.equal(comparison.runs.length,2);
  const after=db.prepare("SELECT id,status,battery_level FROM vehicles WHERE hub_id='hub-central' ORDER BY id").all();
  assert.deepEqual(after,before,'Simulation must not mutate live vehicle state.');
  const sent=applyRecommendation({user:simulationOperator,recommendationId:run1.recommendations[0].id});
  assert.equal(sent.recommendation.status,'Sent for Execution');
  const completed=completeHandoff({user:operator,handoffId:sent.handoff.id,completionNote:'Receiving workflow completion confirmed in test.'});
  assert.equal(completed.status,'Completed');
  assert.equal(db.prepare('SELECT status FROM recommendations WHERE id=?').get(run1.recommendations[0].id).status,'Applied');
});


test('UC-023 what-if inputs: starting occupancy, chosen chargers, Power Limit only for outages, form context', () => {
  const simulationOperator=addUser('Simulation Operator');
  const surge=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'parking_surge',demandDelta:1});
  const pressure=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'capacity_pressure',demandDelta:1,startOccupancyPercent:90});
  assert.ok(pressure.results.projectedPersonalSlotOccupancyPercent>surge.results.projectedPersonalSlotOccupancyPercent,
    'capacity_pressure must start from a fuller Hub than parking_surge');
  assert.equal(pressure.results.currentPersonalSlotOccupancyPercent,surge.results.currentPersonalSlotOccupancyPercent,'the real baseline is unchanged');

  const chargers=db.prepare("SELECT id,code,status FROM chargers WHERE hub_id='hub-central' AND status NOT IN ('Out of Service','Status Unknown','Connection Lost') ORDER BY code").all();
  const chosen=chargers.slice(-2).map(c=>c.id);
  const outage=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'charger_outage',outageChargerIds:chosen,powerLimitKw:2});
  assert.deepEqual(outage.parameters.outageChargerIds,chosen);
  assert.equal(outage.parameters.chargerOutageCount,2);
  assert.equal(outage.results.hubPowerLimitKw,2);
  assert.ok(outage.results.projectedConcurrentChargingCapacity<=2);
  assert.throws(()=>runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'charger_outage',outageChargerIds:['not-a-charger']}),
    err=>err.status===400);
  assert.throws(()=>runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'charging_demand',demandDelta:2,powerLimitKw:3}),
    err=>err.status===400,'the Hub Power Limit is a what-if input of the outage scenario only');

  const busy=runSimulation({user:simulationOperator,hubId:'hub-central',scenarioType:'charging_demand',demandDelta:50});
  assert.equal(busy.recommendations[0].type,'ADJUST_CHARGING');
  assert.ok(busy.results.projectedLongestWaitMinutes>busy.results.currentLongestWaitMinutes);

  const context=getHubBaselineContext('hub-central');
  assert.equal(context.hub.id,'hub-central');
  assert.ok(context.chargers.length>0 && context.slots.Personal.total>0);
  assert.ok(!JSON.stringify(context).includes('"plate"'),'the form context carries no vehicle plates');
});

test('UC-023/024 charging weights: the same simulated demand ranked with other Scheduler weights', () => {
  const simulationOperator=addUser('Simulation Operator');
  // A Hub of its own (5 chargers of 1 kW, 5 kW limit, empty queue, 20 Holding slots so no request is refused) so the
  // result does not depend on other tests.
  const hubId=makeId('test-hub-weights');
  const now=nowIso();
  db.prepare(`INSERT INTO hubs (id,code,name,location,open_time,close_time,power_limit_kw,status,sensor_updated_at)
    VALUES (?,?,?,?,'00:00','23:59',5,'Open',?)`).run(hubId,`W-${hubId.slice(-8)}`,'Weights Test Hub','Automated Test',now);
  for (let i=1;i<=5;i++) db.prepare(`INSERT INTO chargers (id,hub_id,code,connector_types_json,power_kw,status,updated_at)
    VALUES (?,?,?,?,1,'Available',?)`).run(`${hubId}-CH${i}`,hubId,`CH-${i}`,JSON.stringify(['Type2']),now);
  for (let i=1;i<=20;i++) db.prepare(`INSERT INTO parking_slots (id,hub_id,code,slot_type,supported_vehicle_types_json,status,updated_at)
    VALUES (?,?,?,'Holding',?,'Available',?)`).run(`${hubId}-H${i}`,hubId,`H-${i}`,JSON.stringify(['Motorcycle']),now);

  const demand={user:simulationOperator,hubId,scenarioType:'charging_demand',demandDelta:15,urgentSharePercent:40,demandSeed:7};
  const configured=runSimulation(demand);
  const deadlineFirst=runSimulation({...demand,weights:{need:0.1,urgency:0.8,waiting:0.1}});
  assert.equal(configured.results.usesConfiguredWeights,true);
  assert.equal(deadlineFirst.results.usesConfiguredWeights,false);
  assert.equal(deadlineFirst.results.projectedChargingQueue,configured.results.projectedChargingQueue,'same demand in both runs');
  assert.deepEqual(deadlineFirst.results.chargingTimeline.map(t=>t.id).sort(),configured.results.chargingTimeline.map(t=>t.id).sort());
  // The run with other weights also reports the configured weights on the same demand: that equals the first run.
  assert.equal(deadlineFirst.results.configuredWeightsLateVehicles,configured.results.projectedLateVehicles);
  assert.equal(configured.results.projectedRefusedRequests,0,'12 usable Holding places: nobody is refused');
  assert.equal(configured.results.projectedVehiclesWithUsageTime,15);
  assert.ok(configured.results.projectedLateVehicles>0,'15 requests on 5 chargers: some are late');
  // The first five start at once, the others wait for a free charger.
  assert.equal(configured.results.chargingTimeline.filter(t=>t.waitMinutes===0).length,5);
  if (deadlineFirst.results.projectedLateVehicles<configured.results.projectedLateVehicles) {
    assert.ok(deadlineFirst.recommendations.some(r=>r.payload.kind==='scheduler_weights'));
  }
  assert.throws(()=>runSimulation({...demand,weights:{need:0.5,urgency:0.5,waiting:0.5}}),err=>err.status===400,'weights must add up to 100%');
  assert.throws(()=>runSimulation({...demand,weights:{need:-0.1,urgency:0.6,waiting:0.5}}),err=>err.status===400);
  const compared=compareSimulationRuns({user:simulationOperator,runIds:[configured.id,deadlineFirst.id]});
  assert.ok(compared.metrics.some(m=>m.metric==='projectedLateVehicles'));
});

test('UC-023 charging what-if follows the Smart Charging rules: shared vehicles give way, Holding limits waiting requests', () => {
  const simulationOperator=addUser('Simulation Operator');
  // A Hub like the demo Hubs: 5 chargers of 1 kW, 5 kW limit, 6 Holding slots (40% stays free: 3 usable), and five
  // shared vehicles already on the chargers: four between 41% and 57%, one at 92% (only using idle charger time).
  const hubId=makeId('test-hub-rules');
  const now=nowIso();
  db.prepare(`INSERT INTO hubs (id,code,name,location,open_time,close_time,power_limit_kw,status,sensor_updated_at)
    VALUES (?,?,?,?,'00:00','23:59',5,'Open',?)`).run(hubId,`R-${hubId.slice(-8)}`,'Rules Test Hub','Automated Test',now);
  for (let i=1;i<=6;i++) db.prepare(`INSERT INTO parking_slots (id,hub_id,code,slot_type,supported_vehicle_types_json,status,updated_at)
    VALUES (?,?,?,'Holding',?,'Available',?)`).run(`${hubId}-H${i}`,hubId,`H-${i}`,JSON.stringify(['Motorcycle']),now);
  [41,45,49,53,92].forEach((battery,index)=>{
    const i=index+1;
    db.prepare(`INSERT INTO chargers (id,hub_id,code,connector_types_json,power_kw,status,updated_at)
      VALUES (?,?,?,?,1,'Charging',?)`).run(`${hubId}-CH${i}`,hubId,`CH-${i}`,JSON.stringify(['Type2']),now);
    db.prepare(`INSERT INTO vehicles (id,plate,vehicle_type,connector_type,kind,hub_id,owner_id,battery_level,status,updated_at)
      VALUES (?,?,?,?, 'shared', ?, NULL, ?, 'Available', ?)`).run(`${hubId}-V${i}`,`RU-${hubId.slice(-6)}-${i}`,'Motorcycle','Type2',hubId,battery,now);
    db.prepare(`INSERT INTO charging_requests (id,user_id,vehicle_id,hub_id,request_type,status,battery_level,registered_at,created_at,charger_id)
      VALUES (?,NULL,?,?,'shared_automatic','Charging',?,?,?,?)`).run(`${hubId}-R${i}`,`${hubId}-V${i}`,hubId,battery,now,now,`${hubId}-CH${i}`);
  });

  const run=runSimulation({user:simulationOperator,hubId,scenarioType:'charging_demand',demandDelta:12,urgentSharePercent:50,demandSeed:4});
  const r=run.results;
  const rows=r.chargingTimeline;
  const shared=rows.filter(t=>t.kind==='shared');
  const personal=rows.filter(t=>t.kind==='personal');
  // The vehicle at 92% gives way first; vehicles below 90% are displaced only by a request that clearly outranks them.
  assert.match(shared.find(t=>t.battery===92).outcome,/(stopped|gave way) at 92%/);
  assert.ok(shared.some(t=>t.outcome.startsWith('displaced')),'a personal request displaces a shared vehicle');
  assert.ok(personal.every(t=>['charging','charged'].includes(t.outcome)||t.outcome.startsWith('refused')),'a personal request is never displaced');
  // At most 3 personal requests wait (6 Holding slots, 40% kept free); the others are refused, as the live system does.
  const accepted=personal.filter(t=>!t.outcome.startsWith('refused'));
  assert.ok(accepted.filter(t=>t.waitMinutes>0).length<=3);
  assert.equal(r.projectedRefusedRequests,personal.length-accepted.length);
  assert.ok(r.projectedRefusedRequests>0);
  assert.equal(r.holdingUsablePlaces,3);
  assert.match(r.summary,/turned away \(waiting area full\)/);
  // Live data is unchanged.
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM charging_requests WHERE hub_id=? AND status='Charging'`).get(hubId).n,5);
});

test('Shared vehicle Move Vehicle Request cycle: TO_CHARGER and FROM_CHARGER keep charger occupied until Done', () => {
  const operator = addUser('Operator');
  const hubId = makeId('test-hub-shared-move');
  const now = nowIso();
  db.prepare(`INSERT INTO hubs (id,code,name,location,open_time,close_time,power_limit_kw,status,sensor_updated_at)
    VALUES (?,?,? ,?,'05:00','23:00',30,'Open',?)`)
    .run(hubId, `MVR-${hubId.slice(-8)}`, 'Test Shared Move Hub', 'Automated Test', now);
  const vehicleId = makeId('test-shared-mvr');
  db.prepare(`INSERT INTO vehicles
    (id,plate,vehicle_type,connector_type,kind,hub_id,owner_id,battery_level,status,updated_at)
    VALUES (?,?,?,?, 'shared', ?, NULL, 16, 'Needs Charging', ?)`)
    .run(vehicleId, `MVR-${vehicleId.slice(-8)}`, 'Motorcycle', 'Type2', hubId, now);
  const slotId = makeId('test-shared-slot');
  db.prepare(`INSERT INTO parking_slots
    (id,hub_id,code,slot_type,supported_vehicle_types_json,status,current_vehicle_id,updated_at)
    VALUES (?,?,?,'Shared',?,'Occupied',?,?)`)
    .run(slotId, hubId, 'TEST-S-01', JSON.stringify(['Motorcycle']), vehicleId, now);
  const chargerId = makeId('test-charger');
  db.prepare(`INSERT INTO chargers (id,hub_id,code,connector_types_json,power_kw,status,updated_at)
    VALUES (?,?,?,? ,7.2,'Available',?)`)
    .run(chargerId, hubId, 'TEST-CH-1', JSON.stringify(['Type2']), now);

  const requestId = enqueueSharedVehicle(vehicleId, hubId);
  runScheduler(hubId, operator.id);
  const assigned = db.prepare('SELECT * FROM charging_requests WHERE id=?').get(requestId);
  assert.equal(assigned.status, 'Assigned');
  assert.equal(assigned.charger_id, chargerId);

  const toCharger = db.prepare(`SELECT * FROM move_vehicle_requests WHERE charging_request_id=? AND direction='TO_CHARGER'`).get(requestId);
  assert.equal(toCharger.status, 'Requested');
  startMoveRequest({ user: operator, moveRequestId: toCharger.id });
  completeMoveRequest({ user: operator, moveRequestId: toCharger.id });
  assert.equal(db.prepare('SELECT status FROM parking_slots WHERE id=?').get(slotId).status, 'Reserved',
    'A shared vehicle keeps its Shared slot reserved while charging (BR-39).');
  assert.equal(db.prepare('SELECT status FROM charging_requests WHERE id=?').get(requestId).status, 'Charging');
  assert.equal(db.prepare('SELECT status FROM chargers WHERE id=?').get(chargerId).status, 'Charging');

  const completed = completeCharging({ user: operator, requestId, finalBatteryLevel: 90 });
  assert.equal(completed.request.status, 'Completed');
  assert.equal(db.prepare('SELECT status FROM chargers WHERE id=?').get(chargerId).status, 'Awaiting Removal');
  const fromCharger = completed.moveRequest;
  assert.equal(fromCharger.direction, 'FROM_CHARGER');
  startMoveRequest({ user: operator, moveRequestId: fromCharger.id });
  completeMoveRequest({ user: operator, moveRequestId: fromCharger.id });
  assert.equal(db.prepare('SELECT status FROM parking_slots WHERE id=?').get(slotId).status, 'Occupied',
    'The shared vehicle occupies its held Shared slot again after removal (BR-39 / BR-46).');
  assert.notEqual(db.prepare('SELECT status FROM chargers WHERE id=?').get(chargerId).status, 'Awaiting Removal'); // released; an idle shared vehicle may take it at once
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE id=?').get(vehicleId).status, 'Available');
});

const liveVehicles=()=>db.prepare('SELECT id,status,hub_id,battery_level FROM vehicles ORDER BY id').all();

test('UC-023 Arrival surge (merged): personal arrivals and shared returns in one run; the old scenario names still work', () => {
  const sim=addUser('Simulation Operator');
  const before=liveVehicles();
  const ctx=getHubBaselineContext('hub-central');
  const run=runSimulation({user:sim,hubId:'hub-central',scenarioType:'arrival_surge',
    personalArrivals:ctx.slots.Personal.free+2,sharedReturns:ctx.slots.Shared.free+1});
  assert.equal(run.scenario_type,'arrival_surge');
  assert.equal(run.results.unservedPersonalVehicles,2);
  assert.equal(run.results.unservedSharedVehicles,1,'a returned vehicle without a free Shared slot cannot be returned');
  assert.equal(run.results.unservedVehicles,3);
  assert.equal(run.results.projectedAvailableSharedVehicles,ctx.availableSharedVehicles+ctx.slots.Shared.free,'only returns that found a slot count');
  assert.equal(run.results.sharedReserveBroken,true,'no Shared slot stays free for returns (BR-40)');
  assert.deepEqual(run.recommendations.map(r=>r.type).sort(),['REDIRECT_USERS','REDISTRIBUTE_VEHICLES']);
  assert.equal(run.recommendations.find(r=>r.type==='REDIRECT_USERS').payload.slotType,'Personal');

  const light=runSimulation({user:sim,hubId:'hub-central',scenarioType:'arrival_surge',personalArrivals:1});
  assert.equal(light.results.sharedReturns,0);
  assert.equal(light.results.affectedSlotType,'Personal');

  // The two old situations are accepted and stored as Arrival surge.
  const oldShared=runSimulation({user:sim,hubId:'hub-central',scenarioType:'vehicle_imbalance',demandDelta:2});
  assert.equal(oldShared.scenario_type,'arrival_surge');
  assert.equal(oldShared.parameters.sharedReturns,2);
  assert.equal(oldShared.parameters.personalArrivals,0);
  const oldPersonal=runSimulation({user:sim,hubId:'hub-central',scenarioType:'parking_surge',demandDelta:3,slotType:'Personal'});
  assert.equal(oldPersonal.parameters.personalArrivals,3);
  assert.equal(oldPersonal.parameters.sharedReturns,0);

  assert.throws(()=>runSimulation({user:sim,hubId:'hub-central',scenarioType:'arrival_surge'}),e=>e.status===400,'at least one arriving vehicle');
  assert.throws(()=>runSimulation({user:sim,hubId:'hub-central',scenarioType:'arrival_surge',personalArrivals:201}),e=>e.status===400);
  assert.deepEqual(liveVehicles(),before,'Simulation must not mutate live vehicle state (BR-32).');
});

test('UC-023 Booking rush: missed bookings and shortage level; recommendations hand off to UC-018 and UC-020', () => {
  const sim=addUser('Simulation Operator');
  const operator=addUser('Operator');
  const ctx=getHubBaselineContext('hub-central');
  const bookable=ctx.bookableSharedVehicles;
  assert.ok(bookable>0,'the seed has bookable shared vehicles at Hub A');
  const before=liveVehicles();

  const light=runSimulation({user:sim,hubId:'hub-central',scenarioType:'booking_rush',bookingRequests:1});
  assert.equal(light.results.servedBookings,1);
  assert.equal(light.results.unservedBookings,0);
  assert.equal(light.results.projectedBookableSharedVehicles,bookable-1);
  assert.ok(light.results.projectedSharedSlotOccupancyPercent<light.results.currentSharedSlotOccupancyPercent,'a booked vehicle frees its Shared slot');
  if (bookable-1>Math.floor(ctx.sharedFleet*ctx.thresholds.sharedVehicleShortagePercent/100)) {
    assert.equal(light.results.vehicleAvailabilityLevel,'Normal');
    assert.equal(light.recommendations.length,0);
  }

  const rush=runSimulation({user:sim,hubId:'hub-central',scenarioType:'booking_rush',bookingRequests:bookable+3});
  assert.equal(rush.results.servedBookings,bookable);
  assert.equal(rush.results.unservedBookings,3);
  assert.equal(rush.results.projectedBookableSharedVehicles,0);
  assert.equal(rush.results.vehicleAvailabilityLevel,'Critical');
  const bring=rush.recommendations.find(r=>r.type==='REDISTRIBUTE_VEHICLES');
  const redirect=rush.recommendations.find(r=>r.type==='REDIRECT_USERS');
  assert.equal(bring.payload.targetHubId,'hub-central','vehicles are brought INTO the busy Hub');
  assert.ok(bring.payload.sourceHubId && bring.payload.sourceHubId!=='hub-central');
  assert.ok(bring.payload.vehicleCount>=1 && bring.payload.vehicleCount<=bring.payload.neededVehicles);
  assert.equal(redirect.payload.kind,'booking');
  assert.ok(redirect.payload.targetHubId && redirect.payload.targetHubId!=='hub-central');
  assert.deepEqual(liveVehicles(),before,'Simulation must not mutate live vehicle state (BR-32).');
  assert.throws(()=>runSimulation({user:sim,hubId:'hub-central',scenarioType:'booking_rush',bookingRequests:0}),e=>e.status===400);

  // UC-025: sending re-checks the live state; the Operator then plans the moves from the source Hub into Hub A (UC-018).
  const sent=applyRecommendation({user:sim,recommendationId:bring.id});
  assert.equal(sent.recommendation.status,'Sent for Execution');
  const tasks=planFromHandoff({user:operator,handoffId:sent.handoff.id});
  assert.equal(tasks.length,bring.payload.vehicleCount);
  assert.ok(tasks.every(t=>t.to_hub_id==='hub-central' && t.from_hub_id===bring.payload.sourceHubId));
  assert.equal(applyRecommendation({user:sim,recommendationId:redirect.id}).recommendation.status,'Sent for Execution');
});
