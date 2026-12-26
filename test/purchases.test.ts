import { expect, test } from "bun:test";
import { CompanionCommand, CompanionErrorCode } from "../vendor/types/companion/index";
import type { RuntimeResult } from "../src/protocol";
import { IDLE_DISCONNECT_MS, idleExpired } from "../src/background/idle";
import {
	PURCHASE_HOLD_MS,
	PURCHASE_MAX_AGE_MS,
	type PendingPurchases,
	purchaseHold,
	runPurchase,
} from "../src/background/purchases";

const ALICE = "111";

const ORDER = {
	orderId: "1234567890",
	transId: "1000000000000000001",
	description: "Name Tag",
	quantity: 1,
	total: 199,
	currency: "USD",
};

function memory() {
	let saved: PendingPurchases = {};

	return {
		read: async () => saved,
		write: async (pending: PendingPurchases) => void (saved = pending),
		get saved() {
			return saved;
		},
	};
}

const start = {
	v: 1,
	id: "a",
	cmd: CompanionCommand.STORE_PURCHASE,
	args: { defIndex: 1200, quantity: 1 },
} as const;

const finalize = (orderId = ORDER.orderId, defIndex: 1200 | 4950 = 1200, quantity = 1) =>
	({
		v: 1,
		id: "b",
		cmd: CompanionCommand.STORE_PURCHASE_FINALIZE,
		args: { orderId, defIndex, quantity },
	}) as const;

test("finalize runs only for an order this extension opened, and answers twice the same", async () => {
	const store = memory();
	let calls = 0;
	const run = (result: RuntimeResult) => async () => (calls++, result);

	const bought: RuntimeResult = {
		ok: true,
		result: { purchased: true, itemIds: ["12345678901"] },
	};

	await runPurchase(start, ALICE, store, run({ ok: true, result: ORDER }), 0);
	expect(Object.keys(store.saved)).toEqual([ORDER.orderId]);

	for (const request of [
		finalize("1"),
		finalize(ORDER.orderId, 4950),
		finalize(ORDER.orderId, 1200, 2),
	]) {
		expect(await runPurchase(request, ALICE, store, run(bought), 1)).toMatchObject({
			ok: false,
			error: { code: CompanionErrorCode.INVALID_ARGS },
		});
	}

	expect(await runPurchase(finalize(), "222", store, run(bought), 1)).toMatchObject({
		ok: false,
	});
	expect(calls).toBe(1);

	const notYet: RuntimeResult = { ok: true, result: { purchased: false, result: 2 } };
	expect(await runPurchase(finalize(), ALICE, store, run(notYet), 2)).toEqual(notYet);
	expect(await runPurchase(finalize(), ALICE, store, run(bought), 3)).toEqual(bought);
	expect(await runPurchase(finalize(), ALICE, store, run(notYet), 4)).toEqual(bought);
	expect(calls).toBe(3);
});

test("a failed start records nothing; a day-old order is forgotten", async () => {
	const store = memory();

	const failed: RuntimeResult = {
		ok: false,
		error: { code: CompanionErrorCode.PURCHASE_REFUSED, message: "no", uncertain: false },
	};

	await runPurchase(start, ALICE, store, async () => failed, 0);
	expect(store.saved).toEqual({});

	await runPurchase(start, ALICE, store, async () => ({ ok: true, result: ORDER }), 0);
	expect(
		await runPurchase(finalize(), ALICE, store, async () => failed, PURCHASE_MAX_AGE_MS + 1),
	).toMatchObject({ ok: false, error: { code: CompanionErrorCode.INVALID_ARGS } });
});

test("an order awaiting approval holds the idle disconnect off for PURCHASE_HOLD_MS, no longer", async () => {
	const store = memory();
	await runPurchase(start, ALICE, store, async () => ({ ok: true, result: ORDER }), 0);

	const idle = (now: number) =>
		idleExpired({
			now,
			lastActivityAt: 0,
			inFlight: 0,
			heldUntil: purchaseHold(store.saved, now),
		});

	// The inventory tab is hidden while the user is on Steam's page: no activity after the start.
	expect(idle(IDLE_DISCONNECT_MS)).toBe(false);
	expect(idle(PURCHASE_HOLD_MS - 1)).toBe(false);
	expect(idle(PURCHASE_HOLD_MS)).toBe(true);

	// Once finalized the order holds nothing.
	const bought: RuntimeResult = {
		ok: true,
		result: { purchased: true, itemIds: ["12345678901"] },
	};

	await runPurchase(finalize(), ALICE, store, async () => bought, 1);
	expect(idle(IDLE_DISCONNECT_MS)).toBe(true);
});
