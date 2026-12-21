# Shotclock API

## Optional game clocks

Deploy the API before enabling the updated organizer controls. The `resetAndHold` clock command restores the full shot duration, shows it and holds it until `resumeShot` or a normal reset. The game clock continues in its current state. One command ID covers the reset and hold, including offline retries.

Apply `pnpm migrate:latest` before deploying the API and regenerate database types with `pnpm generate:schema` when developing. Migration `1797142543740_venue_timing` leaves all existing games in statistics-only mode. Retain live scoring grants, including DELETE on `league.game_live_states`, `league.game_events` and `league.game_participation` for cancelling a live game, and grant the runtime role SELECT and INSERT on `league.timing_commands` and SELECT, INSERT and UPDATE on both `league.game_shot_clocks` and `league.venue_displays`.

Deploy the organizer and spectator clients, including their streaming gateways. Set `ENABLE_GAME_TIMING=true` on each API instance to allow timed starts and private display creation. This is off by default. Disable the flag to stop new starts with timing and new grants. Existing timed games stay operable. Keep the schema in place to preserve command history and active games.

Clock commands use a per-game revision, device ownership epoch and idempotency ID. The server stores timestamps and remaining time. Keep instances synchronized and allow unbuffered Server-Sent Events. Use a disposable test database for the live and stream integration suites. The timing rules in `src/league/timers.spec.ts` run without PostgreSQL.

## Platform administration

Use `pnpm migrate:latest` on a verified development database and regenerate the Kysely types. The migration extends the auth and league schemas. Grant the runtime role SELECT, INSERT and UPDATE on admin_accounts and organization_invitations, SELECT and INSERT on admin_activity_logs, and SELECT, INSERT, UPDATE and DELETE on admin_sessions. Retain the existing application grants.

Run `pnpm admin:create` from a private interactive terminal to provision an administrator. Enter a name, email and a 12–128 character password twice. The password is hidden. Use `pnpm admin:reset` for emergency password recovery. It revokes all administrator sessions for that address. Both commands use the runtime DB_* configuration. Restrict CLI and database access to trusted operators.

`INVITE_ONLY` defaults to true. Only the exact value `false` temporarily permits legacy self-registration and owner-managed organization lifecycle routes during a coordinated rollout. Keep this true after cutover. The organizer gateway always requires invitations. Registration through an invitation verifies the recipient and grants access atomically.

The standalone admin frontend on port 3103 uses its own gateway to call /admin endpoints. Configure FRONTEND_URL to the **organizer** origin for emailed acceptance links. The runtime requires an SMTP transport. Failed owner deliveries stay in Invitations for retry. Keep /admin access and request bodies out of proxy logs.

See [admin contracts and operations](ADMIN.md) for deployment, tests and endpoint details.

NestJS API using PostgreSQL and Kysely. The API listens on port 3001 by default; the frontend gateway should use `AUTH_API_URL=http://localhost:3001` in development. Copy `.env.example` to `.env`, provide real database and SMTP settings, and set a unique random `AUTH_JWT_SECRET` of at least 32 bytes. In production `FRONTEND_URL` and configured CORS origins must use HTTPS, and SMTP must use implicit TLS or STARTTLS with certificate verification. Startup rejects invalid required authentication, gateway and SMTP configuration. CORS defaults to no allowed browser origins; server-to-server calls do not require CORS. TLS termination and network access controls must be configured at the trusted ingress.

Run `pnpm install`, then `pnpm migrate:latest` and `pnpm generate:schema` against a database you know is development, or through your normal reviewed deployment migration process. Both commands load database settings in the same order as the API: process environment, `.env.local`, then `.env`. Code generation derives its connection URL from `DB_*`, so it targets the same database as migrations. Never generate the schema from or apply migrations to an unknown database. Start with `pnpm start:dev`. Run unit tests with `pnpm test --runInBand` and the basic HTTP test with `pnpm test:e2e --runInBand`.

Authentication tables live in the `auth` schema and basketball tables live in `league`; the migration preserves existing authentication records and sessions while moving the original `public.auth_*` tables. Stop the old API before applying this migration and restart it with the matching code after migration and type generation. The migration rollback drops the league tables and their data. `pnpm generate:schema` includes both schemas.

