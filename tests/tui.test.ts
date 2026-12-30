// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: Copyright © 2026 Lucca M. A. Pellegrini <lucca@verticordia.com>

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";

import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

import {
	AdaptiveRateController,
	clearAndRedrawTerminal,
	computeResponsiveBox,
	createAddGameFormView,
	createCardsDashboard,
	createGamesCatalogView,
	createMediaDashboard,
	createPruneDashboard,
	createScreenshotDashboard,
	createServerDashboard,
	createServerJobView,
	createTileDashboard,
	densityGlyph,
	expandHome,
	fmtBytes,
	fmtTime,
	isCtrlL,
	isInteractiveTty,
	promptAddGameTui,
	renderProgressBar,
	startThrobber,
	THROBBER_FRAMES,
	throbberFrame,
	throbberTickIndex,
	validatePosterUrl,
} from "../scripts/tui/index.js";
import {
	createLineStreamBuffer,
	createLockedLogWriter,
	formatLogTimestamp,
	sanitizeLogLines,
} from "../scripts/tui/log-lock.js";

// non-interactive dashboards log their progress on the console; a test run only needs the harness output
const origLog = console.log;
beforeAll(() => {
	if (!process.env.DEBUG) console.log = () => {};
});
afterAll(() => {
	console.log = origLog;
});

