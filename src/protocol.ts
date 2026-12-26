import {
	CompanionAccount,
	CompanionDecimalId,
	CompanionError,
	CompanionItem,
	CompanionStatus,
} from "../vendor/types/companion/index";
import { Option, Schema } from "effect";
import type { Approval } from "./approvals";
import { GateState } from "./background/item_action_gate";
import { PendingPurchases } from "./background/purchases";

export const RELAY_URL_PREFIXES = ["https://api.steampowered.com/"];

export const FetchRequest = Schema.Struct({
	kind: Schema.Literal("fetch"),
	method: Schema.Literals(["GET", "POST"]),
	url: Schema.String,
	headers: Schema.Record(Schema.String, Schema.String),
	bodyBase64: Schema.optionalKey(Schema.String),
	form: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export type FetchRequest = typeof FetchRequest.Type;

export const FetchResponse = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		status: Schema.Number,
		url: Schema.String,
		headers: Schema.Record(Schema.String, Schema.String),
		bodyBase64: Schema.String,
	}),
	Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export type FetchResponse = typeof FetchResponse.Type;

export const LogLevel = Schema.Literals(["info", "warn", "error"]);

export type LogLevel = typeof LogLevel.Type;

/** Outcome of one site command inside the runtime; the worker adds `v` and `id`. */
export const RuntimeResult = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }),
	Schema.Struct({ ok: Schema.Literal(false), error: CompanionError }),
]);

export type RuntimeResult = typeof RuntimeResult.Type;

/** Messages the background accepts from the Steam runtime, the popup and the confirmation page. */
export const WorkerRequest = Schema.Union([
	FetchRequest,
	Schema.Struct({ kind: Schema.Literal("log"), level: LogLevel, message: Schema.String }),
	/** Runtime loaded; answered with the SteamID to reconnect, or null. */
	Schema.Struct({ kind: Schema.Literal("runtime:ready") }),
	/** Answered with the `StoredAccount`, or null. */
	Schema.Struct({ kind: Schema.Literal("account:get"), steamId: CompanionDecimalId }),
	Schema.Struct({ kind: Schema.Literal("account:save"), account: Schema.Unknown }),
	Schema.Struct({ kind: Schema.Literal("account:revoke"), steamId: CompanionDecimalId }),
	Schema.Struct({
		kind: Schema.Literal("account:connected"),
		steamId: Schema.NullOr(CompanionDecimalId),
	}),
	/** The running CS2 build from the runtime, null while unknown; drives the item action gate. */
	Schema.Struct({
		kind: Schema.Literal("cs2:build"),
		build: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	}),
	/** Contract event to broadcast; decoded against `CompanionEvent` by the worker. */
	Schema.Struct({ kind: Schema.Literal("event"), event: Schema.Unknown }),
	Schema.Struct({
		kind: Schema.Literal("command:result"),
		id: Schema.Number,
		result: RuntimeResult,
	}),
	/** A contract command from the popup; it bypasses the site bridge but not the power switch. */
	Schema.Struct({ kind: Schema.Literal("popup:command"), request: Schema.Unknown }),
	/** The popup's account picker; the account its delete button acts on. */
	Schema.Struct({ kind: Schema.Literal("popup:select"), steamId: CompanionDecimalId }),
	/** Confirmation page load; answered with its `ConfirmationView`. */
	Schema.Struct({ kind: Schema.Literal("confirm:get"), confirmationId: Schema.String }),
	/** Only honoured from the confirmation page itself. */
	Schema.Struct({
		kind: Schema.Literal("confirm:answer"),
		confirmationId: Schema.String,
		approve: Schema.Boolean,
	}),
]);

export type WorkerRequest = typeof WorkerRequest.Type;

/** Worker-only runtime query: the runtime's own copy of each item, null when it has none. */
export const DescribeItems = Schema.Struct({
	cmd: Schema.Literal("internal.describe"),
	itemIds: Schema.Array(CompanionDecimalId),
});

export type DescribeItems = typeof DescribeItems.Type;

export const DescribedItems = Schema.Array(Schema.NullOr(CompanionItem));

/**
 * What the background sends the Steam runtime: a decoded request with the background's
 * correlation id, or the approval a destructive one needs, sent ahead and named by its token.
 */
export type RuntimeMessage =
	| { kind: "command"; id: number; request: unknown; approval?: string }
	| { kind: "approval"; approval: Approval };

/** The port the Steam runtime opens to its host page; the only way a command reaches it. */
export const RUNTIME_PORT = "steam-runtime";

