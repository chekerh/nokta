import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-provider-config-'));
process.env.NOKTA_DATA_DIR = dataDir;
process.env.OLLAMA_HOST = 'http://127.0.0.1:43210';

const { ProviderManager } = await import('../daemon/lib/provider-manager.mjs');
const { closeDb } = await import('../daemon/db/connection.mjs');

test.after(() => closeDb());

test('initDefaults honours OLLAMA_HOST when no persisted base URL exists', async () => {
  const pm = new ProviderManager({ log: { info() {}, warn() {}, error() {} } });
  await pm.initDefaults();
  assert.equal(pm.get('ollama').baseUrl, 'http://127.0.0.1:43210');
});
