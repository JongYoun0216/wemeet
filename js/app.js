import { CATEGORIES, getConfig, searchPlaces, travelMatrix, geocode, reverseGeocode } from './api.js';
import { haversine, minimaxCenter } from './geo.js';
import * as kmap from './kmap.js';
import { openMorph } from './morph.js';

const COLORS = ['#1c3fd1', '#e8590c', '#2f9e44', '#c2255c', '#7048e8', '#0c8599', '#b08400', '#495057'];
const MAX_FRIENDS = COLORS.length;
const LIST_SHORT = 4; // 순위 목록에 처음 보여 주는 가게 수
const STORE_KEY = 'meet.v1';
const DEFAULT_VIEW = { center: { lat: 35.1766, lng: 126.9095 }, level: 5 }; // 전남대 용봉캠퍼스

// 사람마다 고르는 이동 수단. 경로는 수단별로 다른 API에서 받는다.
const MODES = [
  { id: 'walk', label: '도보' },
  { id: 'transit', label: '대중교통' },
  { id: 'car', label: '자동차' },
];
const modeLabel = (id) => MODES.find((m) => m.id === id)?.label ?? '도보';

// 도보·대중교통 경로 조회는 하루 1,000건까지 무료이고 (사람 수 × 가게 수)만큼 쓴다.
// 그래서 직선거리로 먼저 추린 뒤, 한 번 찾을 때 50건 안쪽만 쓰도록 가게 수를 정한다.
const candidateCount = (people) => Math.max(6, Math.min(12, Math.floor(48 / people)));

const SORTS = [
  {
    id: 'balance',
    label: '균형',
    hint: '가장 오래 걷는 사람의 시간을 줄이면서, 사람 사이의 시간 차이도 함께 봅니다.',
    key: (r) => r.max + 0.5 * r.spread,
  },
  {
    id: 'even',
    label: '차이 작게',
    hint: '모두의 도보 시간이 가장 비슷한 곳부터 보여 줍니다. 전체적으로 조금 멀어질 수 있습니다.',
    // 화면에 보이는 "차이 N분"과 순서가 어긋나지 않게 분 단위로 먼저 비교한다
    key: (r) => (Math.round(r.max / 60) - Math.round(r.min / 60)) * 1e6 + r.max,
  },
  {
    id: 'short',
    label: '평균 짧게',
    hint: '모두의 도보 시간을 더한 값이 가장 작은 곳부터 보여 줍니다. 한 사람이 많이 걸을 수 있습니다.',
    key: (r) => r.mean * 1000 + r.max,
  },
];

const state = {
  friends: [], // { id, name, me, mode, color, point, label }  위치가 정해진 사람만 들어 있다
  category: 'cafe',
  keyword: '', // 가게 이름에 들어갈 말 (선택)
  sort: 'balance',
  rows: [], // 도보 시간이 계산된 가게 (추천 순)
  searched: [], // 검색 당시의 사람들 (rows[].times와 같은 순서)
  hoverId: null, // 마우스가 올라가 있는 가게
  lockedId: null, // 눌러서 고정한 가게
  listAll: false, // 순위 목록을 끝까지 펼쳤는지
  detail: null, // 크게 보기가 열려 있으면 { morph, placeId }
  cardHeight: 0, // 이번 결과에서 카드의 높이. 가게를 바꿔도 카드 자리가 변하지 않게 지킨다
  nearby: 0,
  busy: false,
  hasRestKey: false,
  hasBusKey: false, // 공공데이터포털 키가 있으면 대중교통 시간에 실시간 버스 대기 시간이 들어간다
};
let seq = 0;

const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k.includes('-') || !(k in el)) el.setAttribute(k, v);
    else el[k] = v;
  }
  // 배열 안의 배열(목록 안에서 다시 여러 조각을 만드는 경우)까지 모두 펼친다
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const minutes = (sec) => Math.max(1, Math.round(sec / 60));
const meters = (m) => (m >= 995 ? (m / 1000).toFixed(1) + 'km' : Math.round(m / 10) * 10 + 'm');
const nameOf = (f) => f.name || `${state.friends.indexOf(f) + 1}번`;

/** "나로", "친구 3으로"처럼 이름 뒤에 붙는 조사를 고른다. */
function ro(word) {
  const last = word.trim().slice(-1);
  if (/\d/.test(last)) return '360'.includes(last) ? '으로' : '로'; // 삼, 육, 영(십)만 받침이 ㄹ이 아니다
  const code = last.charCodeAt(0) - 0xac00;
  if (code < 0 || code > 11171) return '(으)로';
  const final = code % 28;
  return final === 0 || final === 8 ? '로' : '으로'; // 받침이 없거나 ㄹ이면 "로"
}

/* ───────── 펼침 상자 ─────────
   상단 바의 알약이나 검색창 아래에 뜨는 상자 하나를 사람, 검색 후보, 업종, 기준이 함께 쓴다. */

let openKey = null;

function closePopover() {
  if (openKey === 'search' && kmap.ready()) kmap.clearPreview();
  openKey = null;
  $('popover').hidden = true;
  $('popover').replaceChildren();
  document.querySelectorAll('[data-pop].open').forEach((p) => p.classList.remove('open'));
}

