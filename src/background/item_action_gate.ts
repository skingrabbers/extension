import {
	COMPANION_ITEM_ACTIONS,
	CompanionCommand,
	companionEvidenceText,
	type CompanionItemAction,
} from "../../vendor/types/companion/index";
import { Schema } from "effect";

// Fail-closed gate for CS2 item actions. The site approves actions per CS2 build; the worker
// fetches that approval at every session start, on a build change, and again before an action or
// status read once it is older than GATE_RECHECK_MS. It refuses an action that is not approved
// before any confirmation or Steam message. A failed fetch drops the approval: everything off.

/** An approval older than this turns every item action off. */
export const GATE_MAX_AGE_MS = 3_600_000;

/** An approval older than this is fetched again before it is used, so a kill switch lands fast. */
export const GATE_RECHECK_MS = 90_000;

/** A fetch is attempted no sooner than this after the last one, except on a build change. */
export const GATE_RETRY_MS = 60_000;

const FETCH_TIMEOUT_MS = 10_000;

/** `GET <site>/api/companion/item-actions?build=<build>&evidence=<companionEvidenceText()>` */
export const GateResponse = Schema.Struct({
	actions: Schema.Struct({
		[CompanionCommand.ITEM_RENAME]: Schema.Boolean,
		[CompanionCommand.STICKER_APPLY]: Schema.Boolean,
		[CompanionCommand.STICKER_SCRAPE]: Schema.Boolean,
		[CompanionCommand.KEYCHAIN_APPLY]: Schema.Boolean,
		[CompanionCommand.KEYCHAIN_REMOVE]: Schema.Boolean,
		[CompanionCommand.CRAFT_TRADEUP]: Schema.Boolean,
		[CompanionCommand.STORE_PURCHASE]: Schema.Boolean,
	}),
});

type GateKey = keyof (typeof GateResponse.Type)["actions"];

/**
 * Name removal follows the name tag's switch; slabbing follows sticker apply and unslabbing
 * sticker scrape, so the site needs no new switches. Finalizing a purchase follows starting one.
 */
export const GATE_KEY: Record<CompanionItemAction, GateKey> = {
	[CompanionCommand.ITEM_RENAME]: CompanionCommand.ITEM_RENAME,
	[CompanionCommand.ITEM_REMOVE_NAME]: CompanionCommand.ITEM_RENAME,
	[CompanionCommand.STICKER_APPLY]: CompanionCommand.STICKER_APPLY,
	[CompanionCommand.STICKER_SCRAPE]: CompanionCommand.STICKER_SCRAPE,
	[CompanionCommand.STICKER_SLAB]: CompanionCommand.STICKER_APPLY,
	[CompanionCommand.STICKER_UNSLAB]: CompanionCommand.STICKER_SCRAPE,
	[CompanionCommand.KEYCHAIN_APPLY]: CompanionCommand.KEYCHAIN_APPLY,
	[CompanionCommand.KEYCHAIN_REMOVE]: CompanionCommand.KEYCHAIN_REMOVE,
	[CompanionCommand.CRAFT_TRADEUP]: CompanionCommand.CRAFT_TRADEUP,
	[CompanionCommand.STORE_PURCHASE]: CompanionCommand.STORE_PURCHASE,
	[CompanionCommand.STORE_PURCHASE_FINALIZE]: CompanionCommand.STORE_PURCHASE,
};

/**
 * Item actions whose encoder reproduces a capture of the real game byte for byte
 * (test/fixtures/gc); `test/evidence.test.ts` holds every command to that.
 */
export const IMPLEMENTED_ITEM_ACTIONS: ReadonlySet<CompanionItemAction> = new Set([
	CompanionCommand.ITEM_RENAME,
	CompanionCommand.ITEM_REMOVE_NAME,
	CompanionCommand.STICKER_APPLY,
	CompanionCommand.STICKER_SCRAPE,
	CompanionCommand.STICKER_SLAB,
	CompanionCommand.STICKER_UNSLAB,
	CompanionCommand.KEYCHAIN_APPLY,
	CompanionCommand.KEYCHAIN_REMOVE,
	CompanionCommand.CRAFT_TRADEUP,
	CompanionCommand.STORE_PURCHASE,
	CompanionCommand.STORE_PURCHASE_FINALIZE,
]);

