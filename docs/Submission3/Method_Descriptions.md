# Smart E-Mobility Hub - Method Descriptions (Submission #3)

All 127 methods of the 18 «service» classes on page 5 of `docs/Submission3/diagrams/Class_Diagram_v2.drawio`. Entity classes have attributes only.

Conventions: parameters in braces are one object argument; "Called from" is the HTTP endpoint (under `/api`) or the calling module. A rejected call throws `HttpError` and the API answers `{ error }` with 400, 401, 403, 404 or 409.

## 1. vehicleService

`server/src/services/vehicleService.js`. Shared-vehicle booking life cycle (UC-005 to UC-007, UC-011) and personal vehicle registration.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **listVehicles**({ kind, hubId, user }) | Vehicle[] with hub_name | Lists vehicles that are not Retired, optionally filtered by kind and Hub. A Student sees the shared fleet and only their own personal vehicles (BR-07). | GET /api/vehicles |
| **createPersonalVehicle**({ user, plate, vehicleType = "Motorcycle", connectorType = "Type2", hubId }) | Vehicle | Registers a student-owned motorcycle. Normalises the plate, rejects other vehicle types, an unknown Hub and a plate that is already registered, then writes an audit record. | POST /api/vehicles/personal |
| **listBookings**(user) | Booking[] | Returns the bookings of the signed-in Student, or all bookings for staff roles. Requires a signed-in user (401). | GET /api/vehicles/bookings |
| **createBooking**({ user, vehicleId, destinationHubId = null, pickupInMinutes = 0 }) | Booking | UC-005. Inside one transaction it checks the role, suspension (5 active points), Hub opening hours, that the vehicle is Available with at least the minimum battery (BR-10), one active booking per student (BR-09) and a free Shared slot at the destination Hub. It then creates a Confirmed booking with a pickup deadline and marks the vehicle Reserved. The booking keeps the code of the Shared slot where the vehicle waits (pickupSlotCode), which the pickup screen shows. | POST /api/vehicles/bookings |
| **pickupBooking**({ user, bookingId }) | Booking | UC-006. Only the owner can pick up (BR-17) a Confirmed booking inside the pickup window. The booking becomes In Progress, the vehicle In Use and its slot is freed. A pickup after the window expires the booking and records one violation point (BR-11). The route first checks the QR scan of the booked vehicle (qrService.checkPickupScan). | POST /api/vehicles/bookings/:bookingId/pickup |
| **returnBooking**({ user, bookingId, returnSlotId, hubId, batteryLevel, reportProblem = false, problemNote = "" }) | { booking, vehicleStatus, chargingQueued, incidentCreated, tripHours } | UC-007. Returns the vehicle to a free Shared slot (BR-38) and completes the booking. The battery comes from the simulated trip level unless given. Below the booking minimum the vehicle becomes Needs Charging and is queued for charging (BR-25); with reportProblem it becomes Out of Service and an Open incident is created. A trip longer than the maximum adds one violation point. For a Student the route takes returnSlotId from the scanned slot QR (qrService.returnSlotFromScan). | POST /api/vehicles/bookings/:bookingId/return |
| **cancelBooking**({ user, bookingId }) | Booking | Cancels a Confirmed booking before pickup (BR-13) and makes the vehicle Available again. Only the owner can cancel. | POST /api/vehicles/bookings/:bookingId/cancel |
| **normalizeVnMotorcyclePlate**(value) | string \| null | Converts a Vietnamese motorcycle plate to the stored form (for example 59A-123.45). Returns null when the text is not a valid plate. | createPersonalVehicle |

## 2. hubService

`server/src/services/hubService.js`. Hub search and live Hub status (UC-003, UC-004, UC-017).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **listHubs**({ q = "", resourceType = "" }) | Hub[] with counts | UC-003. Searches Hubs by name, location or code and filters by the resource the student needs: shared vehicles, Personal parking, free Shared slots for a return, or chargers. Each row carries availability counts and whether the Hub is open now. | GET /api/hubs |
| **getHubStatus**(hubId, user = null) | Hub status object \| null | UC-004. Returns slot, charger and vehicle state of one Hub, the ranked charging queue (rankQueue) and whether the sensor data is stale. When called for a Student, other students' personal vehicles are hidden (BR-07). | GET /api/hubs/:hubId/status |

