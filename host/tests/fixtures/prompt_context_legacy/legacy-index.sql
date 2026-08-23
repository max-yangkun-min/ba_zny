PRAGMA page_size = 4096;
PRAGMA user_version = 0;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  intent TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  plan_summary TEXT,
  user_id TEXT,
  solution_id TEXT,
  solution_identity_json TEXT,
  biz_role_id TEXT,
  template_id TEXT,
  entry_type TEXT,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  shared INTEGER NOT NULL DEFAULT 0,
  primary_skill_id TEXT,
  bound_skill_id TEXT,
  replay_state TEXT,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT,
  is_example INTEGER NOT NULL DEFAULT 0,
  memory_enabled INTEGER NOT NULL DEFAULT 1,
  is_persistent INTEGER DEFAULT 1,
  is_headless INTEGER NOT NULL DEFAULT 0,
  session_env TEXT,
  compaction_ratio REAL,
  workspace_id TEXT,
  workspace_path TEXT,
  disable_tools_json TEXT NOT NULL DEFAULT '[]',
  feedback_eligible_entry_id TEXT
);

INSERT INTO sessions (
  id, intent, status, created_at, updated_at,
  solution_id, biz_role_id, template_id, model
) VALUES
  ('legacy-general', '旧通用对话', 'completed', '2026-08-16T00:00:00+00:00', '2026-08-16T00:00:02+00:00', NULL, NULL, NULL, 'fixture-model'),
  ('legacy-ship-attack', '旧作战推演', 'completed', '2026-08-16T00:01:00+00:00', '2026-08-16T00:01:02+00:00', NULL, NULL, 'ship_attack', 'fixture-model'),
  ('legacy-builtin', '旧内置方案', 'completed', '2026-08-16T00:02:00+00:00', '2026-08-16T00:02:02+00:00', 'skill_editor', 'default', NULL, 'fixture-model'),
  ('legacy-hub', '旧 Hub 方案', 'completed', '2026-08-16T00:03:00+00:00', '2026-08-16T00:03:02+00:00', 'expense-review', 'default', NULL, 'fixture-model'),
  ('legacy-snapshot', '旧临时方案', 'completed', '2026-08-16T00:04:00+00:00', '2026-08-16T00:04:02+00:00', 'private-draft', 'default', NULL, 'fixture-model'),
  ('legacy-virtual', '旧虚拟角色', 'completed', '2026-08-16T00:05:00+00:00', '2026-08-16T00:05:02+00:00', NULL, NULL, NULL, 'fixture-model'),
  ('legacy-compacted', '旧压缩会话', 'completed', '2026-08-16T00:06:00+00:00', '2026-08-16T00:06:05+00:00', NULL, NULL, NULL, 'fixture-model'),
  ('legacy-rewound', '旧回溯分支', 'completed', '2026-08-16T00:07:00+00:00', '2026-08-16T00:07:05+00:00', NULL, NULL, NULL, 'fixture-model'),
  ('legacy-fork-continuation', '旧 fork 续跑', 'completed', '2026-08-16T00:08:00+00:00', '2026-08-16T00:08:02+00:00', NULL, NULL, NULL, 'fixture-model');

VACUUM;
