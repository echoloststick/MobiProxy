// SMFX Proxy -- Cloudflare Worker entry (ES Module). Runs the whole proxy; no Render origin needed.
// Render can keep running main.js (Express) in parallel; this file is what Cloudflare executes (see wrangler.jsonc).
//
// Routes: GET /health | GET /get | GET /games, /playergames (userId or userIds=1,2,3), /groupgames, /gameinfo
//         GET /asset (parsed with asset-parsers.js) | POST /publish (built with rbxl-builder.js)
//         POST /batch (many GET lookups in one request, used by SMFXProxyHub) | POST /publishmodel (model upload, see model-publish.js)
//         POST /createplace (new place or subplace with the player's cookie, see create-place.js; never stored)
// Requires the "nodejs_compat" flag (Buffer / zlib used by the two shared modules).
// Optional bindings: ASSET_CACHE (KV) caches /asset results; OPEN_CLOUD_API_KEY (secret) is the fallback
// API key for /asset when the player does not send one.

import { buildRBXL } from './rbxl-builder.js';
import { extractAssetTreesFromXML, extractAssetTreesFromBinary } from './asset-parsers.js';
import { handleWorker as handlePublishModel } from './model-publish.js';
import { handleMcp } from './mcp-relay.js';
import { handleCreatePlace } from './create-place.js';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

export { McpRelay } from './mcp-relay.js';

const GAMES_PAGE_LIMIT = 50;
const MAX_GAMES_PAGES = 10;
const MAX_BATCH_USERS = 50;
const BATCH_CONCURRENCY = 5;
const ASSET_CACHE_TTL_SECONDS = 60 * 60 * 24 * 7;
const ASSET_CACHE_MAX_CHARS = 20 * 1024 * 1024;
const PUBLISH_HOST = 'apis.roblox.com';
const GAMES_CACHE_TTL_SECONDS = 60;
const GAME_INFO_CACHE_TTL_SECONDS = 300;
const GET_CACHE_TTL_SECONDS = 600;

function jsonResponse(data, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
	});
}

function isPositiveInteger(value) {
	return value != null && /^\d+$/.test(String(value));
}

function gameIconUri(universeId) {
	return `rbxthumb://type=GameIcon&id=${universeId}&w=150&h=150`;
}

// ---------------------------------------------------------------------------
// Roblox requests: retry on rate limits (HTTP 429) and short-lived in-memory cache
// ---------------------------------------------------------------------------
// Roblox rate-limits per IP address and Cloudflare Workers share egress IPs, so 429 responses are
// common. Requests are retried with a short backoff, and successful anonymous responses are kept in
// memory for a few minutes (per isolate) so repeated lookups do not hit Roblox again.

const RETRY_DELAYS_MS = [300, 800, 1600];
const MAX_RETRY_AFTER_MS = 2500;
const MEMORY_CACHE_MAX_ENTRIES = 200;
const memoryCache = new Map();

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, init) {
	for (let attempt = 0; ; attempt++) {
		const response = await fetch(url, init);
		if (response.status !== 429 || attempt >= RETRY_DELAYS_MS.length) return response;

		const retryAfter = Number(response.headers.get('retry-after'));
		const waitMs =
			Number.isFinite(retryAfter) && retryAfter > 0
				? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
				: RETRY_DELAYS_MS[attempt];
		try {
			await response.body?.cancel();
		} catch (e) {
			// Body already consumed or closed.
		}
		await sleep(waitMs + Math.random() * 150);
	}
}

// Returns { status, ok, contentType, body } with the body already read as text.
// Responses are cached only for anonymous requests (no API key) that succeeded.
async function robloxGet(target, { headers = {}, ttlSeconds = 0 } = {}) {
	const cacheable = ttlSeconds > 0 && Object.keys(headers).length === 0;

	if (cacheable) {
		const hit = memoryCache.get(target);
		if (hit && hit.expires > Date.now()) return hit.value;
		if (hit) memoryCache.delete(target);
	}

	const upstream = await fetchWithRetry(target, { method: 'GET', headers });
	const value = {
		status: upstream.status,
		ok: upstream.ok,
		contentType: upstream.headers.get('content-type') || 'application/json',
		body: await upstream.text(),
	};

	if (cacheable && value.ok) {
		if (memoryCache.size >= MEMORY_CACHE_MAX_ENTRIES) memoryCache.delete(memoryCache.keys().next().value);
		memoryCache.set(target, { value, expires: Date.now() + ttlSeconds * 1000 });
	}
	return value;
}