## 3. incidentService

`server/src/services/incidentService.js`. Incident reporting and handling (UC-013, UC-019) and the Operator attention list.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **listIncidents**({ user, status }) | Incident[] | Lists incidents, optionally by status. Students see only the incidents they reported; staff see all. | GET /api/incidents |
| **incidentHistory**(user, incidentId) | AuditLog[] | Returns the audit trail of one incident. Operator or Admin only. | GET /api/incidents/:incidentId/history |
| **reportIncident**({ user, category, severity = "Medium", summary, vehicleId, chargerId, slotId, hubId }) | { incident, effects } | Creates an Open incident for a vehicle, charger or slot. A student may report only shared vehicles or their own vehicle, and the Operators are notified. When staff report it, the resource is taken out of service at once: a faulty vehicle is withdrawn (its booking or charging request is cancelled), a blocked free slot becomes Out of Service, and a charger fault calls handleChargerFailure. | POST /api/incidents |
| **acknowledgeIncident**({ user, incidentId }) | Incident | An Operator takes over an Open incident: status In Progress and assignedTo set. | POST /api/incidents/:incidentId/acknowledge |
| **resolveIncident**({ user, incidentId, note = "", restore = true }) | { incident, effects } | Resolves an incident with a note. With restore, the vehicle, slot or charger goes back into service when no other open incident points to it; a low-battery shared vehicle is queued for charging. The reporting student is notified and the Charging Scheduler runs for the Hub. | POST /api/incidents/:incidentId/resolve |
| **attentionItems**(user) | Item[] sorted by severity | Computes, from live data, what an Operator should look at now: overdue trips, vehicles overstaying a slot, chargers blocked by a finished vehicle, Hubs with stale status data and vehicles not yet moved to their charger. Items disappear when their cause is gone. | GET /api/incidents/attention |

## 4. adminService

`server/src/services/adminService.js`. Hub configuration by the Admin (UC-016): Hubs, slots, chargers and vehicles.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **adminOverview**(user) | { hubs, personalVehicles, students, vehicleTypes, connectorTypes } | Loads everything the Admin configuration page shows. | GET /api/admin/overview |
| **updateHub**({ user, hubId, name, powerLimitKw, openTime, closeTime, status }) | Hub | Validates and saves Hub name, power limit, opening hours (HH:MM, open before close) and Open/Closed status, writes an audit record and reruns the Charging Scheduler. | PATCH /api/admin/hubs/:hubId |
| **addSlots**({ user, hubId, slotType, count = 1, supportedVehicleTypes }) | ParkingSlot[] | Adds one or more Shared, Personal or Holding slots with generated codes. | POST /api/admin/hubs/:hubId/slots |
| **removeSlot**({ user, slotId }) | { result } | Deletes a free slot without history; a slot that appears in past reservations is set Out of Service instead. | DELETE /api/admin/slots/:slotId |
| **setSlotStatus**({ user, slotId, status }) | ParkingSlot | Changes the status of a slot and audits it. | PATCH /api/admin/slots/:slotId |
| **addCharger**({ user, hubId, powerKw, connectorTypes }) | Charger | Adds a charger and reruns the Charging Scheduler so a waiting vehicle can use it. | POST /api/admin/hubs/:hubId/chargers |
| **updateCharger**({ user, chargerId, powerKw, connectorTypes, status }) | Charger | Edits power, connectors or status. Taking a charger out of service goes through handleChargerFailure; restoring it goes through restoreCharger. | PATCH /api/admin/chargers/:chargerId |
| **removeCharger**({ user, chargerId }) | { result } | Deletes an unused charger without history, otherwise sets it Out of Service. | DELETE /api/admin/chargers/:chargerId |
| **addSharedVehicle**({ user, hubId, plate, vehicleType, connectorType, batteryLevel = 80 }) | Vehicle | Adds a shared vehicle in a free Shared slot of the Hub (409 if none). A low battery puts it in the charging queue. | POST /api/admin/hubs/:hubId/shared-vehicles |
| **addPersonalVehicle**({ user, ownerId, hubId, plate, vehicleType, connectorType, batteryLevel = 50 }) | Vehicle | Registers a personal vehicle for a Student account. | POST /api/admin/personal-vehicles |
| **retireVehicle**({ user, vehicleId }) | { retired: true } | Takes an idle vehicle out of the network for good (status Retired) and frees its slot; history is kept. Refused while it has an active booking, reservation or charging session. | DELETE /api/admin/vehicles/:vehicleId |

