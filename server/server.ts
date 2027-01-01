#!/usr/bin/env bun

// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: Copyright © 2026 Lucca M. A. Pellegrini <lucca@verticordia.com>

// server.ts: serves the site, and makes the preview cards for shared markers on demand.
//
//   bun server/server.ts [--port 8080] [--host 127.0.0.1] [--debug]
//
// Plain files are served as they are. Two routes are added:
//   /maps/<game>/?loc=<id>&map=<map>        the game page, with that marker's own preview tags. The page itself
//                                           opens the marker (see map.ts), so people get the same view.
//   /cards/share/<game>/<map>/<id>.jpg      that marker's card. Rendered the first time it is asked for, then
//                                           cached in cache/share/ and served from there. A changed marker (or
//                                           a changed category or game colour) gets a new card.
//   /maps/<game>/<map>/tiles/<set>/...      a map tile: the stored one, else the one in cache/tiles/, else made from the
//                                           four tiles of the next zoom and cached (see tile-service.ts).
//
// The static homepage and game cards still come from make-cards.ts. Share cards need Chromium and ImageMagick,
// like make-cards.ts. The address in tags comes from site.json when it is set, otherwise from the request.

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { buildClient } from "../scripts/build.ts";
import { createServerDashboard } from "../scripts/tui/server-dashboard.ts";
import { unpackMarker } from "../src/shared/share-link.ts";
import type { GameMeta, TilesetMeta } from "../src/shared/types.ts";
import { acceptsEncoding, createApi, type WsData } from "./api.ts";
import {
	categoryIcon,
	chromePath,
	drawCard,
	esc,
	exists,
	gameFavicon,
	gameThemeColor,
	loadGames,
	markerHtml,
	officialIcon,
	plainText,
	PUBLIC,
	REPO,
	resolveSafeMediaFile,
	socialTags,
	withHead,
} from "./cards.ts";
import type { LoadedGame, MarkerCardInfo } from "./cards.ts";
import { isValidPackSlug, streamOfflinePack } from "./offline-pack.ts";
import { resolveClientIp } from "./rate-limit.ts";
import { captureRequestError, flushSentry, initSentry, sentryTestErrorMessage, sentryVerifyEnabled } from "./sentry.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_TARGET_BYTES, parseSize, TileCache } from "./tile-cache.ts";
import { createTileService } from "./tile-service.ts";

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".avif": "image/avif",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".webmanifest": "application/manifest+json; charset=utf-8",
};
const TEXT = /^text\/|javascript|json|css|svg|manifest/;

const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const HOST = opt("host", "127.0.0.1"),
	PORT = Number(opt("port", "8080"));

// the configured address, if there is a real one; otherwise the address the request came in on
let siteUrlCache: { at: number; url: string | null } | null = null;
const configuredSite = async (): Promise<string | null> => {
	if (process.env.SITE_URL) {
		const site = process.env.SITE_URL.replace(/\/+$/, "");
		return /^https?:\/\/[^/]+$/.test(site) && !site.includes("YOUR-DOMAIN") ? site : null;
	}
	if (siteUrlCache && Date.now() - siteUrlCache.at < 30000) return siteUrlCache.url;
	try {
		const raw = String((await Bun.file(path.join(REPO, "site.json")).json()).url || "");
		const site = raw.replace(/\/+$/, "");
		const url = /^https?:\/\/[^/]+$/.test(site) && !site.includes("YOUR-DOMAIN") ? site : null;
		siteUrlCache = { at: Date.now(), url };
		return url;
	} catch {
		return siteUrlCache?.url ?? null;
	}
};
const siteOrigin = async (req: Request): Promise<string> =>
	(await configuredSite()) || `${new URL(req.url).protocol}//${req.headers.get("host") || "localhost"}`;

/* ---------- caches: the game list (short time), map data (by file date), chrome (once), renders (once) ---------- */

const GAMES_CACHE_TTL_MS = 5 * 60 * 1000;
let gamesCache: { at: number; mtime: number; list: LoadedGame[] } | null = null;
let gamesInflight: Promise<LoadedGame[]> | null = null;
export async function games(publicDir = PUBLIC): Promise<LoadedGame[]> {
	const manifestFile = path.join(publicDir, "maps", "index.json");
	let mtime = 0;
	try {
		mtime = (await stat(manifestFile)).mtimeMs;
	} catch {}

	if (gamesCache && gamesCache.mtime === mtime && Date.now() - gamesCache.at <= GAMES_CACHE_TTL_MS) {
		return gamesCache.list;
	}
	if (!gamesInflight) {
		gamesInflight = loadGames(publicDir)
			.then((r) => {
				gamesCache = { at: Date.now(), mtime, list: r.games };
				return r.games;
			})
			.catch((e) => {
				if (gamesCache) return gamesCache.list;
				throw e;
			})
			.finally(() => {
				gamesInflight = null;
			});
	}
	return gamesInflight;
}

