import type Database from "better-sqlite3";
import { addColumnIfMissing } from "./alter";

/**
 * P62a：一对一老师档案本数据底座（L3 观察卡 + L4 里程碑与批改 + L1 归因扩展列）。
 *
 * 幂等，可重复执行。依赖 explain_events 已由 ensure-auth 建好。
 */
export function ensureTeacherNotebook(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS teacher_note_cards (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL,
      category         TEXT NOT NULL,
      diagnosis_id     TEXT,
      channel          TEXT NOT NULL DEFAULT 'reading',
      status           TEXT NOT NULL DEFAULT 'observing',
      summary          TEXT NOT NULL,
      evidence_count   INTEGER NOT NULL DEFAULT 1,
      distinct_texts   INTEGER NOT NULL DEFAULT 1,
      evidence_json    TEXT NOT NULL DEFAULT '[]',
      quiz_pass_streak INTEGER NOT NULL DEFAULT 0,
      pinned           INTEGER NOT NULL DEFAULT 0,
      user_locked      INTEGER NOT NULL DEFAULT 0,
      last_hit_at      INTEGER NOT NULL,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_teacher_cards_user_status
      ON teacher_note_cards(user_id, status, pinned DESC, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_teacher_cards_user_diag_active
      ON teacher_note_cards(user_id, diagnosis_id)
      WHERE diagnosis_id IS NOT NULL AND status IN ('observing', 'confirmed');

    CREATE TABLE IF NOT EXISTS teacher_milestones (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      kind       TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL,
      ref_id     TEXT,
      meta_json  TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_teacher_milestones_user_time
      ON teacher_milestones(user_id, kind, created_at DESC);
  `);

  const evCols = sqlite.prepare("PRAGMA table_info(explain_events)").all() as { name: string }[];
  for (const [col, ddl] of [
    ["custom_question", "TEXT"],
    ["diagnosis_id", "TEXT"],
    ["diagnosis_by", "TEXT"],
    ["audio_ts", "REAL"],
  ] as const) {
    if (!evCols.some((c) => c.name === col)) {
      addColumnIfMissing(
        sqlite,
        `ALTER TABLE explain_events ADD COLUMN ${col} ${ddl}`,
        "explain_events",
        col,
      );
    }
  }
}
