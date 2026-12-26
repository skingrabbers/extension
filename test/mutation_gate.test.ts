import { expect, test } from "bun:test";
import {
	CompanionCommand,
	CompanionErrorCode,
	CompanionRequest,
} from "../vendor/types/companion/index";
import { Schema } from "effect";
import { createMutationGate, MUTATIONS_PER_HOUR } from "../src/background/mutation_gate";
import type { RuntimeResult } from "../src/protocol";

const decode = Schema.decodeUnknownSync(CompanionRequest);

const move = (count: number) =>
	decode({
		v: 1,
		id: "m",
		cmd: CompanionCommand.CASKET_MOVE,
		args: {
			casketId: "1",
			itemIds: Array.from({ length: count }, (_, index) => String(index + 10)),
			direction: "in",
		},
	});

const tradeup = decode({
	v: 1,
	id: "t",
	cmd: CompanionCommand.CRAFT_TRADEUP,
	args: { itemIds: Array.from({ length: 10 }, (_, index) => String(index + 10)), recipe: 0 },
});

const OK: RuntimeResult = { ok: true, result: null };

function setup(approve = true, allowed: ReadonlyArray<CompanionCommand> = []) {
	const history = new Map<string, ReadonlyArray<number>>();
	const confirmed: Array<CompanionCommand> = [];
	let now = 1_000_000_000;

	const gate = createMutationGate({
		account: async () => "111",
		history: async (account) => history.get(account) ?? [],
		saveHistory: async (account, sentAt) => void history.set(account, sentAt),
		confirm: async (request) => {
			confirmed.push(request.cmd);

			return approve ? { approval: "token" } : "declined";
		},
		itemActionAllowed: async (cmd) => allowed.includes(cmd),
		now: () => now,
	});

	return { gate, confirmed, advance: (ms: number) => (now += ms) };
}

test("hourly budget counts moved items and frees up after an hour", async () => {
	const { gate, advance } = setup();

	expect(await gate(move(MUTATIONS_PER_HOUR - 1), async () => OK)).toEqual(OK);

	const limited = await gate(move(2), async () => OK);
	expect(limited.ok ? null : limited.error.code).toBe(CompanionErrorCode.RATE_LIMITED);
	expect(await gate(move(1), async () => OK)).toEqual(OK);

	advance(3_600_001);
	expect(await gate(move(2), async () => OK)).toEqual(OK);
});

test("mutations run one at a time", async () => {
	const { gate } = setup();
	const order: Array<string> = [];
	let release = () => {};

	const first = gate(move(1), async () => {
		order.push("first:start");
		await new Promise<void>((resolve) => (release = resolve));
		order.push("first:end");

		return OK;
	});

	const second = gate(move(1), async () => {
		order.push("second");

		return OK;
	});

	await new Promise((resolve) => setTimeout(resolve, 0));
	release();
	await Promise.all([first, second]);
	expect(order).toEqual(["first:start", "first:end", "second"]);
});

test("destructive commands need confirmation; declining never runs them", async () => {
	const declined = setup(false, [CompanionCommand.CRAFT_TRADEUP]);
	let ran = false;

	const result = await declined.gate(tradeup, async () => {
		ran = true;

		return OK;
	});

	expect(result.ok ? null : result.error.code).toBe(CompanionErrorCode.USER_DECLINED);
	expect(ran).toBe(false);

	const approved = setup(true, [CompanionCommand.CRAFT_TRADEUP]);
	expect(await approved.gate(tradeup, async () => OK)).toEqual(OK);
	expect(approved.confirmed).toEqual([CompanionCommand.CRAFT_TRADEUP]);
});

test("moves and reads skip confirmation", async () => {
	const { gate, confirmed } = setup(false);

	expect(await gate(move(3), async () => OK)).toEqual(OK);
	expect(
		await gate(
			decode({ v: 1, id: "s", cmd: CompanionCommand.STATUS, args: {} }),
			async () => OK,
		),
	).toEqual(OK);
	expect(confirmed).toEqual([]);
});

test("an item action the gate has not approved is refused before any confirmation", async () => {
	const { gate, confirmed } = setup(true, [CompanionCommand.STICKER_APPLY]);
	let ran = false;

	const result = await gate(tradeup, async () => {
		ran = true;

		return OK;
	});

	expect(result.ok ? null : result.error.code).toBe(CompanionErrorCode.ACTION_UNAVAILABLE);
	expect(confirmed).toEqual([]);
	expect(ran).toBe(false);
});

test("an approval withdrawn while the confirmation is open stops the action", async () => {
	const allowed = [CompanionCommand.CRAFT_TRADEUP];
	const { gate } = setup(true, allowed);
	let ran = false;

	const pending = gate(tradeup, async () => {
		ran = true;

		return OK;
	});

	allowed.pop();
	const result = await pending;

	expect(result.ok ? null : result.error.code).toBe(CompanionErrorCode.ACTION_UNAVAILABLE);
	expect(ran).toBe(false);
});
