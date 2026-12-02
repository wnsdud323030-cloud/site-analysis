const parcelRoute = '/api/parcels';
const vworldUrl = 'https://api.vworld.kr/req/data';
const zoningDatasets = [
  ['LT_C_UQ111', 'urban'],
  ['LT_C_UQ112', 'managed'],
  ['LT_C_UQ113', 'agricultural'],
  ['LT_C_UQ114', 'conservation']
];

const urbanZoneNames = {
  제1종전용주거지역: 'UQA111',
  제2종전용주거지역: 'UQA112',
  제1종일반주거지역: 'UQA121',
  제2종일반주거지역: 'UQA122',
  제3종일반주거지역: 'UQA123',
  준주거지역: 'UQA130',
  중심상업지역: 'UQA210',
  일반상업지역: 'UQA220',
  근린상업지역: 'UQA230',
  유통상업지역: 'UQA240',
  전용공업지역: 'UQA310',
  일반공업지역: 'UQA320',
  준공업지역: 'UQA330',
  보전녹지지역: 'UQA410',
  생산녹지지역: 'UQA420',
  자연녹지지역: 'UQA430'
};
const urbanZoneNamePattern = new RegExp(Object.keys(urbanZoneNames).join('|'), 'g');

function urbanZoneCode(properties) {
  const values = Object.values(properties ?? {}).filter(value => typeof value === 'string');
  const codes = new Set();
  for (const value of values) {
    for (const code of value.toUpperCase().match(/UQA[1-4]\d{2}/g) ?? []) codes.add(code);
    for (const name of value.replace(/\s/g, '').match(urbanZoneNamePattern) ?? []) codes.add(urbanZoneNames[name]);
  }
  return codes.size === 1 ? [...codes][0] : null;
}

function urbanZone(properties, code) {
  if (code) return { 1: 'residential', 2: 'commercial', 3: 'industrial', 4: 'green' }[code[3]];
  const values = Object.values(properties ?? {}).filter(value => typeof value === 'string');
  const labels = [['주거지역', 'residential'], ['상업지역', 'commercial'], ['공업지역', 'industrial'], ['녹지지역', 'green']];
  const label = labels.find(([name]) => values.some(value => value.replace(/\s/g, '').includes(name)));
  return label?.[1] ?? 'urban';
}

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

    const layer = url.searchParams.get('layer') ?? 'parcels';
    if (layer === 'places') return searchPlaces(url, env, headers);
    if (layer !== 'parcels' && layer !== 'zoning') return json({ error: 'unknown_layer' }, 400, headers);
    const bounds = parcelBounds(url.searchParams);
    if (!bounds) return json({ error: 'invalid_coordinates_or_radius' }, 400, headers);
    if (!env.VWORLD_API_KEY?.trim()) return json({ error: 'parcel_service_not_configured' }, 503, headers);

    try {
      const domain = env.VWORLD_DOMAIN?.trim() || url.origin;
      const key = env.VWORLD_API_KEY.trim();
      const features = layer === 'zoning'
        ? (await Promise.all(zoningDatasets.map(([dataset, zone]) => queryVworld(bounds, key, domain, dataset, zone)))).flat()
        : await queryVworld(bounds, key, domain);
      headers.set('Cache-Control', 'public, max-age=300');
      return json({ type: 'FeatureCollection', features }, 200, headers);
    } catch (error) {
      // Only return our diagnostic category and a validated provider code.
      const reason = error instanceof ParcelProviderError ? error.message
        : error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'upstream_timeout' : 'upstream_connection_failed';
      return json({ error: 'parcel_provider_unavailable', reason }, 502, headers);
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

class ParcelProviderError extends Error {}

async function queryVworld(bounds, key, domain, dataset = 'LP_PA_CBND_BUBUN', zone = null) {
  const endpoint = new URL(vworldUrl);
  const params = new URLSearchParams({
    key, domain, service: 'data', version: '2.0', request: 'getfeature',
    data: dataset, format: 'json', size: '1000', crs: 'EPSG:4326',
    geometry: 'true', attribute: zone === 'urban' ? 'true' : 'false', geomfilter: 'BOX(' + bounds.map(value => value.toFixed(7)).join(',') + ')'
  });
  const requestOptions = {
    signal: AbortSignal.timeout(18000),
    redirect: 'manual',
    headers: {
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      Referer: domain.endsWith('/') ? domain : domain + '/'
    }
  };
  const features = [];
  let lastPage = 1;
  for (let page = 1; page <= lastPage; page++) {
    params.set('page', String(page));
    endpoint.search = params;
    let upstream = await fetch(endpoint, requestOptions);
    if (page === 1 && upstream.status === 520) {
      await upstream.body?.cancel();
      params.set('size', '100');
      endpoint.search = params;
      upstream = await fetch(endpoint, requestOptions);
    }
    if (!upstream.ok) throw new ParcelProviderError('upstream_http_' + upstream.status);

    const body = await upstream.json().catch(() => null);
    const response = body?.response;
    if (!response) throw new ParcelProviderError('upstream_invalid_json');
    if ((response?.status === 'NOT_FOUND' || response?.status === 'ZERO_RESULT') && page === 1) return [];
    const collection = response?.result?.featureCollection;
    if (response?.status !== 'OK' || !Array.isArray(collection?.features)) {
      const code = response.error?.code;
      const validCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) &&
        !code.toLowerCase().includes(key.toLowerCase());
      throw new ParcelProviderError(validCode ? 'vworld_' + code : 'upstream_invalid_features');
    }
    const totalPages = Number(response.page?.total ?? page);
    if (!Number.isSafeInteger(totalPages) || totalPages < page) throw new ParcelProviderError('upstream_invalid_pagination');
    lastPage = totalPages;

    for (const feature of collection.features) {
      const geometry = feature?.geometry;
      if (['Polygon', 'MultiPolygon'].includes(geometry?.type) && Array.isArray(geometry.coordinates)) {
        const code = zone === 'urban' ? urbanZoneCode(feature.properties) : null;
        const properties = zone === 'urban'
          ? {zone:urbanZone(feature.properties, code), ...(code ? {zoneCode:code} : {})}
          : zone ? {zone} : {};
        features.push({
          type: 'Feature',
          properties,
          geometry: { type: geometry.type, coordinates: geometry.coordinates }
        });
      }
    }
  }
  return features;
}

