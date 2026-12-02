const parcelRoute = '/api/parcels';
const vworldUrl = 'https://api.vworld.kr/req/data';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== parcelRoute) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }

    const origin = request.headers.get('Origin');
    const headers = new Headers({ Vary: 'Origin' });
    if (origin && origin !== url.origin && origin !== env.PUBLIC_SITE_ORIGIN) {
      return json({ error: 'origin_not_allowed' }, 403, headers);
    }
    if (origin) headers.set('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'GET') {
      headers.set('Allow', 'GET, OPTIONS');
      return json({ error: 'method_not_allowed' }, 405, headers);
    }

    const bounds = parcelBounds(url.searchParams);
    if (!bounds) return json({ error: 'invalid_coordinates_or_radius' }, 400, headers);
    if (!env.VWORLD_API_KEY?.trim()) return json({ error: 'parcel_service_not_configured' }, 503, headers);

    try {
      const domain = env.VWORLD_DOMAIN?.trim() || url.origin;
      const features = await queryVworld(bounds, env.VWORLD_API_KEY.trim(), domain);
      headers.set('Cache-Control', 'public, max-age=300');
      return json({ type: 'FeatureCollection', features }, 200, headers);
    } catch {
      // Avoid exposing any upstream error body or URL with the operator's key.
      return json({ error: 'parcel_provider_unavailable' }, 502, headers);
    }
  }
};

function json(body, status, headers) {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(JSON.stringify(body), { status, headers });
}

function parcelBounds(params) {
  const names = ['lon', 'lat', 'radius'];
  if (names.some(name => !params.get(name)?.trim())) return null;
  const [lon, lat, radius] = names.map(name => Number(params.get(name)));
  if (!Number.isFinite(lon) || !Number.isFinite(lat) ||
      Math.abs(lon) >= 180 || Math.abs(lat) >= 90 ||
      !Number.isSafeInteger(radius) || radius < 1) return null;
  const dy = (radius + 2) / 111320;
  const dx = dy / Math.cos(lat * Math.PI / 180);
  const bounds = [lon - dx, lat - dy, lon + dx, lat + dy];
  if (bounds[0] < -180 || bounds[1] < -90 || bounds[2] > 180 || bounds[3] > 90) return null;
  return bounds;
}

async function queryVworld(bounds, key, domain) {
  const endpoint = new URL(vworldUrl);
  const params = new URLSearchParams({
    key, domain, service: 'data', version: '2.0', request: 'getfeature',
    data: 'LP_PA_CBND_BUBUN', format: 'json', size: '1000', crs: 'EPSG:4326',
    geometry: 'true', attribute: 'false', geomfilter: 'BOX(' + bounds.join(',') + ')'
  });
  const features = [];
  const signal = AbortSignal.timeout(18000);
  let lastPage = 1;
  for (let page = 1; page <= lastPage; page++) {
    params.set('page', String(page));
    endpoint.search = params;
    const upstream = await fetch(endpoint, { signal, redirect: 'error' });
    if (!upstream.ok) throw new Error('VWorld request failed');

    const { response } = await upstream.json();
    if ((response?.status === 'NOT_FOUND' || response?.status === 'ZERO_RESULT') && page === 1) return [];
    const collection = response?.result?.featureCollection;
    if (response?.status !== 'OK' || !Array.isArray(collection?.features)) {
      throw new Error('Unexpected VWorld response');
    }
    const totalPages = Number(response.page?.total ?? page);
    if (!Number.isSafeInteger(totalPages) || totalPages < page) throw new Error('Invalid VWorld page count');
    lastPage = totalPages;

    for (const feature of collection.features) {
      const geometry = feature?.geometry;
      if (['Polygon', 'MultiPolygon'].includes(geometry?.type) && Array.isArray(geometry.coordinates)) {
        features.push({
          type: 'Feature',
          properties: {},
          geometry: { type: geometry.type, coordinates: geometry.coordinates }
        });
      }
    }
  }
  return features;
}
