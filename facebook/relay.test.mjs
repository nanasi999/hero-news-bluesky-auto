import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PAGE, Fault, entries, validate, deliver, graphClient, githubStore, publicationClient, rssPublicationClient, parsePublicationFeed, deliverySummary} from './relay.mjs';

globalThis.fetch = () => { throw Error('Network forbidden in tests'); };
const rssItem = '<item><link>https://hero-news.com/archives/1796322886.html</link><guid isPermaLink="false">https://hero-news.com/?p=131833</guid><pubDate>Fri, 04 Dec 2026 09:00:44 +0000</pubDate><description><![CDATA[<item><pubDate>fake</pubDate></item>]]></description></item>';
const rss = content => '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><link>https://hero-news.com</link>' + content + '</channel></rss>';
test('RSS original date binds exact canonical URL and GUID and ignores description markup', async () => {
  const calls = [];
  const read = rssPublicationClient(async (url, options) => {calls.push({url, options});return new Response(rss(rssItem));});
  const entry = {link:'https://hero-news.com/archives/1796322886.html',sourceArticleId:131833};
  assert.deepEqual(await read(entry), {id:131833,link:entry.link,time:Date.parse('2026-12-04T09:00:44Z')});
  await read(entry); assert.equal(calls.length,1);
  assert.equal(calls[0].url,'https://hero-news.com/feed');assert.equal(calls[0].options.redirect,'error');
  await assert.rejects(()=>read({...entry,sourceArticleId:2}),/ARTICLE_PUBLICATION_UNVERIFIED/);
});
for (const bad of [rss(rssItem+rssItem), rss(rssItem.replace('</description></item>','</description><pubDate>Fri, 04 Dec 2026 09:00:44 +0000</pubDate></item>')), rss(rssItem.replace('Fri, 04 Dec','Thu, 04 Dec')), rss(rssItem.replace('04 Dec','30 Feb')), rss(rssItem.replace(' +0000','')), rss(rssItem.replace('https://hero-news.com/?p=131833','https://evil.test/?p=131833')), rss(rssItem).replace('<rss','<!DOCTYPE rss [<!ENTITY x "bad">]><rss'), rss(rssItem).slice(0,-10), Buffer.from(rss(rssItem),'utf16le')]) {
  test('unsafe or ambiguous RSS is rejected ' + String(bad).slice(-55),()=>assert.throws(()=>parsePublicationFeed(bad),/ARTICLE_PUBLICATION_UNVERIFIED/));
}
test('RSS HTTP failure and size overflow stop without sending or ignoring publication', async () => {
  for (const make of [()=>new Response('denied',{status:403}),()=>new Response('x'.repeat(4*1024*1024+1))]) {
    const read=rssPublicationClient(async()=>make(),async()=>{});
    await assert.rejects(()=>read({link:'https://hero-news.com/archives/1796322886.html'}),/ARTICLE_PUBLICATION_UNVERIFIED/);
  }
});
test('RSS absence uses strict public API and never invents a date or old baseline',async()=>{
  const calls=[];const read=rssPublicationClient(async url=>{calls.push(url);return url.endsWith('/feed')?new Response(rss('')):new Response('denied',{status:403});},async()=>{});
  await assert.rejects(()=>read({link:'https://hero-news.com/archives/1796322886.html'}),/ARTICLE_PUBLICATION_UNVERIFIED/);
  assert.equal(calls.length,4);
});
test('summary never reports an obsolete token expiry as the current credential', () => {
  const healthy = deliverySummary({status: 'healthy', sent: 0});
  assert.match(healthy.markdown, /Current token expiry is not verified/);
  assert.doesNotMatch(healthy.markdown, /2026-11-27|Renew the Page token now/);
  assert.match(healthy.summary, /confirmed this run: 0/);
  assert.match(deliverySummary({status: 'paused', sent: 0, code: 'ARTICLE_PUBLICATION_UNVERIFIED'}).markdown, /NOT a successful delivery/);
});
const copy = value => structuredClone(value);
const item = (n, title = '\u4eee\u9762\u30e9\u30a4\u30c0\u30fc test') => ({
  platform: 'bluesky', stage: 'confirmed', identifiers: [`https://hero-news.com/archives/${n}.html`],
  payload: {text: `\u65b0\u7740\u8a18\u4e8b: ${title}\n#\u7279\u64ae #\u4eee\u9762\u30e9\u30a4\u30c0\u30fc\n\n\u8a18\u4e8b\u3092\u8aad\u3080`, createdAt: new Date(1700000000000 + n * 1000).toISOString()}
});
const ledger = (...rows) => ({posts: Object.fromEntries(rows.map((r, i) => [String(i), r]))});
const blank = () => ({version: 1, page: PAGE, initialized: true, posts: {}, incident: null});
const proof = (entry, iso = '2026-12-04T08:19:41Z') => ({time: Date.parse(iso), link: entry.link, id: 100 + Number(/\/(\d+)\.html$/.exec(entry.link)?.[1])});
function harness(source = ledger(item(1)), initial = blank()) {
  let state = copy(initial), sha = initial ? 1 : null, time = 1800000000000;
  const sent = [], verified = [];
  const deps = {
    source: async () => copy(source), read: async () => ({state: copy(state), sha}),
    save: async (old, body) => { assert.equal(old, sha); state = copy(body); sha = (sha || 0) + 1; return sha; },
    publication: async e => proof(e),
    health: async () => {}, send: async e => { sent.push(copy(e)); return PAGE + '_' + sent.length; },
    verify: async (id, entry) => { verified.push({id, entry: copy(entry)}); }, now: () => time
  };
  return {deps, sent, verified, state: () => copy(state), advance: () => { time += 7 * 3600000; }, source: s => { source = s; }};
}
test('publication dates are proven before excluding newly observed history', async () => {
  const h = harness(ledger(item(9), item(1), item(5)));
  h.deps.publication = async e => proof(e, e.link.endsWith('/9.html') ? '2026-12-04T08:19:41Z' : '2026-12-04T08:19:39Z');
  const result = await deliver(h.deps);
  assert.equal(result.sent, 1); assert.ok(h.sent[0].link.endsWith('/9.html'));
  assert.equal(Object.values(h.state().posts).filter(x => x.status === 'baseline').length, 2);
  await deliver(h.deps); assert.equal(h.sent.length, 1);
});
test('source remains immutable and SNS duplicates merge', () => {
  const blue = item(1), threads = {...copy(blue), platform: 'threads', payload: {text: '\u4eee\u9762\u30e9\u30a4\u30c0\u30fc title\n#\u4eee\u9762\u30e9\u30a4\u30c0\u30fc\n\n' + blue.identifiers[0], topic_tag: '\u4eee\u9762\u30e9\u30a4\u30c0\u30fc'}};
  const source = ledger(blue, threads), before = copy(source);
  const result = entries(source);
  assert.equal(result.length, 1); assert.equal(result[0].message, '\u4eee\u9762\u30e9\u30a4\u30c0\u30fc title'); assert.deepEqual(source, before);
});

