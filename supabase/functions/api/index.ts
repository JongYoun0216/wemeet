// 배포본: Supabase 함수. 서버 본체(core.js)는 로컬 서버와 같고, 키와 저장소만 Supabase의 것을 쓴다.
//   키: 함수의 비밀값(KAKAO_JS_KEY, KAKAO_REST_KEY, DATA_GO_KR_KEY)
//   저장소: 이 프로젝트의 DB (오늘 사용량, 받아 둔 정류소 목록)
import postgres from "postgres";
import { createApi } from "./core.js";

const env = Deno.env.toObject();
const sql = postgres(env.SUPABASE_DB_URL, { prepare: false, max: 4, idle_timeout: 20 });
const q = (text: string, params: unknown[] = []) => sql.unsafe(text, params as never[]);

// 표는 함수가 켜질 때 만든다. 바깥(anon 키)에서는 읽지도 쓰지도 못하게 RLS를 켜고 정책은 두지 않는다.
await sql.unsafe(`
  create table if not exists wemeet_usage (
    day date not null,
    bucket text not null,
    used integer not null default 0,
    primary key (day, bucket)
  );
  create table if not exists wemeet_stops (
    city text primary key,
    at timestamptz not null default now(),
    stops jsonb not null
  );
  alter table wemeet_usage enable row level security;
  alter table wemeet_stops enable row level security;
`).simple();

const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 날짜

const store = {
  // 한 문장으로 "한도 아래일 때만 1을 더한다". 요청이 동시에 와도 한도를 넘기지 않는다.
  async take(bucket: string, limit: number) {
    const rows = await q(
      `insert into wemeet_usage (day, bucket, used) values ($1::date, $2::text, 1)
       on conflict (day, bucket) do update set used = wemeet_usage.used + 1 where wemeet_usage.used < $3::int
       returning used::int`,
      [today(), bucket, limit],
    );
    return rows.length > 0;
  },
  async fill(bucket: string, limit: number) {
    await q(
      `insert into wemeet_usage (day, bucket, used) values ($1::date, $2::text, $3::int)
       on conflict (day, bucket) do update set used = $3::int`,
      [today(), bucket, limit],
    );
  },
  async counts() {
    const rows = await q(`select bucket::text, used::int from wemeet_usage where day = $1::date`, [today()]);
    return Object.fromEntries(rows.map((r) => [r.bucket, r.used]));
  },
  async loadStops() {
    const rows = await q(`select city::text, (extract(epoch from at) * 1000)::float8 as at, stops from wemeet_stops`);
    return rows.map((r) => ({ city: r.city, at: Number(r.at), stops: r.stops }));
  },
  async saveStops(city: string, stops: unknown[]) {
    await q(
      `insert into wemeet_stops (city, at, stops) values ($1::text, now(), $2::text::jsonb)
       on conflict (city) do update set at = now(), stops = excluded.stops`,
      [city, JSON.stringify(stops)],
    );
  },
};

const busKey = env.DATA_GO_KR_KEY ?? "";
const keys = () => ({
  js: env.KAKAO_JS_KEY ?? "",
  rest: env.KAKAO_REST_KEY ?? "",
  bus: busKey.includes("%") ? decodeURIComponent(busKey) : busKey,
});

// 정류소 목록 받기처럼 응답 뒤에도 이어지는 일은 함수가 꺼지지 않게 붙잡아 둔다.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
const defer = (p: Promise<unknown>) => {
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p);
};

const api = createApi({ keys, store, defer });

// 이 주소의 화면에서 온 요청만 받는다(쉼표로 여러 개). 다른 사이트가 이 서버를 끌어다 쓰지 못하게 한다.
const ALLOWED = (env.ALLOWED_ORIGINS ?? "https://jongyoun0216.github.io,http://localhost:5180")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const cors: Record<string, string> = {
    "access-control-allow-origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, apikey",
    "access-control-max-age": "86400",
    vary: "origin",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  if (origin && !ALLOWED.includes(origin)) return reply(403, { error: "허용되지 않은 곳에서 온 요청입니다." });

  const url = new URL(req.url);
  // 주소는 …/functions/v1/api/places 처럼 온다. /api 뒤만 본체에 넘긴다.
  const path = url.pathname.replace(/^.*?\/api(?=\/|$)/, "").replace(/\/$/, "") || "/";
  const { status, body } = await api.handle({
    method: req.method,
    path,
    query: url.searchParams,
    readJson: async () => {
      try {
        const text = await req.text();
        return text.length > 100_000 ? {} : JSON.parse(text || "{}");
      } catch {
        return {};
      }
    },
  });
  return reply(status, body);
});
