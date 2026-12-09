import { Router } from 'express';
import { Role } from '@prisma/client';
import { LocationsController } from './locations.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  coverageQuerySchema,
  createLocationSchema,
  locationIdSchema,
  serviceableQuerySchema,
  setServiceLocationsSchema,
  updateLocationSchema,
} from './locations.schema';

const router = Router();

// ── Admin ────────────────────────────────────────────────────────────────────
// Registered before the public '/:id'-shaped routes so Express does not treat
// 'admin' as a location id — same ordering caveat as labs.routes.ts.

router.get(
  '/admin',
  authenticate,
  restrictTo(Role.ADMIN),
  LocationsController.adminGetLocations
);

router.post(
  '/admin',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(createLocationSchema),
  LocationsController.createLocation
);

router.get(
  '/admin/service-link-counts',
  authenticate,
  restrictTo(Role.ADMIN),
  LocationsController.getServiceLinkCounts
);

router.get(
  '/admin/services/:serviceId',
  authenticate,
  restrictTo(Role.ADMIN),
  LocationsController.getServiceLocations
);

router.put(
  '/admin/services/:serviceId',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(setServiceLocationsSchema),
  LocationsController.setServiceLocations
);

router.get(
  '/admin/:id/services',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(locationIdSchema),
  LocationsController.getLocationServices
);

router.patch(
  '/admin/:id',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(updateLocationSchema),
  LocationsController.updateLocation
);

router.delete(
  '/admin/:id',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(locationIdSchema),
  LocationsController.deleteLocation
);

// ── Public ───────────────────────────────────────────────────────────────────

router.get('/serviceable', validate(serviceableQuerySchema), LocationsController.getServiceability);
router.get('/', validate(coverageQuerySchema), LocationsController.getLocations);

export default router;