/** matchWidth: 상자의 폭을 기준이 되는 요소(검색창)의 폭에 맞춘다. */
function openPopover(key, content, { matchWidth = false } = {}) {
  const anchor = document.querySelector(`[data-pop="${key}"]`);
  if (!anchor) return;
  closePopover();
  openKey = key;
  anchor.classList.add('open');
  const pop = $('popover');
  const rect = anchor.getBoundingClientRect();
  pop.style.width = matchWidth ? `${Math.max(300, rect.width)}px` : '';
  pop.replaceChildren(...content);
  pop.hidden = false;
  pop.style.top = `${rect.bottom + 8}px`;
  pop.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 12))}px`;
}

function togglePopover(key, build) {
  if (openKey === key) closePopover();
  else openPopover(key, build());
}

/* ───────── 사람 ───────── */

/** 다음에 추가될 사람의 이름. 처음 넣는 사람은 "나", 그 뒤로는 "친구 1", "친구 2"… */
function nextName() {
  if (!state.friends.some((f) => f.me)) return '나';
  const names = new Set(state.friends.map((f) => f.name));
  let n = 1;
  while (names.has(`친구 ${n}`)) n++;
  return `친구 ${n}`;
}

function nextColor() {
  const used = new Set(state.friends.map((f) => f.color));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[0];
}

const isFull = () => state.friends.length >= MAX_FRIENDS;

/** 출발 위치 한 곳을 넣으면 그 자리에서 사람이 한 명 생긴다. */
function addPerson(point, label, data = {}) {
  if (isFull()) {
    setStatus(`출발 위치는 ${MAX_FRIENDS}곳까지 넣을 수 있습니다.`, true);
    return null;
  }
  const friend = {
    id: ++seq,
    name: data.name ?? nextName(),
    me: data.me ?? !state.friends.some((f) => f.me),
    mode: data.mode ?? 'walk',
    color: nextColor(),
    point,
    label,
  };
  state.friends.push(friend);
  peopleChanged(point);
  return friend;
}

function removeFriend(id) {
  const i = state.friends.findIndex((f) => f.id === id);
  if (i < 0) return;
  const [gone] = state.friends.splice(i, 1);
  if (kmap.ready()) kmap.removePin(gone.id);
  peopleChanged();
}

function setLocation(friend, point, label) {
  friend.point = point;
  friend.label = label;
  peopleChanged(point);
}

/** 사람이나 위치가 바뀌면 이전 추천은 맞지 않으므로 지운다. */
function peopleChanged(point) {
  closePopover();
  if (kmap.ready()) {
    kmap.hideBubble();
    // 위치가 새로 정해졌는데 화면 밖에 있는 사람이 있으면 모두 보이게 맞춘다.
    // (검색 후보를 미리 보느라 지도가 옮겨져 있을 수 있어서, 방금 넣은 사람만 보면 안 된다)
    const points = state.friends.map((f) => f.point);
    if (point && !points.every((p) => kmap.contains(p))) {
      if (points.length > 1) kmap.fit(points, { top: 90, right: 90, bottom: 90, left: 90 });
      else kmap.focus(point);
    }
  }
  clearResults(state.rows.length ? '출발 위치가 바뀌었습니다. 장소 찾기를 다시 눌러 주세요.' : '');
  save();
  renderAll();
}

/** 좌표만 아는 위치(지도에서 누름, 끌어 옮김, 내 위치)에 주소를 찾아 이름으로 붙인다. */
async function labelLater(friend, point) {
  try {
    const label = await reverseGeocode(point);
    // 그 사이에 다른 곳으로 옮겼다면 덮어쓰지 않는다
    if (label && friend.point === point) {
      friend.label = label;
      save();
      renderPeople();
    }
  } catch {
    /* 이름을 못 붙여도 위치는 정해졌다 */
  }
}

function syncPins() {
  if (!kmap.ready()) return;
  state.friends.forEach((f, i) => {
    kmap.setPin(f.id, { point: f.point, color: f.color, number: i + 1, name: nameOf(f) }, (p) => {
      setLocation(f, p, '지도에서 정한 위치');
      labelLater(f, p);
    });
  });
}

/** 추가 칸의 색과 안내 글을 다음에 들어올 사람에 맞춘다. */
function renderAdder() {
  const name = nextName();
  document.querySelector('.add-field').style.setProperty('--c', nextColor());
  $('place-search').placeholder = isFull()
    ? `${MAX_FRIENDS}곳까지 넣을 수 있습니다`
    : '주소·역·건물 이름 검색';
  $('place-search').title = `고르면 ${name}${ro(name)} 추가됩니다`;
}

/** 상단 바 첫 줄: 사람마다 알약 하나. 왼쪽을 누르면 고치는 상자, ×는 바로 빼기. */
function renderPeople() {
  renderAdder();
  if (!state.friends.length) {
    $('people').replaceChildren(h('span', { class: 'people-empty' }, '아직 출발 위치가 없습니다'));
    return;
  }
  $('people').replaceChildren(
    ...state.friends.map((f, i) => {
      const key = `friend-${f.id}`;
      return h(
        'span',
        { class: 'person', style: `--c:${f.color}` },
        h(
          'button',
          {
            class: 'person-main' + (openKey === key ? ' open' : ''),
            type: 'button',
            'data-pop': key,
            'aria-haspopup': 'true',
            title: `${nameOf(f)} · ${modeLabel(f.mode)} · ${f.label}`, // 알약이 줄어 글자가 가려져도 올리면 보인다
            onclick: () => togglePopover(key, () => friendEditor(f)),
          },
          h('span', { class: 'badge' }, String(i + 1)),
          h('span', { class: 'who' }, nameOf(f), f.mode !== 'walk' && h('em', {}, modeLabel(f.mode))),
          h('span', { class: 'where' }, f.label)
        ),
        h(
          'button',
          { class: 'person-x', type: 'button', title: '빼기', 'aria-label': `${nameOf(f)} 빼기`, onclick: () => removeFriend(f.id) },
          '×'
        )
      );
    })
  );
  fitPeople();
}

const WHERE_MIN = 36; // 위치 글자를 이보다 좁게 줄여야 한다면(두세 글자도 안 보이면) 차라리 뺀다

// 자리가 모자랄 때 사람 알약에서 덜어 내는 순서. 위치를 조금이라도 보여 주는 쪽을 먼저 지킨다.
const FIT_STEPS = [
  [], // 전부: 이름, 수단, 위치, ×
  ['nox'], // ×를 뺀다 (빼기는 알약을 누르면 나오는 상자에도 있다)
  ['nox', 'tight'], // 위치도 뺀다: 이름과 수단
  ['nox', 'tight', 'slim'], // 수단 글자도 뺀다: 이름만
  ['nox', 'tight', 'slim', 'tiny'], // 번호 동그라미만
];

/**
 * 추가 칸은 폭이 고정이라, 사람이 늘어 자리가 모자라면 사람 알약 쪽을 줄인다.
 * 위치가 보이는 단계에서는 먼저 위치 글자를 남는 자리만큼 줄여 보고(모두에게 같은 상한, 넘는 부분은 …),
 * 두세 글자도 안 남을 만큼 좁으면 다음 단계로 넘어간다.
 */
function fitPeople() {
  const box = $('people');
  const overflows = () => box.scrollWidth > box.clientWidth + 1;
  for (const step of FIT_STEPS) {
    box.classList.remove('nox', 'tight', 'slim', 'tiny');
    box.style.removeProperty('--where');
    box.classList.add(...step);
    if (!overflows()) return;
    if (step.includes('tight')) continue;

    // 위치 글자들의 폭 합을 넘친 만큼 줄여야 한다. 상한 cap을 줬을 때의 합이 그 안에 드는 가장 큰 cap을 찾는다.
    const widths = [...box.querySelectorAll('.where')].map((el) => el.offsetWidth);
    const target = widths.reduce((sum, w) => sum + w, 0) - (box.scrollWidth - box.clientWidth) - 2;
    let low = 0;
    let high = Math.max(0, ...widths);
    while (high - low > 1) {
      const cap = (low + high) / 2;
      if (widths.reduce((sum, w) => sum + Math.min(w, cap), 0) <= target) low = cap;
      else high = cap;
    }
    if (low < WHERE_MIN) continue;
    box.style.setProperty('--where', `${Math.floor(low)}px`);
    if (!overflows()) return;
  }
}

/** 사람 알약을 눌렀을 때 뜨는 상자: 이름 바꾸기, 위치 바꾸기, 빼기 */
function friendEditor(f) {
  const suggest = h('ul', { class: 'suggest', hidden: true });
  const input = h('input', {
    class: 'field',
    type: 'text',
    placeholder: '다른 곳으로 바꾸려면 검색하고 Enter',
    autocomplete: 'off',
    'aria-label': `${nameOf(f)} 출발 위치 바꾸기`,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.isComposing) runChangeSearch(f, input, suggest);
    },
  });

  return [
    h(
      'div',
      { class: 'pop-head', style: `--c:${f.color}` },
      h('span', { class: 'badge' }, String(state.friends.indexOf(f) + 1)),
      h('input', {
        class: 'name-input',
        type: 'text',
        value: f.name,
        maxLength: 12,
        'aria-label': '이름',
        oninput: (e) => {
          f.name = e.target.value;
          save();
          renderPeople();
          syncPins();
          show(true);
        },
      })
    ),
    h('p', { class: 'where-now', style: `--c:${f.color}` }, h('span', { class: 'dot' }), f.label),
    h(
      'div',
      { class: 'modes', role: 'radiogroup', 'aria-label': '이동 수단' },
      MODES.map((m) =>
        h(
          'button',
          {
            class: 'mode',
            type: 'button',
            role: 'radio',
            'aria-checked': String(f.mode === m.id),
            onclick: () => {
              if (f.mode === m.id) return;
              f.mode = m.id;
              peopleChanged();
            },
          },
          m.label
        )
      )
    ),
    input,
    suggest,
    h('p', { class: 'pop-hint' }, '지도의 동그라미를 끌어서 옮길 수도 있습니다.'),
    h(
      'div',
      { class: 'tools' },
      state.friends.some((x) => x.mode !== f.mode) &&
        h(
          'button',
          {
            class: 'tool',
            type: 'button',
            onclick: () => {
              state.friends.forEach((x) => (x.mode = f.mode));
              peopleChanged();
            },
          },
          `모두 ${modeLabel(f.mode)}${ro(modeLabel(f.mode))}`
        ),
      h('button', { class: 'tool danger', type: 'button', onclick: () => removeFriend(f.id) }, '빼기')
    ),
  ];
}

async function runChangeSearch(friend, input, suggest) {
  const q = input.value.trim();
  if (!q) return;
  suggest.hidden = false;
  suggest.replaceChildren(h('li', { class: 'none' }, '찾는 중…'));
  try {
    const found = await geocode(q, searchNear());
    if (!found.length) {
      suggest.replaceChildren(h('li', { class: 'none' }, '찾지 못했습니다. 다른 말로 써 보세요.'));
      return;
    }
    suggest.replaceChildren(
      ...found.map((r) =>
        h(
          'li',
          {},
          h(
            'button',
            { type: 'button', onclick: () => setLocation(friend, { lat: r.lat, lng: r.lng }, r.main) },
            h('strong', {}, r.main),
            r.sub && h('span', {}, r.sub)
          )
        )
      )
    );
  } catch (e) {
    suggest.replaceChildren(h('li', { class: 'none' }, e.message));
  }
}

/**
 * 검색 결과를 어디에 가까운 순으로 볼지. 지도가 있으면 지금 보는 곳, 없으면 이미 넣은 사람들의 가운데,
 * 아무것도 없으면 처음 화면의 자리. 이것이 없으면 "광주역"이 경기도 광주에서 먼저 찾아진다.
 */
function searchNear() {
  if (kmap.ready()) return kmap.center();
  if (state.friends.length) {
    return {
      lat: state.friends.reduce((sum, f) => sum + f.point.lat, 0) / state.friends.length,
      lng: state.friends.reduce((sum, f) => sum + f.point.lng, 0) / state.friends.length,
    };
  }
  return DEFAULT_VIEW.center;
}

/* ───────── 출발 위치 검색창 ─────────
   글자를 치면 후보가 바로 뜨고, 고르면 그 자리에서 사람이 추가된다. */

const search = { results: [], active: 0, token: 0, timer: null };

function onSearchInput() {
  const q = $('place-search').value.trim();
  clearTimeout(search.timer);
  search.token++; // 지금 날아가 있는 검색 결과는 버린다
  if (q.length < 2) {
    search.results = [];
    if (openKey === 'search') closePopover();
    return;
  }
  search.timer = setTimeout(() => liveSearch(q), 150); // 검색 자체는 0.1초 안팎이라, 글자를 멈춘 뒤 기다리는 시간을 짧게 둔다
}

async function liveSearch(q) {
  const token = ++search.token;
  if (!search.results.length) renderSuggest('찾는 중…');
  try {
    const found = await geocode(q, searchNear());
    if (token !== search.token) return;
    search.results = found.slice(0, 6); // 목록이 지도를 너무 가리지 않게 여섯 곳까지만
    search.active = 0;
    renderSuggest(found.length ? '' : '찾지 못했습니다. 다른 말로 써 보거나 지도에서 그 자리를 눌러 주세요.');
  } catch (e) {
    if (token !== search.token) return;
    search.results = [];
    renderSuggest(e.message);
  }
}

function renderSuggest(note = '') {
  const name = nextName();
  let content;
  if (note) content = [h('p', { class: 'sug-note' }, note)];
  else if (isFull())
    content = [h('p', { class: 'sug-note' }, `출발 위치는 ${MAX_FRIENDS}곳까지 넣을 수 있습니다. 먼저 한 곳을 빼 주세요.`)];
  else
    content = [
      h('p', { class: 'sug-head' }, `고르면 ${name}${ro(name)} 바로 추가됩니다`),
      ...search.results.map((r, i) =>
        h(
          'button',
          {
            class: 'sug',
            type: 'button',
            onmouseenter: () => {
              if (search.active === i) return;
              search.active = i;
              markSuggest();
            },
            onclick: () => chooseSuggestion(r),
          },
          h('span', { class: 'what' }, h('strong', {}, r.main), r.sub && h('span', {}, r.sub)),
          h('kbd', {}, 'Enter')
        )
      ),
    ];
  openPopover('search', content, { matchWidth: true });
  markSuggest();
}

/** 고른 줄을 강조하고, 그 자리를 지도에 점선 동그라미로 미리 보여 준다. */
function markSuggest() {
  const items = document.querySelectorAll('#popover .sug');
  items.forEach((el, i) => {
    el.classList.toggle('active', i === search.active);
    el.querySelector('kbd').hidden = i !== search.active;
  });
  if (!kmap.ready()) return;
  const r = items.length ? search.results[search.active] : null;
  if (!r) return kmap.clearPreview();
  kmap.setPreview({
    point: { lat: r.lat, lng: r.lng },
    color: nextColor(),
    number: state.friends.length + 1,
    label: r.main,
  });
}

function chooseSuggestion(r) {
  const input = $('place-search');
  if (!addPerson({ lat: r.lat, lng: r.lng }, r.main)) return;
  input.value = '';
  search.results = [];
  search.token++;
  input.focus(); // 이어서 다음 사람을 바로 넣을 수 있게
}

function onSearchKey(e) {
  if (e.isComposing) return; // 한글을 조합하는 중의 Enter는 글자를 확정하는 것이다
  const n = search.results.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!n || openKey !== 'search') return;
    e.preventDefault();
    search.active = (search.active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    markSuggest();
    document.querySelector('#popover .sug.active')?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    const q = $('place-search').value.trim();
    if (n && openKey === 'search' && !isFull()) chooseSuggestion(search.results[search.active]);
    else if (q.length >= 2) {
      clearTimeout(search.timer);
      liveSearch(q);
    }
  }
}

/* ───────── 지도를 눌러 추가 ───────── */

let bubbleToken = 0;

function openBubble(point) {
  const token = ++bubbleToken;
  const name = nextName();
  const full = isFull();
  const title = h('strong', {}, '주소를 확인하는 중…');
  let label = '';
  const el = h(
    'div',
    { class: 'bubble', style: `--c:${nextColor()}` },
    h(
      'div',
      { class: 'bubble-card' },
      h('div', {}, h('small', {}, '누른 자리'), title),
      h(
        'div',
        { class: 'bubble-actions' },
        h(
          'button',
          {
            class: 'bubble-add',
            type: 'button',
            disabled: full,
            onclick: () => {
              const friend = addPerson(point, label || '지도에서 정한 위치');
              if (friend && !label) labelLater(friend, point);
            },
          },
          full ? `${MAX_FRIENDS}곳까지 넣을 수 있습니다` : `${name}${ro(name)} 추가`
        ),
        h('button', { class: 'bubble-cancel', type: 'button', onclick: () => kmap.hideBubble() }, '취소')
      )
    ),
    h('div', { class: 'bubble-tail' }),
    h('div', { class: 'bubble-dot' })
  );
  kmap.showBubble(point, el);
  reverseGeocode(point)
    .then((found) => {
      if (token !== bubbleToken) return;
      label = found;
      title.textContent = found || '주소를 찾지 못한 자리';
    })
    .catch(() => {
      if (token === bubbleToken) title.textContent = '주소를 찾지 못한 자리';
    });
}

function onMapClick(point) {
  // 고정해 둔 가게가 있으면, 빈 곳을 누른 것은 먼저 그 고정을 푼다는 뜻이다
  if (state.lockedId) {
    state.lockedId = null;
    show();
    return;
  }
  openBubble(point);
}

/* ───────── 내 위치 ───────── */

function useMyLocation() {
  const button = $('locate');
  const text = button.querySelector('span');
  button.disabled = true;
  text.textContent = '확인 중…';
  const done = () => {
    button.disabled = false;
    text.textContent = '내 위치';
  };
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      done();
      const point = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      // "나"가 이미 있으면 그 사람을 옮기고, 없으면 "나"를 새로 넣는다
      let me = state.friends.find((f) => f.me);
      if (me) setLocation(me, point, '현재 위치');
      else me = addPerson(point, '현재 위치', { name: '나', me: true });
      if (!me) return;
      if (kmap.ready()) kmap.focus(point, 4);
      labelLater(me, point);
    },
    () => {
      done();
      setStatus('현재 위치를 가져오지 못했습니다. 브라우저의 위치 권한을 확인해 주세요.', true);
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
}

/** 사람이 두 명이 되기 전까지, 무엇을 하면 되는지 지도 위에 알려 준다. */
function renderTip() {
  const tip = $('map-tip');
  const n = state.friends.length;
  tip.hidden = !kmap.ready() || n >= 2;
  tip.textContent = n
    ? '한 곳 더 추가하면 장소를 찾을 수 있습니다'
    : '위에서 검색하거나 지도를 눌러 출발 위치를 추가하세요';
}

/* ───────── 업종, 기준 (상단 바 둘째 줄) ───────── */

function renderFilters() {
  const cat = CATEGORIES.find((c) => c.id === state.category);
  const sort = SORTS.find((s) => s.id === state.sort);
  $('cat-pill').replaceChildren(h('em', {}, '업종'), cat.label);
  $('sort-pill').replaceChildren(h('em', {}, '기준'), sort.label);
}

function categoryMenu() {
  return [
    h('p', { class: 'pop-title' }, '어떤 가게에서 만날까요'),
    h(
      'div',
      { class: 'chips', role: 'radiogroup', 'aria-label': '업종' },
      CATEGORIES.map((c) =>
        h(
          'button',
          {
            class: 'chip',
            type: 'button',
            role: 'radio',
            'aria-checked': String(state.category === c.id),
            onclick: () => {
              const changed = state.category !== c.id;
              state.category = c.id;
              save();
              closePopover();
              renderFilters();
              if (changed && state.rows.length) find();
            },
          },
          c.label
        )
      )
    ),
  ];
}

function sortMenu() {
  return [
    h('p', { class: 'pop-title' }, '무엇을 기준으로 추천할까요'),
    h(
      'div',
      { class: 'options', role: 'radiogroup', 'aria-label': '추천 기준' },
      SORTS.map((s) =>
        h(
          'button',
          {
            class: 'option',
            type: 'button',
            role: 'radio',
            'aria-checked': String(state.sort === s.id),
            onclick: () => {
              state.sort = s.id;
              save();
              closePopover();
              renderFilters();
              if (state.rows.length) {
                sortRows();
                state.hoverId = null;
                state.lockedId = state.rows[0].place.id;
                renderSpots();
                show(true);
              }
            },
          },
          h('strong', {}, s.label),
          h('span', {}, s.hint)
        )
      )
    ),
  ];
}

/* ───────── 찾기 ───────── */

/** 지도 아래 알림. action({ label, run })을 주면 알림 안에 버튼이 붙고, 누르면 알림이 사라진 뒤 run이 돈다. */
function setStatus(text, isError = false, action = null) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  if (!action) return;
  const run = () => {
    setStatus('');
    action.run();
  };
  el.append(h('button', { type: 'button', onclick: run }, action.label));
}

function renderFindButton() {
  $('find').disabled = state.busy || state.friends.length < 2 || !state.hasRestKey;
  $('find').textContent = state.busy ? '찾는 중…' : '장소 찾기';
}

let findRun = 0; // 결과를 지울 때마다 올라간다. 그 전에 시작한 찾기는 끝나도 화면에 반영하지 않는다

function clearResults(message = '') {
  findRun++;
  state.rows = [];
  state.searched = [];
  state.hoverId = null;
  state.lockedId = null;
  state.detail?.morph.destroy(); // 크게 보기가 열려 있었다면 함께 닫는다
  state.cardHeight = 0;
  shownKey = '';
  if (kmap.ready()) {
    kmap.clearRoutes();
    kmap.clearSpots();
  }
  $('card').style.minHeight = '';
  $('side').hidden = true;
  setStatus(message);
}

function sortRows() {
  const key = SORTS.find((s) => s.id === state.sort).key;
  state.rows.sort((a, b) => key(a) - key(b));
}

/**
 * 도보 시간을 실제로 조회할 가게를 직선거리로 먼저 고른다.
 * 세 가지 추천 기준 어느 쪽으로 바꿔도 좋은 후보가 빠지지 않게, 기준마다 앞 순위를 번갈아 담는다.
 */
function pickCandidates(places, points, count) {
  const scored = places.map((place) => {
    const d = points.map((q) => haversine(q, place));
    const max = Math.max(...d);
    const min = Math.min(...d);
    return { place, max, min, spread: max - min, mean: d.reduce((s, v) => s + v, 0) / d.length };
  });
  const by = (key) => [...scored].sort((a, b) => key(a) - key(b));
  const orders = [
    by((r) => r.max + 0.5 * r.spread),
    by((r) => r.max + 0.5 * r.spread), // 기본 기준에 두 배의 자리를 준다
    by((r) => r.mean),
    by((r) => r.spread + 0.2 * r.max),
  ];
  const picked = new Map();
  for (let i = 0; picked.size < Math.min(count, scored.length) && i < scored.length; i++) {
    for (const order of orders) {
      if (picked.size >= count) break;
      picked.set(order[i].place.id, order[i].place);
    }
  }
  return [...picked.values()];
}

async function find() {
  const placed = [...state.friends];
  if (placed.length < 2 || state.busy) return;
  const cat = CATEGORIES.find((c) => c.id === state.category);
  const noun = cat.noun ?? cat.label; // "전체"는 문장에서 "가게"라고 부른다
  const keyword = state.keyword;

  closePopover();
  if (kmap.ready()) kmap.hideBubble();
  clearResults();
  const run = findRun;
  const stale = () => run !== findRun; // 기다리는 사이에 사람이 바뀌었거나 처음으로 돌아갔다
  state.busy = true;
  renderFindButton();

  try {
    const points = placed.map((f) => f.point);
    const center = minimaxCenter(points);
    const reach = Math.max(...points.map((p) => haversine(center, p)));

    // 가운데 점에서 가까운 순으로 최대 45곳을 받는다. 하나도 없으면 범위를 넓혀 한 번 더 찾는다.
    let radius = Math.min(5000, Math.max(1000, reach * 1.2));
    setStatus(`가운데 지점 근처의 ${noun}을(를) 찾는 중…`);
    let found = await searchPlaces({ center, radius, categoryId: cat.id, keyword });
    if (stale()) return;
    if (!found.places.length && radius < 10000) {
      radius = Math.min(10000, radius * 2.5);
      found = await searchPlaces({ center, radius, categoryId: cat.id, keyword });
      if (stale()) return;
    }
    if (!found.places.length) {
      setStatus(
        keyword
          ? `가운데 지점 ${meters(radius)} 안에서 "${keyword}"(으)로 ${noun}을(를) 찾지 못했습니다.`
          : `가운데 지점 ${meters(radius)} 안에서 ${noun}을(를) 찾지 못했습니다.`,
        true
      );
      return;
    }

    const candidates = pickCandidates(found.places, points, candidateCount(points.length));
    setStatus(`${candidates.length}곳까지 가는 데 걸리는 시간을 조회하는 중…`);
    const matrix = await travelMatrix(
      placed.map((f) => ({ ...f.point, mode: f.mode })),
      candidates
    );
    showUsage(matrix.usage); // 조회는 이미 했으니 건수는 버리는 결과여도 반영한다
    if (stale()) return;

    const rows = [];
    candidates.forEach((place, j) => {
      const column = readColumn(matrix, j, points.length);
      if (column) rows.push({ place, ...column }); // 갈 길이 없거나 조회하지 못한 곳은 뺀다
    });
    if (!rows.length) {
      setStatus(matrix.error || '찾은 가게까지 가는 길을 조회하지 못했습니다.', true);
      return;
    }

    state.rows = rows;
    state.searched = placed;
    state.nearby = found.places.length;
    sortRows();
    setStatus(
      matrix.error ||
        `근처 ${noun} ${found.places.length}곳 가운데 ${rows.length}곳을 비교했습니다. 표시에 마우스를 올려 보세요.`,
      !!matrix.error
    );

    // 1위는 바로 보여 준다. 카드의 ×나 지도의 빈 곳을 누르면 닫힌다.
    state.lockedId = state.rows[0].place.id;
    state.listAll = false;
    renderSpots();
    show(true);
    if (kmap.ready()) {
      // 카드가 가리는 쪽(넓으면 왼쪽, 휴대폰 폭이면 아래쪽)은 여백을 넓게 준다
      const w = window.innerWidth;
      const pad =
        w > 720
          ? { left: 370 }
          : w > 520
            ? { top: 50, right: 40, bottom: 60, left: 180 } // 좁은 창에서 카드 폭을 다 비우면 지도가 너무 멀어진다
            : { bottom: 260 };
      kmap.fit([...rows.slice(0, 6).map((r) => r.place), ...points], pad);
    }
  } catch (e) {
    console.error(e);
    if (!stale()) setStatus(e.message || '가게 정보를 가져오지 못했습니다. 잠시 뒤에 다시 눌러 주세요.', true);
  } finally {
    state.busy = false;
    renderFindButton();
  }
}

/**
 * 조회 결과에서 j번째 가게의 몫을 읽는다. 한 사람이라도 갈 길이 없으면 null.
 * times(초), dists(m), paths(선), notes(대중교통 노선), lives(실시간 반영 여부),
 * walked(그 수단의 경로가 없어 걸어가는 것으로 본 사람), details(대중교통의 단계별 경로와 실시간 도착 목록)
 */
function readColumn(matrix, j, people) {
  const each = (field) => Array.from({ length: people }, (_, i) => matrix[field][i][j]);
  const times = each('durations');
  if (times.some((t) => t == null)) return null;
  const max = Math.max(...times);
  const min = Math.min(...times);
  return {
    times,
    dists: each('distances'),
    paths: each('paths'),
    notes: each('notes'),
    lives: each('lives').map((v) => v === true),
    walked: each('fallbacks').map((v) => v === 'walk'),
    details: each('details'),
    max,
    min,
    spread: max - min,
    mean: times.reduce((sum, t) => sum + t, 0) / times.length,
  };
}

/* ───────── 결과: 지도 위 표시와 왼쪽 카드·목록 ───────── */

// 지도의 표시와 목록의 줄이 똑같이 반응한다: 올리면 미리 보고, 누르면 고정한다.
let showQueued = false;
function showSoon() {
  if (showQueued) return;
  showQueued = true;
  requestAnimationFrame(() => {
    showQueued = false;
    show();
  });
}

// 마우스가 한 줄에서 옆 줄로 가면 "떼기"와 "올리기"가 연달아 온다. 두 번 그리지 않고 한 프레임에 한 번만 그린다.
const pointer = {
  enter: (id) => {
    state.hoverId = id;
    showSoon();
  },
  leave: (id) => {
    if (state.hoverId !== id) return;
    state.hoverId = null;
    showSoon();
  },
  // 고정해야 카드 안의 링크를 누르러 갈 수 있다.
  click: (id) => {
    state.lockedId = state.lockedId === id ? null : id;
    show();
  },
};

/** 결과가 새로 나오거나 순서가 바뀌었을 때: 지도 표시와 순위 목록을 다시 만든다. */
function renderSpots() {
  renderList();
  if (!kmap.ready()) return;
  kmap.setSpots(
    state.rows.map((r, i) => ({
      id: r.place.id,
      lat: r.place.lat,
      lng: r.place.lng,
      rank: i + 1,
      label: `${minutes(r.max)}분`,
      title: r.place.name,
    })),
    pointer
  );
}

/** 카드 아래의 순위 목록. 마우스가 올라가 있는 줄이 사라지지 않도록, 올릴 때는 다시 만들지 않고 강조만 바꾼다. */
function renderList() {
  const shown = state.listAll ? state.rows : state.rows.slice(0, LIST_SHORT);
  const rest = state.rows.length - shown.length;
  const toggle = (all, text) =>
    h(
      'button',
      {
        class: 'more',
        type: 'button',
        onclick: () => {
          state.listAll = all;
          renderList();
          show();
        },
      },
      text
    );
  const parts = [
    h('div', { class: 'list-head' }, '추천 순위', h('span', {}, `${state.rows.length}곳`)),
    ...shown.map((r, i) =>
      h(
        'button',
        {
          class: 'item',
          type: 'button',
          'data-id': r.place.id,
          onmouseenter: () => pointer.enter(r.place.id),
          onmouseleave: () => pointer.leave(r.place.id),
          onclick: () => pointer.click(r.place.id),
        },
        h('span', { class: 'num' }, String(i + 1)),
        h('span', { class: 'what' }, h('strong', {}, r.place.name), h('span', {}, r.place.kind)),
        h(
          'span',
          { class: 'time' },
          h('b', {}, `${minutes(r.max)}분`),
          h('span', {}, `차이 ${minutes(r.max) - minutes(r.min)}분`)
        )
      )
    ),
    rest > 0 && toggle(true, `나머지 ${rest}곳 보기`),
    state.listAll && state.rows.length > LIST_SHORT && toggle(false, '접기'),
  ];
  $('list').replaceChildren(...parts.filter(Boolean)); // 조건이 거짓인 자리는 뺀다
}

let shownKey = ''; // 지금 카드에 그려져 있는 것 (가게 id와 고정 여부)

/**
 * 마우스가 올라간 가게(없으면 고정한 가게)의 정보 카드와 사람별 도보 경로를 보여 준다.
 * 같은 가게를 다시 보여 달라는 요청이면 강조만 맞추고 카드와 경로는 건드리지 않는다. force면 무조건 다시 그린다.
 */
function show(force = false) {
  const id = state.hoverId ?? state.lockedId;
  const index = state.rows.findIndex((r) => r.place.id === id);
  const row = index < 0 ? null : state.rows[index];
  $('side').hidden = !state.rows.length;
  for (const item of document.querySelectorAll('#list .item')) {
    item.classList.toggle('active', item.dataset.id === String(state.hoverId));
    item.classList.toggle('locked', item.dataset.id === String(state.lockedId));
  }
  if (kmap.ready()) kmap.markSpots(state.hoverId, state.lockedId);

  const key = row ? `${row.place.id}|${row.place.id === state.lockedId}` : 'none';
  if (key === shownKey && !force) return;
  shownKey = key;
  renderCard(row, index + 1);
  if (!kmap.ready()) return;
  if (!row) return kmap.hideRoutes();
  kmap.showRoutes(row.place.id, row.place, () =>
    state.searched.map((f, k) => {
      const path = row.paths[k];
      return path && path.length > 1
        ? { color: f.color, path }
        : { color: f.color, dashed: true, path: [[f.point.lat, f.point.lng], [row.place.lat, row.place.lng]] };
    })
  );
}

function renderCard(row, rank) {
  const card = $('card');
  card.hidden = !state.rows.length;
  card.classList.toggle('idle', !row);
  if (!row) {
    // 카드를 없애면 아래 목록이 통째로 올라가 마우스 밑의 줄이 바뀐다. 같은 높이의 빈 카드를 남긴다.
    card.classList.remove('locked');
    card.replaceChildren('가게에 마우스를 올리면 걸리는 시간과 경로가 여기에 나옵니다.');
    return;
  }
  const locked = row.place.id === state.lockedId;
  card.classList.toggle('locked', locked);

  const scale = Math.max(...state.rows.map((r) => r.max));
  const sub = [row.place.kind, row.place.address].filter(Boolean).join(' · ');
  // 조건에 따라 빠지는 조각(false)이 글자로 찍히지 않게 걸러서 넣는다
  const parts = [
    h(
      'div',
      { class: 'card-top' },
      h('span', { class: 'rank' }, String(rank)),
      h('div', { class: 'card-name' }, h('strong', { title: row.place.name }, row.place.name), h('span', { title: sub }, sub)),
      locked &&
        h(
          'button',
          {
            class: 'close',
            type: 'button',
            'aria-label': '닫기',
            onclick: () => {
              state.lockedId = null;
              show();
            },
          },
          '×'
        )
    ),
    h(
      'div',
      { class: 'stats' },
      h('div', {}, h('b', {}, `${minutes(row.max)}분`), h('span', {}, '가장 오래')),
      h('div', {}, h('b', {}, `${minutes(row.max) - minutes(row.min)}분`), h('span', {}, '차이')),
      h('div', {}, h('b', {}, `${minutes(row.mean)}분`), h('span', {}, '평균'))
    ),
    h(
      'div',
      { class: 'bars' },
      state.searched.flatMap((f, k) => [
        h('span', { class: 'who' }, nameOf(f)),
        h(
          'span',
          { class: 'track' },
          h('span', { class: 'fill', style: `--c:${f.color};width:${Math.max(4, (row.times[k] / scale) * 100)}%` })
        ),
        h('span', { class: 'min' }, `${minutes(row.times[k])}분 · ${meters(row.dists[k])}`),
      ])
    ),
    // 걷지 않는 사람이 있으면 사람마다 한 줄씩, 무엇을 타고 가는지 적는다.
    // 가게가 바뀌어도 줄 수가 같아야 카드 높이가 변하지 않으므로 길면 한 줄로 자른다.
    state.searched.some((f) => f.mode !== 'walk') &&
      h(
        'div',
        { class: 'rides' },
        state.searched
          .filter((f) => f.mode !== 'walk')
          .map((f) => {
            const k = state.searched.indexOf(f);
            const how = row.walked[k]
              ? `${modeLabel(f.mode)} 경로가 없어 걸어갑니다`
              : f.mode === 'transit'
                ? row.notes[k] || '대중교통'
                : '자동차로 이동';
            // 실시간 키가 있는데 반영이 안 된 경우(운행이 끝났거나 도착 예정 정보가 없을 때)는 그렇다고 적는다
            const tag =
              f.mode !== 'transit' || row.walked[k] || !state.hasBusKey
                ? null
                : row.lives[k]
                  ? h('i', { class: 'live' }, '실시간')
                  : h('i', { class: 'live off' }, '실시간 정보 없음');
            return h('p', { title: how }, h('b', {}, nameOf(f)), tag, how);
          })
      ),
    h(
      'div',
      { class: 'card-foot' },
      locked
        ? h(
            'a',
            {
              href:
                row.place.url ||
                `https://map.kakao.com/link/map/${encodeURIComponent(row.place.name)},${row.place.lat},${row.place.lng}`,
              target: '_blank',
              rel: 'noopener',
            },
            '카카오맵에서 보기'
          )
        : h('span', {}, '누르면 고정되고 링크가 열립니다'),
      locked &&
        h(
          'button',
          { class: 'expand', type: 'button', onclick: () => openDetail(row.place.id) },
          icon('<path d="M9 3H3v6M15 21h6v-6M3 3l7 7M21 21l-7-7"/>'),
          '크게 보기'
        )
    )
  ];
  card.replaceChildren(...parts.filter(Boolean));
  // 첫 카드의 높이를 이번 결과 내내 지킨다
  if (!state.cardHeight) {
    state.cardHeight = card.offsetHeight;
    card.style.minHeight = `${state.cardHeight}px`;
  }
}

