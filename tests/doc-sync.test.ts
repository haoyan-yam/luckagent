import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DocSync, type DocSyncConfig, type FullDocument } from '../src/sync/doc-sync.js';
import type { FolderTreeNode } from '../src/memory/memory-client.js';

function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn(() => createLogger()) } as any;
}

// Mock Feishu wiki/docx API responses
function createMockLarkClient() {
  let nodeCounter = 0;
  return {
    wiki: {
      v2: {
        space: {
          get: vi.fn().mockResolvedValue({ data: { space: { space_id: 'space_123' } } }),
          list: vi.fn().mockResolvedValue({ data: { items: [{ space_id: 'space_123', name: 'MetaMemory' }] } }),
          create: vi.fn().mockResolvedValue({ data: { space: { space_id: 'space_new' } } }),
        },
        spaceNode: {
          create: vi.fn().mockImplementation(() => {
            nodeCounter++;
            return Promise.resolve({
              data: { node: { node_token: `node_${nodeCounter}`, obj_token: `doc_${nodeCounter}` } },
            });
          }),
        },
      },
    },
    docx: {
      v1: {
        documentBlockChildren: {
          create: vi.fn().mockResolvedValue({ data: {} }),
          get: vi.fn().mockResolvedValue({ data: { items: [] } }),
          batchDelete: vi.fn().mockResolvedValue({ data: {} }),
        },
      },
    },
  };
}

function createMockMemoryClient(docs: FullDocument[] = [], tree?: FolderTreeNode) {
  const defaultTree: FolderTreeNode = {
    id: 'root',
    name: 'Root',
    path: '/',
    children: [],
    document_count: docs.length,
  };
  return {
    baseUrl: 'https://core.example.com/core',
    token: 'test-token',
    secret: 'test-token',
    listFolderTree: vi.fn().mockResolvedValue(tree || defaultTree),
    listAllDocuments: vi.fn().mockResolvedValue(
      docs.map((d) => ({ id: d.id, title: d.title, path: d.path, folder_id: d.folder_id, tags: d.tags, created_at: d.created_at, updated_at: d.updated_at })),
    ),
    getDocument: vi.fn().mockImplementation(async (docId: string) => docs.find((d) => d.id === docId) || null),
  } as any;
}

function makeSampleDoc(overrides: Partial<FullDocument> = {}): FullDocument {
  return {
    id: 'doc1',
    title: 'Test Doc',
    folder_id: 'root',
    path: '/Test Doc',
    content: '# Hello\n\nWorld',
    tags: ['test'],
    created_by: 'user',
    created_at: '2024-01-01',
    updated_at: '2024-01-02',
    ...overrides,
  };
}

