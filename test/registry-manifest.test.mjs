import assert from 'node:assert/strict';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import manifest from '../server.json' with { type: 'json' };

test('registry discovery advertises the configured HTTP daemon while the npm package is private', () => {
  assert.equal(manifest.name, pkg.mcpName);
  assert.equal(manifest.version, pkg.version);
  assert.ok(pkg.files.includes('server.json'));
  if (pkg.private) assert.equal(manifest.packages, undefined);
  assert.ok(
    manifest.remotes.some(
      (remote) =>
        remote.type === 'streamable-http' &&
        remote.url === 'https://{host}/mcp' &&
        remote.variables.host.isRequired,
    ),
  );
});
