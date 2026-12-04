/** postToDiscordWebhook reports what Discord really answered; delivery-check alerts on it. */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const { postToDiscordWebhook } = await import('../../src/lib/utils/discord.ts');
const HOOK = 'https://discord.test/hook/not-a-real-token';
const answer = (...statuses) => {
  const sent = [];
  harness().fetchRoutes.set('https://discord.test/', async (_url, init) => {
    sent.push(JSON.parse(init.body).content);
    return new Response(null, { status: statuses[sent.length - 1] });
  });
  return sent;
};

beforeEach(() => setup());

test('every message accepted = posted, in order', async () => {
  const sent = answer(204, 204);
  assert.equal(await postToDiscordWebhook(HOOK, ['a', 'b'], 0), 'posted');
  assert.deepEqual(sent, ['a', 'b']);
});

test('a refusal = failed, stops, and never logs the webhook URL', async () => {
  const sent = answer(204, 404, 204);
  await quietly(async lines => {
    assert.equal(await postToDiscordWebhook(HOOK, ['a', 'b', 'c'], 0), 'failed');
    assert.ok(!lines.join().includes('not-a-real-token'));
  });
  assert.equal(sent.length, 2);
});

test('network error = failed, does not throw', async () => {
  harness().fetchRoutes.set('https://discord.test/', async () => { throw new TypeError(`bad ${HOOK}`); });
  await quietly(async lines => {
    assert.equal(await postToDiscordWebhook(HOOK, ['a'], 0), 'failed');
    assert.ok(!lines.join().includes('not-a-real-token'));
  });
});

test('no webhook = not_configured, no request', async () => {
  assert.equal(await postToDiscordWebhook(undefined, ['a'], 0), 'not_configured');
  assert.equal(await postToDiscordWebhook('', ['a'], 0), 'not_configured');
});
