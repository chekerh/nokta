import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWrite } from './atomic-write.mjs';

const MAX_ENTRIES = 100;

export function createLinearFailureLedger(dataDir) {
  const file = path.join(dataDir, 'linear-sync-failures.json');
  // Serialize read-modify-write so a burst of failures cannot lose records.
  let queue = Promise.resolve();

  return {
    file,
    record(detail = {}) {
      const job = queue.then(async () => {
        let entries = [];
        try {
          entries = JSON.parse(await fs.readFile(file, 'utf8'));
          if (!Array.isArray(entries)) entries = [];
        } catch {
          /* first failure */
        }
        entries.push({ at: new Date().toISOString(), ...detail });
        await atomicWrite(file, entries.slice(-MAX_ENTRIES));
        return detail;
      });
      queue = job.catch(() => {});
      return job;
    },
    async list() {
      try {
        const entries = JSON.parse(await fs.readFile(file, 'utf8'));
        return Array.isArray(entries) ? entries : [];
      } catch {
        return [];
      }
    },
  };
}
