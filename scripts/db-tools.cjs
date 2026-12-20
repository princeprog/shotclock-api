// Shared helpers for the backup and restore-check scripts. Credentials reach PostgreSQL tools only through
// the child process environment, never through arguments or output.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repository = path.resolve(__dirname, '..');

function fail(message) {
  console.error('Error: ' + message);
  process.exit(1);
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} needs a value.`);
  args.splice(index, 2);
  return value;
}

// Prefer the migration owner, which can read every table, and fall back to the runtime role, like
// load-db-env.cjs. A prefix such as RESTORE_CHECK_DB_ overrides the host, port and account.
function connection(prefix) {
  const env = process.env;
  const own = (key) => (prefix && env[prefix + key]?.trim()) || undefined;
  const settings = {
    host: own('HOST') || env.DB_HOST,
    port: own('PORT') || env.DB_PORT || '5432',
    user: own('USER') || env.DB_MIGRATION_USER || env.DB_USER,
    password: (prefix && env[prefix + 'PASSWORD']) || env.DB_MIGRATION_PASSWORD || env.DB_PASSWORD,
    database: env.DB_NAME,
    ssl: env.DB_SSL || (env.NODE_ENV === 'production' ? '' : 'disable'),
  };
  if (!settings.host || !settings.user || !settings.password || !settings.database)
    fail('Set DB_HOST, DB_PORT, DB_NAME and either DB_MIGRATION_USER/DB_MIGRATION_PASSWORD or DB_USER/DB_PASSWORD.');
  if (!['disable', 'require', 'verify-full'].includes(settings.ssl)) fail('DB_SSL must be disable, require or verify-full.');
  return settings;
}

// libpq settings for pg_dump and pg_restore. A configured CA certificate is written to a private temporary file.
function toolEnvironment(settings, database = settings.database) {
  const env = {
    ...process.env,
    PGHOST: settings.host,
    PGPORT: settings.port,
    PGUSER: settings.user,
    PGPASSWORD: settings.password,
    PGDATABASE: database,
    PGSSLMODE: settings.ssl,
    PGAPPNAME: 'shotclock-backup',
  };
  let certificate;
  const ca = process.env.DB_SSL_CA?.replace(/\\n/g, '\n');
  if (settings.ssl === 'verify-full' && ca) {
    certificate = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shotclock-ca-')), 'root.crt');
    fs.writeFileSync(certificate, ca, { mode: 0o600 });
    env.PGSSLROOTCERT = certificate;
  }
  const cleanup = () => certificate && fs.rmSync(path.dirname(certificate), { recursive: true, force: true });
  return { env, cleanup };
}

// node-postgres settings for sanity queries and scratch database management.
function clientConfig(settings, database) {
  const ca = process.env.DB_SSL_CA?.replace(/\\n/g, '\n');
  const ssl = settings.ssl === 'disable' ? false : settings.ssl === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  return { host: settings.host, port: Number(settings.port), user: settings.user, password: settings.password, database, ssl, application_name: 'shotclock-backup' };
}

function tool(name) {
  const folder = process.env.PG_BIN?.trim();
  return folder ? path.join(folder, process.platform === 'win32' ? name + '.exe' : name) : name;
}

function run(name, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool(name), args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) =>
      reject(new Error(error.code === 'ENOENT' ? `${name} was not found. Install the PostgreSQL client tools or set PG_BIN.` : error.message)),
    );
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${name} exited with code ${code}.\n${stderr.trim()}`))));
  });
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

function backupFolder(value) {
  const folder = path.resolve(value || process.env.BACKUP_DIR || fail('Set BACKUP_DIR or pass --dir with a folder outside this repository.'));
  const relative = path.relative(repository, folder);
  // Dumps contain personal data, so they must never land in the Git working tree.
  if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) fail('Choose a backup folder outside the repository.');
  return folder;
}

function dumpPattern(database) {
  return new RegExp('^' + database.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-\\d{8}T\\d{6}Z\\.dump$');
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

module.exports = { backupFolder, clientConfig, connection, dumpPattern, fail, option, repository, run, sha256, stamp, toolEnvironment };
