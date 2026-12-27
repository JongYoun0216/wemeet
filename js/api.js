// 데이터 계층. 서버의 /api 주소를 부르고, 서버가 카카오 REST API와 공공데이터포털을 대신 호출한다.
//  - 가게 목록: 카카오 로컬 (카테고리·키워드로 장소 검색)
//  - 이동 시간과 경로: 카카오맵 도보·대중교통 경로 조회, 카카오모빌리티 자동차 길찾기
//  - 출발 위치 검색: 카카오 로컬 (주소 검색 + 키워드 검색)

// noun: 안내 문장에서 부를 이름 ("근처 가게 60곳…"). 없으면 label을 쓴다.
export const CATEGORIES = [
  { id: 'all', label: '전체', noun: '가게' },
  { id: 'cafe', label: '카페' },
  { id: 'restaurant', label: '식당' },
  { id: 'bar', label: '술집' },
  { id: 'fast_food', label: '패스트푸드' },
  { id: 'karaoke', label: '노래방' },
  { id: 'pc', label: 'PC방' },
];

// 서버 주소. 이 컴퓨터에서 열면 로컬 서버(dev/serve.mjs)를, 배포된 주소에서 열면 Supabase 함수를 부른다.
// 두 곳 모두 같은 서버 본체(supabase/functions/api/core.js)가 돈다.
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const API_BASE = LOCAL ? '' : 'https://ydmsceliqpajsoceszot.supabase.co/functions/v1';

async function call(path, { params, body } = {}) {
  const url = API_BASE + (params ? `${path}?${new URLSearchParams(params)}` : path);
  const res = await fetch(
    url,
    body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `서버 오류 ${res.status}`);
  return data;
}

/**
 * { jsKey, mapBlocked, hasJsKey, hasRestKey, usage: { walk, transit, car: { used, limit } } }
 * 지도를 불러오려고 부르는 것이므로 서버가 지도 한도에서 한 건을 센다.
 */
export const getConfig = () => call('/api/config', { params: { map: 1 } });

/**
 * center에서 radius(m) 안의 가게를 가운데에서 가까운 순으로 최대 45곳.
 * 돌려주는 값: { places: [{ id, name, lat, lng, kind, address, url }], total }
 */
export function searchPlaces({ center, radius, categoryId, keyword }) {
  const params = { cat: categoryId, x: center.lng, y: center.lat, radius: Math.round(radius) };
  if (keyword) params.q = keyword;
  return call('/api/places', { params });
}

/**
 * 사람들(각자의 이동 수단 mode: walk | transit | car)이 가게들까지 가는 데 걸리는 시간(초), 거리(m), 경로 선.
 * 돌려주는 값: { durations[사람][가게], distances, paths = [[lat,lng],...], notes(대중교통 노선),
 *               fallbacks('walk'면 그 수단의 경로가 없어 걸어가는 것으로 본 것),
 *               lives(실시간 버스가 반영됐는지), details(대중교통의 단계별 경로와 실시간 도착 목록), error, usage }
 */
export function travelMatrix(sources, dests) {
  return call('/api/travel', {
    body: {
      sources: sources.map((p) => ({ lat: p.lat, lng: p.lng, mode: p.mode })),
      dests: dests.map((p) => ({ lat: p.lat, lng: p.lng })),
    },
  });
}

/** 주소나 장소 이름으로 출발 위치 후보를 찾는다. near는 지금 보고 있는 지도의 가운데. */
export async function geocode(query, near) {
  const params = { q: query };
  if (near) {
    params.x = near.lng;
    params.y = near.lat;
  }
  return (await call('/api/geocode', { params })).results;
}

/** 지도에서 찍은 점에 붙일 짧은 이름 */
export async function reverseGeocode(point) {
  return (await call('/api/reverse', { params: { x: point.lng, y: point.lat } })).label;
}