## 5. parkingService

`server/src/services/parkingService.js`. Personal parking reservations (UC-008 to UC-010).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **listSlots**({ hubId, slotType, startAt, endAt, vehicleType, withOccupant = false }) | ParkingSlot[] | Lists slots of a Hub; with a period and vehicle type it returns only compatible Personal slots that are free for that period. Operators may also get the plate and owner of the vehicle in each slot. | GET /api/parking/slots |
| **listReservations**(user) | ParkingReservation[] | The Student's own reservations, or all reservations for staff. | GET /api/parking/reservations |
| **createReservation**({ user, vehicleId, hubId, slotId, startAt, endAt }) | ParkingReservation + must_leave_by | UC-008. In one transaction it checks the role, suspension, a future start, maximum stay, Hub hours, Personal slots only for personal vehicles (BR-38), slot availability and period overlap (BR-08), and that the vehicle has no charging request at the same time (BR-24); a Student may have only one reservation waiting for arrival (BR-09). Creates a Confirmed reservation and marks the slot Reserved. | POST /api/parking/reservations |
| **arriveReservation**({ user, reservationId }) | ParkingReservation | Check-in: inside the arrival grace period the reservation becomes In Progress, the slot Occupied and the vehicle Parked. After the grace period it expires, the slot is released and one violation point is recorded (BR-12). The route first checks the QR scan of the reserved slot (qrService.checkArriveScan). | POST /api/parking/reservations/:reservationId/arrive |
| **completeReservation**({ user, reservationId }) | { reservation, lateMinutes } | The vehicle leaves: reservation Completed and slot Available. Leaving after the overstay grace period records one violation point. | POST /api/parking/reservations/:reservationId/complete |
| **cancelReservation**({ user, reservationId }) | ParkingReservation | Cancels a Confirmed reservation before its period starts (BR-13) and releases the slot. | POST /api/parking/reservations/:reservationId/cancel |

## 6. userAdminService

`server/src/services/userAdminService.js`. User accounts and roles (UC-014, UC-015).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **listUsers**(user) | User[] | Lists accounts. Admin only. | GET /api/admin/users |
| **accessOverview**(user) | { roles: [{ role, permissions, activeUsers }] } | Shows the fixed permission list of each role and how many active users have it. | GET /api/admin/access |
| **createUser**({ user, fullName, role }) | User | Creates an Active account; the name and role pair must be unique. | POST /api/admin/users |
| **setUserStatus**({ user, userId, status }) | User | Deactivates or reactivates an account. An Admin cannot deactivate themselves and one active Admin must remain. | PATCH /api/admin/users/:userId |
| **setUserRole**({ user, userId, role }) | User | Changes the role of another account with the same safeguards as setUserStatus. | PATCH /api/admin/users/:userId |

## 7. chargingService

