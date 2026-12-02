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
| `packages/runtime` | Service start-up (one context from the environment), SQS consumer, Redis locks, S3, alert emails |
| `apps/sftp-poller` | Poll schedule, stability check, claim to S3 + `files`, rename to `.end`, F007 for late files |
| `apps/file-processor` | Validates and pairs MMSG/MDN, splits languages into encrypted messages and chunks, 8:30 PM cut-off |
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
pnpm dev:poller            # in one terminal
pnpm dev:processor         # in another
pnpm local:drop --channel sms        # puts a sample MMSG + MDN pair in today's SFTP folder
pnpm local:check           # today's files, campaigns, languages and message counts
```

With the local accounts' 1-minute schedule a dropped pair is picked up after about two
minutes (two unchanged checks two intervals apart), renamed to `.end`, and split into
messages a few seconds later. To try the evening rules, set `CLOCK_NOW` in `.env.local`
(e.g. `2026-12-02T20:29:00+05:30`); the clock keeps moving from there.

Rejected files get `<file>_ERROR.csv` in `<report_client_folder>/<dd-mm-yyyy>/` on the
client's SFTP server, and an alert email (SES; on Floci it is accepted but not delivered).

Use the AWS CLI against Floci to look around, e.g.
`aws --endpoint-url http://localhost:4566 sqs list-queues`. To start clean: `pnpm local:down`,
then `local:up` and `local:bootstrap` again.

## From Floci to AWS

The same image runs in both places. Only these settings change:

| Setting | Local (Floci) | AWS |
| --- | --- | --- |
| `AWS_ENDPOINT_URL` | `http://localhost:4566` | unset: the SDK talks to AWS |
| Credentials | `AWS_ACCESS_KEY_ID=test` | ECS task role |
| PostgreSQL | `PG_URL=postgres://…` | `PG_SECRET_ARN` (RDS-managed secret), TLS verified with the RDS CA bundle baked into the image |
| Account config | `CONFIG_DB_URI=mongodb://localhost…` | `CONFIG_DB_SECRET_ARN` (existing DocumentDB, read-only) |
| Redis | `redis://localhost:6379` | ElastiCache (Valkey) endpoint |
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
so no Docker is needed for them. CI also builds every image and runs the pickup end to end
on the Floci stack: bootstrap, drop both sample campaigns, run the Poller and File
Processor, and wait until both campaigns are RUNNING.

## Build an image

```bash
docker build --build-arg APP=<service-or-tool> -t scm-<name> .
```

`scripts/build-app.mjs` bundles the entry point with esbuild into `dist/<name>/main.mjs`.

## Build steps

1. Foundations: shared packages, schema, local stack ✓
2. Pickup: SFTP Poller, File Processor ✓
3. Sending: Campaign Pacer, Sender, Kaleyra clients
4. DLRs: Receiver, Processor, Callback sender
5. Reports: Report Builder, summary emails
6. Campaign control: API and UI
7. AWS infrastructure (CDK)
