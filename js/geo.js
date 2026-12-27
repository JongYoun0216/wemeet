// 좌표 계산 도구. 모든 점은 { lat, lng } 형태다.

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

/** 두 점 사이 직선거리(m) */
export function haversine(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/**
 * 가장 먼 사람까지의 직선거리가 가장 짧아지는 점(최소 포함 원의 중심)을 구한다.
 * 평균 지점(무게중심)은 한쪽에 사람이 몰리면 그쪽으로 끌려가서 혼자 떨어진 사람이 손해를 본다.
 * 그래서 가게를 찾는 기준점으로는 이 점을 쓴다.
 */
export function minimaxCenter(points) {
  if (points.length === 1) return { ...points[0] };
  const lat0 = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const kx = Math.cos(rad(lat0)) * 111320;
  const ky = 110540;
  const xy = points.map((p) => ({ x: p.lng * kx, y: p.lat * ky }));

  // Bădoiu–Clarkson: 가장 먼 점 쪽으로 조금씩 다가간다.
  let c = {
    x: xy.reduce((s, p) => s + p.x, 0) / xy.length,
    y: xy.reduce((s, p) => s + p.y, 0) / xy.length,
  };
  for (let i = 1; i <= 400; i++) {
    let far = xy[0];
    let best = -1;
    for (const p of xy) {
      const d = (p.x - c.x) ** 2 + (p.y - c.y) ** 2;
      if (d > best) {
        best = d;
        far = p;
      }
    }
    c = { x: c.x + (far.x - c.x) / (i + 1), y: c.y + (far.y - c.y) / (i + 1) };
  }
  return { lat: c.y / ky, lng: c.x / kx };
}