`server/src/services/chargingService.js`. Smart Charging Scheduler, charging requests, Move Vehicle Requests and the Holding area (UC-009, UC-021, UC-022, NI-04).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **enqueueSharedVehicle**(vehicleId, hubId) | requestId \| null | Creates a Queued shared_automatic charging request for a shared vehicle unless it already has an active one. A missing next-use time stays empty (urgency 0). | vehicleService, adminService, incidentService, redistributionService |
| **chargeMinutesNeeded**(battery, vehicleType) | number | Minutes needed to reach the target battery level at the reference charger power. | calculatePriority, simulationService |
| **previewPersonalCharging**({ vehicleId, hubId, batteryLevel, nextRequiredUsageAt, startInMinutes = 0 }) | priority preview | Shown before a student confirms a request: runs the same priority calculation as the Scheduler and warns when the vehicle cannot be ready in time (class X), with the earliest realistic time. | POST /api/charging/preview |
| **calculatePriority**(request, nowMs, weights) | { cls, tier, score, components } | Priority of one queued request: need = 100 - battery, urgency from the slack before the next required use, waiting from minutes queued, combined with the configured weights (0.5 / 0.3 / 0.2). Class H (very low battery or no slack) ranks first, class X (cannot be ready) last. The What-if Simulation passes other weights. | rankQueue, previewPersonalCharging, simulationService |
| **compareRanked**(a, b) | number | Sort comparator: tier first, then score from high to low, then vehicle id as a technical tie-break. | rankQueue, simulationService |
| **rankQueue**(hubId, nowMs) | ranked request[] | Ranks the Queued requests of one Hub; used both by the Scheduler and by the queue-time estimate. | runScheduler, hubService.getHubStatus, listChargingData |
| **outranksEnough**(request, victim) | boolean | BR-22. Whether a waiting request may displace a charging shared vehicle: a better class, or the same class with a score higher by preemptMarginPoints (10). A class X request may displace only a shared vehicle without a Next Required Usage Time. | runScheduler (preemption), simulationService |
| **settleBookedChargingVehicles**(nowMs) | void | A booked shared vehicle must not stay on a charger: a queued or not-yet-moved one is released at once, a charging one is stopped shortly before the pickup time. | vehicleService.createBooking, runChargingTimers |
| **runScheduler**(hubId = null, responsibleUser = "system") | { assigned, note } | NI-04. For each Hub, walks the ranked queue and assigns free chargers with a compatible connector while the total active power stays within the Hub Power Limit. Personal requests get a connection deadline and a notification; shared ones get a TO_CHARGER Move Vehicle Request. It may preempt a lower-priority shared vehicle and updates estimated start times. | POST /api/charging/run-scheduler, runMaintenance and many services |
| **createPersonalChargingRequest**({ user, vehicleId, hubId, batteryLevel, nextRequiredUsageAt, startInMinutes = 0 }) | ChargingRequest | UC-009. Checks role, suspension, vehicle ownership, Hub hours, a compatible charger (BR-16, BR-41), no parking reservation for the same vehicle (BR-24), the daily request limit one active request per vehicle and per Student (BR-09), and stores the last measured battery level (vehicleReading), then creates a Queued request and runs the Scheduler. | POST /api/charging/requests |
| **releaseHolding**({ user, slotId }) | { released: true } | The Operator hands back a vehicle parked in a Holding slot, which frees the slot. | POST /api/charging/holding/:slotId/release |
| **holdingArea**(hubId) | { total, occupied, waiting, usable, freeReservePercent } | Holding-slot usage of a Hub and how many may still be used while the required free share stays free. | chargingService (Holding checks), listChargingData |
| **listChargingData**(user) | { requests, chargers, moveRequests, holding, ... } | Data for the charging pages: requests with rank and estimated times, chargers, Move Vehicle Requests and Holding area. A Student sees only their own requests and the shared ones. | GET /api/charging/queue |
| **connectPersonalVehicle**({ user, requestId }) | ChargingRequest | The owner confirms the vehicle is plugged in within the 15-minute window: request and charger become Charging. The route first checks the charger QR (qrService.checkConnectScan). When the typed battery level differs from the charger reading by more than batteryReportTolerancePercent (10 points), the reading replaces it, the student is notified and BATTERY_LEVEL_CORRECTED is audited (BR-66). Returns the request with battery_check { typed, measured, corrected }. | POST /api/charging/requests/:requestId/connect |
| **completeCharging**({ user, requestId, finalBatteryLevel = null }) | { request, moveRequest } | Ends an active session at the current (or given) battery level; the request becomes Completed and a FROM_CHARGER Move Vehicle Request frees the charger. | POST /api/charging/requests/:requestId/complete |
| **startMoveRequest**({ user, moveRequestId }) | MoveVehicleRequest | Field staff start a Requested move: status In Progress. | POST /api/charging/move-requests/:id/start |
| **completeMoveRequest**({ user, moveRequestId }) | MoveVehicleRequest | Confirms the move: the vehicle reaches the charger (TO_CHARGER) or leaves it for a slot or Holding (FROM_CHARGER); then the Scheduler runs. An owner who collects the vehicle scans the charger QR first (qrService.checkMoveDoneScan). | POST /api/charging/move-requests/:id/done |
| **stopAutoMove**({ user, moveRequestId }) | MoveVehicleRequest | Stops the 15-second automatic send of a move request so it waits for manual handling. | POST /api/charging/move-requests/:id/stop and /pause |
| **resumeAutoMove**({ user, moveRequestId }) | MoveVehicleRequest | Restarts the automatic countdown of a paused move request. | POST /api/charging/move-requests/:id/resume |
| **cancelMoveRequest**({ user, moveRequestId }) | MoveVehicleRequest | Cancels a move before it starts; a cancelled TO_CHARGER move returns the request to the queue and frees the charger. A removal (FROM_CHARGER) cannot be cancelled. | POST /api/charging/move-requests/:id/cancel |
| **updateNextRequiredUsage**({ user, requestId, nextRequiredUsageAt }) | ChargingRequest | UC-022. The Operator sets the next required use of a shared vehicle, which changes its urgency; the Scheduler runs again. | PATCH /api/charging/requests/:requestId/next-use |
| **runMaintenance**() | { expiredBookings, expiredParking, expiredCharging } | Expires bookings past the pickup deadline, reservations past the arrival grace period and personal charger assignments past the connection window, each with one violation point and a notification. Refreshes the simulated sensor time and runs the Scheduler. | timerService.runCycle |
| **runMoveRequestTimers**(nowMs) | void | Sends move requests whose countdown has ended and completes simulated field moves after the configured time. | app.js 250 ms tick |
| **runChargingTimers**(nowMs) | void | Raises the battery of charging vehicles from the charger power, ends sessions at the target, sends pickup and connection reminders and flags vehicles not removed after the grace period. | timerService.runTimers |
| **handleChargerFailure**({ chargerId, actorId }) | Charger | UC-019 charger failure: the charger goes Out of Service. An Assigned request returns to the queue; a Charging session stops at its level and a removal move is opened. Operators are notified and the Scheduler runs. | incidentService, adminService |
| **restoreCharger**({ chargerId, actorId }) | Charger | Puts an Out of Service charger back to Available when no vehicle is recorded at it, then runs the Scheduler. | incidentService, adminService |
| **recentSchedulerRuns**(limit = 8) | run[] | The last Scheduler runs (time, Hub, assignments, trigger) kept in memory for the Operator page. | GET /api/clock |
| **setSimulatedSensorFeed**(enabled) | boolean | Turns the simulated status feed on or off, so stale sensor data can be shown in the demo (NI-02). | POST /api/hubs/sensor-feed |
| **isSimulatedSensorFeedEnabled**() | boolean | Whether the simulated feed is on. | GET /api/clock |

