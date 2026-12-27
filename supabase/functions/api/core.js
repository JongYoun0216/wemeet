// WeMeet 서버의 본체. 로컬 서버(dev/serve.mjs)와 배포본(Supabase 함수, index.ts)이 함께 쓴다.
//
// 하는 일: 카카오 REST API와 공공데이터포털을 대신 호출하고, 하루 무료 한도를 넘지 않게 막는다.
// 키와 저장소는 밖에서 넣어 준다. 그래서 이 파일은 Node에서도 Deno에서도 그대로 돈다(fetch만 쓴다).
//   keys()  → { js, rest, bus }  카카오 JavaScript 키, 카카오 REST 키, 공공데이터포털 키
//   store   → 하루 사용량과 정류소 목록을 적어 두는 곳
//       take(bucket, limit)   한 건을 쓴다. 한도를 다 썼으면 false (동시에 여러 요청이 와도 한도를 넘기지 않아야 한다)
//       fill(bucket, limit)   오늘은 다 쓴 것으로 적는다
//       counts()              오늘 쓴 건수 { walk: 12, … }
//       loadStops()           [{ city, at, stops }]
//       saveStops(city, stops)
//   defer(promise)  응답을 보낸 뒤에도 끝까지 돌아야 하는 일을 맡긴다(배포본에서는 이것이 없으면 도중에 끊긴다)