test('source article ID is retained and a conflicting publication ID cannot send', async () => {
  const one=item(1);one.identifiers.push('https://hero-news.com/?p=131833');
  assert.equal(entries(ledger(one))[0].sourceArticleId,131833);
  const h=harness(ledger(one));
  assert.equal((await deliver(h.deps)).code,'ARTICLE_PUBLICATION_UNVERIFIED');assert.equal(h.sent.length,0);
  const two=copy(one);two.identifiers[1]='https://hero-news.com/?p=131834';
  assert.throws(()=>entries(ledger(one,two)),/SOURCE_ID_CONFLICT/);
});
test('canonical http and fragment duplicates are collapsed', () => {
  const one = item(1), two = copy(one); two.identifiers = ['http://hero-news.com/archives/1.html#top'];
  assert.equal(entries(ledger(one, two)).length, 1);
});
test('foreign URLs and unconfirmed records are ignored', () => {
  const a = item(1); a.identifiers = ['https://evil.test/1', 'https://hero-news.com@evil.test/1'];
  const b = item(2); b.stage = 'publishing';
  assert.equal(entries(ledger(a, b)).length, 0);
});
test('normal batching keeps remaining entries for next execution', async () => {
  const h = harness(ledger(...Array.from({length: 24}, (_, n) => item(n))), blank());
  assert.equal((await deliver(h.deps)).sent, 10);
  assert.equal((await deliver(h.deps)).sent, 10);
  assert.equal((await deliver(h.deps)).sent, 4);
  assert.equal((await deliver(h.deps)).sent, 0);
  assert.equal(new Set(h.sent.map(e => e.key)).size, 24);
});
test('new article after initialization publishes once', async () => {
  const h = harness(); await deliver(h.deps); h.source(ledger(item(1), item(2)));
  assert.equal((await deliver(h.deps)).sent, 1); await deliver(h.deps); assert.equal(h.sent.length, 2);
});
test('empty source is idle; missing SNS timestamp never excludes a verified new article', async () => {
  const h = harness(ledger()); const r = await deliver(h.deps);
  assert.equal(r.status, 'healthy'); assert.equal(r.sent, 0); assert.equal(h.state().initialized, true);
  h.advance(); const a = item(1); delete a.payload.createdAt; h.source(ledger(a));
  await deliver(h.deps); assert.equal(h.sent.length, 1);
});
test('lost publication response is never automatically resent', async () => {
  const h = harness(); h.deps.send = async e => { h.sent.push(e); throw new Fault('FACEBOOK_RESPONSE_UNCERTAIN'); };
  assert.equal((await deliver(h.deps)).notify, true);
  assert.equal((await deliver(h.deps)).notify, false);
  h.advance(); assert.equal((await deliver(h.deps)).code, 'DELIVERY_NEEDS_RECONCILIATION');
  h.advance(); await deliver(h.deps); assert.equal(h.sent.length, 1);
});
test('structured rejection is pending and retried only after cooldown', async () => {
  const h = harness(); const send = h.deps.send; let attempts = 0;
  h.deps.send = async e => { if (!attempts++) throw new Fault('FACEBOOK_AUTH_FAILED', {rejected: true}); return send(e); };
  assert.equal((await deliver(h.deps)).notify, true);
  await deliver(h.deps); assert.equal(attempts, 1);
  h.advance(); assert.equal((await deliver(h.deps)).status, 'healthy'); assert.equal(h.sent.length, 1);
});
test('repeated authentication errors notify once and do not POST', async () => {
  const h = harness(); let checks = 0;
  h.deps.health = async () => { checks++; throw new Fault('FACEBOOK_AUTH_FAILED'); };
  assert.equal((await deliver(h.deps)).notify, true);
  await deliver(h.deps); assert.equal(checks, 1);
  h.advance(); assert.equal((await deliver(h.deps)).notify, false); assert.equal(h.sent.length, 0);
  h.advance(); h.deps.health = async () => {}; assert.equal((await deliver(h.deps)).status, 'healthy');
  assert.equal(h.state().incident, null);
});
test('verification read failure reconciles known ID without resending', async () => {
  const h = harness(); let reads = 0;
  h.deps.verify = async () => { if (!reads++) throw new Fault('FACEBOOK_VERIFY_FAILED'); };
  await deliver(h.deps); assert.equal(h.sent.length, 1);
  h.advance(); assert.equal((await deliver(h.deps)).status, 'healthy'); assert.equal(h.sent.length, 1);
});
for (const position of [1, 2, 3, 4]) {
  for (const committed of [false, true]) {
    test(`checkpoint ${position} interruption committed=${committed} never duplicates`, async () => {
      const h = harness(); const save = h.deps.save; let calls = 0;
      h.deps.save = async (...args) => {
        if (++calls === position) { if (committed) await save(...args); throw new Fault('STATE_CHECKPOINT_FAILED'); }
        return save(...args);
      };
      try { await deliver(h.deps); } catch {}
      h.deps.save = save; h.advance(); await deliver(h.deps); h.advance(); await deliver(h.deps);
      assert.ok(h.sent.length <= 1);
    });
  }
}
test('concurrent reservation conflict cannot cause a second POST', async () => {
  const h = harness(ledger(item(1)), blank());
  await Promise.allSettled([deliver(h.deps), deliver(h.deps)]);
  assert.equal(h.sent.length, 1);
});
for (const state of [{...blank(), page: 'other'}, {...blank(), initialized: undefined}, {...blank(), posts: []}, {...blank(), incident: {code: 'token secret', retryAt: 0}}]) {
  test('invalid state fails closed: ' + JSON.stringify(state), () => assert.throws(() => validate(state)));
}
const response = (body, status = 200) => ({ok: status < 300, status, json: async () => body});

