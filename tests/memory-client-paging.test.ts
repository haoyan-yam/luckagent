import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../src/utils/http.js', () => ({ proxyFetch: (...a: unknown[]) => fetchMock(...a) }));
const { MemoryClient } = await import('../src/memory/memory-client.js');

const logger = { debug() {}, info() {}, warn() {}, error() {} } as any;
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

describe('MemoryClient', () => {
  beforeEach(() => fetchMock.mockReset());

  it('getDocument: null only for 404, throws on other failures', async () => {
    const c = new MemoryClient(logger, 'http://core.test', 'tok');
    fetchMock.mockResolvedValueOnce(json(404, { error: 'document_not_found' }));
    await expect(c.getDocument('d1')).resolves.toBeNull();
    fetchMock.mockResolvedValueOnce(json(503, { error: 'down' }));
    await expect(c.getDocument('d1')).rejects.toThrow(/503/);
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(c.getDocument('d1')).rejects.toThrow(/ECONNREFUSED/);
  });

  it('listAllDocuments follows has_more / next_offset, even across a permission-thinned empty page', async () => {
    const c = new MemoryClient(logger, 'http://core.test', 'tok');
    const doc = (id: string) => ({ id, title: id, folder_id: 'f', path: `/f/${id}` });
    fetchMock
      .mockResolvedValueOnce(json(200, { documents: [doc('a'), doc('b')], has_more: true, next_offset: 2 }))
      .mockResolvedValueOnce(json(200, { documents: [], has_more: true, next_offset: 4 }))
      .mockResolvedValueOnce(json(200, { documents: [doc('c')], has_more: false, next_offset: 5 }));
    const all = await c.listAllDocuments('f', 2);
    expect(all.map((d) => d.id)).toEqual(['a', 'b', 'c']);
    expect(fetchMock.mock.calls.map((x) => new URL(x[0]).searchParams.get('offset'))).toEqual(['0', '2', '4']);
  });
});
