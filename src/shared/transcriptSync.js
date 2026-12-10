'use strict';
// @ts-check

const DEFAULT_MAX_TRANSCRIPTS_PER_DEVICE = 200;
const DEFAULT_MAX_SYNC_SESSIONS_PER_TICK = 30;
const MAX_TRANSCRIPT_BATCH_BYTES = 900 * 1024;

/**
 * @param {string} client
 * @param {string} sessionId
 * @returns {string}
 */
function transcriptKey(client, sessionId) {
  return `${String(client || '').trim()}:${String(sessionId || '').trim()}`;
}

/**
 * In-memory/persisted transcript index for the Hub.
 * @param {Record<string, Record<string, { client: string, sessionId: string, updatedAt: string, detail: object }>>} [initial]
 */
function createTranscriptStore(initial = {}) {
  /** @type {Record<string, Record<string, { client: string, sessionId: string, updatedAt: string, detail: object }>>} */
  const data = Object.assign(Object.create(null), initial && typeof initial === 'object' ? initial : {});

  /**
   * @param {string} deviceId
   * @param {Array<{ client?: string, sessionId?: string, updatedAt?: string, detail?: object }>} entries
   * @param {number} [maxPerDevice]
   * @returns {number}
   */
  function put(deviceId, entries, maxPerDevice = DEFAULT_MAX_TRANSCRIPTS_PER_DEVICE) {
    const id = String(deviceId || '').trim();
    if (!id || !Array.isArray(entries)) return 0;
    if (!data[id] || typeof data[id] !== 'object') {
      data[id] = Object.create(null);
    }
    const bucket = data[id];
    let stored = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const client = String(entry.client || '').trim();
      const sessionId = String(entry.sessionId || '').trim();
      if (!client || !sessionId || !entry.detail || typeof entry.detail !== 'object') continue;
      const key = transcriptKey(client, sessionId);
      bucket[key] = {
        client,
        sessionId,
        updatedAt: String(entry.updatedAt || new Date().toISOString()),
        detail: entry.detail
      };
      stored += 1;
    }
    const keys = Object.keys(bucket);
    if (keys.length > maxPerDevice) {
      keys.sort((a, b) => String(bucket[a]?.updatedAt || '').localeCompare(String(bucket[b]?.updatedAt || '')));
      const excess = keys.length - maxPerDevice;
      for (let i = 0; i < excess; i += 1) {
        delete bucket[keys[i]];
      }
    }
    return stored;
  }

  /**
   * @param {string} deviceId
   * @param {string} client
   * @param {string} sessionId
   * @returns {{ found: boolean, detail?: object, updatedAt?: string }}
   */
  function get(deviceId, client, sessionId) {
    const id = String(deviceId || '').trim();
    const key = transcriptKey(client, sessionId);
    const entry = id && key ? data[id]?.[key] : null;
    if (!entry || !entry.detail) return { found: false };
    return { found: true, detail: entry.detail, updatedAt: entry.updatedAt };
  }

  /**
   * @param {string} deviceId
   */
  function removeDevice(deviceId) {
    const id = String(deviceId || '').trim();
    if (id && Object.prototype.hasOwnProperty.call(data, id)) {
      delete data[id];
    }
  }

  return { data, put, get, removeDevice };
}

/**
 * Collects changed/new session transcripts from a usage summary.
 * @param {any} summary
 * @param {{
 *   readDetail: (args: { client: string, sessionId: string, period: string, sessionCost: number }) => Promise<any>,
 *   previousSent?: Map<string, string>,
 *   maxSessions?: number
 * }} options
 * @returns {Promise<{ batch: Array<{ client: string, sessionId: string, updatedAt: string, detail: object }>, nextSent: Map<string, string> }>}
 */
