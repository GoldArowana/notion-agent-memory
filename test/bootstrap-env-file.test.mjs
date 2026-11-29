import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, writeFile, readdir, stat, link, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { writeBootstrapEnv } from '../scripts/bootstrap-env-file.ts';

const ids = {
  NOTION_DATA_SOURCE_ID: '00000000-0000-4000-8000-000000000010',
  KB_EXTRA_DATA_SOURCE_IDS: 'notes=00000000-0000-4000-8000-000000000011',
};
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-env-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { dir, path: join(dir, '.env') };
}

// Give the source a protected ACL different from its parent, including an explicit SYSTEM
// read ACE. A replacement that inherits the directory ACL or hardcodes owner-only must fail.
function windowsAcl(path, customize = false) {
  const script = [
    "$ErrorActionPreference='Stop'",
    ...(customize
      ? [
          '$acl=[Security.AccessControl.FileSecurity]::new()',
          '$acl.SetAccessRuleProtection($true,$false)',
          '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User',
          '$system=[Security.Principal.SecurityIdentifier]::new("S-1-5-18")',
          '$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,"FullControl","Allow"))',
          '$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($system,"Read","Allow"))',
          '[IO.File]::SetAccessControl($env:BOOTSTRAP_TEST_FILE,$acl)',
        ]
      : []),
    '[IO.File]::GetAccessControl($env:BOOTSTRAP_TEST_FILE).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)',
  ].join(';');
  return execFileSync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, BOOTSTRAP_TEST_FILE: path },
    },
  ).trim();
}

test('update atomically replaces the source, preserves permissions and changes only source assignments', async (t) => {
  const { dir, path } = await fixture(t);
  const prior =
    '\ufeff# 配置\r\nexport NOTION_DATA_SOURCE_ID = "old"  # first\r\nFAKE_SECRET="fixture # value" # keep\nNOTION_DATA_SOURCE_ID=duplicate';
  await writeFile(path, prior, { mode: 0o640 });
  const before = await stat(path);
  const acl = process.platform === 'win32' ? windowsAcl(path, true) : null;
  assert.deepEqual(await writeBootstrapEnv(path, ids), { changed: true });
  const expected =
    prior
      .replace('"old"', '"' + ids.NOTION_DATA_SOURCE_ID + '"')
      .replace('=duplicate', '=' + ids.NOTION_DATA_SOURCE_ID) +
    '\r\nKB_EXTRA_DATA_SOURCE_IDS=' +
    ids.KB_EXTRA_DATA_SOURCE_IDS +
    '\r\n';
  assert.equal(await readFile(path, 'utf8'), expected);
  const after = await stat(path);
  assert.equal(after.mode, before.mode);
  assert.notEqual(after.ino, before.ino);
  if (acl !== null) assert.equal(windowsAcl(path), acl);
  assert.deepEqual(await writeBootstrapEnv(path, ids), { changed: false });
  assert.deepEqual(await readdir(dir), ['.env']);
});

test('failed atomic replacement keeps the original bytes and removes the protected temporary file', async (t) => {
  const { dir, path } = await fixture(t);
  const prior = 'FAKE_SECRET=fixture-only\r\nNOTION_DATA_SOURCE_ID=old\r\n';
  await writeFile(path, prior, { mode: 0o640 });
  const before = await stat(path);
  const acl = process.platform === 'win32' ? windowsAcl(path, true) : null;
  let protectedBeforeWrite = false;
  const realOpen = fs.open;
  const opening = t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await realOpen(name, ...args);
    if (name.startsWith(path + '.bootstrap-')) {
      const write = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', async (...data) => {
        assert.equal((await handle.stat()).size, 0);
        if (acl !== null) assert.equal(windowsAcl(name), acl);
        else assert.equal((await handle.stat()).mode & ~before.mode & 0o777, 0);
        protectedBeforeWrite = true;
        return write(...data);
      });
    }
    return handle;
  });
  let intercepted = false;
  const renaming = t.mock.method(fs, 'rename', async (staged, destination) => {
    assert.equal(destination, path);
    assert.equal(dirname(staged), dir);
    assert.match(basename(staged), /^\.env\.bootstrap-[\da-f-]+\.tmp$/i);
    assert.deepEqual(
      { ...parseEnv(await readFile(staged, 'utf8')) },
      { FAKE_SECRET: 'fixture-only', ...ids },
    );
    if (acl !== null) assert.equal(windowsAcl(staged), acl);
    else assert.equal((await stat(staged)).mode, before.mode);
    intercepted = true;
    throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(writeBootstrapEnv(path, ids), /Could not safely publish \.env/);
  } finally {
    opening.mock.restore();
    renaming.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(protectedBeforeWrite);
  assert.ok(intercepted);
  assert.equal(await readFile(path, 'utf8'), prior);
  assert.equal((await stat(path)).ino, before.ino);
  assert.deepEqual(await readdir(dir), ['.env']);
});
test('a competing new file wins without being overwritten', async (t) => {
  const { dir, path } = await fixture(t);
  const competing = 'SET_BY_ANOTHER_PROCESS=1\n';
  const realLink = fs.link;
  const publishing = t.mock.method(fs, 'link', async (staged, destination) => {
    await writeFile(destination, competing, { flag: 'wx' });
    return realLink(staged, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(writeBootstrapEnv(path, ids));
    assert.equal(publishing.mock.callCount(), 1);
  } finally {
    publishing.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(path, 'utf8'), competing);
  assert.deepEqual(await readdir(dir), ['.env']);
});

test('new file contains only the two public settings; unsupported input is rejected before a change', async (t) => {
  const { dir, path } = await fixture(t);
  assert.deepEqual(await writeBootstrapEnv(path, ids), { changed: true });
  assert.deepEqual({ ...parseEnv(await readFile(path, 'utf8')) }, ids);
  for (const original of [
    Buffer.from('KEY="fixture-secret\nNOTION_DATA_SOURCE_ID=embedded"'),
    Buffer.from([0xff, 0xfe, 0x41, 0]),
  ]) {
    await writeFile(path, original);
    await assert.rejects(
      writeBootstrapEnv(path, ids),
      (e) => !e.message.includes('fixture-secret'),
    );
    assert.deepEqual(await readFile(path), original);
  }
  await assert.rejects(writeBootstrapEnv(path, { ...ids, KB_EXTRA_DATA_SOURCE_IDS: 'bad\nKEY=x' }));
  const alias = join(dir, 'alias');
  await link(path, alias);
  await assert.rejects(writeBootstrapEnv(path, ids), /single link/);
  assert.deepEqual((await readdir(dir)).sort(), ['.env', 'alias']);
});
