import {createHash} from 'node:crypto';
import {appendFile} from 'node:fs/promises';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {articles} from '../telegram/relay.mjs';

export const PAGE = '1366592206538225';
const REPO = 'nanasi999/hero-news-bluesky-auto';
const BRANCH = 'actions-state/social-posting';
const STATE = 'facebook-state.json';
// User's new-articles-only switch, 2026-12-04 17:19:40 JST. Never advance on redeploy.
export const FRESH_AFTER = Date.parse('2026-12-04T08:19:40Z');
const hash = value => createHash('sha256').update(value).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Fault extends Error {
  constructor(code, {rejected = false} = {}) { super(code); this.code = code; this.rejected = rejected; }
}
const faultCode = e => e instanceof Fault ? e.code : 'INTERNAL_FAILURE';

export function entries(source) {
  const result = articles(source).map(entry => {
    const lines = entry.text.split('\n');
    const link = lines.pop();
    if (/^#Tokusatsu(?: #(?:Ultraman|KamenRider|SuperSentai|Godzilla|Gamera)){1,3}$/.test(lines.at(-1) || '')) lines.pop();
    const message = lines.join('\n').replace(/^新着記事:\s*/, '').trim();
    if (!message || message.length > 5000) throw new Fault('INVALID_ARTICLE');
    return {key: entry.key, message, link};
  });
  // SNS creation time is only queue ordering, never proof of article publication.
  const times = new Map();
  const articleIds = new Map();
  for (const row of Object.values(source.posts)) {
    if (row.stage === 'confirmed' && ['bluesky', 'threads'].includes(row.platform)) {
      const ids = (row.identifiers || []).map(x => /^https?:\/\/hero-news\.com\/\?p=([1-9]\d*)$/.exec(x)?.[1]).filter(Boolean).map(Number);
      if (ids.some(x => !Number.isSafeInteger(x)) || new Set(ids).size > 1) throw new Fault('SOURCE_ID_CONFLICT');
      if (ids.length) for (const link of row.identifiers || []) {
        if (!/^https?:\/\/hero-news\.com\/archives\/[A-Za-z0-9_-]+\.html(?:#.*)?$/.test(link)) continue;
        const canonical = new URL(link); canonical.protocol = 'https:'; canonical.hash = '';
        if (articleIds.has(canonical.href) && articleIds.get(canonical.href) !== ids[0]) throw new Fault('SOURCE_ID_CONFLICT');
        articleIds.set(canonical.href, ids[0]);
      }
    }
    if (row.platform !== 'bluesky' || row.stage !== 'confirmed') continue;
    const time = Date.parse(row.payload?.createdAt);
    if (!Number.isFinite(time)) continue;
    for (const id of row.identifiers || []) {
      try { const url = new URL(id); url.protocol = 'https:'; url.hash = ''; times.set(hash(url.href), time); } catch {}
    }
  }
  return result.map(e => ({...e, ...(articleIds.has(e.link) ? {sourceArticleId: articleIds.get(e.link)} : {}), time: times.get(e.key) || 0})).sort((a, b) => a.time - b.time || a.key.localeCompare(b.key));
}

export function validate(state) {
  if (!state || state.version !== 1 || state.page !== PAGE || !state.posts ||
      typeof state.posts !== 'object' || Array.isArray(state.posts) || typeof state.initialized !== 'boolean') throw new Fault('INVALID_STATE');
  for (const [key, row] of Object.entries(state.posts)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !row || !['baseline', 'pending', 'sending', 'confirmed'].includes(row.status)) throw new Fault('INVALID_STATE');
    if (row.status === 'confirmed' && !new RegExp('^' + PAGE + '_\\d+$').test(row.id || '')) throw new Fault('INVALID_STATE');
    if (row.articleId !== undefined && (!Number.isSafeInteger(row.articleId) || row.articleId <= 0)) throw new Fault('INVALID_STATE');
  }
  if (state.incident !== null && (!state.incident || !/^[A-Z0-9_]+$/.test(state.incident.code) ||
      !Number.isFinite(state.incident.retryAt))) throw new Fault('INVALID_STATE');
}

export async function deliver({source, read, save, health, send, verify, publication = rssPublicationClient(), now = () => Date.now()}) {
  let {state, sha} = await read();
  // This is an established relay. Missing history must never recreate a sending queue.
  if (state === null) throw new Fault('STATE_MISSING');
  validate(state);
  if (!state.initialized) throw new Fault('STATE_NOT_INITIALIZED');
  if (state.incident && state.incident.retryAt > now()) {
    return {status: 'paused', sent: 0, code: state.incident.code, notify: false};
  }
  const checkpoint = async () => { sha = await save(sha, state); };
  let sent = 0;
  try {
    await health();
    const candidates = entries(await source());
    // A known post ID can be reconciled by reading; this never repeats a POST.
    for (const row of Object.values(state.posts)) {
      if (row.status !== 'sending' || !row.id) continue;
      await verify(row.id, row);
      row.status = 'confirmed';
      await checkpoint();
    }
    for (const candidate of candidates) {
      if (sent >= 10) break;
      const existing = state.posts[candidate.key];
      if (existing && existing.status !== 'pending') continue;
      const proof = await publication(candidate);
      const published = proof?.time;
      if (!Number.isSafeInteger(published) || published <= 0 || published > now()) throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED');
      if (!proof || !Number.isSafeInteger(proof.id) || proof.id <= 0 || !/^https:\/\/hero-news\.com\/archives\/[A-Za-z0-9_-]+\.html$/.test(proof.link)) throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED');
      if (candidate.sourceArticleId !== undefined && candidate.sourceArticleId !== proof.id) throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED');
      const entry = {...candidate, key: hash(proof.link), link: proof.link};
      // Canonical permalink and ?p=ID share a reservation, in either arrival order.
      const canonical = state.posts[entry.key];
      const legacyId = state.posts[hash('https://hero-news.com/?p=' + proof.id)];
      const sameArticle = Object.values(state.posts).find(row => row.articleId === proof.id && row.status !== 'pending');
      if ((canonical && canonical.status !== 'pending') || (legacyId && legacyId.status !== 'pending') || sameArticle) continue;
      if (published <= FRESH_AFTER) {
        state.posts[entry.key] = {status: 'baseline', reason: 'published_before_fresh_only',
          link: entry.link, articleId: proof.id, publishedAt: new Date(published).toISOString()};
        await checkpoint();
        continue;
      }
      state.posts[entry.key] = {status: 'sending', link: entry.link, articleId: proof.id, message: entry.message};
      await checkpoint();
      let id;
      try { id = await send(entry); }
      catch (e) {
        // Only an explicit rejection proves that this attempt did not publish.
        if (e instanceof Fault && e.rejected) state.posts[entry.key].status = 'pending';
        throw e;
      }
      state.posts[entry.key].id = id;
      await checkpoint();
      await verify(id, entry);
      state.posts[entry.key] = {status: 'confirmed', id, articleId: proof.id};
      await checkpoint();
      sent++;
    }
    if (Object.values(state.posts).some(row => row.status === 'sending')) throw new Fault('DELIVERY_NEEDS_RECONCILIATION');
    if (state.incident) { state.incident = null; await checkpoint(); }
    return {status: 'healthy', sent, notify: false};
  } catch (e) {
    const code = faultCode(e);
    const notify = !state.incident;
    state.incident = {code, retryAt: now() + (code.includes('AUTH') ? 6 * 3600000 : 30 * 60000)};
    // A checkpoint failure must not be replaced by a success result.
    await checkpoint();
    return {status: 'paused', code, sent, notify};
  }
}

export function parsePublicationFeed(xml) {
  try {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3',
      [fileURLToPath(new URL('./rss-publication.py', import.meta.url))],
      {input: xml, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    return JSON.parse(output);
  } catch { throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED'); }
}

export function rssPublicationClient(fetcher = fetch, sleep = pause) {
  let feed;
  const fallback = publicationClient(fetcher, sleep);
  const load = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetcher('https://hero-news.com/feed', {method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000), headers: {Accept: 'application/rss+xml'}});
        if (!res.ok || !res.body) throw Error();
        const chunks = []; let bytes = 0;
        for await (const chunk of res.body) {
          bytes += chunk.length; if (bytes > 4 * 1024 * 1024) throw Error(); chunks.push(chunk);
        }
        return parsePublicationFeed(Buffer.concat(chunks));
      } catch { if (attempt === 2) throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED'); await sleep(1000 * 2 ** attempt); }
    }
  };
  return async entry => {
    feed ||= load();
    const rows = await feed;
    const id = /^https:\/\/hero-news\.com\/\?p=([1-9]\d*)$/.exec(entry.link)?.[1];
    const matches = rows.filter(row => id ? row.id === Number(id) : row.link === entry.link);
    if (!matches.length) return fallback(entry);
    if (matches.length !== 1 || (entry.sourceArticleId !== undefined && matches[0].id !== entry.sourceArticleId)) throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED');
    return matches[0];
  };
}

// Read the original WordPress publication time. Missing/ambiguous data must retry,
// not become a permanent baseline. Neither modified time nor SNS time is a fallback.
export function publicationClient(fetcher = fetch, sleep = pause, diagnostic = row => console.error('Facebook publication lookup: ' + JSON.stringify(row))) {
  return async entry => {
    let url, match, postId;
    try {
      url = new URL(entry.link);
      if (url.origin !== 'https://hero-news.com' || url.username || url.password || url.hash) throw Error();
      match = /^\/archives\/([A-Za-z0-9_-]+)\.html$/.exec(url.pathname);
      if (match && !url.search) { /* canonical permalink */ }
      else if (url.pathname === '/' && /^\?p=[1-9]\d*$/.test(url.search)) postId = Number(url.searchParams.get('p'));
      else throw Error();
      if (postId !== undefined && !Number.isSafeInteger(postId)) throw Error();
    } catch { throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED'); }
    const endpoint = 'https://hero-news.com/wp-json/wp/v2/posts' +
      (postId ? '/' + postId + '?' : '?slug=' + encodeURIComponent(match[1]) + '&per_page=2&') +
      '_fields=id,link,status,date_gmt';
    for (let attempt = 0; attempt < 3; attempt++) {
      let reason = 'transport', status = null;
      try {
        const res = await fetcher(endpoint, {method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000), headers: {Accept: 'application/json'}});
        status = res.status; reason = 'http';
        if (!res.ok) throw Error();
        reason = 'json';
        const body = await res.json();
        reason = 'identity';
        const row = postId ? body : Array.isArray(body) && body.length === 1 ? body[0] : null;
        if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 || row.status !== 'publish') throw Error();
        const canonical = new URL(row.link);
        if (!/^https:\/\/hero-news\.com\/archives\/[A-Za-z0-9_-]+\.html$/.test(canonical.href) || canonical.username || canonical.password) throw Error();
        if (postId ? row.id !== postId : canonical.href !== url.href) throw Error();
        reason = 'date';
        if (typeof row.date_gmt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(row.date_gmt)) throw Error();
        const published = Date.parse(row.date_gmt + 'Z');
        if (!Number.isSafeInteger(published) || new Date(published).toISOString() !== row.date_gmt + '.000Z') throw Error();
        return {time: published, link: canonical.href, id: row.id};
      } catch {
        if (attempt === 2) {
          diagnostic({endpoint, status, reason});
          throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED');
        }
        await sleep(1000 * 2 ** attempt);
      }
    }
  };
}

