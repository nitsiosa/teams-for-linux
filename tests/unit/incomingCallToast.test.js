'use strict';
// Regression tests for app/incomingCallToast/index.js
// Covers the toast reliability defects identified in the Dec 2026 audit:
//   A. Stale ring race: hide() cancels a pending ready listener so a call that
//      ends before the toast finishes loading does not display a stale ring.
//   B. Listener accumulation: show() removes any previous pending ready listener
//      before registering a new one so they don't pile up.
//   C. Invalid action validation: non-allowlisted actions are rejected.
//   D. isDestroyed guard: show() is a no-op when the window is destroyed.
//   E. did-fail-load: a load failure cancels the pending ready listener.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const toastModulePath = require.resolve('../../app/incomingCallToast');
const electronPath = require.resolve('electron');
const positionerPath = require.resolve('../../app/utils/windowPositioner');
const pearlPath = require.resolve('../../app/_shared/pearlLuxe/mode');

// ── Shared mock infrastructure ────────────────────────────────────────────────

let ipcListeners;   // { channel -> [fn, ...] }
let onceFired;      // tracks once-listener invocations

function resetIpc() {
	ipcListeners = {};
	onceFired = [];
}

function fireIpcEvent(channel, ...args) {
	const fns = ipcListeners[channel] || [];
	// ipcMain.once removes the listener after the first fire; simulate that.
	for (const fn of [...fns]) {
		if (fn._once) {
			ipcListeners[channel] = (ipcListeners[channel] || []).filter(f => f !== fn);
		}
		fn(...args);
		onceFired.push(channel);
	}
}

const mockIpcMain = {
	on(channel, fn) {
		(ipcListeners[channel] = ipcListeners[channel] || []).push(fn);
	},
	once(channel, fn) {
		fn._once = true;
		(ipcListeners[channel] = ipcListeners[channel] || []).push(fn);
	},
	removeListener(channel, fn) {
		if (ipcListeners[channel]) {
			ipcListeners[channel] = ipcListeners[channel].filter(f => f !== fn);
		}
	},
};

let webContentsSent;    // messages sent via webContents.send()
let loadFailCb;         // did-fail-load callback
let isDestroyed;        // controls mock BrowserWindow destroyed state
let windowShown;        // how many times toast BrowserWindow.show() was called
let windowHidden;       // how many times toast BrowserWindow.hide() was called

function makeMockBrowserWindow() {
	webContentsSent = [];
	loadFailCb = null;
	isDestroyed = false;
	windowShown = 0;
	windowHidden = 0;

	return {
		isDestroyed: () => isDestroyed,
		show: () => { windowShown++; },
		hide: () => { windowHidden++; },
		loadFile: () => {},
		webContents: {
			send: (channel, ...args) => webContentsSent.push([channel, ...args]),
			on: (event, fn) => {
				if (event === 'did-fail-load') loadFailCb = fn;
			},
		},
	};
}

function installMocks() {
	resetIpc();

	require.cache[electronPath] = {
		id: electronPath, filename: electronPath, loaded: true,
		exports: {
			BrowserWindow: function MockBW() { return makeMockBrowserWindow(); },
			ipcMain: mockIpcMain,
		},
	};

	require.cache[positionerPath] = {
		id: positionerPath, filename: positionerPath, loaded: true,
		exports: { moveWindow: () => {} },
	};

	require.cache[pearlPath] = {
		id: pearlPath, filename: pearlPath, loaded: true,
		exports: { withPearlLuxeQuery: () => ({}) },
	};

	delete require.cache[toastModulePath];
}

function removeMocks() {
	delete require.cache[electronPath];
	delete require.cache[positionerPath];
	delete require.cache[pearlPath];
	delete require.cache[toastModulePath];
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('IncomingCallToast — stale ring race (A)', () => {
	before(installMocks);
	after(removeMocks);
	beforeEach(resetIpc);

	it('A1: a cancel before ready does not show the toast', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Alice' });
		// Before the toast renderer signals ready, the call ends.
		toast.hide();
		// Now the renderer signals ready (late).
		fireIpcEvent('incoming-call-toast-ready');

		assert.strictEqual(windowShown, 0, 'stale ready must not show the toast');
	});

	it('A2: a ready that arrives after a valid show DOES display the toast', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Bob' });
		fireIpcEvent('incoming-call-toast-ready');

		assert.strictEqual(windowShown, 1, 'valid ready should show the toast');
	});

	it('A3: hide after show cancels the ready listener (no listener left)', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Carol' });
		toast.hide();

		const remaining = (ipcListeners['incoming-call-toast-ready'] || []).length;
		assert.strictEqual(remaining, 0, 'hide() must remove the pending ready listener');
	});
});

