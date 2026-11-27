import { mkdtempSync, rmSync, readFileSync, cpSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const directory = mkdtempSync(join(tmpdir(), 'memory-package-'));
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
try {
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
      resolve(`artifacts/notion-memory-mcp-${version}.tgz`),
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
  process.stdout.write(offline.stdout);
  process.stderr.write(offline.stderr);
  assert.equal(offline.status, 0, 'Installed tarball full offline suite failed');
  writeFileSync(
    `artifacts/notion-memory-mcp-${version}.smoke.json`,
    JSON.stringify(
      {
        installedFromTarball: true,
        packageVersion: version,
        runtimePatch,
        offlineSuiteExitCode: offline.status,
        nodeVersion: process.version,
      },
      null,
      2,
    ) + '\n',
  );
  const child = spawn(
    process.execPath,
    [join(directory, 'node_modules/notion-memory-mcp/dist/index.js')],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } },
  );
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
  const lines = createInterface({ input: child.stdout });
  try {
    const reply = once(lines, 'line');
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
    assert.equal(JSON.parse((await reply)[0]).result.serverInfo.version, version);
    const exited = once(child, 'exit');
    child.stdin.end();
    assert.equal((await exited)[0], 0);
    console.log('Installed tarball stdio handshake and EOF cleanup passed.');
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
