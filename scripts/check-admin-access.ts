/**
 * Fails if any ADMIN-reachable endpoint has no access-control rule.
 * Every admin route must be mapped to a module in
 * src/modules/access-control/modules.ts (API_RULES) or be listed as
 * administrator-only (ADMIN_ONLY_PATTERNS); DELETE routes are always admin-only.
 *
 *   npm run test:admin-access          (add --list to print the full inventory)
 */
import app from '../src/app';
import { listAdminRoutes } from '../src/modules/access-control/route-inventory';
import { ADMIN_ONLY_PATTERNS, findRule } from '../src/modules/access-control/modules';

const routes = listAdminRoutes(app);
const rows = routes.map((r) => {
  const rule = r.method === 'DELETE' ? null : findRule(r.method, r.path);
  const adminOnly = r.method === 'DELETE' || ADMIN_ONLY_PATTERNS.some((p) => p.test(r.path));
  return { ...r, where: rule ? rule.modules.join('|') : adminOnly ? 'ADMIN ONLY' : 'UNMAPPED' };
});
if (process.argv.includes('--list')) for (const r of rows) console.log(`${r.method.padEnd(6)} ${r.path}  →  ${r.where}`);
const unmapped = rows.filter((r) => r.where === 'UNMAPPED');
console.log(`${routes.length} admin endpoints: ${rows.filter((r) => r.where === 'ADMIN ONLY').length} administrator-only, ${unmapped.length} unmapped.`);
for (const r of unmapped) console.log(`  UNMAPPED ${r.method} ${r.path}`);
process.exit(routes.length > 300 && !unmapped.length ? 0 : 1);