async function searchPlaces(url, env, headers) {
  const query = url.searchParams.get('q')?.trim();
  if (!query || query.length > 120) return json({error:'invalid_place_query'}, 400, headers);
  const key = env.VWORLD_API_KEY?.trim();
  if (!key) return json({error:'place_search_not_configured'}, 503, headers);
  const domain = env.VWORLD_DOMAIN?.trim() || url.origin;
  const endpoint = new URL('https://api.vworld.kr/req/search');
  endpoint.search = new URLSearchParams({
    key, domain, service:'search', version:'2.0', request:'search', type:'PLACE',
    query, size:'10', page:'1', format:'json', crs:'EPSG:4326'
  });
  try {
    const upstream = await fetch(endpoint, {signal:AbortSignal.timeout(8000), redirect:'manual',
      headers:{Accept:'application/json', Referer:domain.endsWith('/') ? domain : domain + '/'}});
    if (!upstream.ok) return json({error:'place_provider_unavailable'}, 502, headers);
    const {response} = await upstream.json();
    if (response?.status === 'NOT_FOUND' || response?.status === 'ZERO_RESULT') return json({places:[]}, 200, headers);
    if (response?.status !== 'OK' || !Array.isArray(response.result?.items)) {
      return json({error:'place_provider_unavailable'}, 502, headers);
    }
    const places = [];
    for (const item of response.result.items) {
      const x = Number(item.point?.x), y = Number(item.point?.y);
      const title = typeof item.title === 'string' ? item.title.replace(/<\/?b>/gi, '').trim() : '';
      const address = item.address?.road || item.address?.parcel;
      if (!title || !Number.isFinite(x) || !Number.isFinite(y) || x < 124 || x > 132 || y < 32 || y > 39) continue;
      places.push({address:[title, address].filter(Boolean).join(' · '), origin:[x, y]});
    }
    headers.set('Cache-Control', 'public, max-age=300');
    return json({places}, 200, headers);
  } catch {
    return json({error:'place_provider_unavailable'}, 502, headers);
  }
}