function rateLimitedResponse() {
	return jsonResponse({ error: 'Roblox rate limit reached (HTTP 429). Please try again in a few seconds.' }, 429);
}

// ---------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------

async function fetchGamesPaged(baseUrl) {
	const games = [];
	let cursor = '';
	let page = 0;

	do {
		const cursorParam = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
		const upstream = await robloxGet(`${baseUrl}${cursorParam}`, { ttlSeconds: GAMES_CACHE_TTL_SECONDS });
		if (!upstream.ok) break;

		const body = JSON.parse(upstream.body);
		for (const item of body.data || []) {
			if (item && item.id != null) {
				const placeId = item.rootPlace && item.rootPlace.id != null ? item.rootPlace.id : null;
				games.push({ id: item.id, name: item.name || `Game ${item.id}`, placeId });
			}
		}

		cursor = body.nextPageCursor || '';
		page += 1;
	} while (cursor && page < MAX_GAMES_PAGES);

	return games;
}

function withIcons(games) {
	for (const game of games) game.icon = gameIconUri(game.id);
	return games;
}

async function handleGames(url, kind) {
	const param = kind === 'groups' ? 'groupId' : 'userId';
	const value = url.searchParams.get(param);
	if (!isPositiveInteger(value)) {
		return jsonResponse({ error: `missing or invalid ${param} query parameter` }, 400);
	}

	const base =
		kind === 'groups'
			? `https://games.roblox.com/v2/groups/${value}/games?accessFilter=2&limit=${GAMES_PAGE_LIMIT}&sortOrder=Asc`
			: `https://games.roblox.com/v2/users/${value}/games?limit=${GAMES_PAGE_LIMIT}&sortOrder=Asc`;

	try {
		const games = await fetchGamesPaged(base);
		return jsonResponse({ games: kind === 'plain' ? games : withIcons(games) });
	} catch (e) {
		return jsonResponse({ error: `upstream request failed: ${e.message}` }, 502);
	}
}

// Batch lookup: /playergames?userIds=1,2,3 -> { users: { "1": [games], "2": [games], "3": null } }
// A user whose lookup fails is returned as null so one bad id does not fail the whole batch.
async function handleBatchPlayerGames(url) {
	const ids = [...new Set((url.searchParams.get('userIds') || '').split(',').map((s) => s.trim()).filter(Boolean))];
	if (ids.length === 0 || !ids.every(isPositiveInteger)) {
		return jsonResponse({ error: 'missing or invalid userIds query parameter (comma-separated positive integers)' }, 400);
	}
	if (ids.length > MAX_BATCH_USERS) {
		return jsonResponse({ error: `too many userIds (maximum ${MAX_BATCH_USERS} per request)` }, 400);
	}

	const users = {};
	let next = 0;
	const worker = async () => {
		while (next < ids.length) {
			const id = ids[next++];
			try {
				const base = `https://games.roblox.com/v2/users/${id}/games?limit=${GAMES_PAGE_LIMIT}&sortOrder=Asc`;
				users[id] = withIcons(await fetchGamesPaged(base));
			} catch (e) {
				console.warn(`[SMFX Proxy] Games lookup failed for user ${id}: ${e.message}`);
				users[id] = null;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, ids.length) }, worker));
	return jsonResponse({ users });
}

// Batch lookup: /gameinfo?universeIds=1,2,3 -> { games: { "1": { name, icon, placeId }, ... } }
// One Roblox request serves the whole batch. Ids Roblox does not return keep name/placeId null (icon is always set).
async function handleBatchGameInfo(url) {
	const ids = [...new Set((url.searchParams.get('universeIds') || '').split(',').map((s) => s.trim()).filter(Boolean))];
	if (ids.length === 0 || !ids.every(isPositiveInteger)) {
		return jsonResponse({ error: 'missing or invalid universeIds query parameter (comma-separated positive integers)' }, 400);
	}
	if (ids.length > MAX_BATCH_USERS) {
		return jsonResponse({ error: `too many universeIds (maximum ${MAX_BATCH_USERS} per request)` }, 400);
	}

	const games = {};
	for (const id of ids) games[id] = { name: null, icon: gameIconUri(id), placeId: null };

	try {
		const upstream = await robloxGet(`https://games.roblox.com/v1/games?universeIds=${ids.join(',')}`, {
			ttlSeconds: GAME_INFO_CACHE_TTL_SECONDS,
		});
		if (upstream.ok) {
			const body = JSON.parse(upstream.body);
			for (const entry of body.data || []) {
				const target = entry && games[entry.id];
				if (target) {
					target.name = entry.name || null;
					target.placeId = entry.rootPlaceId || null;
				}
			}
		}
	} catch (e) {
		console.warn(`[SMFX Proxy] Batch game info lookup failed: ${e.message}`);
	}
	return jsonResponse({ games });
}