test('late-arriving old article is excluded by article publication, not SNS creation time', async () => {
  const old = item(1); old.payload.createdAt = '2026-12-05T00:00:00Z';
  const h = harness(ledger(old), blank());
  h.deps.publication = async e => proof(e, '2026-12-04T08:19:39Z');
  const result = await deliver(h.deps);
  assert.equal(result.sent, 0); assert.equal(h.sent.length, 0);
  const row = Object.values(h.state().posts)[0];
  assert.equal(row.status, 'baseline'); assert.equal(row.reason, 'published_before_fresh_only');
  assert.equal(row.publishedAt, '2026-12-04T08:19:39.000Z');
});

test('cutoff second is excluded and next second posts exactly once', async () => {
  const h = harness(ledger(item(1), item(2)), blank());
  h.deps.publication = async e => proof(e, e.link.endsWith('/1.html') ? '2026-12-04T08:19:40Z' : '2026-12-04T08:19:41Z');
  assert.equal((await deliver(h.deps)).sent, 1);
  assert.ok(h.sent[0].link.endsWith('/2.html'));
  assert.equal((await deliver(h.deps)).sent, 0);
});

for (const value of [null, undefined, NaN, 0, Infinity, '2026-12-04T08:19:41Z', 1900000000000]) {
  test('unverified or future publication holds without permanent exclusion: ' + value, async () => {
    const h = harness(ledger(item(1)), blank()); h.deps.publication = async e => ({...proof(e), time: value});
    const result = await deliver(h.deps);
    assert.equal(result.status, 'paused'); assert.equal(result.code, 'ARTICLE_PUBLICATION_UNVERIFIED');
    assert.equal(h.sent.length, 0); assert.equal(Object.keys(h.state().posts).length, 0);
    h.advance(); h.deps.publication = async e => proof(e);
    assert.equal((await deliver(h.deps)).sent, 1);
  });
}