The PostgreSQL integration tests are opt-in: provision a disposable database named `shotclock_auth_dev_test_<hex>`, migrate it, then set `AUTH_TEST_DB=1` and `DB_NAME` to that database along with its connection settings before running `pnpm test --runInBand`. The suite writes authentication records; never point it at an existing database. SMTP is replaced by an in-process test mailer.

The schema migration up/down test uses a separate, empty disposable database matching that name pattern. Set `SCHEMA_MIGRATION_TEST_DB=1` with that database's `DB_*` settings and run `pnpm test --runInBand src/database/schema-migration.integration.spec.ts`; the test creates tables and exercises a destructive rollback, so do not pre-migrate or reuse that database.

## League management

The authenticated `/league` API provides organization, league, season, division, team, season-team, player, roster, venue, game, score, standings, and dashboard endpoints. See `src/league/league.controller.ts` and `league.dto.ts` for paths and request fields. Every operation validates the session and checks ownership through the organization; inaccessible resources return 404.

Seasons transition from draft to active to completed; an active season without recorded results can return to draft. Each new season starts with an Open division; teams register once per division and games and standings stay within that division. Age-limited divisions compare player birth dates against the season start date; `minAge` is inclusive, `maxAge` is exclusive, and a division may use either or both. Reusable organization players can hold one roster registration per season; draft corrections are allowed and activation locks transfers. Completion requires at least one game and every game to be final; scores can be corrected afterward. Owners invite officials per league (`src/league/scorekeepers.*`), and owners, scorekeepers and statisticians score games live through `/league/games/:id/live` (`live.service.ts`): start, record plays, undo, period, take over, finish into the normal result path, and owner-only reopen. Certificate uploads are excluded; empty draft divisions, roster registrations, and team registrations without players or games can be removed. Organizations, leagues and seasons without results can be deleted with a typed-name confirmation; ones with results are archived (read-only, restorable) and can later be deleted permanently. Unused teams, players and venues can be deleted. Leagues store an optional IANA time zone. Authenticated users can update their name, password, other sessions and email (confirmed by link), and delete their account once they own no organizations. Draft team registrations can move between divisions if their players are eligible and no games depend on them. `src/league/league.integration.spec.ts` runs with the same disposable database settings as the authentication integration suite.

Team creation accepts `divisionIds` to register a new team in one or more divisions in a single transaction. Each registration has a separate roster. The existing single `divisionId` remains supported; a player record can still join only one roster per season.

## Public website

`PATCH /league/leagues/:id/publication` lets an owner publish a league and set its web address. The unauthenticated `/public` endpoints (`src/public/`) serve published leagues' active and completed seasons, games, standings, team stats, teams, player stats and game pages, without account data. `GET /public/games/:id/live` streams a live game with Server-Sent Events, fed by Postgres `game_live` notifications. Set `PUBLIC_SITE_KEY` to give the website its own rate-limit budget, and `WEBSITE_REVALIDATE_URL` with `WEBSITE_REVALIDATE_SECRET` so league changes refresh the website's cache; see `.env.example`. `src/public/public.integration.spec.ts` runs with the disposable database settings above.

## Authentication contract

All bodies are JSON. Emails are case-normalized. New passwords must be 12–128 characters. Unknown properties and malformed input are rejected. `name` is optional and at most 120 characters.

- `POST /auth/register {email,password,name?}` returns HTTP 200 and `{message}` for both new and existing accounts, creates no session, and sends a verification email only for a new account. Verification is required before login.
- `POST /auth/login {email,password}` returns `{accessToken,refreshToken,user}` for verified accounts; incorrect credentials and unverified accounts both return 401.
- `POST /auth/refresh {refreshToken}` rotates the opaque refresh token and returns the same shape. A replay revokes the entire session, including tokens issued by a concurrent successful refresh; replay revocation commits before the 401 response. Access tokens expire after 15 minutes. Sessions have a 7-day sliding idle limit and a 30-day absolute limit.
- `POST /auth/logout` accepts either a valid `Authorization: Bearer <accessToken>` or `{refreshToken}` (also usable after access-token expiry). It returns 204 and invalidates the session; an unknown refresh token also returns 204. Without a usable credential it returns 401.
- `GET /auth/me` with a valid bearer token returns `{user}`; absent, expired or revoked credentials return 401. The user fields are `id`, `email`, `name`, and `emailVerified`.
- `POST /auth/verify-email {token}` verifies an email. `POST /auth/resend-verification {email}` and `POST /auth/forgot-password {email}` return the same generic HTTP 200 message for eligible and ineligible accounts. `POST /auth/reset-password {token,password}` changes the password and revokes all sessions. Verification and reset tokens are single-use, expire after 24 hours and one hour respectively, and replacement tokens invalidate previous tokens for the same purpose. Invalid, used, or expired action tokens return 400.