export function graphClient(token, fetcher = fetch, sleep = pause) {
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) throw new Fault('FACEBOOK_SECRET_MISSING');
  async function request(method, path, data) {
    const attempts = method === 'GET' ? 3 : 1;
    for (let n = 0; n < attempts; n++) {
      try {
        const res = await fetcher('https://graph.facebook.com/v25.0/' + path, {
          method, headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/x-www-form-urlencoded'},
          body: data ? new URLSearchParams(data).toString() : undefined,
          signal: AbortSignal.timeout(30000), redirect: 'error'
        });
        let body;
        try { body = await res.json(); } catch { throw new Fault('FACEBOOK_RESPONSE_UNCERTAIN'); }
        if (!res.ok || body?.error) {
          const code = body?.error?.code;
          const auth = code === 190 || res.status === 401;
          const rejected = [400, 401, 403, 429].includes(res.status) && Number.isInteger(code) && body.error.is_transient !== true;
          throw new Fault(auth ? 'FACEBOOK_AUTH_FAILED' : 'FACEBOOK_API_REJECTED', {rejected});
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Fault('FACEBOOK_RESPONSE_UNCERTAIN');
        return body;
      } catch (e) {
        if (n + 1 === attempts || (e instanceof Fault && e.rejected)) throw e instanceof Fault ? e : new Fault('FACEBOOK_RESPONSE_UNCERTAIN');
        await sleep(1000 * 2 ** n);
      }
    }
  }
  return {
    health: async () => {
      const result = await request('GET', 'me?fields=id,name');
      if (result.id !== PAGE) throw new Fault('FACEBOOK_PAGE_MISMATCH');
    },
    send: async entry => {
      const result = await request('POST', PAGE + '/feed', {message: entry.message, link: entry.link});
      if (!new RegExp('^' + PAGE + '_\\d+$').test(result.id || '')) throw new Fault('FACEBOOK_RESPONSE_UNCERTAIN');
      return result.id;
    },
    verify: async (id, entry) => {
      if (!new RegExp('^' + PAGE + '_\\d+$').test(id || '')) throw new Fault('INVALID_POST_ID');
      const result = await request('GET', id + '?fields=id,message');
      if (result.id !== id || result.message !== entry.message) throw new Fault('FACEBOOK_VERIFY_FAILED');
    }
  };
}

