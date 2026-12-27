// 여러 사람의 경로가 같은 길을 지나면 선이 포개져 맨 위의 한 줄만 보인다.
// 겹치는 구간에서는 사람별 선을 옆으로 조금씩 비켜, 색 줄이 나란히 보이게 한다.
// 지도 SDK와 무관한 계산이라 따로 뒀다(브라우저 없이도 시험할 수 있다).

const M_PER_LAT = 110540; // 위도 1도의 길이(m)
const M_PER_LNG = 111320; // 적도에서 경도 1도의 길이(m)

/**
 * routes: 사람별 경로 [[lat, lng], …]의 배열
 * mpp: 지금 확대 정도에서 화면 1px이 몇 m인지. 선을 비키는 폭은 화면에서 일정해야 하므로 확대할 때마다 다시 계산한다.
 * gap: 나란한 선 사이의 간격(px)
 * 돌려주는 값: 같은 순서의 경로. 잔 꺾임을 걸러 매끈하게 다듬고, 다른 경로와 겹치는 구간은 옆으로 비켜 놓았다.
 */
export function spreadRoutes(routes, mpp, { gap = 6 } = {}) {
  const first = routes.find((r) => r.length)?.[0];
  if (!first || !(mpp > 0)) return routes;

  // 도시 하나 크기에서는 평면으로 봐도 된다. 첫 점을 원점으로 m 단위 좌표를 쓴다.
  const kx = M_PER_LNG * Math.cos((first[0] * Math.PI) / 180);
  const toXY = ([lat, lng]) => [(lng - first[1]) * kx, (lat - first[0]) * M_PER_LAT];
  const toLL = ([x, y]) => [first[0] + y / M_PER_LAT, first[1] + x / kx];

  // 화면에서 선 굵기보다 가까우면 어차피 포개져 보이므로 같은 길로 친다. 가까이 당겨 봤을 때는 12m(길 하나 폭)까지.
  const near = Math.max(12, gap * mpp);
  // 길찾기 경로에는 횡단보도를 건너느라 생긴 몇 m짜리 잔 꺾임이 많다. 그대로 옆으로 비키면 꺾임마다 선이 튀어 울퉁불퉁해진다.
  // 그래서 먼저 잔 꺾임을 걸러 내고(jog) 모서리를 둥글린(round) 선을 기준으로 삼는다. 둘 다 화면에서 몇 px 크기다.
  const jog = Math.max(5, 3 * mpp);
  // 모서리가 비키는 폭보다 급하게 돌면 안쪽 줄이 꼬인다. 줄이 많을수록 더 크게 둥글린다.
  const round = Math.max(10, (8 + 2 * routes.length) * mpp);
  const step = Math.max(2, 2 * mpp); // 다듬은 선의 점 간격
  const lines = routes.map((r) => measure(soften(resample(simplify(r.map(toXY), jog), step), Math.round(round / step))));
  const grids = lines.map((line) => gridOf(line, near));

  return lines.map((line, i) => {
    if (line.points.length < 2) return routes[i];

    // 점마다: 이 자리를 함께 지나는 경로들 가운데 내가 몇 번째 줄인지
    const slots = line.points.map((p, k) => {
      const here = [{ route: i, along: 1 }];
      lines.forEach((other, j) => {
        if (j === i) return;
        const at = nearest(grids[j], other, p, near);
        if (at < 0) return;
        const along = dot(line.dirs[k], other.dirs[at]);
        if (Math.abs(along) >= 0.6) here.push({ route: j, along }); // 가로질러 가는 길은 겹치는 게 아니다
      });
      if (here.length === 1) return 0;
      here.sort((a, b) => a.route - b.route);
      const slot = here.findIndex((m) => m.route === i) - (here.length - 1) / 2;
      // 왼쪽·오른쪽은 가는 방향에 따라 달라진다. 함께 지나는 경로 중 번호가 가장 앞선 사람의 방향을 기준으로 맞춘다.
      const lead = here[0];
      return lead.route !== i && lead.along < 0 ? -slot : slot;
    });

    // 두 길이 붙었다 떨어졌다 하는 자리에서 줄이 흔들리지 않게 튀는 값을 걸러 내고(가운데 값),
    // 겹치기 시작하고 끝나는 곳에서는 꺾이지 않고 비스듬히 넘어가게 앞뒤를 평균한다
    const steady = average(median(slots, line.at, near), line.at, Math.max(20, 10 * mpp));
    const total = line.at[line.at.length - 1];
    const fan = 16 * mpp; // 도착점 앞에서는 다시 한 점으로 모인다

    const moved = line.points.map(([x, y], k) => {
      const reach = Math.min(1, (total - line.at[k]) / fan);
      const shift = steady[k] * reach * gap * mpp * line.miters[k];
      const [nx, ny] = line.normals[k];
      return [x + nx * shift, y + ny * shift];
    });
    // 곧은 구간의 점은 그릴 필요가 없다. 빼도 화면에서 0.15px도 달라지지 않는 점만 덜어 낸다
    return simplify(moved, 0.15 * mpp).map(toLL);
  });
}