/* ───────── 크게 보기 ─────────
   작은 카드가 지도 가운데의 큰 카드로 커지고, 사람마다 가는 길과 실시간 버스 정보를 자세히 보여 준다. */

function icon(paths) {
  const el = h('span', { class: 'ico', 'aria-hidden': 'true' });
  el.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  return el;
}

function openDetail(placeId) {
  const row = state.rows.find((r) => r.place.id === placeId);
  if (!row || state.detail) return;
  closePopover();
  state.hoverId = null;
  state.lockedId = placeId;
  show(true);
  const morph = openMorph({
    host: document.querySelector('.map-wrap'),
    source: $('card'),
    sourceTitle: '.card-name strong',
    label: `${row.place.name}까지 가는 길`,
    build: () => detailContent(row),
    onClosed: () => {
      state.detail = null;
      document.querySelector('#card .expand')?.focus({ preventScroll: true });
    },
  });
  state.detail = { morph, placeId };
}

// 버스 종류별 꼬리표 색 (간선 파랑, 지선·마을 초록, 급행·광역 빨강이라는 흔한 구분을 따른다)
function kindColor(kind) {
  if (/간선/.test(kind)) return '#3b5bdb';
  if (/지선|마을|순환/.test(kind)) return '#2f9e44';
  if (/급행|직행|광역|좌석|공항/.test(kind)) return '#c92a2a';
  return '#5b616e';
}

