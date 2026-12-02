# Working in this repo

SFTP campaign messaging: picks MMSG/MDN files from client SFTP folders, sends SMS and
WhatsApp through Kaleyra between 9 AM and 9 PM IST, forwards every DLR to the client's
dlr_url, and writes the campaign report back to SFTP. Design: the HLD and LLD docs.

## Rules that keep the system correct

- **Time.** Every business rule goes through `@scm/core` clock functions (Asia/Kolkata).
  Never use `new Date().getDate()`-style local-time getters; containers run in UTC.
- **Statuses.** Codes, transitions and report names live in `@scm/core/status.ts`. The SQL
  function `msg_can_apply` mirrors the transition table; a test checks they agree. Change
  both together, in a new migration.
- **Idempotency.** Every consumer must be safe when a queue message arrives twice. Use
  conditional `WHERE` clauses and `ON CONFLICT`, never read-then-write.
- **No duplicate sends.** When it is unclear whether Kaleyra accepted a message (timeout
  after sending, HTTP 500/502/504), mark it SUBMIT_UNKNOWN and never resend.
- **messages table.** No index on anything that changes after insert (status, flags, err,
  submit_id, dates), so updates stay HOT. No long transactions on the writer.
- **Logs.** Once per batch or chunk, with counts. Per message only on errors. Never log
  message text, variables, tokens or full mobile numbers (`msisdnLast4`).
- **Floci vs AWS.** Only `@scm/config` knows about endpoints. Code reads settings from env
  (`loadEnv`) and gets AWS clients from `AwsClients`.
- **Migrations.** Add a new file in `packages/db/migrations` and list it in `MIGRATIONS`.
  Never edit a migration that has shipped.

## Where things go

- A new service: `apps/<name>/src/main.ts` calling `runService` from `@scm/runtime`; its
  logic in modules that take their dependencies as an object, so tests pass fakes
  (`@scm/runtime/testing`, `@scm/db/testing` for PGlite, `@scm/sftp/testing` for SFTP).
- Queue handlers must survive redelivery: check state first, write with `ON CONFLICT`, and
  mark the input done (e.g. `files.status`) only after every side effect.
- Business time comes from `@scm/core` clock functions, including timestamps written to
  the database (pass `now()`; don't rely on the database's `now()`), so `CLOCK_NOW` works.

- Infrastructure: `infra/cdk`. A new service needs an entry in `SERVICES` and its size in
  `src/config.ts`, and its IAM grants in `src/services-stack.ts` (only what the app calls).
  A new queue goes in `QUEUES` (packages/config) and the stacks pick it up. Every finding of
  the AWS Solutions checks needs a fix or an `acknowledge(...)` with the reason.

## Commands

    pnpm install
    pnpm typecheck
    pnpm test
    node scripts/build-app.mjs <service>   # bundle for the Docker image (all = every service)
    cd infra/cdk && npx cdk synth --all -c env=prod -c config=env/example.json
