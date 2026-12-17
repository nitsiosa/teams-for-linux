# Incoming Call Toast

This module displays incoming call alerts and handles accept/decline interactions.

## Lifecycle

The optional call toast loads a local page and queues the newest pending call
until that page finishes loading. The preload echoes the current call generation
with readiness and action IPC. The main process accepts those events only from
this toast's webContents and current generation. Cancelled calls invalidate pending
actions and readiness acknowledgements.

A lost toast renderer receives at most two reload attempts in a 60-second window.
A failed load, missing acknowledgement after five seconds, or exhausted recovery
budget can show a generic native call notification. Clicking it raises the main
window; it does not accept the call. Ending the call closes the fallback and makes
late clicks inert. A destroyed toast window is recreated for a later call. A later call can retry a failed helper after its recovery window expires; an in-flight load is preserved. Call
actions use the existing manager dispatch to the originating call webContents.

The app's primary-renderer restart budget is forwarded through private argv
markers across process generations. Primary profile views are treated as Teams
surfaces; helper crashes do not terminate the main call. This does not repair
handled JavaScript errors inside the Teams page or prove media continuity.

Run the actual-module and production-handler regressions with:

    node --test tests/unit/incomingCallToast.test.js tests/unit/renderProcessGone.test.js

Tests include the real IPC security wrapper and preload generation bridge. Real
OS alerts, calling, device switching, screen sharing and long-running stability
still need live acceptance on the candidate; synthetic checks do not replace it.

For call-toast and command settings, see the [Configuration Documentation](../../docs-site/docs/configuration.md).