const BUS_ICON = '<rect x="5" y="4" width="14" height="13" rx="3"/><path d="M5 11h14M8.5 20v-3M15.5 20v-3"/>';

/** 타임라인의 한 마디. mark: 'bus'(타는 정류장) | 'dot'(출발·내리는 곳·도착) | 'move'(걷거나 차로 가는 구간) */
function tlNode(mark, title, ...body) {
  return h(
    'li',
    { class: `tl-${mark}` },
    mark === 'bus' ? h('span', { class: 'tl-mark' }, icon(BUS_ICON)) : mark === 'dot' ? h('span', { class: 'tl-mark' }) : null,
    title && h('div', { class: 'tl-title' }, title),
    body
  );
}

/** 타는 정류장 아래에 붙는 실시간 정보: 그 정류장에 곧 오는 차 */
function liveList(d) {
  const live = d.live;
  if (!live) return null; // 실시간 키가 없으면 보여 줄 것이 없다
  if (!live.arrivals.length) {
    return h('p', { class: 'tl-live off' }, '지금은 도착 예정 정보가 없습니다. 운행 시간이 아니거나 아직 출발하지 않은 차일 수 있습니다.');
  }
  return h(
    'div',
    { class: 'tl-live' + (live.ok ? '' : ' off') },
    h('b', {}, h('i', { class: 'live' + (live.ok ? '' : ' off') }, live.ok ? '실시간' : '탈 수 있는 차 없음'), '곧 오는 차'),
    h(
      'ul',
      {},
      live.arrivals.map((x) =>
        h(
          'li',
          { class: live.ok && x.route === live.bus && x.seconds >= (d.walkIn || 0) ? 'pick' : '' },
          h('strong', {}, x.route),
          x.seconds < 60 ? '곧 도착' : `${minutes(x.seconds)}분 뒤`,
          x.left ? h('span', {}, `${x.left}정류장 전`) : null
        )
      )
    ),
    !live.ok && h('p', {}, '정류장까지 걸어가는 동안 떠나는 차만 확인됩니다.')
  );
}

