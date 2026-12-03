# SFTP Campaign Messaging

Picks campaign files (MMSG + MDN) from each client's SFTP folder, sends SMS and WhatsApp
messages through Kaleyra between 9 AM and 9 PM IST, forwards every delivery status to the
client's `dlr_url`, and writes one report per campaign back to SFTP in today's exact format.

Node.js 24 + TypeScript, one pnpm monorepo, ECS Fargate in `ap-south-1`. You develop and test
it on your machine against [Floci](https://floci.io) (AWS services on `localhost:4566`) and
containers for everything else; the same code then runs on AWS with different settings.

**Contents**

1. [Installing the tools](#installing-the-tools)
2. [Getting the code](#getting-the-code)
3. [Running it locally, step by step](#running-it-locally-step-by-step)
4. [Testing](#testing)
5. [Everyday commands](#everyday-commands)
6. [How the local stack behaves](#how-the-local-stack-behaves)
7. [Fixing problems](#fixing-problems)
8. [Layout](#layout), [From Floci to AWS](#from-floci-to-aws), [Deploy to AWS](#deploy-to-aws),
   [Build an image](#build-an-image), [Build steps](#build-steps)

## Installing the tools

You need four tools, plus the AWS CLI if you'll look inside Floci or deploy. Everything else
(PostgreSQL, MongoDB, Valkey, the SFTP server, the AWS services, the Kaleyra mock, the AWS CDK)
comes as containers or as packages that `pnpm install` fetches, so don't install those on your
machine.

| Tool                                                                               | Version                      | What it's for                                   | Check with                                  |
| ---------------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------- | ------------------------------------------- |
| Git                                                                                | any recent                   | getting and updating the code                   | `git --version`                             |
| Node.js                                                                            | **24** (the repo's `.nvmrc`) | running the services, scripts and tests         | `node --version` → `v24.…`                  |
| pnpm                                                                               | **10**, through Corepack     | installing packages, running every command here | `pnpm --version` → `10.…` (inside the repo) |
| Docker Desktop (Windows, macOS) or Docker Engine (Linux), with Compose v2 or newer | recent                       | the local stack's containers                    | `docker compose version` → v2 or newer      |
| AWS CLI v2                                                                         | optional                     | looking inside Floci; deploying to AWS          | `aws --version`                             |

Your machine needs about 8 GB of RAM, 5 GB of free disk, and these ports free: 4566, 15432, 17017, 16379, 2222, 8081, 8082 (containers), 8090 and 8092
(DLR Receiver and Campaign API).

### Windows 10 or 11

Use PowerShell or Command Prompt. Steps 1 and 3 need a terminal opened with **Run as
administrator**.

1. Install WSL 2, which Docker Desktop runs on, and restart the computer when it asks:

   ```powershell
   wsl --install
   ```

2. Install Git, Docker Desktop and nvm-windows (a Node.js version manager):

   ```powershell
   winget install --id Git.Git -e
   winget install --id Docker.DockerDesktop -e
   winget install --id CoreyButler.NVMforWindows -e
   ```

   Restart the computer if the Docker Desktop installer asks. Then open a new terminal (as
   administrator), so that `git` and `nvm` are on your `PATH`.

3. Install Node.js 24 and turn on Corepack, which provides pnpm:

   ```powershell
   nvm install 24
   nvm use 24
   corepack enable
   ```

   If `corepack enable` fails with `EPERM`, the terminal isn't running as administrator. As a
   fallback, `npm install -g pnpm@10` also works.

4. Start **Docker Desktop** from the Start menu, accept its terms, and wait until it shows
   **Engine running**. Leave **Use the WSL 2 based engine** on (the default).

5. Optional: `winget install --id Amazon.AWSCLI -e`

6. Open a new terminal (no administrator needed from here on) and check:

   ```powershell
   git --version
   node --version
   docker compose version
   ```

### macOS

1. Install [Homebrew](https://brew.sh) if you don't have it:

   ```bash
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
   ```

2. Install Git, fnm (a Node.js version manager) and Docker Desktop:

   ```bash
   brew install git fnm
   brew install --cask docker
   ```

3. Load fnm in your shell, then install Node.js 24 and turn on Corepack:

   ```bash
   echo 'eval "$(fnm env --use-on-cd --shell zsh)"' >> ~/.zshrc
   source ~/.zshrc
   fnm install 24
   fnm default 24
   corepack enable
   ```

4. Start Docker Desktop (`open -a Docker`), and wait until it shows **Engine running**.

5. Optional: `brew install awscli`

6. Check: `git --version`, `node --version` and `docker compose version`.

### Linux (Ubuntu or Debian)

1. Install Git and Docker Engine with the Compose plugin, and let your user run Docker:

   ```bash
   sudo apt-get update
   sudo apt-get install -y git curl unzip
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker "$USER"
   ```

   Log out and back in, so that `docker` works without `sudo`.

2. Install fnm, then Node.js 24, and turn on Corepack:

   ```bash
   curl -fsSL https://fnm.vercel.app/install | bash
   source ~/.bashrc
   fnm install 24
   fnm default 24
   corepack enable
   ```

3. Optional, the AWS CLI (use `aarch64` instead of `x86_64` on an ARM machine):

   ```bash
   curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o awscliv2.zip
   unzip awscliv2.zip
   sudo ./aws/install
   ```

4. Check: `git --version`, `node --version` and `docker compose version`.

## Getting the code

```bash
git clone https://github.com/taral-sojitra/sftp-campaign-messaging.git
cd sftp-campaign-messaging
pnpm --version
pnpm install
```

The first `pnpm` command may ask to download pnpm 10.28.0 (the version the repo pins); answer
`Y`. `pnpm --version` then prints `10.28.0`, and `pnpm install` ends with `Done in …`.

To update later: `git pull`, then `pnpm install` again.

## Running it locally, step by step

Every command below runs from the repository folder, and works the same in PowerShell,
Command Prompt, Git Bash, macOS and Linux terminals.

1. **Check your machine.**

   ```bash
   pnpm local:doctor
   ```

   Every line under **Software** must show ✓. The other sections show ✗ until you finish the
   next steps; each ✗ says what to do.

2. **Create the SFTP key pair** that the local SFTP server trusts:

   ```bash
   pnpm local:keys
   ```

   It prints `Created …/infra/local/sftp/client_key and …client_key.pub`.

3. **Create your settings file**, `.env.local`, from the example:

   ```bash
   pnpm local:env
   ```

   Messages are only sent between 9:00 AM and 8:59:30 PM IST. To work outside those hours,
   run `pnpm local:env --clock 10:00` instead: the services then start their clock at 10:00
   IST today (and it keeps moving). `pnpm local:env --clock off` removes it.

4. **Start the containers** (Floci, PostgreSQL, MongoDB, Valkey, SFTP, the Kaleyra mock and
   the client's webhook mock):

   ```bash
   pnpm local:up
   pnpm local:doctor
   ```

   The first time, Docker downloads the images, which takes a few minutes. `pnpm local:doctor`
   should now end with `All good.`; if not, each ✗ line says what to fix.

5. **Create the AWS resources, database and accounts** (S3 bucket, queues with their DLQs, KMS
   key, secrets, settings, the schema, and two client accounts in MongoDB):

   ```bash
   pnpm local:bootstrap
   ```

   It ends with `Local stack is ready.` You can run it again at any time, for example after a
   `git pull`: it applies new migrations and resets the local settings, secrets and accounts
   (which also signs you out of the campaign UI).

6. **Start all nine services** in one terminal. Leave it running, and open a second terminal
   (in the same folder) for the next steps:

   ```bash
   pnpm local:run
   ```

   Each output line starts with the service's name (`poller`, `processor`, `pacer`, `sender`,
   `receiver`, `dlr`, `callbacks`, `reports`, `api`). Ctrl+C stops them all.

7. **Drop the sample campaigns** into today's SFTP folders:

   ```bash
   pnpm local:drop --channel sms
   pnpm local:drop --channel whatsapp
   ```

8. **Follow them until they're sent and delivered** (about 3 minutes: pickup waits for two
   unchanged sightings, one minute apart):

   ```bash
   pnpm local:check --expect 2 --status DONE --delivered 5 --wait 480
   ```

   It prints today's files and campaigns. Both campaigns show `DONE` and 5 messages
   `delivered` in all (3 SMS, 2 WhatsApp).

9. **Open the campaign UI** at <http://localhost:8092>, and sign in as `sms@local.test` (or
   `whatsapp@local.test`) with the password `local-password`. You see the day: a one-line
   summary, the 9 AM to 9 PM ruler, and each campaign with its delivery band and any warning
   (won't finish by 9 PM, many sends failed, many rows failed checks). Filter or search the
   list, then open a campaign for its counts per language, why messages failed, its files and
   its history. Once the report is written, **Download report** gets the CSV.

10. **Write the reports now** instead of waiting for 11:30 PM:

    ```bash
    pnpm ops:report --day today
    ```

    The reports appear in `infra/local/sftp/data/reports/<dd-mm-yyyy>/local-sms-1/` and
    `…/local-wa-1/`.

11. **See what the mocks received**: Kaleyra send requests at
    <http://localhost:8081/__admin/requests>, and the callbacks to the client's `dlr_url` at
    <http://localhost:8082/__admin/requests>.

12. **Stop.** Press Ctrl+C in the `local:run` terminal, then either:

    - `pnpm local:stop` stops the containers and keeps their data. Next time, run
      `pnpm local:up` and then `pnpm local:run`.
    - `pnpm local:down` removes the containers and the database data. Next time, run
      `pnpm local:up`, `pnpm local:bootstrap` and then `pnpm local:run`.

After a `git pull`, run `pnpm install` and `pnpm local:bootstrap` (it applies new database
migrations) before `pnpm local:run`.

## Testing

### Unit tests (no Docker needed)

```bash
pnpm typecheck
pnpm test
```

`pnpm test` ends with `Test Files … passed`. The database tests run the real migrations and
SQL on PostgreSQL in-process (PGlite), and the SFTP tests use an in-process SFTP server, so
they need no containers. To run one folder's tests: `pnpm test apps/sender`.

### End-to-end test on the local stack

Steps 4–10 above are the end-to-end test: with the stack and services running, drop both
samples, wait for `local:check` to pass, and write the reports. CI runs exactly this on every
push, and also checks that the Kaleyra mock got 3 SMS and 2 WhatsApp requests, that the client
mock got 5 DELIVERED callbacks with its `X-API-KEY`, that the Campaign API signs in a local user
and shows only that user's campaign, and that both reports have today's format.

### Load test

With the stack and services running:

```bash
pnpm load:test
```

It makes a load-test account (`load-sms-1`), drops one campaign of 20,000 generated rows,
slows the Kaleyra mock to 150 ms per call, and follows the campaign to its report. It prints
how long each phase took after the drop, the send rate the account reached against its TPS
(average, steady and peak per second), DLR and callback throughput, and whether anything
failed or reached a DLQ. It saves the result to `load-test-results/` and exits with 1 if a
check fails.

```bash
pnpm load:test --rows 3000                       # quick: what CI runs
pnpm load:test --accounts 5 --rows 50000         # 5 accounts at once: fairness and total rate
pnpm load:test --channel whatsapp --tps 80 --latency-ms 300
```

It only talks to the local Kaleyra mock (it refuses any other `KALEYRA_BASE_URL`), and only
inside the send window (see step 3). On a laptop it measures the code path, not AWS capacity.
To run a bigger one without your laptop, start the **load-test** workflow from the GitHub
Actions tab; the result appears as the run's summary.

Results on a GitHub runner (4 vCPU, with every service and container on it, one process per
service):

| Load                                       | Kaleyra mock | Result                                                                                            |
| ------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------- |
| 1 SMS account, 3,000 rows, 100 TPS         | 150 ms       | 100/s steady                                                                                      |
| 1 WhatsApp account, 5,000 rows, 80 TPS     | 300 ms       | 80/s steady                                                                                       |
| 3 SMS accounts × 10,000 rows, 100 TPS each | 150 ms       | 100/s each                                                                                        |
| 5 SMS accounts × 20,000 rows, 100 TPS each | 150 ms       | 92–99/s each, about 470/s in all; DLRs up to 429/s, callbacks up to 656/s; all 1,00,000 delivered |

### Infrastructure checks

```bash
cd infra/cdk
npx cdk synth --all -c env=prod -c config=env/example.json --quiet
cd ../..
pnpm --filter @scm/infra floci
```

The first command builds the CloudFormation templates for production from the example
settings with the AWS Solutions checks on, and fails with the list of findings if any check
fails without a recorded reason. The second, with the local stack up, deploys the foundation stack (keys, bucket, queues, settings,
secrets) to Floci and checks it against what the services expect.

### The Docker image

```bash
docker build --build-arg APP=all -t scm .
```

This builds the image AWS runs, with every service and tool in it.

## Everyday commands

| Command                                                   | What it does                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `pnpm local:doctor`                                       | Checks tools, ports, containers and logins; says what to fix                                                                |
| `pnpm local:keys`                                         | Creates the local SFTP key pair (once)                                                                                      |
| `pnpm local:env`                                          | Creates `.env.local`; `--clock 10:00` or `--clock off` sets or removes `CLOCK_NOW`; `--force` starts again from the example |
| `pnpm local:up` / `local:stop` / `local:down`             | Starts the containers / stops them and keeps data / removes them and their data                                             |
| `pnpm local:bootstrap`                                    | Creates queues, bucket, keys, secrets, settings, schema and local accounts (safe to repeat)                                 |
| `pnpm local:run`                                          | Runs all nine services in one terminal                                                                                      |
| `pnpm dev:<service>`                                      | Runs one service: `poller`, `processor`, `pacer`, `sender`, `receiver`, `dlr`, `callbacks`, `reports`, `api`                |
| `pnpm local:drop --channel sms\|whatsapp`                 | Drops a sample campaign into today's SFTP folder                                                                            |
| `pnpm local:check`                                        | Prints today's files, campaigns and message statuses (`--expect`, `--status`, `--delivered`, `--wait` to wait for them)     |
| `pnpm load:test`                                          | Load test through the mocks                                                                                                 |
| `pnpm ops:report --day today` or `<campaign_key>`         | Writes reports now                                                                                                          |
| `pnpm ops:resume-account <account>`                       | Unpauses an account after a Kaleyra account error is fixed                                                                  |
| `pnpm ops:replay-callbacks <account> <from-day> [to-day]` | Sends again callbacks that gave up                                                                                          |
| `pnpm db:migrate`                                         | Applies database migrations only                                                                                            |
| `pnpm typecheck`, `pnpm test`                             | Type checks and unit tests                                                                                                  |

## How the local stack behaves

- **Sending** goes to the Kaleyra mock (WireMock on port 8081). It accepts every message and,
  a second later, posts a DELIVERED DLR to the DLR Receiver on port 8090. Callbacks then go to
  the client mock on port 8082.
- **Pickup** happens about two minutes after a drop with the local accounts' 1-minute
  schedule: two unchanged sightings one interval apart. The files are renamed to `.end` and
  split into messages a few seconds later.
- **Evening rules**: to try the 8:30 PM cut-off or the 9 PM window close, run
  `pnpm local:env --clock 20:29` and restart `pnpm local:run`.
- **Rejected files** get `<file>_ERROR.csv` in the client's reports folder and an alert email
  (SES on Floci accepts it but doesn't deliver it). `reports/` sits beside `sms/` and
  `whatsapp/`: `/sftpprod.campaigns/sms/acme` reports to
  `/sftpprod.campaigns/reports/<dd-mm-yyyy>/acme/`.
- **Reports** are due at 11:30 PM IST on the campaign's day for SMS, and the next day for
  WhatsApp. `pnpm ops:report` writes them now, or again after a fix.
- **When Kaleyra refuses an account** (low balance, bad key or sender), its campaigns pause and
  unsent messages stay queued. Once it's fixed: `pnpm ops:resume-account <account>`.
- **When a client's `dlr_url` was down** long enough for callbacks to give up (flag 16), replay
  them once it's back: `pnpm ops:replay-callbacks <account> <from-day> [to-day]`.

### Using the campaign API

The UI at <http://localhost:8092> uses this API. For scripts and tests (`-c` and `-b` keep the
session cookie in the file `jar`):

```bash
curl -c jar -H "content-type: application/json" -d "{\"email\":\"sms@local.test\",\"password\":\"local-password\"}" localhost:8092/v1/auth/login
curl -b jar "localhost:8092/v1/campaigns?date=02-12-2026"
curl -b jar localhost:8092/v1/campaigns/1
curl -b jar localhost:8092/v1/campaigns/1/failures
curl -b jar -o report.csv localhost:8092/v1/campaigns/1/report
curl -b jar -X POST -H "content-type: application/json" -d "{}" localhost:8092/v1/campaigns/1/stop
curl -b jar -X POST -H "content-type: application/json" -d "{\"confirm\":true}" localhost:8092/v1/campaigns/1/reject
```

On Windows, run these in Command Prompt or Git Bash; in PowerShell, `curl` is another command,
so type `curl.exe`.

### Looking inside Floci

With the AWS CLI installed, create a profile for Floci once:

```bash
aws configure set aws_access_key_id test --profile floci
aws configure set aws_secret_access_key test --profile floci
aws configure set region ap-south-1 --profile floci
```

Then, for example:

```bash
aws --profile floci --endpoint-url http://localhost:4566 sqs list-queues
aws --profile floci --endpoint-url http://localhost:4566 s3 ls s3://sftp-campaign-local --recursive
```

## Fixing problems

Run `pnpm local:doctor` first. It checks the tools, whether your copy is behind `origin/main`,
which PostgreSQL, MongoDB or Redis is installed on the machine itself, which programs listen on
each port, and whether each container accepts the stack's logins. Every ✗ line says what to do.

| What you see                                                                                                             | What to do                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node --version` isn't 24                                                                                                | Windows: `nvm use 24` in an administrator terminal. macOS and Linux: `fnm use 24` (or `fnm default 24`).                                                                                                                                                                                                                                |
| `pnpm` isn't found, or `corepack enable` fails with `EPERM`                                                              | Open the terminal as administrator (Windows) and run `corepack enable` again, or `npm install -g pnpm@10`. Then open a new terminal.                                                                                                                                                                                                    |
| `Docker is not running` or `error during connect`                                                                        | Start Docker Desktop and wait for **Engine running**. On Linux: `sudo systemctl start docker`.                                                                                                                                                                                                                                          |
| `permission denied … docker.sock` (Linux)                                                                                | `sudo usermod -aG docker "$USER"`, then log out and back in.                                                                                                                                                                                                                                                                            |
| Docker Desktop asks for WSL, or won't start (Windows)                                                                    | `wsl --install` in an administrator terminal, restart, then start Docker Desktop.                                                                                                                                                                                                                                                       |
| `password authentication failed for user "postgres"`                                                                     | A PostgreSQL installed on your machine answered instead of the container, or `.env.local` is old. Run `pnpm local:env --force`; the containers use ports 15432 (PostgreSQL), 17017 (MongoDB) and 16379 (Valkey).                                                                                                                        |
| `bind: An attempt was made to access a socket in a way forbidden by its access permissions` on `pnpm local:up` (Windows) | Windows reserves that port for Hyper-V or WSL. `pnpm local:doctor` lists the reserved ones. In an administrator terminal run `net stop winnat` and then `net start winnat`, then `pnpm local:up` again. If the port stays reserved, change the left-hand port in `infra/local/docker-compose.yml` and the matching URL in `.env.local`. |
| `port is already allocated` on `pnpm local:up`                                                                           | Something else uses 4566, 2222, 8081 or 8082. Stop it, or change the left-hand port in `infra/local/docker-compose.yml` and the matching URL in `.env.local`. For 8090 or 8092, set `DLR_PORT` or `API_PORT` in `.env.local`.                                                                                                           |
| Nothing is picked up after a drop                                                                                        | Wait 2–3 minutes (two sightings), check that `pnpm local:run` is still running, and run `pnpm local:check`.                                                                                                                                                                                                                             |
| Picked up, but nothing is sent                                                                                           | You're outside 9 AM to 9 PM IST: `pnpm local:env --clock 10:00`, then restart `pnpm local:run`.                                                                                                                                                                                                                                         |
| Tests fail on Windows comparing file text                                                                                | Your copy was checked out with CRLF line endings before the repo's `.gitattributes` existed. Clone the repo again (new copies get LF).                                                                                                                                                                                                  |
| Anything else                                                                                                            | Start from scratch: `pnpm local:down`, `pnpm local:up`, `pnpm local:bootstrap`, `pnpm local:run`.                                                                                                                                                                                                                                       |

## Layout

| Folder                   | Contents                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`          | IST clock and send window, message keys (`ref`), status codes and transitions                                                                                             |
| `packages/config`        | Environment settings, AWS client factory (Floci or AWS), queue names, SSM settings, account config from DocumentDB                                                        |
| `packages/csv`           | MMSG and MDN parsers, row validation, SMS filling, report and summary writers                                                                                             |
| `packages/crypto`        | Envelope encryption: KMS data key per org per day, AES-256-GCM                                                                                                            |
| `packages/db`            | PostgreSQL migrations, daily partitions, retention, DLR update SQL                                                                                                        |
| `packages/observability` | JSON logger with masking, CloudWatch EMF metrics                                                                                                                          |
| `packages/sftp`          | SFTP client (key auth, pinned host key) and an in-process SFTP server for tests                                                                                           |
| `packages/runtime`       | Service start-up (one context from the environment), SQS consumer, Redis locks and token bucket, campaign state, counters, S3, alert emails                               |
| `packages/kaleyra`       | Kaleyra SMS (v1) and WhatsApp (v2) clients, what each result means (accepted, retry, unknown, account, message), and DLR normalising                                      |
| `apps/sftp-poller`       | Poll schedule, stability check, claim to S3 + `files`, rename to `.end`, F007 for late files                                                                              |
| `apps/file-processor`    | Validates and pairs MMSG/MDN, splits languages into encrypted messages and chunks, 8:30 PM cut-off                                                                        |
| `apps/campaign-pacer`    | Queues chunks within each account's budget, stuck-chunk sweep, campaign DONE, 9 PM window close (STOP or FAIL)                                                            |
| `apps/sender`            | Sends chunks to Kaleyra in batches of 10 under the account's TPS; never resends when the outcome is unknown                                                               |
| `apps/dlr-receiver`      | HTTP endpoints for Kaleyra's SMS and WhatsApp callbacks: checks X-Callback-Key, queues them in batches of 10                                                              |
| `apps/dlr-processor`     | Applies DLRs by the transition table, 10 per statement, and queues each status once for the client                                                                        |
| `apps/callback-sender`   | One queue per account to the client's `dlr_url`, with today's payload, retries and a circuit breaker                                                                      |
| `apps/report-builder`    | Campaign report in today's format to the client's reports folder (and S3), summary email with CSV                                                                         |
| `apps/campaign-api`      | Sign-in with the portal email and password, campaigns by day with live counts, Stop, Resume and Reject, and the browser UI (`ui/`, React) it serves                       |
| `scripts/`               | Local bootstrap, sample drops, `db-migrate`, ops tools, the esbuild bundler                                                                                               |
| `infra/local`            | Docker Compose stack: Floci, PostgreSQL, MongoDB, Valkey, SFTP, Kaleyra and webhook mocks                                                                                 |
| `infra/cdk`              | AWS CDK app: foundation (keys, bucket, queues, settings, secrets), network, data (RDS, Valkey), services (ECS, ALB, WAF, scaling, migrations, alarms), GitHub deploy role |
| `samples/`               | Anonymized SMS and WhatsApp files used by tests and local runs                                                                                                            |

## From Floci to AWS

The same image runs in both places. Only these settings change:

| Setting            | Local (Floci)                                   | AWS                                                                                                                                      |
| ------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `AWS_ENDPOINT_URL` | `http://localhost:4566`                         | unset: the SDK talks to AWS                                                                                                              |
| Credentials        | `AWS_ACCESS_KEY_ID=test`                        | ECS task role                                                                                                                            |
| PostgreSQL         | `PG_URL=postgres://…@127.0.0.1:15432/…`         | `PG_SECRET_ARN` (`sftp-campaign/<env>/postgres`, attached to the RDS instance), TLS verified with the RDS CA bundle baked into the image |
| Account config     | `CONFIG_DB_URI=mongodb://localhost…`            | `CONFIG_DB_SECRET_ARN` (existing DocumentDB, read-only)                                                                                  |
| Redis              | `redis://127.0.0.1:16379`                       | ElastiCache (Valkey) endpoint, `rediss://` (TLS)                                                                                         |
| Kaleyra            | `KALEYRA_BASE_URL=http://localhost:8081` (mock) | default `https://api.in.kaleyra.io`                                                                                                      |
| `QUEUE_PREFIX`     | `local-`                                        | `<env>-` (e.g. `staging-`, `prod-`)                                                                                                      |

Promotion path: local (Floci) → staging (AWS, Kaleyra test account) → production, account by
account using each account's `custom_fields.v2.pickup_owner` switch.

## Deploy to AWS

`infra/cdk` defines each environment as five stacks, `Scm-<env>-Foundation`, `-Network`,
`-Data`, `-Services` and `-GithubDeploy`, in `ap-south-1`:

- **Foundation**: two KMS keys (message data keys, files), the `sftp-campaign-<env>-<account>`
  bucket (SSE-KMS, versioned, Glacier after 90 days), every queue with its DLQ, the settings
  parameter `/sftp-campaign/<env>/settings`, the DLR callback key and UI session key secrets,
  and the ops alarm topic.
- **Network**: a new VPC (2 AZs, NAT, S3 gateway endpoint, and in production SQS, KMS and
  Secrets Manager endpoints), or the existing VPC that DocumentDB lives in; security groups.
- **Data**: RDS PostgreSQL 16 (Multi-AZ in production, TLS only) and ElastiCache Valkey 8
  (TLS, `noeviction`, failover in production).
- **Services**: one ECS Fargate service per app on Graviton, all from one image; the load
  balancer (`/dlr/*` to the DLR Receiver, everything else to the Campaign API and UI) with WAF
  in production; day and night task counts and queue-age scaling from the LLD; `db-migrate` run
  before every rollout; alarms and a dashboard.

Sizes per environment are in `infra/cdk/src/config.ts`; account details come from
`infra/cdk/env/<env>.json` (copy `env/example.json`). Every synth runs the AWS Solutions
checks (cdk-nag): a finding without a written reason fails it.

**First time, per AWS account**, with administrator credentials for that account in your terminal (`aws configure` or `aws sso login`):

1. `cd infra/cdk && npx cdk bootstrap aws://<account>/ap-south-1`
2. Verify the alert sender address in SES, and request an ACM certificate for the domain.
3. Fill in `env/staging.json` and run `npx cdk deploy --all -c env=staging` once. Note the
   `GithubDeploy` stack's `RoleArn` output and the `Services` stack's `Url`.
4. Create each account's secrets as `sftp-campaign/<env>/<account>/sftp-key`,
   `kaleyra-api-key` and `callback-token`, and put their ARNs in the account's
   `custom_fields.v2`. Point Kaleyra's callback profiles at `<Url>/dlr/kaleyra/sms` and
   `/dlr/kaleyra/whatsapp`, with the `X-Callback-Key` from `sftp-campaign/<env>/dlr-callback-key`.
5. In GitHub, create the environments `staging` and `prod` (add required reviewers to `prod`),
   set in each the variables `DEPLOY_ROLE_ARN` and `SCM_INFRA_CONFIG` (the JSON of
   `env/<env>.json`), and set the repository variable `DEPLOY_ENABLED` to `true`.

After that, every green CI run on `main` deploys staging, and production is deployed from the
Actions tab (deploy, environment `prod`). CloudFormation runs `db-migrate` first and rolls the
services only if it succeeds; a failed rollout rolls back.

**Ops tools in AWS** run as one-off tasks from the same image. The `Services` stack's
`OpsRunTask` output is the full `aws ecs run-task` command; change the command, e.g.
`["node","report-now/main.mjs","--day","today"]` or `["node","resume-account/main.mjs","<account>"]`.

**Check the foundation on Floci**: with the local stack up, `pnpm --filter @scm/infra floci`
deploys the foundation stack to Floci (as `floci-*`, beside the local resources) and checks the
queues, DLQs, settings, secrets and keys against what the services expect. CI does the same.

## Build an image

```bash
docker build --build-arg APP=all -t scm .                       # what AWS runs
docker run --env-file … -e APP=sender scm                       # APP picks the service
docker build --build-arg APP=<service-or-tool> -t scm-<name> .  # one service or tool
```

`scripts/build-app.mjs` bundles each entry point with esbuild into `dist/<name>/main.mjs`
(`all` = every service plus the AWS tools). For `campaign-api` it also builds the UI into
`dist/campaign-api/ui`, which the service serves.

## Build steps

1. Foundations: shared packages, schema, local stack ✓
2. Pickup: SFTP Poller, File Processor ✓
3. Sending: Campaign Pacer, Sender, Kaleyra clients ✓
4. DLRs: Receiver, Processor, Callback sender ✓
5. Reports: Report Builder, summary emails ✓
6. Campaign control: API and UI ✓
7. AWS infrastructure (CDK) ✓