/** 선에서 within(m)보다 덜 벗어나는 점을 뺀다(더글러스-포이커). 잔 꺾임이 사라지고 큰 모양만 남는다. */
function simplify(points, within) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const todo = [[0, points.length - 1]];
  while (todo.length) {
    const [from, to] = todo.pop();
    const [ax, ay] = points[from];
    const [bx, by] = points[to];
    const len = Math.hypot(bx - ax, by - ay);
    let far = -1;
    let farD = within;
    for (let k = from + 1; k < to; k++) {
      const [px, py] = points[k];
      // 양 끝이 같은 점이면(갔다가 돌아온 길) 그 점에서의 거리로 잰다
      const d = len > 0 ? Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / len : Math.hypot(px - ax, py - ay);
      if (d > farD) {
        far = k;
        farD = d;
      }
    }
    if (far < 0) continue;
    keep[far] = 1;
    todo.push([from, far], [far, to]);
  }
  return points.filter((_, k) => keep[k]);
}

/** 점 사이가 step을 넘지 않게 고르게 점을 넣는다. */
function resample(points, step) {
  if (points.length < 2) return points;
  const out = [points[0]];
  for (let k = 1; k < points.length; k++) {
    const last = points[k - 1];
    const p = points[k];
    const d = Math.hypot(p[0] - last[0], p[1] - last[1]);
    if (d === 0) continue;
    const pieces = Math.ceil(d / step);
    for (let n = 1; n <= pieces; n++) {
      out.push([last[0] + ((p[0] - last[0]) * n) / pieces, last[1] + ((p[1] - last[1]) * n) / pieces]);
    }
  }
  return out;
}

/**
 * 모서리를 둥글린다: 각 점을 앞뒤 width개 점의 평균 자리로 옮기기를 두 번 한다.
 * 양 끝으로 갈수록 평균 범위를 줄여서 출발점과 도착점은 제자리에 둔다.
 */
function soften(points, width) {
  const half = Math.max(1, Math.round(width / 2));
  const pass = (src) => {
    const sumX = [0];
    const sumY = [0];
    src.forEach(([x, y], k) => {
      sumX.push(sumX[k] + x);
      sumY.push(sumY[k] + y);
    });
    return src.map((_, k) => {
      const h = Math.min(half, k, src.length - 1 - k);
      const n = 2 * h + 1;
      return [(sumX[k + h + 1] - sumX[k - h]) / n, (sumY[k + h + 1] - sumY[k - h]) / n];
    });
  };
  return points.length < 3 ? points : pass(pass(points));
}

/** 점마다 출발점부터의 거리(at), 가는 방향(dirs), 왼쪽 방향(normals), 꺾이는 곳에서 간격을 지키기 위한 배율(miters). */
function measure(points) {
  const at = [0];
  for (let k = 1; k < points.length; k++) {
    at.push(at[k - 1] + Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]));
  }
  const unit = (a, b) => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
  };
  const dirs = [];
  const normals = [];
  const miters = [];
  points.forEach((p, k) => {
    const before = k > 0 ? unit(points[k - 1], p) : null;
    const after = k < points.length - 1 ? unit(p, points[k + 1]) : null;
    let dir = before && after ? [before[0] + after[0], before[1] + after[1]] : (before ?? after ?? [1, 0]);
    const len = Math.hypot(dir[0], dir[1]);
    dir = len > 1e-6 ? [dir[0] / len, dir[1] / len] : before; // 온 길로 되돌아가는 점
    dirs.push(dir);
    normals.push([-dir[1], dir[0]]);
    // 모서리에서는 두 변의 가운데 방향으로 비키므로, 그만큼 더 나가야 나란한 선의 간격이 유지된다
    miters.push(before && after ? 1 / Math.max(0.5, dot(dir, before)) : 1);
  });
  return { points, at, dirs, normals, miters };
}

/** 가까운 점을 빨리 찾기 위해 점들을 한 변이 size인 칸에 나눠 담는다. */
function gridOf(line, size) {
  const cells = new Map();
  line.points.forEach(([x, y], k) => {
    const key = `${Math.floor(x / size)},${Math.floor(y / size)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(k);
  });
  return { cells, size };
}

/** line의 점 가운데 p에서 within 안에 있는 가장 가까운 점의 번호. 없으면 -1. */
function nearest({ cells, size }, line, [x, y], within) {
  const cx = Math.floor(x / size);
  const cy = Math.floor(y / size);
  let best = -1;
  let bestD = within;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (const k of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
        const d = Math.hypot(line.points[k][0] - x, line.points[k][1] - y);
        if (d <= bestD) {
          best = k;
          bestD = d;
        }
      }
    }
  }
  return best;
}

/** 길을 따라 앞뒤 reach(m) 안에 있는 값들의 가운데 값. 잠깐 튀는 값이 사라진다. */
function median(values, at, reach) {
  let from = 0;
  let to = 0;
  return values.map((_, k) => {
    while (to < values.length && at[to] <= at[k] + reach) to++;
    while (at[from] < at[k] - reach) from++;
    const sorted = values.slice(from, to).sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
  });
}

/** 길을 따라 앞뒤 reach(m) 안에 있는 값들의 평균. */
function average(values, at, reach) {
  const out = [];
  let from = 0;
  let to = 0;
  let sum = 0;
  for (let k = 0; k < values.length; k++) {
    while (to < values.length && at[to] <= at[k] + reach) sum += values[to++];
    while (at[from] < at[k] - reach) sum -= values[from++];
    out.push(sum / (to - from));
  }
  return out;
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