/** The frame the Steam runtime content script runs in: plain text, no Steam JS, frameable. */
export const RUNTIME_FRAME_URL = "https://steamcommunity.com/robots.txt";

export const OFFSCREEN_TARGET = "offscreen";

export type OffscreenMessage = { target: typeof OFFSCREEN_TARGET; message: RuntimeMessage };

export const STORAGE_LOG_KEY = "runtimeLog";

export const STORAGE_STATUS_KEY = "status";

/** Added accounts by SteamID, with their refresh tokens. Never leave the extension; only the worker reads or writes them. */
export const STORAGE_ACCOUNTS_KEY = "accounts";

/** SteamID of the account the user left connected; resumed on browser start. */
export const STORAGE_CONNECTED_KEY = "connectedAccount";

/** SteamID picked in the popup; follows the account that connects. */
export const STORAGE_SELECTED_KEY = "selectedAccount";

/** Last site activity (epoch ms) on the running session; see `background/idle.ts`. */
export const STORAGE_ACTIVITY_KEY = "lastActivityAt";

/** The open QR sign-in challenge, for the popup to draw. */
export const STORAGE_QR_KEY = "qrChallenge";

export const StoredAccount = Schema.Struct({
	...CompanionAccount.fields,
	/** Missing once Steam revoked it; the account must be added again. */
	refreshToken: Schema.optionalKey(Schema.String),
});

export type StoredAccount = typeof StoredAccount.Type;

/** An `account:save` from the runtime: a new account carries every field, an update some. */
export const StoredAccountPatch = Schema.Struct({
	steamId: CompanionDecimalId,
	name: Schema.optionalKey(Schema.String),
	refreshToken: Schema.optionalKey(Schema.String),
});

/** The item action gate: running CS2 build, the site's approval for it, local switch-offs. */
export const STORAGE_GATE_KEY = "itemActionGate";

/** Per-account send times (unix ms) of GC mutations in the last hour. */
export const STORAGE_MUTATIONS_KEY = "mutationHistory";

/** Store orders opened here, by order id, while the user authorizes them on Steam. No tokens. */
export const STORAGE_PURCHASES_KEY = "storePurchases";

/** The terms the user accepted before adding an account; kept when accounts are removed. */
export const STORAGE_TERMS_KEY = "acceptedTerms";

export const LogEntry = Schema.Struct({
	at: Schema.Number,
	level: LogLevel,
	message: Schema.String,
});

export type LogEntry = typeof LogEntry.Type;

/** chrome.storage.local shape; written only by the service worker. */
export const StoredState = Schema.Struct({
	[STORAGE_LOG_KEY]: Schema.optionalKey(Schema.Array(LogEntry)),
	[STORAGE_STATUS_KEY]: Schema.optionalKey(CompanionStatus),
	[STORAGE_ACCOUNTS_KEY]: Schema.optionalKey(Schema.Record(Schema.String, StoredAccount)),
	[STORAGE_CONNECTED_KEY]: Schema.optionalKey(Schema.NullOr(Schema.String)),
	[STORAGE_SELECTED_KEY]: Schema.optionalKey(Schema.String),
	[STORAGE_ACTIVITY_KEY]: Schema.optionalKey(Schema.Number),
	[STORAGE_QR_KEY]: Schema.optionalKey(Schema.NullOr(Schema.String)),
	[STORAGE_MUTATIONS_KEY]: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Array(Schema.Number)),
	),
	[STORAGE_GATE_KEY]: Schema.optionalKey(GateState),
	[STORAGE_PURCHASES_KEY]: Schema.optionalKey(PendingPurchases),
	[STORAGE_TERMS_KEY]: Schema.optionalKey(
		Schema.Struct({ version: Schema.Number, acceptedAt: Schema.Number }),
	),
});

const decodeStoredState = Schema.decodeUnknownSync(StoredState);

const decodeRawAccounts = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

/** Accounts saved by a retired sign-in that Steam never starts CS2 for. */
const isRetiredAccount = Schema.is(Schema.Struct({ method: Schema.Literal("web_session") }));

/** Decodes storage, dropping retired accounts so they no longer show or connect. */
export function decodeStored(raw: Record<string, unknown>) {
	const accounts = decodeRawAccounts(raw[STORAGE_ACCOUNTS_KEY]);

	if (Option.isNone(accounts)) return decodeStoredState(raw);

	const kept = Object.entries(accounts.value).filter(([, account]) => !isRetiredAccount(account));

	return decodeStoredState({ ...raw, [STORAGE_ACCOUNTS_KEY]: Object.fromEntries(kept) });
}