test('publication lookup failure retries later and preserves prior confirmed/baseline records', async () => {
  const h = harness(ledger(item(1), item(2)), blank()); await deliver(h.deps);
  const before = h.state().posts; h.source(ledger(item(1), item(2), item(3)));
  h.deps.publication = async () => { throw new Fault('ARTICLE_PUBLICATION_UNVERIFIED'); };
  assert.equal((await deliver(h.deps)).status, 'paused'); assert.deepEqual(h.state().posts, before);
  h.advance(); h.deps.publication = async e => proof(e);
  assert.equal((await deliver(h.deps)).sent, 1);
});
test('Graph adapter exact request contract, fixed destination, no token URL', async () => {
  const calls = [], token = 'FAKE_TEST_TOKEN';
  const api = graphClient(token, async (url, options) => {
    calls.push({url, options});
    return response(url.includes('/me?') ? {id: PAGE} : options.method === 'POST' ? {id: PAGE + '_55'} : {id: PAGE + '_55', message: 'Title'});
  });
  await api.health(); const id = await api.send({message: 'Title', link: 'https://hero-news.com/archives/1.html'}); await api.verify(id, {message: 'Title'});
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, 'https://graph.facebook.com/v25.0/' + PAGE + '/feed');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[1].options.body)), {message: 'Title', link: 'https://hero-news.com/archives/1.html'});
  for (const c of calls) { assert.ok(!c.url.includes(token)); assert.equal(c.options.redirect, 'error'); assert.equal(c.options.headers.Authorization, 'Bearer ' + token); }
});
test('wrong Page prevents publishing', async () => {
  const api = graphClient('FAKE', async () => response({id: 'another'}));
  await assert.rejects(api.health, /PAGE_MISMATCH/);
});
test('POST transport errors are sanitized and never retried', async () => {
  let calls = 0; const api = graphClient('FAKE_SECRET', async () => { calls++; throw Error('FAKE_SECRET remote body'); });
  await assert.rejects(() => api.send({message: 'x', link: 'https://hero-news.com/1'}), /RESPONSE_UNCERTAIN/); assert.equal(calls, 1);
});
test('GET transient failure retries boundedly', async () => {
  let calls = 0; const api = graphClient('FAKE', async () => { if (++calls < 3) throw Error(); return response({id: PAGE}); }, async () => {});
  await api.health(); assert.equal(calls, 3);
});
for (const [status, body, rejected] of [[400, {error: {code: 190}}, true], [429, {error: {code: 4}}, true], [400, {error: {code: 2, is_transient: true}}, false], [500, {error: {code: 2}}, false], [400, {}, false], [200, {id: 'wrong'}, false]]) {
  test('Graph status ' + status + ' classification ' + JSON.stringify(body), async () => {
    const api = graphClient('FAKE', async () => response(body, status));
    await assert.rejects(() => api.send({message: 'x', link: 'https://hero-news.com/1'}), e => e instanceof Fault && e.rejected === rejected);
  });
}
test('readback mismatched body never confirms', async () => {
  const api = graphClient('FAKE', async () => response({id: PAGE + '_1', message: 'other'}));
  await assert.rejects(() => api.verify(PAGE + '_1', {message: 'expected'}), /VERIFY_FAILED/);
});
test('GitHub reads large source by immutable blob and rejects a mismatched SHA', async () => {
  const source = {lock: null, posts: {entry: 'x'.repeat(1 << 20)}};
  const bytes = Buffer.from(JSON.stringify(source));
  const sha = 'b'.repeat(40);
  let blobSha = sha;
  const store = githubStore('FAKE', async (url, options) => {
    assert.equal(options.method, 'GET');
    if (url.includes('/git/ref/')) return response({object: {sha: 'a'.repeat(40)}});
    if (url.includes('/contents/')) return response({encoding: 'none', content: '', sha, size: bytes.length});
    assert.ok(url.endsWith('/git/blobs/' + sha));
    return response({encoding: 'base64', content: bytes.toString('base64'), sha: blobSha, size: bytes.length});
  });
  assert.deepEqual(await store.source(), source);
  blobSha = 'c'.repeat(40);
  await assert.rejects(() => store.source(), /INVALID_STATE_FILE/);
});
test('GitHub checkpoint reconciles a lost accepted PUT without repeating it', async () => {
  let stored = null, writes = 0;
  const store = githubStore('FAKE', async (url, options) => {
    if (options.method === 'PUT') { writes++; stored = JSON.parse(options.body); throw Error('lost response'); }
    if (url.includes('/git/ref/')) return response({object: {sha: 'a'.repeat(40)}});
    return response({encoding: 'base64', sha: 'b'.repeat(40), content: stored.content});
  }, async () => {});
  assert.equal(await store.save(null, blank()), 'b'.repeat(40)); assert.equal(writes, 1);
});
test('GitHub checkpoint refuses newer unrelated state', async () => {
  const store = githubStore('FAKE', async (url, options) => {
    if (options.method === 'PUT') return response({}, 409);
    if (url.includes('/git/ref/')) return response({object: {sha: 'a'.repeat(40)}});
    return response({encoding: 'base64', sha: 'c'.repeat(40), content: Buffer.from(JSON.stringify({...blank(), initialized: false})).toString('base64')});
  }, async () => {});
  await assert.rejects(() => store.save('b'.repeat(40), blank()), /STATE_CONFLICT/);
});
test('workflow has dedicated concurrency, tests before secrets, no cron or shared writes', () => {
  const yml = readFileSync(new URL('../.github/workflows/facebook-relay.yml', import.meta.url), 'utf8');
  assert.match(yml, /group: facebook-heronews/); assert.match(yml, /cancel-in-progress: false/);
  assert.ok(yml.indexOf('node --test') < yml.indexOf('FACEBOOK_PAGE_ACCESS_TOKEN'));
  assert.ok(!yml.includes('schedule:')); assert.match(yml, /workflow_run:/);
});
test('operational recovery does not clear incident after health alone', async () => {
  const h = harness(); h.deps.health = async () => { throw new Fault('FACEBOOK_AUTH_FAILED'); };
  await deliver(h.deps); h.advance(); h.deps.health = async () => {};
  h.deps.source = async () => { throw new Fault('SOURCE_MISSING'); };
  const result = await deliver(h.deps);
  assert.equal(result.status, 'paused'); assert.equal(result.notify, false); assert.equal(h.state().incident.code, 'SOURCE_MISSING');
});
test('one incident is alerted again only after a complete recovery', async () => {
  const h = harness(); const health = h.deps.health;
  h.deps.health = async () => { throw new Fault('FACEBOOK_AUTH_FAILED'); };
  assert.equal((await deliver(h.deps)).notify, true);
  h.advance(); h.deps.health = health; await deliver(h.deps);
  h.deps.health = async () => { throw new Fault('FACEBOOK_AUTH_FAILED'); };
  assert.equal((await deliver(h.deps)).notify, true);
});
test('known ambiguous record never blocks independent new article', async () => {
  const h = harness(); const send = h.deps.send;
  h.deps.send = async e => { h.sent.push(e); throw new Fault('FACEBOOK_RESPONSE_UNCERTAIN'); };
  await deliver(h.deps); h.advance(); h.deps.send = send; h.source(ledger(item(1), item(2)));
  const result = await deliver(h.deps);
  assert.equal(result.sent, 1); assert.equal(result.status, 'paused'); assert.equal(h.sent.length, 2);
  h.advance(); await deliver(h.deps); assert.equal(h.sent.length, 2);
});
test('all five article families remain Japanese without generated English tags', () => {
  for (const name of ['\u4eee\u9762\u30e9\u30a4\u30c0\u30fc','\u30a6\u30eb\u30c8\u30e9\u30de\u30f3','\u6226\u968a','\u30b4\u30b8\u30e9','\u30ac\u30e1\u30e9']) {
    const row = item(1, name); row.payload.text = `\u65b0\u7740\u8a18\u4e8b: ${name}\n\n\u8a18\u4e8b\u3092\u8aad\u3080`;
    assert.equal(entries(ledger(row))[0].message, name);
  }
});
test('empty secret and secret with whitespace fail without disclosing it', () => {
  for (const value of ['', undefined, 'FAKE SECRET']) assert.throws(() => graphClient(value), e => e.message === 'FACEBOOK_SECRET_MISSING');
});
test('state writes are restricted to Facebook file, not shared ledger or Telegram', async () => {
  const urls = [];
  const store = githubStore('FAKE', async (url, options) => {
    urls.push({url, method: options.method});
    return response({content: {sha: 'a'.repeat(40)}});
  });
  await store.save(null, blank());
  assert.deepEqual(urls, [{url: 'https://api.github.com/repos/nanasi999/hero-news-bluesky-auto/contents/facebook-state.json', method: 'PUT'}]);
});