const tilesetCache = new Map<string, { mtime: number; sets: TilesetMeta[] }>();
export async function gameTilesets(game: string, publicDir = PUBLIC): Promise<TilesetMeta[] | null> {
	if (!isValidPackSlug(game)) return null;
	const metaFile = path.join(publicDir, "maps", game, "meta.json");
	const key = `${publicDir}:${game}`;
	try {
		const st = await stat(metaFile);
		const hit = tilesetCache.get(key);
		if (hit && hit.mtime === st.mtimeMs) return hit.sets;
		const meta: GameMeta = await Bun.file(metaFile).json();
		const sets = (meta.maps || []).flatMap((m) => m.tilesets || []);
		tilesetCache.set(key, { mtime: st.mtimeMs, sets });
		return sets;
	} catch {
		const hit = tilesetCache.get(key);
		if (hit) return hit.sets;
		return null;
	}
}

const MAX_DATA_CACHE = 8;
export interface DataCacheEntry {
	mtime: number;
	json: any;
	locIndex: Map<number, any>;
}
export const dataCache = new Map<string, DataCacheEntry>();

export async function readDataEntry(file: string): Promise<DataCacheEntry> {
	const st = await stat(file);
	const hit = dataCache.get(file);
	if (hit && hit.mtime === st.mtimeMs) {
		dataCache.delete(file);
		dataCache.set(file, hit);
		return hit;
	}
	const json = await Bun.file(file).json();
	const locIndex = new Map<number, any>();
	for (const loc of json.locations || []) {
		const id = Number(loc?.id);
		if (!Number.isNaN(id) && !locIndex.has(id)) {
			locIndex.set(id, loc);
		}
	}
	const entry: DataCacheEntry = { mtime: st.mtimeMs, json, locIndex };
	dataCache.delete(file);
	if (dataCache.size >= MAX_DATA_CACHE) {
		const oldest = dataCache.keys().next().value;
		if (oldest !== undefined) dataCache.delete(oldest);
	}
	dataCache.set(file, entry);
	return entry;
}

export async function readData(file: string): Promise<any> {
	return (await readDataEntry(file)).json;
}

// Card renders start headless Chromium, which is expensive. So: a few at a time; a limit per client per window; and when a
// client is over its limit (or the queue is full) it gets the game's plain card, not a render.
const RENDER_CONCURRENCY = 2,
	RENDER_QUEUE = 20,
	RENDERS_PER_WINDOW = 25,
	WINDOW_MS = 10 * 60 * 1000;
const clients = new Map<string, { start: number; count: number }>();
let trustProxy = false;
const clientIp = (req: Request, remoteAddress?: string | null): string =>
	resolveClientIp(req, trustProxy, remoteAddress);

function allowRender(ip: string): boolean {
	const now = Date.now();
	if (clients.size > 10000) clients.clear();
	let c = clients.get(ip);
	if (!c || now - c.start > WINDOW_MS) {
		c = { start: now, count: 0 };
		clients.set(ip, c);
	}
	if (c.count >= RENDERS_PER_WINDOW) return false;
	c.count++;
	return true;
}
let active = 0;
const queued: (() => void)[] = [];
function takeSlot(): Promise<void> {
	return new Promise((res) => {
		if (active < RENDER_CONCURRENCY) {
			active++;
			res();
		} else queued.push(res);
	});
}
function freeSlot(): void {
	const next = queued.shift();
	if (next) next();
	else active--;
}

let chromeBin: string | null = null;
const chrome = async (): Promise<string> => (chromeBin ??= await chromePath());

const inflight = new Map<string, Promise<boolean>>();
const once = (key: string, fn: () => Promise<boolean>): Promise<boolean> => {
	if (!inflight.has(key))
		inflight.set(
			key,
			fn().finally(() => inflight.delete(key)),
		);
	return inflight.get(key)!;
};

/* ---------- a marker, from the game's own data ---------- */

export async function markerInfo(gameSlug: string, mapSlug: string, id: number): Promise<MarkerCardInfo | null> {
	const g = (await games()).find((x) => x.slug === gameSlug);
	if (!g) return null;
	const mapMeta = g.maps.find((m) => m.slug === mapSlug);
	if (!mapMeta?.data) return null;
	const entry = await readDataEntry(path.join(g.dir, mapMeta.data));
	const loc = entry.locIndex.get(id);
	if (!loc) return null;
	const data = entry.json;
	const cat: any = Object.values(data.categories || {}).find((c: any) => c.id === loc.category_id);
	const shot = await firstScreenshot(gameSlug, g.dir, loc.media);
	// the card shows the category's icon: the game's own icon-font glyph, on its group's colour
	const group = (data.groups || []).find((x: any) => x.id === cat?.group_id);
	const color = /^#?[0-9a-f]{6}$/i.test(group?.color || "") ? "#" + String(group.color).replace("#", "") : null;
	const icon = cat?.icon ? await officialIcon(g, cat.icon, color) : null;
	return {
		title: loc.title || "Marker",
		category: cat?.title || "",
		description: plainText(loc.description, 150),
		gameTitle: g.title,
		theme: g.theme,
		poster: g.poster,
		shot,
		icon,
		gameSlug,
		mapSlug,
		id,
	};
}

