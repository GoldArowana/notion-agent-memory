import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from '#runtime/config';

const names = ['NOTION_DATA_SOURCE_ID', 'KB_EXTRA_DATA_SOURCE_IDS'] as const;
export type BootstrapEnv = Record<(typeof names)[number], string>;

function updated(prior: Buffer, ids: BootstrapEnv) {
  const bom = prior.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\ufeff' : '';
  const text = new TextDecoder('utf-8', { fatal: true }).decode(prior);
  if (text.includes('\0')) throw new Error('Expected a UTF-8 text environment file');
  const seen = new Set<string>();
  let result = text.replace(/[^\r\n]+/g, (line) => {
    if (/^\s*(?:#|$)/.test(line)) return line;
    // Preserve the assignment prefix, value quotes and trailing comment.
    const m =
      /^([ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*)(?:(["'`]).*?\3|[^"'`#]*?)([ \t]*(?:#.*)?)$/.exec(
        line,
      );
    if (!m) throw new Error('Unsupported or multiline .env assignment. Use single-line values.');
    const key = names.find((k) => k === m[2]);
    if (!key) return line;
    seen.add(key);
    const quote = m[3] ?? '';
    return m[1] + quote + ids[key] + quote + m[4];
  });
  const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  for (const name of names) {
    if (seen.has(name)) continue;
    if (result && !/[\r\n]$/.test(result)) result += newline;
    result += name + '=' + ids[name] + newline;
  }
  return Buffer.from(bom + result);
}

async function originalFile(path: string) {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1)
    throw new Error('Expected a regular environment file with a single link');
  const file = await open(path, 'r');
  try {
    const current = await file.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1)
      throw new Error('Environment file changed while opening it');
    return { info: current, bytes: await file.readFile() };
  } finally {
    await file.close();
  }
}

async function stageFile(path: string, original: string | undefined) {
  if (process.platform !== 'win32') return open(path, 'wx', 0o600);
  // CreateNew supplies the DACL at creation, before another process can open the file.
  const script = `
    $ErrorActionPreference='Stop'
    $s=[Security.AccessControl.AccessControlSections]'Access,Owner,Group'
    if ($env:BOOT_ORIGINAL) { $acl=[IO.File]::GetAccessControl($env:BOOT_ORIGINAL,$s) }
    else {
      $acl=[Security.AccessControl.FileSecurity]::new()
      $acl.SetAccessRuleProtection($true,$false)
      $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
    }
    [IO.FileStream]::new($env:BOOT_STAGE,'CreateNew','Write','None',4096,'None',$acl).Dispose()
    try {
      if ($env:BOOT_ORIGINAL) {
        $expected=$acl.GetSecurityDescriptorSddlForm($s)
        if ([IO.File]::GetAccessControl($env:BOOT_STAGE,$s).GetSecurityDescriptorSddlForm($s) -cne $expected) {
          $acl.SetSecurityDescriptorSddlForm($expected,[Security.AccessControl.AccessControlSections]::Access)
          [IO.File]::SetAccessControl($env:BOOT_STAGE,$acl)
          if ([IO.File]::GetAccessControl($env:BOOT_STAGE,$s).GetSecurityDescriptorSddlForm($s) -cne $expected) { throw 'ACL mismatch' }
        }
      }
    } catch { [IO.File]::Delete($env:BOOT_STAGE); throw }
  `;
  const root = process.env.SystemRoot!;
  await promisify(execFile)(
    join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      env: { SystemRoot: root, BOOT_STAGE: path, BOOT_ORIGINAL: original ?? '' },
    },
  );
  return open(path, 'r+').catch(async (e) => {
    await unlink(path);
    throw e;
  });
}

export async function writeBootstrapEnv(
  path: string,
  ids: BootstrapEnv,
): Promise<{ changed: boolean }> {
  if (names.some((k) => typeof ids[k] !== 'string' || /[\r\n\0]/.test(ids[k])))
    throw new Error('Invalid bootstrap data source assignment');
  loadConfig({ NOTION_TOKEN: 'validation-only', ...ids });
  path = resolve(path);
  const prior = await originalFile(path);
  const next = updated(prior?.bytes ?? Buffer.alloc(0), ids);
  if (prior?.bytes.equals(next)) return { changed: false };
  const staged = path + '.bootstrap-' + randomUUID() + '.tmp';
  try {
    const handle = await stageFile(staged, prior ? path : undefined);
    try {
      try {
        await handle.writeFile(next);
        if (prior && process.platform !== 'win32') {
          const owner = await handle.stat();
          if (owner.uid !== prior.info.uid || owner.gid !== prior.info.gid)
            await handle.chown(prior.info.uid, prior.info.gid);
          await handle.chmod(prior.info.mode & 0o7777);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (prior) {
        const check = await originalFile(path);
        if (
          !check ||
          check.info.ino !== prior.info.ino ||
          check.info.dev !== prior.info.dev ||
          check.info.ctimeMs !== prior.info.ctimeMs ||
          !check.bytes.equals(prior.bytes)
        )
          throw new Error('Environment file changed before replacement');
        await rename(staged, path);
      } else await link(staged, path); // Publish the complete file only if the path is still absent.
    } finally {
      await unlink(staged).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
    }
  } catch {
    throw new Error(
      'Could not safely publish .env. Apply the two displayed data source settings manually.',
    );
  }
  return { changed: true };
}