/** 한 사람의 칸: 위에 시간과 요약, 아래에 정류장 중심의 타임라인 */
function personCard(f, row, k) {
  const d = f.mode === 'transit' && !row.walked[k] ? row.details[k] : null;
  const mode = row.walked[k] ? '도보' : modeLabel(f.mode);
  const facts = [];
  const nodes = [tlNode('dot', '출발', h('p', { class: 'tl-sub' }, f.label))];

  if (d) {
    const rides = d.steps.filter((step) => step.type !== 'WALKING');
    const walking = d.walkIn + d.walkOut + d.steps.filter((step) => step.type === 'WALKING').reduce((sum, step) => sum + step.time, 0);
    facts.push(`도보 ${minutes(walking)}분`);
    if (d.live?.ok && d.live.wait >= 60) facts.push(`대기 ${minutes(d.live.wait)}분`);
    facts.push(`환승 ${d.transfers}회`);
    if (d.fare) facts.push(`요금 ${d.fare.toLocaleString()}원`);

    if (d.walkIn >= 30) nodes.push(tlNode('move', null, `걸어서 약 ${minutes(d.walkIn)}분`));
    d.steps.forEach((step) => {
      if (step.type === 'WALKING') return nodes.push(tlNode('move', null, `갈아타러 걸어서 ${minutes(step.time)}분`));
      const first = step === rides[0];
      nodes.push(
        tlNode(
          'bus',
          [`${step.from || '타는 곳'} 정류장`, first && d.live?.stopNo ? h('span', { class: 'tl-no' }, d.live.stopNo) : null],
          h(
            'p',
            { class: 'tl-lines' },
            step.names.length
              ? step.names.map((name, i) => [
                  i === 0 || step.kinds[i] !== step.kinds[i - 1]
                    ? h('i', { class: 'kind', style: `background:${kindColor(step.kinds[i] || '')}` }, step.kinds[i] || (step.type === 'SUBWAY' ? '지하철' : '버스'))
                    : null,
                  h('span', {}, name + (i < step.names.length - 1 ? ',' : '')),
                ])
              : step.type === 'SUBWAY'
                ? '지하철'
                : '버스'
          ),
          h('p', { class: 'tl-sub' }, `${step.stops ? step.stops + '정류장 · ' : ''}${minutes(step.time)}분`),
          first ? liveList(d) : null
        )
      );
    });
    const last = rides[rides.length - 1];
    if (last?.to) nodes.push(tlNode('dot', `${last.to} 정류장`, h('p', { class: 'tl-sub' }, '내립니다')));
    if (d.walkOut >= 30) nodes.push(tlNode('move', null, `걸어서 약 ${minutes(d.walkOut)}분`));
  } else {
    facts.push(mode);
    const how = row.walked[k]
      ? `${modeLabel(f.mode)} 경로가 없어 걸어갑니다`
      : f.mode === 'car'
        ? '자동차로 이동 (주차 시간은 빼고)'
        : f.mode === 'transit'
          ? row.notes[k] || '대중교통으로 이동'
          : '걸어서 이동';
    nodes.push(tlNode('move', null, how));
  }
  facts.push(meters(row.dists[k]));
  nodes.push(tlNode('dot', '도착', h('p', { class: 'tl-sub' }, row.place.name)));

  return h(
    'section',
    { class: 'd-person', style: `--c:${f.color}`, 'data-stagger': '' },
    h(
      'div',
      { class: 'd-person-head' },
      h('span', { class: 'badge' }, String(state.friends.indexOf(f) + 1 || k + 1)),
      h('strong', {}, nameOf(f)),
      h('em', {}, mode),
      d && state.hasBusKey && h('i', { class: 'live' + (d.live?.ok ? '' : ' off') }, d.live?.ok ? '실시간' : '실시간 정보 없음')
    ),
    h(
      'div',
      { class: 'd-summary' },
      h('b', {}, `${minutes(row.times[k])}분`),
      h('div', { class: 'facts' }, h('div', {}, facts.map((text) => h('span', {}, text))))
    ),
    h('ol', { class: 'tl' }, nodes)
  );
}