## 8. redistributionService

`server/src/services/redistributionService.js`. Vehicle redistribution between Hubs (UC-018).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **hubBalance**() | per-Hub balance[] | For each Hub: bookable shared vehicles, vehicles needing charging or unavailable, free Shared slots and incoming or outgoing tasks. | redistributionOverview, userRedirectService |
| **listTasks**(limit = 60) | RedistributionTask[] | Latest redistribution tasks. | redistributionOverview |
| **redistributionOverview**(user) | { hubs, suggestions, handoffs, tasks } | Operator page data, including suggested moves and pending simulation hand-offs of type REDISTRIBUTE_VEHICLES. | GET /api/redistribution/overview |
| **createTask**({ user, vehicleId, toHubId, reason = "", handoffId = null }) | RedistributionTask | Plans a move of an Available shared vehicle to another open Hub that has a free Shared slot and keeps its return reserve (BR-29, BR-40). The vehicle becomes In Transfer so nobody can book it, and the target slot is reserved. | POST /api/redistribution/tasks, planFromHandoff |
| **startTask**({ user, taskId }) | RedistributionTask | The vehicle leaves: task In Progress and the source slot is freed. | POST /api/redistribution/tasks/:taskId/start |
| **completeTask**({ user, taskId }) | RedistributionTask | The vehicle arrives in the reserved slot; a low battery queues it for charging; the related hand-off is completed when all its tasks are done. | POST /api/redistribution/tasks/:taskId/done |
| **cancelTask**({ user, taskId }) | RedistributionTask | Cancels a task before departure, releases the reserved slot and makes the vehicle Available again. | POST /api/redistribution/tasks/:taskId/cancel |
| **planFromHandoff**({ user, handoffId }) | RedistributionTask[] | Turns a pending REDISTRIBUTE_VEHICLES hand-off into tasks for the best-charged Available vehicles of the source Hub. | POST /api/redistribution/handoffs/:handoffId/plan |