Email links use `FRONTEND_URL/verify-email#token=...` and `FRONTEND_URL/reset-password#token=...`. The frontend must read the fragment and POST the token in the JSON body; fragments are not sent in HTTP requests. Authentication emails are dispatched asynchronously after the database transaction, and delivery errors are logged without tokens, addresses, or credentials. There is no durable mail queue or automatic retry: users can request another email. SMTP is not awaited selectively for existing accounts.

Passwords use Argon2id; database rows store only SHA-256 hashes of random refresh and action tokens. An hourly task deletes expired sessions (and their refresh history), expired action tokens, and rate-limit windows older than 24 hours. Refresh history is retained while its session can still be valid so replay detection continues to work. Cleanup runs in each API instance; operations are safe to repeat.

## Rate limiting and gateway deployment

Authentication POSTs other than logout and refresh have database-backed fixed windows of 15 minutes: 100 requests per peer per route by default (`AUTH_RATE_LIMIT_IP` changes this) and 10 per normalized email per route when supplied. Routes are counted by handler, so letter-case and trailing-slash variants of a path share one budget. Failure returns 429. Logout is not application-rate-limited so an attack cannot prevent explicit revocation. Refresh is not limited per peer: its tokens cannot be guessed, and a budget shared by everyone behind a gateway would let one client block every refresh. Protect these and all endpoints with network-level abuse controls. The database is required for authentication and throttling.

A refresh token presented again within a minute of being spent, while the token issued in its place has never been used, is treated as a retry after a lost response: it spends that undelivered token and issues new ones. Any other reuse revokes the session.

Every `/admin` route also requires `X-Admin-Gateway-Secret` to match `ADMIN_GATEWAY_SECRET` (at least 32 bytes), which only the Super Admin portal sends, so operator sign-in is not exposed if the API is reachable from the internet. The API refuses to start in production without it and returns 403 to requests without it.

By default, the API uses the socket peer and ignores `X-Forwarded-For` and all client-supplied IP headers. A server-to-server Next gateway shares one peer address for all visitors; without attestation its aggregate per-route limit applies to the entire gateway and must be sized appropriately, with independent trusted-ingress abuse protection.

For per-client limits, optionally configure **both** `AUTH_TRUSTED_GATEWAY_IPS` (comma-separated exact API-visible IPv4/IPv6 socket peer addresses; no CIDRs) and a separate random `AUTH_GATEWAY_SECRET` of at least 32 bytes. The gateway sends `X-Auth-Client-IP` as one IPv4 or IPv6 address and `X-Auth-Gateway-Secret` with that secret. The API honors the address only if the socket peer is allowlisted and the secret matches. Incorrect or missing attestation falls back to the socket peer.

The gateway must obtain the client IP from a trusted platform connection address or an ingress that strips and overwrites client-provided forwarding headers. Never copy an arbitrary browser-supplied forwarding header. Strip incoming `X-Auth-Client-IP` and `X-Auth-Gateway-Secret` before creating backend requests; do not expose the secret to browser code, redact it from logs, and use TLS on the gateway-to-API connection. Restrict API network access to the gateway and rotate the secret if exposed. If the API sees a proxy rather than the gateway as its peer, allowlisting that proxy is safe only if it prevents untrusted traffic from reaching the API and does not disclose or inject the secret. If the gateway cannot identify client IPs reliably, omit attestation instead of guessing.

## Security

- **Rate limits:** auth routes keep their 15-minute limits per client and per account. League routes are limited per user per minute: 300 reads, 60 writes and 20 schedule planning or saving requests (60 for requests without a valid token); tune them with the LEAGUE_RATE_LIMIT_* settings. Current-password checks allow 10 attempts per account per 15 minutes.
- **Security events:** `auth.security_events` records sign-ins (failed attempts store a SHA-256 hash of the email), password, email and session changes, account deletion, and archive, restore and delete actions, with the client IP. Events are kept for 365 days. Password changes and resets also email the account.
- **Database TLS:** set `DB_SSL=verify-full` (with `DB_SSL_CA` when the provider uses a private CA). The API refuses to start in production with TLS disabled.
- **Least privilege:** run migrations as an owner role through `DB_MIGRATION_USER`/`DB_MIGRATION_PASSWORD` and give the API's `DB_USER` only what it needs:

