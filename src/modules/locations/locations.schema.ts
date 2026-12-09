import { z } from 'zod';
import { MAX_RADIUS_KM, MIN_RADIUS_KM } from './serviceability.config';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const radius = z.number().min(MIN_RADIUS_KM).max(MAX_RADIUS_KM);

/** Query params arrive as strings; coerce before validating. */
const coord = (schema: z.ZodNumber) => z.coerce.number().pipe(schema);

export const createLocationSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, 'Location name is required'),
    city: z.string().trim().min(1, 'City is required'),
    state: z.string().trim().optional(),
    pincode: z.string().trim().optional(),
    centerLat: lat,
    centerLng: lng,
    radiusKm: radius.default(15),
    isActive: z.boolean().default(true),
  }),
});

export const updateLocationSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid location ID') }),
  body: z
    .object({
      name: z.string().trim().min(1).optional(),
      city: z.string().trim().min(1).optional(),
      state: z.string().trim().nullable().optional(),
      pincode: z.string().trim().nullable().optional(),
      centerLat: lat.optional(),
      centerLng: lng.optional(),
      radiusKm: radius.optional(),
      isActive: z.boolean().optional(),
    })
    .refine((b) => Object.keys(b).length > 0, 'No fields to update'),
});

export const locationIdSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid location ID') }),
});

/**
 * Replace-set: the admin service form submits its entire location selection at
 * once, mirroring how the nursing service form already submits carePlans.
 */
export const setServiceLocationsSchema = z.object({
  params: z.object({ serviceId: z.string().uuid('Invalid service ID') }),
  body: z.object({
    locations: z
      .array(
        z.object({
          locationId: z.string().uuid('Invalid location ID'),
          radiusKm: radius.nullable().optional(),
        })
      )
      .max(500),
  }),
});

export const coverageQuerySchema = z.object({
  query: z.object({
    lat: coord(lat).optional(),
    lng: coord(lng).optional(),
    includeInactive: z.coerce.boolean().optional(),
  }),
});

export const serviceableQuerySchema = z.object({
  query: z.object({
    lat: coord(lat),
    lng: coord(lng),
    nursingServiceId: z.string().uuid('Invalid service ID').optional(),
  }),
});

/** GET /admin/locations/export — mirrors the admin list's search and status filter. */
export const exportLocationsSchema = z.object({
  query: z.object({
    search: z.string().trim().max(200).optional(),
    status: z.enum(['all', 'active', 'inactive', 'no-services']).optional(),
  }),
});

/**
 * POST /admin/locations/import — the raw CSV text plus dryRun. dryRun defaults
 * to true so a client that forgets the flag only ever gets a preview.
 * The row ceiling (MAX_IMPORT_ROWS) is enforced while parsing.
 */
export const importLocationsSchema = z.object({
  body: z.object({
    csv: z.string().min(1, 'CSV file is empty').max(2_000_000, 'CSV file is too large (max 2 MB)'),
    dryRun: z.boolean().default(true),
  }),
});
