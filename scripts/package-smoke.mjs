import {
  mkdtempSync,
  rmSync,
  readFileSync,
  cpSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const artifact = `notion-memory-mcp-${version}`;
const tarballPath = resolve('artifacts', `${artifact}.tgz`);
const receiptPath = resolve('artifacts', `${artifact}.smoke.json`);
const pendingReceipt = `${receiptPath}.${randomUUID()}.tmp`;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

rmSync(receiptPath, { force: true });
const packed = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'pack:local'], {
  stdio: 'inherit',
});
if (packed.error) throw packed.error;
assert.equal(packed.status, 0, 'Building the package under test failed');

const manifest = JSON.parse(
  readFileSync(resolve('artifacts', `${artifact}.manifest.json`), 'utf8'),
);
const tarball = readFileSync(tarballPath);
const packageSha256 = sha256(tarball);
assert.equal(manifest.package, `${artifact}.tgz`);
assert.equal(
  manifest.packageSha256,
  packageSha256,
  'Package does not match its integrity manifest',
);
const directory = mkdtempSync(join(tmpdir(), 'memory-package-'));
try {
  const testTarball = join(directory, manifest.package);
  writeFileSync(testTarball, tarball);
  const installed = spawnSync(
    process.execPath,
    [
      process.env.npm_execpath,
      'install',
      '--prefix',
      directory,
      ...(process.env.PACK_SMOKE_OFFLINE === 'true' ? ['--offline'] : []),
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      testTarball,
    ],
    { cwd: directory, stdio: 'inherit' },
  );
  assert.equal(
    installed.status,
    0,
    'Package installation failed; check registry access or npm cache.',
  );
  const packageRoot = join(directory, 'node_modules/notion-memory-mcp');
  const { runtimePatch } = await import(pathToFileURL(join(packageRoot, 'dist/version.js')).href);
  assert.equal(runtimePatch, '20261123.1');
  for (const module of [
    'write/authority.js',
    'write/operator-recovery.js',
    'notion/raw-container.js',
  ])
    await import(pathToFileURL(join(packageRoot, 'dist', module)).href);
  for (const entry of ['write/coordinator-main.js', 'write/legacy-reconcile.js'])
    assert.ok(readFileSync(join(packageRoot, 'dist', entry)).length > 0);
  cpSync('test', join(packageRoot, 'test'), { recursive: true });
  const offline = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      '--test-timeout=30000',
      ...readdirSync(join(packageRoot, 'test'))
        .filter((p) => p.endsWith('.test.mjs'))
        .map((p) => 'test/' + p),
    ],
    { cwd: packageRoot, env: { PATH: process.env.PATH }, encoding: 'utf8' },
  );
  if (offline.error) throw offline.error;
  process.stdout.write(offline.stdout);
  process.stderr.write(offline.stderr);
  assert.equal(offline.status, 0, 'Installed tarball full offline suite failed');

  const child = spawn(process.execPath, [join(packageRoot, 'dist/index.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH },
  });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
  const lines = createInterface({ input: child.stdout });
  try {
    const reply = Promise.race([
      once(lines, 'line'),
      closed.then(([code, signal]) => {
        throw new Error(`Package exited before MCP initialization (${signal ?? code})`);
      }),
      new Promise((_, reject) => child.stdin.once('error', reject)),
    ]);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'installed-package-test', version: '1' },
        },
      }) + '\n',
    );
    const initialization = JSON.parse((await reply)[0]);
    assert.equal(initialization.jsonrpc, '2.0');
    assert.equal(initialization.id, 1);
    assert.equal(initialization.result?.serverInfo?.version, version);
    child.stdin.end();
    assert.equal((await closed)[0], 0, 'Package did not shut down cleanly after EOF');
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
    await closed.catch(() => {});
  }

  assert.equal(
    sha256(readFileSync(tarballPath)),
    packageSha256,
    'Package was replaced during smoke testing',
  );
  const receipt = {
    installedFromTarball: true,
    packageVersion: version,
    packageSha256,
    sourceCommit: manifest.sourceCommit,
    runtimePatch,
    offlineSuiteExitCode: offline.status,
    stdioHandshake: true,
    eofExitCode: 0,
    nodeVersion: process.version,
  };
  writeFileSync(pendingReceipt, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  renameSync(pendingReceipt, receiptPath);
  console.log('Installed tarball stdio handshake and EOF cleanup passed.');
} finally {
  rmSync(pendingReceipt, { force: true });
  rmSync(directory, { recursive: true, force: true });
}
