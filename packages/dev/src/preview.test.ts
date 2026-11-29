import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Context, realIo } from '@plexus-ms/lib';
import { previewConsumers } from './preview.ts';

test('the preview of a workspace with no repo generated from the templates says so and previews nothing', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'plx-preview-'));
  try {
    const stderr = new PassThrough();
    let out = '';
    stderr.on('data', (c: Buffer) => {
      out += c;
    });
    const ctx = new Context({ dryRun: true }, { ...realIo(), stdout: new PassThrough(), stderr });
    const summary = await previewConsumers(ctx, ws, '0.2.0');
    assert.match(out, /• no repo generated from the templates found under /);
    assert.deepEqual([summary.clean, summary.conflicted, summary.failed, summary.skipped], [[], [], [], []]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
