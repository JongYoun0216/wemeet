// 카카오맵 Web(JavaScript) SDK를 감싼 지도 계층. 화면 쪽 코드는 { lat, lng }만 다룬다.

import { spreadRoutes } from './lanes.js';

let K = null; // kakao.maps
let map = null;
const pins = new Map(); // 친구 id → Marker
let spots = [];

const ll = (p) => new K.LatLng(p.lat, p.lng);

/** SDK를 불러온다. 키가 틀렸거나 도메인이 등록되지 않았으면 실패한다. */
export function loadSdk(jsKey) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(jsKey)}&autoload=false`;
    script.onload = () => {
      if (!window.kakao?.maps) return reject(new Error('sdk'));
      window.kakao.maps.load(resolve);
    };
    script.onerror = () => reject(new Error('sdk'));
    document.head.append(script);
  });
}

export function init(container, view) {
  K = window.kakao.maps;
  map = new K.Map(container, { center: ll(view.center), level: view.level });
  map.addControl(new K.ZoomControl(), K.ControlPosition.RIGHT);
  // 상단 바의 줄 수가 바뀌면 지도 칸의 크기도 바뀐다. 그때마다 지도를 다시 맞춘다.
  new ResizeObserver(() => map.relayout()).observe(container);
  // 확대 정도가 바뀌면 나란히 비켜 둔 선의 간격이 화면에서 달라지므로, 보이는 경로는 바로 다시 놓는다
  K.event.addListener(map, 'zoom_changed', () => {
    const entry = routeCache.get(shownRoutes);
    if (entry) layRoutes(entry);
  });
}

export const ready = () => !!map;

export function onClick(handler) {
  K.event.addListener(map, 'click', (e) => handler({ lat: e.latLng.getLat(), lng: e.latLng.getLng() }));
}

export function setPicking(on) {
  map?.setCursor(on ? 'crosshair' : '');
}

export function center() {
  const c = map.getCenter();
  return { lat: c.getLat(), lng: c.getLng() };
}

export function contains(point) {
  return map.getBounds().contain(ll(point));
}

export function panTo(point) {
  map.panTo(ll(point));
}

/** 점을 가운데에 두고, 지금보다 멀리 보고 있으면 level까지 당겨 본다(숫자가 작을수록 가깝다). */
export function focus(point, level = 4) {
  if (map.getLevel() > level) map.setLevel(level);
  map.setCenter(ll(point));
}

/** 가운데와 확대 정도를 그대로 맞춘다 (처음 화면으로 돌아갈 때). */
export function setView({ center: point, level }) {
  map.setLevel(level);
  map.setCenter(ll(point));
}

/** 점들이 다 보이게 맞춘다. pad는 위·오른쪽·아래·왼쪽 여백(px). 왼쪽 카드에 가리지 않게 왼쪽을 넓게 줄 수 있다. */
export function fit(points, pad = {}) {
  if (!points.length) return;
  if (points.length === 1) return focus(points[0]);
  const bounds = new K.LatLngBounds();
  points.forEach((p) => bounds.extend(ll(p)));
  const { top = 80, right = 70, bottom = 70, left = 70 } = pad;
  map.setBounds(bounds, top, right, bottom, left);
}

/* ───────── 친구 표시 (끌어서 옮길 수 있는 동그라미) ───────── */

function pinImage(color, number) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="38" height="38">` +
    `<circle cx="19" cy="19" r="15" fill="#000" opacity=".18"/>` +
    `<circle cx="19" cy="18" r="14" fill="${color}" stroke="#fff" stroke-width="3"/>` +
    `<text x="19" y="23" text-anchor="middle" font-family="Arial,sans-serif" font-size="14" font-weight="700" fill="#fff">${number}</text>` +
    `</svg>`;
  return new K.MarkerImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), new K.Size(38, 38), {
    offset: new K.Point(19, 18),
  });
}

