import {
	CompanionCommand,
	CompanionDecimalId,
	CompanionErrorCode,
	CompanionPurchaseOrder,
	type CompanionRequest,
} from "../../vendor/types/companion/index";
import { Option, Schema } from "effect";
import type { RuntimeResult } from "../protocol";

// Store orders this extension opened, kept in storage while the user is on Steam's page (the
// worker may be suspended meanwhile). Ids only: nothing here authorizes or pays.

/** Orders older than this are forgotten; finalizing one is refused. A day, so an approval left
 * in a tab still completes. */
export const PURCHASE_MAX_AGE_MS = 86_400_000;

/**
 * A started order holds the game session open this long while the user approves it on Steam's
 * page: that tab sends no keepalives. Finalizing works from a fresh connection after it.
 */
export const PURCHASE_HOLD_MS = 30 * 60_000;

export const PendingPurchase = Schema.Struct({
	steamId: CompanionDecimalId,
	defIndex: Schema.Int,
	/** Steam's quantity for the order; absent on orders recorded before quantities. */
	quantity: Schema.optionalKey(Schema.Int),
	startedAt: Schema.Number,
	/** Set once finalized, so a second tab's finalize gets the same answer. */
	itemIds: Schema.optionalKey(Schema.Array(CompanionDecimalId)),
});

/** By order id. */
export const PendingPurchases = Schema.Record(Schema.String, PendingPurchase);

export type PendingPurchases = typeof PendingPurchases.Type;

const decodeOrder = Schema.decodeUnknownOption(CompanionPurchaseOrder);

const isPurchased = Schema.is(
	Schema.Struct({ purchased: Schema.Literal(true), itemIds: Schema.Array(CompanionDecimalId) }),
);

type Store = {
	read: () => Promise<PendingPurchases>;
	write: (pending: PendingPurchases) => Promise<void>;
};

const refuse = (message: string): RuntimeResult => ({
	ok: false,
	error: { code: CompanionErrorCode.INVALID_ARGS, message, uncertain: false },
});

/**
 * Runs a purchase command, recording what it opened or completed. Finalize runs only for an
 * order this extension opened for `steamId` within a day; one already completed answers
 * from the record without asking the GC again. Callers serialize calls.
 */
export async function runPurchase(
	request: Extract<
		CompanionRequest,
		{ cmd: CompanionCommand.STORE_PURCHASE | CompanionCommand.STORE_PURCHASE_FINALIZE }
	>,
	steamId: string,
	store: Store,
	execute: () => Promise<RuntimeResult>,
	now: number,
): Promise<RuntimeResult> {
	const pending = Object.fromEntries(
		Object.entries(await store.read()).filter(
			([, order]) => now >= order.startedAt && now - order.startedAt <= PURCHASE_MAX_AGE_MS,
		),
	);

	if (request.cmd === CompanionCommand.STORE_PURCHASE) {
		const result = await execute();
		const order = result.ok ? decodeOrder(result.result) : Option.none();

		if (Option.isSome(order)) {
			pending[order.value.orderId] = {
				steamId,
				defIndex: request.args.defIndex,
				quantity: order.value.quantity,
				startedAt: now,
			};
			await store.write(pending);
		}

		return result;
	}

	const { orderId, defIndex, quantity } = request.args;
	const order = pending[orderId];

	if (
		order?.steamId !== steamId ||
		order.defIndex !== defIndex ||
		(order.quantity ?? 1) !== quantity
	)
		return refuse("No store order from this extension matches");

	if (order.itemIds !== undefined)
		return { ok: true, result: { purchased: true, itemIds: order.itemIds } };

	const result = await execute();

	if (result.ok && isPurchased(result.result)) {
		pending[orderId] = { ...order, itemIds: result.result.itemIds };
		await store.write(pending);
	}

	return result;
}

/** Until when open (started, not finalized) orders keep the idle disconnect away; null if none. */
export function purchaseHold(pending: PendingPurchases, now: number): number | null {
	const until = Object.values(pending)
		.filter((order) => order.itemIds === undefined && order.startedAt <= now)
		.map((order) => order.startedAt + PURCHASE_HOLD_MS)
		.filter((end) => end > now);

	return until.length === 0 ? null : Math.max(...until);
}
