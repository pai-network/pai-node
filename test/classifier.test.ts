// The content classifier (spec 4.3, 9.5): what it must catch beyond the spec's minimum, and what it must leave alone.
// The statements are in classifier-cases.json: each is listed under the class it must get, or under "none".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { classify } from '../src/classifier.ts';
import { makeNode, rw } from './helpers.ts';

const cases = JSON.parse(readFileSync(new URL('classifier-cases.json', import.meta.url), 'utf8')) as Record<'health' | 'finance' | 'identity' | 'none', string[]>;

describe('the content classifier', () => {
  for (const cls of ['health', 'finance', 'identity'] as const) {
    it(`recognises ${cls} content said in everyday words, in English and Chinese`, () => {
      assert.ok(cases[cls].length >= 30);
      for (const text of cases[cls]) assert.equal(classify(text)?.class, cls, text);
    });
  }

  it('leaves ordinary statements alone, also ones that hold a sensitive word inside another word or phrase', () => {
    assert.ok(cases.none.length >= 100);
    for (const text of cases.none) assert.equal(classify(text), undefined, text);
  });

  it('suggests the category and reads the structured value as well as the content', () => {
    assert.deepEqual(classify('A note.', { detail: 'Takes Lexapro every morning.' }), { class: 'health', suggested_category: 'health.medical' });
    assert.deepEqual(classify('A note.', { pay: 'Monthly income is ten thousand.' }), { class: 'finance', suggested_category: 'finance' });
    assert.deepEqual(classify('A note.', { papers: 'Has a green card.' }), { class: 'identity', suggested_category: 'identity' });
    // A key with its value reads like "account: octocat": a label alone is not an account number.
    for (const value of [{ service: 'GitHub', account: 'octocat' }, { card: 'compact' }, { swift: 'yes' }, { routing: 'hash' }]) assert.equal(classify('A setting.', value), undefined, JSON.stringify(value));
  });

  it('takes a number for a payment card only if it begins like one, has a card\'s length and passes the Luhn check', () => {
    const card = (text: string): boolean => classify(text)?.class === 'finance';
    // Written together, in groups, and next to other digits such as an expiry date or a room number.
    for (const text of ['4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '4111 - 1111 - 1111 - 1111', '4111 1111 1111 1111 12/27', '4111 1111 1111 1111 12 27', '4111111111111111 123', '12 4111111111111111', '5555 5555 5555 4444', '2223000048400011', '378282246310005', '6011111111111117', '4222222222222']) assert.ok(card(`N ${text}`), text);
    // One digit off, so the check fails.
    for (const text of ['4111111111111112', '5555 5555 5555 4445', '378282246310006']) assert.ok(!card(`N ${text}`), text);
    // Passes the Luhn check, but no card begins so or has that length: an IMEI, two dates, zeros, a 12-digit and a 20-digit number.
    for (const text of ['490154203237518', '2026-12-23 2026-12-31', '0000000000000018', '0079927398713', '411111111112', '41111111111111111110', '9111111111111119']) assert.ok(!card(`N ${text}`), text);
    // Part of a longer number, or of a version or decimal.
    for (const text of ['84111111111111111', '41111111111111119', '1.4111111111111111', '4111111111111111.5']) assert.ok(!card(`N ${text}`), text);
  });

  it('takes 18 digits for a resident identity number, and letters with digits for an IBAN, only with the right check digits', () => {
    assert.equal(classify('号码 11010519491231002X')?.class, 'identity');
    assert.equal(classify('号码 110105194912310021'), undefined);
    assert.equal(classify('号码 11010519491331002X'), undefined, 'month 13');
    assert.equal(classify('Snowflake 123456789012345678.'), undefined);
    assert.equal(classify('GB82 WEST 1234 5698 7654 32')?.class, 'finance');
    assert.equal(classify('gb82west12345698765432')?.class, 'finance');
    assert.equal(classify('GB83 WEST 1234 5698 7654 32'), undefined);
  });

  it('makes such a proposal wait, under a restricted sensitivity, whatever category it was filed in', () => {
    const t = makeNode();
    const a = t.agent('Assistant', [rw('preference.*'), rw('profile.*')]);
    for (const content of ['The user is in therapy.', '用户月入三万。', 'Has 2 BTC in cold storage.', 'The user is a permanent resident of Canada.']) {
      const r = t.call(a, 'memory_propose', { category: 'profile.background', content });
      assert.deepEqual([r.status, r.sensitivity, r.reasons.includes('sensitive_content')], ['pending', 'restricted', true], content);
    }
    // A card number is also a payment detail, which the risk rules hold back altogether (spec 9.3).
    assert.equal(t.call(a, 'memory_propose', { category: 'profile.background', content: 'Card 4111 1111 1111 1111.' }).status, 'quarantined');
    assert.equal(t.call(a, 'memory_propose', { category: 'preference.food', content: 'Likes tea.' }).status, 'accepted');
  });

  it('stays fast on long texts made to be slow', () => {
    const patterns = ['takes ', '1 ', 'pays 1 ', 'A1', '在吃', 'has 1 ', '4111 ', 'weight ', '护照9', 'GB82 WEST '];
    for (const length of [500, 20_000]) {
      for (const p of patterns) {
        const text = p.repeat(Math.ceil(length / p.length)).slice(0, length);
        const started = performance.now();
        classify(text);
        assert.ok(performance.now() - started < (length === 500 ? 20 : 250), `${length} of ${JSON.stringify(p)}: ${Math.round(performance.now() - started)} ms`);
      }
    }
  });
});