export function setPin(id, { point, color, number, name }, onDragEnd) {
  let marker = pins.get(id);
  if (!marker) {
    marker = new K.Marker({ map, position: ll(point), draggable: true, zIndex: 20 });
    K.event.addListener(marker, 'dragend', () => {
      const p = marker.getPosition();
      onDragEnd({ lat: p.getLat(), lng: p.getLng() });
    });
    pins.set(id, marker);
  }
  marker.setPosition(ll(point));
  marker.setImage(pinImage(color, number));
  marker.setTitle(name);
}

export function removePin(id) {
  pins.get(id)?.setMap(null);
  pins.delete(id);
}

/* ───────── 가게 표시 (순위와 시간이 적힌 알약) ───────── */

/**
 * list: [{ id, lat, lng, rank, label, title }]
 * handlers: { enter(id), leave(id), click(id) }  마우스를 올리고, 떼고, 눌렀을 때
 */
export function setSpots(list, handlers) {
  clearSpots();
  for (const s of list) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'spot' + (s.rank === 1 ? ' first' : '');
    el.title = s.title;
    const rank = document.createElement('b');
    rank.textContent = s.rank;
    el.append(rank, s.label);
    el.addEventListener('mouseenter', () => handlers.enter(s.id));
    el.addEventListener('mouseleave', () => handlers.leave(s.id));
    el.addEventListener('click', () => handlers.click(s.id));
    const overlay = new K.CustomOverlay({
      map,
      position: ll(s),
      content: el,
      xAnchor: 0.5,
      yAnchor: 1.25, // 알약 아래 꼬리 끝이 가게 위치를 가리킨다
      clickable: true,
      zIndex: 100 - s.rank,
    });
    spots.push({ id: s.id, rank: s.rank, el, overlay });
  }
}

/** 표시를 새로 만들지 않고 강조만 바꾼다(마우스가 올라가 있는 동안 표시가 사라지면 안 된다). */
export function markSpots(activeId, lockedId) {
  for (const s of spots) {
    const active = s.id === activeId;
    const locked = s.id === lockedId;
    s.el.classList.toggle('active', active);
    s.el.classList.toggle('locked', locked);
    s.overlay.setZIndex(active ? 300 : locked ? 200 : 100 - s.rank);
  }
}

export function clearSpots() {
  spots.forEach((s) => s.overlay.setMap(null));
  spots = [];
}

/* ───────── 경로 ─────────
   마우스를 올릴 때마다 선을 새로 만들면 긴 경로에서 버벅인다.
   가게마다 한 번만 만들어 두고, 보여 줄 때는 켜고 끄기만 한다.

   여러 사람이 같은 길을 지나는 구간은 선이 포개져 맨 위 한 줄만 보이므로, 사람별 선을 옆으로 비켜 나란히 그린다.
   비키는 폭은 화면에서 일정해야 해서(LANE_GAP px) 확대 정도가 바뀌면 선의 자리를 다시 계산한다. */

const LANE_GAP = 6; // 나란한 선 사이의 간격(px). 선 굵기 5px에 흰 틈 1px
const routeCache = new Map(); // 가게 id → { routes: [{ color, dashed, path }], lines: [[테두리 선, 색 선]], level }
let shownRoutes = null;
let goal = null; // 도착점 표시

/** 지금 확대 정도에서 화면 1px이 몇 m인지. */
function metersPerPixel() {
  const projection = map.getProjection();
  const here = map.getCenter();
  const at = projection.containerPointFromCoords(here);
  const there = projection.coordsFromContainerPoint(new K.Point(at.x + 100, at.y));
  const meters = 111320 * Math.cos((here.getLat() * Math.PI) / 180) * Math.abs(there.getLng() - here.getLng());
  return meters / 100;
}

/** 긴 경로는 점이 수천 개다. 250개쯤으로 솎아도 모양이 같다. */
function thin(path, max = 250) {
  if (path.length <= max) return path;
  const step = Math.ceil(path.length / max);
  const out = path.filter((_, i) => i % step === 0);
  out.push(path[path.length - 1]);
  return out;
}

