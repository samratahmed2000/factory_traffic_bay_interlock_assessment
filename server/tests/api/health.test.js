import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import mongoose from 'mongoose';
import app from '../../src/app.js';
import { databaseStatusForState } from '../../src/config/mongo.js';

let server;

after(async () => {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

test('health endpoint reports application and disconnected database status', async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  const body = await response.json();

  assert.equal(response.status, mongoose.connection.readyState === 1 ? 200 : 503);
  assert.equal(body.data.application, 'running');
  assert.equal(body.data.database, databaseStatusForState(mongoose.connection.readyState));
  assert.equal(body.success, mongoose.connection.readyState === 1);
});

test('health endpoint returns healthy status when MongoDB is connected', async () => {
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;

  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.data.status, 'healthy');
    assert.equal(body.data.database, 'connected');
  } finally {
    mongoose.connection.readyState = previousReadyState;
  }
});

test('MongoDB ready states are mapped to clear health statuses', () => {
  assert.equal(databaseStatusForState(0), 'disconnected');
  assert.equal(databaseStatusForState(1), 'connected');
  assert.equal(databaseStatusForState(2), 'connecting');
  assert.equal(databaseStatusForState(3), 'disconnecting');
  assert.equal(databaseStatusForState(-1), 'unknown');
});

test('unknown routes use the centralized error response envelope', async () => {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/not-a-route`);
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.deepEqual(body, {
    success: false,
    data: null,
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found: GET /not-a-route',
    },
  });
});