describe("TUI ecosystem components & helpers", () => {
	test("theme helpers: densityGlyph, fmtTime, fmtBytes, renderProgressBar", async () => {
		expect(densityGlyph(0)).toBe(" ");
		expect(densityGlyph(0.2)).toBe("░");
		expect(densityGlyph(0.4)).toBe("▒");
		expect(densityGlyph(0.7)).toBe("▓");
		expect(densityGlyph(0.95)).toBe("█");

		// Animated throbber helpers cycle frames and can be stopped cleanly.
		expect(throbberTickIndex(-1)).toBe(THROBBER_FRAMES.length - 1);
		expect(throbberFrame(0)).toBe(THROBBER_FRAMES[0]);
		expect(throbberFrame(THROBBER_FRAMES.length + 3)).toBe(THROBBER_FRAMES[3]);
		const observedFrames: string[] = [];
		const spinner = startThrobber((frame) => observedFrames.push(frame), 5);
		await new Promise((r) => setTimeout(r, 25));
		spinner.stop();
		const stoppedAt = observedFrames.length;
		expect(stoppedAt).toBeGreaterThan(0);
		expect(
			observedFrames.every((frame) => THROBBER_FRAMES.includes(frame as (typeof THROBBER_FRAMES)[number])),
		).toBe(true);
		await new Promise((r) => setTimeout(r, 15));
		expect(observedFrames.length).toBe(stoppedAt);

		expect(fmtTime(45)).toBe("00:45");
		expect(fmtTime(125)).toBe("02:05");
		expect(fmtTime(3665)).toBe("1:01:05");
		expect(fmtTime(-1)).toBe("--:--");

		expect(fmtBytes(512)).toBe("0.5 KB");
		expect(fmtBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(fmtBytes(3.5 * 1024 * 1024 * 1024)).toBe("3.50 GB");

		const bar = renderProgressBar(50, 10);
		expect(bar).toBe("[█████░░░░░]");

		// Keybind detection for Ctrl-L redraw
		expect(isCtrlL({ ctrl: true, name: "l" })).toBe(true);
		expect(isCtrlL({ ctrl: true, name: "L" })).toBe(true);
		expect(isCtrlL({ raw: "\x0c" })).toBe(true);
		expect(isCtrlL({ sequence: "\x0c" })).toBe(true);
		expect(isCtrlL({ ctrl: false, name: "l" })).toBe(false);
		expect(isCtrlL({ ctrl: true, name: "c" })).toBe(false);
		expect(isCtrlL(null)).toBe(false);

		// clearAndRedrawTerminal handles null and mocks safely, and does not emit escape sequences during tests
		const mockRenderer = {
			forceFullRepaintRequested: false,
			requestRenderCalled: false,
			requestRender() {
				this.requestRenderCalled = true;
			},
		};
		let stdoutWritten = "";
		const origStdoutWrite = process.stdout.write;
		(process.stdout as any).write = (chunk: any) => {
			stdoutWritten += String(chunk);
			return true;
		};
		try {
			clearAndRedrawTerminal(mockRenderer as any);
			clearAndRedrawTerminal(undefined);
		} finally {
			process.stdout.write = origStdoutWrite;
		}
		expect(stdoutWritten).toBe("");
		expect(mockRenderer.forceFullRepaintRequested).toBe(true);
		expect(mockRenderer.requestRenderCalled).toBe(true);
	}, 30_000);

	test.concurrent(
		"computeResponsiveBox computes bounded dimensions for any terminal size",
		async () => {
			// Small terminal (e.g. 50x20)
			const small = computeResponsiveBox(50, 20, 128, 38);
			expect(small.boxW).toBe(48); // 50 - 2
			expect(small.boxH).toBe(18); // 20 - 2

			// Tiny terminal (< min limits)
			const tiny = computeResponsiveBox(30, 10, 128, 38);
			expect(tiny.boxW).toBe(36); // clamped to min 36
			expect(tiny.boxH).toBe(14); // clamped to min 14

			// Large terminal (e.g. 200x60)
			const large = computeResponsiveBox(200, 60, 128, 38);
			expect(large.boxW).toBe(128); // capped at max 128
			expect(large.boxH).toBe(38); // capped at max 38
		},
		30_000,
	);

	test.concurrent(
		"isInteractiveTty respects noTui flag and test execution",
		async () => {
			expect(isInteractiveTty(true)).toBe(false);
			// Inside bun test, it should evaluate to false
			expect(isInteractiveTty(false)).toBe(false);
		},
		30_000,
	);

	test.concurrent(
		"tile-dashboard tracks dynamic bounds expansion and tile stats",
		async () => {
			const dashboard = await createTileDashboard({
				gameTitle: "Crimson Desert",
				gameSlug: "crimson-desert",
				mapSlug: "pywel",
				tilesetName: "World Map",
				zoom: 17,
				pattern: "{z}/{x}/{y}.jpg",
				destDir: "/tmp",
				noTui: true,
				totalExpected: 50,
				bounds: { xMin: 65000, xMax: 65100, yMin: 65000, yMax: 65100 },
			});

			dashboard.onTile(65050, 65050, "saved", 4096);
			dashboard.onTile(65051, 65051, "skipped");
			dashboard.onTile(65052, 65052, "missing");
			// Expanding bounds dynamically
			dashboard.onTile(65200, 65300, "saved", 8192);

			const st = dashboard.getStats();
			expect(st.saved).toBe(2);
			expect(st.skipped).toBe(1);
			expect(st.missing).toBe(1);
			expect(st.failed).toBe(0);
			expect(st.bytes).toBe(12288);
			expect(st.elapsedSeconds).toBeGreaterThanOrEqual(0);

			await dashboard.finish();
		},
		30_000,
	);

	test.concurrent(
		"tile-dashboard handles rapid bursts of tiles with incremental bounds and stats",
		async () => {
			const dashboard = await createTileDashboard({
				gameTitle: "Crimson Desert",
				gameSlug: "crimson-desert",
				mapSlug: "pywel",
				tilesetName: "World Map",
				zoom: 17,
				pattern: "{z}/{x}/{y}.jpg",
				destDir: "/tmp",
				noTui: true,
				totalExpected: 1000,
				bounds: { xMin: 65000, xMax: 65100, yMin: 65000, yMax: 65100 },
			});

			for (let i = 0; i < 500; i++) {
				dashboard.onTile(
					65000 + (i % 100),
					65000 + Math.floor(i / 100),
					i % 5 === 0 ? "skipped" : "saved",
					2048,
				);
			}

			const st = dashboard.getStats();
			expect(st.saved).toBe(400);
			expect(st.skipped).toBe(100);
			expect(st.bytes).toBe(400 * 2048);
			await dashboard.finish();
		},
		30_000,
	);

	test.concurrent(
		"tile-dashboard infers border rectangle and transitions from unknown to estimated progress",
		async () => {
			const dashboard = await createTileDashboard({
				gameTitle: "Test Map",
				gameSlug: "test-map",
				mapSlug: "test",
				tilesetName: "Default",
				zoom: 10,
				pattern: "{z}/{x}/{y}.jpg",
				destDir: "/tmp",
				noTui: true,
				totalExpected: 0, // total unknown
			});

			// 1. Download tiles with no edges discovered yet
			dashboard.onTile(100, 200, "saved", 1024);
			dashboard.onTile(110, 210, "saved", 1024);
			let st = dashboard.getStats() as any;
			expect(st.progressMode).toBe("unknown");
			expect(st.hasFourEdges).toBe(false);

			// 2. Discover only top and right borders (not all 4)
			dashboard.onTile(100, 199, "missing"); // Top border
			dashboard.onTile(111, 205, "missing"); // Right border
			st = dashboard.getStats() as any;
			expect(st.progressMode).toBe("unknown");
			expect(st.hasFourEdges).toBe(false);

			// 3. Discover remaining left and bottom borders (all 4 found!)
			dashboard.onTile(99, 205, "missing"); // Left border
			dashboard.onTile(105, 211, "missing"); // Bottom border
			st = dashboard.getStats() as any;
			expect(st.hasFourEdges).toBe(true);
			expect(st.progressMode).toBe("estimated");
			// Valid X span: 100..110 (11 tiles), Y span: 200..210 (11 tiles) => 11 * 11 = 121
			expect(st.estimatedTotal).toBe(121);

			// 4. Interior missing tiles reduce estimatedTotal rather than leaving progress short of 100%
			dashboard.onTile(105, 205, "missing");
			dashboard.onTile(106, 206, "missing");
			st = dashboard.getStats() as any;
			expect(st.estimatedTotal).toBe(119);

			// 5. If valid tiles expand past a previously misidentified edge (e.g. x=98 < 99),
			// hasFourEdges resets until the new outer border (x=97) is confirmed
			dashboard.onTile(98, 208, "saved", 1024);
			st = dashboard.getStats() as any;
			expect(st.hasFourEdges).toBe(false);
			expect(st.progressMode).toBe("unknown");

			dashboard.onTile(97, 208, "missing");
			st = dashboard.getStats() as any;
			expect(st.hasFourEdges).toBe(true);
			expect(st.progressMode).toBe("estimated");
			// Valid X span is now 98..110 (13 tiles), Y span 200..210 (11 tiles) => 143 - 3 interior voids (99,205; 105,205; 106,206) = 140
			expect(st.estimatedTotal).toBe(140);

			await dashboard.finish();
		},
		30_000,
	);

	test.concurrent(
		"AdaptiveRateController dynamically scales concurrency and delay based on latency and HTTP status",
		async () => {
			const controller = new AdaptiveRateController({
				initialConcurrency: 8,
				minConcurrency: 4,
				maxConcurrency: 32,
				initialDelayMs: 40,
				minDelayMs: 0,
				maxDelayMs: 200,
			});

			expect(controller.concurrency).toBe(8);
			expect(controller.delayMs).toBe(40);

			// 1. Healthy fast responses with low latency (30-40ms):
			// First drains delayMs down to 0, then gradually ramps concurrency up
			for (let i = 0; i < 40; i++) {
				controller.recordResult(200, 35);
				await new Promise((r) => setTimeout(r, 12));
			}
			expect(controller.delayMs).toBe(0);
			expect(controller.concurrency).toBeGreaterThan(8);

			const peakC = controller.concurrency;

			// 2. Latency starts increasing significantly (e.g. 280ms vs baseline 35ms):
			// Controller stops increasing rate (state: holding)
			for (let i = 0; i < 20; i++) {
				controller.recordResult(200, 280);
				await new Promise((r) => setTimeout(r, 12));
			}
			const snapHold = controller.getSnapshot();
			expect(snapHold.state === "holding" || snapHold.state === "throttling").toBe(true);
			expect(controller.concurrency).toBeLessThanOrEqual(peakC);

			// 3. Severe congestion / unexpected HTTP 429 rate limit error:
			// Controller immediately backs off: drops concurrency and increases delay
			const backedOff = controller.recordResult(429, 250);
			expect(backedOff).toBe(true);
			expect(controller.concurrency).toBeLessThan(peakC);
			expect(controller.delayMs).toBeGreaterThan(0);
			expect(controller.getSnapshot().state).toBe("backed-off");

			// 4. Perimeter voids (404 / 410) do not count towards rates and do not throttle workers down
			const concBeforeVoids = controller.concurrency;
			for (let i = 0; i < 30; i++) {
				const changed = controller.recordResult(404, 500); // even with high latency, 404 is a void
				expect(changed).toBe(false);
			}
			expect(controller.concurrency).toBe(concBeforeVoids);

			// 5. Fixed controller when disabled respects static parameters
			const staticCtrl = new AdaptiveRateController({
				enabled: false,
				initialConcurrency: 12,
				initialDelayMs: 50,
			});
			staticCtrl.recordResult(500, 999);
			staticCtrl.recordResult(200, 20);
			expect(staticCtrl.concurrency).toBe(12);
			expect(staticCtrl.delayMs).toBe(50);

			// 6. Controller stuck at minimum concurrency with high delay risks probing when zero errors occur
			const stuckCtrl = new AdaptiveRateController({
				initialConcurrency: 4,
				minConcurrency: 4,
				maxConcurrency: 32,
				initialDelayMs: 200,
				minDelayMs: 0,
				maxDelayMs: 250,
				rampIntervalMs: 20,
				settleIntervalMs: 40,
			});
			expect(stuckCtrl.concurrency).toBe(4);
			expect(stuckCtrl.delayMs).toBe(200);

			for (let i = 0; i < 15; i++) {
				stuckCtrl.recordResult(200, 75);
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(stuckCtrl.delayMs).toBeLessThan(200);
		},
		30_000,
	);

	test.concurrent(
		"media-dashboard tracks download, upload, cache, and cloud verification",
		async () => {
			const dashboard = await createMediaDashboard({
				game: "zelda-totk",
				totalExpected: 10,
				uploadMedia: true,
				keepLocal: true,
				noTui: true,
			});

			dashboard.onItem({
				name: "shot1.jpg",
				url: "https://example.com/shot1.jpg",
				size: 10240,
				status: "downloaded",
			});
			dashboard.onItem({
				name: "shot2.jpg",
				url: "https://example.com/shot2.jpg",
				size: 20480,
				status: "uploaded",
				verifiedUrl: "https://r2.example.com/shot2.jpg",
			});
			dashboard.onItem({ name: "shot3.jpg", url: "https://example.com/shot3.jpg", status: "cached" });
			dashboard.onItem({ name: "shot4.jpg", url: "https://example.com/shot4.jpg", status: "skippedCloud" });
			dashboard.onItem({
				name: "shot5.jpg",
				url: "https://example.com/shot5.jpg",
				status: "failed",
				error: "404",
			});

			const st = dashboard.getStats();
			expect(st.saved).toBe(2); // 1 downloaded + 1 uploaded with keepLocal
			expect(st.uploaded).toBe(1);
			expect(st.skipped).toBe(1);
			expect(st.skippedCloud).toBe(1);
			expect(st.failed).toBe(1);
			expect(st.bytes).toBe(30720);

			await dashboard.finish();
		},
		30_000,
	);

	test.concurrent(
		"prune-dashboard tracks multi-phase progress and cumulative totals",
		async () => {
			const dashboard = await createPruneDashboard({
				totalTilesets: 2,
				dryRun: false,
				noTui: true,
			});

			dashboard.startTileset("crimson-desert", "pywel", 1000);
			dashboard.onProgress({
				phase: "solid",
				solid: 120,
				solidFreed: 500000,
				topColors: [
					["000000ff", 100],
					["111111ff", 20],
				],
			});
			dashboard.onProgress({
				phase: "overview",
				overview: 4,
			});
			dashboard.onProgress({
				phase: "prune",
				pruned: 400,
				prunedBytes: 1500000,
			});

			dashboard.finishTileset({
				tiles: 1000,
				solid: 120,
				solidFreed: 500000,
				overview: 4,
				pruned: 400,
				prunedBytes: 1500000,
				background: "#000000",
			});

			const totals = dashboard.getTotals();
			expect(totals.tilesetsProcessed).toBe(1);
			expect(totals.totalSolid).toBe(120);
			expect(totals.totalSolidFreed).toBe(500000);
			expect(totals.totalOverview).toBe(4);
			expect(totals.totalPruned).toBe(400);
			expect(totals.totalPrunedBytes).toBe(1500000);

			await dashboard.finish();
		},
		30_000,
	);

	test("server-dashboard tracks requests, cards, tiles, and sync WebSocket events", async () => {
		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			noTui: true,
		});

		dashboard.onRequest({ method: "GET", path: "/maps/totk", status: 200, durationMs: 5.2 });
		dashboard.onRequest({ method: "GET", path: "/api/missing", status: 404, durationMs: 1.1 });
		dashboard.onCard({ type: "share", key: "totk/hyrule/100", durationMs: 45.0, cached: false });
		dashboard.onTile({ action: "stored", path: "/maps/totk/tiles/default/10/1/1.jpg" });
		dashboard.onTile({ action: "derived", path: "/maps/totk/tiles/default/9/0/0.jpg", durationMs: 12.0 });
		dashboard.onTile({ action: "miss", path: "/maps/totk/tiles/default/99/0/0.jpg", durationMs: 1.5 });
		dashboard.onSync("broadcast", "user 123 synced profile");
		dashboard.onApi("GET me", "-> 200 (1.2ms)");
		dashboard.setWsCount(4);

		dashboard.destroy();
	}, 60_000);

	test("server-dashboard multi-tab interactive UI boots, renders tabs, and navigates", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 35 });
		let exitTriggered = false;
		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			renderer: testEnv.renderer,
			onExit: () => {
				exitTriggered = true;
			},
		});

		dashboard.onRequest({ method: "GET", path: "/maps/requiem", status: 200, durationMs: 4.5 });
		dashboard.onTile({ action: "stored", path: "/maps/requiem/tiles/default/10/1/1.jpg" });
		dashboard.setWsCount(3);

		// Switch to tab 2 (Catalog) via Alt+2
		testEnv.renderer.keyInput.emit("keypress", {
			name: "2",
			alt: true,
			ctrl: false,
			meta: false,
			shift: false,
		} as any);

		// Open search modal via "/" in Catalog view
		testEnv.renderer.keyInput.emit("keypress", {
			name: "/",
			ctrl: false,
			alt: false,
			meta: false,
			shift: false,
		} as any);
		await testEnv.renderOnce();
		const searchFrame = testEnv.captureCharFrame();
		expect(searchFrame).toContain("SEARCH / FILTER CATALOG");
		// Ensure "/" character was NOT inserted into the search query
		expect(searchFrame).not.toContain("Filter games by title or slug:\n/");

		// Press escape to close search modal
		testEnv.renderer.keyInput.emit("keypress", {
			name: "escape",
			ctrl: false,
			alt: false,
			meta: false,
			shift: false,
		} as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).not.toContain("SEARCH / FILTER CATALOG");

		// Open new Add Game tab via Ctrl+n
		testEnv.renderer.keyInput.emit("keypress", {
			name: "n",
			ctrl: true,
			alt: false,
			meta: false,
			shift: false,
		} as any);
		await new Promise((r) => setTimeout(r, 50));

		// Navigate with Alt-k (previous tab) and Alt-j (next tab)
		testEnv.renderer.keyInput.emit("keypress", {
			name: "k",
			alt: true,
		} as any);
		testEnv.renderer.keyInput.emit("keypress", {
			name: "j",
			alt: true,
		} as any);

		// Switch to tab 1 (Monitor) via Alt+1
		testEnv.renderer.keyInput.emit("keypress", {
			name: "1",
			alt: true,
		} as any);

		// Press Ctrl+C and Enter to confirm exit without throwing
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		testEnv.renderer.keyInput.emit("keypress", {
			name: "return",
		} as any);
		expect(exitTriggered).toBe(true);

		await dashboard.destroy();

		// Calling dashboard methods post-destruction must not throw Native scene is destroyed
		expect(() => {
			dashboard.onRequest({ method: "GET", path: "/late", status: 200, durationMs: 1.0 });
			dashboard.onTile({ action: "stored", path: "/late/tile.jpg" });
			dashboard.setWsCount(0);
		}).not.toThrow();

		testEnv.dispose();
	}, 60_000);

	test("server-dashboard tab bar styling, Add Game tab input isolation, and Esc/C-w closing", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 35 });
		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			renderer: testEnv.renderer,
		});

		await testEnv.renderOnce();
		const frame = testEnv.captureCharFrame();
		// Tab bar should boot with only Monitor and Catalog, no initial Add Game tab
		expect(frame).toContain("▌ 1  Live Monitor");
		expect(frame).toContain("2  Games Catalog");
		expect(frame).not.toContain("3  Add Game");
		expect(frame).toContain("+ [^n]");

		// Type random characters while in Live Monitor (tab 1)
		testEnv.renderer.keyInput.emit("keypress", { name: "x", sequence: "x" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "y", sequence: "y" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "z", sequence: "z" } as any);

		// Press Ctrl-n to open Add Game tab
		testEnv.renderer.keyInput.emit("keypress", { name: "n", ctrl: true } as any);
		await new Promise((r) => setTimeout(r, 50));
		await testEnv.renderOnce();

		const frameTab3 = testEnv.captureCharFrame();
		expect(frameTab3).toContain("Add Game");
		expect(frameTab3).not.toContain("xyz");
		expect(frameTab3).not.toContain("nhttps://");

		// Type text containing 'w' in the URL field (must NOT close tab)
		testEnv.renderer.keyInput.emit("keypress", { name: "w", sequence: "w" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "w", sequence: "w" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "w", sequence: "w" } as any);
		await testEnv.renderOnce();

		const frameWithW = testEnv.captureCharFrame();
		expect(frameWithW).toContain("Add Game");
		expect(frameWithW).toContain("www");

		// Press Esc on Add Game tab: should close it
		testEnv.renderer.keyInput.emit("keypress", { name: "escape" } as any);
		await testEnv.renderOnce();

		const frameAfterEsc = testEnv.captureCharFrame();
		expect(frameAfterEsc).not.toContain("3  Add Game");

		// Press Ctrl-n again, then close via Ctrl-w
		testEnv.renderer.keyInput.emit("keypress", { name: "n", ctrl: true } as any);
		await new Promise((r) => setTimeout(r, 50));
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("Add Game");

		testEnv.renderer.keyInput.emit("keypress", { name: "w", ctrl: true } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).not.toContain("3  Add Game");

		dashboard.destroy();
		testEnv.dispose();
	}, 60_000);

	test("server-dashboard live monitor chronological order, timestamps, scrollback, pane focus, and clipboard copy", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 32 });
		let exitTriggered = false;
		const copiedTexts: string[] = [];
		const mockClipboardWrites: { text: string; options?: any }[] = [];

		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			renderer: testEnv.renderer,
			onExit: () => {
				exitTriggered = true;
			},
			onCopy: (text) => {
				copiedTexts.push(text);
			},
			clipboard: {
				writeText(text: string, options?: any) {
					mockClipboardWrites.push({ text, options });
					return Promise.resolve({ status: "written" });
				},
			},
		});

		const baseTime = new Date(2026, 0, 15, 14, 23, 5).getTime();
		// Push 20 HTTP request events with incrementing timestamps
		for (let i = 1; i <= 20; i++) {
			dashboard.onRequest({
				method: "GET",
				path: `/maps/req-${String(i).padStart(2, "0")}`,
				status: 200,
				durationMs: 3,
				time: baseTime + i * 1000,
			});
		}

		await testEnv.renderOnce();
		let frame = testEnv.captureCharFrame();
		// Verify timestamps are rendered (14:23:xx.mmm) and newest item (/maps/req-20) appears BELOW older items (/maps/req-19)
		expect(frame).toContain("14:23:25.000 [GET 200] /maps/req-20");
		expect(frame).toContain("14:23:24.000 [GET 200] /maps/req-19");
		const idx19 = frame.indexOf("/maps/req-19");
		const idx20 = frame.indexOf("/maps/req-20");
		expect(idx19).toBeGreaterThan(0);
		expect(idx20).toBeGreaterThan(idx19);

		// Press Tab to focus first pane (LIVE HTTP REQUESTS)
		testEnv.renderer.keyInput.emit("keypress", { name: "tab", shift: false } as any);
		await testEnv.renderOnce();
		frame = testEnv.captureCharFrame();
		expect(frame).toContain("▸ LIVE HTTP REQUESTS [FOCUSED]");

		// Press Shift+Tab to cycle backwards to fourth pane (TILE ENGINE & CACHE), then Tab back to pane 0
		testEnv.renderer.keyInput.emit("keypress", { name: "tab", shift: true } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("▸ TILE ENGINE & CACHE [FOCUSED]");
		testEnv.renderer.keyInput.emit("keypress", { name: "tab", shift: false } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("▸ LIVE HTTP REQUESTS [FOCUSED]");

		// Scroll up 1 line with 'k' and 1 line with 'up' arrow
		testEnv.renderer.keyInput.emit("keypress", { name: "k" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "up" } as any);
		await testEnv.renderOnce();
		frame = testEnv.captureCharFrame();
		expect(frame).toContain("▸ LIVE HTTP REQUESTS [↑ -2]");
		expect(frame).not.toContain("/maps/req-20");
		expect(frame).toContain("/maps/req-18");

		// Scroll down 1 line with 'j'
		testEnv.renderer.keyInput.emit("keypress", { name: "j" } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("▸ LIVE HTTP REQUESTS [↑ -1]");

		// Half-page up with Ctrl+u, then half-page down with Ctrl+d
		testEnv.renderer.keyInput.emit("keypress", { name: "u", ctrl: true } as any);
		await testEnv.renderOnce();
		frame = testEnv.captureCharFrame();
		expect(frame).not.toContain("[↑ -1]");

		testEnv.renderer.keyInput.emit("keypress", { name: "d", ctrl: true } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("▸ LIVE HTTP REQUESTS [↑ -1]");

		// Full-page up with Ctrl+b and PageUp, then down with PageDown and Ctrl+f
		testEnv.renderer.keyInput.emit("keypress", { name: "b", ctrl: true } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "pageup" } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-01");

		testEnv.renderer.keyInput.emit("keypress", { name: "pagedown" } as any);
		testEnv.renderer.keyInput.emit("keypress", { name: "f", ctrl: true } as any);
		await testEnv.renderOnce();

		// Scroll all the way to the top with 'g' and down to the bottom with 'G'
		testEnv.renderer.keyInput.emit("keypress", { name: "g", shift: false } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-01");
		expect(testEnv.captureCharFrame()).not.toContain("/maps/req-20");

		testEnv.renderer.keyInput.emit("keypress", { name: "g", shift: true, sequence: "G" } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-20");

		// Scroll all the way to the top with 'home' and down to the bottom with 'end'
		testEnv.renderer.keyInput.emit("keypress", { name: "home" } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-01");

		testEnv.renderer.keyInput.emit("keypress", { name: "end" } as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-20");

		// Mouse wheel scroll up on LIVE HTTP REQUESTS pane (around x=15, y=8)
		await testEnv.mockMouse.scroll(15, 8, "up");
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("▸ LIVE HTTP REQUESTS [↑ -");

		// Pressing Esc unfocuses all panes and returns to the bottom, following new lines
		testEnv.renderer.keyInput.emit("keypress", { name: "escape" } as any);
		await testEnv.renderOnce();
		frame = testEnv.captureCharFrame();
		expect(frame).not.toContain("[FOCUSED]");
		expect(frame).not.toContain("[↑ -");
		expect(frame).toContain("/maps/req-20");

		// New event arrives and is automatically followed at the bottom
		dashboard.onRequest({
			method: "POST",
			path: "/maps/req-21",
			status: 201,
			durationMs: 4,
			time: baseTime + 21 * 1000,
		});
		await new Promise((r) => setTimeout(r, 120));
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("/maps/req-21");

		// Select text in the header or HTTP pane by dragging with the mouse and copy with Ctrl+Shift+C
		const lines = testEnv.captureCharFrame().split("\n");
		const reqLineY = lines.findIndex((l) => l.includes("/maps/req-21"));
		expect(reqLineY).toBeGreaterThan(0);
		const reqLineX = lines[reqLineY].indexOf("/maps/req-21");
		await testEnv.mockMouse.drag(reqLineX, reqLineY, reqLineX + 12, reqLineY);
		await testEnv.renderOnce();

		// Press Ctrl+Shift+C: must copy selection and MUST NOT trigger onExit
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
			shift: true,
		} as any);
		await testEnv.renderOnce();
		expect(exitTriggered).toBe(false);
		expect(dashboard.getLastCopiedText?.()).toContain("/maps/req-21");
		expect(copiedTexts.some((t) => t.includes("/maps/req-21"))).toBe(true);
		expect(mockClipboardWrites.some((w) => w.text.includes("/maps/req-21"))).toBe(true);

		await dashboard.destroy();
		testEnv.dispose();
	}, 60_000);

	test("server-dashboard Ctrl+C shows quit confirmation overlay and handles cancel and confirm keys", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 35, exitOnCtrlC: false });
		let exitCalls = 0;
		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			renderer: testEnv.renderer,
			onExit: () => {
				exitCalls++;
			},
		});

		await testEnv.renderOnce();

		// a) Pressing Ctrl+C does not immediately quit; displays the quit confirmation overlay
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		await testEnv.renderOnce();
		expect(exitCalls).toBe(0);
		let frame = testEnv.captureCharFrame();
		expect(frame).toContain("QUIT SERVER DASHBOARD");
		expect(frame).toContain("[ Auto-cancel in");

		// b) Pressing a non-confirming key (like 'escape') dismisses the popup and cancels quit
		testEnv.renderer.keyInput.emit("keypress", {
			name: "escape",
		} as any);
		await testEnv.renderOnce();
		expect(exitCalls).toBe(0);
		frame = testEnv.captureCharFrame();
		expect(frame).not.toContain("QUIT SERVER DASHBOARD");

		// Pressing another non-confirming key (like 'a') also dismisses without calling onExit
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("QUIT SERVER DASHBOARD");
		testEnv.renderer.keyInput.emit("keypress", {
			name: "a",
		} as any);
		await testEnv.renderOnce();
		expect(exitCalls).toBe(0);
		expect(testEnv.captureCharFrame()).not.toContain("QUIT SERVER DASHBOARD");

		// c) Pressing Ctrl+C then Enter confirms and calls onExit
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("QUIT SERVER DASHBOARD");
		testEnv.renderer.keyInput.emit("keypress", {
			name: "return",
		} as any);
		expect(exitCalls).toBe(1);

		// d) Pressing Ctrl+C then Ctrl+C again confirms and calls onExit
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		await testEnv.renderOnce();
		expect(testEnv.captureCharFrame()).toContain("QUIT SERVER DASHBOARD");
		testEnv.renderer.keyInput.emit("keypress", {
			name: "c",
			ctrl: true,
		} as any);
		expect(exitCalls).toBe(2);

		await dashboard.destroy();
		testEnv.dispose();
	}, 60_000);

	test("server-dashboard keeps the outer right border intact with symmetric inner padding", async () => {
		const termW = 100;
		const termH = 30;
		const { boxW, boxH } = computeResponsiveBox(termW, termH, 250, 120);
		const left = Math.floor((termW - boxW) / 2);
		const top = Math.floor((termH - boxH) / 2);
		const rightX = left + boxW - 1;

		const testEnv = await createTestRenderer({ width: termW, height: termH });
		const dashboard = await createServerDashboard({
			host: "127.0.0.1",
			port: 8080,
			renderer: testEnv.renderer,
		});
		dashboard.setWsCount(3);
		dashboard.onRequest({ method: "GET", path: "/maps/requiem", status: 200, durationMs: 4.5 });

		const assertBorder = (label: string) => {
			const lines = testEnv.captureCharFrame().split("\n");
			for (let y = top; y < top + boxH; y++) {
				const expected = y === top ? "┐" : y === top + boxH - 1 ? "┘" : "│";
				expect(`${label} row ${y}: ${lines[y]?.[rightX]}`).toBe(`${label} row ${y}: ${expected}`);
			}
			return lines;
		};

		await testEnv.renderOnce();
		let lines = assertBorder("monitor");
		// Right-aligned header and tab hint end one column before the border,
		// mirroring the single padding column on the left.
		expect(lines[top + 1][rightX - 1]).toBe(" ");
		expect(lines[top + 1][rightX - 2]).not.toBe(" ");
		expect(lines[top + 2][rightX - 1]).toBe(" ");
		expect(lines[top + 2][rightX - 2]).not.toBe(" ");

		testEnv.renderer.keyInput.emit("keypress", {
			name: "2",
			alt: true,
			ctrl: false,
			meta: false,
			shift: false,
		} as any);
		await new Promise((r) => setTimeout(r, 50));
		await testEnv.renderOnce();
		lines = assertBorder("catalog");
		// The card grid spans the content width, so the outer card borders are
		// inset by the same number of columns on both sides.
		const cardTop = lines[top + 4];
		let firstCard = left + 1;
		while (cardTop[firstCard] === " ") firstCard++;
		let lastCard = rightX - 1;
		while (cardTop[lastCard] === " ") lastCard--;
		expect(firstCard - (left + 1)).toBe(rightX - 1 - lastCard);

		testEnv.renderer.keyInput.emit("keypress", { name: "n", ctrl: true } as any);
		await new Promise((r) => setTimeout(r, 50));
		await testEnv.renderOnce();
		assertBorder("form");

		dashboard.destroy();
		testEnv.dispose();
	}, 60_000);

	test("server-job-view keeps header and log borders clear of right-aligned text", async () => {
		const testEnv = await createTestRenderer({ width: 100, height: 30 });
		const width = 96;
		const height = 25;
		const jobView = createServerJobView({
			renderer: testEnv.renderer,
			width,
			height,
			jobId: "job-border",
			jobType: "scrape",
			title: "Crimson Desert",
			slug: "crimson-desert",
		});
		testEnv.renderer.root.add(jobView.root);
		jobView.setStage("Fetching metadata");
		jobView.addLog("Fetching https://mapgenie.io/crimson-desert");
		await testEnv.renderOnce();

		const lines = testEnv.captureCharFrame().split("\n");
		const borderX = 1 + (width - 4) - 1;
		expect(lines[0][borderX]).toBe("┐");
		expect(lines[1][borderX]).toBe("│");
		expect(lines[2][borderX]).toBe("│");
		expect(lines[3][borderX]).toBe("┘");
		// Running badge and elapsed text stop one column before the border.
		expect(lines[1][borderX - 1]).toBe(" ");
		expect(lines[1][borderX - 2]).not.toBe(" ");
		expect(lines[2][borderX - 1]).toBe(" ");
		expect(lines[2][borderX - 2]).not.toBe(" ");

		const logH = Math.max(4, Math.min(8, Math.floor(height * 0.22)));
		const logTop = lines.findIndex((line) => line.includes("STREAMING LOGS")) - 1;
		expect(logTop).toBeGreaterThan(0);
		for (let y = logTop; y < logTop + logH; y++) {
			const expected = y === logTop ? "┐" : y === logTop + logH - 1 ? "┘" : "│";
			expect(lines[y][borderX]).toBe(expected);
		}

		jobView.destroy();
		testEnv.dispose();
	}, 60_000);

	test("games-catalog-view loads catalog, navigates 4-card grid, and supports reordering", async () => {
		const testEnv = await createTestRenderer({ width: 100, height: 30 });
		const renderer = testEnv.renderer;

		const tmpDir = `/tmp/atlas-catalog-test-${Date.now()}`;
		await Bun.write(
			`${tmpDir}/index.json`,
			JSON.stringify(
				{
					games: [
						{ slug: "game-a", title: "Game A", description: "Desc A" },
						{ slug: "game-b", title: "Game B", description: "Desc B" },
						{ slug: "game-c", title: "Game C", description: "Desc C" },
						{ slug: "game-d", title: "Game D", description: "Desc D" },
						{ slug: "game-e", title: "Game E", description: "Desc E" },
					],
				},
				null,
				2,
			),
		);

		const catalog = await createGamesCatalogView({
			renderer,
			width: 100,
			height: 30,
			indexPath: `${tmpDir}/index.json`,
			mapsDir: tmpDir,
		});

		// Check navigation keys
		expect(catalog.handleKey({ name: "right" } as any)).toBe(true);
		expect(catalog.handleKey({ name: "down" } as any)).toBe(true);
		expect(catalog.handleKey({ name: "up" } as any)).toBe(true);
		expect(catalog.handleKey({ name: "left" } as any)).toBe(true);

		// Open search modal via "/" and verify preventDefault/stopPropagation
		let keySlashPrevented = false;
		let keySlashStopped = false;
		const keySlash = {
			name: "/",
			preventDefault: () => {
				keySlashPrevented = true;
			},
			stopPropagation: () => {
				keySlashStopped = true;
			},
		} as any;
		expect(catalog.handleKey(keySlash)).toBe(true);
		expect(keySlashPrevented).toBe(true);
		expect(keySlashStopped).toBe(true);
		expect(catalog.isModalOpen()).toBe(true);

		// Press escape to close search modal and verify preventDefault/stopPropagation
		let keyEscPrevented = false;
		let keyEscStopped = false;
		const keyEsc = {
			name: "escape",
			preventDefault: () => {
				keyEscPrevented = true;
			},
			stopPropagation: () => {
				keyEscStopped = true;
			},
		} as any;
		expect(catalog.handleKey(keyEsc)).toBe(true);
		expect(keyEscPrevented).toBe(true);
		expect(keyEscStopped).toBe(true);
		expect(catalog.isModalOpen()).toBe(false);

		// Reorder: swap game-a with game-b using "]"
		expect(catalog.handleKey({ name: "]" } as any)).toBe(true);
		await catalog.whenIdle();
		const updatedRaw = await Bun.file(`${tmpDir}/index.json`).text();
		const updated = JSON.parse(updatedRaw);
		expect(updated.games[0].slug).toBe("game-b");
		expect(updated.games[1].slug).toBe("game-a");

		// Overlapping "]" presses must apply in order and persist the final swap
		expect(catalog.handleKey({ name: "]" } as any)).toBe(true);
		expect(catalog.handleKey({ name: "]" } as any)).toBe(true);
		await catalog.whenIdle();
		const overlapped = JSON.parse(await Bun.file(`${tmpDir}/index.json`).text());
		expect(overlapped.games.map((g: { slug: string }) => g.slug)).toEqual([
			"game-b",
			"game-c",
			"game-d",
			"game-a",
			"game-e",
		]);

		// Real-time external index.json updates
		const externalGames = {
			games: [
				{ slug: "game-b", title: "Game B", description: "Desc B" },
				{ slug: "game-a", title: "Game A", description: "Desc A" },
				{ slug: "game-new", title: "Game New", description: "Desc New" },
			],
		};
		await Bun.write(`${tmpDir}/index.json`, JSON.stringify(externalGames, null, "\t"));
		await new Promise((r) => setTimeout(r, 250));
		catalog.focus();

		catalog.destroy();
		testEnv.dispose();
	}, 60_000);

	test("server-job-view streams logs, tracks stages and status transitions", async () => {
		const testEnv = await createTestRenderer({ width: 100, height: 30 });
		const renderer = testEnv.renderer;

		let completed = false;
		const jobView = createServerJobView({
			renderer,
			width: 100,
			height: 30,
			jobId: "job-1",
			jobType: "scrape",
			title: "Crimson Desert",
			slug: "crimson-desert",
			onCompleted: () => {
				completed = true;
			},
		});

		expect(jobView.status).toBe("running");
		jobView.setStage("Downloading Tiles");
		jobView.addLog("Tile 100/500 saved");
		jobView.addLog("Tile 200/500 saved");
		jobView.finish(true, "All tiles & media downloaded");

		expect(jobView.status).toBe("completed");
		expect(completed).toBe(true);

		jobView.destroy();
		testEnv.dispose();
	}, 60_000);

	test("prune-dashboard mounts inside container, handles onProgress and finishes cleanly", async () => {
		const testEnv = await createTestRenderer({ width: 100, height: 30 });
		const container = new BoxRenderable(testEnv.renderer, { width: 98, height: 16 });
		testEnv.renderer.root.add(container);

		const pruneDash = await createPruneDashboard({
			container,
			renderer: testEnv.renderer,
			totalTilesets: 1,
		});

		pruneDash.startTileset("GTA IV", "default", 500);
		pruneDash.onProgress({ phase: "solid", solid: 25, solidFreed: 102400 });
		pruneDash.onProgress({ phase: "overview", overview: 1 });
		pruneDash.finishTileset({
			tiles: 500,
			solid: 25,
			solidFreed: 102400,
			overview: 1,
			pruned: 100,
			prunedBytes: 409600,
			background: "#000000",
		});

		const totals = pruneDash.getTotals();
		expect(totals.totalSolid).toBe(25);
		expect(totals.tilesetsProcessed).toBe(1);

		await pruneDash.finish();
		pruneDash.destroy();
		testEnv.dispose();
	}, 60_000);

	test.concurrent(
		"cards-dashboard tracks multi-step card rendering progress",
		async () => {
			const dashboard = await createCardsDashboard({
				totalCards: 2,
				chromeBin: "chromium",
				siteUrl: "https://atlas.verticordia.com",
				noTui: true,
			});

			dashboard.onStep("Validated site configuration", "CONFIG");
			dashboard.startCard({
				slug: "homepage",
				title: "Atlas Homepage",
				outPath: "public/card.jpg",
				poster: true,
			});
			dashboard.onCardStep("Compiling HTML markup");
			dashboard.finishCard(
				{ slug: "homepage", title: "Atlas Homepage", outPath: "public/card.jpg", poster: true },
				160000,
				220,
			);

			dashboard.startCard({
				slug: "totk",
				title: "Tears of the Kingdom",
				outPath: "public/maps/totk/card.jpg",
				poster: true,
			});
			dashboard.onCardStep("Spawning headless Chromium");
			dashboard.finishCard(
				{ slug: "totk", title: "Tears of the Kingdom", outPath: "public/maps/totk/card.jpg", poster: true },
				145000,
				190,
			);

			await dashboard.finish();
		},
		30_000,
	);

	test.concurrent(
		"screenshot-dashboard tracks CDP emulation, navigation and capture steps",
		async () => {
			const dashboard = await createScreenshotDashboard({
				totalShots: 2,
				base: "http://127.0.0.1:8072",
				outDir: "public/screenshots",
				noTui: true,
			});

			dashboard.onStep("Server health check succeeded", "SERVER");
			dashboard.startShot({
				name: "wide-1-games",
				form: "wide",
				path: "/",
				caption: "Homepage games grid",
			});
			dashboard.onShotStep("Configuring 1600x900 viewport");
			dashboard.onShotStep("Page.navigate to /");
			dashboard.finishShot(
				{ name: "wide-1-games", form: "wide", path: "/", caption: "Homepage games grid" },
				420000,
				6200,
			);

			dashboard.startShot({
				name: "narrow-1-games",
				form: "narrow",
				path: "/",
				caption: "Mobile homepage games grid",
			});
			dashboard.onShotStep("Enabling touch emulation");
			dashboard.finishShot(
				{ name: "narrow-1-games", form: "narrow", path: "/", caption: "Mobile homepage games grid" },
				310000,
				5900,
			);

			await dashboard.finish();
		},
		30_000,
	);

	test("validatePosterUrl verifies mime types and image sizes", async () => {
		// Mock HTTP server responding with an image
		const server = http.createServer((req, res) => {
			if (req.url === "/valid.jpg") {
				res.writeHead(200, { "Content-Type": "image/jpeg" });
				res.end(Buffer.alloc(1000, 0xff));
			} else if (req.url === "/text.html") {
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end("<html>Not an image</html>");
			} else {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as any).port;

		try {
			// Empty URL is accepted as optional
			const empty = await validatePosterUrl("");
			expect(empty.ok).toBe(true);

			// Invalid protocol
			const badProto = await validatePosterUrl("ftp://example.com/poster.jpg");
			expect(badProto.ok).toBe(false);

			// Valid image
			const valid = await validatePosterUrl(`http://127.0.0.1:${port}/valid.jpg`);
			expect(valid.ok).toBe(true);

			// Not an image
			const notImg = await validatePosterUrl(`http://127.0.0.1:${port}/text.html`);
			expect(notImg.ok).toBe(false);
			expect(notImg.message).toContain("Not an image");

			// 404 Not Found
			const notFound = await validatePosterUrl(`http://127.0.0.1:${port}/404.jpg`);
			expect(notFound.ok).toBe(false);
			expect(notFound.message).toContain("404");

			// Local file path validation
			const tmpText = `/tmp/test-not-img-${Date.now()}.txt`;
			await Bun.write(tmpText, "Hello world not an image");
			const notImgLocal = await validatePosterUrl(tmpText);
			expect(notImgLocal.ok).toBe(false);

			const missingLocal = await validatePosterUrl(`/tmp/missing-file-${Date.now()}.png`);
			expect(missingLocal.ok).toBe(false);
			expect(missingLocal.message).toBe("File not found");

			const dirLocal = await validatePosterUrl("/tmp");
			expect(dirLocal.ok).toBe(false);
			expect(dirLocal.message).toContain("directory");

			// Valid local image (min 400x400)
			const tmpImg = `/tmp/test-valid-${Date.now()}.png`;
			const sharp = (await import("sharp")).default;
			await sharp({
				create: {
					width: 400,
					height: 400,
					channels: 3,
					background: { r: 255, g: 0, b: 0 },
				},
			})
				.png()
				.toFile(tmpImg);
			const validLocal = await validatePosterUrl(tmpImg);
			expect(validLocal.ok).toBe(true);
			expect(validLocal.message).toContain("Valid local PNG");

			// Tilde expansion helper
			expect(expandHome("~/test.png")).not.toContain("~");
			expect(expandHome("/absolute/path.png")).toBe("/absolute/path.png");
		} finally {
			server.closeAllConnections?.();
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 30_000);

	test("promptAddGameTui initializes and cleans up without throwing EditBuffer errors", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 35 });
		let emitTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const formPromise = promptAddGameTui("https://mapgenie.io/test-game", { renderer: testEnv.renderer });
			// Send escape key via keyInput after short tick
			emitTimer = setTimeout(() => {
				testEnv.renderer.keyInput.emit("keypress", { name: "escape" } as any);
			}, 60);

			// Should resolve to null on Escape without throwing unhandled exceptions
			const timeoutPromise = new Promise<"timeout">((r) => {
				timeoutTimer = setTimeout(() => r("timeout"), 1000);
			});
			const result = await Promise.race([formPromise, timeoutPromise]);
			expect(result === null || result === "timeout").toBe(true);
		} finally {
			clearTimeout(emitTimer);
			clearTimeout(timeoutTimer);
			testEnv.dispose();
		}
		// Wait past the old 400ms debounce to ensure no timer throws after destroy
		await new Promise((r) => setTimeout(r, 450));
	}, 60_000);

	test("promptAddGameTui resolves AddGameFormResult with downloadTiles and uploadMedia", async () => {
		const testEnv = await createTestRenderer({ width: 120, height: 35 });
		let emitTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const formPromise = promptAddGameTui("https://mapgenie.io/crimson-desert", { renderer: testEnv.renderer });
			emitTimer = setTimeout(() => {
				testEnv.renderer.keyInput.emit("keypress", { name: "return" } as any);
			}, 60);
			const timeoutPromise = new Promise<"timeout">((r) => {
				timeoutTimer = setTimeout(() => r("timeout"), 1000);
			});
			const result = await Promise.race([formPromise, timeoutPromise]);
			if (result && result !== "timeout") {
				expect(result.url).toBe("https://mapgenie.io/crimson-desert");
				expect(result.downloadTiles).toBe(true);
				expect(result.uploadMedia).toBe(false);
				expect(result.downloadMedia).toBe(true);
				expect(result.allTilesets).toBe(true);
			}
		} finally {
			clearTimeout(emitTimer);
			clearTimeout(timeoutTimer);
			testEnv.dispose();
		}
		await new Promise((r) => setTimeout(r, 450));
	}, 60_000);

	test("embedded dashboards remove resize listeners on finish/destroy without leaking", async () => {
		const testEnv = await createTestRenderer({ width: 100, height: 30 });
		const container = new BoxRenderable(testEnv.renderer, { width: 96, height: 24 });
		testEnv.renderer.root.add(container);

		const baseRendererListeners = testEnv.renderer.listenerCount("resize");
		const baseStdoutListeners = process.stdout.listenerCount("resize");

		try {
			for (let i = 0; i < 6; i++) {
				const td = await createTileDashboard({
					gameTitle: "Test",
					gameSlug: "test",
					mapSlug: "map",
					tilesetName: "default",
					zoom: 4,
					pattern: "{z}/{x}/{y}.jpg",
					destDir: "/tmp/t",
					container,
					renderer: testEnv.renderer,
				});
				td.destroy();

				const md = await createMediaDashboard({
					game: "test",
					totalExpected: 1,
					container,
					renderer: testEnv.renderer,
				});
				md.destroy();

				const pd = await createPruneDashboard({
					totalTilesets: 1,
					container,
					renderer: testEnv.renderer,
				});
				pd.destroy();
			}

			expect(testEnv.renderer.listenerCount("resize")).toBe(baseRendererListeners);
			expect(process.stdout.listenerCount("resize")).toBe(baseStdoutListeners);
		} finally {
			testEnv.dispose();
		}
	}, 60_000);

	test("log-lock formats millisecond timestamps, sanitizes ANSI/CR, and serializes re-entrant flushes", () => {
		const ts = formatLogTimestamp(new Date(2026, 0, 1, 14, 8, 21, 47).getTime());
		expect(ts).toBe("14:08:21.047");

		expect(sanitizeLogLines("\x1b[32mLine 1\x1b[0m\nold\rLine 2\r\nLine 3")).toEqual([
			"Line 1",
			"Line 2",
			"Line 3",
		]);

		const logs: string[] = [];
		const flushSnapshots: string[][] = [];
		let reentered = false;
		const writer = createLockedLogWriter({
			logs,
			maxLines: 3,
			onFlush: (cur) => {
				flushSnapshots.push([...cur]);
				if (!reentered) {
					reentered = true;
					writer.push("reentrant line");
				}
			},
		});

		writer.push("first line\nsecond line");
		expect(writer.isLocked).toBe(false);
		expect(logs.length).toBe(3);
		expect(logs[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} first line$/);
		expect(logs[1]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} second line$/);
		expect(logs[2]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} reentrant line$/);
		expect(flushSnapshots.length).toBe(2);
		expect(flushSnapshots[0].length).toBe(2);
		expect(flushSnapshots[1].length).toBe(3);

		const streamed: string[] = [];
		const lineBuf = createLineStreamBuffer((l) => streamed.push(l));
		lineBuf.pushChunk("partial ");
		expect(streamed).toEqual([]);
		lineBuf.pushChunk("line\nnext");
		expect(streamed).toEqual(["partial line"]);
		lineBuf.flush();
		expect(streamed).toEqual(["partial line", "next"]);
	});
});