import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(path, key) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.key = key;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credentials (
        method TEXT PRIMARY KEY,
        payload BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        slot TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        next_attempt INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        detail TEXT
      );
    `);
    this.transaction(() => {
      if (!this.db.prepare("PRAGMA table_info('runs')").all().some(({ name }) => name === 'delivery')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN delivery TEXT');
      }
    });
  }

  close() {
    this.db.close();
  }

  transaction(update) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = update();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(key) {
    return this.db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.value;
  }

  set(key, value) {
    this.db.prepare(`
      INSERT INTO state(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  getCredential(method) {
    const row = this.db.prepare('SELECT payload FROM credentials WHERE method = ?').get(method);
    if (!row) return undefined;
    const payload = Buffer.from(row.payload);
    const decipher = createDecipheriv('aes-256-gcm', this.key, payload.subarray(0, 12));
    decipher.setAAD(Buffer.from(method));
    decipher.setAuthTag(payload.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]);
    try {
      return JSON.parse(plaintext.toString('utf8'));
    } finally {
      plaintext.fill(0);
    }
  }

  saveCredential(method, credential) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(method));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(credential)), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    this.db.prepare(`
      INSERT INTO credentials(method, payload) VALUES (?, ?)
      ON CONFLICT(method) DO UPDATE SET payload = excluded.payload
    `).run(method, payload);
  }

  removeCredential(method) {
    this.db.prepare('DELETE FROM credentials WHERE method = ?').run(method);
  }

  initialize(slot, now) {
    this.db.prepare(`
      UPDATE runs SET status = 'uncertain', detail = 'Interrupted while sending', updated_at = ?, delivery = NULL
      WHERE status = 'sending'
    `).run(now);
    this.syncSchedule(slot, now);
  }

  syncSchedule(slot, now) {
    this.transaction(() => {
      const lastSlot = this.get('last_slot');
      if (!lastSlot) {
        this.set('last_slot', slot);
      } else if (slot > lastSlot) {
        this.db.prepare(`
          UPDATE runs SET status = 'expired', detail = 'Superseded by next slot', updated_at = ?, delivery = NULL
          WHERE slot < ? AND status IN ('pending', 'waiting_auth')
        `).run(now, slot);
        this.enqueue(`scheduled:${slot}`, slot, now);
        this.set('last_slot', slot);
      }
    });
  }

  enqueue(id, slot, now) {
    this.db.prepare(`
      INSERT INTO runs(id, slot, next_attempt, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(id, slot, now, now);
  }

  nextRun(now) {
    return this.db.prepare(`
      SELECT id, slot, attempts, delivery FROM runs
      WHERE status = 'pending' AND next_attempt <= ? ORDER BY next_attempt, rowid LIMIT 1
    `).get(now);
  }

  beginSend(id, now, delivery) {
    return this.db.prepare(`
      UPDATE runs SET status = 'sending', updated_at = ?, delivery = ? WHERE id = ? AND status = 'pending'
    `).run(now, delivery ? JSON.stringify(delivery) : null, id).changes === 1;
  }

  continueDelivery(id, now, nextAttempt, delivery) {
    this.db.prepare(`
      UPDATE runs SET status = 'pending', updated_at = ?, next_attempt = ?, attempts = 0, delivery = ?
      WHERE id = ? AND status = 'sending'
    `).run(now, nextAttempt, JSON.stringify(delivery), id);
  }

  finish(id, status, now, detail) {
    this.db.prepare('UPDATE runs SET status = ?, updated_at = ?, detail = ?, delivery = NULL WHERE id = ?')
      .run(status, now, detail, id);
  }

  defer(id, now, nextAttempt, detail) {
    this.db.prepare(`
      UPDATE runs SET status = 'pending', updated_at = ?, next_attempt = ?,
        detail = ?, attempts = attempts + 1 WHERE id = ? AND status IN ('pending', 'sending')
    `).run(now, nextAttempt, detail, id);
  }

  requireAuth(id, now) {
    return this.transaction(() => {
      const { changes } = this.db.prepare(`
        UPDATE runs SET status = 'waiting_auth', updated_at = ?, detail = 'YouTube authorization required'
        WHERE id = ? AND status = 'pending'
      `).run(now, id);
      if (!changes || this.get('auth_notice')) return false;
      this.set('auth_notice', 'sent');
      return true;
    });
  }

  markAuthenticated(now, { resume } = { resume: false }) {
    this.transaction(() => {
      const latest = this.db.prepare(`
        SELECT id FROM runs WHERE status = 'waiting_auth' ORDER BY rowid DESC LIMIT 1
      `).get();
      this.db.prepare(`
        UPDATE runs SET status = 'expired', updated_at = ?, detail = 'Superseded after login'
        WHERE status = 'waiting_auth'
      `).run(now);
      if (resume && latest) {
        this.db.prepare(`
          UPDATE runs SET status = 'pending', updated_at = ?, next_attempt = ?, detail = NULL
          WHERE id = ?
        `).run(now, now, latest.id);
      }
      this.db.prepare("DELETE FROM state WHERE key = 'auth_notice'").run();
    });
  }

  lastResult() {
    return this.db.prepare(`
      SELECT status, detail FROM runs WHERE detail IS NOT NULL
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get();
  }
}
