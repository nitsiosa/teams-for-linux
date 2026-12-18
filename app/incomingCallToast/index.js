const { BrowserWindow, ipcMain, Notification } = require('electron');
const path = require('node:path');
const { withPearlLuxeQuery } = require('../_shared/pearlLuxe/mode');
const { moveWindow } = require('../utils/windowPositioner');
const VALID_CALL_ACTIONS = new Set(['ACCEPT_AUDIO', 'ACCEPT_VIDEO', 'DECLINE']);
const READY_TIMEOUT_MS = 5000;
const RELOAD_WINDOW_MS = 60000;

class IncomingCallToast {
    constructor(actionListener, onFallbackClick) {
        this._callGeneration = 0;
        this._readyListener = null;
        this._readyTimeout = null;
        this._hasPendingCall = false;
        this._pendingData = null;
        // T-08: per-call originating-profile metadata so a fallback-notification
        // click can focus the SAME account view that received the call. Empty
        // object (not null) when multiAccount is disabled, so downstream
        // consumers do not need to null-check every access.
        this._pendingCallMeta = {};
        this._isLoaded = false;
        this._reloadCount = 0;
        this._reloadWindowStart = 0;
        this._fallbackNotification = null;
        this._failureNotifiedGeneration = -1;
        this._onFallbackClick = onFallbackClick;

        // Accept call actions only from this toast and the currently ringing call.
        this._actionHandler = (event, action, generation) => {
            if (event?.sender !== this.toast?.webContents || !this._hasPendingCall ||
                generation !== this._callGeneration || !VALID_CALL_ACTIONS.has(action)) return;
            this.hide();
            if (typeof actionListener === 'function') actionListener(action);
        };
        // Forward only validated actions for this local toast's current call.
        ipcMain.on('incoming-call-action', this._actionHandler);
        this._createWindow();
    }

