import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// connection.mjs caches NOKTA_DATA_DIR on first use, so set it before import.
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-planner-mirror-'));
process.env.NOKTA_DATA_DIR = dataDir;

const { prepare, closeDb } = await import('../daemon/db/connection.mjs');
const { migrate } = await import('../daemon/db/schema.mjs');
const { SprintEngine } = await import('../daemon/lib/sprint-engine.mjs');

migrate();

const roots = [];

async function makeRoot(name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `nokta-mirror-${name}-`));
  roots.push(root);
  return root;
}

test('mirror stays in sync across item create, update and delete', async () => {
  const engine = new SprintEngine(await makeRoot('crud'));

  let parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, true, 'empty store starts in sync');

  const item = await engine.createItem({ type: 'task', title: 'Mirror sync' });
  parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, true, 'create is mirrored');
  assert.ok(parity.jsonCount >= 1);

  await engine.updateItem(item.id, { status: 'done', title: 'Mirror sync updated' });
  parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, true, 'update does not drift');
  const row = prepare('SELECT title, status FROM sprint_items WHERE id = ?').get(item.id);
  assert.equal(row.title, 'Mirror sync updated');
  assert.equal(row.status, 'done');

  await engine.deleteItem(item.id);
  parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, true, 'delete removes the mirror row');
  assert.ok(!parity.extra.includes(item.id));
});

test('reconcileMirror repairs missing and extra mirror rows', async () => {
  const root = await makeRoot('repair');
  const engine = new SprintEngine(root);
  const item = await engine.createItem({ type: 'task', title: 'Repair me' });

  // Simulate drift: a JSON item with no mirror row.
  prepare('DELETE FROM sprint_items WHERE id = ?').run(item.id);
  let parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, false);
  assert.ok(parity.missing.includes(item.id));

  let repaired = await engine.reconcileMirror();
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.inSync, true);

  // Simulate drift the other way: a mirror row with no JSON item.
  prepare('INSERT INTO sprint_items (id, project_root, type, title) VALUES (?, ?, ?, ?)').run(
    'NOK-EXTRA',
    root,
    'task',
    'stale row',
  );
  parity = await engine.checkMirrorParity();
  assert.equal(parity.inSync, false);
  assert.deepEqual(parity.extra, ['NOK-EXTRA']);

  repaired = await engine.reconcileMirror();
  assert.equal(repaired.inSync, true);
  assert.equal(prepare('SELECT id FROM sprint_items WHERE id = ?').get('NOK-EXTRA'), undefined);
});

after(async () => {
  closeDb();
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  await fs.rm(dataDir, { recursive: true, force: true });
});