```sql
CREATE ROLE shotclock_app LOGIN PASSWORD '<generated>';
GRANT CONNECT ON DATABASE shotclock TO shotclock_app;
GRANT USAGE ON SCHEMA auth, league TO shotclock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth, league TO shotclock_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shotclock_owner IN SCHEMA auth, league GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shotclock_app;
```

### Production checklist

- Set `NODE_ENV=production`: the database TLS, mail TLS and HTTPS checks only apply then.
- Set `AUTH_GATEWAY_SECRET` and `AUTH_TRUSTED_GATEWAY_IPS` (the organizer and Super Admin server addresses) here and the matching gateway settings, so rate limits apply per client instead of to everyone behind a gateway. The API logs a warning at startup in production without them.
- Set `ADMIN_GATEWAY_SECRET` here and in Super Admin.
- Set `ENABLE_GAME_TIMING=true` if the league uses game clocks or venue displays.
- Keep the API on a private network that only the web app, website and Super Admin can reach. If an uptime monitor needs it, expose only `/health` and `/health/ready`.
- Use HTTPS origins for `FRONTEND_URL` and `CORS_ORIGINS`, and `DB_SSL=verify-full`.
- CI fails on high or critical `pnpm audit` findings in a separate job; CodeQL, gitleaks and Dependabot run on GitHub.

### Live scoring and game clocks

Statistics only is the default. Game and shot clocks, the clock-operator role and venue displays need `ENABLE_GAME_TIMING=true` on every API instance, as described at the top of this file; without it, timed starts and display creation are refused and nothing is logged. `POST .../live/period` accepts the period being ended as `period`: a repeat of a request that already ended it returns the current game instead of ending the next period, and any other mismatch returns 409.

Verify with `node scripts/test-live-stats.cjs`: it provisions and cleans up an isolated database, runs migrations up, down and up, and runs the live scoring integration suites.

## League official roles

Apply `1797167275391_official_roles` before issuing specialist invitations. Replace every older API instance before enabling invitations, because older builds grant all league members scoring and clock access. Existing scorekeepers retain full game duties. The migration refuses to roll back while either table contains a specialist role.

Owners choose **Leagues → Game officials** to invite an email address, replace or cancel an invitation, change a role or remove access. Each person has one role across that league's active seasons.

| Role | Start, score, correct and finish | Operate clocks and manage spectator displays | Manage officials and reopen |
| --- | --- | --- | --- |
| Organization owner | Yes | Yes | Yes |
| Scorekeeper | Yes | Yes | No |
| Statistician | Yes | No | No |
| Timekeeper | No | Yes | No |

The statistician records team timeouts and advances periods with read-only clocks. The timekeeper handles the game, shot and timeout clocks, possession and buzzer. The timekeeper waits for a timed game to start and receives scoreboard data without players, statistics or event history.

The API enforces duties on reads and writes. Revocation releases affected devices and invalidates their clock commands in the membership transaction. See [live scoring](../docs/features/live-scoring.md).

## Health checks and error monitoring

`GET /health` answers `{ "status": "ok" }` while the process runs. `GET /health/ready` also runs a database query with a two-second limit and returns 503 when PostgreSQL is unavailable. Point the uptime monitor and load balancer at `/health/ready`. Neither endpoint requires a session or reveals versions.

A global exception filter (`src/monitoring/`) leaves 4xx responses, including rate limits, unchanged. A 5xx response or unexpected failure returns `{ statusCode, message, reference }`, writes a sanitized log line with the same `ERR-XXXXXXXX` reference and adds the failure to an error group in `auth.error_events`. Groups are keyed by source, error name, route template and normalized message. Email addresses, long numbers and token-like strings are removed before logging or storage. Request bodies, query strings and headers are never recorded. Signed-in organizer users report page errors through `POST /support/errors`, limited to 30 per hour per account.

Super Admin lists groups at `GET /admin/errors` (filters: `status` open, resolved or all; `source`; `reference`), resolves them with `POST /admin/errors/:id/resolve` and reads `GET /admin/system`. A resolved group that happens again reopens. Set `ERROR_ALERT_EMAIL` to email the operator when a new group appears or a resolved one returns. Alerts are limited to one per new group per hour and twenty per hour overall. If errors cannot be saved, one alert is sent per 30 minutes. `ADMIN_PORTAL_URL` adds a Super Admin link to alerts, and `SHOTCLOCK_RELEASE` labels the running build on the System page.

