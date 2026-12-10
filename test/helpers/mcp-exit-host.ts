/**
 * Test host used to verify that the provider reclaims extension child processes when the
 * host Node process exits without calling `provider.close()`.
 *
 * Usage: node --import tsx test/helpers/mcp-exit-host.ts <rootDir>
 * Prints the extension child pid to stdout, then calls `process.exit(0)`.
 */
import process from 'node:process';
import { createProviderFixture, qualified } from './mcp-fixture.js';

const rootDir = process.argv[2];
if (rootDir === undefined || rootDir.length === 0) {
  process.stderr.write('usage: mcp-exit-host.ts <rootDir>\n');
  process.exit(2);
}

const fixture = await createProviderFixture({
  rootDir,
  serverArgs: ['--ignore-shutdown'],
  shutdownGraceMs: 50,
});

const output = await fixture.provider.call(
  qualified('echo'),
  { text: 'host-exit' },
  fixture.callContext,
);
const pid = fixture.provider.getStatus().pid;

if (!output.ok || pid === null) {
  process.stderr.write(`host setup failed: ${JSON.stringify({ output, pid })}\n`);
  process.exit(1);
}

process.stdout.write(`${pid}\n`, () => {
  // Exit abruptly: no provider.close(), so only the provider's exit hook can reclaim the child.
  process.exit(0);
});
