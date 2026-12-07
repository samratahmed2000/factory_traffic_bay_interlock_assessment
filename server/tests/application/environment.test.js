import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverDirectory = fileURLToPath(new URL('../../', import.meta.url));

test('missing MONGODB_URI fails with a clear configuration error', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import('./src/config/env.js')"],
    {
      cwd: serverDirectory,
      encoding: 'utf8',
      env: {
        ...process.env,
        MONGODB_URI: '',
        NODE_ENV: 'test',
        PORT: '3000',
      },
    },
  );
  const output = `${result.stdout}${result.stderr}`;

  assert.notEqual(result.status, 0);
  assert.match(output, /Invalid environment configuration/);
  assert.match(output, /MONGODB_URI is required/);
});

test('replica-set seed-list MongoDB URIs pass environment validation', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import('./src/config/env.js')"],
    {
      cwd: serverDirectory,
      encoding: 'utf8',
      env: {
        ...process.env,
        MONGODB_URI: 'mongodb://dbuser:dbpass@mongo-00.example.net:27017,mongo-01.example.net:27017,mongo-02.example.net:27017/?ssl=true&replicaSet=cluster-rs&authSource=admin',
        NODE_ENV: 'test',
        PORT: '3000',
      },
    },
  );
  const output = `${result.stdout}${result.stderr}`;

  assert.equal(result.status, 0, output);
});
