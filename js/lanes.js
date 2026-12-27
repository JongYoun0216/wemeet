// 여러 사람의 경로가 같은 길을 지나면 선이 포개져 맨 위의 한 줄만 보인다.
// 겹치는 구간에서는 사람별 선을 옆으로 조금씩 비켜, 색 줄이 나란히 보이게 한다.
// 지도 SDK와 무관한 계산이라 따로 뒀다(브라우저 없이도 시험할 수 있다).

const M_PER_LAT = 110540; // 위도 1도의 길이(m)
const M_PER_LNG = 111320; // 적도에서 경도 1도의 길이(m)

/**
 * routes: 사람별 경로 [[lat, lng], …]의 배열
 * mpp: 지금 확대 정도에서 화면 1px이 몇 m인지. 선을 비키는 폭은 화면에서 일정해야 하므로 확대할 때마다 다시 계산한다.
 * gap: 나란한 선 사이의 간격(px)
 * 돌려주는 값: 같은 순서의 경로. 다른 경로와 겹치는 구간만 옆으로 비켜 있다.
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
  const step = near * 0.6; // 점 사이가 이보다 멀면 가까운 경로를 놓칠 수 있다
  const lines = routes.map((r) => measure(resample(r.map(toXY), step)));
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

    // 겹치기 시작하고 끝나는 곳에서 선이 꺾이지 않고 비스듬히 넘어가게 앞뒤를 평균한다
    const smooth = average(slots, line.at, Math.max(15, 8 * mpp));
    const total = line.at[line.at.length - 1];
    const fan = 16 * mpp; // 도착점 앞에서는 다시 한 점으로 모인다

    return line.points.map(([x, y], k) => {
      const reach = Math.min(1, (total - line.at[k]) / fan);
      const shift = smooth[k] * reach * gap * mpp * line.miters[k];
      const [nx, ny] = line.normals[k];
      return toLL([x + nx * shift, y + ny * shift]);
    });
  });
}

/** 너무 촘촘한 점은 솎고, 긴 직선에는 점을 더 넣어 점 사이가 step을 넘지 않게 한다. 꺾이는 점은 그대로 둔다. */
function resample(points, step) {
  if (points.length < 2) return points;
  const out = [points[0]];
  const tooClose = step / 3;
  points.forEach((p, k) => {
    if (k === 0) return;
    const last = out[out.length - 1];
    const d = Math.hypot(p[0] - last[0], p[1] - last[1]);
    const isEnd = k === points.length - 1;
    if (d < tooClose && !isEnd) return;
    const pieces = Math.ceil(d / step);
    for (let n = 1; n < pieces; n++) {
      out.push([last[0] + ((p[0] - last[0]) * n) / pieces, last[1] + ((p[1] - last[1]) * n) / pieces]);
    }
    if (d > 0) out.push(p);
  });
  return out;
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
