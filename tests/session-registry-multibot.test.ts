import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { SessionRegistry } from '../src/session/session-registry.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} } as any;

describe('SessionRegistry — several bots in one group', () => {
  let dir: string;
  const prev = process.env.SESSION_STORE_DIR;
  afterEach(() => {
    process.env.SESSION_STORE_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps one record per bot for the same chat (no cross-bot transcript or handoff)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessreg-'));
    process.env.SESSION_STORE_DIR = dir;
    const reg = new SessionRegistry(logger);
    const a = reg.createOrUpdate({ chatId: 'oc_g', botName: 'A', workingDirectory: '/a', prompt: 'to A', responseText: 'from A' });
    const b = reg.createOrUpdate({ chatId: 'oc_g', botName: 'B', workingDirectory: '/b', prompt: 'to B', responseText: 'from B' });
    expect(a).not.toBe(b);
    expect(reg.findByChatId('oc_g', 'A')!.id).toBe(a);
    expect(reg.findByChatId('oc_g', 'B')!.id).toBe(b);
    expect(reg.getMessages(a).map((m) => m.text)).toEqual(['to A', 'from A']);
    expect(reg.getMessages(b).map((m) => m.text)).toEqual(['to B', 'from B']);
    reg.close();
  });

  it('migrates a database created with the old chat_id-only unique index', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessreg-'));
    process.env.SESSION_STORE_DIR = dir;
    const old = new Database(path.join(dir, 'sessions.db'));
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, bot_name TEXT NOT NULL, claude_session_id TEXT, working_directory TEXT NOT NULL,
      title TEXT, platform TEXT, chat_id TEXT NOT NULL, created_at INTEGER, updated_at INTEGER);
      CREATE UNIQUE INDEX idx_sessions_chat_id_unique ON sessions(chat_id);
      INSERT INTO sessions VALUES ('s1','A',NULL,'/a','t','feishu','oc_g',1,1);`);
    old.close();
    const reg = new SessionRegistry(logger);
    expect(reg.findByChatId('oc_g', 'A')!.id).toBe('s1');
    const b = reg.createOrUpdate({ chatId: 'oc_g', botName: 'B', workingDirectory: '/b', prompt: 'hi' });
    expect(b).not.toBe('s1');
    reg.close();
  });
});
