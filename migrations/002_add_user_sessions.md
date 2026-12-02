# Deploy database-backed user sessions

Migration 002 adds `users.disabled_at` and the `user_sessions` table. Existing accounts stay enabled because the new column defaults to `NULL`. Apply the schema before deploying the session-enforcing backend. The schema change can run while the JWT-only backend is still serving traffic. Turning on session enforcement requires a coordinated cutover.

## Prerequisites

Use Node.js 20 or later on every backend instance to meet Nodemailer's runtime requirement. Run `node --version` in the deployment environment before installing backend dependencies or starting the service.

1. Confirm the approved MySQL server UUID, schema, backend release, and every instance or route that serves HTTP or Socket.IO. Use [migration 001](001_drop_trg_patch_insert.md) to verify the prior patch-audit migration where applicable. Rehearse the fresh install, upgrade, and cutover on disposable MySQL.
2. For an upgrade, take a recoverable backup and schedule the DDL with awareness of metadata locks. Verify that `users` uses InnoDB with a signed `INT` primary key on `user_id`. Confirm that `disabled_at` and `user_sessions` are absent. If either already exists, check migration history and follow the partial-failure procedure below. For a fresh, empty installation, import [the current schema dump](../schema_final.sql), which already contains both objects.
3. Use a deployment account with `ALTER`, `CREATE`, and `INSERT` on `users`, `CREATE` for `user_sessions`, and `REFERENCES` on `users` for the new foreign key. The application account needs `SELECT` on the required `users` columns, `SELECT`, `INSERT`, and `DELETE` on `user_sessions`, and the existing permissions to update users and insert audit entries. Confirm that it can update `disabled_at` and run the application's locking reads. [MySQL ALTER TABLE](https://dev.mysql.com/doc/refman/8.0/en/alter-table.html) · [MySQL foreign keys](https://dev.mysql.com/doc/refman/8.0/en/create-table-foreign-keys.html) · [MySQL locking reads](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html)
4. Verify that every replacement backend uses the approved session database and has the same configured `JWT_SECRET`. Keep app and database clocks synchronized. Confirm that at least one enabled account has the exact role `Admin`. The accepted roles are `Admin`, `Analyst`, and `Viewer`. Accounts with a missing or unsupported role will be denied access.
5. Schedule a cutover window and tell users they will need to sign in again. Prepare disposable verification accounts and a legacy token from a controlled account if rehearsing an upgrade. Keep tokens, session identifiers, and digests out of deployment logs and tickets.

## Apply the schema

1. On an upgrade, explicitly select the target schema and run the following check on the same MySQL connection that will run the DDL. Stop if the database is `NULL` or either value differs from the approved target. Repeat the check if the runner opens a new connection.

   ```sql
   SELECT @@server_uuid AS server_uuid, DATABASE() AS selected_database;
   SHOW CREATE TABLE `users`;
   ```

2. Run [migration 002](002_add_user_sessions.sql) once on that connection. Stop on the first error. On a fresh installation, verify the imported schema directly.
3. Inspect the resulting definitions and verify that existing user records and references were preserved. Before enabling session writers, the new session table should be empty.

   ```sql
   SHOW CREATE TABLE `users`;
   SHOW CREATE TABLE `user_sessions`;
   SHOW INDEX FROM `user_sessions`;
   SELECT COUNT(*) AS session_count FROM `user_sessions`;
   ```

   Verify that `users.disabled_at` is nullable `DATETIME(6)` with a default of `NULL`. Verify that `user_sessions` uses InnoDB, has a `BINARY(32)` primary key on `session_hash`, stores expiry as `BIGINT UNSIGNED NOT NULL`, has indexes on `user_id` and `expires_at`, and references `users.user_id` with `ON DELETE CASCADE`.

## Cut over HTTP and Socket.IO together