const wpRow = {id: 131904, link: 'https://hero-news.com/archives/1796358994.html', status: 'publish', date_gmt: '2026-12-04T06:00:46'};
test('publication reader binds exact canonical URL and uses GMT original date, not modified date', async () => {
  const calls = [];
  const read = publicationClient(async (url, options) => {
    calls.push({url, options}); return response([{...wpRow, modified_gmt: '2026-12-06T00:00:00'}]);
  });
  assert.deepEqual(await read({link: wpRow.link}), {time: Date.parse('2026-12-04T06:00:46Z'), id: wpRow.id, link: wpRow.link});
  assert.equal(calls[0].url, 'https://hero-news.com/wp-json/wp/v2/posts?slug=1796358994&per_page=2&_fields=id,link,status,date_gmt');
  assert.equal(calls[0].options.method, 'GET'); assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(calls[0].options.headers, {Accept: 'application/json'});
});
test('numeric article ID lookup binds returned ID', async () => {
  const read = publicationClient(async url => {
    assert.equal(url, 'https://hero-news.com/wp-json/wp/v2/posts/131904?_fields=id,link,status,date_gmt');
    return response(wpRow);
  });
  assert.deepEqual(await read({link: 'https://hero-news.com/?p=131904'}), {time: Date.parse('2026-12-04T06:00:46Z'), id: wpRow.id, link: wpRow.link});
  await assert.rejects(() => publicationClient(async () => response({...wpRow, id: 2}), async () => {})({link: 'https://hero-news.com/?p=131904'}), /ARTICLE_PUBLICATION_UNVERIFIED/);
});
for (const body of [[], [wpRow, wpRow], {...wpRow}, [{...wpRow, status: 'draft'}], [{...wpRow, id: 0}], [{...wpRow, link: 'https://evil.test/'}], [{...wpRow, link: 'https://hero-news.com/archives/other.html'}], [{...wpRow, date_gmt: null}], [{...wpRow, date_gmt: '2026-12-04T06:00:46+09:00'}], [{...wpRow, date_gmt: '2026-02-30T06:00:46'}]]) {
  test('ambiguous/mismatched/invalid publication is held: ' + JSON.stringify(body), async () => {
    let count = 0;
    const read = publicationClient(async () => { count++; return response(body); }, async () => {});
    await assert.rejects(() => read({link: wpRow.link}), /ARTICLE_PUBLICATION_UNVERIFIED/); assert.equal(count, 3);
  });
}
for (const link of ['https://evil.test/archives/1.html', 'https://hero-news.com@evil.test/archives/1.html', 'https://user@hero-news.com/archives/1.html', 'http://hero-news.com/archives/1.html', 'https://hero-news.com/archives/1.html?x=1', 'https://hero-news.com/archives/1.html#x', 'https://hero-news.com/?p=9007199254740992']) {
  test('invalid article lookup destination rejected before network: ' + link, async () => {
    let count = 0; const read = publicationClient(async () => { count++; throw Error(); });
    await assert.rejects(() => read({link}), /ARTICLE_PUBLICATION_UNVERIFIED/); assert.equal(count, 0);
  });
}
test('HTTP errors and invalid JSON hold after bounded GET retries', async () => {
  for (const fetcher of [async () => response([], 503), async () => ({ok: true, json: async () => { throw Error('private response'); }}), async () => { throw Error('private response'); }]) {
    await assert.rejects(() => publicationClient(fetcher, async () => {})({link: wpRow.link}), e => e.message === 'ARTICLE_PUBLICATION_UNVERIFIED');
  }
});

