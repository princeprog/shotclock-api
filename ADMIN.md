# Platform administration

## Service boundaries

Run the API on 3101 and the private admin frontend on 3103. The organizer app runs on 3100 and the public site on 3102. Configure each frontend separately. The two signed-in applications have independent gateways, session cookies and account stores. Use separate HTTPS origins in production. Route client requests through the matching gateway.

Provision the initial admin privately with `pnpm admin:create`. Use `pnpm admin:reset` only from a trusted terminal with the intended database environment. There is no browser provisioning or recovery endpoint. To disable an administrator operationally, set enabled to false and revoke their sessions together in a transaction. The API checks enabled and session expiry on each request.

## HTTP contracts

All admin paths below begin with `/admin`. Requests use JSON. Send the opaque session credential as Bearer authorization from the admin server. Only login is anonymous. Sessions expire after 30 idle minutes or 12 hours in total. Approval of a sensitive action lasts five minutes from sign-in or password confirmation. After that, a 403 with code REAUTH_REQUIRED requires reauthentication and retry.

| Method and path | Input and effect |
| --- | --- |
| POST auth/login | email, password. Returns admin and a server-only session token. |
| GET auth/me | Returns admin identity. |
| POST auth/logout or auth/sign-out-others | Revoke this session or all others. |
| POST auth/change-password | currentPassword and newPassword. Other sessions expire. |
| POST auth/reauthenticate | password. Confirms the current session. |
| GET dashboard | Organization, user, invitation, league and active season counts, feedback awaiting a reply and open error groups, plus recent lists. |
| GET feedback | Views awaiting (default), open, closed or all; filters kind, priority (or none), organizationId and an FB- reference. Most urgent first. |
| GET feedback/:id | Message, context, sender and the full timeline including private notes. |
| POST feedback/:id/update | Any of status, priority, reply and note. A reply or status change answers and emails the sender. Audited. |
| GET errors | Error groups. Filters status (open, resolved or all), source (api or organizer) and an ERR- reference. |
| POST errors/:id/resolve | Mark a group resolved. It reopens if the error happens again. Audited. |
| GET system | Database health and latency, latest migration, uptime, release and open error count. |
| GET organizations | Filter by status, sort by name or createdAt, order asc or desc. |
| GET organizations/:id | Organization, owner, lifecycle and totals. |
| GET organizations/:id/leagues or organizations/:id/access | League summaries or owner, pending transfer and scorekeeper groups. |
| PATCH organizations/:id | name. Rename a non-archived organization. |
| POST organizations/:id/suspend | reason. Stops management and scoring while published content remains available. |
| POST organizations/:id/reactivate | Remove suspension. |
| POST organizations/:id/archive or organizations/:id/restore | Hide or restore public visibility, preserving the prior suspension. Archive cancels pending transfers. |
| POST organizations/:id/transfer | email. Current ownership continues until acceptance. |
| GET users or users/:id | Read-only directory or assignments. List filters include verified and role (owner or scorekeeper). |
| GET invitations | Filter by type (onboarding or transfer) and status (pending, accepted, expired, revoked). |
| POST invitations | organizationName and email. Creates a pending invitation. |
| POST invitations/:id/resend or invitations/:id/revoke | Rotate the link with optional corrected email, or revoke. Delivery status is separate from acceptance status. |
| GET activity | Filter by organizationId, action, from and to. Date range is inclusive in UTC. |

Lists accept search, page and pageSize (default 20, maximum 100) and return items, page, pageSize and total. Missing sessions return 401. Restricted actions return 403, missing records 404, invalid state transitions 409 and rate limits 429.

The organizer gateway posts a token to `/invitations/lookup`. The response includes type, status, invited email, accountExists, organizationName and optional leagueName. New recipients POST token, name and password to `/invitations/register`. Existing users POST token with a verified matching session to `/invitations/accept`. Links expire in seven days. The old league invitation acceptance route remains supported. Registration, ownership assignment or league membership, and acceptance commit together. A transfer preserves independent scorekeeper assignments.

## Deployment and recovery

1. Verify the target and back it up. Rehearse the additive migration on a disposable copy. Apply migrations and runtime grants before changing services.
2. Deploy the API, provision an admin and check sign-in. If legacy clients must remain active during the transition, explicitly set INVITE_ONLY=false for that window only.
3. Deploy the portal and verify delivery and acceptance with a test recipient. Deploy the organizer app and public site. Set INVITE_ONLY=true and confirm direct public registration and owner lifecycle requests return 403.
4. Review failed deliveries, 401/403/429 responses, the activity log and website revalidation warnings. Verify suspended public content remains reachable and archived pages disappear.
5. For rollback, keep the additive schema. Retain an API version that enforces suspensions and invitation-only restrictions. Roll back affected frontends together or restrict access while restoring compatibility. Down migrations remove admin records and are for disposable test databases only.

Run `pnpm test --runInBand` with AUTH_TEST_DB=1 and an isolated, migrated database named shotclock_auth_dev_test_ followed by random hex. The admin integration suite forces invitation-only mode. Legacy suites opt into the pre-cutover path for their original fixtures. The separate schema migration test requires an empty disposable database.