## 9. userRedirectService

`server/src/services/userRedirectService.js`. Redirecting users to an alternative Hub (UC-020).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **activeRedirects**() | HubRedirect[] | Active redirections, shown to students in Hub search. | GET /api/hubs/redirects |
| **userRedirectOverview**(user) | { hubs, suggestions, active, ended } | Operator page data: Hub balance, suggested redirections and active and ended redirections. | GET /api/redistribution/user-redirects |
| **createUserRedirect**({ user, fromHubId, toHubId, reason = "" }) | HubRedirect | Starts a redirection to an open Hub that is not itself redirected; one active redirection per source Hub. Students are notified. | POST /api/redistribution/user-redirects |
| **endUserRedirect**({ user, redirectId }) | HubRedirect | Ends an active redirection and tells the students that the Hub can be used again. | POST /api/redistribution/user-redirects/:id/end |

## 10. simulationService

`server/src/services/simulationService.js`. What-if Simulation (UC-023 to UC-025). Runs never change operational data.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **runSimulation**({ user, hubId, scenarioType, ...input }) | SimulationRun | UC-023. Captures a baseline of the Hub, reads the scenario parameters, simulates one of five scenarios (arrival_surge, capacity_pressure, booking_rush, charger_outage, charging_demand) and builds recommendations. The former parking_surge and vehicle_imbalance are still accepted and mapped to arrival_surge. The run and its recommendations are stored in one transaction. Strategic Simulation Operator only. | POST /api/simulation/runs |
| **getHubBaselineContext**(hubId) | baseline summary | Read-only current state of a Hub for the scenario form: slot occupancy, usable chargers, charging capacity, queue length and default inputs. | GET /api/simulation/baseline/:hubId |
| **listSimulationRuns**() | SimulationRun[] | Stored runs with recommendation counts. | GET /api/simulation/runs |
| **getSimulationRun**(runId) | SimulationRun \| null | One run with parsed baseline, parameters, results and recommendations. | GET /api/simulation/runs/:runId |
| **compareSimulationRuns**({ user, runIds }) | { runs, metrics } | UC-024. Compares two or more stored runs of the same Hub metric by metric, with the difference from the first run. | POST /api/simulation/compare |
| **applyRecommendation**({ user, recommendationId }) | { recommendation, handoff, note } | UC-025. Re-validates a Proposed recommendation against the current state (BR-34), marks it Sent for Execution and creates a Pending hand-off to the matching workflow (UC-018, UC-020 or UC-022). | POST /api/simulation/recommendations/:id/apply |
| **declineRecommendation**({ user, recommendationId }) | Recommendation | Marks a Proposed recommendation Declined. | POST /api/simulation/recommendations/:id/decline |
| **listHandoffs**() | RecommendationHandoff[] | Hand-offs with their recommendation. | GET /api/simulation/handoffs |
| **completeHandoff**({ user, handoffId, completionNote = "" }) | RecommendationHandoff | The Operator confirms the receiving workflow was carried out; the recommendation becomes Applied. | POST /api/simulation/handoffs/:id/complete, redistributionService.completeTask |

