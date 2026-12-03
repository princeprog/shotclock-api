// Always provisions its own database; never runs integration tests against the configured app database.
require('./load-db-env.cjs');
const { Pool } = require('pg');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');

async function run() {
  const name = `shotclock_auth_dev_test_${randomBytes(8).toString('hex')}`;
  const pool = new Pool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
    user: process.env.DB_MIGRATION_USER || process.env.DB_USER,
    password: process.env.DB_MIGRATION_PASSWORD || process.env.DB_PASSWORD, database: 'postgres' });
  const env = { ...process.env, DB_NAME: name, AUTH_TEST_DB: '1', NODE_ENV: 'test', NODE_OPTIONS: '--max-old-space-size=2048' };
  const execute = (args) => {
    const child = spawnSync(process.execPath, args, { env, stdio: 'inherit' });
    if (child.status !== 0) throw new Error(`Test command failed (${child.status})`);
  };
  let created = false;
  try {
    await pool.query(`CREATE DATABASE "${name}"`);
    created = true;
    console.log(`Isolated database: ${name}`);
    const migration = ['--require', './scripts/load-db-env.cjs', './node_modules/kysely-ctl/dist/bin.mjs'];
    execute([...migration, 'migrate:latest']);
    execute([...migration, 'migrate:down']);
    execute([...migration, 'migrate:latest']);
    execute(['--experimental-vm-modules', './node_modules/jest/bin/jest.js', '--runInBand',
      'src/league/live-stats.integration.spec.ts', 'src/league/live.integration.spec.ts']);
  } finally {
    if (created && /^shotclock_auth_dev_test_[a-f0-9]{16}$/.test(name)) await pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await pool.end();
  }
}
run().catch((error) => { console.error(error.message); process.exitCode = 1; });
