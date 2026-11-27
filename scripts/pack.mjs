import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdtempSync,
  cpSync,
  chmodSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const run = (args, cwd) => {
  const r = spawnSync(args[0], args.slice(1), { encoding: 'utf8', ...(cwd ? { cwd } : {}) });
  if (r.status !== 0) throw new Error(`Release command failed: ${args[0]} (${r.status})`);
  return r.stdout.trim();
};
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    .sort();
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const sourceCommit = run(['git', 'rev-parse', 'HEAD']);
if (run(['git', 'status', '--porcelain']))
  throw new Error('Commit the complete reviewed source before making a release package.');
mkdirSync('artifacts', { recursive: true });
// Normalize archive modes independently of checkout umask; never chmod source files.
const staging = mkdtempSync(join(tmpdir(), 'memory-pack-'));
let packed;
try {
  for (const name of [
    'package.json',
    'README.md',
    'LICENSE',
    'CHANGELOG.md',
    '.env.example',
    'docs',
    'dist',
  ])
    cpSync(name, join(staging, name), { recursive: true });
  for (const path of walk(staging)) chmodSync(path, 0o644);
  packed = JSON.parse(
    run(
      [
        process.execPath,
        process.env.npm_execpath,
        'pack',
        '--json',
        '--ignore-scripts',
        '--pack-destination',
        resolve('artifacts'),
      ],
      staging,
    ),
  )[0];
} finally {
  rmSync(staging, { recursive: true, force: true });
}
const tar = join('artifacts', packed.filename),
  { runtimePatch } = await import('../dist/version.js');
const manifest = {
  packageVersion: version,
  runtimePatch,
  sourceCommit,
  sourceDirty: false,
  nodeVersion: process.version,
  package: packed.filename,
  packageSha256: hash(tar),
  files: packed.files.map((f) => f.path).sort(),
  dist: Object.fromEntries(walk('dist').map((p) => [p.slice(5), hash(p)])),
  distTreeSha256: createHash('sha256')
    .update(JSON.stringify(walk('dist').map((p) => [p.slice(5), hash(p)])))
    .digest('hex'),
  archiveModesNormalized: true,
  protocol: 1,
  toolCount: 7,
  rawEncoding: 'raw-markdown-v2',
  schemaVersion: 1,
  boundary:
    'Core package only; protected host adapters, Node binary, credentials and original journals are separate assets. No credentials or journals included.',
};
writeFileSync(
  join('artifacts', `notion-memory-mcp-${version}.manifest.json`),
  JSON.stringify(manifest, null, 2) + '\n',
);
console.log(
  JSON.stringify({
    sourceCommit,
    version,
    runtimePatch,
    packageSha256: manifest.packageSha256,
    compiledFiles: Object.keys(manifest.dist).length,
  }),
);
