/**
 * Initial schema. Every column has a reader (see the LLD's field review). In `messages`,
 * columns are ordered 8-byte, 16-byte, 4-byte, 2-byte, then variable-length, so PostgreSQL
 * adds no alignment padding; nothing that changes after insert is indexed, so status
 * updates stay HOT (rewritten in place without touching an index).
 */
export default /* sql */ `
CREATE TABLE campaigns (
  id                  int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id          text        NOT NULL,
  campaign_key        text        NOT NULL,
  mmsg_sha256         bytea,                       -- null while waiting for the MMSG file
  day                 date        NOT NULL,
  channel             smallint    NOT NULL,        -- 1 SMS, 2 WhatsApp
  status              smallint    NOT NULL,
  msg_id_prefix       uuid,
  key_id              text        NOT NULL,        -- data key for payload encryption, <org>:<yyyymmdd>
  projected_finish_at timestamptz,
  report_due_at       timestamptz NOT NULL,
  report_written_at   timestamptz,
  report_dirty        boolean     NOT NULL DEFAULT false,
  CONSTRAINT campaigns_key UNIQUE NULLS NOT DISTINCT (account_id, campaign_key, mmsg_sha256)
);
CREATE INDEX campaigns_account_day ON campaigns (account_id, day);
CREATE INDEX campaigns_report_due ON campaigns (report_due_at) WHERE report_written_at IS NULL OR report_dirty;

CREATE TABLE files (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id   text        NOT NULL,
  day          date        NOT NULL,
  name         text        NOT NULL,
  type         smallint    NOT NULL,              -- 1 MMSG, 2 MDN
  campaign_key text        NOT NULL,
  language     text,
  sha256       bytea       NOT NULL,
  status       smallint    NOT NULL DEFAULT 0,    -- 0 CLAIMED, 1 ACCEPTED, 2 REJECTED
  error_code   smallint,
  picked_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT files_key UNIQUE (account_id, name, sha256)
);
CREATE INDEX files_account_day ON files (account_id, day);

CREATE TABLE campaign_languages (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   int      NOT NULL REFERENCES campaigns,
  language      text     NOT NULL,
  lang_code     text,                             -- WhatsApp only
  dlr_url       text     NOT NULL,
  template      text     NOT NULL,                -- SMS text or WhatsApp template name
  template_id   text,                             -- DLT ID, SMS only
  header        text,                             -- SMS sender
  cta           text,                             -- WhatsApp defaults
  image         text,
  var_names     text[]   NOT NULL DEFAULT '{}',   -- variable columns, in payload order
  mdn_file_id   int REFERENCES files,
  status        smallint NOT NULL,
  rows_total    int,
  rows_rejected int,
  final_counts  int[],                            -- report recount: [0..7] by status code, [8] STOP
  CONSTRAINT campaign_languages_key UNIQUE (campaign_id, language)
);

CREATE TABLE chunks (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id      int         NOT NULL REFERENCES campaigns,
  campaign_lang_id int         NOT NULL REFERENCES campaign_languages,
  seq              int         NOT NULL,          -- position in the language, for idempotent splits
  account_id       text        NOT NULL,          -- the Pacer's hot query filters by account
  day              date        NOT NULL,          -- partition holding its messages
  size             smallint    NOT NULL,
  status           smallint    NOT NULL DEFAULT 0,
  cursor           smallint    NOT NULL DEFAULT -1,   -- last row handed to Kaleyra
  lease_until      timestamptz,                   -- SENDING: Sender's lease; ENQUEUED: claim deadline
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chunks_key UNIQUE (campaign_lang_id, seq)
);
CREATE INDEX chunks_open ON chunks (account_id, status) WHERE status < 3;
CREATE INDEX chunks_campaign ON chunks (campaign_id, id);

-- 1 crore rows a day, one partition per IST day (see ensure_message_partitions)
CREATE TABLE messages (
  submit_at  timestamptz,
  done_at    timestamptz,
  msisdn     bigint   NOT NULL,
  sftp_key   uuid     NOT NULL,                   -- sftp_msg_id without the campaign prefix
  day        date     NOT NULL,
  chunk_id   int      NOT NULL,
  n          smallint NOT NULL,                   -- row position in the chunk
  status     smallint NOT NULL DEFAULT 0,
  flags      smallint NOT NULL DEFAULT 0,         -- forwarded statuses, 16 = callback failed
  err        smallint,                            -- error_catalog.id
  payload    bytea    NOT NULL,                   -- AES-GCM ciphertext and tag of the variables
  submit_id  text,                                -- Kaleyra's message ID; for SMS the UUID before ':1'
  sftp_raw   text,                                -- only for IDs outside the usual pattern
  PRIMARY KEY (day, chunk_id, n),
  CONSTRAINT messages_sftp_key UNIQUE (day, sftp_key)
) PARTITION BY RANGE (day);

CREATE TABLE rejected_rows (
  campaign_lang_id int      NOT NULL REFERENCES campaign_languages,
  row_no           int      NOT NULL,
  msisdn           text,                          -- as given, since it failed validation
  sftp_msg_id      text,
  code             smallint NOT NULL,             -- R-code number + 100
  PRIMARY KEY (campaign_lang_id, row_no)
);

CREATE TABLE error_catalog (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel     smallint NOT NULL,
  code        text,                               -- null for non-failure descriptions
  description text,
  CONSTRAINT error_catalog_key UNIQUE NULLS NOT DISTINCT (channel, code, description)
);

CREATE TABLE data_keys (
  id            text PRIMARY KEY,                 -- <org_id>:<yyyymmdd>
  encrypted_key bytea NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wa_templates (
  account_id     text     NOT NULL,
  name           text     NOT NULL,
  lang_code      text     NOT NULL,
  body_params    smallint NOT NULL,
  has_url_button boolean  NOT NULL DEFAULT false,
  PRIMARY KEY (account_id, name, lang_code)
);

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id int         NOT NULL,
  user_id     text        NOT NULL,
  action      smallint    NOT NULL,               -- 1 STOP, 2 RESUME, 3 REJECT
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_campaign ON audit_log (campaign_id, at);

CREATE TABLE orphan_dlr (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  received_at timestamptz NOT NULL,
  channel     smallint    NOT NULL,
  raw         jsonb       NOT NULL
);

-- Message status transitions; mirrors APPLIES_FROM in @scm/core (a test checks they agree).
-- Codes: 0 QUEUED, 1 SUBMITTED, 2 SUBMIT_UNKNOWN, 3 SENT, 4 DELIVERED, 5 READ, 6 FAILED, 7 REJECTED
CREATE FUNCTION msg_can_apply(next smallint, cur smallint) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE next
    WHEN 1 THEN cur IN (0, 2)
    WHEN 2 THEN cur = 0
    WHEN 3 THEN cur IN (0, 1, 2)
    WHEN 4 THEN cur IN (0, 1, 2, 3)
    WHEN 5 THEN cur IN (0, 1, 2, 3, 4)
    WHEN 6 THEN cur IN (0, 1, 2, 3)
    WHEN 7 THEN cur = 0
    ELSE false
  END
$$;

-- One partition per IST day; fillfactor 80 leaves room on each page for HOT updates.
CREATE FUNCTION ensure_message_partitions(start_day date, days int) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  d date;
  part text;
  created int := 0;
BEGIN
  FOR i IN 0 .. days - 1 LOOP
    d := start_day + i;
    part := 'messages_p' || to_char(d, 'YYYYMMDD');
    IF to_regclass(part) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF messages FOR VALUES FROM (%L) TO (%L) WITH (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.02)',
        part, d, d + 1);
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END
$$;

-- Dropping a day is instant and needs no vacuum.
CREATE FUNCTION drop_message_partitions(before_day date) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  dropped int := 0;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'messages'
      AND c.relname ~ '^messages_p[0-9]{8}$'
      AND to_date(substr(c.relname, 11), 'YYYYMMDD') < before_day
  LOOP
    EXECUTE format('DROP TABLE %I', r.relname);
    dropped := dropped + 1;
  END LOOP;
  RETURN dropped;
END
$$;
`;