export function githubStore(token, fetcher = fetch, sleep = pause) {
  if (!token) throw new Fault('GITHUB_SECRET_MISSING');
  async function request(path, method = 'GET', data) {
    for (let n = 0; n < (method === 'GET' ? 3 : 1); n++) {
      try {
        const res = await fetcher('https://api.github.com/repos/' + REPO + path, {
          method, headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'Cache-Control': 'no-cache'},
          body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(30000), redirect: 'error'
        });
        if (res.status === 404 && method === 'GET') return null;
        if (!res.ok) throw new Fault('GITHUB_HTTP_' + res.status);
        return await res.json();
      } catch (e) {
        if (method !== 'GET' || n === 2) throw e instanceof Fault ? e : new Fault('GITHUB_TRANSPORT_FAILED');
        await sleep(1000 * 2 ** n);
      }
    }
  }
  async function readFile(path) {
    if (![STATE, 'test-ledger.json'].includes(path)) throw new Fault('INVALID_STATE_PATH');
    const ref = await request('/git/ref/heads/' + BRANCH);
    if (!/^[a-f0-9]{40}$/.test(ref?.object?.sha || '')) throw new Fault('STATE_BRANCH_UNAVAILABLE');
    const file = await request('/contents/' + path + '?ref=' + ref.object.sha);
    if (!file) return {state: null, sha: null};
    if (!/^[a-f0-9]{40}$/.test(file.sha || '')) throw new Fault('INVALID_STATE_FILE');
    let payload = file;
    if (file.encoding === 'none' && file.content === '') {
      payload = await request('/git/blobs/' + file.sha);
      if (payload?.sha !== file.sha) throw new Fault('INVALID_STATE_FILE');
    }
    if (payload.encoding !== 'base64') throw new Fault('INVALID_STATE_FILE');
    try {
      const bytes = Buffer.from(payload.content, 'base64');
      if (payload !== file && (file.size !== bytes.length || payload.size !== bytes.length)) throw new Error();
      return {state: JSON.parse(bytes.toString('utf8')), sha: file.sha};
    }
    catch { throw new Fault('INVALID_STATE_FILE'); }
  }
  return {
    read: () => readFile(STATE),
    source: async () => {
      const {state} = await readFile('test-ledger.json');
      if (!state) throw new Fault('SOURCE_MISSING');
      return state;
    },
    save: async (sha, state) => {
      validate(state);
      const serialized = JSON.stringify(state);
      for (let n = 0; n < 3; n++) {
        try {
          const saved = await request('/contents/' + STATE, 'PUT', {
            branch: BRANCH, ...(sha ? {sha} : {}), message: 'Checkpoint Facebook delivery',
            content: Buffer.from(serialized).toString('base64')
          });
          if (/^[a-f0-9]{40}$/.test(saved?.content?.sha || '')) return saved.content.sha;
        } catch {}
        // A lost PUT response may follow a committed write. Compare, never overwrite.
        const actual = await readFile(STATE);
        if (JSON.stringify(actual.state) === serialized) return actual.sha;
        if (actual.sha !== sha) throw new Fault('STATE_CONFLICT');
        if (n < 2) await sleep(1000 * 2 ** n);
      }
      throw new Fault('STATE_CHECKPOINT_FAILED');
    }
  };
}

