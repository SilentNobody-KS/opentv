import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHomePlacements, remainingMs, selectPlacements } from '../web/src/api/homePlacements.ts';
import { pricingPageAreas } from '../web/src/tracking/pricing.ts';
import { UI_VIEW_REGISTRY, UI_CLICK_REGISTRY } from '../shared/tracking-registry.ts';
import { API_ENV, endpoints } from '../shared/api-environment.ts';

const start = Date.parse('2026-01-01T00:00:00Z');
const offer = {
  id: 'launch', apps: ['opentv'], enabled: true, startsAt: new Date(start).toISOString(),
  endsAt: new Date(start + 60_000).toISOString(), cta: { label: 'See plans', href: 'https://example.invalid' },
  ariaLabel: 'New offer', dialogLabel: 'Offer', bodyHtml: '<p style="font-weight:600">Pro</p><p>Details</p>',
};
const pick = (entry: object, now = start) => selectPlacements({
  modals: { items: [entry] }, topNotices: { items: [entry] },
}, now);

test('only explicit OpenTV campaigns are eligible, bounded by both timestamps', () => {
  for (const patch of [{ apps: undefined }, { apps: ['opengame'] }, { enabled: false }, { endsAt: 'bad' },
    { startsAt: undefined }, { startsAt: offer.endsAt }, { id: 'bad key' }, { cta: null }]) {
    assert.deepEqual(pick({ ...offer, ...patch }), { banner: undefined, modal: undefined });
  }
  assert.equal(pick(offer, start - 1).banner, undefined);
  assert.equal(pick(offer).banner?.label, 'New offer');
  assert.equal(pick(offer, start + 60_000).modal, undefined);
});

test('a cached schedule triggers the start and expiry of both placements without another fetch', () => {
  const cached = { topNotices: { items: [offer] }, modals: { items: [offer] } };
  const before = selectPlacements(cached, start - 1000);
  assert.equal(before.banner, undefined);
  assert.equal(before.modal, undefined);
  assert.equal(before.nextChangeAt, start);
  const live = selectPlacements(cached, before.nextChangeAt);
  assert.equal(live.banner?.id, offer.id);
  assert.equal(live.modal?.id, offer.id);
  assert.equal(live.nextChangeAt, start + 60_000);
  assert.deepEqual(selectPlacements(cached, live.nextChangeAt), { banner: undefined, modal: undefined });
});

test('only eligible higher-priority starts preempt active placements, with independent clocks', () => {
  const later = (ms: number) => ({ ...offer, id: 'later', startsAt: new Date(start + ms).toISOString() });
  const cached = {
    topNotices: { items: [{ ...later(100), apps: ['other'] }, later(4000), offer, later(200)] },
    modals: { items: [{ ...later(300), bodyHtml: '<script>bad</script>' }, later(2000), offer] },
  };
  const first = selectPlacements(cached, start);
  assert.equal(first.banner?.id, offer.id);
  assert.equal(first.modal?.id, offer.id);
  assert.equal(first.nextChangeAt, start + 2000);
  const second = selectPlacements(cached, first.nextChangeAt);
  assert.equal(second.banner?.id, offer.id);
  assert.equal(second.modal?.id, 'later');
  assert.equal(second.nextChangeAt, start + 4000);
  const third = selectPlacements(cached, second.nextChangeAt);
  assert.equal(third.banner?.id, 'later');
  assert.equal(third.nextChangeAt, start + 60_000);
});

test('never returns HTML or remote destinations, and checks placements independently', () => {
  assert.deepEqual(pick(offer).modal?.lines, ['Pro', 'Details']);
  assert.equal(pick({ ...offer, bodyHtml: '<p><img src="bad"></p>' }).modal, undefined);
  assert.equal(pick({ ...offer, ariaLabel: '<b>discount</b>' }).banner, undefined);
  assert.equal(JSON.stringify(pick(offer)).includes('example.invalid'), false);
  assert.equal(selectPlacements({ modals: { items: [null, { ...offer, enabled: false }, offer] } }, start).modal?.id, 'launch');
});

