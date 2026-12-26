import { expect, test } from "bun:test";
import { IDLE_DISCONNECT_MS, idleExpired } from "../src/background/idle";

test("disconnects only after the full idle window with nothing in flight", () => {
	const now = 1_000_000_000;

	expect(idleExpired({ now, lastActivityAt: now - IDLE_DISCONNECT_MS + 1, inFlight: 0 })).toBe(
		false,
	);
	expect(idleExpired({ now, lastActivityAt: now - IDLE_DISCONNECT_MS, inFlight: 0 })).toBe(true);
	expect(idleExpired({ now, lastActivityAt: null, inFlight: 0 })).toBe(true);
	expect(idleExpired({ now, lastActivityAt: now - 10 * IDLE_DISCONNECT_MS, inFlight: 1 })).toBe(
		false,
	);
});