/** 지금 확대 정도에 맞춰, 겹치는 구간을 비킨 자리로 선을 옮긴다. */
function layRoutes(entry) {
  const spread = spreadRoutes(
    entry.routes.map((r) => r.path),
    metersPerPixel(),
    { gap: LANE_GAP }
  );
  entry.lines.forEach((pair, i) => {
    const path = spread[i].map(([lat, lng]) => new K.LatLng(lat, lng));
    pair.forEach((line) => line.setPath(path));
  });
  entry.level = map.getLevel();
}

/**
 * key 가게의 경로와 도착점을 보여 준다. place는 그 가게의 위치.
 * build는 처음 한 번만 불려 사람 순서대로 [{ color, path, dashed }]를 돌려준다.
 */
export function showRoutes(key, place, build) {
  if (shownRoutes === key) return;
  hideRoutes();
  let entry = routeCache.get(key);
  if (!entry) {
    const routes = build().map((r) => ({ ...r, path: thin(r.path) }));
    // 흰 테두리를 모두 아래에 깔고 색 선을 그 위에 올린다. 나란한 선 사이로는 흰 틈이 보인다.
    const lines = routes.map((r) => [
      new K.Polyline({ strokeWeight: 9, strokeColor: '#ffffff', strokeOpacity: 0.9, zIndex: 1 }),
      new K.Polyline({
        strokeWeight: 5,
        strokeColor: r.color,
        strokeOpacity: 1,
        strokeStyle: r.dashed ? 'shortdash' : 'solid',
        zIndex: 2,
      }),
    ]);
    entry = { routes, lines, level: null };
    routeCache.set(key, entry);
  }
  if (entry.level !== map.getLevel()) layRoutes(entry);
  entry.lines.flat().forEach((line) => line.setMap(map));
  shownRoutes = key;

  const el = document.createElement('div');
  el.className = 'goal';
  el.append(document.createElement('i'), Object.assign(document.createElement('span'), { textContent: '도착' }));
  // 다른 가게 알약(100 이하)보다는 위, 지금 보고 있는 가게의 알약(200 이상)보다는 아래
  goal = new K.CustomOverlay({ map, position: ll(place), content: el, xAnchor: 0.5, yAnchor: 0.5, zIndex: 150 });
}

export function hideRoutes() {
  if (shownRoutes == null) return;
  routeCache.get(shownRoutes)?.lines.flat().forEach((line) => line.setMap(null));
  goal?.setMap(null);
  goal = null;
  shownRoutes = null;
}

/** 추천 결과가 바뀌었을 때: 만들어 둔 선을 모두 버린다. */
export function clearRoutes() {
  hideRoutes();
  for (const entry of routeCache.values()) entry.lines.flat().forEach((line) => line.setMap(null));
  routeCache.clear();
}

/* ───────── 검색 후보 미리 보기 (점선 동그라미와 이름) ───────── */

let preview = null;

export function setPreview({ point, color, number, label }) {
  clearPreview();
  const el = document.createElement('div');
  el.className = 'preview';
  el.style.setProperty('--c', color);
  const num = document.createElement('b');
  num.textContent = number;
  const text = document.createElement('span');
  text.textContent = label;
  el.append(num, text);
  // 동그라미(지름 32px)의 가운데가 그 자리에 오도록 왼쪽 끝에서 16px 지점을 기준으로 삼는다
  preview = new K.CustomOverlay({ map, position: ll(point), content: el, xAnchor: 0, yAnchor: 0.5, zIndex: 350 });
  el.style.marginLeft = '-16px';
  if (!contains(point)) map.panTo(ll(point));
}

export function clearPreview() {
  preview?.setMap(null);
  preview = null;
}

/* ───────── 지도에서 누른 자리에 뜨는 상자 ───────── */

let bubble = null;

/** el의 맨 아래 가운데(점)가 point에 오도록 띄운다. 상자 안을 눌러도 지도 클릭으로 치지 않는다. */
export function showBubble(point, el) {
  hideBubble();
  bubble = new K.CustomOverlay({
    map,
    position: ll(point),
    content: el,
    xAnchor: 0.5,
    yAnchor: 1,
    clickable: true,
    zIndex: 400,
  });
}

export function hideBubble() {
  bubble?.setMap(null);
  bubble = null;
}