async function handleGameInfo(url) {
	const universeId = url.searchParams.get('universeId');
	if (!isPositiveInteger(universeId)) {
		return jsonResponse({ error: 'missing or invalid universeId query parameter' }, 400);
	}

	let name = null;
	let placeId = null;
	try {
		const upstream = await robloxGet(`https://games.roblox.com/v1/games?universeIds=${universeId}`, {
			ttlSeconds: GAME_INFO_CACHE_TTL_SECONDS,
		});
		if (upstream.ok) {
			const body = JSON.parse(upstream.body);
			const entry = body.data && body.data[0];
			name = (entry && entry.name) || null;
			placeId = (entry && entry.rootPlaceId) || null;
		}
	} catch (e) {
		// Name stays null; the icon is still returned.
	}

	return jsonResponse({ name, icon: gameIconUri(universeId), placeId });
}

async function handleGet(request, url) {
	const target = url.searchParams.get('url');
	if (!target) return jsonResponse({ error: 'missing url query parameter' }, 400);

	let host = '';
	try {
		host = new URL(target).hostname;
	} catch (e) {
		// Invalid URL: host stays empty and is rejected below.
	}
	if (host !== 'roblox.com' && !host.endsWith('.roblox.com')) {
		return jsonResponse({ error: 'host not allowed' }, 403);
	}

	const headers = {};
	const apiKey = request.headers.get('x-api-key');
	if (apiKey) headers['x-api-key'] = apiKey;

	try {
		// Requests with an API key are never cached (the answer may depend on the key owner).
		const upstream = await robloxGet(target, { headers, ttlSeconds: GET_CACHE_TTL_SECONDS });
		if (upstream.status === 429) return rateLimitedResponse();
		return new Response(upstream.body, {
			status: upstream.status,
			headers: { 'Content-Type': upstream.contentType },
		});
	} catch (e) {
		return jsonResponse({ error: `upstream request failed: ${e.message}` }, 502);
	}
}

// ---------------------------------------------------------------------------
// Asset (Toolbox importer)
// ---------------------------------------------------------------------------

function normalizeAssetType(raw) {
	if (!raw) return null;
	const s = String(raw).toLowerCase();
	if (s.includes('decal') || s.includes('image')) return 'Decal';
	if (s.includes('model') || s.includes('meshpart')) return 'Model';
	return String(raw);
}

async function gunzip(bytes) {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	return Buffer.from(await new Response(stream).arrayBuffer());
}

async function fetchAssetMetadata(id, apiKey) {
	try {
		const res = await fetchWithRetry(`https://apis.roblox.com/assets/v1/assets/${id}`, { headers: { 'x-api-key': apiKey } });
		if (res.ok) return await res.json();
		console.warn(`[SMFX Proxy] Asset metadata request failed for id ${id}: HTTP ${res.status}`);
	} catch (e) {
		console.warn(`[SMFX Proxy] Asset metadata request error for id ${id}: ${e.message}`);
	}
	return null;
}

