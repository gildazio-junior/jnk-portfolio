// Endpoint que alimenta a página /dashboards.
//
// Consulta a GraphQL Analytics API da Cloudflare com um token só de leitura
// e devolve apenas números agregados (nada de IPs ou dados de visitantes).
// A resposta fica em cache por CACHE_SECONDS para não gastar o limite da API
// (300 consultas a cada 5 minutos por token).
//
// Parâmetros (todos opcionais):
//   ?period=24h|7d|30d                        (padrão 30d)
//   ?type=all|pages|static|api|4xx|5xx        (padrão all)
//
// Variáveis necessárias no Worker (Settings → Variables and Secrets, tipo "Secret"):
//   CF_API_TOKEN  token com permissão Zone → Analytics → Read para a zona do site
//   CF_ZONE_ID    ID da zona (aparece na visão geral do domínio no painel)
import type { APIRoute } from 'astro';

export const prerender = false;

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const CACHE_SECONDS = 900; // 15 minutos

type Env = { CF_API_TOKEN?: string; CF_ZONE_ID?: string };

// ---------- filtros aceitos ----------
const PERIODS = {
	'24h': { hours: 24, granularity: 'hour', label: '24 horas' },
	'7d': { hours: 24 * 7, granularity: 'day', label: '7 dias' },
	'30d': { hours: 24 * 30, granularity: 'day', label: '30 dias' },
} as const;
type PeriodKey = keyof typeof PERIODS;

const STATIC_TYPES = ['css', 'js', 'javascript', 'png', 'jpeg', 'jpg', 'gif', 'svg', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'font'];

const TYPES: Record<string, { label: string; filter: Record<string, unknown> }> = {
	all: { label: 'Todas', filter: {} },
	pages: { label: 'Páginas (HTML)', filter: { edgeResponseContentTypeName: 'html' } },
	static: { label: 'Arquivos estáticos', filter: { edgeResponseContentTypeName_in: STATIC_TYPES } },
	api: { label: 'API (/api/*)', filter: { clientRequestPath_like: '/api/%' } },
	'4xx': { label: 'Erros 4xx', filter: { edgeResponseStatus_geq: 400, edgeResponseStatus_lt: 500 } },
	'5xx': { label: 'Erros 5xx', filter: { edgeResponseStatus_geq: 500, edgeResponseStatus_lt: 600 } },
};

// cacheStatus que contam como "servido pela borda"
const CACHED = new Set(['hit', 'stale', 'updating', 'revalidated']);

// ---------- consultas ----------
const adaptiveQuery = (bucket: 'datetimeHour' | 'date') => `
query Traffic($zoneTag: string!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      series: httpRequestsAdaptiveGroups(limit: 5000, filter: $filter, orderBy: [${bucket}_ASC]) {
        count
        sum { edgeResponseBytes visits }
        dimensions { ${bucket} cacheStatus }
      }
      countries: httpRequestsAdaptiveGroups(limit: 10, filter: $filter, orderBy: [count_DESC]) {
        count
        dimensions { clientCountryName }
      }
      status: httpRequestsAdaptiveGroups(limit: 10, filter: $filter, orderBy: [count_DESC]) {
        count
        dimensions { edgeResponseStatus }
      }
      content: httpRequestsAdaptiveGroups(limit: 10, filter: $filter, orderBy: [count_DESC]) {
        count
        dimensions { edgeResponseContentTypeName }
      }
    }
  }
}`;

// Dataset diário agregado: usado só como plano B (sem filtro de tipo).
const ROLLUP_QUERY = `
query Rollup($zoneTag: string!, $from: Date!, $to: Date!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequests1dGroups(limit: 40, filter: { date_geq: $from, date_leq: $to }, orderBy: [date_ASC]) {
        dimensions { date }
        sum {
          requests
          cachedRequests
          bytes
          cachedBytes
          countryMap { clientCountryName requests }
          responseStatusMap { edgeResponseStatus requests }
          contentTypeMap { edgeResponseContentTypeName requests }
        }
        uniq { uniques }
      }
    }
  }
}`;

const SECURITY_QUERY = `
query Security($zoneTag: string!, $since: Time!, $until: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      firewallEventsAdaptive(limit: 1000, filter: { datetime_geq: $since, datetime_leq: $until }, orderBy: [datetime_DESC]) {
        action
        source
        sampleInterval
      }
    }
  }
}`;

async function gql(token: string, query: string, variables: Record<string, unknown>) {
	const res = await fetch(GRAPHQL_URL, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ query, variables }),
	});
	const body = (await res.json()) as { data?: any; errors?: { message: string }[] | null };
	if (!res.ok || (body.errors && body.errors.length)) {
		const msg = body.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
		throw new Error(msg);
	}
	return body.data;
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const isoHour = (d: Date) => d.toISOString().slice(0, 13) + ':00:00Z';

