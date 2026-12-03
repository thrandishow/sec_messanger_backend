/// <reference types="node" />
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

// Import in a fresh process, just as each black-box test does. No binaries are launched.
function selected(overrides: NodeJS.ProcessEnv) {
  const env = { ...process.env };
  for (const key of ['CARGO_TARGET_DIR', 'API_BINARY', 'BROKER_BINARY']) delete env[key];
  const helper = new URL('./helpers.ts', import.meta.url).href;
  const script = `import {apiBinary,brokerBinary} from ${JSON.stringify(helper)}; console.log(JSON.stringify([apiBinary,brokerBinary]));`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, ...overrides }, encoding: 'utf8',
  }));
}

test('black-box tests select the Cargo build output, not stale binaries in the crate directories', () => {
  const target = 'synthetic-shared-target';
  const exe = (name: string) => `shifr-${name}${process.platform === 'win32' ? '.exe' : ''}`;
  const api = resolve(target, 'debug', exe('api')), broker = resolve(target, 'debug', exe('broker'));
  assert.deepEqual(selected({ CARGO_TARGET_DIR: target }), [api, broker]);
  assert.deepEqual(selected({ CARGO_TARGET_DIR: resolve(target), API_BINARY: 'pinned-api' }), [resolve('pinned-api'), broker]);
  assert.deepEqual(selected({ CARGO_TARGET_DIR: target, BROKER_BINARY: 'pinned-broker' }), [api, resolve('pinned-broker')]);
  assert.deepEqual(selected({}), [resolve('api/target/debug', exe('api')), resolve('broker/target/debug', exe('broker'))]);
});