// the first image of a marker that has been downloaded (locally in media/ or uploaded to R2 in data/atlas.db)
async function firstScreenshot(gameSlug: string, gameDir: string, media: any[]): Promise<string | null> {
	for (const m of media || []) {
		const kind = m.type || (m.mime_type || "").split("/")[0];
		if (kind !== "image" || !m.url) continue;
		const safe = resolveSafeMediaFile(gameDir, String(m.url));
		if (!safe) continue;
		if (await exists(safe.file)) return safe.file;
		if (mediaUrl && api?.hasMedia(gameSlug, safe.name)) {
			return `${mediaUrl}/v1/${encodeURIComponent(gameSlug)}/${encodeURIComponent(safe.name)}`;
		}
	}
	return null;
}

/* ---------- security headers ---------- */

const DEFAULT_INLINE_SCRIPT_HASHES = [
	"'sha256-nfeCTh9SO3CN1Xpgwz1bkOQ5zakEH+NsEbv5vLado9M='",
	"'sha256-irTyvRsdCGuKrJlKg5RVLTajVcNJfqNGrWmYmITAprc='",
];

export async function collectInlineScriptHashes(publicDir = PUBLIC): Promise<string[]> {
	const files = [
		"index.html",
		"map.html",
		"signin/index.html",
		"account/index.html",
		"about/index.html",
		"terms/index.html",
		"privacy/index.html",
		"license/index.html",
	];
	const hashes = new Set<string>(DEFAULT_INLINE_SCRIPT_HASHES);
	for (const rel of files) {
		try {
			const html = await Bun.file(path.join(publicDir, rel)).text();
			const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
			for (let m = re.exec(html); m !== null; m = re.exec(html)) {
				const digest = createHash("sha256").update(m[1], "utf8").digest("base64");
				hashes.add(`'sha256-${digest}'`);
			}
		} catch {
			/* ignore missing template */
		}
	}
	return [...hashes];
}

let inlineScriptHashes = DEFAULT_INLINE_SCRIPT_HASHES;

export function buildSecurityHeaders(
	opts: {
		mediaUrl?: string | null;
		isHttps?: boolean;
		isHtml?: boolean;
		scriptHashes?: string[];
	} = {},
): Record<string, string> {
	const headers: Record<string, string> = {
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "strict-origin-when-cross-origin",
	};
	if (opts.isHttps) {
		headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload";
	}
	if (opts.isHtml !== false) {
		const media = (opts.mediaUrl || "").replace(/\/+$/, "");
		const hashes = (opts.scriptHashes ?? inlineScriptHashes).join(" ");
		const scriptSrc = ["'self'", "https://accounts.google.com", hashes].filter(Boolean).join(" ");
		const imgSrc = ["'self'", "data:", "blob:", media, "https:"].filter(Boolean).join(" ");
		const connectSrc = ["'self'", "ws:", "wss:", "blob:", "data:", "https://accounts.google.com", media]
			.filter(Boolean)
			.join(" ");
		headers["Content-Security-Policy"] = [
			"default-src 'self'",
			`script-src ${scriptSrc}`,
			"style-src 'self' 'unsafe-inline' https://accounts.google.com",
			"font-src 'self' data:",
			`img-src ${imgSrc}`,
			`connect-src ${connectSrc}`,
			"worker-src 'self' blob:",
			"child-src 'self' blob:",
			"frame-src https://accounts.google.com",
			"object-src 'none'",
			"base-uri 'self'",
			"form-action 'self'",
		].join("; ");
	}
	return headers;
}

export function withSecurityHeaders(
	res: Response,
	opts: { mediaUrl?: string | null; isHttps?: boolean } = {},
): Response {
	const contentType = (res.headers.get("Content-Type") || "").toLowerCase();
	const isHtml = contentType.startsWith("text/html");
	const sec = buildSecurityHeaders({
		mediaUrl: opts.mediaUrl,
		isHttps: opts.isHttps,
		isHtml,
	});
	const headers = new Headers(res.headers);
	for (const [k, v] of Object.entries(sec)) {
		if (!headers.has(k)) headers.set(k, v);
	}
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers,
	});
}

/* ---------- routes ---------- */

function send(
	status: number,
	body: BodyInit | null = null,
	type = "text/plain; charset=utf-8",
	headers: Record<string, string | number> = {},
): Response {
	const h = new Headers();
	h.set("Content-Type", type);
	for (const [k, v] of Object.entries(headers)) {
		h.set(k, String(v));
	}
	return new Response(body, { status, headers: h });
}

async function shareCard(req: Request, gameSlug: string, mapSlug: string, id: number): Promise<Response> {
	const info = await markerInfo(gameSlug, mapSlug, id);
	if (!info) return send(404, "no such marker");
	const key = new Bun.CryptoHasher("sha1")
		.update(JSON.stringify({ ...info, v: 2 }))
		.digest("hex")
		.slice(0, 12);
	const dir = path.join(REPO, "cache", "share");
	const prefix = `${encodeURIComponent(gameSlug)}__${encodeURIComponent(mapSlug)}__${id}__`;
	const file = path.join(dir, `${prefix}${key}.jpg`);
	const ready = await ensureCard(file, clientIp(req), async () => {
		console.log(`card: ${gameSlug}/${mapSlug}/${id} (${info.title})`);
		return markerHtml(info);
	});
	if (!ready) return sendPlainCard(gameSlug);
	if (ready && !(await exists(file))) return sendPlainCard(gameSlug);
	for (const old of await readdir(dir).catch(() => [] as string[])) {
		if (old.startsWith(prefix) && old !== path.basename(file)) await unlink(path.join(dir, old)).catch(() => {});
	}
	if (req.method === "HEAD") {
		return new Response(null, {
			status: 200,
			headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
		});
	}
	return new Response(Bun.file(file), {
		status: 200,
		headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
	});
}