type Point = { t: string; requests: number; cachedRequests: number; visits: number; bytes: number };

// Lista de baldes vazios (hora a hora ou dia a dia) para não deixar buracos no gráfico.
function emptyBuckets(until: Date, period: PeriodKey): Map<string, Point> {
	const p = PERIODS[period];
	const map = new Map<string, Point>();
	if (p.granularity === 'hour') {
		const end = new Date(until);
		end.setUTCMinutes(0, 0, 0);
		for (let i = p.hours - 1; i >= 0; i--) {
			const t = isoHour(new Date(end.getTime() - i * 3600_000));
			map.set(t, { t, requests: 0, cachedRequests: 0, visits: 0, bytes: 0 });
		}
	} else {
		const days = p.hours / 24;
		for (let i = days - 1; i >= 0; i--) {
			const t = isoDate(new Date(until.getTime() - i * 86400_000));
			map.set(t, { t, requests: 0, cachedRequests: 0, visits: 0, bytes: 0 });
		}
	}
	return map;
}

async function loadAdaptive(token: string, zoneTag: string, period: PeriodKey, type: string) {
	const p = PERIODS[period];
	const until = new Date();
	const since = new Date(until.getTime() - p.hours * 3600_000);
	const bucket = p.granularity === 'hour' ? 'datetimeHour' : 'date';
	const filter = {
		datetime_geq: since.toISOString(),
		datetime_lt: until.toISOString(),
		requestSource: 'eyeball',
		...TYPES[type].filter,
	};
	const data = await gql(token, adaptiveQuery(bucket), { zoneTag, filter });
	const z = data?.viewer?.zones?.[0] ?? {};

	const buckets = emptyBuckets(until, period);
	let bytes = 0;
	let cachedBytes = 0;
	for (const row of z.series ?? []) {
		const raw: string = row.dimensions[bucket];
		const key = bucket === 'datetimeHour' ? isoHour(new Date(raw)) : raw;
		const pt = buckets.get(key) ?? { t: key, requests: 0, cachedRequests: 0, visits: 0, bytes: 0 };
		const cached = CACHED.has(row.dimensions.cacheStatus);
		pt.requests += row.count;
		pt.visits += row.sum.visits ?? 0;
		pt.bytes += row.sum.edgeResponseBytes ?? 0;
		bytes += row.sum.edgeResponseBytes ?? 0;
		if (cached) {
			pt.cachedRequests += row.count;
			cachedBytes += row.sum.edgeResponseBytes ?? 0;
		}
		buckets.set(key, pt);
	}
	const series = [...buckets.values()].sort((a, b) => a.t.localeCompare(b.t));
	const sum = (f: (x: Point) => number) => series.reduce((s, x) => s + f(x), 0);

	return {
		source: 'adaptive',
		visitsLabel: 'Visitas',
		totals: {
			requests: sum((x) => x.requests),
			cachedRequests: sum((x) => x.cachedRequests),
			visits: sum((x) => x.visits),
			bytes,
			cachedBytes,
		},
		series,
		countries: (z.countries ?? []).map((r: any) => ({ code: r.dimensions.clientCountryName, requests: r.count })),
		status: (z.status ?? []).map((r: any) => ({ code: r.dimensions.edgeResponseStatus, requests: r.count })),
		contentTypes: (z.content ?? []).map((r: any) => ({ type: r.dimensions.edgeResponseContentTypeName, requests: r.count })),
	};
}

// Plano B: dados diários agregados (sem filtro de tipo e sem 24h).
async function loadRollup(token: string, zoneTag: string, period: PeriodKey) {
	const days = PERIODS[period].hours / 24;
	const to = new Date();
	const from = new Date(to.getTime() - (days - 1) * 86400_000);
	const data = await gql(token, ROLLUP_QUERY, { zoneTag, from: isoDate(from), to: isoDate(to) });
	const groups: any[] = data?.viewer?.zones?.[0]?.httpRequests1dGroups ?? [];

	const add = <K>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v);
	const countries = new Map<string, number>();
	const status = new Map<number, number>();
	const content = new Map<string, number>();
	let bytes = 0;
	let cachedBytes = 0;

	const buckets = emptyBuckets(to, period);
	for (const g of groups) {
		const s = g.sum;
		bytes += s.bytes;
		cachedBytes += s.cachedBytes;
		for (const c of s.countryMap ?? []) add(countries, c.clientCountryName, c.requests);
		for (const r of s.responseStatusMap ?? []) add(status, r.edgeResponseStatus, r.requests);
		for (const c of s.contentTypeMap ?? []) add(content, c.edgeResponseContentTypeName, c.requests);
		buckets.set(g.dimensions.date, {
			t: g.dimensions.date,
			requests: s.requests,
			cachedRequests: s.cachedRequests,
			visits: g.uniq.uniques,
			bytes: s.bytes,
		});
	}
	const series = [...buckets.values()].sort((a, b) => a.t.localeCompare(b.t));
	const top = <K>(m: Map<K, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

	return {
		source: 'rollup',
		visitsLabel: 'Visitantes únicos',
		totals: {
			requests: series.reduce((s, x) => s + x.requests, 0),
			cachedRequests: series.reduce((s, x) => s + x.cachedRequests, 0),
			visits: series.reduce((s, x) => s + x.visits, 0),
			bytes,
			cachedBytes,
		},
		series,
		countries: top(countries).map(([code, requests]) => ({ code, requests })),
		status: top(status).map(([code, requests]) => ({ code, requests })),
		contentTypes: top(content).map(([type, requests]) => ({ type, requests })),
	};
}