test('publication diagnostics expose only the public endpoint, HTTP status and failure stage', async () => {
  const diagnostics = [];
  const read = publicationClient(async () => response({private: 'must not log'}, 403), async () => {}, row => diagnostics.push(row));
  await assert.rejects(() => read({link: wpRow.link}), /ARTICLE_PUBLICATION_UNVERIFIED/);
  assert.deepEqual(diagnostics, [{endpoint: 'https://hero-news.com/wp-json/wp/v2/posts?slug=1796358994&per_page=2&_fields=id,link,status,date_gmt', status: 403, reason: 'http'}]);
});
test('unknown publication is not permanently baselined', async () => {
  const h = harness(); h.deps.publication = async () => null;
  assert.equal((await deliver(h.deps)).status, 'paused'); assert.deepEqual(h.state().posts, {});
  h.advance(); h.deps.publication = async e => proof(e);
  assert.equal((await deliver(h.deps)).sent, 1);
});
test('known baseline and confirmed entries never fetch publication or change', async () => {
  const h = harness(ledger(item(1), item(2)), blank());
  h.deps.publication = async e => proof(e, e.link.endsWith('/1.html') ? '2026-12-04T08:19:39Z' : '2026-12-04T08:19:41Z');
  await deliver(h.deps); const before = h.state();
  h.deps.publication = async () => { throw Error('must not fetch'); };
  assert.equal((await deliver(h.deps)).status, 'healthy'); assert.deepEqual(h.state(), before);
});