1. Stage the session-enforcing backend and matching frontend behind a maintenance gate or on a private verification route. Check startup and database access before opening public traffic.
2. Pause public HTTP and Socket.IO traffic during the switch. Remove JWT-only instances from every upstream, including any direct route and any pool used for WebSocket upgrades. Drain in-flight HTTP requests and shut down the old instances so existing Socket.IO connections close. Removing them from the load balancer alone can leave already connected clients on the old code.
3. Verify that every backend reachable through either transport runs the session-enforcing build. With the gate still in place, verify that a newly issued login token works over both transports and that a legacy token is rejected. Reopen traffic to the new pool once those checks pass. Avoid a mixed release where a JWT-only instance can still issue legacy tokens or accept a token whose session has been revoked.
4. Require a fresh sign-in for clients holding a JWT from a JWT-only release. No session rows are backfilled. Legacy JWTs lack a matching active session and are rejected by protected HTTP routes and new Socket.IO connections even if their signatures and expiry are otherwise valid. Already issued database-backed tokens remain usable only while their session and account pass the current checks.

## Verify the release

Use controlled accounts and clients for acceptance checks. Exercise destructive account operations, forced expiry, and concurrent delivery in the rehearsal environment.

- **Login and session storage.** Sign in as an enabled user with a supported role. Confirm login succeeds only after creating a session with a stored SHA-256 digest and matching eight-hour JWT and session expiration. Confirm that new HTTP and Socket.IO connections accept the new token and reject the legacy token.
- **Current access.** Verify that HTTP and Socket.IO use the current database role. A disabled account or an account with an invalid role cannot sign in or use a session. The last active administrator cannot be disabled, deleted, or demoted.
- **Session invalidation.** Sign in twice as a fixture user. Logging out revokes the current session and preserves the other one. A successful password change or account disable revokes all sessions for the affected account and records an audit entry in the same transaction. Successful permanent deletion removes sessions through the foreign key. Check revoked tokens against a protected HTTP route, a new Socket.IO connection, and incident delivery on a previously connected socket.
- **Socket.IO ordering.** Dispatch checks expiry, the current role, and socket membership, then enqueues under shared account and session locks. A revocation that commits first suppresses the notification. If dispatch acquires the locks first, revocation waits through the enqueue. The server releases its locks without waiting for a client acknowledgement. A packet already queued can reach the client after revocation commits.
- **Expiry and cleanup.** Expired sessions fail authentication independently of cleanup. Each backend process waits one minute between cleanup runs and deletes up to five batches of 100 expired rows per run. Verify on disposable data that cleanup removes expired rows and preserves active sessions. Check for repeated cleanup warnings and validate that graceful shutdown stops the timer before closing the database pool.

## Partial failure and rollback

- **Schema migration stops partway.** MySQL commits each DDL statement independently. If adding `disabled_at` succeeds and creating `user_sessions` fails, verify the column definition and apply only the missing, reviewed statement after resolving the error. If an existing object differs from the expected definition, keep the cutover gated until the schema is reconciled. [MySQL implicit commits](https://dev.mysql.com/doc/refman/8.0/en/implicit-commit.html)
- **Before enforcement is exposed.** If schema verification or staging fails, keep the replacement backend gated. A verified, additive schema can remain in place while the staged release is corrected. Keep the backup and record which DDL statements completed.
- **After enforcement is exposed.** Keep the migrated schema and use a known-good session-enforcing release or a forward fix. Keep HTTP and Socket.IO gated if session enforcement cannot be verified. Returning a JWT-only instance to service would let it accept tokens for revoked sessions and bypass account-state checks.
- **Database recovery and forced sign-in.** Treat restoring an older snapshot as a separate recovery operation. Before reopening traffic, reconcile password, role, and disable changes made after the snapshot. Invalidate any tokens that could have survived or regained a session through the restore. A coordinated signing-key rotation across all enforcing instances invalidates existing JWTs and requires every user to sign in again. Keep revoked session rows absent. Dropping the table or column would discard session or account-state data and requires a separate recovery plan.
