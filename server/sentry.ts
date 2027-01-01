// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: Copyright © 2026 Lucca M. A. Pellegrini <lucca@verticordia.com>

// Optional Sentry error, trace, and log reporting for the Bun server. The SDK stays
// uninitialized when SENTRY_DSN is unset so tests, CI, and local runs without Sentry
// keep working. SDK 11 replaced sendDefaultPii with dataCollection; both the policy
// and the remaining sendDefaultPii flag are set so request IPs, headers, cookies,
// bodies, and query strings never leave the process.

import * as Sentry from "@sentry/bun";
import type { Breadcrumb, ErrorEvent } from "@sentry/bun";

const SENSITIVE_HEADER =
	/^(authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-forwarded-for|x-real-ip|forwarded)$/i;

let initialized = false;

export function sentryDsn(env: Record<string, string | undefined> = process.env): string | undefined {
	const dsn = env.SENTRY_DSN?.trim();
	return dsn ? dsn : undefined;
}

export function sentryEnvironment(env: Record<string, string | undefined> = process.env): string {
	const named = env.SENTRY_ENVIRONMENT?.trim() || env.NODE_ENV?.trim();
	return named || "development";
}

export function tracesSampleRate(env: Record<string, string | undefined> = process.env): number {
	const raw = env.SENTRY_TRACES_SAMPLE_RATE?.trim();
	if (raw) {
		const n = Number(raw);
		if (Number.isFinite(n)) return Math.min(1, Math.max(0, n));
	}
	return sentryEnvironment(env) === "production" ? 0.1 : 1;
}

export function sentryVerifyEnabled(env: Record<string, string | undefined> = process.env): boolean {
	if (!sentryDsn(env)) return false;
	if (env.SENTRY_VERIFY !== "1") return false;
	return sentryEnvironment(env) !== "production";
}

export function sentryRelease(env: Record<string, string | undefined> = process.env): string | undefined {
	const named = env.SENTRY_RELEASE?.trim();
	if (named) return named;
	try {
		const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
		if (proc.exitCode !== 0) return undefined;
		const sha = proc.stdout.toString().trim();
		return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}

function stripQuery(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString();
	} catch {
		return url.split("?")[0] || url;
	}
}

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
	if (event.user) {
		delete event.user.ip_address;
		delete event.user.email;
		delete event.user.username;
		delete event.user.id;
	}
	if (event.request) {
		delete event.request.cookies;
		delete event.request.headers;
		delete event.request.data;
		event.request.query_string = "";
		if (typeof event.request.url === "string") event.request.url = stripQuery(event.request.url);
	}
	return event;
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
	if (breadcrumb.data) {
		for (const key of Object.keys(breadcrumb.data)) {
			if (SENSITIVE_HEADER.test(key) || /token|secret|password|authorization|cookie|email/i.test(key)) {
				breadcrumb.data[key] = "[Filtered]";
			}
		}
		if (typeof breadcrumb.data.url === "string") breadcrumb.data.url = stripQuery(breadcrumb.data.url);
	}
	return breadcrumb;
}

function ignoreIncomingRequest(urlPath: string): boolean {
	const path = urlPath.split("?")[0] || urlPath;
	return (
		path.includes("/tiles/") ||
		path.endsWith(".js") ||
		path.endsWith(".css") ||
		path.endsWith(".woff2") ||
		path.endsWith(".png") ||
		path.endsWith(".jpg") ||
		path.endsWith(".webp") ||
		path.endsWith(".svg")
	);
}

export function initSentry(): boolean {
	if (initialized) return true;
	const dsn = sentryDsn();
	if (!dsn) return false;

	Sentry.init({
		dsn,
		environment: sentryEnvironment(),
		release: sentryRelease(),
		tracesSampleRate: tracesSampleRate(),
		// SDK 10 used sendDefaultPii; keep it false for older option readers. SDK 11
		// collects PII through dataCollection, which is fully disabled below.
		...({ sendDefaultPii: false } as Record<string, unknown>),
		dataCollection: {
			userInfo: false,
			cookies: false,
			httpHeaders: false,
			httpBodies: [],
			urlQueryParams: false,
			graphQL: { document: false, variables: false },
			genAI: { inputs: false, outputs: false },
			mcp: { inputs: false, outputs: false },
			databaseQueryData: false,
			queues: false,
			hostName: false,
			stackFrameVariables: false,
			frameContextLines: 5,
		},
		integrations: (integrations) => [
			...integrations.filter((integration) => integration.name !== "BunServer"),
			Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
			Sentry.bunServerIntegration({
				maxRequestBodySize: "none",
				ignoreIncomingRequests: ignoreIncomingRequest,
			}),
		],
		beforeSend: (event) => scrubSentryEvent(event),
		beforeBreadcrumb: (breadcrumb) => scrubSentryBreadcrumb(breadcrumb),
	});
	initialized = true;
	Sentry.logger.info("Sentry initialized", { service: "verticordia-atlas" });
	return true;
}

export function captureRequestError(error: unknown): void {
	if (!initialized) return;
	Sentry.captureException(error);
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
	if (!initialized) return;
	await Sentry.flush(timeoutMs);
}

export function sentryTestErrorMessage(now = new Date()): string {
	return `Sentry test error atlas-verify ${now.toISOString()}`;
}