for (const initial of [null, {...blank(), initialized: false}]) {
  test('missing or uninitialized operational history stops before any side effect: ' + JSON.stringify(initial), async () => {
    const h = harness(ledger(item(1)), initial); let saves = 0, reads = 0;
    h.deps.save = async () => { saves++; }; h.deps.health = async () => { reads++; };
    await assert.rejects(() => deliver(h.deps), /STATE_MISSING|STATE_NOT_INITIALIZED/);
    assert.equal(saves, 0); assert.equal(reads, 0); assert.equal(h.sent.length, 0);
  });
}
const aliasItem = () => { const a = item(2); a.identifiers = ['https://hero-news.com/?p=101']; return a; };
const aliasProof = async () => ({time: Date.parse('2026-12-04T08:19:41Z'), link: 'https://hero-news.com/archives/1.html', id: 101});
for (const reverse of [false, true]) {
  test('canonical and ID aliases arriving together or sequentially send once, reverse=' + reverse, async () => {
    const pair = reverse ? [aliasItem(), item(1)] : [item(1), aliasItem()];
    for (const together of [false, true]) {
      const h = harness(ledger(...(together ? pair : [pair[0]]))); h.deps.publication = aliasProof;
      await deliver(h.deps); h.source(ledger(...pair)); await deliver(h.deps);
      assert.equal(h.sent.length, 1); assert.equal(h.sent[0].link, 'https://hero-news.com/archives/1.html');
      assert.equal(Object.values(h.state().posts).filter(x => x.status === 'confirmed').length, 1);
    }
  });
}
for (const known of [item(1), aliasItem()]) {
  for (const status of ['confirmed', 'baseline', 'sending']) {
    test('pre-policy canonical or ID reservation is retained: ' + known.identifiers[0] + ' ' + status, async () => {
      const key = entries(ledger(known))[0].key;
      const state = blank(); state.posts[key] = status === 'confirmed' ? {status, id: PAGE + '_88'} : {status};
      const h = harness(ledger(item(1), aliasItem()), state); h.deps.publication = aliasProof;
      await deliver(h.deps); assert.equal(h.sent.length, 0); assert.deepEqual(h.state().posts, state.posts);
    });
  }
}
test('alias response uncertainty and rejection retain canonical single-POST reservation semantics', async () => {
  for (const rejected of [false, true]) {
    const h = harness(ledger(aliasItem())); h.deps.publication = aliasProof;
    let calls = 0; h.deps.send = async () => { calls++; if (calls === 1) throw new Fault('FACEBOOK_API_REJECTED', {rejected}); return PAGE + '_2'; };
    await deliver(h.deps); h.advance(); h.source(ledger(item(1), aliasItem())); await deliver(h.deps);
    assert.equal(calls, rejected ? 2 : 1);
  }
});
test('WordPress article ID also protects changed canonical paths', async () => {
  const h = harness(ledger(item(1))); h.deps.publication = aliasProof; await deliver(h.deps);
  h.source(ledger(item(3))); h.deps.publication = async () => ({...await aliasProof(), link:'https://hero-news.com/archives/3.html'});
  await deliver(h.deps); assert.equal(h.sent.length, 1);
});