## 11. authService

`server/src/services/authService.js`. Demo identity (UC-001). Not production authentication.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **ensureDemoAccounts**() | void | Makes sure the default accounts (Admin, Student, Operator, Simulation Operator and Demo with all four roles) exist. | app.js at start, demoResetService |
| **demoLogin**({ displayName, role }) | { id, full_name, role } | Signs in by account name without a password. An unknown or deactivated account is refused; an account with several roles must choose one. | POST /api/auth/demo-login |

## 12. demoResetService

`server/src/services/demoResetService.js`. Demo-only reset.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **resetDemoData**({ user }) | { reset, seeded, tablesCleared, accountsRemoved } | Admin only. Clears all data tables, resets settings and the demo clock, reloads the seed data and keeps only the default accounts and student1 to student5. | POST /api/admin/reset-demo |

## 13. settingsService

`server/src/services/settingsService.js`. Business-rule settings edited in the Admin area.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **loadSavedSettings**() | { applied, error? } | At start, applies the values stored in app_settings on top of configuration.json. | app.js at start |
| **getSettings**() | { values, defaults, customised, changedSections } | Current editable values and the file defaults. | GET /api/admin/settings |
| **saveSettings**({ user, patch }) | settings | Admin only. Validates and stores changed values, applies them at once and audits the change. | PATCH /api/admin/settings |
| **resetSettings**({ user }) | settings | Admin only. Removes stored values so configuration.json applies again. | POST /api/admin/settings/reset |
| **currentConfig**() | config | The configuration object in use. | exported; not called by other modules |

## 14. timerService

`server/src/services/timerService.js`. Background timers (NI-01, NI-09, NI-11).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **runTimers**(nowMs) | void | Trip timers (battery drop, reminder, Overdue at the maximum trip time, low-battery warning), parking timers (ending soon, ended, overstay flag) and the charging timers. | runCycle |
| **runCycle**() | maintenance result | One full background cycle: runTimers, then runMaintenance; stores the time of the run. | app.js background cycle, POST /api/clock |
| **maintenanceStatus**() | { intervalSeconds, lastRunAt, nextRunAt } | When the cycle last ran and when it runs next. | GET /api/clock |

## 15. notificationService

`server/src/services/notificationService.js`. In-app notifications (NI-06).

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **notify**({ userId, role, kind, entityType, entityId, title, message, severity = "info" }) | id \| null | Stores a notification for one user or one role. The same event for the same addressee is stored only once, so repeating timers do not send duplicates. | most services |
| **notifyOperators**(fields) | id \| null | notify() addressed to the Operator role (seen by Operators and Admins). | most services |
| **listNotifications**(user, limit = 30) | { notifications, unread } | The user's notifications and those of their role. | GET /api/notifications |
| **markNotificationsRead**(user, id = null) | { marked } | Marks one notification, or all of them, as read. | POST /api/notifications/read |

## 16. batteryModel

`server/src/services/batteryModel.js`. Simulated battery physics used by timers and the Scheduler.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **capacityKwh**(vehicleType) | number | Battery capacity of a vehicle type (3.5 kWh for a motorcycle). | chargedBattery, minutesToReach |
| **tripConsumptionKw**(vehicleType) | number | Average power used while riding. | tripBattery |
| **chargedBattery**(startPercent, powerKw, vehicleType, elapsedMs) | number (0-100) | Battery level after charging for elapsedMs at powerKw. | chargingService |
| **minutesToReach**(targetPercent, currentPercent, powerKw, vehicleType) | number | Minutes until the target level is reached (0 when already there). | chargingService |
| **tripBattery**(startPercent, vehicleType, elapsedMs) | number (0-100) | Battery level during a trip: about 20% is used, spread over 20 minutes. | timerService |

## 17. commonService

