import {
	COMPANION_COMMANDS,
	CompanionCommand,
	CompanionErrorCode,
	type CompanionItemAction,
	CompanionItemAction as ItemActionSchema,
	type CompanionRequest,
} from "../../vendor/types/companion/index";
import { Schema } from "effect";
import type { RuntimeResult } from "../protocol";

// ponytail: starting values (4 GC mutations per second, 1000 per hour per account); tune from
// live behaviour. The runtime spaces sends because one casket.move batch is a single command.
export const MUTATION_SPACING_MS = 250;

export const MUTATIONS_PER_HOUR = 1_000;

const HOUR_MS = 3_600_000;

/**
 * What came of a confirmation: the token of the approval its approve click minted, or `busy` when
 * another window was open, so this one was refused unseen.
 */
export type Confirmation = { approval: string } | "declined" | "busy";

export type MutationGateDeps = {
	/** SteamID of the signed-in account, or null. */
	account: () => Promise<string | null>;
	/** Send times of this account's mutations; older than an hour may be included. */
	history: (account: string) => Promise<ReadonlyArray<number>>;
	saveHistory: (account: string, sentAt: ReadonlyArray<number>) => Promise<void>;
	/** Opens the extension-owned confirmation page; an approval only on its approve click. */
	confirm: (request: CompanionRequest) => Promise<Confirmation>;
	/** The item action gate: true only while the action is approved for the running CS2 build. */
	itemActionAllowed: (cmd: CompanionItemAction) => Promise<boolean>;
	now: () => number;
};

const isItemAction = Schema.is(ItemActionSchema);

function failure(code: CompanionErrorCode, message: string): RuntimeResult {
	return { ok: false, error: { code, message, uncertain: false } };
}

/** Why a request may not run after a confirmation that brought no approval. */
export function refusal(confirmation: "declined" | "busy"): RuntimeResult {
	switch (confirmation) {
		case "declined":
			return failure(CompanionErrorCode.USER_DECLINED, "Declined in the companion");
		case "busy":
			// The site shows this code's message as it is.
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Another Skin Grabbers confirmation window is open. Answer or close it, then try again.",
			);
	}
}

/** GC mutations a request sends: one per moved item, two for a detach that opens a pack, otherwise one. */
const cost = (request: CompanionRequest) =>
	request.cmd === CompanionCommand.CASKET_MOVE
		? request.args.itemIds.length
		: request.cmd === CompanionCommand.KEYCHAIN_REMOVE && request.args.packItemId !== undefined
			? 2
			: 1;

/**
 * Wraps every `mutates` command: confirmation for `destructive` ones, then one mutation at a
 * time under the hourly budget. Read commands pass straight through. `execute` gets the approval's
 * token, without which the Steam client refuses a destructive command.
 */
export function createMutationGate(deps: MutationGateDeps) {
	// One session per extension, so one queue serves the signed-in account.
	let queue: Promise<unknown> = Promise.resolve();

	return async function gate(
		request: CompanionRequest,
		execute: (approval?: string) => Promise<RuntimeResult>,
	): Promise<RuntimeResult> {
		const meta = COMPANION_COMMANDS[request.cmd];

		if (!meta.mutates) return execute();

		const unavailable = async () =>
			isItemAction(request.cmd) && !(await deps.itemActionAllowed(request.cmd))
				? failure(
						CompanionErrorCode.ACTION_UNAVAILABLE,
						`${request.cmd} is not available right now`,
					)
				: null;

		// Refused before the confirmation, whatever the page asked.
		const refused = await unavailable();

		if (refused !== null) return refused;

		let approval: string | undefined;

		if (meta.destructive) {
			const answer = await deps.confirm(request);

			if (answer === "declined" || answer === "busy") return refusal(answer);
			approval = answer.approval;
		}

		const run = queue.then(async () => {
			// The gate may have closed while the confirmation was open.
			const closed = await unavailable();

			if (closed !== null) return closed;

			const account = await deps.account();

			if (account === null) {
				return failure(CompanionErrorCode.NOT_LOGGED_IN, "Not logged in to Steam");
			}

			const now = deps.now();
			const recent = (await deps.history(account)).filter((at) => at > now - HOUR_MS);
			const needed = cost(request);

			if (recent.length + needed > MUTATIONS_PER_HOUR) {
				return failure(
					CompanionErrorCode.RATE_LIMITED,
					`${MUTATIONS_PER_HOUR - recent.length} of ${MUTATIONS_PER_HOUR} hourly item actions left; ${needed} requested`,
				);
			}

			// Counted before sending: a mutation that fails after sending still reached the GC.
			await deps.saveHistory(account, [...recent, ...Array<number>(needed).fill(now)]);

			return execute(approval);
		});

		queue = run.catch(() => {});

		return run;
	};
}

/** Items a destructive command consumes or alters, for its confirmation page. */
export function affectedItemIds(request: CompanionRequest): ReadonlyArray<string> {
	switch (request.cmd) {
		case CompanionCommand.ITEM_RENAME:
			return [request.args.nameTagId, request.args.itemId];
		case CompanionCommand.CRAFT_TRADEUP:
		case CompanionCommand.CASKET_MOVE:
			return request.args.itemIds;
		case CompanionCommand.STICKER_APPLY:
			return [request.args.stickerItemId, request.args.itemId];
		case CompanionCommand.STICKER_SLAB:
			return [request.args.stickerItemId, request.args.slabItemId];
		case CompanionCommand.STICKER_UNSLAB:
			return [request.args.slabItemId];
		case CompanionCommand.PATCH_APPLY:
			return [request.args.patchItemId, request.args.itemId];
		case CompanionCommand.KEYCHAIN_APPLY:
			return [request.args.keychainItemId, request.args.itemId];
		case CompanionCommand.KEYCHAIN_REMOVE: {
			const { itemId, packItemId } = request.args;

			return packItemId === undefined ? [itemId] : [itemId, packItemId];
		}

		case CompanionCommand.ITEM_REMOVE_NAME:
		case CompanionCommand.STICKER_SCRAPE:
		case CompanionCommand.PATCH_REMOVE:
			return [request.args.itemId];
		case CompanionCommand.CASKET_RENAME:
			return [request.args.casketId];
		default:
			return [];
	}
}
