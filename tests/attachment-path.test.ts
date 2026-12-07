import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { attachmentSavePath, sanitizeFileName } from '../src/utils/attachment-path.js';

const DIR = '/tmp/luckagent-downloads';

describe('attachmentSavePath — sender-controlled file names never leave the download dir', () => {
  it('keeps the normal `<key>_<name>` layout for ordinary names', () => {
    expect(attachmentSavePath(DIR, 'file', 'file_v3_abc', '季度报告.pdf')).toBe(path.join(DIR, 'file_v3_abc_季度报告.pdf'));
    expect(attachmentSavePath(DIR, 'image', 'img_v3_xyz')).toBe(path.join(DIR, 'img_v3_xyz.png'));
  });

  it.each([
    '../../../.zshrc',
    '..\\..\\evil.bat',
    '/etc/passwd',
    'a/../../b',
    '..',
    '.',
    '',
    'x\u0000y',
    'line\nbreak.txt',
  ])('stays a direct child of the dir for %j', (name) => {
    const p = attachmentSavePath(DIR, 'file', 'file_k', name);
    expect(path.dirname(p)).toBe(path.resolve(DIR));
    expect(path.basename(p).startsWith('file_k_')).toBe(true);
  });

  it('keeps only the last path component as the visible name', () => {
    expect(path.basename(attachmentSavePath(DIR, 'file', 'k', '../../../.zshrc'))).toBe('k_.zshrc');
  });

  it('never trusts the key either', () => {
    const p = attachmentSavePath(DIR, 'image', '../../x');
    expect(path.dirname(p)).toBe(path.resolve(DIR));
  });

  it('truncates very long names under the 255-byte limit and keeps the extension', () => {
    const p = attachmentSavePath(DIR, 'file', 'file_v3_key', `${'很长的文件名'.repeat(40)}.xlsx`);
    const base = path.basename(p);
    expect(Buffer.byteLength(base, 'utf8')).toBeLessThanOrEqual(240);
    expect(base.endsWith('.xlsx')).toBe(true);
  });

  it('sanitizeFileName falls back for empty / dot names', () => {
    expect(sanitizeFileName(undefined, 'quoted.bin')).toBe('quoted.bin');
    expect(sanitizeFileName('..', 'quoted.bin')).toBe('quoted.bin');
    expect(sanitizeFileName('dir/', 'quoted.bin')).toBe('quoted.bin');
  });
});
