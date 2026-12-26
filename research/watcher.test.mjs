import assert from 'node:assert/strict';
import test from 'node:test';
import { issue, signals } from './watcher.mjs';

const history = '<script>Updated Jan 1, 2025 · 1 update</script><p>Updated <b>Dec 20, 2026</b> &middot; 69 updates</p>';
const news = `<a href="/news/grok-bot-1-0"></a><a href='/news/new-grok-bot'></a>
  <a href="/news/grok-bot-1-0"></a><a href="/news/other"></a>`;
const fixture = (a = history, b = news) => async url => new Response(url.endsWith('/news') ? b : a);

test('baseline, unchanged, changed date, count and slug set', async () => {
  const state = await signals(fixture());
  assert.deepEqual(state, { date: 'Dec 20, 2026', count: 69, slugs: ['grok-bot-1-0', 'new-grok-bot'] });
  const previous = { ...issue(state), number: 2, state: 'closed' };
  assert.match(previous.body, /Baseline/);
  assert.equal(issue(await signals(fixture(history, news + news)), previous), null);
  for (const patch of [{ count: 70 }, { date: 'Dec 21, 2026' }, { slugs: ['grok-bot-2'] }]) {
    assert.match(issue({ ...state, ...patch }, previous).body, /Changed since #2/);
  }
  assert.throws(() => issue(state, { body: 'missing' }), /previous watcher state/);
});

test('fetch and parse failures are not unchanged results', async () => {
  await assert.rejects(signals(async () => new Response('', { status: 403 })), /HTTP 403/);
  await assert.rejects(signals(fixture('<p>maintenance</p>')), /marker/);
  await assert.rejects(signals(fixture(history, '<a href="/news/other">')), /No Grok Bot/);
});