async function downloadAssetBytes(id, apiKey, diag) {
	if (apiKey) {
		try {
			const locRes = await fetchWithRetry(`https://apis.roblox.com/asset-delivery-api/v1/assetId/${id}`, {
				headers: { 'x-api-key': apiKey },
			});
			if (locRes.ok) {
				const locData = await locRes.json();
				if (locData.location) {
					const fileRes = await fetch(locData.location);
					if (fileRes.ok) {
						let raw = Buffer.from(await fileRes.arrayBuffer());
						// The CDN sometimes sends a gzip body without the Content-Encoding header.
						if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
							try { raw = await gunzip(raw); } catch (e) { /* keep the raw bytes */ }
						}
						return raw;
					}
				}
			} else {
				console.warn(`[SMFX Proxy] Asset delivery request failed for id ${id}: HTTP ${locRes.status}`);
				if (diag) {
					let detail = '';
					try { detail = (await locRes.text()).slice(0, 160); } catch (e) { /* no body */ }
					diag.delivery = `HTTP ${locRes.status} ${detail}`.trim();
				}
			}
		} catch (e) {
			console.warn(`[SMFX Proxy] Asset delivery request error for id ${id}: ${e.message}`);
		}
	} else {
		console.warn(`[SMFX Proxy] Asset ${id}: no API key received; Roblox requires authentication to download asset content.`);
	}

	// Legacy anonymous endpoint: kept in case Roblox reverts the authentication requirement.
	try {
		const res = await fetch(`https://assetdelivery.roblox.com/v1/asset/?id=${id}`);
		if (res.ok) return Buffer.from(await res.arrayBuffer());
		console.warn(`[SMFX Proxy] Legacy asset download failed for id ${id}: HTTP ${res.status}`);
		if (diag) diag.legacy = `HTTP ${res.status}`;
	} catch (e) {
		console.warn(`[SMFX Proxy] Legacy asset download error for id ${id}: ${e.message}`);
	}
	return null;
}

async function loadAsset(id, apiKey, keySource) {
	// diag tells the game whether the key arrived and what Roblox answered, so failures can be diagnosed from the Output.
	const diag = { keyReceived: Boolean(apiKey), keySource: keySource || 'none', keyLength: apiKey ? apiKey.length : 0 };
	const meta = apiKey ? await fetchAssetMetadata(id, apiKey) : null;
	const buf = await downloadAssetBytes(id, apiKey, diag);

	let format = null;
	let trees = [];
	const hasContent = Boolean(buf && buf.length > 0);

	if (hasContent) {
		const head = buf.subarray(0, 8).toString('latin1');
		try {
			if (head === '<roblox!') {
				format = 'binary';
				trees = extractAssetTreesFromBinary(buf);
			} else if (head.startsWith('<roblox')) {
				format = 'xml';
				trees = extractAssetTreesFromXML(buf.toString('utf8'));
			}
		} catch (e) {
			console.warn(`[SMFX Proxy] Asset ${id} could not be parsed: ${e.message}`);
			trees = [];
		}
	}

	return {
		assetType: normalizeAssetType(meta && (meta.assetType || meta.AssetType)),
		displayName: (meta && (meta.displayName || meta.name)) || null,
		hasContent,
		format,
		trees,
		diag,
	};
}

async function handleAsset(request, env, ctx, url) {
	const id = url.searchParams.get('id');
	if (!isPositiveInteger(id)) return jsonResponse({ error: 'missing or invalid id query parameter' }, 400);

	const playerKey = request.headers.get('x-api-key');

	// Results fetched with a player key may be private assets: never cache or serve those from cache.
	const cacheable = Boolean(env.ASSET_CACHE) && !playerKey;
	const cacheKey = `asset:${id}`;

	if (cacheable) {
		try {
			const hit = await env.ASSET_CACHE.get(cacheKey, 'stream');
			if (hit) {
				return new Response(hit, { headers: { 'Content-Type': 'application/json', 'X-Mobi-Cache': 'HIT' } });
			}
		} catch (e) {
			// Cache read failed: load the asset normally.
		}
	}

	let result;
	try {
		result = await loadAsset(id, playerKey || env.OPEN_CLOUD_API_KEY || null, playerKey ? 'player' : (env.OPEN_CLOUD_API_KEY ? 'worker' : 'none'));
	} catch (e) {
		return jsonResponse({ error: `asset processing failed: ${e.message}` }, 500);
	}

	const body = JSON.stringify(result);
	if (cacheable && result.hasContent && body.length <= ASSET_CACHE_MAX_CHARS) {
		ctx.waitUntil(env.ASSET_CACHE.put(cacheKey, body, { expirationTtl: ASSET_CACHE_TTL_SECONDS }).catch(() => {}));
	}

	return new Response(body, { headers: { 'Content-Type': 'application/json', 'X-Mobi-Cache': cacheable ? 'MISS' : 'BYPASS' } });
}

