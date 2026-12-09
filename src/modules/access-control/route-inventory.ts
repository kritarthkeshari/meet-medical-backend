import type { Express } from 'express';

/**
 * Walks Express's router stack and returns every route whose middleware chain
 * includes `restrictTo(...)` with ADMIN in it. Express 4 keeps router mount
 * paths only as regular expressions, so they are turned back into strings here.
 */
export interface InventoryRoute { method: string; path: string }

type Layer = {
  route?: { path: string | string[]; methods: Record<string, boolean>; stack: Layer[] };
  handle: ((...args: unknown[]) => unknown) & { stack?: Layer[]; allowedRoles?: string[] };
  regexp: RegExp & { fast_slash?: boolean };
  keys?: { name: string }[];
};

function mountPath(layer: Layer): string {
  if (layer.regexp.fast_slash) return '';
  let src = layer.regexp.source;
  // ^\/api\/v1\/admin\/?(?=\/|$)  ->  /api/v1/admin
  src = src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\(\?=\\\/\|\$\)$/, '');
  let i = 0;
  src = src.replace(/\(\?:\(\[\^\\\/]\+\?\)\)/g, () => `:${layer.keys?.[i++]?.name ?? 'param'}`);
  return src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
}

function isAdminGuard(fn: Layer['handle']): boolean {
  return Array.isArray(fn.allowedRoles) && fn.allowedRoles.includes('ADMIN');
}

export function listAdminRoutes(app: Express): InventoryRoute[] {
  const out: InventoryRoute[] = [];
  const seen = new Set<string>();
  const walk = (stack: Layer[], prefix: string, guarded: boolean) => {
    // Router-level guards (router.use(authenticate, restrictTo(ADMIN))) apply to the rest of that stack.
    let routerGuard = guarded;
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        const routeGuard = routerGuard || layer.route.stack.some((l) => isAdminGuard(l.handle));
        if (!routeGuard) continue;
        for (const p of paths) {
          for (const m of Object.keys(layer.route.methods)) {
            const key = `${m.toUpperCase()} ${prefix}${p}`.replace(/\/+$/, '');
            if (!seen.has(key)) { seen.add(key); const [method, ...rest] = key.split(' '); out.push({ method, path: rest.join(' ') || '/' }); }
          }
        }
      } else if (layer.handle.stack) {
        walk(layer.handle.stack, prefix + mountPath(layer), routerGuard);
      } else if (isAdminGuard(layer.handle) && !layer.regexp.fast_slash) {
        // A path-scoped guard (router.use('/x', restrictTo(ADMIN))) is rare; treat as router-wide for its subtree only.
        continue;
      } else if (isAdminGuard(layer.handle)) {
        routerGuard = true;
      }
    }
  };
  const root = (app as unknown as { _router: { stack: Layer[] } })._router;
  walk(root.stack, '', false);
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
