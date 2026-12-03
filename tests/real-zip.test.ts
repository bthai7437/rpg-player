/**
 * Optional check against a real game archive on this computer:
 *   $env:RPGP_REAL_ZIP = 'E:\path\to\game.zip'; npx vitest run tests/real-zip.test.ts
 * Reads every file in the zip, checking sizes and checksums. Skipped otherwise.
 */
import { describe, expect, it } from 'vitest';
import { ZipReader } from '../src/import/zip';

// Node APIs are reached indirectly so the browser-oriented type settings still apply.
const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const zipPath = env.RPGP_REAL_ZIP;
const nodeFs = 'node:fs';

describe.skipIf(!zipPath)('a real game zip', () => {
  it('reads every file intact', async () => {
    const { openAsBlob } = (await import(/* @vite-ignore */ nodeFs)) as { openAsBlob(path: string): Promise<Blob> };
    const reader = new ZipReader(await openAsBlob(zipPath!));
    const entries = await reader.readEntries();
    let total = 0;
    const slow: string[] = [];
    for (const e of entries) {
      if (e.isDirectory) continue;
      const started = performance.now();
      let n = 0;
      for await (const chunk of reader.read(e)) n += chunk.length;
      expect(n, e.name).toBe(e.size);
      const ms = performance.now() - started;
      if (ms > 1000) slow.push(`${e.name} (${Math.round(ms)} ms, ${e.size} bytes)`);
      total += n;
    }
    console.log(`${entries.length} entries, ${total} bytes, names as ${reader.nameEncoding}`);
    if (slow.length) console.log(`slow: ${slow.join('; ')}`);
  }, 600_000);
});
