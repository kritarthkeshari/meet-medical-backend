import { BadRequestError, ForbiddenError } from '../../utils/errors';

type Headers = Record<string, string | string[] | undefined>;

export function portalDenied(): ForbiddenError & { code: string } {
  return Object.assign(new ForbiddenError('Your account cannot sign in to this portal. Use the login URL assigned to your role.'), { code: 'PORTAL_ACCESS_DENIED' });
}

/** Only exact hostnames: URLs, ports, wildcards and lookalike suffixes are rejected. */
export function normalizePortalHostname(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase();
  if (host === 'localhost' && process.env.NODE_ENV !== 'production') return host;
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ? host : null;
}

/** Browser Origin takes precedence; a client header cannot override it.
 * Next's server-side session verification supplies the actual incoming Host.
 * Neither header is itself authority: every use is checked against the signed
 * token's portal and the role's current database assignment.
 */
export function requestPortal(headers: Headers): string | null {
  if (headers.origin !== undefined) {
    if (typeof headers.origin !== 'string') return null;
    try {
      const url = new URL(headers.origin);
      if (url.origin !== headers.origin || !['https:', 'http:'].includes(url.protocol)) return null;
      if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname))) return null;
      const host = normalizePortalHostname(url.hostname);
      if (headers['x-admin-portal-host'] !== undefined && headers['x-admin-portal-host'] !== host) return null;
      return host;
    } catch { return null; }
  }
  return normalizePortalHostname(headers['x-admin-portal-host']);
}

export function assertTeamPortal(role: { loginDomains?: string[]; permissions?: unknown } | null | undefined, headers: Headers, tokenPortal?: unknown): string {
  const portal = requestPortal(headers);
  if (!portal || !role?.loginDomains?.includes(portal) ||
      !Object.values(role.permissions ?? {}).some((v) => v === 'READ' || v === 'WRITE') ||
      (tokenPortal !== undefined && tokenPortal !== portal)) throw portalDenied();
  return portal;
}

export function newPortalHostname(input: string): string {
  const base = normalizePortalHostname(process.env.ADMIN_PORTAL_BASE_DOMAIN || 'docnity.in');
  if (!base || base === 'localhost') throw new BadRequestError('The admin portal base domain is not configured correctly.');
  const name = input.trim().toLowerCase();
  const prefix = name.endsWith(`.${base}`) ? name.slice(0, -(base.length + 1)) : name;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(prefix) ||
      ['www', 'care', 'api', 'app', 'mail', 'smtp', 'ftp', 'cdn', 'assets', 'autodiscover', 'autoconfig'].includes(prefix)) {
    throw new BadRequestError(`Enter an available admin subdomain under ${base}, such as editor.${base}.`);
  }
  const hostname = normalizePortalHostname(`${prefix}.${base}`);
  if (!hostname) throw new BadRequestError("The subdomain is too long.");
  return hostname;
}