function detailContent(row) {
  const rank = state.rows.indexOf(row) + 1;
  const sub = [row.place.kind, row.place.address].filter(Boolean).join(' · ');
  const anyTransit = state.searched.some((f, k) => f.mode === 'transit' && !row.walked[k]);
  const checkedAt = row.details.find((d) => d?.checkedAt)?.checkedAt;
  return h(
    'div',
    { class: 'd' },
    h(
      'header',
      { class: 'd-head' },
      h('span', { class: 'rank' }, String(rank)),
      h('div', { class: 'd-headtxt' }, h('strong', { class: 'd-title', 'data-morph-title': '' }, row.place.name), h('span', {}, sub)),
      h('button', { class: 'close', type: 'button', 'aria-label': '작게 보기', title: '작게 보기', onclick: () => state.detail?.morph.close() }, '×')
    ),
    h(
      'div',
      { class: 'stats', 'data-stagger': '' },
      h('div', {}, h('b', {}, `${minutes(row.max)}분`), h('span', {}, '가장 오래')),
      h('div', {}, h('b', {}, `${minutes(row.max) - minutes(row.min)}분`), h('span', {}, '차이')),
      h('div', {}, h('b', {}, `${minutes(row.mean)}분`), h('span', {}, '평균'))
    ),
    // 사람마다 한 칸씩 한 줄에 놓는다. 칸이 넘치면 옆으로 넘겨 본다.
    h(
      'div',
      { class: 'd-people', tabIndex: 0, role: 'group', 'aria-label': '사람별 가는 길' },
      state.searched.map((f, k) => personCard(f, row, k))
    ),
    state.searched.length > 1 && h('p', { class: 'd-hint', 'data-stagger': '' }, '옆으로 넘기면 다른 사람의 길이 나옵니다'),
    h(
      'footer',
      { class: 'd-foot', 'data-stagger': '' },
      h(
        'a',
        {
          href: row.place.url || `https://map.kakao.com/link/map/${encodeURIComponent(row.place.name)},${row.place.lat},${row.place.lng}`,
          target: '_blank',
          rel: 'noopener',
        },
        '카카오맵에서 보기'
      ),
      anyTransit && checkedAt && h('span', {}, `${new Date(checkedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 기준`),
      anyTransit &&
        h(
          'button',
          { class: 'expand', type: 'button', onclick: (e) => refreshDetail(row, e.currentTarget) },
          state.hasBusKey ? '실시간 다시 확인' : '다시 조회'
        )
    )
  );
}