describe('DocSync', () => {
  let tmpDir: string;
  let docSync: DocSync;
  let mockClient: ReturnType<typeof createMockLarkClient>;
  let mockMemory: ReturnType<typeof createMockMemoryClient>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-sync-test-'));
  });

  afterEach(() => {
    if (docSync) docSync.destroy();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setup(docs: FullDocument[] = [], tree?: FolderTreeNode) {
    mockClient = createMockLarkClient();
    mockMemory = createMockMemoryClient(docs, tree);

    const config: DocSyncConfig = {
      feishuAppId: 'test_id',
      feishuAppSecret: 'test_secret',
      databaseDir: tmpDir,
      wikiSpaceName: 'MetaMemory',
      throttleMs: 0, // no delay in tests
    };

    docSync = new DocSync(config, mockMemory, createLogger());

    // Replace internal Lark client with mock
    (docSync as any).client = mockClient;

    // Mock fetchDocument to return from our docs array
    vi.spyOn(docSync as any, 'fetchDocument').mockImplementation((async (docId: string) => {
      return docs.find((d) => d.id === docId) || null;
    }) as any);
  }

  it('reports not syncing initially', () => {
    setup();
    expect(docSync.isSyncing()).toBe(false);
  });

  it('returns empty stats when no docs synced', () => {
    setup();
    const stats = docSync.getStats();
    expect(stats.documentCount).toBe(0);
    expect(stats.folderCount).toBe(0);
  });

  it('returns error if sync is already in progress', async () => {
    setup();
    // Simulate syncing state
    (docSync as any).syncing = true;
    const result = await docSync.syncAll();
    expect(result.errors).toContain('Sync already in progress');
    (docSync as any).syncing = false;
  });

  it('syncs a single document successfully', async () => {
    const doc = makeSampleDoc();
    setup([doc]);

    const result = await docSync.syncAll();
    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(docSync.isSyncing()).toBe(false);
  });

  it('skips unchanged documents on second sync', async () => {
    const doc = makeSampleDoc();
    setup([doc]);

    // First sync
    await docSync.syncAll();

    // Second sync — same content
    const result = await docSync.syncAll();
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
  });

  it('updates documents when content changes', async () => {
    const doc = makeSampleDoc();
    setup([doc]);

    // First sync
    await docSync.syncAll();

    // Change the document content
    doc.content = '# Updated\n\nNew content';

    const result = await docSync.syncAll();
    expect(result.updated).toBe(1);
  });

  it('syncs folder structure', async () => {
    const tree: FolderTreeNode = {
      id: 'root',
      name: 'Root',
      path: '/',
      children: [
        {
          id: 'f1',
          name: 'Research',
          path: '/Research',
          children: [],
          document_count: 0,
        },
      ],
      document_count: 0,
    };

    setup([], tree);
    await docSync.syncAll();

    const stats = docSync.getStats();
    expect(stats.folderCount).toBe(1);
  });

  it('detects and cleans up deleted documents', async () => {
    const doc = makeSampleDoc();
    setup([doc]);

    // First sync creates the doc mapping
    await docSync.syncAll();

    // Now remove the doc from MetaMemory
    (docSync as any).fetchDocument = vi.fn().mockResolvedValue(null);
    mockMemory.listAllDocuments.mockResolvedValue([]);

    const result = await docSync.syncAll();
    expect(result.deleted).toBe(1);
  });

  it('a memory service hiccup during cleanup keeps every mapping (no mass re-create next sync)', async () => {
    const doc = makeSampleDoc();
    setup([doc]);
    await docSync.syncAll();
    mockMemory.listAllDocuments.mockResolvedValue([]);
    (docSync as any).fetchDocument = vi.fn().mockRejectedValue(Object.assign(new Error('luckagent-core 503: down'), { status: 503 }));
    const result = await docSync.syncAll();
    expect(result.deleted).toBe(0);
    expect(docSync.getStats().documentCount).toBe(1);
  });

  it('updating a page with more than 500 blocks clears all of them in batches before rewriting', async () => {
    const doc = makeSampleDoc();
    setup([doc]);
    await docSync.syncAll();
    // 1200 existing blocks over 3 pages, then empty after deletion
    let cleared = false;
    mockClient.docx.v1.documentBlockChildren.get.mockImplementation(async (req: any) => {
      if (cleared) return { data: { items: [], has_more: false } };
      const tok = req.params.page_token;
      if (!tok) return { data: { items: Array(500).fill({}), has_more: true, page_token: 'p2' } };
      if (tok === 'p2') return { data: { items: Array(500).fill({}), has_more: true, page_token: 'p3' } };
      return { data: { items: Array(200).fill({}), has_more: false } };
    });
    mockClient.docx.v1.documentBlockChildren.batchDelete.mockImplementation(async () => { return { data: {} }; });
    const del = mockClient.docx.v1.documentBlockChildren.batchDelete;
    del.mockClear();
    const origDelete = del.getMockImplementation();
    let deleted = 0;
    del.mockImplementation(async (req: any) => {
      deleted += req.data.end_index - req.data.start_index;
      if (deleted >= 1200) cleared = true;
      return origDelete!(req);
    });
    doc.content = '# Changed';
    const result = await docSync.syncAll();
    expect(result.updated).toBe(1);
    expect(del.mock.calls.map((c: any[]) => c[0].data.end_index)).toEqual([500, 500, 200]);
  });

  it('a page that cannot be cleared is not written on top of (no duplicated content)', async () => {
    const doc = makeSampleDoc();
    setup([doc]);
    await docSync.syncAll();
    mockClient.docx.v1.documentBlockChildren.get.mockResolvedValue({ data: { items: Array(3).fill({}), has_more: false } });
    mockClient.docx.v1.documentBlockChildren.batchDelete.mockRejectedValue(new Error('rate limited'));
    const create = mockClient.docx.v1.documentBlockChildren.create;
    create.mockClear();
    doc.content = '# Changed again';
    const result = await docSync.syncAll();
    expect(result.updated).toBe(0);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('finds existing wiki space by name', async () => {
    setup();
    const spaceId = await (docSync as any).ensureWikiSpace();
    expect(spaceId).toBe('space_123');
    // Verify space.list was called
    expect(mockClient.wiki.v2.space.list).toHaveBeenCalled();
  });

  it('creates wiki space when none exists', async () => {
    setup();
    // Override list to return empty
    mockClient.wiki.v2.space.list.mockResolvedValueOnce({ data: { items: [] } });

    const spaceId = await (docSync as any).ensureWikiSpace();
    expect(spaceId).toBe('space_new');
    expect(mockClient.wiki.v2.space.create).toHaveBeenCalled();
  });

  it('never falls back to some other space the bot is in', async () => {
    setup();
    mockClient.wiki.v2.space.list.mockResolvedValueOnce({ data: { items: [{ space_id: 'space_other', name: 'Team handbook' }] } });
    mockClient.wiki.v2.space.create.mockRejectedValueOnce(new Error('no user token'));
    const spaceId = await (docSync as any).ensureWikiSpace();
    expect(spaceId).toBeUndefined();
    expect((docSync as any).store.getWikiSpaceId()).toBeFalsy();
  });

  it('a transient error verifying the stored space aborts the sync and keeps the stored space', async () => {
    setup([makeSampleDoc()]);
    (docSync as any).store.setWikiSpaceId('space_123');
    mockClient.wiki.v2.space.get.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    mockClient.wiki.v2.space.list.mockResolvedValue({ data: { items: [{ space_id: 'space_other', name: 'Team handbook' }] } });

    const result = await docSync.syncAll();
    expect(result.created).toBe(0);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(mockClient.wiki.v2.spaceNode.create).not.toHaveBeenCalled();
    expect(mockClient.wiki.v2.space.list).not.toHaveBeenCalled();
    expect((docSync as any).store.getWikiSpaceId()).toBe('space_123');

    // Next sync, the space answers again → back to normal in the same space.
    const again = await docSync.syncAll();
    expect(again.created).toBe(1);
  });

  it('WIKI_SPACE_ID moves sync to a new space when the stored one is gone', async () => {
    setup();
    (docSync as any).config.wikiSpaceId = 'space_moved';
    (docSync as any).store.setWikiSpaceId('space_123');
    mockClient.wiki.v2.space.get.mockImplementation(async ({ path: p }: any) => {
      if (p.space_id === 'space_123') throw new Error('space not found');
      return { data: { space: { space_id: p.space_id } } };
    });
    expect(await (docSync as any).ensureWikiSpace()).toBe('space_moved');
    expect((docSync as any).store.getWikiSpaceId()).toBe('space_moved');
  });

  it('syncDocument syncs a single doc by ID', async () => {
    const doc = makeSampleDoc();
    setup([doc]);

    const result = await docSync.syncDocument('doc1');
    expect(result.success).toBe(true);
  });

  it('syncDocument returns error for missing doc', async () => {
    setup([]);
    const result = await docSync.syncDocument('nonexistent');
    expect(result.success).toBe(false);
    expect(result.error).toContain('not found');
  });

  it('destroy closes the store', () => {
    setup();
    // Should not throw
    docSync.destroy();
    docSync = undefined as any; // prevent double-destroy in afterEach
  });
});
