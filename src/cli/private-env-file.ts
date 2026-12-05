import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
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

export async function publishEnvFile(
  path: string,
  update: (prior: Buffer) => Buffer,
  preservePermissions = false,
  backupPath?: string,
): Promise<{ changed: boolean }> {
  path = resolve(path);
  const prior = await originalFile(path);
  const next = update(prior?.bytes ?? Buffer.alloc(0));
  if (
    prior?.bytes.equals(next) &&
    (preservePermissions || (process.platform !== 'win32' && (prior.info.mode & 0o777) === 0o600))
  )
    return { changed: false };
  const staged = path + '.bootstrap-' + randomUUID() + '.tmp';
  try {
    const handle = await stageFile(staged, prior && preservePermissions ? path : undefined);
    try {
      try {
        await handle.writeFile(next);
        if (prior && preservePermissions && process.platform !== 'win32') {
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
        // Linking the old inode preserves its owner and ACL from the first byte.
        // Exclusive creation also protects a backup made by a concurrent invocation.
        if (backupPath) await link(path, backupPath);
        try {
          await rename(staged, path);
        } catch (error) {
          if (backupPath) await unlink(backupPath);
          throw error;
        }
      } else await link(staged, path); // Publish the complete file only if the path is still absent.
    } finally {
      await unlink(staged).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
    }
  } catch {
    throw new Error(
      'Could not safely publish ' +
        basename(path) +
        (backupPath
          ? '. Check file permissions and that this filesystem supports hard-link backups.'
          : '. Check the file permissions and retry.'),
    );
  }
  return { changed: true };
}