// ---------------------------------------------------------------------------
// Publish (builds the binary place file and uploads it through Open Cloud)
// ---------------------------------------------------------------------------

const RBXL_MAGIC = '<roblox!';

function validatePublishUrl(rawUrl) {
	let publishUrl;
	try {
		publishUrl = new URL(rawUrl);
	} catch (e) {
		return { error: jsonResponse({ error: 'invalid upload url' }, 400) };
	}
	if (publishUrl.protocol !== 'https:' || publishUrl.hostname !== PUBLISH_HOST) {
		return { error: jsonResponse({ error: 'upload host not allowed' }, 403) };
	}
	return { url: publishUrl };
}

// Two request shapes are accepted:
//  1. Binary .rbxl built in-game: the Open Cloud upload URL comes in the "url" query parameter (Roblox rejects "?"
//     in header values) or the x-publish-url header. The file is forwarded as is.
//  2. JSON { objects, defaults, url }: the place file is built here (fallback converter).
async function handlePublish(request) {
	const apiKey = request.headers.get('x-api-key');
	if (!apiKey) return jsonResponse({ error: 'missing x-api-key header' }, 400);

	// The body is read once and recognized by its content (a binary place file starts with "<roblox!"), not by the
	// Content-Type header, because HTTP clients can change that header.
	const bytes = new Uint8Array(await request.arrayBuffer());
	const isBinary = new TextDecoder('latin1').decode(bytes.subarray(0, RBXL_MAGIC.length)) === RBXL_MAGIC;
	let target;
	let fileBody;

	if (isBinary) {
		const rawUrl = request.headers.get('x-publish-url') || new URL(request.url).searchParams.get('url');
		if (!rawUrl) return jsonResponse({ error: 'missing upload url (url query parameter)' }, 400);

		const checked = validatePublishUrl(rawUrl);
		if (checked.error) return checked.error;
		target = checked.url;
		fileBody = bytes;
	} else {
		let payload;
		try {
			payload = JSON.parse(new TextDecoder().decode(bytes));
		} catch (e) {
			return jsonResponse({ error: 'invalid body: expected a binary .rbxl file or a JSON payload' }, 400);
		}
		if (!payload || !payload.objects || !payload.url) {
			return jsonResponse({ error: 'missing objects or url in JSON body' }, 400);
		}

		const checked = validatePublishUrl(payload.url);
		if (checked.error) return checked.error;
		target = checked.url;

		try {
			// Uncompressed chunks: about 3x less CPU per build, and outbound traffic from Cloudflare is free.
			const built = buildRBXL(payload.objects, payload.defaults, { compress: false }).buffer;
			fileBody = new Uint8Array(built.buffer, built.byteOffset, built.byteLength);
		} catch (e) {
			console.error(`[SMFX Proxy] Binary place build failed: ${e.message}`);
			return jsonResponse({ error: `failed to build the place file: ${e.message}` }, 500);
		}
	}

	try {
		const upstream = await fetch(target.toString(), {
			method: 'POST',
			headers: { 'x-api-key': apiKey, 'Content-Type': 'application/octet-stream' },
			body: fileBody,
		});
		const body = await upstream.text();
		return new Response(body, {
			status: upstream.status,
			headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json' },
		});
	} catch (e) {
		return jsonResponse({ error: `upstream request failed: ${e.message}` }, 502);
	}
}

// ---------------------------------------------------------------------------
// Batch: POST /batch { requests: [ { id, path, headers? } ] } -> { results: [ { id, status, contentType, body } ] }
// One request carries many GET lookups (see SMFXProxyHub in the game). Each item runs through the normal router.
// ---------------------------------------------------------------------------

const BATCH_MAX_WEIGHT = 20; // keeps CPU time and subrequests of one invocation bounded
const BATCH_ITEM_CONCURRENCY = 4;
const BATCH_PATH_WEIGHTS = { '/get': 1, '/gameinfo': 1, '/games': 2, '/playergames': 2, '/groupgames': 2, '/asset': 10 };