    _createWindow() {
        this._isLoaded = false;
        const toast = new BrowserWindow({
            alwaysOnTop: true, autoHideMenuBar: true, focusable: true, frame: false,
            fullscreenable: false, height: 240, width: 350, minimizable: false,
            movable: false, resizable: false, show: false, skipTaskbar: true,
            webPreferences: { preload: path.join(__dirname, 'incomingCallToastPreload.js') }
        });
        this.toast = toast;
        toast.webContents.on('did-start-loading', () => {
            if (toast !== this.toast) return;
            this._isLoaded = false;
            this._cancelReadyListener();
            if (this._hasPendingCall) this._armReadyTimeout();
        });
        toast.webContents.on('did-finish-load', () => {
            if (toast !== this.toast || toast.isDestroyed()) return;
            this._isLoaded = true;
            if (this._hasPendingCall) this._sendInit();
        });
        toast.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
            if (toast !== this.toast || isMainFrame === false || errorCode === -3) return;
            this._isLoaded = false;
            this._cancelReadyListener();
            console.warn('[IncomingCallToast] Page load failed', { errorCode });
            this._showFallback();
        });
        toast.webContents.on('render-process-gone', (_event, details) => {
            if (toast !== this.toast || toast.isDestroyed()) return;
            this._isLoaded = false;
            this._cancelReadyListener();
            if (details?.reason === 'clean-exit') return;
            const now = Date.now();
            if (!this._reloadWindowStart || now - this._reloadWindowStart > RELOAD_WINDOW_MS) {
                this._reloadWindowStart = now;
                this._reloadCount = 0;
            }
            if (++this._reloadCount > 2) {
                this._showFallback();
                return;
            }
            if (this._hasPendingCall) this._armReadyTimeout();
            try { toast.webContents.reload(); } catch { this._showFallback(); }
        });
        toast.on('closed', () => {
            if (toast !== this.toast) return;
            this._isLoaded = false;
            this._cancelReadyListener();
        });
        if (this._hasPendingCall) this._armReadyTimeout();
        const loading = toast.loadFile(path.join(__dirname, 'incomingCallToast.html'), withPearlLuxeQuery());
        loading?.catch((error) => {
            if (toast !== this.toast || error?.code === 'ERR_ABORTED' || error?.errno === -3) return;
            this._isLoaded = false;
            this._cancelReadyListener();
            this._showFallback();
        });
    }

    _cancelReadyListener() {
        if (this._readyListener) {
            ipcMain.removeListener('incoming-call-toast-ready', this._readyListener);
            this._readyListener = null;
        }
        if (this._readyTimeout) {
            clearTimeout(this._readyTimeout);
            this._readyTimeout = null;
        }
    }

    _sendInit() {
        if (!this._hasPendingCall || !this._isLoaded || this.toast.isDestroyed()) return;
        this._cancelReadyListener();
        const generation = this._callGeneration;
        // A rejected sender or old acknowledgement must not consume the real one.
        this._readyListener = (event, acknowledgedGeneration) => {
            if (event?.sender !== this.toast.webContents || acknowledgedGeneration !== generation ||
                generation !== this._callGeneration || !this._hasPendingCall) return;
            this._cancelReadyListener();
            if (this.toast.isDestroyed()) return;
            this._fallbackNotification?.close();
            this._fallbackNotification = null;
            this._failureNotifiedGeneration = -1;
            moveWindow(this.toast, 'bottomRight');
            this.toast.show();
        };
        // Ignore readiness from stale calls or any other webContents.
        ipcMain.on('incoming-call-toast-ready', this._readyListener);
        this._armReadyTimeout();
        this.toast.webContents.send('incoming-call-toast-init', {
            ...this._pendingData, toastGeneration: generation
        });
    }

    _armReadyTimeout() {
        if (this._readyTimeout) clearTimeout(this._readyTimeout);
        this._readyTimeout = setTimeout(() => {
            this._cancelReadyListener();
            this._showFallback();
        }, READY_TIMEOUT_MS);
        this._readyTimeout.unref?.();
    }

    _showFallback() {
        if (!this._hasPendingCall || this._failureNotifiedGeneration === this._callGeneration) return;
        this._failureNotifiedGeneration = this._callGeneration;
        if (!Notification?.isSupported?.()) {
            console.warn('[IncomingCallToast] Native call alert unavailable');
            return;
        }
        const generation = this._callGeneration;
        try {
            const notification = new Notification({
                title: 'Incoming Teams call', body: 'Open Teams to answer this call.'
            });
            this._fallbackNotification = notification;
            // T-08: pass the ORIGINATING-call metadata so multi-account callers
            // route to the right profile view. Snapshot at notification creation
            // time so a later overriding call can't repoint the click.
            const meta = this._pendingCallMeta;
            notification.on('click', () => {
                if (this._hasPendingCall && generation === this._callGeneration &&
                    typeof this._onFallbackClick === 'function') this._onFallbackClick(meta);
            });
            notification.show();
        } catch {
            this._fallbackNotification = null;
            console.warn('[IncomingCallToast] Native call alert failed');
        }
    }

    show(data, meta) {
        this._cancelReadyListener();
        this._fallbackNotification?.close();
        this._fallbackNotification = null;
        this._callGeneration++;
        this._hasPendingCall = true;
        this._pendingData = data && typeof data === 'object' ? data : {};
        // T-08: metadata is callback-only, never forwarded to the renderer
        // (payload still goes through `incoming-call-toast-init` unchanged),
        // so no renderer-side IPC validation or preload churn is required.
        this._pendingCallMeta = meta && typeof meta === 'object' ? meta : {};
        if (this.toast.isDestroyed()) {
            try { this._createWindow(); } catch { this._showFallback(); }
            return;
        }
        // A later call may retry a failed helper after its crash budget cools down.
        // Never interrupt a load already in flight or reset the budget per call.
        if (!this._isLoaded && !this.toast.webContents.isLoading() &&
            Date.now() - this._reloadWindowStart > RELOAD_WINDOW_MS) {
            this._reloadWindowStart = Date.now();
            this._reloadCount = 1;
            try { this.toast.webContents.reload(); } catch { this._showFallback(); }
        }
        if (this._isLoaded) this._sendInit();
        else this._armReadyTimeout();
    }

    hide() {
        this._callGeneration++;
        this._hasPendingCall = false;
        this._pendingData = null;
        this._pendingCallMeta = {};
        this._cancelReadyListener();
        this._fallbackNotification?.close();
        this._fallbackNotification = null;
        if (!this.toast.isDestroyed()) this.toast.hide();
    }
}
module.exports = IncomingCallToast;
