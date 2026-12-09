import { BadRequestError } from '../../utils/errors';

/** Ordered gallery. Its first image is also the cover for older clients. */
export function readServiceImages(images: unknown, iconUrl?: unknown): { images: string[]; iconUrl: string | null } | undefined {
  if (images === undefined && iconUrl === undefined) return undefined;
  if (images !== undefined && (!Array.isArray(images) || images.some((image) => typeof image !== 'string'))) {
    throw new BadRequestError('Service images must be an array of image references.');
  }
  if (images === undefined && iconUrl != null && typeof iconUrl !== 'string') {
    throw new BadRequestError('Service cover must be an image reference.');
  }
  const gallery = [...new Set((images === undefined ? [iconUrl] : images as string[])
    .filter((image): image is string => typeof image === 'string')
    .map((image) => image.trim()).filter(Boolean))];
  return { images: gallery, iconUrl: gallery[0] ?? null };
}
