import { readFileSync } from 'node:fs';

const floorBounds = {
  1: [186, 64, 844, 517],
  2: [58, 39, 878, 962],
};

export class VenueRouteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function inRange(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function isLocalPoint(floor, point, margin = 0) {
  const [left, top, right, bottom] = floorBounds[floor];
  return inRange(point.x, left - margin, right + margin) && inRange(point.y, top - margin, bottom + margin);
}

function isGeoPoint(point) {
  return Array.isArray(point) && point.length === 2 &&
    inRange(point[0], -90, 90) && inRange(point[1], -180, 180);
}

function basis(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1]];
  const v = [c[0] - a[0], c[1] - a[1]];
  const determinant = u[0] * v[1] - u[1] * v[0];
  if (!Number.isFinite(determinant) || determinant === 0) throw new Error('Collinear venue control points');
  return ([x, y]) => {
    const dx = x - a[0], dy = y - a[1];
    return [(dx * v[1] - dy * v[0]) / determinant, (u[0] * dy - u[1] * dx) / determinant];
  };
}

function transform(from, to) {
  const weights = basis(...from);
  return point => {
    const [u, v] = weights(point);
    return to[0].map((origin, axis) => origin + u * (to[1][axis] - origin) + v * (to[2][axis] - origin));
  };
}

export function venueCalibration(config) {
  const floors = new Map();
  for (const [number, raw] of Object.entries(config ?? {})) {
    const floor = Number(number);
    if (!Object.hasOwn(floorBounds, floor) || !Array.isArray(raw?.anchors) || raw.anchors.length !== 3 ||
        typeof raw.level !== 'string' || !/^[\p{L}\p{N}_.+-]{1,24}$/u.test(raw.level) ||
        typeof raw.levelId !== 'string' || !raw.levelId.trim()) throw new Error('Invalid venue floor configuration');
    const plan = raw.anchors.map(anchor => anchor?.plan);
    const geo = raw.anchors.map(anchor => anchor?.geo);
    if (plan.some(point => !Array.isArray(point) || point.length !== 2 ||
        !isLocalPoint(floor, { x: point[0], y: point[1] })) || geo.some(point => !isGeoPoint(point))) {
      throw new Error('Invalid venue control points');
    }
    if ([...floors.values()].some(entry => entry.levelId === raw.levelId)) throw new Error('Duplicate venue level ID');
    floors.set(floor, {
      floor, level: raw.level, levelId: raw.levelId,
      toGeo: transform(plan, geo),
      toPlan: transform(geo, plan),
    });
  }
  if (!floors.size) throw new Error('Missing venue floors');
  return floors;
}

export function loadVenueRouting(env = process.env) {
  const key = env.SIRIUS_YANDEX_ROUTER_KEY?.trim();
  const file = env.SIRIUS_VENUE_CALIBRATION_FILE?.trim();
  if (!key || !file) return null;
  try {
    return { key, floors: venueCalibration(JSON.parse(readFileSync(file, 'utf8'))) };
  } catch {
    console.warn('Invalid venue routing calibration file.');
    return null;
  }
}

function noIndoorRoute() {
  return new VenueRouteError(422, 'NO_INDOOR_ROUTE', 'Яндекс Карты не нашли маршрут внутри ГМЦ для этих точек.');
}

export async function makeVenueRoute(settings, body, request = fetch) {
  if (!settings) throw new VenueRouteError(503, 'VENUE_ROUTING_UNAVAILABLE', 'Маршруты по ГМЦ пока недоступны.');
  const endpoints = [body?.from, body?.to];
  if (endpoints.some(point => !settings.floors.has(point?.floor) || !isLocalPoint(point.floor, point))) {
    throw new VenueRouteError(400, 'INVALID_VENUE_POINT', 'Для маршрута нужны две точки на привязанных этажах.');
  }
  const [from, to] = endpoints;
  if (from.floor === to.floor && Math.hypot(from.x - to.x, from.y - to.y) < .1) {
    throw new VenueRouteError(400, 'SAME_VENUE_POINT', 'Выберите разные начальную и конечную точки.');
  }
  const floors = endpoints.map(point => settings.floors.get(point.floor));
  const waypoints = endpoints.map(({ x, y }, index) => floors[index].toGeo([x, y]));
  if (!waypoints.every(isGeoPoint)) throw noIndoorRoute();
  const url = new URL('https://api.routing.yandex.net/v2/route');
  url.search = new URLSearchParams({
    apikey: settings.key,
    mode: 'walking',
    waypoints: waypoints.map(point => point.join(',')).join('|'),
    levels: floors.map(floor => floor.level).join(','),
  });
  let response, payload;
  try {
    response = await request(url, { signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (response.ok) payload = await response.json();
  } catch {
    throw new VenueRouteError(502, 'ROUTER_REQUEST_FAILED', 'Нет ответа от Яндекс Карт. Попробуйте ещё раз.');
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 404 || response.status === 422) throw noIndoorRoute();
    const message = response.status === 429
      ? 'Лимит запросов Яндекс Карт исчерпан. Попробуйте позже.'
      : 'Яндекс Карты сейчас недоступны для построения маршрута.';
    throw new VenueRouteError(503, 'ROUTER_UNAVAILABLE', message);
  }
  const leg = payload?.route?.legs?.[0];
  if (leg?.status !== 'OK' || !Array.isArray(leg.steps) || !leg.steps.length) throw noIndoorRoute();

  const byLevelId = new Map([...settings.floors.values()].map(floor => [floor.levelId, floor]));
  const segments = [];
  let connectorStart, connectorEnd;
  function append(floor, geoPoints) {
    const local = geoPoints.map(point => floor.toPlan(point));
    if (local.some(([x, y]) => !isLocalPoint(floor.floor, { x, y }, 20))) throw noIndoorRoute();
    const previous = segments.at(-1);
    if (previous?.floor === floor.floor) previous.points = previous.points.concat(local);
    else segments.push({ floor: floor.floor, points: local });
  }

  let length = 0, duration = 0;
  for (const step of leg.steps) {
    const points = step?.polyline?.points;
    const levels = step?.levels?.level;
    if (!Array.isArray(points) || !points.every(isGeoPoint) || !Array.isArray(levels) ||
        !Number.isFinite(step.length) || step.length < 0 ||
        !Number.isFinite(step.duration) || step.duration < 0) throw noIndoorRoute();
    length += step.length;
    duration += step.duration;
    let start = 0;
    for (const part of levels) {
      const count = part?.count;
      const floor = byLevelId.get(String(part?.level_info?.level_id ?? ''));
      if (!Number.isInteger(count) || count < 1 || start + count > points.length) throw noIndoorRoute();
      const run = points.slice(start, start + count);
      start += count;
      if (part?.level_info?.connector === true && part.level_info.level_id == null) {
        connectorStart ??= run[0];
        connectorEnd = run.at(-1);
        continue;
      }
      if (!floor) throw noIndoorRoute();
      if (connectorStart) {
        const previous = segments.at(-1);
        if (!previous) throw noIndoorRoute();
        append(settings.floors.get(previous.floor), [connectorStart]);
        append(floor, [connectorEnd]);
        connectorStart = connectorEnd = undefined;
      }
      append(floor, run);
    }
    if (start !== points.length) throw noIndoorRoute();
  }
  if (connectorStart || segments[0]?.floor !== from.floor || segments.at(-1)?.floor !== to.floor ||
      segments.reduce((count, segment) => count + segment.points.length, 0) < 2) throw noIndoorRoute();
  return { segments, length, duration };
}
