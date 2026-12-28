// 작은 카드가 지도 가운데의 큰 카드로 커졌다가 다시 돌아가는 움직임.
//
// 방식은 Reading Morph Card에서 가져왔다:
//  - 두 모습(작은 카드, 큰 카드)을 실제 크기로 배치해 자리를 재고, 스프링 값 하나로 그 사이를 움직인다.
//  - 크기는 transform으로 늘리지 않고 width/height와 글자 크기를 바꾼다. 그래서 글자가 흐려지지 않는다.
//  - 틀이 먼저 움직이고, 제목이 따라가고, 자세한 내용은 마지막에 차례로 자리 잡는다.
//  - 닫을 때는 스프링이 있던 자리에서 그대로 되돌아간다.
//  - "동작 줄이기"를 켠 사람에게는 움직임 없이 바로 바뀐다.

export const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const lerp = (a, b, t) => a + (b - a) * t;
/** x가 [a, b]를 지나는 정도를 부드럽게(처음과 끝이 느리게) */
export function seg(x, a, b) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}
/** 앞서 가는 곡선: p보다 먼저 끝에 닿는다 */
export const lead = (p, k) => 1 - Math.pow(1 - clamp01(p), k);
/** 임계 감쇠 스프링의 한 걸음. 튀어 넘지 않고, 움직이는 도중에 목표를 바꿔도 자연스럽다. */
export function springStep(x, v, target, omega, dt) {
  const d = x - target;
  const c = v + omega * d;
  const e = Math.exp(-omega * dt);
  return [target + (d + c * dt) * e, (c - omega * (d + c * dt)) * e];
}

const OMEGA = 7.5;
const MARGIN = 12; // 큰 카드와 지도 가장자리 사이
const MAX_WIDTH = 760;
const BAR_INSET = 24; // 스크롤 막대가 다니는 길의 위아래 여백. 다 열린 카드의 모서리 반지름과 같다
const BAR_MIN = 32; // 스크롤 막대의 가장 짧은 길이

/**
 * host 안에서 source(작은 카드)를 큰 카드로 키운다.
 *   build()        큰 카드의 내용을 만들어 돌려준다. 제목 요소에는 data-morph-title을 붙인다.
 *   sourceTitle    작은 카드의 제목 요소. 이 글자가 큰 카드의 제목 자리로 옮겨 가며 커진다.
 *   onClosed()     다 닫힌 뒤에 불린다.
 * 돌려주는 값: { close(), update(build) }
 */
