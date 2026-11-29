// Fail fast with an actionable message when the runtime is too old to load
// `node:sqlite` (DatabaseSync), which Nokta's DB layer depends on. This must
// run before any module that imports `node:sqlite` is loaded.
export const MIN_NODE_VERSION = '22.5.0';
const [MIN_MAJOR, MIN_MINOR] = MIN_NODE_VERSION.split('.').map(Number);

export function isSupportedNodeVersion(version = process.versions.node) {
  const [major, minor] = String(version).replace(/^v/, '').split('.').map(Number);
  return major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR);
}

if (!isSupportedNodeVersion()) {
  process.stderr.write(
    `Nokta requires Node.js >= ${MIN_NODE_VERSION} (found ${process.version}).\n` +
      'The database layer uses node:sqlite (DatabaseSync), which is unavailable on older runtimes.\n' +
      'Install a newer Node.js (e.g. via nvm: "nvm install 22" or https://nodejs.org) and retry.\n',
  );
  process.exit(1);
}
