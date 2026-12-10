// Endpoint que alimenta a página /dashboards.
//
// Consulta a GraphQL Analytics API da Cloudflare com um token só de leitura
// e devolve apenas números agregados (nada de IPs ou dados de visitantes).
// A resposta fica em cache por CACHE_SECONDS para não gastar o limite da API
// (300 consultas a cada 5 minutos por token).
//
// Variáveis necessárias no Worker (Settings → Variables and Secrets, tipo "Secret"):
//   CF_API_TOKEN  token com permissão Zone → Analytics → Read para a zona do site
//   CF_ZONE_ID    ID da zona (aparece na visão geral do domínio no painel)
import type { APIRoute } from 'astro';

export const prerender = false;

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const CACHE_SECONDS = 900; // 15 minutos
const DAYS = 30;

type Env = { CF_API_TOKEN?: string; CF_ZONE_ID?: string };

const TRAFFIC_QUERY = `
query Traffic($zoneTag: string!, $from: Date!, $to: Date!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequests1dGroups(limit: 40, filter: { date_geq: $from, date_leq: $to }, orderBy: [date_ASC]) {
        dimensions { date }
        sum {
          requests
          cachedRequests
          bytes
          cachedBytes
          pageViews
          threats
          countryMap { clientCountryName requests threats }
          responseStatusMap { edgeResponseStatus requests }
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
      firewallEventsAdaptiveGroups(limit: 20, filter: { datetime_geq: $since, datetime_leq: $until }, orderBy: [count_DESC]) {
        count
        dimensions { action source }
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

async function loadTraffic(token: string, zoneTag: string) {
	const to = new Date();
	const from = new Date(to.getTime() - (DAYS - 1) * 86400_000);
	const data = await gql(token, TRAFFIC_QUERY, { zoneTag, from: isoDate(from), to: isoDate(to) });
	const groups: any[] = data?.viewer?.zones?.[0]?.httpRequests1dGroups ?? [];

	const countries = new Map<string, { requests: number; threats: number }>();
	const status = new Map<number, number>();
	const totals = { requests: 0, cachedRequests: 0, bytes: 0, cachedBytes: 0, pageViews: 0, threats: 0, uniques: 0 };

	const daily = groups.map((g) => {
		const s = g.sum;
		totals.requests += s.requests;
		totals.cachedRequests += s.cachedRequests;
		totals.bytes += s.bytes;
		totals.cachedBytes += s.cachedBytes;
		totals.pageViews += s.pageViews;
		totals.threats += s.threats;
		totals.uniques += g.uniq.uniques;
		for (const c of s.countryMap ?? []) {
			const cur = countries.get(c.clientCountryName) ?? { requests: 0, threats: 0 };
			cur.requests += c.requests;
			cur.threats += c.threats;
			countries.set(c.clientCountryName, cur);
		}
		for (const r of s.responseStatusMap ?? []) {
			status.set(r.edgeResponseStatus, (status.get(r.edgeResponseStatus) ?? 0) + r.requests);
		}
		return {
			date: g.dimensions.date,
			requests: s.requests,
			cachedRequests: s.cachedRequests,
			pageViews: s.pageViews,
			uniques: g.uniq.uniques,
			threats: s.threats,
			bytes: s.bytes,
		};
	});

	return {
		period: { from: isoDate(from), to: isoDate(to) },
		totals,
		daily,
		countries: [...countries.entries()]
			.map(([code, v]) => ({ code, ...v }))
			.sort((a, b) => b.requests - a.requests)
			.slice(0, 10),
		status: [...status.entries()]
			.map(([code, requests]) => ({ code, requests }))
			.sort((a, b) => b.requests - a.requests)
			.slice(0, 10),
	};
}

// Eventos de segurança: tenta 30 dias; se o plano não permitir, tenta 24 horas.
async function loadSecurity(token: string, zoneTag: string) {
	const until = new Date();
	for (const [label, hours] of [
		['30 dias', 24 * 30],
		['7 dias', 24 * 7],
		['24 horas', 24],
	] as const) {
		const since = new Date(until.getTime() - hours * 3600_000);
		try {
			const data = await gql(token, SECURITY_QUERY, {
				zoneTag,
				since: since.toISOString(),
				until: until.toISOString(),
			});
			const rows: any[] = data?.viewer?.zones?.[0]?.firewallEventsAdaptiveGroups ?? [];
			return {
				window: label,
				items: rows.map((r) => ({ action: r.dimensions.action, source: r.dimensions.source, count: r.count })),
			};
		} catch {
			// tenta a próxima janela
		}
	}
	return null;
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

	// Cache da borda: uma consulta à API a cada 15 minutos, no máximo, por data center.
	const cache = (globalThis as any).caches?.default as Cache | undefined;
	const cacheKey = new Request(new URL('/api/metrics?v=1', request.url).toString());
	const hit = await cache?.match(cacheKey);
	if (hit) return hit;

	try {
		const [traffic, security] = await Promise.all([
			loadTraffic(env.CF_API_TOKEN, env.CF_ZONE_ID),
			loadSecurity(env.CF_API_TOKEN, env.CF_ZONE_ID),
		]);
		const res = json({ generatedAt: new Date().toISOString(), ...traffic, security });
		await cache?.put(cacheKey, res.clone());
		return res;
	} catch (err) {
		console.error('metrics: falha ao consultar a API da Cloudflare', err);
		return json({ error: 'Não foi possível consultar a API da Cloudflare agora.' }, 502, 60);
	}
};