// 카카오의 하루 무료 한도. 이 수를 채우면 더 이상 카카오를 부르지 않는다(유료 과금 방지).
// bus(공공데이터포털 실시간 버스)는 무료이고 과금이 없다. 계정의 일일 한도를 몰라 낮게 잡아 두었다.
export const LIMITS = { walk: 1000, transit: 1000, car: 10000, bus: 1000, local: 100000, map: 300000 };
const LIMIT_NAMES = {
  walk: '도보 경로 조회',
  transit: '대중교통 경로 조회',
  car: '자동차 길찾기',
  bus: '실시간 버스 정보 조회',
  local: '장소·주소 검색',
  map: '지도 불러오기',
};
const MAX_SOURCES = 8;
const MAX_DESTS = 15;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** bases: 시험할 때만 카카오·공공데이터 주소를 바꿔 끼운다 */
export function createApi({ keys, store, bases = {}, defer = () => {} }) {
  const KAKAO_BASE = bases.kakao || 'https://dapi.kakao.com';
  const NAVI_BASE = bases.navi || 'https://apis-navi.kakaomobility.com'; // 자동차 길찾기는 카카오모빌리티 주소다
  const TAGO_BASE = bases.tago || 'https://apis.data.go.kr/1613000';

  /* ───────── 카카오 호출 ───────── */

  /** 어느 무료 한도에서 한 건을 쓰는 호출인지 */
  function bucketOf(path) {
    if (path === '/v2/routing/walk') return 'walk';
    if (path === '/v2/routing/publictraffic') return 'transit';
    if (path === '/v1/directions') return 'car';
    return 'local';
  }

  async function kakao(path, params) {
    const { rest } = keys();
    if (!rest) throw new ApiError(503, 'REST API 키가 없습니다. .env 파일의 KAKAO_REST_KEY를 채워 주세요.');
    const bucket = bucketOf(path);
    await spend(bucket); // 한도를 다 썼으면 여기서 멈추고 카카오를 부르지 않는다
    const base = bucket === 'car' ? NAVI_BASE : KAKAO_BASE;
    const res = await fetch(`${base}${path}?${new URLSearchParams(params)}`, {
      headers: { Authorization: `KakaoAK ${rest}` },
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* JSON이 아니면 아래에서 글자 그대로 보여 준다 */
    }
    if (!res.ok) {
      const reason = body?.msg || body?.message || text.slice(0, 160);
      // 카카오가 한도 초과라고 답하면(우리 집계보다 더 쓰인 경우) 오늘은 더 부르지 않는다.
      if (body?.code === -10 || /limit/i.test(reason)) {
        await exhaust(bucket);
        throw new ApiError(429, limitMessage(bucket));
      }
      throw new ApiError(502, `카카오 응답 ${res.status}: ${reason}`);
    }
    return body;
  }

  /* ───────── 가게 검색 ───────── */

  // 카카오의 업종 묶음 코드는 카페(CE7), 음식점(FD6)뿐이다. 술집 같은 업종은 키워드로 찾은 뒤
  // category_name("음식점 > 술집 > 호프,요리주점" 같은 글)에 그 말이 들어 있는지로 거른다.
  const CATEGORIES = {
    cafe: { label: '카페', code: 'CE7', include: '음식점 > 카페' }, // CE7에는 보드카페, 만화방도 섞여 온다
    restaurant: { label: '식당', code: 'FD6', exclude: '술집' },
    bar: { label: '술집', code: 'FD6', query: '술집', include: '술집' },
    fast_food: { label: '패스트푸드', code: 'FD6', query: '패스트푸드', include: '패스트푸드' },
    karaoke: { label: '노래방', query: '노래방', include: '노래방' },
    pc: { label: 'PC방', query: 'PC방', include: 'PC방' },
  };

  // "전남광주통합특별시 북구 우치로 102-1" → "북구 우치로 102-1"
  const shortAddress = (a) => (a || '').replace(/^\S+(특별시|광역시|특별자치시|특별자치도|도)\s+/, '');

  function toPlace(doc, fallbackKind) {
    const parts = (doc.category_name || '')
      .split('>')
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      id: doc.id,
      name: doc.place_name,
      lat: Number(doc.y),
      lng: Number(doc.x),
      kind: parts.slice(1, 3).join(' · ') || parts[0] || fallbackKind,
      category: doc.category_name || '',
      address: shortAddress(doc.road_address_name || doc.address_name),
      url: doc.place_url || '',
    };
  }

  /** 가운데에서 가까운 순으로 최대 45곳(15곳씩 3쪽)을 받는다. */
  async function searchDocs({ x, y, radius, query, code }) {
    const path = query ? '/v2/local/search/keyword.json' : '/v2/local/search/category.json';
    const docs = [];
    let total = 0;
    for (let page = 1; page <= 3; page++) {
      const params = { x, y, radius, sort: 'distance', size: 15, page };
      if (query) params.query = query;
      if (code) params.category_group_code = code;
      const body = await kakao(path, params);
      total = body.meta?.total_count ?? total;
      docs.push(...(body.documents || []));
      if (body.meta?.is_end !== false) break;
    }
    return { docs, total };
  }

  async function places(q) {
    const catId = q.get('cat');
    const cat = catId === 'all' ? { label: '가게' } : CATEGORIES[catId];
    if (!cat) throw new ApiError(400, '알 수 없는 업종입니다.');
    const x = Number(q.get('x'));
    const y = Number(q.get('y'));
    const radius = Math.min(20000, Math.max(100, Math.round(Number(q.get('radius')) || 1000)));
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ApiError(400, '좌표가 없습니다.');
    const keyword = (q.get('q') || '').trim().slice(0, 40);

    let found;
    let total;
    if (catId === 'all' && !keyword) {
      // 전체: 카페 묶음과 음식점 묶음(식당, 술집, 패스트푸드가 들어 있다)을 따로 받아 가까운 순으로 합친다.
      const [cafes, foods] = await Promise.all([
        searchDocs({ x, y, radius, code: 'CE7' }),
        searchDocs({ x, y, radius, code: 'FD6' }),
      ]);
      found = [...cafes.docs.filter((d) => (d.category_name || '').includes('음식점 > 카페')), ...foods.docs].sort(
        (p, r) => Number(p.distance) - Number(r.distance),
      );
      total = cafes.total + foods.total;
    } else {
      // 이름에 들어갈 말을 썼거나, 묶음 코드가 없는 업종이면 키워드 검색을 쓴다.
      // 전체 + 이름이면 업종을 가리지 않고 그 이름으로만 찾는다.
      const query = keyword ? (cat.code || catId === 'all' ? keyword : `${keyword} ${cat.query}`) : cat.query;
      ({ docs: found, total } = await searchDocs({ x, y, radius, query, code: cat.code }));
    }

    const seen = new Set();
    const list = [];
    for (const doc of found) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      const name = doc.category_name || '';
      if (cat.include && !name.includes(cat.include)) continue;
      if (cat.exclude && name.includes(cat.exclude)) continue;
      list.push(toPlace(doc, cat.label));
    }
    return { places: list, total, radius };
  }

  /* ───────── 출발 위치 검색 ───────── */

  async function geocode(q) {
    const query = (q.get('q') || '').trim().slice(0, 80);
    if (!query) return { results: [] };
    const near = {};
    if (q.get('x') && q.get('y')) {
      near.x = Number(q.get('x'));
      near.y = Number(q.get('y'));
    }
    const [addr, place] = await Promise.all([
      kakao('/v2/local/search/address.json', { query, size: 4 }),
      kakao('/v2/local/search/keyword.json', { query, size: 8, ...near }),
    ]);
    const results = [];
    for (const d of addr.documents || []) {
      results.push({
        lat: Number(d.y),
        lng: Number(d.x),
        main: d.road_address?.address_name || d.address_name,
        sub: d.road_address?.building_name || (d.road_address ? d.address?.address_name || '' : '주소'),
      });
    }
    for (const d of place.documents || []) {
      results.push({
        lat: Number(d.y),
        lng: Number(d.x),
        main: d.place_name,
        sub: d.road_address_name || d.address_name || '',
      });
    }
    return { results: results.slice(0, 8) };
  }

  async function reverse(q) {
    const body = await kakao('/v2/local/geo/coord2address.json', { x: Number(q.get('x')), y: Number(q.get('y')) });
    const d = body.documents?.[0];
    if (!d) return { label: '' };
    const road = d.road_address;
    const label = road
      ? road.building_name
        ? `${road.building_name} (${road.road_name} ${road.main_building_no}${road.sub_building_no ? '-' + road.sub_building_no : ''})`
        : road.address_name.split(' ').slice(2).join(' ') || road.address_name
      : d.address?.address_name.split(' ').slice(2).join(' ') || d.address?.address_name || '';
    return { label };
  }

  /* ───────── 무료 한도 ─────────
   하루 사용량을 어디에 적어 두는지는 store가 맡는다(로컬은 파일, 배포본은 DB). */

  function limitMessage(bucket) {
    return `오늘 ${LIMIT_NAMES[bucket]} 무료 한도(${LIMITS[bucket].toLocaleString()}건)를 다 써서 막았습니다. 내일 다시 쓸 수 있습니다.`;
  }

  /** 한 건을 쓴다. 한도를 다 썼으면 오류를 던져 호출 자체를 막는다. */
  async function spend(bucket) {
    if (!(await store.take(bucket, LIMITS[bucket]))) throw new ApiError(429, limitMessage(bucket));
  }

  /** 카카오가 한도 초과라고 답했을 때: 오늘은 다 쓴 것으로 적는다. */
  async function exhaust(bucket) {
    await store.fill(bucket, LIMITS[bucket]);
  }

  /** 오늘 쓴 건수: { walk: 12, transit: 0, … } */
  async function usedToday() {
    const counts = await store.counts();
    return Object.fromEntries(Object.keys(LIMITS).map((bucket) => [bucket, counts[bucket] || 0]));
  }

  /* ───────── 이동 시간 (도보, 대중교통, 자동차) ───────── */

  // 같은 구간을 다시 물으면 한도를 쓰지 않도록 기억해 둔다(서버가 켜져 있는 동안).
  // 대중교통과 자동차는 시각과 교통 상황에 따라 달라지므로 10분만 기억한다.
  const routeCache = new Map(); // key → { at, value }
  const CACHE_MS = { walk: Infinity, transit: 30e3, car: 10 * 60e3 };
  const MODES = ['walk', 'transit', 'car'];
  const routeKey = (mode, s, d) => mode + ':' + [s.lng, s.lat, d.lng, d.lat].map((v) => Number(v).toFixed(5)).join(',');

  function cached(mode, s, d) {
    const hit = routeCache.get(routeKey(mode, s, d));
    return hit && Date.now() - hit.at < CACHE_MS[mode] ? hit.value : null;
  }

  function remember(mode, s, d, value) {
    if (routeCache.size > 5000) routeCache.clear();
    routeCache.set(routeKey(mode, s, d), { at: Date.now(), value });
    return value;
  }

  const NONE = { time: null, distance: null, path: null };

  async function walkRoute(s, d) {
    // 기본값(넓은 길 우선)은 같은 구간이 2.1km로 나올 때 최단 경로는 1.5km였다. 걷는 시간을 견주는 용도라 최단 경로로 묻는다.
    const body = await kakao('/v2/routing/walk', {
      start_x: s.lng,
      start_y: s.lat,
      end_x: d.lng,
      end_y: d.lat,
      route_mode: 'SHORTEST',
    });
    if (body.status === 'SAME_POINT') return { time: 0, distance: 0, path: [] };
    if (body.status !== 'OK' || !body.route) return { ...NONE, status: body.status };
    const path = [];
    for (const leg of body.route.legs || []) {
      for (const step of leg.steps || []) {
        for (const [x, y] of step.path?.points || []) path.push([y, x]);
      }
    }
    return { time: body.route.properties.totalTime, distance: body.route.properties.totalDistance, path };
  }

  /* ── 실시간 버스 도착 정보 (공공데이터포털, 국토교통부 TAGO) ── */

  async function tago(service, operation, params) {
    const { bus } = keys();
    await spend('bus');
    const res = await fetch(
      `${TAGO_BASE}/${service}/${operation}?` +
        new URLSearchParams({ serviceKey: bus, _type: 'json', numOfRows: '100', pageNo: '1', ...params }),
    );
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error('실시간 버스 정보 서버가 읽을 수 없는 답을 보냈습니다.'); // 키 문제일 때는 XML로 답한다
    }
    const header = body?.response?.header;
    if (String(header?.resultCode) !== '00') {
      if (String(header?.resultCode) === '22') await exhaust('bus'); // 일일 요청 수 초과
      throw new Error(`실시간 버스 정보: ${header?.resultMsg || res.status}`);
    }
    const item = body.response.body?.items?.item;
    return item ? (Array.isArray(item) ? item : [item]) : [];
  }

  const meters = (a, b) => {
    const r = Math.PI / 180;
    const h =
      Math.sin(((b.lat - a.lat) * r) / 2) ** 2 +
      Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  };

  const stopCache = new Map(); // 좌표 → 정류소 (하루 동안 기억)
  const arrivalCache = new Map(); // 정류소 → 도착 예정 목록 (30초 동안 기억)

  /**
   * 결과가 아니라 "진행 중인 요청"을 기억한다. 가게 12곳을 한꺼번에 조회하면 같은 정류장을
   * 동시에 여러 번 묻게 되는데, 그때 먼저 보낸 요청 하나를 다 같이 기다린다(빠르고, 한도도 덜 쓴다).
   */
  function memo(map, key, ttl, make) {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.promise;
    if (map.size > 3000) map.clear();
    const promise = make().catch((e) => {
      map.delete(key); // 실패한 요청은 기억하지 않는다
      throw e;
    });
    map.set(key, { at: Date.now(), promise });
    return promise;
  }

  /** 카카오 경로의 "타는 정류장" 좌표에 있는 실제 정류소를 찾는다. 길 건너편(반대 방향) 정류소와 헷갈리지 않게 30m 안의 가장 가까운 것만 쓴다. */
  async function stopAt(point) {
    // 받아 둔 정류소 목록에 있으면 서버 안에서 바로 찾는다(공공데이터의 좌표 조회는 한 건에 1초가 넘게 걸린다)
    await loadStops();
    const known = nearestKnownStop(point);
    if (known) return known;
    const key = `${point.lat.toFixed(4)},${point.lng.toFixed(4)}`;
    return memo(stopCache, key, 24 * 3600e3, () => findStop(point));
  }

  /* ── 정류소 목록: 도시의 정류소 전체를 한 번 받아 파일에 두고 쓴다 ──
   정류소는 자리가 거의 바뀌지 않는다. 처음 보는 도시의 정류장을 만나면 그 도시의 목록을
   뒤에서 받아 store에 두고(광주는 4,397곳, 세 번의 호출), 그다음부터는 좌표 조회를 하지 않는다. 30일마다 새로 받는다. */

  const STOPS_MAX_AGE = 30 * 24 * 3600e3;
  const knownStops = []; // { lat, lng, cityCode, nodeId, name, no }
  const cityState = new Map(); // 도시코드 → 'ready' | 'loading'

  let stopsLoading = null;
  /** 저장해 둔 목록을 처음 한 번만 읽는다 */
  function loadStops() {
    stopsLoading ??= store
      .loadStops()
      .then((saved) => {
        for (const { city, at, stops } of saved) {
          if (Date.now() - at > STOPS_MAX_AGE) continue; // 오래된 목록은 다시 받게 둔다
          for (const [lat, lng, nodeId, name, no] of stops)
            knownStops.push({ lat, lng, cityCode: city, nodeId, name, no });
          cityState.set(city, 'ready');
        }
      })
      .catch((e) => console.error('저장해 둔 정류소 목록을 읽지 못했습니다:', e.message));
    return stopsLoading;
  }

  /** 받아 둔 목록에서 30m 안의 가장 가까운 정류소 */
  function nearestKnownStop(point) {
    let best = null;
    for (const stop of knownStops) {
      if (Math.abs(stop.lat - point.lat) > 0.0004 || Math.abs(stop.lng - point.lng) > 0.0005) continue;
      const d = meters(point, stop);
      if (d <= 30 && (!best || d < best.d))
        best = { d, cityCode: stop.cityCode, nodeId: stop.nodeId, name: stop.name, no: stop.no };
    }
    return best;
  }

  /** 한 도시의 정류소 전체를 받아 파일에 둔다. 조회를 기다리게 하지 않고 뒤에서 돈다. */
  async function downloadCityStops(cityCode) {
    if (cityState.has(cityCode)) return;
    cityState.set(cityCode, 'loading');
    try {
      const stops = [];
      for (let page = 1; page <= 30; page++) {
        const list = await tago('BusSttnInfoInqireService', 'getSttnNoList', {
          cityCode,
          numOfRows: '2000',
          pageNo: String(page),
        });
        for (const n of list) {
          const lat = Number(n.gpslati);
          const lng = Number(n.gpslong);
          if (Number.isFinite(lat) && Number.isFinite(lng))
            stops.push([lat, lng, String(n.nodeid), String(n.nodenm), n.nodeno ? String(n.nodeno) : '']);
        }
        if (list.length < 2000) break;
      }
      if (!stops.length) throw new Error('정류소 목록이 비어 있습니다.');
      await store.saveStops(cityCode, stops);
      for (const [lat, lng, nodeId, name, no] of stops) knownStops.push({ lat, lng, cityCode, nodeId, name, no });
      cityState.set(cityCode, 'ready');
      console.log(`정류소 목록을 받았습니다: 도시코드 ${cityCode}, ${stops.length}곳`);
    } catch (e) {
      cityState.delete(cityCode); // 다음에 다시 시도한다
      console.error('정류소 목록을 받지 못했습니다:', e.message);
    }
  }

  async function findStop(point) {
    const near = await tago('BusSttnInfoInqireService', 'getCrdntPrxmtSttnList', {
      gpsLati: String(point.lat),
      gpsLong: String(point.lng),
    });
    let best = null;
    for (const n of near) {
      const d = meters(point, { lat: Number(n.gpslati), lng: Number(n.gpslong) });
      if (d <= 30 && (!best || d < best.d)) {
        // no: 정류장에 적혀 있는 번호(예: 5322)
        best = {
          d,
          cityCode: String(n.citycode),
          nodeId: String(n.nodeid),
          name: String(n.nodenm),
          no: n.nodeno ? String(n.nodeno) : '',
        };
      }
    }
    // 목록이 없는 도시의 정류장이었다면, 다음부터 빨리 찾도록 그 도시의 목록을 받아 둔다
    if (best) defer(downloadCityStops(best.cityCode));
    return best;
  }

  /** 그 정류소에 곧 도착할 버스들: [{ route: '1003', seconds: 240, left: 3(남은 정류장 수) }] */
  function arrivalsAt(stop) {
    return memo(arrivalCache, `${stop.cityCode}/${stop.nodeId}`, 30e3, async () => {
      const list = await tago('ArvlInfoInqireService', 'getSttnAcctoArvlPrearngeInfoList', {
        cityCode: stop.cityCode,
        nodeId: stop.nodeId,
      });
      return list
        .map((x) => ({ route: String(x.routeno), seconds: Number(x.arrtime), left: Number(x.arrprevstationcnt) || 0 }))
        .filter((x) => Number.isFinite(x.seconds));
    });
  }

  // "마을777(평일운행)"과 "777", "담양311-2"와 "311-2"를 같은 노선으로 본다. "47"과 "47-1"은 다르다.
  const routeToken = (name) => String(name).match(/\d+(?:-\d+)?/)?.[0] ?? String(name).trim();

  /**
   * 카카오의 전체 시간에서 타는 시간을 빼면 걷는 시간이 남는다(기다리는 시간은 들어 있지 않다).
   * 그것을 타러 가는 길과 내려서 가는 길의 직선거리 비율로 나눈다.
   */
  function walkSplit(route, s, d) {
    const first = route.steps.find((step) => step.type !== 'WALKING' && step.points.length);
    const lastStep = [...route.steps].reverse().find((step) => step.points.length);
    if (!first || !lastStep) return { walkIn: 0, walkOut: 0, first: null, stopPoint: null };
    const stopPoint = { lat: first.points[0][1], lng: first.points[0][0] };
    const tail = lastStep.points[lastStep.points.length - 1];
    const walkTotal = Math.max(0, route.totalTime - route.steps.reduce((sum, step) => sum + step.time, 0));
    const inDist = meters(s, stopPoint);
    const outDist = meters({ lat: tail[1], lng: tail[0] }, d);
    const walkIn = inDist + outDist > 0 ? Math.round((walkTotal * inDist) / (inDist + outDist)) : 0;
    return { walkIn, walkOut: walkTotal - walkIn, first, stopPoint };
  }

  /**
   * 지금 출발하면 첫 버스를 얼마나 기다리는지.
   * 돌려주는 값: { state: 'live', wait(초), bus, stop, arrivals } 또는 { state: 'none', stop?, arrivals? }
   *   none = 탈 수 있는 차의 도착 예정 정보가 없다(운행 종료, 걸어가는 동안 다 떠남, 지하철 등)
   *   arrivals = 그 정류장에 곧 올, 이 경로에서 타는 노선의 차들 (최대 4대)
   */
  async function liveWait(route, s, d) {
    const { walkIn, first, stopPoint } = walkSplit(route, s, d);
    if (!first || first.type !== 'BUS') return { state: 'none' };
    const stop = await stopAt(stopPoint);
    if (!stop) return { state: 'none' };
    const wanted = new Set(first.vehicles.map(routeToken));
    const coming = (await arrivalsAt(stop))
      .filter((x) => wanted.has(routeToken(x.route)))
      .sort((p, q) => p.seconds - q.seconds);
    const seen = { stop: stop.name, stopNo: stop.no, arrivals: coming.slice(0, 4) };
    // 정류장까지 걸어가는 동안 떠나 버리는 차는 탈 수 없다
    const catchable = coming.find((x) => x.seconds >= walkIn);
    return catchable
      ? { state: 'live', wait: Math.round(catchable.seconds - walkIn), bus: catchable.route, ...seen }
      : { state: 'none', ...seen };
  }

  const transitRaw = new Map(); // 카카오 대중교통 응답은 10분 동안 기억한다(하루 1,000건 한도를 아끼려고)
  const rawKey = (s, d) => [s.lng, s.lat, d.lng, d.lat].map((v) => Number(v).toFixed(5)).join(',');
  const RAW_MS = 10 * 60e3;
  /** 이 구간의 카카오 응답을 아직 기억하고 있는지 (한도를 미리 셀 때 쓴다) */
  const rawFresh = (s, d) => {
    const hit = transitRaw.get(rawKey(s, d));
    return !!hit && Date.now() - hit.at < RAW_MS;
  };

  function transitRoutes(s, d) {
    return memo(transitRaw, rawKey(s, d), RAW_MS, () => fetchTransitRoutes(s, d));
  }

  async function fetchTransitRoutes(s, d) {
    const body = await kakao('/v2/routing/publictraffic', {
      start_x: s.lng,
      start_y: s.lat,
      end_x: d.lng,
      end_y: d.lat,
    });
    return {
      status: body.status,
      routes: (body.status === 'OK' ? body.routes || [] : []).map((r) => ({
        totalTime: r.properties.totalTime,
        totalDistance: r.properties.totalDistance,
        transfers: r.properties.transfers ?? 0,
        fare: r.properties.fare?.value ?? null, // 요금이 없는 경로도 있다
        steps: (r.steps || []).map((step) => ({
          type: step.properties?.type,
          time: step.properties?.time || 0,
          stops: (step.properties?.stops || []).map((x) => x.name),
          vehicles: (step.properties?.vehicles || []).map((v) => v.name).filter(Boolean),
          kinds: (step.properties?.vehicles || []).filter((v) => v.name).map((v) => v.type || ''), // 간선, 지선, 마을…
          points: step.path?.points || [],
        })),
      })),
    };
  }

  /**
   * 대중교통: 카카오가 주는 경로들 가운데 가장 빨리 도착하는 것을 고른다.
   * 카카오의 시간에는 버스를 기다리는 시간이 거의 들어 있지 않다. 공공데이터포털 키가 있으면
   * 빠른 경로 네 개까지 "지금 출발했을 때 첫 버스를 기다리는 시간"을 실시간으로 더해서 견준다.
   */
  async function transitRoute(s, d) {
    const raw = await transitRoutes(s, d);
    if (raw.status === 'EQUAL_POINTS') return { time: 0, distance: 0, path: [] };
    if (!raw.routes.length) return { ...NONE, status: raw.status };

    let options = [...raw.routes]
      .sort((p, q) => p.totalTime - q.totalTime)
      .slice(0, 4)
      .map((route) => ({ route, live: null }));
    if (keys().bus) {
      // 후보들을 한꺼번에 조회한다. 실시간 정보를 못 받은 후보는 카카오의 예상 시간으로 계속한다.
      await Promise.all(
        options.map(async (option) => {
          try {
            option.live = await liveWait(option.route, s, d);
          } catch (e) {
            console.error(e.message);
          }
        }),
      );
    }
    const live = options.filter((o) => o.live?.state === 'live');
    // 실시간으로 탈 수 있는 차가 확인된 경로가 있으면 그중에서, 없으면 카카오 예상 시간이 가장 짧은 것
    const best = live.length
      ? live.reduce((p, q) => (q.route.totalTime + q.live.wait < p.route.totalTime + p.live.wait ? q : p))
      : options[0];
    const { route } = best;
    const wait = best.live?.state === 'live' ? best.live.wait : null;

    // 응답의 선은 타고 가는 구간뿐이다. 출발지와 도착지를 앞뒤에 이어 붙여 끊겨 보이지 않게 한다.
    const path = [[s.lat, s.lng]];
    const rides = [];
    for (const step of route.steps) {
      for (const [x, y] of step.points) path.push([y, x]);
      if (step.type === 'WALKING') continue;
      const names = step.vehicles.slice(0, 2).join('·') || (step.type === 'SUBWAY' ? '지하철' : '버스');
      const span = step.stops.length ? ` (${step.stops[0]} → ${step.stops[step.stops.length - 1]})` : '';
      rides.push(names + span);
    }
    path.push([d.lat, d.lng]);
    const minutes = wait == null ? null : Math.round(wait / 60);
    const split = walkSplit(route, s, d);
    return {
      time: route.totalTime + (wait ?? 0),
      distance: route.totalDistance,
      path,
      note: (wait == null ? '' : minutes < 1 ? '곧 탑승 · ' : `${minutes}분 기다려 `) + rides.join(', 갈아타고 '),
      live: wait != null, // 실시간 도착 정보가 반영됐는지
      // 크게 보기에서 쓰는 자세한 정보
      detail: {
        walkIn: split.walkIn, // 출발지에서 첫 정류장까지 걷는 시간(초, 어림)
        walkOut: split.walkOut, // 내려서 도착지까지 걷는 시간(초, 어림)
        transfers: route.transfers,
        fare: route.fare,
        steps: route.steps.map((step) => ({
          type: step.type, // BUS | SUBWAY | WALKING
          time: step.time,
          names: step.vehicles,
          kinds: step.kinds,
          from: step.stops[0] || '',
          to: step.stops[step.stops.length - 1] || '',
          stops: Math.max(0, step.stops.length - 1), // 지나는 정류장 수
        })),
        // 실시간 버스: 키가 없거나 조회하지 못했으면 null
        live: best.live
          ? {
              ok: best.live.state === 'live',
              wait,
              bus: best.live.bus || '',
              stop: best.live.stop || '',
              stopNo: best.live.stopNo || '',
              arrivals: best.live.arrivals || [],
            }
          : null,
        checkedAt: Date.now(),
      },
    };
  }

  async function carRoute(s, d) {
    const body = await kakao('/v1/directions', { origin: `${s.lng},${s.lat}`, destination: `${d.lng},${d.lat}` });
    const route = body.routes?.[0];
    if (!route || route.result_code !== 0 || !route.summary)
      return { ...NONE, status: route?.result_msg || 'NO_ROUTE' };
    const path = [];
    for (const section of route.sections || []) {
      for (const road of section.roads || []) {
        for (let i = 0; i + 1 < road.vertexes.length; i += 2) path.push([road.vertexes[i + 1], road.vertexes[i]]);
      }
    }
    return { time: route.summary.duration, distance: route.summary.distance, path };
  }

  const ROUTERS = { walk: walkRoute, transit: transitRoute, car: carRoute };

  /** 한 사람이 한 가게까지 가는 길. 대중교통이나 자동차 경로가 없으면(너무 가까운 경우 등) 걸어가는 것으로 본다. */
  async function routeOne(mode, s, d) {
    const hit = cached(mode, s, d);
    if (hit) return hit;
    let value = await ROUTERS[mode](s, d);
    if (value.time == null && mode !== 'walk') {
      const walk = cached('walk', s, d) || remember('walk', s, d, await walkRoute(s, d));
      if (walk.time != null) value = { ...walk, fallback: 'walk' };
    }
    return remember(mode, s, d, value);
  }

  /**
   * 받는 것: { sources: [{ lat, lng, mode }], dests: [{ lat, lng }] }   mode는 walk | transit | car
   * 주는 것: durations[사람][가게](초), distances(m), paths, notes(대중교통 노선 등), fallbacks, error, usage
   */
  async function travel(body) {
    const ok = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
    const sources = (body.sources || [])
      .filter(ok)
      .slice(0, MAX_SOURCES)
      .map((p) => ({ lat: p.lat, lng: p.lng, mode: MODES.includes(p.mode) ? p.mode : 'walk' }));
    const dests = (body.dests || []).filter(ok).slice(0, MAX_DESTS);
    if (!sources.length || !dests.length) throw new ApiError(400, '출발지나 도착지가 없습니다.');

    // 남은 무료 한도 안에서 조회할 수 있는 가게까지만 받는다. 가게 하나는 모든 사람 몫을 다 조회해야 쓸모가 있다.
    // (대중교통·자동차가 걷기로 대신 조회되는 경우에 대비해 도보 한도도 한 건씩 남겨 둔다)
    const counts = await usedToday();
    const budget = Object.fromEntries(MODES.map((m) => [m, Math.max(0, LIMITS[m] - counts[m])]));
    let count = 0;
    let short = '';
    for (const d of dests) {
      const cost = { walk: 0, transit: 0, car: 0 };
      // 대중교통은 카카오 응답을 따로 10분 기억하므로, 그것이 남아 있으면 한도를 쓰지 않는다
      for (const s of sources) if (!(s.mode === 'transit' ? rawFresh(s, d) : cached(s.mode, s, d))) cost[s.mode]++;
      const lacking = MODES.find((m) => cost[m] > budget[m]);
      if (lacking) {
        short = lacking;
        break;
      }
      for (const m of MODES) budget[m] -= cost[m];
      count++;
    }
    if (!count) throw new ApiError(429, limitMessage(short));
    let error =
      count < dests.length ? `오늘 ${LIMIT_NAMES[short]} 무료 한도가 얼마 남지 않아 일부 가게만 조회했습니다.` : '';

    const jobs = [];
    dests.slice(0, count).forEach((d, j) => sources.forEach((s, i) => jobs.push({ i, j, s, d })));
    const cells = sources.map(() => dests.map(() => NONE));

    // 한꺼번에 8건씩 보낸다. 키 문제 같은 오류가 한 번 나면 남은 호출은 보내지 않는다.
    let next = 0;
    let failed = false;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < jobs.length && !failed) {
          const job = jobs[next++];
          try {
            cells[job.i][job.j] = await routeOne(job.s.mode, job.s, job.d);
          } catch (e) {
            failed = true;
            error = e.message;
          }
        }
      }),
    );

    const pick = (field) => cells.map((row) => row.map((c) => c[field] ?? null));
    return {
      durations: pick('time'),
      distances: pick('distance'),
      paths: pick('path'),
      notes: pick('note'),
      lives: pick('live'),
      details: pick('detail'),
      fallbacks: pick('fallback'),
      error,
      usage: await usageReport(),
    };
  }

  /** 화면에 보여 줄 오늘 사용량 */
  async function usageReport() {
    const counts = await usedToday();
    return Object.fromEntries([...MODES, 'bus'].map((m) => [m, { used: counts[m], limit: LIMITS[m] }]));
  }

  /* ───────── 요청 받기 ───────── */

  /**
   * path는 '/config', '/places', '/geocode', '/reverse', '/travel' 가운데 하나.
   * 돌려주는 값: { status, body }  (body는 JSON으로 내보낼 객체)
   */
  async function handle({ method, path, query, readJson }) {
    try {
      switch (path) {
        case '/config': {
          const k = keys();
          // 지도를 한 번 불러올 때마다 한 건으로 센다. 한도를 넘으면 키를 내려 주지 않아 지도가 뜨지 않는다.
          let jsKey = k.js;
          let mapBlocked = false;
          if (jsKey && query.get('map') === '1' && !(await store.take('map', LIMITS.map))) {
            jsKey = '';
            mapBlocked = true;
          }
          return {
            status: 200,
            body: {
              jsKey,
              mapBlocked,
              hasJsKey: !!k.js,
              hasRestKey: !!k.rest,
              hasBusKey: !!k.bus,
              usage: await usageReport(),
            },
          };
        }
        case '/places':
          return { status: 200, body: await places(query) };
        case '/geocode':
          return { status: 200, body: await geocode(query) };
        case '/reverse':
          return { status: 200, body: await reverse(query) };
        case '/travel':
          if (method !== 'POST') throw new ApiError(405, 'POST로 보내 주세요.');
          return { status: 200, body: await travel(await readJson()) };
        default:
          throw new ApiError(404, '없는 주소입니다.');
      }
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      return {
        status: e instanceof ApiError ? e.status : 500,
        body: { error: e instanceof ApiError ? e.message : '서버 오류가 났습니다.' },
      };
    }
  }

  return { handle };
}