test('split cards keep separate lines and emphasis without using CMS styles, markup or links', () => {
  const item = {
    ...offer, media: { videoUrl: 'https://example.invalid' },
    contentHtml: '<span style="color:red"><b>Launch</b> · Plans</span>',
    bodyHtml: '<div style="background:url(https://example.invalid)"><div>Launch<br>Save</div>' +
      '<h2>Annual<br>Plans</h2><p>From <strong style="color:red">$1</strong><br>For <strong>7 days</strong></p></div>',
  };
  const result = pick(item);
  assert.deepEqual(result.banner?.offer, { lead: 'Launch', rest: ' · Plans' });
  assert.deepEqual(result.modal?.card, {
    title: 'Launch\nSave', heading: 'Annual\nPlans',
    details: [
      { value: 'From ', strong: false }, { value: '$1', strong: true },
      { value: '\nFor ', strong: false }, { value: '7 days', strong: true }, { value: '', strong: false },
    ],
  });
  assert.doesNotMatch(JSON.stringify(result), /example.invalid|[<>]|color:red/);
  for (const tag of ['<img src="bad">', '<a href="bad">x</a>', '<strong onclick="bad">x</strong>', '<script>x</script>']) {
    const invalid = { ...item, bodyHtml: item.bodyHtml.replace('From', tag), contentHtml: item.contentHtml.replace('Launch', tag) };
    assert.equal(pick(invalid).modal, undefined);
    assert.equal(pick(invalid).banner?.offer, undefined);
    assert.equal(selectPlacements({ modals: { items: [invalid, offer] } }, start).modal?.lines[0], 'Pro');
  }
});

test('timers start at the campaign epoch, cycle together and stop at the final cutoff', () => {
  const cycle = 43_200_000;
  const countdown = { enabled: true, label: 'Ends in', cycleSeconds: cycle / 1000, showCentiseconds: true };
  const first = { ...offer, countdown, endsAt: new Date(start + 2 * cycle + 10_000).toISOString() };
  const { modal, banner } = pick(first);
  assert.ok(modal && banner);
  assert.equal(modal.countdown?.centiseconds, true);
  assert.equal(banner.countdown?.centiseconds, false);
  for (const item of [banner, modal]) {
    assert.equal(remainingMs(item, start + 10_000), cycle - 10_000);
    assert.equal(remainingMs(item, start + cycle), cycle);
    assert.equal(remainingMs(item, item.end - 1234), 1234);
    assert.equal(remainingMs(item, item.end + 1), 0);
  }
  assert.equal(pick({ ...first, countdown: { ...countdown, enabled: false } }).modal?.countdown, undefined);
});

test('delivery stays in the selected environment, language and resource', async t => {
  const resourceId = 'f76fe5c9-8406-4024-95ed-2f512d4d11e7';
  const environment = API_ENV === 'test' ? 'dev' : 'prod';
  const envelope = { resourceId, environment, locale: 'ja', channel: 'default', content: { hello: true } };
  let change: object = {};
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, endpoints.prism + '/resources/' + resourceId + '/channels/default/ja.json');
    assert.equal(init.credentials, 'omit');
    return Response.json({ ...envelope, ...change });
  });
  const read = () => readHomePlacements('ja-JP', new AbortController().signal, globalThis.fetch);
  assert.deepEqual(await read(), envelope.content);
  for (change of [{ environment: 'other' }, { locale: 'en' }, { channel: 'other' }, { resourceId: 'wrong' }]) {
    assert.equal(await read(), undefined);
  }
});

test('campaign modal tracking distinguishes dismissal and pricing navigation', () => {
  assert.equal(pricingPageAreas.home_banner_pricing, 'home_banner');
  assert.equal(pricingPageAreas.home_campaign_pricing, 'home_campaign');
  const active = pick({ ...offer, tracking: { campaignId: 'seedance_26_launch', hookId: 'unknown' } });
  assert.deepEqual(active.banner?.tracking, { option_value: 'seedance_26_launch' });
  assert.deepEqual(active.modal?.tracking, active.banner?.tracking);
  assert.equal(pick({ ...offer, tracking: { campaignId: 'unknown' } }).modal?.tracking, undefined);
  assert.equal(UI_VIEW_REGISTRY.home_campaign.modal.tier, 'core');
  assert.equal(UI_CLICK_REGISTRY.home_campaign.open_pricing.navTarget, 'pricing');
  assert.equal(UI_CLICK_REGISTRY.home_campaign.dismiss.tier, 'utility');
});
