import { describe, it, expect } from 'vitest';
import { isValidSkillName, publishSkill } from '../src/skills/skill-routes.js';

describe('skill names — become directory names on every installing machine', () => {
  it.each(['image-gen', 'lark_doc', 'v1.2', 'A9'])('accepts %s', (n) => expect(isValidSkillName(n)).toBe(true));
  it.each(['../x', '..', 'a/b', 'a\\b', '.hidden', '', '-x', 'a..b', 'x'.repeat(65), '中文'])('rejects %j', (n) =>
    expect(isValidSkillName(n)).toBe(false));

  it('publish refuses a traversal name before touching the store', () => {
    const store = { get: () => { throw new Error('store touched'); } } as any;
    const cred = { role: 'admin', botName: 'admin', permissions: { publishSkill: true } } as any;
    const r = publishSkill(store, '../../evil', { skillMd: '# x' }, cred);
    expect(r.status).toBe(400);
  });
});
