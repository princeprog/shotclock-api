// Proves a backup restores: verifies its checksum, restores it into a temporary scratch database,
// runs sanity queries and always drops the scratch database afterwards.
// Usage: pnpm db:restore-check [<dump file>] [--dir <backup folder>]
require('./load-db-env.cjs');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { backupFolder, clientConfig, connection, dumpPattern, fail, option, repository, run, sha256, toolEnvironment } = require('./db-tools.cjs');

const tables = ['auth.users', 'league.organizations', 'league.leagues', 'league.seasons', 'league.teams', 'league.players', 'league.games', 'auth.feedback'];

async function query(settings, database, text) {
  const client = new Client(clientConfig(settings, database));
  await client.connect();
  try {
    return await client.query(text);
  } finally {
    await client.end();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dir = option(args, '--dir');
  if (args.length > 1 || args.some((arg) => arg.startsWith('--'))) fail('Usage: pnpm db:restore-check [<dump file>] [--dir <backup folder>]');
  const settings = connection();
  let file = args[0] && path.resolve(args[0]);
  if (!file) {
    const folder = backupFolder(dir);
    const pattern = dumpPattern(settings.database);
    const latest = fs.existsSync(folder) && fs.readdirSync(folder).filter((name) => pattern.test(name)).sort().pop();
    if (!latest) fail(`No backups of ${settings.database} found in ${folder}.`);
    file = path.join(folder, latest);
  }
  if (!fs.existsSync(file)) fail('Backup not found: ' + file);
  console.log('Checking ' + file);

  if (fs.existsSync(file + '.sha256')) {
    const expected = fs.readFileSync(file + '.sha256', 'utf8').split(/\s+/)[0];
    if ((await sha256(file)) !== expected) fail('The checksum does not match. The backup is damaged or was changed.');
    console.log('Checksum matches.');
  } else console.log('No checksum file. Skipping the checksum.');

  // A separate server, such as a staging host, can be used for the scratch database.
  const target = { ...connection('RESTORE_CHECK_DB_'), database: settings.database };
  const maintenance = process.env.RESTORE_CHECK_MAINTENANCE_DB?.trim() || 'postgres';
  const scratch = 'shotclock_restore_check_' + randomBytes(4).toString('hex');
  const { env, cleanup } = toolEnvironment(target, scratch);
  const started = Date.now();
  try {
    const entries = (await run('pg_restore', ['--list', file], env)).split('\n').filter((line) => line && !line.startsWith(';')).length;
    console.log(`Archive is readable: ${entries} entries.`);
    await query(target, maintenance, `CREATE DATABASE "${scratch}"`);
    await run('pg_restore', ['--no-owner', '--no-privileges', '--no-comments', '--exit-on-error', '--single-transaction', '--no-password', '--dbname', scratch, file], env);
    const migration = (await query(target, scratch, 'SELECT max(name) AS name FROM kysely_migration')).rows[0]?.name ?? null;
    const counts = [];
    for (const table of tables) {
      const exists = (await query(target, scratch, `SELECT to_regclass('${table}') IS NOT NULL AS present`)).rows[0].present;
      if (exists) counts.push([table, (await query(target, scratch, `SELECT count(*)::int AS rows FROM ${table}`)).rows[0].rows]);
    }
    const latestCode = fs.readdirSync(path.join(repository, 'src/database/migrations')).filter((name) => name.endsWith('.ts')).sort().pop()?.replace(/\.ts$/, '');
    console.log(`Restored into ${scratch} in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
    console.log('Latest migration in the backup: ' + (migration ?? 'none'));
    if (migration !== latestCode) console.log(`Note: this code expects ${latestCode}. Run migrations after restoring this backup.`);
    for (const [table, rows] of counts) console.log(`  ${table.padEnd(22)} ${rows}`);
    if (!migration || !counts.length) fail('The restored database is missing the Shotclock schema.');
    console.log('Restore check passed.');
  } finally {
    cleanup();
    await query(target, maintenance, `DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch((error) =>
      console.error(`Could not drop the scratch database ${scratch}: ${error.message}. Drop it manually.`),
    );
  }
}

main().catch((error) => fail(error.message));