describe('IncomingCallToast — listener accumulation (B)', () => {
	before(installMocks);
	after(removeMocks);
	beforeEach(resetIpc);

	it('B1: multiple show() calls leave at most one ready listener', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Dave' });
		toast.show({ caller: 'Eve' });
		toast.show({ caller: 'Frank' });

		const count = (ipcListeners['incoming-call-toast-ready'] || []).length;
		assert.strictEqual(count, 1, 'only one ready listener should be active');
	});

	it('B2: only the most-recent show() call takes effect when ready fires', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Grace' }); // gen 1
		toast.show({ caller: 'Heidi' }); // gen 2 — supersedes gen 1

		fireIpcEvent('incoming-call-toast-ready');

		// The most recent show should display (gen 2 matches _callGeneration).
		assert.strictEqual(windowShown, 1);
	});
});

describe('IncomingCallToast — action validation (C)', () => {
	before(installMocks);
	after(removeMocks);
	beforeEach(resetIpc);

	it('C1: valid actions are forwarded to the actionListener', () => {
		const IncomingCallToast = require(toastModulePath);
		const received = [];
		new IncomingCallToast((action) => received.push(action));

		// ipcMain handlers receive (event, payload) — pass a fake event object.
		fireIpcEvent('incoming-call-action', {}, 'ACCEPT_AUDIO');
		fireIpcEvent('incoming-call-action', {}, 'ACCEPT_VIDEO');
		fireIpcEvent('incoming-call-action', {}, 'DECLINE');

		assert.deepStrictEqual(received, ['ACCEPT_AUDIO', 'ACCEPT_VIDEO', 'DECLINE']);
	});

	it('C2: invalid actions are rejected and actionListener is not called', () => {
		const IncomingCallToast = require(toastModulePath);
		const received = [];
		new IncomingCallToast((action) => received.push(action));

		// Pass fake event object + invalid action payload.
		fireIpcEvent('incoming-call-action', {}, 'HACK');
		fireIpcEvent('incoming-call-action', {}, '');
		fireIpcEvent('incoming-call-action', {}, null);
		fireIpcEvent('incoming-call-action', {}, { action: 'ACCEPT_AUDIO' });

		assert.deepStrictEqual(received, [], 'no invalid action must reach actionListener');
	});
});

describe('IncomingCallToast — isDestroyed guard (D)', () => {
	before(installMocks);
	after(removeMocks);
	beforeEach(resetIpc);

	it('D1: show() is a no-op when the window is already destroyed', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		isDestroyed = true;
		toast.show({ caller: 'Ivan' });

		const count = (ipcListeners['incoming-call-toast-ready'] || []).length;
		assert.strictEqual(count, 0, 'show() on a destroyed window must not register a listener');
		assert.strictEqual(webContentsSent.length, 0);
	});

	it('D2: hide() does not throw and does not call BrowserWindow.hide() when the window is destroyed', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		isDestroyed = true;
		assert.doesNotThrow(() => toast.hide());
		// The mock BrowserWindow.hide() increments windowHidden.
		// When isDestroyed() returns true, IncomingCallToast.hide() must skip it.
		assert.strictEqual(windowHidden, 0, 'BrowserWindow.hide() must not be called on a destroyed window');
	});
});

describe('IncomingCallToast — did-fail-load fallback (E)', () => {
	before(installMocks);
	after(removeMocks);
	beforeEach(resetIpc);

	it('E1: a did-fail-load cancels the pending ready listener', () => {
		const IncomingCallToast = require(toastModulePath);
		const toast = new IncomingCallToast(() => {});

		toast.show({ caller: 'Judy' });
		assert.ok(loadFailCb, 'did-fail-load callback should have been registered');

		// Simulate the toast page failing to load.
		loadFailCb(null, -6, 'ERR_FAILED');

		// Now the toast-ready fires: it must be a no-op.
		fireIpcEvent('incoming-call-toast-ready');
		assert.strictEqual(windowShown, 0, 'toast must not appear after a failed load');
	});
});