export function deliverySummary(result) {
  const summary = `Facebook: ${result.status}; confirmed this run: ${result.sent}; ${result.code || 'no incident'}.`;
  return {summary, markdown: `## Facebook delivery\n${summary}\n\n${result.status === 'paused' ? 'Publication is paused or requires reconciliation. This is NOT a successful delivery. Repeated incident emails are suppressed.\n' : ''}Only articles published after 2026-12-04 17:19:40 JST are eligible. Unverified publication dates pause delivery for retry.\nCurrent token expiry is not verified; a successful identity check does not establish its expiry.\n`};
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== REPO || process.env.GITHUB_REF !== 'refs/heads/main') throw new Fault('UNAUTHORIZED_RUNNER');
  const store = githubStore(process.env.GH_STATE_TOKEN);
  // Delay credential validation until after state loading so a missing secret is deduplicated.
  let api;
  const result = await deliver({...store,
    health: async () => { api = graphClient(process.env.FACEBOOK_PAGE_ACCESS_TOKEN); await api.health(); },
    send: entry => api.send(entry), verify: (id, entry) => api.verify(id, entry)
  });
  const {summary, markdown} = deliverySummary(result);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (result.notify) { console.error('::error::Facebook delivery paused: ' + result.code); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('Facebook stopped safely: ' + faultCode(e)); process.exitCode = 1; });
}

