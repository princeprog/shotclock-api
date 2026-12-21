// Creates a compressed, checksummed backup of the configured database and keeps the newest dumps.
// Usage: pnpm db:backup [--dir <folder outside the repository>] [--keep <count>]
require('./load-db-env.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { backupFolder, connection, dumpPattern, fail, option, run, sha256, stamp, toolEnvironment } = require('./db-tools.cjs');

async function main() {
  const args = process.argv.slice(2);
  const folder = backupFolder(option(args, '--dir'));
  const keep = Number(option(args, '--keep') ?? process.env.BACKUP_KEEP ?? 14);
  if (args.length) fail('Unknown arguments: ' + args.join(' '));
  if (!Number.isInteger(keep) || keep < 1) fail('--keep must be a positive whole number.');

  const settings = connection();
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, `${settings.database}-${stamp()}.dump`);
  const partial = file + '.partial';
  const { env, cleanup } = toolEnvironment(settings);
  const started = Date.now();
  try {
    // Custom format keeps ownership and grants for a real recovery and lets pg_restore verify the archive.
    await run('pg_dump', ['--format=custom', '--compress=6', '--lock-wait-timeout=60000', '--no-password', '--file', partial], env);
    fs.renameSync(partial, file);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  } finally {
    cleanup();
  }
  fs.chmodSync(file, 0o600);
  const digest = await sha256(file);
  fs.writeFileSync(file + '.sha256', `${digest}  ${path.basename(file)}\n`, { mode: 0o600 });

  const pattern = dumpPattern(settings.database);
  const dumps = fs.readdirSync(folder).filter((name) => pattern.test(name)).sort().reverse();
  for (const old of dumps.slice(keep)) {
    fs.rmSync(path.join(folder, old), { force: true });
    fs.rmSync(path.join(folder, old + '.sha256'), { force: true });
  }
  const size = fs.statSync(file).size;
  console.log(`Backup written: ${file}`);
  console.log(`Size ${(size / 1024 / 1024).toFixed(2)} MB · SHA-256 ${digest.slice(0, 16)}… · ${((Date.now() - started) / 1000).toFixed(1)} s`);
  console.log(`Kept the newest ${Math.min(dumps.length, keep)} of ${dumps.length} dumps for ${settings.database}. Run pnpm db:restore-check to prove it restores.`);
}

main().catch((error) => fail(error.message));
