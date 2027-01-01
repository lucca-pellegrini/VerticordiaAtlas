// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: Copyright © 2026 Lucca M. A. Pellegrini <lucca@verticordia.com>

import { afterEach, describe, expect, test } from "bun:test";

import {
	initSentry,
	scrubSentryBreadcrumb,
	scrubSentryEvent,
	sentryDsn,
	sentryEnvironment,
	sentryTestErrorMessage,
	sentryVerifyEnabled,
	tracesSampleRate,
} from "../server/sentry.ts";
import { spawnServer } from "./spawn-server.ts";

const ENV_KEYS = [
	"SENTRY_DSN",
	"SENTRY_ENVIRONMENT",
	"SENTRY_TRACES_SAMPLE_RATE",
	"SENTRY_VERIFY",
	"NODE_ENV",
] as const;
const saved: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) saved[key] = process.env[key];

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

describe("server/sentry helpers", () => {
	test.concurrent("sentryDsn ignores blank values", () => {
		expect(sentryDsn({})).toBeUndefined();
		expect(sentryDsn({ SENTRY_DSN: "  " })).toBeUndefined();
		expect(sentryDsn({ SENTRY_DSN: "https://example@o0.ingest.sentry.io/1" })).toBe(
			"https://example@o0.ingest.sentry.io/1",
		);
	});

	test.concurrent("sample rate is 1 locally and 0.1 in production unless overridden", () => {
		expect(tracesSampleRate({})).toBe(1);
		expect(tracesSampleRate({ NODE_ENV: "production" })).toBe(0.1);
		expect(tracesSampleRate({ SENTRY_ENVIRONMENT: "production", SENTRY_TRACES_SAMPLE_RATE: "0.25" })).toBe(0.25);
		expect(sentryEnvironment({ SENTRY_ENVIRONMENT: "staging" })).toBe("staging");
	});

	test.concurrent("verification route stays closed without DSN, flag, or in production", () => {
		expect(sentryVerifyEnabled({})).toBe(false);
		expect(sentryVerifyEnabled({ SENTRY_DSN: "https://x@o0.ingest.sentry.io/1" })).toBe(false);
		expect(
			sentryVerifyEnabled({
				SENTRY_DSN: "https://x@o0.ingest.sentry.io/1",
				SENTRY_VERIFY: "1",
				SENTRY_ENVIRONMENT: "production",
			}),
		).toBe(false);
		expect(
			sentryVerifyEnabled({
				SENTRY_DSN: "https://x@o0.ingest.sentry.io/1",
				SENTRY_VERIFY: "1",
				SENTRY_ENVIRONMENT: "development",
			}),
		).toBe(true);
	});

	test.concurrent("scrubSentryEvent drops IP, headers, cookies, bodies, and query strings", () => {
		const scrubbed = scrubSentryEvent({
			type: undefined,
			user: { ip_address: "203.0.113.9", email: "a@b.c", username: "player", id: "u1" },
			request: {
				url: "https://atlas.example/api/sync?token=secret",
				query_string: "token=secret",
				cookies: { session: "abc" },
				headers: { authorization: "Bearer secret", cookie: "session=abc" },
				data: { password: "nope" },
			},
		});
		expect(scrubbed.user?.ip_address).toBeUndefined();
		expect(scrubbed.user?.email).toBeUndefined();
		expect(scrubbed.request?.headers).toBeUndefined();
		expect(scrubbed.request?.cookies).toBeUndefined();
		expect(scrubbed.request?.data).toBeUndefined();
		expect(scrubbed.request?.query_string).toBe("");
		expect(scrubbed.request?.url).toBe("https://atlas.example/api/sync");
	});

	test.concurrent("scrubSentryBreadcrumb filters auth headers and query strings", () => {
		const crumb = scrubSentryBreadcrumb({
			data: { authorization: "Bearer secret", url: "https://atlas.example/api/me?x=1", status_code: 200 },
		});
		expect(crumb?.data?.authorization).toBe("[Filtered]");
		expect(crumb?.data?.url).toBe("https://atlas.example/api/me");
		expect(crumb?.data?.status_code).toBe(200);
	});

	test.serial("initSentry is a no-op when SENTRY_DSN is unset", () => {
		delete process.env.SENTRY_DSN;
		expect(initSentry()).toBe(false);
	});

	test.concurrent("verification error message includes an identifiable prefix", () => {
		expect(sentryTestErrorMessage(new Date("2027-01-01T00:15:00.000Z"))).toBe(
			"Sentry test error atlas-verify 2027-01-01T00:15:00.000Z",
		);
	});
});

describe("server/sentry verify route", () => {
	test.serial(
		"GET /__sentry-verify is hidden when SENTRY_VERIFY is unset",
		async () => {
			const server = await spawnServer();
			try {
				const res = await fetch(`${server.base}/__sentry-verify`);
				expect(res.status).toBe(404);
			} finally {
				server.proc.kill();
			}
		},
		60_000,
	);
});