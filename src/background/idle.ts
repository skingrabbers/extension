/** Without page activity for this long, the worker disconnects the game client. */
export const IDLE_DISCONNECT_MS = 10 * 60_000;

/** Fires while a session runs; alarms outlive the suspended service worker, timers do not. */
export const IDLE_ALARM = "idle-disconnect";

/**
 * True when the running session should be disconnected for inactivity. Anything still in flight
 * (an item action awaiting its confirmation or result, a purchase finalizing) keeps it alive.
 */
export function idleExpired(input: {
	now: number;
	/** Last site command or keepalive, or the connect itself (epoch ms); null when never seen. */
	lastActivityAt: number | null;
	inFlight: number;
	/** Pending work (a store order awaiting approval) keeps the session until then (epoch ms). */
	heldUntil?: number | null;
}) {
	return (
		input.inFlight === 0 &&
		input.now >= (input.heldUntil ?? 0) &&
		(input.lastActivityAt === null || input.now - input.lastActivityAt >= IDLE_DISCONNECT_MS)
	);
}
