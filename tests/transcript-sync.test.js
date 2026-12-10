'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHub } = require('../src/hub/server');
const {
  createTranscriptStore,
  collectTranscriptsForSync,
  postTranscriptSync,
  fetchRemoteTranscript
} = require('../src/shared/transcriptSync');

test('createTranscriptStore stores, retrieves, prunes, and removes device transcripts', () => {
  const store = createTranscriptStore();
  const stored = store.put('linux-1', [
    { client: 'claude', sessionId: 's1', updatedAt: '2026-12-10T01:00:00Z', detail: { found: true, exchanges: [{ prompt: 'hi' }] } },
    { client: 'claude', sessionId: 's2', updatedAt: '2026-12-10T02:00:00Z', detail: { found: true, exchanges: [{ prompt: 'hello' }] } },
    { client: 'claude', sessionId: 's3', updatedAt: '2026-12-10T03:00:00Z', detail: { found: true, exchanges: [{ prompt: 'world' }] } }
  ], 2);

  assert.equal(stored, 3);
  assert.equal(store.get('linux-1', 'claude', 's1').found, false);
  assert.equal(store.get('linux-1', 'claude', 's2').found, true);
  assert.equal(store.get('linux-1', 'claude', 's3').detail.exchanges[0].prompt, 'world');

  store.removeDevice('linux-1');
  assert.equal(store.get('linux-1', 'claude', 's3').found, false);
});

test('collectTranscriptsForSync skips unchanged sessions and missing details', async () => {
  const summary = {
    updatedAt: '2026-12-10T03:00:00Z',
    today: {
      sessions: {
        'claude:s1': { client: 'claude', sessionId: 's1', totalTokens: 100, costUsd: 0.01, lastUsedAt: '2026-12-10T02:00:00Z' },
        'cursor:s2': { client: 'cursor', sessionId: 's2', totalTokens: 200, costUsd: 0.02, lastUsedAt: '2026-12-10T01:00:00Z' }
      }
    }
  };
  const calls = [];
  const readDetail = async ({ client, sessionId }) => {
    calls.push(`${client}:${sessionId}`);
    if (client === 'claude') return { found: true, exchanges: [{ prompt: 'fix bug' }] };
    return { found: false };
  };

  const first = await collectTranscriptsForSync(summary, { readDetail });
  assert.equal(first.batch.length, 1);
  assert.equal(first.batch[0].sessionId, 's1');
  assert.deepEqual(calls, ['claude:s1', 'cursor:s2']);

  calls.length = 0;
  const second = await collectTranscriptsForSync(summary, { readDetail, previousSent: first.nextSent });
  assert.equal(second.batch.length, 0);
  assert.deepEqual(calls, ['cursor:s2']);
});

test('Hub /api/sync/transcripts POST, GET, and device deletion cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-transcript-sync-'));
  const dataFile = path.join(tmpDir, 'devices.json');
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'test-secret',
    dataFile,
    logger: { error: () => {} }
  });
  await hub.start();
  try {
    const port = hub.server.address().port;
    const hubUrl = `http://127.0.0.1:${port}`;
    const headers = { authorization: 'Bearer test-secret' };

    const detail = { found: true, exchanges: [{ prompt: 'build feature', tokens: { input: 10, output: 20 } }] };
    const { uploaded } = await postTranscriptSync(fetch, hubUrl, {
      headers,
      deviceId: 'linux-desktop-1',
      transcripts: [{ client: 'claude', sessionId: 'sess-1', updatedAt: '2026-12-10T03:00:00Z', detail }]
    });
    assert.equal(uploaded, 1);

    const fetched = await fetchRemoteTranscript(fetch, hubUrl, {
      headers,
      deviceId: 'linux-desktop-1',
      client: 'claude',
      sessionId: 'sess-1'
    });
    assert.deepEqual(fetched, detail);

    const missing = await fetchRemoteTranscript(fetch, hubUrl, {
      headers,
      deviceId: 'linux-desktop-1',
      client: 'claude',
      sessionId: 'does-not-exist'
    });
    assert.equal(missing.found, false);

    const delRes = await fetch(`${hubUrl}/api/devices/linux-desktop-1`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 200);

    const afterDelete = await fetchRemoteTranscript(fetch, hubUrl, {
      headers,
      deviceId: 'linux-desktop-1',
      client: 'claude',
      sessionId: 'sess-1'
    });
    assert.equal(afterDelete.found, false);
  } finally {
    await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