export const Approval = Schema.Struct({
	build: Schema.Int,
	/** Unix ms of the successful fetch. */
	fetchedAt: Schema.Number,
	actions: GateResponse.fields.actions,
});

export type Approval = typeof Approval.Type;

export const GateState = Schema.Struct({
	/** The running CS2 build the runtime reported; null while unknown. */
	build: Schema.NullOr(Schema.Int),
	approval: Schema.NullOr(Approval),
	/**
	 * Actions switched off here after a mismatch. Only a new CS2 build clears them, never the
	 * site's answer: the page may not have reported the mismatch. Support has a user reset it by
	 * removing and reinstalling the extension, which also forgets the added accounts.
	 */
	mismatched: Schema.Array(Schema.Literals(COMPANION_ITEM_ACTIONS)),
	/** The build `mismatched` belongs to; absent while unknown. */
	mismatchedBuild: Schema.optionalKey(Schema.Int),
});

export type GateState = typeof GateState.Type;

export const EMPTY_GATE: GateState = { build: null, approval: null, mismatched: [] };

/** Switches `cmd` off here until CS2 updates. */
export function withMismatch(gate: GateState, cmd: CompanionItemAction): GateState {
	const build = gate.build ?? gate.mismatchedBuild;

	return {
		...gate,
		mismatched: gate.mismatched.includes(cmd) ? gate.mismatched : [...gate.mismatched, cmd],
		...(build === undefined ? {} : { mismatchedBuild: build }),
	};
}

/**
 * Records the running build. It reads null at the end of every session, so the switch-offs are
 * compared with the build they happened on, and a reconnect on the same build keeps them.
 */
export function withBuild(gate: GateState, build: number | null): GateState {
	if (build === null || gate.mismatched.length === 0) return { ...gate, build };

	const { mismatchedBuild = build, ...rest } = gate;

	return mismatchedBuild === build
		? { ...rest, build, mismatchedBuild }
		: { ...rest, build, mismatched: [] };
}

const fresh = (approval: Approval, now: number, maxAge = GATE_MAX_AGE_MS) =>
	now >= approval.fetchedAt && now - approval.fetchedAt <= maxAge;

/**
 * True when a fetch should start: the build is known, the last attempt is `GATE_RETRY_MS` old,
 * and this is a session start or the approval is missing, past the recheck age or for another build.
 */
export function needsFetch(
	state: GateState,
	now: number,
	lastAttemptAt = Number.NEGATIVE_INFINITY,
	sessionStart = false,
) {
	return (
		state.build !== null &&
		now - lastAttemptAt >= GATE_RETRY_MS &&
		(sessionStart ||
			state.approval === null ||
			state.approval.build !== state.build ||
			!fresh(state.approval, now, GATE_RECHECK_MS))
	);
}

/** The item actions allowed right now. Unknown build, no approval or a stale one: none. */
export function allowedItemActions(
	state: GateState,
	now: number,
	implemented: ReadonlySet<CompanionItemAction> = IMPLEMENTED_ITEM_ACTIONS,
): Array<CompanionItemAction> {
	const { build, approval } = state;

	if (build === null || approval === null || approval.build !== build || !fresh(approval, now))
		return [];

	return COMPANION_ITEM_ACTIONS.filter(
		(cmd) =>
			implemented.has(cmd) &&
			approval.actions[GATE_KEY[cmd]] &&
			!state.mismatched.includes(cmd),
	);
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const decodeResponse = Schema.decodeUnknownSync(GateResponse, { onExcessProperty: "error" });

/** Fetches the site's approval for `build`; null on any failure, which keeps every action off. */
export async function fetchApproval(
	siteOrigin: string,
	build: number,
	now: () => number,
	fetcher: Fetcher = fetch,
): Promise<Approval | null> {
	try {
		const response = await fetcher(
			`${siteOrigin}/api/companion/item-actions?build=${encodeURIComponent(build)}&evidence=${companionEvidenceText()}`,
			{
				credentials: "omit",
				cache: "no-store",
				redirect: "error",
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			},
		);

		if (!response.ok) return null;
		const { actions } = decodeResponse(await response.json());

		return { build, fetchedAt: now(), actions };
	} catch {
		return null;
	}
}