async function handleBatch(request, env, ctx) {
	let payload;
	try {
		payload = await request.json();
	} catch (e) {
		return jsonResponse({ error: 'invalid JSON body' }, 400);
	}
	const items = payload && payload.requests;
	if (!Array.isArray(items) || items.length === 0) return jsonResponse({ error: 'missing requests array' }, 400);

	const origin = new URL(request.url).origin;
	const targets = [];
	let weight = 0;
	for (const item of items) {
		let target = null;
		try {
			target = new URL(String(item && item.path), origin);
		} catch (e) {
			// Rejected below.
		}
		const cost = target && target.origin === origin ? BATCH_PATH_WEIGHTS[target.pathname] : 0;
		if (!cost) return jsonResponse({ error: 'path not allowed in a batch' }, 400);
		weight += cost;
		targets.push(target);
	}
	if (weight > BATCH_MAX_WEIGHT) return jsonResponse({ error: `batch too large (maximum weight ${BATCH_MAX_WEIGHT})` }, 400);

	const results = new Array(items.length);
	let next = 0;
	const runner = async () => {
		while (next < items.length) {
			const index = next++;
			const id = items[index].id;
			try {
				const headers = {};
				const key = items[index].headers && items[index].headers['x-api-key'];
				if (typeof key === 'string' && key) headers['x-api-key'] = key;
				const res = await route(new Request(targets[index].toString(), { method: 'GET', headers }), env, ctx);
				results[index] = {
					id,
					status: res.status,
					contentType: res.headers.get('content-type') || 'application/json',
					body: await res.text(),
				};
			} catch (e) {
				results[index] = { id, status: 502, contentType: 'application/json', body: JSON.stringify({ error: `batch item failed: ${e.message}` }) };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(BATCH_ITEM_CONCURRENCY, items.length) }, runner));
	return jsonResponse({ results });
}

// ---------------------------------------------------------------------------
// Legacy save format "MZ1:br:..." (SMFXSaveCodecLegacy): chunks are brotli compressed and carried as base64url text.
// Old saves still need /decompress to be opened.
// ---------------------------------------------------------------------------

const COMPRESS_MAX_BYTES = 1000000;
const DECOMPRESS_MAX_BYTES = 4000000;

async function handleCompress(request) {
	const input = Buffer.from(await request.arrayBuffer());
	if (input.length === 0 || input.length > COMPRESS_MAX_BYTES) return jsonResponse({ error: 'invalid body size' }, 400);
	const output = brotliCompressSync(input, {
		params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.length },
	});
	return new Response(output.toString('base64url'), { headers: { 'Content-Type': 'text/plain' } });
}

async function handleDecompress(request) {
	const text = (await request.text()).trim();
	if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length > COMPRESS_MAX_BYTES * 2) return jsonResponse({ error: 'invalid body' }, 400);
	try {
		const output = brotliDecompressSync(Buffer.from(text, 'base64url'), { maxOutputLength: DECOMPRESS_MAX_BYTES });
		return new Response(output, { headers: { 'Content-Type': 'application/octet-stream' } });
	} catch (e) {
		return jsonResponse({ error: 'decompression failed' }, 400);
	}
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route(request, env, ctx) {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path.startsWith('/mcp/')) return handleMcp(request, env, url);

		if (request.method === 'GET') {
			if (path === '/health') return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
			if (path === '/get') return handleGet(request, url);
			if (path === '/games') return handleGames(url, 'plain');
			if (path === '/playergames') {
				return url.searchParams.has('userIds') ? handleBatchPlayerGames(url) : handleGames(url, 'users');
			}
			if (path === '/groupgames') return handleGames(url, 'groups');
			if (path === '/gameinfo') {
				return url.searchParams.has('universeIds') ? handleBatchGameInfo(url) : handleGameInfo(url);
			}
			if (path === '/asset') return handleAsset(request, env, ctx, url);
		}
		if (request.method === 'POST' && path === '/batch') return handleBatch(request, env, ctx);
		if (request.method === 'POST' && path === '/compress') return handleCompress(request);
		if (request.method === 'POST' && path === '/decompress') return handleDecompress(request);
		if (request.method === 'POST' && path === '/publish') return handlePublish(request);
		if (request.method === 'POST' && path === '/publishmodel') return handlePublishModel(request);
		if (request.method === 'POST' && path === '/createplace') return handleCreatePlace(request);

				return jsonResponse({ error: 'not found' }, 404);
}

export default {
	fetch(request, env, ctx) {
		return route(request, env, ctx);
	},
};
