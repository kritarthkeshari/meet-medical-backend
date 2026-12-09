import { z } from 'zod';
import { BadRequestError } from '../../utils/errors';

export const ratingConfigSchema = z.object({
  dummyEnabled: z.boolean().default(false),
  dummyAverage: z.number().finite().min(1).max(5).default(4.8),
  dummyCount: z.number().int().min(1).max(2147483647).default(100),
  overrideEnabled: z.boolean().default(false),
  overrideAverage: z.number().finite().min(1).max(5).default(4.8),
}).strict();

/** Only used by authenticated admin writes. Genuine aggregates are never editable. */
export function readServicePresentation(body: Record<string, unknown>) {
  const parsed = z.object({
    ratingConfig: ratingConfigSchema.optional(),
    eta: z.string().trim().max(60).nullable().optional(),
  }).safeParse(body);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(i => i.message).join('; '));
  return { ...parsed.data, ...(parsed.data.eta !== undefined ? { eta: parsed.data.eta || null } : {}) };
}

export function servicePresentation(service: { rating: number; reviewCount?: number; ratingConfig?: unknown }) {
  const config = ratingConfigSchema.safeParse(service.ratingConfig);
  const c = config.success ? config.data : null;
  const realRating = Math.round(service.rating * 100) / 100;
  const ratingSource = c?.dummyEnabled ? 'DUMMY' : c?.overrideEnabled ? 'ADMIN_OVERRIDE' : 'REAL';
  return {
    realRating,
    realReviewCount: service.reviewCount ?? 0,
    rating: ratingSource === 'DUMMY' ? c!.dummyAverage : ratingSource === 'ADMIN_OVERRIDE' ? c!.overrideAverage : realRating,
    reviewCount: ratingSource === 'DUMMY' ? c!.dummyCount : service.reviewCount ?? 0,
    ratingSource,
  };
}
