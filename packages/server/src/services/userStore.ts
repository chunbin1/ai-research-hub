// packages/server/src/services/userStore.ts
import { randomUUID } from 'node:crypto'
import type { DB } from './db.js'

/** Default per-user message cap. Override with MESSAGE_LIMIT env. */
export const MESSAGE_LIMIT = Number(process.env.MESSAGE_LIMIT) || 10

export interface User {
  id: string
  github_id: number | null
  google_sub: string | null
  username: string
  avatar_url: string | null
  message_count: number
  /**
   * 0 = subject to MESSAGE_LIMIT, 1 = unlimited.
   * Intentionally has NO write API — flip it directly in the DB only:
   *   UPDATE users SET unlimited = 1 WHERE username = '...';
   */
  unlimited: number
  /**
   * 0 = normal user, 1 = admin (can see the eval module).
   * Like `unlimited`, intentionally has NO write API — flip it in the DB only:
   *   UPDATE users SET is_admin = 1 WHERE username = '...';
   */
  is_admin: number
  /** Incremented on logout to revoke existing session cookies server-side. */
  session_version?: number
  created_at: string
}

let _db: DB | null = null

function usersDdl(table: string, ifNotExists: boolean): string {
  const create = ifNotExists ? 'CREATE TABLE IF NOT EXISTS' : 'CREATE TABLE'
  return `
    ${create} ${table} (
      id              TEXT PRIMARY KEY,
      github_id       INTEGER UNIQUE,
      google_sub      TEXT UNIQUE,
      username        TEXT NOT NULL,
      avatar_url      TEXT,
      message_count   INTEGER NOT NULL DEFAULT 0,
      unlimited       INTEGER NOT NULL DEFAULT 0,
      is_admin        INTEGER NOT NULL DEFAULT 0,
      session_version INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL,
      CHECK (
        (github_id IS NOT NULL AND google_sub IS NULL) OR
        (github_id IS NULL AND google_sub IS NOT NULL)
      )
    );
  `
}

export function initUserTables(db: DB): void {
  _db = db
  db.exec(usersDdl('users', true))
  // Migrate DBs created before the admin flag / session_version existed.
  const cols = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
  if (!cols.some(c => c.name === 'is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0')
  }
  if (!cols.some(c => c.name === 'session_version')) {
    db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0')
  }
  // SQLite 不能把已有的 NOT NULL 列改成可空,所以旧表整表重建。
  const after = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string; notnull: number }>
  const github = after.find(c => c.name === 'github_id')
  const hasGoogle = after.some(c => c.name === 'google_sub')
  if (hasGoogle && github && github.notnull === 0) return

  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS users_next')
    db.exec(usersDdl('users_next', false))
    db.prepare(
      `INSERT INTO users_next (id, github_id, google_sub, username, avatar_url, message_count, unlimited, is_admin, session_version, created_at)
       SELECT id, github_id, NULL, username, avatar_url, message_count, unlimited, is_admin, session_version, created_at FROM users`,
    ).run()
    // 现在没有表 REFERENCES users。开着 foreign_keys 时 DROP 会隐式 DELETE，
    // 以后若有 ON DELETE CASCADE 指向 users，这里会把子表数据一起清掉。
    db.exec('DROP TABLE users')
    db.exec('ALTER TABLE users_next RENAME TO users')
  })()
}

function db(): DB {
  if (!_db) throw new Error('userStore not initialized — call initUserTables() first')
  return _db
}

function genId(): string {
  return `usr_${randomUUID()}`
}

/** Insert the user on first GitHub login, or refresh username/avatar on return. */
export function upsertGithubUser(p: {
  githubId: number
  username: string
  avatarUrl: string | null
}): User {
  const existing = db()
    .prepare('SELECT * FROM users WHERE github_id = ?')
    .get(p.githubId) as User | undefined

  if (existing) {
    db()
      .prepare('UPDATE users SET username = ?, avatar_url = ? WHERE github_id = ?')
      .run(p.username, p.avatarUrl, p.githubId)
    return { ...existing, username: p.username, avatar_url: p.avatarUrl }
  }

  const user: User = {
    id: genId(),
    github_id: p.githubId,
    google_sub: null,
    username: p.username,
    avatar_url: p.avatarUrl,
    message_count: 0,
    unlimited: 0,
    is_admin: 0,
    session_version: 0,
    created_at: new Date().toISOString(),
  }
  db()
    .prepare(
      `INSERT INTO users (id, github_id, google_sub, username, avatar_url, message_count, unlimited, is_admin, session_version, created_at)
       VALUES (@id, @github_id, @google_sub, @username, @avatar_url, @message_count, @unlimited, @is_admin, @session_version, @created_at)`,
    )
    .run(user)
  return user
}

/** Insert the user on first Google login, or refresh email/avatar on return. */
export function upsertGoogleUser(p: {
  googleSub: string
  email: string
  avatarUrl: string | null
}): User {
  const existing = db()
    .prepare('SELECT * FROM users WHERE google_sub = ?')
    .get(p.googleSub) as User | undefined

  if (existing) {
    db()
      .prepare('UPDATE users SET username = ?, avatar_url = ? WHERE google_sub = ?')
      .run(p.email, p.avatarUrl, p.googleSub)
    return { ...existing, username: p.email, avatar_url: p.avatarUrl }
  }

  const user: User = {
    id: genId(),
    github_id: null,
    google_sub: p.googleSub,
    username: p.email,
    avatar_url: p.avatarUrl,
    message_count: 0,
    unlimited: 0,
    is_admin: 0,
    session_version: 0,
    created_at: new Date().toISOString(),
  }
  db()
    .prepare(
      `INSERT INTO users (id, github_id, google_sub, username, avatar_url, message_count, unlimited, is_admin, session_version, created_at)
       VALUES (@id, @github_id, @google_sub, @username, @avatar_url, @message_count, @unlimited, @is_admin, @session_version, @created_at)`,
    )
    .run(user)
  return user
}

export function getUserById(id: string): User | null {
  return (db().prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined) ?? null
}

/** Increment session_version to immediately invalidate all existing session cookies for this user. */
export function bumpSessionVersion(userId: string): void {
  db().prepare('UPDATE users SET session_version = session_version + 1 WHERE id = ?').run(userId)
}

export function incrementMessageCount(id: string): void {
  db().prepare('UPDATE users SET message_count = message_count + 1 WHERE id = ?').run(id)
}

/**
 * Atomically check-and-increment message_count in one UPDATE, avoiding the
 * TOCTOU race of a separate read-then-write. Unlimited users always succeed
 * (and are still counted — harmless since their cap is never enforced).
 * Returns false (and leaves the counter untouched) once at/over MESSAGE_LIMIT.
 */
export function tryReserveMessage(id: string): boolean {
  return db()
    .prepare('UPDATE users SET message_count = message_count + 1 WHERE id = ? AND (unlimited = 1 OR message_count < ?)')
    .run(id, MESSAGE_LIMIT).changes > 0
}

/** Undo a reservation (e.g. generation failed after tryReserveMessage succeeded). */
export function refundMessage(id: string): void {
  db().prepare('UPDATE users SET message_count = MAX(0, message_count - 1) WHERE id = ?').run(id)
}

/** Whether this user is still allowed to send a message. */
export function canSend(user: User): boolean {
  return user.unlimited === 1 || user.message_count < MESSAGE_LIMIT
}

/** Remaining messages, or null when unlimited. */
export function remaining(user: User): number | null {
  if (user.unlimited === 1) return null
  return Math.max(0, MESSAGE_LIMIT - user.message_count)
}