/** 이 가게까지의 시간만 다시 조회한다. 실시간 버스 도착 정보가 새로 반영된다(순위는 그대로 둔다). */
async function refreshDetail(row, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '확인하는 중…';
  try {
    const matrix = await travelMatrix(
      state.searched.map((f) => ({ ...f.point, mode: f.mode })),
      [row.place]
    );
    showUsage(matrix.usage);
    const column = readColumn(matrix, 0, state.searched.length);
    if (!column) throw new Error(matrix.error || '다시 조회하지 못했습니다.');
    Object.assign(row, column);
    if (kmap.ready()) kmap.clearRoutes(); // 경로가 달라졌을 수 있으니 그려 둔 선을 버린다
    renderSpots();
    show(true);
    state.detail?.morph.update(() => detailContent(row));
  } catch (e) {
    button.disabled = false;
    button.textContent = label;
    setStatus(e.message, true);
  }
}

/* ───────── 처음으로 ───────── */

const FIRST = { category: state.category, sort: state.sort }; // 처음 열었을 때의 업종과 기준

/**
 * 왼쪽 위의 WeMeet을 누르면 처음 열었을 때의 상태로 돌아간다: 사람, 추천 결과, 업종, 가게 이름, 기준, 지도 위치.
 * 실수로 눌렀을 때 입력한 위치를 잃지 않게, 알림에 되돌리기 버튼을 붙인다.
 */
function resetAll() {
  const before = {
    friends: state.friends,
    category: state.category,
    sort: state.sort,
    keyword: state.keyword,
    rows: state.rows,
    searched: state.searched,
    nearby: state.nearby,
    lockedId: state.lockedId,
    listAll: state.listAll,
  };
  const dirty =
    before.friends.length > 0 ||
    before.rows.length > 0 ||
    before.keyword !== '' ||
    before.category !== FIRST.category ||
    before.sort !== FIRST.sort;

  closePopover();
  clearTimeout(search.timer);
  search.token++; // 날아가 있는 위치 검색 결과는 버린다
  search.results = [];
  $('place-search').value = '';
  $('place-search').blur();
  if (kmap.ready()) {
    kmap.hideBubble();
    before.friends.forEach((f) => kmap.removePin(f.id));
  }
  state.friends = [];
  state.category = FIRST.category;
  state.sort = FIRST.sort;
  state.keyword = '';
  $('keyword').value = '';
  clearResults();
  save();
  renderAll();
  if (kmap.ready()) kmap.setView(DEFAULT_VIEW);
  if (dirty) setStatus('처음 상태로 되돌렸습니다.', false, { label: '되돌리기', run: () => undoReset(before) });
}

/** 초기화 직전의 사람, 조건, 추천 결과를 그대로 다시 놓는다. 받아 둔 결과를 쓰므로 조회 건수는 들지 않는다. */
function undoReset(before) {
  if (state.friends.length) return; // 그 사이에 새로 넣기 시작했다면 덮어쓰지 않는다
  clearResults();
  Object.assign(state, before);
  $('keyword').value = before.keyword;
  save();
  renderAll();
  const points = state.friends.map((f) => f.point);
  if (state.rows.length) {
    renderSpots();
    show(true);
    if (kmap.ready()) kmap.fit([...state.rows.slice(0, 6).map((r) => r.place), ...points], { left: 370 });
  } else if (kmap.ready()) {
    kmap.fit(points, { top: 90, right: 90, bottom: 90, left: 90 });
  }
}

/* ───────── 저장 ───────── */

