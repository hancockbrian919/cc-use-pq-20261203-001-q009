export const schema = `
CREATE TABLE cases (
  id TEXT PRIMARY KEY,
  applicant TEXT NOT NULL,
  origin TEXT NOT NULL,
  owner TEXT NOT NULL,
  title TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('fast', 'standard')),
  phase TEXT NOT NULL CHECK (phase IN ('submitted', 'review', 'correction', 'closed')),
  version INTEGER NOT NULL CHECK (version > 0),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  clock TEXT,
  correction TEXT,
  resolution TEXT
) STRICT;
CREATE INDEX cases_by_owner ON cases(owner, id);
CREATE INDEX cases_by_applicant ON cases(applicant, id);

CREATE TABLE events (
  case_id TEXT NOT NULL REFERENCES cases(id),
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  station TEXT,
  at TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (case_id, version)
) STRICT;

CREATE TABLE commands (
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_id)
) STRICT;

CREATE TABLE attachments (
  case_id TEXT NOT NULL REFERENCES cases(id),
  slot TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  by_actor TEXT NOT NULL,
  at TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes BLOB NOT NULL,
  sha TEXT NOT NULL,
  PRIMARY KEY (case_id, slot, revision)
) STRICT;

CREATE TABLE handoffs (
  case_id TEXT NOT NULL REFERENCES cases(id),
  id TEXT NOT NULL,
  sender TEXT NOT NULL,
  target TEXT NOT NULL,
  offered_at TEXT NOT NULL,
  responded_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('offered','accepted','declined','withdrawn')),
  packet TEXT NOT NULL,
  response TEXT,
  PRIMARY KEY (case_id, id),
  CHECK (sender <> target),
  CHECK ((status = 'offered') = (responded_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX active_handoff ON handoffs(case_id) WHERE status = 'offered';
CREATE INDEX handoffs_by_target ON handoffs(target, case_id) WHERE status = 'offered';

CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  destination TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  deliver_by TEXT,
  lease_actor TEXT,
  lease_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  confirmed_at TEXT,
  confirmation TEXT,
  CHECK ((lease_actor IS NULL) = (lease_id IS NULL)),
  CHECK ((lease_id IS NULL) = (deliver_by IS NULL)),
  CHECK ((confirmed_at IS NULL) = (confirmation IS NULL)),
  CHECK (confirmed_at IS NULL OR lease_id IS NULL),
  FOREIGN KEY (case_id, event_version) REFERENCES events(case_id, version),
  UNIQUE (case_id, event_version, destination)
) STRICT;
CREATE INDEX receipts_by_destination ON receipts(destination, available_at, issued_at, id)
 WHERE confirmed_at IS NULL;
`;
