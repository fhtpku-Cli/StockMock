export const schema = {
  rounds: {
    definition: "CREATE TABLE rounds(id TEXT PRIMARY KEY, active INTEGER NOT NULL, data TEXT NOT NULL)",
    columns: ["id", "active", "data"],
    indexes: { one_active: "CREATE UNIQUE INDEX one_active ON rounds(active) WHERE active=1" },
  },
  requests: {
    definition: "CREATE TABLE requests( id TEXT PRIMARY KEY, payload TEXT NOT NULL, response TEXT NOT NULL)",
    columns: ["id", "payload", "response"],
    indexes: {},
  },
  snapshots: {
    definition:
      "CREATE TABLE snapshots( round_id TEXT NOT NULL, day TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(round_id,day))",
    columns: ["round_id", "day", "data"],
    indexes: {},
  },
  adjustments: {
    definition:
      "CREATE TABLE adjustments( id TEXT PRIMARY KEY, round_id TEXT NOT NULL, symbol TEXT NOT NULL, kind TEXT NOT NULL, effective_date TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(round_id,symbol,kind,effective_date))",
    columns: ["id", "round_id", "symbol", "kind", "effective_date", "data"],
    indexes: {},
  },
  observations: {
    definition: "CREATE TABLE observations(symbol TEXT PRIMARY KEY, data TEXT NOT NULL)",
    columns: ["symbol", "data"],
    indexes: {},
  },
  activated_instruments: {
    definition: "CREATE TABLE activated_instruments(symbol TEXT PRIMARY KEY, data TEXT NOT NULL)",
    columns: ["symbol", "data"],
    indexes: {},
  },
  worker_heartbeat: {
    definition:
      "CREATE TABLE worker_heartbeat( id INTEGER PRIMARY KEY CHECK(id=1), last_success TEXT NOT NULL)",
    columns: ["id", "last_success"],
    indexes: {},
  },
  worker_gaps: {
    definition:
      "CREATE TABLE worker_gaps( id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, markets TEXT, cause TEXT)",
    columns: ["id", "started_at", "ended_at", "markets", "cause"],
    indexes: {},
  },
  review_conclusions: {
    definition:
      "CREATE TABLE review_conclusions( id TEXT PRIMARY KEY, round_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, payload TEXT NOT NULL, data TEXT NOT NULL)",
    columns: ["id", "round_id", "subject_type", "subject_id", "payload", "data"],
    indexes: {
      conclusions_subject:
        "CREATE INDEX conclusions_subject ON review_conclusions(round_id,subject_type,subject_id)",
    },
  },
  plans: {
    definition:
      "CREATE TABLE plans( id TEXT PRIMARY KEY, round_id TEXT NOT NULL, symbol TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL)",
    columns: ["id", "round_id", "symbol", "status", "version", "data"],
    indexes: {
      one_active_plan: "CREATE UNIQUE INDEX one_active_plan ON plans(round_id,symbol) WHERE status='active'",
      plans_round: "CREATE INDEX plans_round ON plans(round_id)",
    },
  },
  plan_alerts: {
    definition:
      "CREATE TABLE plan_alerts( id TEXT PRIMARY KEY, round_id TEXT NOT NULL, plan_id TEXT NOT NULL, version INTEGER NOT NULL, condition TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(plan_id,version,condition))",
    columns: ["id", "round_id", "plan_id", "version", "condition", "data"],
    indexes: { plan_alerts_round: "CREATE INDEX plan_alerts_round ON plan_alerts(round_id)" },
  },
  plan_monitoring: {
    definition:
      "CREATE TABLE plan_monitoring( plan_id TEXT PRIMARY KEY, version INTEGER NOT NULL,data TEXT NOT NULL)",
    columns: ["plan_id", "version", "data"],
    indexes: {},
  },
} as const;

export type TableName = keyof typeof schema;
export const tableNames = Object.keys(schema) as TableName[];