`server/src/services/commonService.js`. Shared policies used by every service except batteryModel.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **requireRole**(user, roles) | void | Throws HttpError 403 when the user does not have one of the roles. | services |
| **requireValue**(condition, status, message) | void | Throws HttpError(status, message) when the condition is false; the error handler in app.js turns it into a JSON error. | all services |
| **parseJson**(value, fallback = {}) | object | Parses a JSON column, returning the fallback on empty or invalid text. | services |
| **isStudentSuspended**(userId) | boolean | True when the student has 5 or more active points (Recorded or Upheld, not expired). | createBooking, createReservation, createPersonalChargingRequest |
| **addViolation**(userId, points, reason, sourceType, sourceId) | void | Records a violation that expires after 14 days; one record per source. | vehicleService, parkingService, chargingService |
| **getViolationSummary**(userId) | summary | Active and total points, the 5-point limit and the list of violations for the student profile. | GET /api/auth/me/violations |
| **formatVnDateTime**(iso) | string | Formats a time as dd/mm/yyyy hh:mm in Vietnam time for messages, for example the end of a suspension. | getViolationSummary |
| **inHubOperatingHours**(hub, start, end = start) | boolean | Whether a time or period lies inside the Hub's opening hours on the same day. | booking, parking, charging, hub search |
| **overlap**(aStart, aEnd, bStart, bEnd) | boolean | Whether two periods overlap. | parkingService |
| **auditChange**(entityType, entityId, action, details, userId = "system") | void | Appends a row to audit_logs. | all state-changing methods |

## 18. qrService

`server/src/services/qrService.js`. On-site QR check-in (BR-65, UC-006 to UC-009). A code is the text `SEMH:<vehicle|slot|charger>:<id>`. The routes call these checks before the service call; Operators and Admins never scan.

| Method and parameters | Returns | Description | Called from |
|---|---|---|---|
| **readQr**(text) | { kind, id } | Parses a scanned text; 400 when it is empty or not a Smart E-Mobility Hub code. | requireScan, returnSlotFromScan |
| **requireScan**(text, kind, expectedId) | void | Accepts only the expected vehicle, slot or charger; otherwise 400 with a message that names the scanned and the expected item. | check… methods |
| **checkScanSource**(source) | void | Refuses a simulated scan (403) when demoData.allowSimulatedScan is false; then only a camera scan is accepted. | check… methods |
| **checkPickupScan**(user, bookingId, text, source) | void | UC-006: a Student must scan the booked shared vehicle. | POST /api/vehicles/bookings/:bookingId/pickup |
| **returnSlotFromScan**(user, text, hubId, source) | slotId \| undefined | UC-007: the scanned code must be a Shared slot of the arrival Hub; its id becomes the return slot. | POST /api/vehicles/bookings/:bookingId/return |
| **checkArriveScan**(user, reservationId, text, source) | void | UC-008: a Student must scan the reserved Personal slot. | POST /api/parking/reservations/:reservationId/arrive |
| **checkConnectScan**(user, requestId, text, source) | void | UC-009: a Student must scan the assigned charger before the vehicle is recorded as connected. | POST /api/charging/requests/:requestId/connect |
| **checkMoveDoneScan**(user, moveRequestId, text, source) | void | UC-009: collecting the vehicle from the charger needs the charger QR; bringing it to the charger and Holding moves need no scan. | POST /api/charging/move-requests/:id/done |
| **listHubQrCodes**(hubId) | { hub, chargers, slots, vehicles } | Printable codes of the chargers, slots and shared vehicles of one Hub for the QR Codes page. | GET /api/qr/codes?hubId= |

## 19. Request middleware

`server/src/middleware/requestContext.js`

| Function and parameters | Description |
|---|---|
| **attachUser**(req, res, next) | Reads the x-user-id header, loads the user and attaches it to the request; a deactivated account is treated as signed out. |
| **requireLogin**(req, res, next) | Answers 401 when no user is attached. |
| **requireRoles**(...roles) | Returns route middleware: 401 when not signed in, 403 for another role (BR-05). |
| **pick**(source, keys) | Copies only the listed fields from the request body, so a client cannot inject its own user or ids into a service call. |
| **asyncRoute**(handler) | Wraps a route handler so thrown errors reach the Express error handler. |
