import { z } from 'zod';

export const liveLocationSchema = z.object({
  body: z.object({
    lat: z.number({ required_error: 'Latitude is required', invalid_type_error: 'Latitude must be a number' }),
    lng: z.number({ required_error: 'Longitude is required', invalid_type_error: 'Longitude must be a number' }),
    heading: z.number().optional(),
    speed: z.number().optional(),
    accuracy: z.number().optional(),
  }),
});
