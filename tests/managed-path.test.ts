import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { resolveWithinRoot } from '../src/utils/managed-path.js';

/**
 * resolveWithinRoot is the lexical containment guard for managed files. It
 * returns an absolute path when the joined path stays inside `root`, and
 * `undefined` when it escapes (via `..`, an absolute part, or a sibling that
 * only shares a name prefix). It is purely lexical — no fs access, no symlink
 * resolution.
 */

const ROOT = path.resolve('/tmp/luckagent-test/managed');

describe('resolveWithinRoot', () => {
  it('returns the resolved root when no parts are given', () => {
    expect(resolveWithinRoot(ROOT)).toBe(ROOT);
  });

  it('resolves a simple child path inside the root', () => {
    expect(resolveWithinRoot(ROOT, 'file.txt')).toBe(path.join(ROOT, 'file.txt'));
  });

  it('resolves nested parts inside the root', () => {
    expect(resolveWithinRoot(ROOT, 'a', 'b', 'c.txt')).toBe(path.join(ROOT, 'a', 'b', 'c.txt'));
  });

  it('normalizes "." and internal ".." that stay inside the root', () => {
    expect(resolveWithinRoot(ROOT, '.', 'a', '..', 'b')).toBe(path.join(ROOT, 'b'));
  });

  it('treats an empty string part as the root itself', () => {
    expect(resolveWithinRoot(ROOT, '')).toBe(ROOT);
  });

  it('treats a "."-only part as the root itself', () => {
    expect(resolveWithinRoot(ROOT, '.')).toBe(ROOT);
  });

  it('allows a path that returns to the root via ".."', () => {
    expect(resolveWithinRoot(ROOT, 'a', '..')).toBe(ROOT);
  });

  it('rejects exactly ".." (parent directory)', () => {
    expect(resolveWithinRoot(ROOT, '..')).toBeUndefined();
  });

  it('rejects "../sibling"', () => {
    expect(resolveWithinRoot(ROOT, '..', 'sibling')).toBeUndefined();
  });

  it('rejects deep escape "a/../../outside"', () => {
    expect(resolveWithinRoot(ROOT, 'a/../../outside')).toBeUndefined();
  });

  it('rejects an escape introduced by a later part', () => {
    expect(resolveWithinRoot(ROOT, 'a', 'b', '../../..')).toBeUndefined();
  });

  it('rejects an absolute part', () => {
    expect(resolveWithinRoot(ROOT, '/etc/passwd')).toBeUndefined();
  });

  it('rejects a sibling directory that only shares the root name prefix', () => {
    const sibling = `${ROOT}-evil`;
    expect(resolveWithinRoot(ROOT, '..', path.basename(`${ROOT}-evil`))).toBeUndefined();
    expect(resolveWithinRoot(ROOT, path.relative(ROOT, sibling))).toBeUndefined();
  });

  it('allows names starting with ".." that are not parent navigation', () => {
    // "..foo" starts with ".." but is a legal file name inside the root.
    expect(resolveWithinRoot(ROOT, '..foo')).toBe(path.join(ROOT, '..foo'));
  });

  it('normalizes trailing separators and redundant separators', () => {
    expect(resolveWithinRoot(`${ROOT}/`, 'a//b/')).toBe(path.join(ROOT, 'a', 'b'));
  });

  it('accepts an absolute part that equals the root', () => {
    expect(resolveWithinRoot(ROOT, ROOT)).toBe(ROOT);
  });

  it('accepts an absolute part that points inside the root', () => {
    const sub = path.join(ROOT, 'sub', 'f');
    expect(resolveWithinRoot(ROOT, sub)).toBe(sub);
  });

  it('allows absolute parts under root "/" (everything stays inside)', () => {
    expect(resolveWithinRoot('/', '/tmp/x')).toBe('/tmp/x');
    expect(resolveWithinRoot('/', 'tmp', 'x')).toBe('/tmp/x');
  });

  it('resolves a relative root against the cwd', () => {
    const out = resolveWithinRoot('rel-root', 'a.txt');
    expect(path.isAbsolute(out as string)).toBe(true);
    expect(out).toBe(path.resolve('rel-root', 'a.txt'));
  });

  it('returns undefined for a relative root escape as well', () => {
    expect(resolveWithinRoot('rel-root', '../outside')).toBeUndefined();
  });

  it('keeps deep nested paths inside', () => {
    const deep = path.join('x', 'y', 'z', 'file.json');
    expect(resolveWithinRoot(ROOT, deep)).toBe(path.join(ROOT, deep));
  });
});