async function ensureCard(file: string, ip: string, htmlFor: () => Promise<string>): Promise<boolean> {
	if (await exists(file)) return true;
	if (!allowRender(ip) || queued.length >= RENDER_QUEUE) return false;
	return once(file, async () => {
		if (await exists(file)) return true;
		await takeSlot();
		try {
			await drawCard(await chrome(), await htmlFor(), file);
			return true;
		} finally {
			freeSlot();
		}
	});
}

async function sendPlainCard(gameSlug: string): Promise<Response> {
	const game = path.join(PUBLIC, "maps", gameSlug, "card.jpg");
	const file = (await exists(game)) ? game : path.join(PUBLIC, "card.jpg");
	return new Response(Bun.file(file), {
		status: 200,
		headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
	});
}

let mapTemplateCache: { mtime: number; html: string } | null = null;
async function mapTemplate(): Promise<string> {
	const file = path.join(PUBLIC, "map.html");
	const st = await stat(file);
	if (mapTemplateCache && mapTemplateCache.mtime === st.mtimeMs) return mapTemplateCache.html;
	const html = await Bun.file(file).text();
	mapTemplateCache = { mtime: st.mtimeMs, html };
	return html;
}

async function gamePageHtml(
	req: Request,
	gameSlug: string,
	{ block = null, pageTitle = null }: { block?: string | null; pageTitle?: string | null } = {},
): Promise<string | null> {
	const g = (await games()).find((x) => x.slug === gameSlug);
	if (!g) return null;
	const template = await mapTemplate();
	const isLight = /(?:^|;\s*)va_theme=light\b/.test(req.headers.get("cookie") || "");
	const themeColor = gameThemeColor(g.theme, isLight);
	const favicon = gameFavicon(g.theme, isLight);
	const fullTitle = pageTitle ? `${pageTitle} · Verticordia Atlas` : `${g.title} · Verticordia Atlas`;

	let gameBlock = block;
	if (!gameBlock) {
		const origin = await siteOrigin(req);
		const slug = encodeURI(g.slug);
		gameBlock = socialTags({
			title: fullTitle,
			description: g.description,
			url: `${origin}/maps/${slug}/`,
			image: `${origin}/maps/${slug}/card.jpg`,
			alt: g.alt,
		});
	}

	let out = template;
	out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${esc(fullTitle)}</title>`);
	out = out.replace(
		/<meta name="theme-color" content="[^"]*">/,
		() => `<meta name="theme-color" content="${esc(themeColor)}">`,
	);
	out = out.replace(/<link rel="icon" href="[^"]*">/, () => `<link rel="icon" href="${esc(favicon)}">`);
	out = out.replace(/<body([^>]*)>/, (_m, attrs: string) => {
		const cleaned = attrs.replace(/\s*data-(?:game|media-url)="[^"]*"/g, "");
		const mediaAttr = mediaUrl ? ` data-media-url="${esc(mediaUrl)}"` : "";
		return `<body${cleaned} data-game="${esc(g.slug)}"${mediaAttr}>`;
	});
	out = withHead(out, gameBlock, fullTitle);
	return out;
}

async function gamePage(req: Request, gameSlug: string): Promise<Response> {
	const html = await gamePageHtml(req, gameSlug);
	if (!html) return send(404, "not found");
	return send(200, html, "text/html; charset=utf-8", { "Cache-Control": "no-cache" });
}

async function sharePage(req: Request, gameSlug: string, mapSlug: string, id: number): Promise<Response | null> {
	const info = await markerInfo(gameSlug, mapSlug, id);
	if (!info) return null;
	const origin = await siteOrigin(req);
	const enc = encodeURIComponent;
	const pageUrl = `${origin}/maps/${encodeURI(gameSlug)}/?loc=${id}&map=${enc(mapSlug)}`;
	const shownTitle = `${info.title} · ${info.gameTitle}`;
	const description =
		[info.category, info.description].filter(Boolean).join(" · ") || `A marker on the ${info.gameTitle} map.`;
	const block = socialTags({
		title: shownTitle,
		description,
		url: pageUrl,
		image: `${origin}/cards/share/${enc(gameSlug)}/${enc(mapSlug)}/${id}.jpg`,
		alt: `${info.title} on the ${info.gameTitle} map`,
	});
	const html = await gamePageHtml(req, gameSlug, { block, pageTitle: shownTitle });
	if (!html) return null;
	return send(200, html, "text/html; charset=utf-8", { "Cache-Control": "no-cache" });
}

async function sharedMarkerPage(req: Request, gameSlug: string, packed: string): Promise<Response | null> {
	const d = await unpackMarker(packed);
	const g = d && (await games()).find((x) => x.slug === gameSlug);
	if (!d || !g) return null;
	const origin = await siteOrigin(req);
	const shownTitle = `${d.title} · ${g.title}`;
	const description =
		[d.category, plainText(d.desc, 150)].filter(Boolean).join(" · ") || `A marker on the ${g.title} map.`;
	const block = socialTags({
		title: shownTitle,
		description,
		url: `${origin}/maps/${encodeURI(gameSlug)}/?tm=${packed}&map=${encodeURIComponent(d.map)}`,
		image: `${origin}/cards/tm/${encodeURI(gameSlug)}.jpg?tm=${packed}`,
		alt: `${d.title} on the ${g.title} map`,
	});
	const html = await gamePageHtml(req, gameSlug, { block, pageTitle: shownTitle });
	if (!html) return null;
	return send(200, html, "text/html; charset=utf-8", { "Cache-Control": "no-cache" });
}

async function sharedMarkerCard(req: Request, gameSlug: string, packed: string): Promise<Response> {
	const d = await unpackMarker(packed);
	const g = d && (await games()).find((x) => x.slug === gameSlug);
	if (!d || !g) return send(404, "no such marker");
	const key = new Bun.CryptoHasher("sha1").update("tm2").update(packed).digest("hex").slice(0, 16);
	const file = path.join(REPO, "cache", "share", `tm-${encodeURIComponent(gameSlug)}-${key}.jpg`);
	const ready = await ensureCard(file, clientIp(req), async () => {
		console.log(`card: shared marker in ${gameSlug} (${d.title})`);
		return markerHtml({
			title: d.title,
			category: d.category,
			description: plainText(d.desc, 150),
			gameTitle: g.title,
			theme: g.theme,
			poster: g.poster,
			icon: d.category ? await categoryIcon(d) : null,
		});
	});
	if (!ready || !(await exists(file))) return sendPlainCard(gameSlug);
	if (req.method === "HEAD") {
		return new Response(null, {
			status: 200,
			headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
		});
	}
	return new Response(Bun.file(file), {
		status: 200,
		headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
	});
}

// sanitize the request target so scheme-relative paths ("//", "//////"), backslashes, or bad %-encoding never throw
export function parseUrl(raw: string | undefined): { url: URL; pathname: string } | null {
	if (typeof raw !== "string") return null;
	try {
		let url: URL;
		if (raw.startsWith("http://") || raw.startsWith("https://")) {
			url = new URL(raw);
		} else {
			const trimmed = raw.replace(/^[\/\\]+/, "/");
			if (!trimmed.startsWith("/")) return null;
			url = new URL(trimmed, "http://localhost");
		}
		if (/%(?:2f|5c|00)/i.test(url.pathname)) return null;
		const pathname = decodeURIComponent(url.pathname).replace(/\\/g, "/").replace(/\/+/g, "/");
		if (/[\x00-\x1f\x7f]/.test(pathname)) return null;
		const segments = pathname.split("/").filter(Boolean);
		if (segments.includes("..")) return null;
		url.pathname = encodeURI(pathname);
		return { url, pathname };
	} catch {
		return null;
	}
}

export async function serveStatic(req: Request, rel: string, search = "", publicDir = PUBLIC): Promise<Response> {
	const rawParts = rel.split("/").filter(Boolean);
	if (rawParts.includes("..")) return send(403, "forbidden");
	let file = path.normalize(path.join(publicDir, rel));
	if (file !== publicDir && !file.startsWith(publicDir + path.sep)) return send(403, "forbidden");
	const parts = path.relative(publicDir, file).split(path.sep).filter(Boolean);
	if (parts.some((p) => p.startsWith(".") || p === "cache" || p === "node_modules")) return send(404, "not found");
	let st: Stats;
	try {
		st = await stat(file);
	} catch {
		return send(404, "not found");
	}
	if (st.isDirectory()) {
		if (!rel.endsWith("/")) {
			return new Response(null, {
				status: 301,
				headers: { Location: encodeURI(rel) + "/" + search },
			});
		}
		file = path.join(file, "index.html");
		try {
			st = await stat(file);
		} catch {
			return send(404, "not found");
		}
	}
	if (!st.isFile()) return send(404, "not found");
	const type = TYPES[path.extname(file).toLowerCase()];
	if (!type) return send(404, "not found");

	const { br: acceptsBr, gz: acceptsGz } = acceptsEncoding(req);

	// Try precompressed sidecars for compressible text files above 1KB
	if (TEXT.test(type) && st.size > 1024) {
		if (acceptsBr) {
			try {
				const brStat = await stat(`${file}.br`);
				if (brStat.isFile() && brStat.mtimeMs >= st.mtimeMs) {
					const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}-br"`;
					const lastModified = st.mtime.toUTCString();
					const headers: Record<string, string> = {
						"Content-Type": type,
						"Content-Encoding": "br",
						"Content-Length": String(brStat.size),
						ETag: etag,
						"Last-Modified": lastModified,
						"Cache-Control": "no-cache",
						Vary: "Accept-Encoding",
					};
					if (notModified(req, etag, st.mtime)) {
						return new Response(null, {
							status: 304,
							headers: {
								ETag: etag,
								"Last-Modified": lastModified,
								"Cache-Control": headers["Cache-Control"],
								Vary: "Accept-Encoding",
							},
						});
					}
					if (req.method === "HEAD") {
						return new Response(null, { status: 200, headers });
					}
					return new Response(Bun.file(`${file}.br`), { status: 200, headers });
				}
			} catch {}
		}
		if (acceptsGz) {
			try {
				const gzStat = await stat(`${file}.gz`);
				if (gzStat.isFile() && gzStat.mtimeMs >= st.mtimeMs) {
					const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}-gz"`;
					const lastModified = st.mtime.toUTCString();
					const headers: Record<string, string> = {
						"Content-Type": type,
						"Content-Encoding": "gzip",
						"Content-Length": String(gzStat.size),
						ETag: etag,
						"Last-Modified": lastModified,
						"Cache-Control": "no-cache",
						Vary: "Accept-Encoding",
					};
					if (notModified(req, etag, st.mtime)) {
						return new Response(null, {
							status: 304,
							headers: {
								ETag: etag,
								"Last-Modified": lastModified,
								"Cache-Control": headers["Cache-Control"],
								Vary: "Accept-Encoding",
							},
						});
					}
					if (req.method === "HEAD") {
						return new Response(null, { status: 200, headers });
					}
					return new Response(Bun.file(`${file}.gz`), { status: 200, headers });
				}
			} catch {}
		}
	}

	const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
	const lastModified = st.mtime.toUTCString();
	const isImmutable = !TEXT.test(type) && (parts.includes("tiles") || (parts[0] === "maps" && parts[2] === "media"));
	const headers: Record<string, string> = {
		"Content-Type": type,
		ETag: etag,
		"Last-Modified": lastModified,
		"Cache-Control": TEXT.test(type)
			? "no-cache"
			: isImmutable
				? "public, max-age=31536000, immutable"
				: "public, max-age=3600",
	};
	if (TEXT.test(type)) {
		headers.Vary = "Accept-Encoding";
	}
	if (notModified(req, etag, st.mtime)) {
		const resHeaders: Record<string, string> = {
			ETag: etag,
			"Last-Modified": lastModified,
			"Cache-Control": headers["Cache-Control"],
		};
		if (TEXT.test(type)) resHeaders.Vary = "Accept-Encoding";
		return new Response(null, {
			status: 304,
			headers: resHeaders,
		});
	}
	if (TEXT.test(type) && st.size > 1024 && acceptsGz) {
		const body = await gzipped(file, st);
		headers["Content-Encoding"] = "gzip";
		headers["Content-Length"] = String(body.length);
		headers.Vary = "Accept-Encoding";
		if (req.method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}
		return new Response(body as BodyInit, { status: 200, headers });
	}
	headers["Content-Length"] = String(st.size);
	if (req.method === "HEAD") {
		return new Response(null, { status: 200, headers });
	}
	return new Response(Bun.file(file), { status: 200, headers });
}