Migration `1797758648472_error_monitoring` creates `auth.error_events`. Grant the runtime role SELECT, INSERT and UPDATE on it. The System page reads the latest applied migration from `kysely_migration` when the runtime role has SELECT on that table and shows it as unknown otherwise. Rolling back discards the error groups.

## Pilot feedback

Any signed-in account, including league officials, can send a problem, suggestion or question with `POST /support/feedback`. A problem can carry an impact of blocking, major or minor. The organizer app attaches a context object: the page path without query or fragment, browser, viewport, connectivity, an error reference and the release. Unknown context keys are rejected. An `organizationId` is stored only when the sender owns, administers or officiates in that organization. Otherwise it is dropped. Each account can send 10 items and 30 follow-up comments per hour. `GET /support/feedback` returns the sender's own items with replies, comments and public status changes. Private notes and priorities never reach the sender. `POST /support/feedback/:id/comments` adds a follow-up until the item is resolved or declined.

Super Admin reads `GET /admin/feedback` (views awaiting, open, closed or all; filters kind, priority including `none`, organizationId and an `FB-XXXXXXXX` reference) and `GET /admin/feedback/:id`, and writes `POST /admin/feedback/:id/update` with any of `status`, `priority`, `reply` and `note`. A reply or public status change answers the sender and emails them. A priority change or note is triage and leaves the item waiting. A sender's comment returns it to the waiting view. Updates are recorded in the admin activity log. The dashboard reports `feedbackAwaiting` and `openErrors`.

Set `FEEDBACK_NOTIFY_EMAIL` to tell the operator about new items and comments. Notifications include the summary and a Super Admin link, not the details. Migration `1797759256839_pilot_feedback` creates `auth.feedback` and `auth.feedback_events`. Grant the runtime role SELECT, INSERT and UPDATE on `auth.feedback` and SELECT and INSERT on `auth.feedback_events`. Rolling back refuses while any feedback exists. Export or delete it deliberately first. Deleting an account keeps its feedback without the sender link. Set a retention period during the privacy review.

## Backups and restore checks

`pnpm db:backup` writes a compressed custom-format `pg_dump` of `DB_NAME` to `BACKUP_DIR` (or `--dir`) as `<database>-<UTC time>.dump`, with a `.sha256` checksum beside it. Settings are loaded like migrations. The script connects as `DB_MIGRATION_USER` when set, because the runtime role cannot read every table. Passwords reach `pg_dump` only through its environment, and a `DB_SSL_CA` certificate goes to a private temporary file. The folder must be outside this repository because dumps contain personal data. The script keeps the newest `BACKUP_KEEP` (default 14, or `--keep`) dumps of that database and deletes only older files matching the same name pattern. It waits at most 60 seconds for table locks, for example during a migration, and exits non-zero on any failure, so a scheduler can alert on it.

`pnpm db:restore-check [<dump>]` proves a backup restores. It checks the checksum, lists the archive, creates a temporary `shotclock_restore_check_<hex>` database, restores into it in one transaction with `--exit-on-error`, prints the latest migration and row counts for the main tables, and always drops the temporary database. Without an argument it checks the newest dump in `BACKUP_DIR`. The account needs CREATEDB. Point `RESTORE_CHECK_DB_HOST`, `_PORT`, `_USER` and `_PASSWORD` at another server, such as a staging or local PostgreSQL, when the production account cannot create databases. Install PostgreSQL client tools matching the server's major version, or set `PG_BIN` to their folder.

Recommended pilot routine:

1. Schedule `pnpm db:backup` daily (Windows Task Scheduler or cron) and copy the folder to encrypted storage in a second location. Hosting-provider backups or point-in-time recovery stay enabled in addition.
2. Run `pnpm db:restore-check` after setting up the schedule, then weekly, and record the date and result.
3. Take a backup immediately before applying migrations, and run the restore check before relying on it.
4. Retain dumps no longer than the retention schedule agreed in the privacy review. Deleting a record from the database does not remove it from older dumps until they expire.

To recover, create an empty database, restore with `pg_restore --no-owner --dbname <new database> <dump>`, reapply the runtime grants listed in this README, run `pnpm migrate:latest` if the dump predates the code, and point `DB_NAME` at it after verification.
