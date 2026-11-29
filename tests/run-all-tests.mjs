import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Suite-level guard: every test must keep its state in a throwaway directory.
// Snapshot the repo's real .nokta store around the whole run and fail if any
// test creates, deletes, or mutates a file there.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_DIR = path.join(ROOT, '.nokta');
const TESTS_DIR = path.join(ROOT, 'tests');

function snapshotStore(dir) {
  const snapshot = new Map();
  if (!fs.existsSync(dir)) return snapshot;

  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(ROOT, full);
        const hash = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        snapshot.set(rel, hash);
      }
    }
  };

  walk(dir);
  return snapshot;
}

function describeChanges(before, after) {
  const changes = [];
  for (const [file, hash] of after) {
    if (!before.has(file)) changes.push(`  created: ${file}`);
    else if (before.get(file) !== hash) changes.push(`  modified: ${file}`);
  }
  for (const file of before.keys()) {
    if (!after.has(file)) changes.push(`  deleted: ${file}`);
  }
  return changes;
}

const before = snapshotStore(STORE_DIR);
const requested = process.argv.slice(2);
const testFiles = (
  requested.length > 0
    ? requested.map((file) => path.resolve(ROOT, file))
    : fs
        .readdirSync(TESTS_DIR)
        .filter((file) => file.endsWith('.test.mjs'))
        .sort()
        .map((file) => path.join(TESTS_DIR, file))
);

const failures = [];
for (const file of testFiles) {
  const result = spawnSync(process.execPath, ['--test', file], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0) failures.push({ file, status: result.status ?? 1 });
}

const after = snapshotStore(STORE_DIR);
const changes = describeChanges(before, after);

if (changes.length > 0) {
  console.error('\nTest suite mutated the real .nokta store:');
  for (const change of changes) console.error(change);
  console.error('Tests must use a temporary NOKTA_DATA_DIR / project root.');
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test file(s) failed:`);
  for (const failure of failures) console.error(`  ${failure.file} (exit ${failure.status})`);
}

if (changes.length > 0 || failures.length > 0) process.exit(1);
console.log(`\nAll ${testFiles.length} test files passed; the real .nokta store is unchanged.`);