const gzCache = new Map<string, { mtime: number; body: Uint8Array }>();
async function gzipped(file: string, st: Stats): Promise<Uint8Array> {
	const hit = gzCache.get(file);
	if (hit && hit.mtime === st.mtimeMs) return hit.body;
	const body = Bun.gzipSync(await Bun.file(file).arrayBuffer());
	gzCache.set(file, { mtime: st.mtimeMs, body });
	return body;
}

function notModified(req: Request, etag: string, mtime: Date): boolean {
	const inm = req.headers.get("if-none-match");
	const strip = (t: string) => t.trim().replace(/^W\//, "");
	if (inm) return inm.trim() === "*" || inm.split(",").some((t) => strip(t) === strip(etag));
	const ims = req.headers.get("if-modified-since");
	if (ims) {
		const since = Date.parse(ims);
		return Number.isFinite(since) && Math.floor(mtime.getTime() / 1000) * 1000 <= since;
	}
	return false;
}

let mediaUrl = "https://atlas-media.verticordia.com";
let api!: ReturnType<typeof createApi>;

if (import.meta.main) {
	initSentry();
	// Ensure client TypeScript bundles are fresh before accepting requests
	await buildClient();
	inlineScriptHashes = await collectInlineScriptHashes(PUBLIC);

	const siteFile = await Bun.file(path.join(REPO, "site.json")).json();
	mediaUrl = String(process.env.MEDIA_URL || siteFile.mediaUrl || "https://atlas-media.verticordia.com").replace(
		/\/+$/,
		"",
	);
	trustProxy =
		process.env.TRUST_PROXY !== undefined
			? process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY.toLowerCase() === "true"
			: Boolean(siteFile.trustProxy);
	const publicSiteUrl = (process.env.PUBLIC_URL || siteFile.url || "").replace(/\/+$/, "") || null;
	const isHttpsSite = Boolean(publicSiteUrl?.startsWith("https://"));
	const DEBUG = args.includes("--debug");

	let shutdown = async () => {};

	const dashboard = await createServerDashboard({
		host: HOST,
		port: PORT,
		noTui: Boolean(args.includes("--no-tui")),
		onExit: () => void shutdown(),
	});

	api = createApi({
		debug: DEBUG,
		root: REPO,
		googleClientId: process.env.GOOGLE_CLIENT_ID || siteFile.googleClientId || null,
		publicUrl: publicSiteUrl,
		argon2: siteFile.argon2,
		trustProxy,
		onEvent: (action, detail) => dashboard.onApi(action, detail),
	});

	// the tile cache: made tiles (the zooms between the stored ones) are kept on disk. Limits: --tile-cache-max / TILE_CACHE_MAX
	// (default 2GB) and --tile-cache-target / TILE_CACHE_TARGET (default 1GB, what an eviction pass shrinks it to).
	const tileCache = new TileCache({
		root: path.join(REPO, "cache", "tiles"),
		maxBytes: parseSize(opt("tile-cache-max", process.env.TILE_CACHE_MAX || "")) ?? DEFAULT_MAX_BYTES,
		targetBytes: parseSize(opt("tile-cache-target", process.env.TILE_CACHE_TARGET || "")) ?? DEFAULT_TARGET_BYTES,
		popularity: () => api.gamePopularity(),
	});
	void tileCache.init().catch((e) => console.error("tile cache:", e));
	const tiles = createTileService({
		publicDir: PUBLIC,
		cache: tileCache,
		tilesets: (game) => gameTilesets(game, PUBLIC),
		onNewMap: (game) => api.recordGameRequest(game),
	});

	const wrapResponse = (res: Response): Response => withSecurityHeaders(res, { mediaUrl, isHttps: isHttpsSite });

	const server = Bun.serve<WsData>({
		port: PORT,
		hostname: HOST,
		idleTimeout: 120,
		async fetch(req, bunServer) {
			const reqStart = Date.now();
			const remoteAddress = bunServer?.requestIP?.(req)?.address ?? null;
			const url = new URL(req.url);
			if (url.pathname === "/api/ws") {
				const rejected = api.upgrade(req, bunServer);
				if (rejected) {
					dashboard.onApi("ws:reject", `${rejected.status} (${url.searchParams.get("c") || "tab"})`);
					return wrapResponse(rejected);
				}
				dashboard.setWsCount(api.wsCount());
				return;
			}

			try {
				const parsed = parseUrl(req.url);
				if (parsed?.pathname === "/__sentry-verify") {
					if (!sentryVerifyEnabled()) return wrapResponse(send(404, "not found"));
					throw new Error(sentryTestErrorMessage());
				}
				if (!parsed) {
					const r = wrapResponse(send(400, "bad request"));
					dashboard.onRequest({
						method: req.method,
						path: url.pathname,
						status: 400,
						durationMs: Date.now() - reqStart,
					});
					return r;
				}
				const { url: reqUrl, pathname: p } = parsed;
				const offlinePack = /^\/api\/maps\/([^/]+)\/([^/]+)\/offline-pack$/.exec(p);
				if (offlinePack) {
					if (req.method !== "GET" && req.method !== "HEAD")
						return wrapResponse(send(405, "method not allowed"));
					if (!isValidPackSlug(offlinePack[1]) || !isValidPackSlug(offlinePack[2])) {
						return wrapResponse(send(400, "invalid map slug"));
					}
					// Offline packs may take up to a couple minutes on a cold cache; use a bounded 120s idle timeout
					bunServer?.timeout?.(req, 120);
					const r = wrapResponse(
						await streamOfflinePack(
							req,
							PUBLIC,
							path.join(REPO, "cache", "tiles"),
							offlinePack[1],
							offlinePack[2],
							{ trustProxy, remoteAddress },
						),
					);
					const dur = Date.now() - reqStart;
					dashboard.onRequest({
						method: req.method,
						path: p,
						status: r.status,
						durationMs: dur,
					});
					dashboard.onApi(`pack:${offlinePack[1]}/${offlinePack[2]}`, `-> ${r.status} (${dur.toFixed(0)}ms)`);
					return r;
				}

				if (p.startsWith("/api/")) {
					const res = await api.handle(req, reqUrl, remoteAddress);
					const status = res ? res.status : 404;
					const duration = Date.now() - reqStart;
					const action = `${req.method} ${p.replace(/^\/api\//, "")}`;
					dashboard.onRequest({
						method: req.method,
						path: p,
						status,
						durationMs: duration,
					});
					dashboard.onApi(action, `-> ${status} (${duration.toFixed(0)}ms)`);
					if (!res) {
						return wrapResponse(
							send(404, '{"error":"not found"}', "application/json; charset=utf-8", {
								"Cache-Control": "no-store",
							}),
						);
					}
					return wrapResponse(res);
				}

				if (req.method !== "GET" && req.method !== "HEAD") return wrapResponse(send(405, "method not allowed"));

				const card = /^\/cards\/share\/([^/]+)\/([^/]+)\/(\d+)\.jpg$/.exec(p);
				if (card) {
					const r = wrapResponse(await shareCard(req, card[1], card[2], Number(card[3])));
					dashboard.onCard({
						type: "share",
						key: `${card[1]}/${card[2]}/${card[3]}`,
						durationMs: Date.now() - reqStart,
						cached: r.status === 200,
					});
					dashboard.onRequest({
						method: req.method,
						path: p,
						status: r.status,
						durationMs: Date.now() - reqStart,
					});
					return r;
				}

				const tmCard = /^\/cards\/tm\/([^/]+)\.jpg$/.exec(p);
				if (tmCard) {
					const r = wrapResponse(await sharedMarkerCard(req, tmCard[1], reqUrl.searchParams.get("tm") || ""));
					dashboard.onCard({
						type: "tm",
						key: tmCard[1],
						durationMs: Date.now() - reqStart,
						cached: r.status === 200,
					});
					dashboard.onRequest({
						method: req.method,
						path: p,
						status: r.status,
						durationMs: Date.now() - reqStart,
					});
					return r;
				}

				const page = /^\/maps\/([^/]+)(?:\/|\/index\.html)?$/.exec(p);
				if (page && page[1] !== "index.json" && page[1] !== "map.html") {
					const gameList = await games();
					const match = gameList.find((x) => x.slug === page[1]);
					if (match) {
						if (!p.endsWith("/") && !p.endsWith("/index.html")) {
							return wrapResponse(
								new Response(null, {
									status: 301,
									headers: { Location: `/maps/${encodeURI(page[1])}/${reqUrl.search}` },
								}),
							);
						}
						const tm = reqUrl.searchParams.get("tm");
						if (tm) {
							const res = await sharedMarkerPage(req, page[1], tm);
							if (res) {
								dashboard.onRequest({
									method: req.method,
									path: p,
									status: res.status,
									durationMs: Date.now() - reqStart,
								});
								return wrapResponse(res);
							}
						}
						const loc = reqUrl.searchParams.get("loc");
						if (loc && /^\d+$/.test(loc)) {
							const map = reqUrl.searchParams.get("map") || "";
							const res = await sharePage(req, page[1], map, Number(loc));
							if (res) {
								dashboard.onRequest({
									method: req.method,
									path: p,
									status: res.status,
									durationMs: Date.now() - reqStart,
								});
								return wrapResponse(res);
							}
						}
						const r = wrapResponse(await gamePage(req, page[1]));
						dashboard.onRequest({
							method: req.method,
							path: p,
							status: r.status,
							durationMs: Date.now() - reqStart,
						});
						return r;
					}
				}

				const tile = /^\/maps\/([^/]+)\/([^/]+)\/tiles\/([^/]+)\/(.+)$/.exec(p);
				if (tile) {
					const tileRes = await tiles.serve(req, tile[1], tile[2], tile[3], tile[4]);
					const dur = Date.now() - reqStart;
					const displayPath = `${tile[2]}/${tile[3]}/${tile[4]}`;
					if (tileRes) {
						const from = tileRes.headers.get("x-tile-from");
						const action =
							tileRes.status === 304
								? "cached"
								: from === "made"
									? "derived"
									: from === "cache"
										? "cached"
										: "stored";
						dashboard.onTile({ action, path: displayPath, durationMs: dur });
						dashboard.onRequest({
							method: req.method,
							path: p,
							status: tileRes.status,
							durationMs: dur,
						});
						return wrapResponse(tileRes);
					} else {
						dashboard.onTile({ action: "miss", path: displayPath, durationMs: dur });
					}
				}

				const mediaMatch = /^\/maps\/([^/]+)\/media\/([^/]+)$/.exec(p);
				if (mediaMatch && mediaUrl && api.hasMedia(mediaMatch[1], mediaMatch[2])) {
					const r = wrapResponse(
						new Response(null, {
							status: 308,
							headers: {
								Location: `${mediaUrl}/v1/${encodeURIComponent(mediaMatch[1])}/${encodeURIComponent(mediaMatch[2])}`,
								"Cache-Control": "public, max-age=31536000, immutable",
							},
						}),
					);
					dashboard.onRequest({
						method: req.method,
						path: p,
						status: 308,
						durationMs: Date.now() - reqStart,
					});
					return r;
				}

				const r = wrapResponse(await serveStatic(req, p, reqUrl.search));
				dashboard.onRequest({
					method: req.method,
					path: p,
					status: r.status,
					durationMs: Date.now() - reqStart,
				});
				return r;
			} catch (e) {
				console.error(e);
				captureRequestError(e);
				dashboard.onRequest({
					method: req.method,
					path: url.pathname,
					status: 500,
					durationMs: Date.now() - reqStart,
				});
				return wrapResponse(send(500, "server error"));
			}
		},
		websocket: {
			open(ws) {
				api.websocket.open(ws);
				dashboard.setWsCount(api.wsCount());
				const u = ws.data?.userId?.slice(0, 8) || "anon";
				const c = ws.data?.client || "tab";
				dashboard.onApi("ws:open", `user ${u}... (${c})`);
			},
			message(ws, msg) {
				api.websocket.message(ws, msg);
			},
			close(ws, code, _reason) {
				api.websocket.close(ws);
				dashboard.setWsCount(api.wsCount());
				const u = ws.data?.userId?.slice(0, 8) || "anon";
				dashboard.onApi("ws:close", `user ${u}... (code: ${code})`);
			},
		},
	});

	let shuttingDown = false;
	shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		try {
			await dashboard.destroy();
		} catch {}
		try {
			await server.stop();
		} catch {}
		try {
			api.close();
		} catch {}
		try {
			await flushSentry();
		} catch {}
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	console.log(`Verticordia Atlas on http://${HOST}:${server.port}/`);
}