// No plano Free só existe o dataset de eventos individuais (firewallEventsAdaptive);
// a contagem por ação/origem é feita aqui. Nenhum dado do evento (IP, caminho) sai do Worker.
const SECURITY_LIMIT = 1000;
async function loadSecurity(token: string, zoneTag: string, period: PeriodKey) {
	const until = new Date();
	const since = new Date(until.getTime() - PERIODS[period].hours * 3600_000);
	try {
		const data = await gql(token, SECURITY_QUERY, { zoneTag, since: since.toISOString(), until: until.toISOString() });
		const rows: { action: string; source: string; sampleInterval?: number }[] = data?.viewer?.zones?.[0]?.firewallEventsAdaptive ?? [];
		const counts = new Map<string, { action: string; source: string; count: number }>();
		for (const r of rows) {
			const key = `${r.action}|${r.source}`;
			const cur = counts.get(key) ?? { action: r.action, source: r.source, count: 0 };
			cur.count += r.sampleInterval ?? 1; // cada linha amostrada representa N eventos
			counts.set(key, cur);
		}
		const items = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 20);
		return { items, truncated: rows.length >= SECURITY_LIMIT, error: null };
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		console.warn('metrics: eventos de segurança indisponíveis', error);
		return { items: null, truncated: false, error };
	}
}

const json = (body: unknown, status = 200, maxAge = CACHE_SECONDS) =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': `public, max-age=${maxAge}`,
		},
	});

export const GET: APIRoute = async ({ locals, request }) => {
	const env = (locals.runtime?.env ?? {}) as Env;
	if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) {
		return json({ error: 'Painel ainda não configurado (CF_API_TOKEN / CF_ZONE_ID).' }, 503, 60);
	}

	const url = new URL(request.url);
	const period = (url.searchParams.get('period') ?? '30d') as PeriodKey;
	const type = url.searchParams.get('type') ?? 'all';
	if (!(period in PERIODS) || !(type in TYPES)) {
		return json({ error: 'Filtro inválido.' }, 400, 60);
	}

	// Cache da borda: no máximo uma consulta à API a cada 15 minutos por combinação de filtros.
	const cache = (globalThis as any).caches?.default as Cache | undefined;
	const cacheKey = new Request(new URL(`/api/metrics?v=2&period=${period}&type=${type}`, url).toString());
	const hit = await cache?.match(cacheKey);
	if (hit) return hit;

	try {
		let traffic;
		try {
			traffic = await loadAdaptive(env.CF_API_TOKEN, env.CF_ZONE_ID, period, type);
		} catch (err) {
			// Se o dataset detalhado não estiver disponível, mostra o agregado diário (só "Todas", 7 ou 30 dias).
			if (type !== 'all' || PERIODS[period].granularity === 'hour') throw err;
			console.warn('metrics: dataset adaptativo indisponível, usando agregado diário', err);
			traffic = await loadRollup(env.CF_API_TOKEN, env.CF_ZONE_ID, period);
		}
		const sec = await loadSecurity(env.CF_API_TOKEN, env.CF_ZONE_ID, period);
		const until = new Date();
		const res = json({
			generatedAt: until.toISOString(),
			period: {
				key: period,
				label: PERIODS[period].label,
				granularity: PERIODS[period].granularity,
				from: new Date(until.getTime() - PERIODS[period].hours * 3600_000).toISOString(),
				to: until.toISOString(),
			},
			type,
			typeLabel: TYPES[type].label,
			...traffic,
			security: sec.items,
			securityTruncated: sec.truncated,
			securityError: sec.error,
		});
		await cache?.put(cacheKey, res.clone());
		return res;
	} catch (err) {
		console.error('metrics: falha ao consultar a API da Cloudflare', err);
		const detail = err instanceof Error ? err.message : '';
		return json({ error: `Não foi possível consultar a API da Cloudflare agora. ${detail}`.trim() }, 502, 60);
	}
};
