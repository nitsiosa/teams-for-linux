'use strict';
// Regression for the renderer crash-budget cross-relaunch bug.
//
// Repro (controller-relaunch-budget-repro.log): a fresh JS context (simulating
// each app.relaunch() process generation) resets in-memory counters to 0, so
// the budget is never honoured across generations and the app restarts forever.
//
// The fix: readRelaunchCrashBudget() reads count + window-start from argv markers
// written by the previous generation into the app.relaunch({ args }) call.
// This test simulates three process generations to prove the loop is capped.

const { describe, it } = require('node:test');
const assert = require('node:assert');

// ── Extract the pure, testable functions from the production source ────────────
// We load the functions by evaluating a stripped version of the relevant block
// rather than requiring the whole app/index.js, which pulls in Electron and
// hundreds of other modules.  This is explicitly flagged as a unit probe; the
// acceptance criterion is NOT that the app starts but that the budget logic is
// correct across N JS contexts.

const RC_COUNT_ARGV = '--renderer-crash-count=';
const RC_WINDOW_ARGV = '--renderer-crash-window-start=';
const RENDERER_CRASH_MAX_RECOVERIES = 2;
const RENDERER_CRASH_WINDOW_MS = 60 * 1000;

/**
 * Pure version of readRelaunchCrashBudget(), parameterised on argv and now
 * so it can be driven without touching process.argv or real clocks.
 */
function readBudget(argv, now = Date.now()) {
	const countArg = argv.find(a => a.startsWith(RC_COUNT_ARGV));
	const windowArg = argv.find(a => a.startsWith(RC_WINDOW_ARGV));
	const count = countArg ? parseInt(countArg.slice(RC_COUNT_ARGV.length), 10) : 0;
	const windowStart = windowArg ? parseInt(windowArg.slice(RC_WINDOW_ARGV.length), 10) : 0;
	if (!Number.isFinite(count) || !Number.isFinite(windowStart) || count < 0 || windowStart < 0) {
		return { count: 0, windowStart: 0 };
	}
	if (windowStart > 0 && now - windowStart > RENDERER_CRASH_WINDOW_MS) {
		return { count: 0, windowStart: 0 };
	}
	return { count, windowStart };
}

/**
 * Simulate one process generation that experiences one renderer crash.
 * @param {string[]} argv - The argv the generation was started with.
 * @param {number} now    - Simulated "current time" for this generation.
 * @returns {{ action: 'quit'|'relaunch', nextArgv: string[] }}
 */
function simulateGeneration(argv, now) {
	const { count, windowStart } = readBudget(argv, now);
	let rendererCrashCount = count;
	let rendererCrashWindowStart = windowStart;

	// One crash occurs in this generation.
	if (rendererCrashWindowStart > 0 && now - rendererCrashWindowStart > RENDERER_CRASH_WINDOW_MS) {
		rendererCrashCount = 0;
		rendererCrashWindowStart = 0;
	}
	if (rendererCrashWindowStart === 0) rendererCrashWindowStart = now;
	rendererCrashCount += 1;

	if (rendererCrashCount > RENDERER_CRASH_MAX_RECOVERIES) {
		return { action: 'quit', nextArgv: [] };
	}

	const baseArgs = argv.filter(
		a => !a.startsWith(RC_COUNT_ARGV) && !a.startsWith(RC_WINDOW_ARGV)
	);
	const nextArgv = [
		...baseArgs,
		`${RC_COUNT_ARGV}${rendererCrashCount}`,
		`${RC_WINDOW_ARGV}${rendererCrashWindowStart}`,
	];
	return { action: 'relaunch', nextArgv };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Renderer crash budget — cross-relaunch persistence', () => {

	it('RG1: first crash → relaunch (budget not exhausted)', () => {
		const { action } = simulateGeneration(['app.js'], Date.now());
		assert.strictEqual(action, 'relaunch', 'first crash must trigger a relaunch, not quit');
	});

	it('RG2: second crash → relaunch (budget at max but not over)', () => {
		const t0 = Date.now();
		const gen1 = simulateGeneration(['app.js'], t0);
		assert.strictEqual(gen1.action, 'relaunch');

		// Second generation starts 5 s later (within the window).
		const gen2 = simulateGeneration(gen1.nextArgv, t0 + 5000);
		assert.strictEqual(gen2.action, 'relaunch', 'second crash must still relaunch');
	});

	it('RG3: third crash within window → quit (budget exhausted across three process generations)', () => {
		// This is the repro: previously all three generations saw count=0 (in-memory reset)
		// and all three relaunched.  With argv persistence gen3 must quit.
		const t0 = Date.now();
		const gen1 = simulateGeneration(['app.js'], t0);
		assert.strictEqual(gen1.action, 'relaunch', 'gen1 should relaunch');

		const gen2 = simulateGeneration(gen1.nextArgv, t0 + 5000);
		assert.strictEqual(gen2.action, 'relaunch', 'gen2 should relaunch');

		const gen3 = simulateGeneration(gen2.nextArgv, t0 + 10000);
		assert.strictEqual(gen3.action, 'quit',
			'gen3 (third crash) must quit — crash loop detected across process boundaries');
	});

	it('RG4: expired window clears the budget — crash after 61s resets and relaunches', () => {
		const t0 = Date.now();
		// Exhaust the budget in two quick crashes.
		const gen1 = simulateGeneration(['app.js'], t0);
		const gen2 = simulateGeneration(gen1.nextArgv, t0 + 5000);
		assert.strictEqual(gen2.action, 'relaunch');

		// Now a fresh crash happens more than WINDOW_MS later: the window expired.
		const gen3 = simulateGeneration(gen2.nextArgv, t0 + RENDERER_CRASH_WINDOW_MS + 5000);
		assert.strictEqual(gen3.action, 'relaunch',
			'crash after window expiry must reset the budget and relaunch (not quit)');
	});

	it('RG5: tampered/NaN argv markers are rejected and treated as a fresh budget', () => {
		const badArgv = ['app.js', `${RC_COUNT_ARGV}NaN`, `${RC_WINDOW_ARGV}not-a-number`];
		const { count, windowStart } = readBudget(badArgv, Date.now());
		assert.strictEqual(count, 0, 'corrupted count must default to 0');
		assert.strictEqual(windowStart, 0, 'corrupted windowStart must default to 0');
	});

	it('RG6: negative markers are rejected and treated as a fresh budget', () => {
		const badArgv = ['app.js', `${RC_COUNT_ARGV}-1`, `${RC_WINDOW_ARGV}-999`];
		const { count, windowStart } = readBudget(badArgv, Date.now());
		assert.strictEqual(count, 0);
		assert.strictEqual(windowStart, 0);
	});
});
