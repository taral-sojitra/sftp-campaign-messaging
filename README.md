# SFTP Campaign Messaging

Picks campaign files (MMSG + MDN) from each client's SFTP folder, sends SMS and WhatsApp
messages through Kaleyra between 9 AM and 9 PM IST, forwards every delivery status to the
client's `dlr_url`, and writes one report per campaign back to SFTP in today's exact format.

Node.js 24 + TypeScript, one pnpm monorepo, ECS Fargate in `ap-south-1`. Developed and
tested locally against [Floci](https://floci.io) (AWS services on `localhost:4566`), then
promoted to real AWS with no code changes: only environment settings differ.

## Layout

| Folder | Contents |
| --- | --- |
| `packages/core` | IST clock and send window, message keys (`ref`), status codes and transitions |
| `packages/config` | Environment settings, AWS client factory (Floci or AWS), queue names, SSM settings, account config from DocumentDB |
| `packages/csv` | MMSG and MDN parsers, row validation, SMS filling, report and summary writers |
| `packages/crypto` | Envelope encryption: KMS data key per org per day, AES-256-GCM |
| `packages/db` | PostgreSQL migrations, daily partitions, retention, DLR update SQL |
| `packages/observability` | JSON logger with masking, CloudWatch EMF metrics |
| `packages/sftp` | SFTP client (key auth, pinned host key) and an in-process SFTP server for tests |
| `packages/runtime` | Service start-up (one context from the environment), SQS consumer, Redis locks and token bucket, campaign state, counters, S3, alert emails |
| `packages/kaleyra` | Kaleyra SMS (v1) and WhatsApp (v2) clients, what each result means (accepted, retry, unknown, account, message), and DLR normalising |
| `apps/sftp-poller` | Poll schedule, stability check, claim to S3 + `files`, rename to `.end`, F007 for late files |
| `apps/file-processor` | Validates and pairs MMSG/MDN, splits languages into encrypted messages and chunks, 8:30 PM cut-off |
| `apps/campaign-pacer` | Queues chunks within each account's budget, stuck-chunk sweep, campaign DONE, 9 PM window close (STOP or FAIL) |
| `apps/sender` | Sends chunks to Kaleyra in batches of 10 under the account's TPS; never resends when the outcome is unknown |
| `apps/dlr-receiver` | HTTP endpoints for Kaleyra's SMS and WhatsApp callbacks: checks X-Callback-Key, queues them in batches of 10 |
| `apps/dlr-processor` | Applies DLRs by the transition table, 10 per statement, and queues each status once for the client |
| `apps/callback-sender` | One queue per account to the client's `dlr_url`, with today's payload, retries and a circuit breaker |
| `apps/report-builder` | Campaign report in today's format to the client's reports folder (and S3), summary email with CSV |
| `apps/campaign-api` | Sign-in with the portal email and password, campaigns by day with live counts, Stop, Resume and Reject, and the browser UI (`ui/`, React) it serves |
| `scripts/` | Local bootstrap, sample drops, `db-migrate`, the esbuild bundler |
| `infra/local` | Docker Compose stack: Floci, PostgreSQL, MongoDB, Valkey, SFTP, Kaleyra and webhook mocks |
| `samples/` | Anonymized SMS and WhatsApp files used by tests and local runs |

## Run it locally (Floci)

Prerequisites: Node 24, pnpm 10, Docker.

```bash
pnpm install
pnpm local:keys            # SSH key pair for the local SFTP server
pnpm local:up              # Floci + PostgreSQL + MongoDB + Valkey + SFTP + mocks
cp .env.local.example .env.local
pnpm local:bootstrap       # bucket, queues + DLQs, KMS key, secrets, settings, schema, accounts
pnpm local:run             # all 9 services in one terminal, output prefixed by name; Ctrl+C stops them
pnpm local:drop --channel sms        # puts a sample MMSG + MDN pair in today's SFTP folder
pnpm local:check           # today's files, campaigns, languages and message statuses
```

Sending goes to the Kaleyra mock (WireMock on :8081), which accepts every message and a
second later posts a DELIVERED DLR back to the DLR Receiver. Callbacks then go to the
client mock (:8082). Request logs: http://localhost:8081/__admin/requests and
http://localhost:8082/__admin/requests. Sending only happens between
9:00 AM and 8:59:30 PM IST, so outside those hours set `CLOCK_NOW` (below).

Each service can also run alone (`pnpm dev:poller`, `dev:processor`, `dev:pacer`, `dev:sender`,
`dev:receiver`, `dev:dlr`, `dev:callbacks`, `dev:reports`, `dev:api`), e.g. to restart one after a change. The DLR
Receiver listens on port 8090, where the Kaleyra mock posts its DLRs.

### Campaign UI

Open http://localhost:8092 and sign in as `sms@local.test` or `whatsapp@local.test`, password
`local-password` (bootstrap sets these on the local accounts only). You see that account's
campaigns for a day, with live counts every 5 seconds, and can stop, resume (9 AM to 9 PM)
or reject a campaign. `pnpm dev:api` rebuilds the UI before it starts; after changing only
the UI, `pnpm --filter @scm/campaign-api build:ui` and reload the page.

The API, for scripts and tests (`-c`/`-b` keep the session cookie):

```bash
curl -c jar -H 'content-type: application/json' -d '{"email":"sms@local.test","password":"local-password"}' localhost:8092/v1/auth/login
curl -b jar 'localhost:8092/v1/campaigns?date=02-12-2026'
curl -b jar localhost:8092/v1/campaigns/1
curl -b jar -X POST -H 'content-type: application/json' -d '{}' localhost:8092/v1/campaigns/1/stop
curl -b jar -X POST -H 'content-type: application/json' -d '{"confirm":true}' localhost:8092/v1/campaigns/1/reject
```

With the local accounts' 1-minute schedule a dropped pair is picked up after about two
minutes (two unchanged checks two intervals apart), renamed to `.end`, and split into
messages a few seconds later. To try the evening rules, set `CLOCK_NOW` in `.env.local`
(e.g. `2026-12-02T20:29:00+05:30`); the clock keeps moving from there.

Rejected files get `<file>_ERROR.csv` in the client's reports folder, and an alert email
(SES; on Floci it is accepted but not delivered). `reports/` sits beside `sms/` and
`whatsapp/`: `/sftpprod.campaigns/sms/acme` reports to `/sftpprod.campaigns/reports/<dd-mm-yyyy>/acme/`.

When Kaleyra refuses an account (low balance, bad key or sender), its campaigns pause and
unsent messages stay queued. Once fixed: `pnpm ops:resume-account <account>`.

Reports are due at 23:30 IST on the campaign's day for SMS and the next day for WhatsApp.
To see one now (or rebuild one after a fix): `pnpm ops:report --day today` or
`pnpm ops:report <campaign_key>`. It lands in `infra/local/sftp/data/reports/<dd-mm-yyyy>/<account>/`.

When a client's `dlr_url` was down long enough for callbacks to give up (flag 16), replay
them once it's back: `pnpm ops:replay-callbacks <account> <from-day> [to-day]`.

Use the AWS CLI against Floci to look around, e.g.
`aws --endpoint-url http://localhost:4566 sqs list-queues`. To start clean: `pnpm local:down`,
then `local:up` and `local:bootstrap` again.

### If something doesn't start

Run `pnpm local:doctor` first. It checks the software the stack needs (Node.js 22+, pnpm 10,
Git, Docker Desktop running, Docker Compose v2, and Git Bash on Windows), whether your copy
is behind `origin/main`, which PostgreSQL, MongoDB or Redis is installed on the machine
itself, which programs listen on each port, and whether each container accepts our login.
Every ✗ line says what to do.

- **`password authentication failed for user "postgres"`**: an older `.env.local` still points
  at port 5432, where a PostgreSQL installed on the laptop answers. The containers use
  55432 (PostgreSQL), 57017 (MongoDB) and 56379 (Valkey); copy `.env.local.example` again
  or fix those three lines.
- **A port is already in use** when starting the stack: something else holds 4566, 2222,
  8081 or 8082 (or 8090 and 8092 for the DLR Receiver and Campaign API: set `DLR_PORT` or
  `API_PORT` in `.env.local`). Stop it, or change the left-hand port in `infra/local/docker-compose.yml`
  and the matching URL in `.env.local`.
- **Start from scratch**: `pnpm local:down`, then `pnpm local:up` and `pnpm local:bootstrap`.

## From Floci to AWS

The same image runs in both places. Only these settings change:

| Setting | Local (Floci) | AWS |
| --- | --- | --- |
| `AWS_ENDPOINT_URL` | `http://localhost:4566` | unset: the SDK talks to AWS |
| Credentials | `AWS_ACCESS_KEY_ID=test` | ECS task role |
| PostgreSQL | `PG_URL=postgres://…@127.0.0.1:55432/…` | `PG_SECRET_ARN` (RDS-managed secret), TLS verified with the RDS CA bundle baked into the image |
| Account config | `CONFIG_DB_URI=mongodb://localhost…` | `CONFIG_DB_SECRET_ARN` (existing DocumentDB, read-only) |
| Redis | `redis://127.0.0.1:56379` | ElastiCache (Valkey) endpoint |
| Kaleyra | `KALEYRA_BASE_URL=http://localhost:8081` (mock) | default `https://api.in.kaleyra.io` |
| `QUEUE_PREFIX` | `local-` | `<env>-` (e.g. `staging-`, `prod-`) |

Promotion path: local (Floci) → staging (AWS, Kaleyra test account) → production, account by
account using each account's `custom_fields.v2.pickup_owner` switch. The AWS infrastructure
(CDK) comes in step 7; until then every resource name above is a setting.

Schema changes ship with the code: run the `db-migrate` image as a one-off ECS task before
deploying services (`docker build --build-arg APP=db-migrate .`).

## Tests

```bash
pnpm typecheck
pnpm test
```

Unit and golden-file tests run anywhere. The database tests run the real migrations and SQL
on PostgreSQL in-process (PGlite), and the SFTP tests run against an in-process SFTP server,
so no Docker is needed for them. CI also builds every image and runs the whole flow on the
Floci stack: bootstrap, drop both sample campaigns, run every service, and wait until both
campaigns are DONE, all 5 messages are DELIVERED by the mock's DLRs, the client mock got 5
callbacks with its X-API-KEY, the Campaign API signs in a local user and shows only that
account's campaign, and both reports are in the reports folder in today's format.

## Build an image

```bash
docker build --build-arg APP=<service-or-tool> -t scm-<name> .
```

`scripts/build-app.mjs` bundles the entry point with esbuild into `dist/<name>/main.mjs`. For
`campaign-api` it also builds the UI into `dist/campaign-api/ui`, which the image serves.

## Build steps

1. Foundations: shared packages, schema, local stack ✓
2. Pickup: SFTP Poller, File Processor ✓
3. Sending: Campaign Pacer, Sender, Kaleyra clients ✓
4. DLRs: Receiver, Processor, Callback sender ✓
5. Reports: Report Builder, summary emails ✓
6. Campaign control: API and UI ✓
7. AWS infrastructure (CDK)
