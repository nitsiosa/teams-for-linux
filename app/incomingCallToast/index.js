const { BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { withPearlLuxeQuery } = require('../_shared/pearlLuxe/mode');
const { moveWindow } = require('../utils/windowPositioner');

// Valid actions the toast renderer may send back via IPC.
const VALID_CALL_ACTIONS = new Set(['ACCEPT_AUDIO', 'ACCEPT_VIDEO', 'DECLINE']);

class IncomingCallToast {

    constructor(actionListener) {
        // Generation counter: incremented on every show() and hide() so that
        // any pending 'incoming-call-toast-ready' listener from a previous show()
        // call can detect it is stale and no-op rather than showing a stale ring.
        this._callGeneration = 0;
        // Reference to the pending ready listener so we can remove it on hide().
        this._readyListener = null;

        this.toast = new BrowserWindow({
            alwaysOnTop: true,
            autoHideMenuBar: true,
            focusable: true,
            frame: false,
            fullscreenable: false,
            height: 240,
            width: 350,
            minimizable: false,
            movable: false,
            resizable: false,
            show: false,
            skipTaskbar: true,
            webPreferences: {
                preload: path.join(__dirname, 'incomingCallToastPreload.js')
            }
        });
        this.toast.loadFile(
          path.join(__dirname, 'incomingCallToast.html'),
          withPearlLuxeQuery()
        );

        // Log page load failures. The toast is optional; a failed load means the
        // ring won't appear but the main Teams window still handles the call.
        this.toast.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
            console.warn('[IncomingCallToast] Toast page failed to load', { errorCode, errorDescription });
            // Cancel any pending ready listener so the stale ring cannot appear later.
            this._cancelReadyListener();
        });

        // Handle incoming call actions (accept/decline).
        // Validate the action before forwarding to avoid passing arbitrary strings.
        ipcMain.on('incoming-call-action', (event, action) => {
            if (!VALID_CALL_ACTIONS.has(action)) {
                console.warn('[IncomingCallToast] Invalid action ignored', { type: typeof action });
                return;
            }
            this.hide();
            if (typeof actionListener === 'function') {
                actionListener(action);
            }
        });
    }

    /**
     * Remove the pending ready listener if one exists. Called before registering
     * a new one (to avoid accumulation) and on hide/fail.
     */
    _cancelReadyListener() {
        if (this._readyListener) {
            ipcMain.removeListener('incoming-call-toast-ready', this._readyListener);
            this._readyListener = null;
        }
    }

    show(data) {
        if (this.toast.isDestroyed()) {
            console.warn('[IncomingCallToast] Toast window destroyed; cannot show');
            return;
        }

        // Remove any stale ready listener from a previous show() that never fired.
        this._cancelReadyListener();

        // Capture the generation so the callback can detect if the call ended
        // before the renderer finished loading (fast cancel / slow window load).
        const gen = ++this._callGeneration;

        this._readyListener = () => {
            this._readyListener = null;
            // If hide() was called while the renderer was loading, gen will not
            // match _callGeneration: discard the stale event.
            if (gen !== this._callGeneration) {
                console.debug('[IncomingCallToast] Stale ready event discarded (call cancelled)');
                return;
            }
            if (this.toast.isDestroyed()) return;
            moveWindow(this.toast, 'bottomRight');
            this.toast.show();
        };

        ipcMain.once('incoming-call-toast-ready', this._readyListener);
        this.toast.webContents.send('incoming-call-toast-init', data);
    }

    hide() {
        // Advance the generation to invalidate any pending ready listener.
        this._callGeneration++;
        this._cancelReadyListener();

        if (!this.toast.isDestroyed()) {
            this.toast.hide();
        }
    }

}

module.exports = IncomingCallToast;