export function openMorph({ host, source, sourceTitle, build, label, onClosed }) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const hostRect = host.getBoundingClientRect();
  const rel = (el, base) => {
    const a = el.getBoundingClientRect();
    const b = base.getBoundingClientRect();
    return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height };
  };
  const from = rel(source, host);

  const scrim = document.createElement('div');
  scrim.className = 'detail-scrim';
  const box = document.createElement('div');
  box.className = 'detail';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  if (label) box.setAttribute('aria-label', label);
  box.tabIndex = -1;

  // 작은 모습: 지금 카드의 복사본. 큰 모습: 새로 만든 내용. 둘 다 실제 크기로 놓는다.
  const small = source.cloneNode(true);
  small.removeAttribute('id');
  small.className = 'detail-from';
  small.style.cssText = `width:${from.w}px;padding:${getComputedStyle(source).padding}`;
  small.setAttribute('aria-hidden', 'true');
  small.inert = true;
  const big = document.createElement('div');
  big.className = 'detail-to';
  const width = Math.min(MAX_WIDTH, hostRect.width - MARGIN * 2);
  big.style.width = `${width}px`;
  big.append(build());
  box.append(small, big);
  const bar = document.createElement('div');
  bar.className = 'detail-bar';
  bar.setAttribute('aria-hidden', 'true');
  bar.hidden = true;
  host.append(scrim, box, bar);

  const sizeFor = () => {
    const h = Math.min(big.offsetHeight, hostRect.height - MARGIN * 2);
    return { x: (hostRect.width - width) / 2, y: (hostRect.height - h) / 2, w: width, h };
  };
  let to = sizeFor();

  // 내용이 카드보다 길 때만 보이는 스크롤 막대. 카드 오른쪽 여백 위에 떠 있고,
  // 둥근 모서리에 닿지 않도록 위아래를 모서리 반지름만큼 띄운 길 안에서만 움직인다.
  const barTrack = () => to.h - BAR_INSET * 2;
  function placeBar() {
    const over = box.scrollHeight - box.clientHeight;
    const track = barTrack();
    if (!box.classList.contains('open') || over < 1 || track < BAR_MIN * 2) {
      bar.hidden = true;
      return;
    }
    const len = Math.max(BAR_MIN, (track * box.clientHeight) / box.scrollHeight);
    bar.hidden = false;
    bar.style.height = `${len}px`;
    bar.style.left = `${to.x + to.w - 14}px`;
    bar.style.top = `${to.y + BAR_INSET + (track - len) * Math.min(1, box.scrollTop / over)}px`;
  }
  box.addEventListener('scroll', placeBar, { passive: true });
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startTop = box.scrollTop;
    const over = box.scrollHeight - box.clientHeight;
    const free = barTrack() - bar.offsetHeight;
    const move = (ev) => {
      if (free > 0) box.scrollTop = startTop + ((ev.clientY - startY) * over) / free;
    };
    const end = () => {
      bar.removeEventListener('pointermove', move);
      bar.classList.remove('drag');
    };
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('drag');
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', end, { once: true });
  });

  // 제목은 두 모습에서 한 글자 층이 옮겨 다닌다. 원래 자리의 제목은 자리만 차지하고 보이지 않게 둔다.
  const smallTitle = small.querySelector(sourceTitle);
  let bigTitle = big.querySelector('[data-morph-title]');
  const title = document.createElement('strong');
  title.className = 'detail-title';
  title.textContent = bigTitle?.textContent ?? '';
  let t0 = null;
  let t1 = null;
  let f0 = 17;
  let f1 = 26;
  if (smallTitle && bigTitle) {
    t0 = rel(smallTitle, small);
    t1 = rel(bigTitle, big);
    f0 = parseFloat(getComputedStyle(smallTitle).fontSize);
    f1 = parseFloat(getComputedStyle(bigTitle).fontSize);
    smallTitle.style.visibility = 'hidden';
    bigTitle.style.visibility = 'hidden';
    box.append(title);
  }

  source.style.visibility = 'hidden'; // 카드가 그 자리에서 떠오른 것처럼 보이게
  const state = { m: 0, v: 0, target: 1, raf: 0, last: 0, done: false };

  function draw() {
    const k = seg(state.m, 0, 1);
    const kf = lead(k, 1.5); // 틀이 먼저
    const kt = lead(k, 2.2); // 제목이 따라가고
    box.style.left = `${lerp(from.x, to.x, kf)}px`;
    box.style.top = `${lerp(from.y, to.y, kf)}px`;
    box.style.width = `${lerp(from.w, to.w, kf)}px`;
    box.style.height = `${lerp(from.h, to.h, kf)}px`;
    box.style.borderRadius = `${lerp(16, 24, kf)}px`;
    scrim.style.opacity = String(seg(k, 0, 0.7));
    small.style.opacity = String(1 - seg(k, 0, 0.35));
    big.style.opacity = String(seg(k, 0.2, 0.7));
    if (t0 && t1) {
      title.style.transform = `translate3d(${lerp(t0.x, t1.x, kt)}px,${lerp(t0.y, t1.y, kt)}px,0)`;
      title.style.width = `${lerp(t0.w, t1.w, kt) + 1}px`;
      title.style.fontSize = `${lerp(f0, f1, kt)}px`;
    }
    // 자세한 내용은 마지막에 한 덩어리씩 차례로 자리 잡는다
    big.querySelectorAll('[data-stagger]').forEach((el, i) => {
      const o = seg(k, Math.min(0.45 + i * 0.05, 0.7), Math.min(0.82 + i * 0.04, 1));
      el.style.opacity = String(o);
      el.style.transform = `translate3d(0,${(1 - o) * 10}px,0)`;
    });
  }

  function finish() {
    if (state.done) return;
    state.done = true;
    if (state.raf) cancelAnimationFrame(state.raf);
    scrim.remove();
    box.remove();
    bar.remove();
    source.style.visibility = '';
    onClosed?.();
  }

  function kick() {
    if (state.raf) return;
    state.last = 0;
    const step = (now) => {
      // 스프링 계산은 시간 간격이 길어도 정확하다. 화면이 가려져 프레임이 드물게 올 때도
      // 실제 흐른 시간만큼 나아가야 느려지지 않는다(한 번에 1초까지만).
      const dt = state.last ? Math.min((now - state.last) / 1000, 1) : 1 / 60;
      state.last = now;
      if (reduced) {
        state.m = state.target;
        state.v = 0;
      } else {
        [state.m, state.v] = springStep(state.m, state.v, state.target, OMEGA, dt);
      }
      const settled = Math.abs(state.m - state.target) < 5e-4 && Math.abs(state.v) < 5e-3;
      if (settled) {
        state.m = state.target;
        state.v = 0;
      }
      draw();
      state.raf = 0;
      if (!settled) state.raf = requestAnimationFrame(step);
      else if (state.target === 0) finish();
      else {
        box.classList.add('open'); // 다 열리면 안에서 스크롤할 수 있다
        placeBar();
      }
    };
    state.raf = requestAnimationFrame(step);
  }

  function close() {
    if (state.done || state.target === 0) return;
    box.classList.remove('open');
    box.scrollTop = 0;
    bar.hidden = true;
    state.target = 0;
    kick();
  }

  scrim.addEventListener('click', close);
  draw();
  kick();
  box.focus({ preventScroll: true });

  return {
    close,
    /** 움직임 없이 바로 없앤다(결과가 지워졌을 때). */
    destroy: finish,
    /** 열려 있는 채로 내용만 바꾼다(실시간 정보를 다시 받았을 때). */
    update(rebuild) {
      if (state.done) return;
      big.replaceChildren(rebuild());
      bigTitle = big.querySelector('[data-morph-title]');
      if (bigTitle && t0) {
        bigTitle.style.visibility = 'hidden';
        title.textContent = bigTitle.textContent;
        t1 = rel(bigTitle, big);
      }
      to = sizeFor();
      draw();
      placeBar();
    },
  };
}
