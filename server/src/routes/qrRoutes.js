import { Router } from 'express';
import { asyncRoute, requireLogin, requireRoles } from '../middleware/requestContext.js';
import { listHubQrCodes } from '../services/qrService.js';
import { HttpError } from '../services/commonService.js';

// The QR codes to print and stick on the vehicles, slots and chargers of a Hub (Operators and Admins).
const router = Router();
router.use(requireLogin);

router.get('/codes', requireRoles('Operator', 'Admin'), asyncRoute((req, res) => {
  const hubId = req.query.hubId;
  if (typeof hubId !== 'string' || !hubId) throw new HttpError(400, 'Choose a Hub (hubId).');
  res.json(listHubQrCodes(hubId));
}));

export default router;
