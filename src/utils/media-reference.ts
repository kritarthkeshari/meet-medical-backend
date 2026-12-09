/** Public media only: unknown folders and signed links retain their legacy route. */
export const PUBLIC_MEDIA_FOLDERS = ['metadata-icons', 'lab_categories', 'lab_tests', 'pharmacy_categories', 'pharmacy_products', 'coupons', 'blog', 'care-team', 'services', 'service-sliders', 'speciality-pages', 'website'];
export const DOCNITY_CDN = 'https://dwp5n84g9htzk.cloudfront.net';
export const DOCNITY_S3 = 'https://docnity-s3-bucket.s3.ap-south-1.amazonaws.com';
const BUCKET = 'docnity-s3-bucket';

function publicKey(key: string): boolean {
  try {
    const decoded = decodeURIComponent(key).replace(/^\/+/, '');
    return !decoded.split('/').some(part => part === '.' || part === '..') &&
      !decoded.includes('\\') && PUBLIC_MEDIA_FOLDERS.includes(decoded.split('/')[0]);
  } catch { return false; }
}

export function resolveMediaReference(value: string, publicBase: string, legacyBase = DOCNITY_S3): string {
  const join = (base: string, key: string) => `${base.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`.replace(/ /g, '%20');
  if (/^(data|blob):/i.test(value)) return value;
  if (/^(https?:)?\/\//i.test(value)) {
    try {
      const url = new URL(value.startsWith('//') ? `https:${value}` : value);
      if (url.username || url.password) return value;
      const signed = [...url.searchParams.keys()].some(key => /^(x-amz-|x-goog-|signature$|expires$|policy$|key-pair-id$)/i.test(key));
      const virtual = new RegExp(`^${BUCKET}\\.s3(?:[.-][a-z0-9-]+)?\\.amazonaws\\.com$`);
      const pathStyle = /^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname);
      let key: string | null = virtual.test(url.hostname) ? url.pathname.slice(1) : null;
      if (pathStyle && url.pathname.startsWith(`/${BUCKET}/`)) key = url.pathname.slice(BUCKET.length + 2);
      // A signed link to a public folder expires (gallery previews last 15 min), so serve the key from the CDN unsigned.
      if (key && publicKey(key)) return join(publicBase, key) + (signed ? '' : url.search) + url.hash;
      // Other signed links (private folders, other hosts) are kept byte-for-byte.
      if (signed) return value;
    } catch { /* Keep an existing external URL rather than corrupting it. */ }
    return value.replace(/ /g, '%20');
  }
  return join(publicKey(value) ? publicBase : legacyBase, value);
}

const SIGNED = /[?&](?:x-amz-[^=]*|x-goog-[^=]*|signature|expires|policy|key-pair-id)=/i;

/**
 * Replaces expiring signed S3 links to public folders, anywhere in a string or
 * JSON value, with their stable CDN URL. Everything else is returned as is.
 */
export function stabilizeSignedMedia<T>(value: T, publicBase: string, legacyBase = DOCNITY_S3): T {
  if (typeof value === 'string') {
    return (SIGNED.test(value) && /^https?:\/\//i.test(value.trim())
      ? resolveMediaReference(value.trim(), publicBase, legacyBase)
      : value) as T;
  }
  if (Array.isArray(value)) return value.map((item) => stabilizeSignedMedia(item, publicBase, legacyBase)) as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stabilizeSignedMedia(v, publicBase, legacyBase)]),
    ) as T;
  }
  return value;
}