async function collectTranscriptsForSync(summary, { readDetail, previousSent = new Map(), maxSessions = DEFAULT_MAX_SYNC_SESSIONS_PER_TICK }) {
  const nextSent = new Map(previousSent);
  const batch = [];
  const sessions = summary?.today?.sessions && typeof summary.today.sessions === 'object'
    ? Object.values(summary.today.sessions)
    : [];
  const sorted = [...sessions].sort((a, b) => String(b?.lastUsedAt || '').localeCompare(String(a?.lastUsedAt || '')));

  for (const session of sorted) {
    if (batch.length >= maxSessions) break;
    const client = String(session?.client || '').trim();
    const sessionId = String(session?.sessionId || '').trim();
    if (!client || !sessionId) continue;
    const key = transcriptKey(client, sessionId);
    const sig = `${Number(session?.totalTokens) || 0}:${String(session?.lastUsedAt || '')}`;
    if (nextSent.get(key) === sig) continue;

    try {
      const detail = await readDetail({
        client,
        sessionId,
        period: 'today',
        sessionCost: Number(session?.costUsd) || 0
      });
      if (detail?.found === true && !detail.error) {
        batch.push({
          client,
          sessionId,
          updatedAt: String(session?.lastUsedAt || summary?.updatedAt || new Date().toISOString()),
          detail
        });
        nextSent.set(key, sig);
      }
    } catch (_) {
      // Skip unreadable session transcripts without failing usage sync.
    }
  }

  return { batch, nextSent };
}

/**
 * Posts transcript batches to the Hub's `/api/sync/transcripts` endpoint.
 * @param {typeof fetch} fetchFn
 * @param {string} hubUrl
 * @param {{
 *   headers?: Record<string, string>,
 *   deviceId: string,
 *   transcripts: Array<{ client: string, sessionId: string, updatedAt: string, detail: object }>
 * }} options
 * @returns {Promise<{ uploaded: number }>}
 */
async function postTranscriptSync(fetchFn, hubUrl, { headers = {}, deviceId, transcripts = [] }) {
  if (!hubUrl || !deviceId || !Array.isArray(transcripts) || transcripts.length === 0) {
    return { uploaded: 0 };
  }
  const url = `${String(hubUrl).replace(/\/$/, '')}/api/sync/transcripts`;
  let uploaded = 0;
  let chunk = [];
  let chunkBytes = 64;

  const flush = async () => {
    if (chunk.length === 0) return;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ deviceId, transcripts: chunk })
    });
    if (!response.ok) {
      throw new Error(`Transcript sync failed (${response.status})`);
    }
    uploaded += chunk.length;
    chunk = [];
    chunkBytes = 64;
  };

  for (const item of transcripts) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (chunk.length > 0 && chunkBytes + itemBytes > MAX_TRANSCRIPT_BATCH_BYTES) {
      await flush();
    }
    chunk.push(item);
    chunkBytes += itemBytes;
  }
  await flush();
  return { uploaded };
}

/**
 * Fetches a remote device's session transcript from the Hub.
 * @param {typeof fetch} fetchFn
 * @param {string} hubUrl
 * @param {{
 *   headers?: Record<string, string>,
 *   deviceId: string,
 *   client: string,
 *   sessionId: string
 * }} options
 * @returns {Promise<any>}
 */
async function fetchRemoteTranscript(fetchFn, hubUrl, { headers = {}, deviceId, client, sessionId }) {
  if (!hubUrl || !deviceId || !client || !sessionId) return { found: false };
  const base = String(hubUrl).replace(/\/$/, '');
  const query = new URLSearchParams({ deviceId, client, sessionId });
  const response = await fetchFn(`${base}/api/sync/transcripts?${query.toString()}`, {
    method: 'GET',
    headers
  });
  if (!response.ok) return { found: false };
  const data = await response.json();
  if (data?.found === true && data.detail) return data.detail;
  return { found: false };
}

module.exports = {
  transcriptKey,
  createTranscriptStore,
  collectTranscriptsForSync,
  postTranscriptSync,
  fetchRemoteTranscript
};
