import assert from 'node:assert/strict';
import { test } from 'node:test';
import createGracefulShutdown from '../../src/utils/gracefulShutdown.js';

test('graceful shutdown closes HTTP before MongoDB and is idempotent', async () => {
  let closeServer;
  let disconnectCount = 0;
  const server = {
    close(callback) {
      closeServer = callback;
    },
  };
  const shutdown = createGracefulShutdown(server, async () => {
    disconnectCount += 1;
  });

  const shutdownPromise = shutdown('SIGTERM');
  assert.equal(disconnectCount, 0);
  assert.equal(shutdown('SIGINT'), shutdownPromise);

  closeServer();
  await shutdownPromise;

  assert.equal(disconnectCount, 1);
});
