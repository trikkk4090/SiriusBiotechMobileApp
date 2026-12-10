import test from 'node:test';
import assert from 'node:assert/strict';
import { makeVenueRoute, venueCalibration } from './venue-routing.mjs';

const anchors = [
  { plan: [210, 100], geo: [43.4, 39.9] },
  { plan: [710, 100], geo: [43.4, 39.905] },
  { plan: [210, 500], geo: [43.396, 39.9] },
];
const settings = {
  key: 'test-key',
  floors: venueCalibration({
    1: { level: '1', levelId: 'venue-floor-1', anchors },
    2: { level: '2', levelId: 'venue-floor-2', anchors },
  }),
};
const from = { x: 220, y: 120, floor: 1 };
const to = { x: 250, y: 130, floor: 2 };
const points = [[43.3998, 39.9001], [43.3997, 39.90025], [43.3997, 39.90025], [43.3997, 39.9004]];
const indoorLevels = [
  { count: 2, level_info: { level_id: 'venue-floor-1' } },
  { count: 2, level_info: { level_id: 'venue-floor-2', connector: true } },
];
const payload = level => Response.json({
  route: { legs: [{ status: 'OK', steps: [{ length: 42, duration: 35, polyline: { points }, levels: { level } }] }] },
});

test('sends both floors and projects the route back to the corresponding plans', async () => {
  const result = await makeVenueRoute(settings, { from, to }, async url => {
    assert.equal(url.origin + url.pathname, 'https://api.routing.yandex.net/v2/route');
    assert.equal(url.searchParams.get('mode'), 'walking');
    assert.equal(url.searchParams.get('levels'), '1,2');
    assert.equal(url.searchParams.get('apikey'), 'test-key');
    assert.equal(url.searchParams.get('waypoints').split('|').length, 2);
    return payload(indoorLevels);
  });
  assert.deepEqual(result.segments.map(segment => segment.floor), [1, 2]);
  assert.deepEqual(result.segments.map(segment => segment.points.map(p => p.map(Math.round))), [
    [[220, 120], [235, 130]],
    [[235, 130], [250, 130]],
  ]);
  assert.equal(result.length, 42);
  assert.equal(result.duration, 35);
});

test('rejects outdoor geometry and malformed ranges', async () => {
  for (const levels of [[{ count: 4 }], [{ count: 99, level_info: { level_id: 'venue-floor-1' } }]]) {
    await assert.rejects(makeVenueRoute(settings, { from, to }, async () => payload(levels)),
      { code: 'NO_INDOOR_ROUTE' });
  }
});

test('joins the two floor paths to an indoor connector with no level ID', async () => {
  const result = await makeVenueRoute(settings, { from, to }, async () => payload([
    { count: 1, level_info: { level_id: 'venue-floor-1' } },
    { count: 2, level_info: { connector: true } },
    { count: 1, level_info: { level_id: 'venue-floor-2' } },
  ]));
  assert.deepEqual(result.segments.map(segment => segment.points.map(p => p.map(Math.round))), [
    [[220, 120], [235, 130]],
    [[235, 130], [250, 130]],
  ]);
});

test('skips the provider when configuration or points are missing', async () => {
  const noRequest = () => assert.fail('Unexpected provider request');
  await assert.rejects(makeVenueRoute(null, { from, to }, noRequest), { code: 'VENUE_ROUTING_UNAVAILABLE' });
  await assert.rejects(makeVenueRoute(settings, { from, to: { ...to, x: -1 } }, noRequest),
    { code: 'INVALID_VENUE_POINT' });
});
