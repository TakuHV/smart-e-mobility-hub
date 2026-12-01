import { Router } from 'express';
import { asyncRoute, requireLogin, pick } from '../middleware/requestContext.js';
import { checkPickupScan, returnSlotFromScan } from '../services/qrService.js';
import { listVehicles, createPersonalVehicle, listBookings, createBooking, pickupBooking, returnBooking, cancelBooking } from '../services/vehicleService.js';
import { runScheduler } from '../services/chargingService.js';
import { HttpError } from '../services/commonService.js';

// The authenticated user and the ids in the URL always come last, so a request body can never replace them.
const router = Router();
router.use(requireLogin);

router.get('/', asyncRoute((req, res) => {
  const kind = req.query.kind ? String(req.query.kind) : undefined;
  if (kind && !['shared', 'personal'].includes(kind)) throw new HttpError(400, 'kind must be shared or personal.');
  const hubId = req.query.hubId ? String(req.query.hubId) : undefined;
  res.json({ vehicles: listVehicles({ kind, hubId, user: req.user }) });
}));

router.post('/personal', asyncRoute((req, res) => res.status(201).json({
  vehicle: createPersonalVehicle({ ...pick(req.body, ['plate', 'vehicleType', 'connectorType', 'hubId']), user: req.user })
})));

router.get('/bookings', asyncRoute((req, res) => res.json({ bookings: listBookings(req.user) })));

router.post('/bookings', asyncRoute((req, res) => res.status(201).json({
  booking: createBooking({ ...pick(req.body, ['vehicleId', 'destinationHubId', 'pickupInMinutes']), user: req.user })
})));

// A Student scans the QR code on the booked vehicle (qr in the body); staff do not scan.
router.post('/bookings/:bookingId/pickup', asyncRoute((req, res) => {
  checkPickupScan(req.user, req.params.bookingId, req.body?.qr, req.body?.scanSource);
  res.json({ booking: pickupBooking({ user: req.user, bookingId: req.params.bookingId }) });
}));

// A Student returns by scanning the QR code of the free Shared slot where the vehicle is left.
router.post('/bookings/:bookingId/return', asyncRoute((req, res) => {
  const body = pick(req.body, ['returnSlotId', 'hubId', 'batteryLevel', 'problemNote']);
  const scannedSlot = returnSlotFromScan(req.user, req.body?.qr, body.hubId, req.body?.scanSource);
  if (scannedSlot) body.returnSlotId = scannedSlot;
  const result = returnBooking({
    ...body,
    reportProblem: [true, 'true'].includes(req.body?.reportProblem),
    user: req.user,
    bookingId: req.params.bookingId
  });
  // UC-007: a returned vehicle that needs charging is queued; run the Charging Scheduler so a free charger is used.
  // The return has already been saved, so a scheduler problem must not turn it into an error response.
  if (result.chargingQueued) {
    try { runScheduler(); }
    catch (error) { console.error('Charging Scheduler failed after a return:', error); }
  }
  res.json(result);
}));

router.post('/bookings/:bookingId/cancel', asyncRoute((req, res) => res.json({
  booking: cancelBooking({ user: req.user, bookingId: req.params.bookingId })
})));

export default router;