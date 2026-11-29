import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWrite } from '../lib/atomic-write.mjs';
import { acquireFileLock, releaseFileLock } from '../lib/lock.mjs';

const RUNS_DIR = '.nokta';
const RUNS_FILE = 'agent-runs.json';

let _dirPromise = null;

async function ensureDir(dir) {
  if (!_dirPromise) {
    _dirPromise = fs.mkdir(dir, { recursive: true });
  }
  await _dirPromise;
}

export async function getAllRuns(projectRoot) {
  const dir = path.join(projectRoot, RUNS_DIR);
  await ensureDir(dir);
  const filePath = path.join(dir, RUNS_FILE);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data.runs) ? data.runs : [];
  } catch {
    return [];
  }
}

export async function saveRuns(projectRoot, runs) {
  const dir = path.join(projectRoot, RUNS_DIR);
  await ensureDir(dir);
  const filePath = path.join(dir, RUNS_FILE);
  const lock = `${filePath}.lock`;
  // Workers and the in-process watcher each hold their own stale `runs` array.
  // Merge by id under a cross-process lock so a whole-array write cannot erase
  // a run another process just created.
  await acquireFileLock(lock);
  try {
    const existing = await getAllRuns(projectRoot);
    const merged = new Map(existing.map((run) => [run.id, run]));
    for (const run of runs) merged.set(run.id, run);
    await atomicWrite(filePath, { runs: [...merged.values()] });
  } finally {
    await releaseFileLock(lock);
  }
}
