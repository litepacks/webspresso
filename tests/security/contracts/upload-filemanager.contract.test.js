/**
 * SEC-CONTRACT-4: File Manager Stored XSS Extension Blocking & Symlink realpath Isolation
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateSafeExtension, DANGEROUS_EXTENSIONS } from '../../../plugins/file-manager/security';
import { resolveSafePath } from '../../../plugins/file-manager/core';

describe('SEC-CONTRACT-4: File Manager Stored XSS & Symlink realpath Isolation', () => {
  let tmpRoot;
  let storageDir;
  let outsideDir;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-sec-contract-4-'));
    storageDir = path.join(tmpRoot, 'uploads');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(storageDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('Active-script / Stored XSS Extension Blocking', () => {
    it('blocks .html, .htm, .xhtml, .js, .mjs, .cjs, and double-extension variants', () => {
      const dangerousFiles = [
        'payload.html',
        'payload.HTM',
        'payload.xhtml',
        'evil.js',
        'module.mjs',
        'common.cjs',
        'poc.html.png',
        'poc.js.jpg',
        'index.shtml',
      ];

      for (const file of dangerousFiles) {
        expect(() => validateSafeExtension(file), `Expected ${file} to be rejected`).toThrow(
          /Dangerous extension/i
        );
      }

      for (const ext of ['html', 'htm', 'xhtml', 'js', 'mjs', 'cjs']) {
        expect(DANGEROUS_EXTENSIONS.has(ext)).toBe(true);
      }
    });

    it('continues to allow legitimate safe non-script extensions', () => {
      expect(validateSafeExtension('photo.png')).toBe('png');
      expect(validateSafeExtension('document.pdf')).toBe('pdf');
      expect(validateSafeExtension('data.json')).toBe('json');
      expect(validateSafeExtension('styles.css')).toBe('css');
      expect(validateSafeExtension('readme.md')).toBe('md');
    });
  });

  describe('Symlink Escape Prevention via realpath', () => {
    it('rejects a file symlink inside baseDir pointing outside baseDir', () => {
      const linkPath = path.join(storageDir, 'escape-file.txt');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath);

      expect(() => resolveSafePath(storageDir, 'escape-file.txt')).toThrow(/Symlink escape/i);
    });

    it('rejects a directory symlink inside baseDir even when targeting a non-existent child file', () => {
      const linkDir = path.join(storageDir, 'escape-dir');
      fs.symlinkSync(outsideDir, linkDir);

      expect(() => resolveSafePath(storageDir, 'escape-dir/secret.txt')).toThrow(/Symlink escape/i);
      expect(() => resolveSafePath(storageDir, 'escape-dir/brand-new-file.txt')).toThrow(/Symlink escape/i);
    });

    it('rejects a dangling symlink pointing outside baseDir', () => {
      const danglingLink = path.join(storageDir, 'dangling-escape.txt');
      fs.symlinkSync(path.join(outsideDir, 'does-not-exist-yet.txt'), danglingLink);

      expect(() => resolveSafePath(storageDir, 'dangling-escape.txt')).toThrow(/Symlink escape/i);
    });

    it('allows normal files and nested non-existent paths strictly inside baseDir', () => {
      const subDir = path.join(storageDir, 'images');
      fs.mkdirSync(subDir, { recursive: true });
      const resolved = resolveSafePath(storageDir, 'images/new-upload.png');
      expect(resolved).toBe(path.join(path.resolve(storageDir), 'images', 'new-upload.png'));
    });
  });
});
