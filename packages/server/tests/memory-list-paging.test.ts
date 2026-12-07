import { describe, it, expect, afterEach } from 'vitest';
import { makeKit, type TestKit } from './helpers.js';
import type { Credential } from '../src/auth/credentials.js';
import * as memoryRoutes from '../src/memory/memory-routes.js';

let kit: TestKit | undefined;
afterEach(() => { kit?.cleanup(); kit = undefined; });

function issue(k: TestKit, name: string, role: 'admin' | 'member'): Credential {
  const { credential } = k.credentials.issue({ botName: name, ownerName: name, role });
  return k.credentials.findById(credential.id)!;
}

describe('GET /api/memory/documents paging', () => {
  it('reports has_more / next_offset so callers can page past short (permission-filtered) pages', () => {
    kit = makeKit();
    const admin = issue(kit, 'admin', 'admin');
    for (let i = 0; i < 5; i++) {
      kit.memory.createDocument({ title: `d${i}`, path: `/shared/p/d${i}.md`, content: `c${i}` } as any, admin);
    }
    const page = (offset: number) => memoryRoutes.listDocuments(kit!.memory, new URLSearchParams({ prefix: '/shared/p', limit: '2', offset: String(offset) }), admin).body as any;
    const p1 = page(0);
    expect(p1.documents).toHaveLength(2);
    expect(p1).toMatchObject({ has_more: true, next_offset: 2 });
    const p3 = page(4);
    expect(p3.documents).toHaveLength(1);
    expect(p3.has_more).toBe(false);
    const ids = [...page(0).documents, ...page(2).documents, ...page(4).documents].map((d: any) => d.id);
    expect(new Set(ids).size).toBe(5);
  });
});

describe('memory search — permission filter before limit', () => {
  it('a member still gets its own matches when many unreadable documents rank first', () => {
    kit = makeKit();
    const admin = issue(kit, 'admin', 'admin');
    const { credential } = kit.credentials.issue({ botName: 'mbot', ownerName: 'mbot', role: 'member' });
    const member = kit.credentials.findById(credential.id)!;
    // 60 private docs of another user that match strongly
    for (let i = 0; i < 60; i++) {
      kit.memory.createDocument({ title: `zebra ${i}`, path: `/users/other/private/z${i}`, content: 'zebra zebra zebra zebra' } as any, admin);
    }
    kit.memory.createDocument({ title: 'mine', path: '/users/mbot/private/mine', content: 'one zebra here' } as any, member);
    const res = memoryRoutes.search(kit.memory, new URLSearchParams({ q: 'zebra', limit: '5' }), member).body as any;
    const paths = (res.results ?? res).map((r: any) => r.path);
    expect(paths).toContain('/users/mbot/private/mine');
    expect(paths.every((p: string) => !p.startsWith('/users/other/'))).toBe(true);
  });
});