function save() {
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        friends: state.friends.map(({ name, me, mode, point, label }) => ({ name, me, mode, point, label })),
        category: state.category,
        sort: state.sort,
      })
    );
  } catch {
    /* 저장이 막혀 있어도 그대로 쓸 수 있다 */
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (!saved) return;
    if (CATEGORIES.some((c) => c.id === saved.category)) state.category = saved.category;
    if (SORTS.some((s) => s.id === saved.sort)) state.sort = saved.sort;
    // 예전 방식으로 저장된, 위치가 없는 빈 사람은 버린다
    const people = (saved.friends || []).filter((f) => f.point && Number.isFinite(f.point.lat)).slice(0, MAX_FRIENDS);
    // "나" 표시가 없던 예전 저장값이면 이름이 "나"인 사람(없으면 첫 사람)을 나로 본다
    const meIndex = people.some((f) => f.me) ? -1 : Math.max(0, people.findIndex((f) => f.name === '나'));
    people.forEach((f, i) => {
      state.friends.push({
        id: ++seq,
        name: f.name ?? '',
        me: f.me === true || i === meIndex,
        mode: MODES.some((m) => m.id === f.mode) ? f.mode : 'walk',
        color: nextColor(),
        point: f.point,
        label: f.label || '저장된 위치',
      });
    });
  } catch {
    /* 깨진 저장값은 무시한다 */
  }
}

/* ───────── 시작 ───────── */

function renderAll() {
  renderPeople();
  renderFilters();
  syncPins();
  renderTip();
  renderFindButton();
  show(true);
}

/** 오늘 쓴 경로 조회 건수(수단별). 무료 한도를 채우면 서버가 그 수단의 조회를 막는다. */
function showUsage(usage) {
  const el = $('usage');
  const parts = [...MODES, { id: 'bus', label: '실시간 버스' }]
    .filter((m) => usage[m.id] && (m.id !== 'bus' || state.hasBusKey))
    .map((m) => ({ ...usage[m.id], label: m.label }));
  if (!parts.length) return el.replaceChildren();
  // 한도는 수단마다 따로다. 건수를 다 더해 보여 주면 한도(1,000건)를 넘은 것처럼 보이므로,
  // 좁은 창에서는 가장 많이 쓴 수단이 한도의 몇 %인지를 적는다. 자세한 수는 마우스를 올리면 나온다.
  const top = parts.reduce((a, b) => (b.used / b.limit > a.used / a.limit ? b : a));
  const short =
    top.used >= top.limit
      ? `${top.label} 무료 한도를 다 썼습니다`
      : `무료 한도 ${Math.round((100 * top.used) / top.limit)}% 사용 (${top.label})`;
  el.replaceChildren(
    h('span', { class: 'usage-full' }, '오늘 조회 ' + parts.map((p) => `${p.label} ${p.used.toLocaleString()}`).join(' · ')),
    h('span', { class: 'usage-short' }, short)
  );
  el.title =
    parts.map((p) => `${p.label} ${p.used.toLocaleString()} / ${p.limit.toLocaleString()}건`).join(', ') +
    '. 무료 한도를 채우면 내일까지 그 수단의 조회를 막습니다.';
}

/** 키가 없거나 지도를 못 불러왔을 때 지도 자리에 보여 주는 안내 */
function showSetup(problem) {
  const origin = location.origin;
  $('setup').hidden = false;
  // 배포된 주소에서는 방문자가 할 수 있는 일이 없다. 키는 서버에 있고, 남은 것은 도메인 등록뿐이다.
  if (!['localhost', '127.0.0.1'].includes(location.hostname)) {
    $('setup').replaceChildren(
      h('h2', {}, problem),
      h(
        'p',
        {},
        '이 주소가 카카오 지도를 쓸 수 있는 도메인으로 등록돼 있어야 합니다. 카카오 디벨로퍼스의 ',
        h('b', {}, '[앱] > [플랫폼 키] > [JavaScript 키]'),
        '에서 JavaScript SDK 도메인에 ',
        h('code', {}, origin),
        '을 넣으면 지도가 나옵니다.'
      )
    );
    return;
  }
  $('setup').replaceChildren(
    h('h2', {}, problem),
    h(
      'ol',
      {},
      h('li', {}, h('b', {}, 'developers.kakao.com'), '에 로그인해 앱을 하나 만듭니다.'),
      h('li', {}, '앱 관리 페이지의 ', h('b', {}, '[카카오맵] > [사용 설정]'), '에서 상태를 ', h('b', {}, 'ON'), '으로 바꿉니다.'),
      h(
        'li',
        {},
        h('b', {}, '[앱] > [플랫폼 키] > [JavaScript 키]'),
        '의 JavaScript SDK 도메인에 ',
        h('code', {}, origin),
        '을 등록합니다.'
      ),
      h(
        'li',
        {},
        '이 폴더의 ',
        h('code', {}, '.env'),
        ' 파일에 JavaScript 키(',
        h('code', {}, 'KAKAO_JS_KEY'),
        ')와 REST API 키(',
        h('code', {}, 'KAKAO_REST_KEY'),
        ')를 붙여 넣고 저장합니다.'
      ),
      h('li', {}, '이 화면을 새로 고칩니다.')
    )
  );
}

async function start() {
  restore();

  const input = $('place-search');
  input.addEventListener('input', onSearchInput);
  input.addEventListener('keydown', onSearchKey);
  input.addEventListener('focus', () => {
    // 후보를 받아 둔 채로 다른 곳을 눌렀다가 돌아오면 다시 펼친다
    if (search.results.length && openKey !== 'search' && input.value.trim().length >= 2) renderSuggest();
  });
  $('keyword').addEventListener('input', (e) => {
    state.keyword = e.target.value.trim();
  });
  $('keyword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) find();
  });
  $('cat-pill').addEventListener('click', () => togglePopover('category', categoryMenu));
  $('sort-pill').addEventListener('click', () => togglePopover('sort', sortMenu));
  $('find').addEventListener('click', find);
  $('locate').addEventListener('click', useMyLocation);
  $('reset').addEventListener('click', resetAll);
  $('reset').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    resetAll();
  });
  // 상자 밖을 누르거나 Esc를 누르면 닫는다
  document.addEventListener('mousedown', (e) => {
    if (openKey && !e.target.closest('#popover') && !e.target.closest('[data-pop]')) closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.detail) return state.detail.morph.close();
    closePopover();
    if (kmap.ready()) kmap.hideBubble();
  });
  window.addEventListener('resize', () => {
    closePopover();
    state.detail?.morph.destroy(); // 큰 카드의 자리는 창 크기에 맞춰 잰 것이라 다시 열어야 한다
  });
  // 창 폭이 바뀌면 사람 알약을 얼마나 줄일지 다시 정한다
  new ResizeObserver(fitPeople).observe($('people'));
  // 글꼴이 늦게 오면 글자 폭이 달라지는데 칸 크기는 그대로라 위의 관찰로는 못 잡는다
  document.fonts?.ready.then(fitPeople);

  renderAll();

  let config;
  try {
    config = await getConfig();
  } catch {
    showSetup('서버에 연결하지 못했습니다');
    setStatus('서버가 응답하지 않습니다. 잠시 뒤에 다시 열어 주세요.', true);
    return;
  }
  state.hasRestKey = config.hasRestKey;
  state.hasBusKey = config.hasBusKey;
  showUsage(config.usage);
  if (!config.hasRestKey) setStatus('카카오 REST API 키가 없어 가게와 주소를 찾을 수 없습니다.', true);

  if (config.mapBlocked) {
    $('setup').hidden = false;
    $('setup').replaceChildren(
      h('h2', {}, '오늘 지도 무료 한도를 다 써서 지도를 막았습니다'),
      h('p', {}, '유료 과금이 되지 않도록 내일까지 지도를 불러오지 않습니다.')
    );
    renderFindButton();
    return;
  }
  if (!config.jsKey) {
    showSetup('카카오 키를 넣으면 지도가 나옵니다');
    renderFindButton();
    return;
  }
  try {
    await kmap.loadSdk(config.jsKey);
  } catch {
    showSetup('카카오 지도를 불러오지 못했습니다. 키와 도메인 등록을 확인해 주세요');
    renderFindButton();
    return;
  }

  kmap.init($('map'), DEFAULT_VIEW);
  kmap.onClick(onMapClick);
  $('locate').hidden = !('geolocation' in navigator);
  renderAll();
  kmap.fit(state.friends.map((f) => f.point), { top: 90, right: 90, bottom: 90, left: 90 });
}

start();
