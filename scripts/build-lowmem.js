#!/usr/bin/env node
/**
 * Low-memory production build, for small servers where a full `tsc` run (about
 * 1.1 GB of heap, because it type-checks the whole Prisma client) is killed.
 *
 * Compiles src/ one file at a time with ts.transpileModule — no type checking,
 * so it needs a fraction of the memory. Type errors are caught locally with
 * `npm run typecheck` / `npm run build` before deploying. This is safe here
 * because the code has no decorators and no `const enum` (the two things that
 * need whole-program types to emit correctly).
 *
 * Writes to dist.tmp and only swaps it in for dist/ once every file compiled,
 * so a failed build never leaves the running app without dist/.
 */
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'src');
const outDir = path.join(root, 'dist');
const tmpDir = path.join(root, 'dist.tmp');
const oldDir = path.join(root, 'dist.old');

const configPath = path.join(root, 'tsconfig.json');
const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);
const compilerOptions = { ...options, noEmit: false, declaration: false, sourceMap: false, isolatedModules: true };

const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

rm(tmpDir);
let compiled = 0;
let copied = 0;
const failures = [];

for (const file of walk(srcDir)) {
  const rel = path.relative(srcDir, file);
  const isTs = file.endsWith('.ts') && !file.endsWith('.d.ts');
  const target = path.join(tmpDir, isTs ? rel.replace(/\.ts$/, '.js') : rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!isTs) {
    if (file.endsWith('.d.ts')) continue;
    fs.copyFileSync(file, target);
    copied++;
    continue;
  }
  const result = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions, fileName: file, reportDiagnostics: true });
  const errors = (result.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    failures.push(`${rel}: ${errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; ')}`);
    continue;
  }
  fs.writeFileSync(target, result.outputText);
  compiled++;
}

if (failures.length) {
  rm(tmpDir);
  console.error(`[build-lowmem] ${failures.length} file(s) failed to compile; dist/ left untouched:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
if (!fs.existsSync(path.join(tmpDir, 'server.js'))) {
  rm(tmpDir);
  console.error('[build-lowmem] dist.tmp/server.js missing; dist/ left untouched.');
  process.exit(1);
}

rm(oldDir);
if (fs.existsSync(outDir)) fs.renameSync(outDir, oldDir);
fs.renameSync(tmpDir, outDir);
rm(oldDir);
console.log(`[build-lowmem] Compiled ${compiled} files, copied ${copied} assets into dist/.`);
