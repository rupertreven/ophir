import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = [
  'server.mjs', 'package.json', 'app/server.js', 'app/treasury.js',
  'public/index.html', 'public/styles.css', 'public/app.js',
];
const root = fileURLToPath(new URL('../', import.meta.url));
const [release, outputDirectory] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(release ?? '') || !outputDirectory) {
  throw new Error('Usage: node scripts/package-rupert.mjs RELEASE OUTPUT_DIRECTORY');
}
const destination = resolve(outputDirectory, release);
const git = (...args) => execFileSync('git', ['-C', root, ...args]);
const sourceCommit = git('rev-parse', 'HEAD').toString('utf8').trim();
const sha256 = data => createHash('sha256').update(data).digest('hex');
const releaseFiles = files.map(path => [path, git('show', `${sourceCommit}:${path}`)]);

mkdirSync(destination, { recursive: false, mode: 0o700 });
const manifest = {
  schema_version: 'rupert.runtime.v1',
  project: 'ophir',
  release,
  source_commit: sourceCommit,
  profile: 'node',
  health: { path: '/healthz' },
  files: Object.fromEntries(releaseFiles.map(([path, bytes]) => [path, { sha256: sha256(bytes), bytes: bytes.length }])),
};
for (const [path, bytes] of releaseFiles) {
  const target = join(destination, 'app', path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}
const manifestBytes = JSON.stringify(manifest, null, 2) + '\n';
writeFileSync(join(destination, 'manifest.json'), manifestBytes);
console.log(JSON.stringify({ destination, release, sourceCommit, manifestSha256: sha256(manifestBytes) }));
