import {
	COMPANION_CASKET_CAPACITY,
	COMPANION_CASKET_ITEM_TIMEOUT_MS,
	COMPANION_COMMANDS,
	COMPANION_STORAGE_UNIT_DEF_INDEX,
	COMPANION_TRADEUP_RECIPES,
	CompanionCasketDirection,
	CompanionCommand,
	type CompanionError,
	CompanionErrorCode,
	type CompanionEvent,
	CompanionEventName,
	type CompanionItem,
	type CompanionRequest,
	CompanionState,
	type CompanionStatus,
	COMPANION_PROTOCOL_VERSION,
} from "../../vendor/types/companion/index";
import { type Approval, ApprovalBook } from "../approvals";
import { MUTATION_SPACING_MS } from "../background/mutation_gate";
import type { LogLevel, RuntimeResult, StoredAccount } from "../protocol";
import type { SteamClient as CmClient, SteamError } from "./cm";
import { CS2_APP_ID, type Cs2Gc, ItemNotification, slabStickerId } from "./gc";
import { type ConfirmedAction, checkItemAction, type ObservedOutcome } from "./item_action_check";
import type { QrLogin } from "./qr";
import {
	CURRENCY_CODES,
	type MicroTxnAuthRequest,
	type PriceSheet,
	storeCatalog,
	storeGrant,
} from "./store";

const QR_TIMEOUT_MS = 180_000;

const RECONNECT_BASE_MS = 1_000;

const RECONNECT_MAX_MS = 60_000;

/** The client emits `disconnected` within 4 s of logOff; this covers a lost event. */
const LOGOFF_TIMEOUT_MS = 5_000;

/** Storage units are named without a name tag; the GC takes item id 0 for it. */
const NO_NAME_TAG = "0";

const DEFINDEX_NAME_TAG = 1200;

/** "Charm Detachment Pack": using one gives the account 3 charm detachments. */
const DEFINDEX_KEYCHAIN_PACK = 4950;

const DEFINDEX_STICKER = 1209;

const DEFINDEX_STICKER_SLAB = 4000;

/** A charm. A sticker sealed in a slab is one too, with the sticker kit in attribute 321. */
const DEFINDEX_CHARM = 1355;

type Args<K extends CompanionCommand> = Extract<CompanionRequest, { cmd: K }>["args"];

const ERESULT = {
	Fail: 2,
	NoConnection: 3,
	InvalidPassword: 5,
	LoggedInElsewhere: 6,
	AccessDenied: 15,
	ServiceUnavailable: 20,
	Revoked: 26,
	Expired: 27,
	TryAnotherCM: 48,
} as const;

/** steam-user retried these itself with autoRelogin on; the session runs its own backoff instead. */
const TRANSIENT_ERESULTS: ReadonlyArray<number> = [
	ERESULT.Fail,
	ERESULT.NoConnection,
	ERESULT.ServiceUnavailable,
	ERESULT.TryAnotherCM,
];

/** The stored refresh token is dead; the account has to be added again. */
const AUTH_ERESULTS: ReadonlyArray<number> = [
	ERESULT.InvalidPassword,
	ERESULT.AccessDenied,
	ERESULT.Revoked,
	ERESULT.Expired,
];

export type SteamClient = Pick<
	CmClient,
	| "steamID"
	| "accountInfo"
	| "wallet"
	| "logOn"
	| "logOff"
	| "gamesPlayed"
	| "getPublicBuildId"
	| "on"
	| "once"
	| "removeListener"
>;

export type GcClient = Pick<
	Cs2Gc,
	| "haveGCSession"
	| "inventory"
	| "keychainRemoveCharges"
	| "getCasketContents"
	| "addToCasket"
	| "removeFromCasket"
	| "nameItem"
	| "removeItemName"
	| "applySticker"
	| "scrapeSticker"
	| "applyKeychain"
	| "removeKeychain"
	| "slabSticker"
	| "useItem"
	| "craft"
	| "purchaseInit"
	| "purchaseFinalize"
	| "priceSheet"
	| "requestPriceSheet"
	| "on"
	| "removeListener"
>;

export type QrSession = Pick<
	QrLogin,
	"startWithQR" | "once" | "cancelLoginAttempt" | "refreshToken" | "loginTimeout" | "steamID"
>;

export type SessionDeps = {
	user: SteamClient;
	cs2: GcClient;
	createQrSession: () => QrSession;
	/** The stored account with its refresh token, or null when it was never added. */
	account: (steamId: string) => Promise<StoredAccount | null>;
	/** Adds or updates an account; omitted fields keep their stored values. */
	saveAccount: (
		account: Partial<StoredAccount> & Pick<StoredAccount, "steamId">,
	) => Promise<unknown>;
	/** Drops an account's refresh token after Steam refused it; the account stays listed. */
	revokeToken: (steamId: string) => Promise<unknown>;
	/** Remembers which account is connected, so a browser restart resumes only that one. */
	setConnected: (steamId: string | null) => Promise<unknown>;
	emit: (event: CompanionEvent) => void;
	log: (level: LogLevel, message: string) => void;
	/** The running CS2 build (Steam's public branch build id), or null while unknown. */
	reportBuild: (build: number | null) => void;
};

function failure(code: CompanionErrorCode, message: string, uncertain = false): RuntimeResult {
	return { ok: false, error: { code, message, uncertain } };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** items_game quality `strange`, or a kill counter: the item is StatTrak. */
const isStatTrak = (item: CompanionItem) => item.quality === 9 || item.kill_eater_score_type === 0;

/**
 * The items_game recipe the game uses for these inputs: all of one rarity, consumer (1) to
 * covert (6), and all StatTrak or none. Undefined when no recipe takes them together.
 */
function tradeupRecipe(inputs: ReadonlyArray<CompanionItem>): number | undefined {
	const [first] = inputs;

	if (
		first === undefined ||
		inputs.some(
			(item) => item.rarity !== first.rarity || isStatTrak(item) !== isStatTrak(first),
		)
	)
		return undefined;

	const { tenToNext, tenToNextStatTrak, fiveCovert, fiveCovertStatTrak } =
		COMPANION_TRADEUP_RECIPES;

	if (first.rarity === 6) return (isStatTrak(first) ? fiveCovertStatTrak : fiveCovert)[0];

	return (isStatTrak(first) ? tenToNextStatTrak : tenToNext)[first.rarity - 1];
}

const casketOf = (item: CompanionItem) => item.casket_id ?? null;

/** A full unit (1,000 items) reports its first load in 40 steps. */
const CASKET_PROGRESS_EVERY = 25;

/** GC request error codes to contract codes. */
function requestFailure(error: unknown): RuntimeResult {
	const code = error instanceof Error && "code" in error ? String(error.code) : "";
	const uncertain = error instanceof Error && "uncertain" in error && error.uncertain === true;
	const message = String(error);

	const mapped: Record<string, CompanionError["code"]> = {
		TIMEOUT: CompanionErrorCode.TIMEOUT,
		NOT_CONNECTED: CompanionErrorCode.GC_UNAVAILABLE,
		DISCONNECTED: CompanionErrorCode.GC_UNAVAILABLE,
	};

	return failure(mapped[code] ?? CompanionErrorCode.INTERNAL, message, uncertain);
}

/**
 * Owns the Steam client and GC session state: one game client, for at most one account at a
 * time, started only by `account.connect`. Never calls gamesPlayed(..., true): forcing would
 * kick the user's own running CS2.
 */
export class CompanionSession {
	#state = CompanionState.LOGGED_OUT;
	/** The account the user connected, until they disconnect it. */
	#account: string | null = null;
	#qr: QrSession | null = null;
	/** Serializes connects and disconnects, so two can never start two clients. */
	#lifecycle: Promise<unknown> = Promise.resolve();
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#reconnectAttempt = 0;
	#lastMutationAt = 0;
	/** The CS2 build last reported to the background, which approves actions for it. */
	#build: number | null = null;
	/** Caskets loaded from the GC this session; SO updates keep their items current in `cs2.inventory`. */
	#loadedCaskets = new Set<string>();
	/**
	 * Caskets loading now. The GC sends their items one SO message each, thousands for a full
	 * unit; the `casket.contents` reply carries them all, so they are not sent on one by one.
	 */
	#loadingCaskets = new Set<string>();
	/** Items each loading casket holds so far, reported to the page every `CASKET_PROGRESS_EVERY`. */
	#casketArrived = new Map<string, number>();
	readonly #approvals = new ApprovalBook();
	readonly #deps: SessionDeps;

	constructor(deps: SessionDeps) {
		this.#deps = deps;
		const { user, cs2 } = deps;

		user.on("loggedOn", () => {
			this.#reconnectAttempt = 0;
			this.#setState(CompanionState.LOGGED_IN);
			user.gamesPlayed([CS2_APP_ID]);
		});

		user.on("accountInfo", (name) => {
			if (this.#account !== null) void deps.saveAccount({ steamId: this.#account, name });
			this.#emitStatus();
		});

		user.on("playingState", (blocked) => {
			if (blocked && this.#state !== CompanionState.LOGGED_OUT) {
				this.#setState(CompanionState.PLAYING_ELSEWHERE);
				// Stops the GC hello loop; the retry's gamesPlayed starts it fresh, not mid-backoff.
				user.gamesPlayed([]);
			}
		});

		user.on("disconnected", (eresult, message) => {
			deps.log("warn", `Steam disconnected: ${eresult} ${message ?? ""}`);

			if (
				this.#state === CompanionState.LOGGED_OUT ||
				this.#state === CompanionState.PLAYING_ELSEWHERE
			) {
				return;
			}

			this.#setState(CompanionState.OFFLINE);
			this.#scheduleReconnect();
		});

		user.on("error", (error) => this.#onError(error));

		cs2.on("connectedToGC", () => {
			// The welcome replaced the inventory. Not every way out of a session (the user's own
			// game taking over, a second welcome) reports a disconnect first.
			this.#loadedCaskets.clear();
			this.#setState(CompanionState.GC_CONNECTED);
			void this.#refreshBuild();
		});

		cs2.on("welcomeVersion", (version) => deps.log("info", `GC welcome version ${version}`));

		cs2.on("clientVersionUpdated", (version) => {
			deps.log("info", `GC reports a new CS2 client version ${version}`);
			// Unknown until the new build id arrives, so nothing runs against the old approval.
			this.#reportBuild(null);
			void this.#refreshBuild();
		});

		cs2.on("casketLoadEnded", (report) => {
			const answered =
				report.notifiedMs === null ? "no answer" : `answered in ${report.notifiedMs} ms`;

			deps.log(
				report.received < report.reported ? "warn" : "info",
				`storage unit load: ${report.received} of ${report.reported} items after ` +
					`${report.asks} requests, ${answered}, ended at ${report.totalMs} ms; ` +
					`${report.stale} dropped as stale, ${report.unreadable} unreadable, ` +
					`${report.unloaded} unloaded by the GC`,
			);
		});

		cs2.on("keychainRemoveChargesChanged", () => this.#emitStatus());

		cs2.on("disconnectedFromGC", (reason) => {
			deps.log("warn", `GC disconnected: ${reason}`);
			this.#loadedCaskets.clear();
			this.#reportBuild(null);

			if (this.#state === CompanionState.GC_CONNECTED)
				this.#setState(CompanionState.LOGGED_IN);
		});

		cs2.on("itemAcquired", (item) => {
			if (item.casket_id !== undefined && this.#loadingCaskets.has(item.casket_id)) {
				const loaded = (this.#casketArrived.get(item.casket_id) ?? 0) + 1;

				this.#casketArrived.set(item.casket_id, loaded);

				if (loaded % CASKET_PROGRESS_EVERY === 0) {
					this.#emit({
						v: COMPANION_PROTOCOL_VERSION,
						event: CompanionEventName.CASKET_PROGRESS,
						data: { casketId: item.casket_id, loaded },
					});
				}

				return;
			}

			this.#emit({
				v: COMPANION_PROTOCOL_VERSION,
				event: CompanionEventName.ITEM_ACQUIRED,
				data: { item: item },
			});
		});

		cs2.on("itemChanged", (before, after) =>
			this.#emit({
				v: COMPANION_PROTOCOL_VERSION,
				event: CompanionEventName.ITEM_CHANGED,
				data: { before: before, after: after },
			}),
		);

		cs2.on("itemRemoved", (item) =>
			this.#emit({
				v: COMPANION_PROTOCOL_VERSION,
				event: CompanionEventName.ITEM_REMOVED,
				data: { itemId: item.id },
			}),
		);
	}

	get state() {
		return this.#state;
	}

	status(): CompanionStatus {
		// Kicked by another session, the client has no steamID; the site still needs the account
		// to retry with.
		const steamId =
			this.#deps.user.steamID ??
			(this.#state === CompanionState.PLAYING_ELSEWHERE ? this.#account : null) ??
			undefined;

		const charges = this.#deps.cs2.keychainRemoveCharges;

		return {
			state: this.#state,
			...(steamId === undefined
				? {}
				: { persona: { steamId, name: this.#deps.user.accountInfo?.name ?? "" } }),
			...(charges === null || this.#state !== CompanionState.GC_CONNECTED
				? {}
				: { keychainRemoveCharges: charges }),
		};
	}

	/** Reads the public CS2 build from Steam (read-only PICS) and reports it; null on failure. */
	async #refreshBuild() {
		const build = await this.#deps.user.getPublicBuildId(CS2_APP_ID);
		this.#deps.log("info", `CS2 public build ${build ?? "unknown"}`);

		// A session that ended meanwhile keeps its build unknown.
		this.#reportBuild(this.#state === CompanionState.GC_CONNECTED ? build : null);
	}

	#reportBuild(build: number | null) {
		this.#build = build;
		this.#deps.reportBuild(build);
	}

	/**
	 * The approval is for the build read when the session started. Steam can publish another while
	 * it runs, so the build is read again right before a destructive command: anything but the same
	 * one refuses it, and a new one goes to the background, which asks the site about it.
	 */
	async #buildChanged(): Promise<RuntimeResult | null> {
		const build = await this.#deps.user.getPublicBuildId(CS2_APP_ID);

		if (build !== null && build === this.#build) return null;

		if (build !== null && this.#state === CompanionState.GC_CONNECTED) this.#reportBuild(build);

		return failure(
			CompanionErrorCode.ACTION_UNAVAILABLE,
			build === null
				? "Steam did not say which CS2 build is current"
				: "CS2 was updated since this session started",
		);
	}

	/** Called once the runtime loads; reconnects the account the user left connected, if any. */
	async resume(steamId: string | null) {
		if (steamId === null) return;
		const result = await this.#serial(() => this.#connect(steamId));

		if (!result.ok) this.#deps.log("warn", `resume failed: ${result.error.message}`);
	}

	/** The runtime's own copy of each item, for the confirmation page; never site-supplied. */
	describe(itemIds: ReadonlyArray<string>): Array<CompanionItem | null> {
		const byId = new Map(this.#deps.cs2.inventory.map((item) => [item.id, item]));

		return itemIds.map((id) => {
			const item = byId.get(id);

			return item ?? null;
		});
	}

	/** Holds an approval from the background until its command comes. */
	approve(approval: Approval) {
		this.#approvals.add(approval, Date.now());
	}

	/**
	 * Runs one command. The last check before Steam: a destructive one needs the unused approval
	 * `token` names, minted for exactly this request by the user's click.
	 */
	async handle(request: CompanionRequest, token?: string): Promise<RuntimeResult> {
		if (COMPANION_COMMANDS[request.cmd].destructive) {
			const refused = this.#approvals.use(request, token, Date.now());

			if (refused !== null) {
				this.#deps.log("warn", `${request.cmd} refused before Steam: ${refused}`);

				// The site shows this code's message as it is.
				return failure(
					CompanionErrorCode.INVALID_ARGS,
					`Not sent to Steam: ${refused}. Try again.`,
				);
			}
		}

		try {
			if (COMPANION_COMMANDS[request.cmd].destructive) {
				const stopped = this.#gcPrecondition() ?? (await this.#buildChanged());

				if (stopped !== null) return stopped;
			}

			switch (request.cmd) {
				case CompanionCommand.STATUS:
					return { ok: true, result: this.status() };
				case CompanionCommand.ACCOUNT_ADD:
					return await this.#addQr();
				case CompanionCommand.ACCOUNT_CONNECT: {
					const { steamId } = request.args;

					return await this.#serial(() => this.#connect(steamId));
				}

				case CompanionCommand.ACCOUNT_DISCONNECT:
					await this.#serial(() => this.#disconnect());

					return { ok: true, result: null };

				case CompanionCommand.INVENTORY_GET: {
					const blocked = this.#gcPrecondition();

					if (blocked !== null) return blocked;

					return {
						ok: true,
						// Loaded units' items go out with `casket.contents`; the site drops them here.
						result: {
							items: this.#deps.cs2.inventory.filter(
								(item) => item.casket_id === undefined,
							),
						},
					};
				}

				case CompanionCommand.CASKET_CONTENTS: {
					const blocked = this.#gcPrecondition();

					if (blocked !== null) return blocked;
					const items = await this.#casketContents(request.args.casketId);

					return { ok: true, result: { items } };
				}

				case CompanionCommand.CASKET_MOVE:
					return this.#gcPrecondition() ?? (await this.#moveItems(request.args));
				case CompanionCommand.CASKET_RENAME:
					return this.#gcPrecondition() ?? (await this.#renameCasket(request.args));
				case CompanionCommand.ITEM_RENAME:
					return this.#gcPrecondition() ?? (await this.#nameTag(request.args));
				case CompanionCommand.ITEM_REMOVE_NAME:
					return this.#gcPrecondition() ?? (await this.#removeName(request.args));
				case CompanionCommand.STICKER_APPLY:
					return this.#gcPrecondition() ?? (await this.#applySticker(request.args));
				case CompanionCommand.STICKER_SCRAPE:
					return this.#gcPrecondition() ?? (await this.#scrapeSticker(request.args));
				case CompanionCommand.STICKER_SLAB:
					return this.#gcPrecondition() ?? (await this.#slab(request.args));
				case CompanionCommand.STICKER_UNSLAB:
					return this.#gcPrecondition() ?? (await this.#unslab(request.args));
				case CompanionCommand.KEYCHAIN_APPLY:
					return this.#gcPrecondition() ?? (await this.#applyKeychain(request.args));
				case CompanionCommand.KEYCHAIN_REMOVE:
					return this.#gcPrecondition() ?? (await this.#removeKeychain(request.args));
				case CompanionCommand.CRAFT_TRADEUP:
					return this.#gcPrecondition() ?? (await this.#tradeUp(request.args));
				case CompanionCommand.STORE_CATALOG:
					return this.#gcPrecondition() ?? (await this.#catalog());
				case CompanionCommand.STORE_PURCHASE:
					return this.#gcPrecondition() ?? (await this.#purchase(request.args));
				case CompanionCommand.STORE_PURCHASE_FINALIZE:
					return this.#gcPrecondition() ?? (await this.#finalizePurchase(request.args));
				default:
					// The service worker rejects other mutations before they reach the runtime.
					return failure(
						CompanionErrorCode.INTERNAL,
						`${request.cmd} is not implemented`,
					);
			}
		} catch (error) {
			return requestFailure(error);
		}
	}

	#casket(casketId: string): CompanionItem | undefined {
		return this.#deps.cs2.inventory.find(
			(item) => item.id === casketId && item.def_index === COMPANION_STORAGE_UNIT_DEF_INDEX,
		);
	}

	/**
	 * Loads a casket from the GC once per GC session, as its count briefly differs from its items
	 * mid-move. One that came back short is not marked loaded: the page compares the items with the
	 * unit's count, and its next request asks the GC again.
	 */
	async #casketContents(casketId: string): Promise<ReadonlyArray<CompanionItem>> {
		const { cs2 } = this.#deps;

		// An empty casket resolves without the GC; items stored later are already in the inventory.
		if (!this.#loadedCaskets.has(casketId)) {
			this.#loadingCaskets.add(casketId);
			// Items moved in this session are already here; the GC sends only the rest.
			this.#casketArrived.set(
				casketId,
				cs2.inventory.filter((item) => casketOf(item) === casketId).length,
			);

			try {
				const { length } = await cs2.getCasketContents(casketId);

				if (length >= (this.#casket(casketId)?.casket_contained_item_count ?? 0))
					this.#loadedCaskets.add(casketId);
			} finally {
				this.#loadingCaskets.delete(casketId);
				this.#casketArrived.delete(casketId);
			}
		}

		return cs2.inventory.filter((item) => casketOf(item) === casketId);
	}

	/** Spaces GC mutation sends so the account never exceeds the per-second rate. */
	async #pace() {
		const wait = this.#lastMutationAt + MUTATION_SPACING_MS - Date.now();

		if (wait > 0) await sleep(wait);
		this.#lastMutationAt = Date.now();
	}

	/**
	 * Resolves true once `done` accepts the item's next change, acquisition or removal (null),
	 * or false after `timeoutMs`. Listen before sending so a fast GC reply is not missed.
	 */
	#awaitItem(id: string, done: (item: CompanionItem | null) => boolean): Promise<boolean> {
		const { cs2 } = this.#deps;

		return new Promise((resolve) => {
			const finish = (value: boolean) => {
				clearTimeout(timer);
				cs2.removeListener("itemChanged", onChanged);
				cs2.removeListener("itemAcquired", onAcquired);
				cs2.removeListener("itemRemoved", onRemoved);
				resolve(value);
			};

			const check = (item: CompanionItem | null) => {
				if (done(item)) finish(true);
			};

			const onChanged = (_before: CompanionItem, after: CompanionItem) => {
				if (after.id === id) check(after);
			};

			const onAcquired = (item: CompanionItem) => {
				if (item.id === id) check(item);
			};

			const onRemoved = (item: CompanionItem) => {
				if (item.id === id) check(null);
			};

			const timer = setTimeout(() => finish(false), COMPANION_CASKET_ITEM_TIMEOUT_MS);

			cs2.on("itemChanged", onChanged);
			cs2.on("itemAcquired", onAcquired);
			cs2.on("itemRemoved", onRemoved);
		});
	}

	/** Moves items one at a time, each confirmed by the GC before the next is sent. Never retries. */
	async #moveItems({
		casketId,
		itemIds,
		direction,
	}: {
		casketId: string;
		itemIds: ReadonlyArray<string>;
		direction: CompanionCasketDirection;
	}): Promise<RuntimeResult> {
		const { cs2 } = this.#deps;
		const casket = this.#casket(casketId);

		if (casket === undefined) {
			return failure(CompanionErrorCode.INVALID_ARGS, `No storage unit ${casketId} here`);
		}

		const into = direction === CompanionCasketDirection.IN;

		// Retrieving needs the unit's contents in the GC inventory to validate against.
		if (!into) await this.#casketContents(casketId);
		const byId = new Map(cs2.inventory.map((item) => [item.id, item]));

		for (const id of itemIds) {
			const item = byId.get(id);

			if (item === undefined) {
				return failure(
					CompanionErrorCode.INVALID_ARGS,
					`Item ${id} is not in this inventory`,
				);
			}

			const location = casketOf(item);

			if (into && location === casketId) {
				return failure(
					CompanionErrorCode.INVALID_ARGS,
					`Item ${id} is already in ${casketId}`,
				);
			}

			if (
				into &&
				(location !== null || item.def_index === COMPANION_STORAGE_UNIT_DEF_INDEX)
			) {
				return failure(CompanionErrorCode.INVALID_ARGS, `Item ${id} cannot be stored`);
			}

			if (!into && location !== casketId) {
				return failure(CompanionErrorCode.INVALID_ARGS, `Item ${id} is not in ${casketId}`);
			}
		}

		const contained = casket.casket_contained_item_count ?? 0;

		if (into && contained + itemIds.length > COMPANION_CASKET_CAPACITY) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`Storage unit holds ${contained}; ${itemIds.length} more exceeds ${COMPANION_CASKET_CAPACITY}`,
			);
		}

		const moved: Array<string> = [];

		for (const id of itemIds) {
			await this.#pace();

			const landed = this.#awaitItem(
				id,
				(item) => item === null || casketOf(item) === (into ? casketId : null),
			);

			if (into) cs2.addToCasket(casketId, id);
			else cs2.removeFromCasket(casketId, id);

			if (!(await landed)) {
				return {
					ok: false,
					error: {
						code: CompanionErrorCode.TIMEOUT,
						message: `No GC confirmation for item ${id}; the batch stopped`,
						uncertain: true,
						completedItemIds: moved,
					},
				};
			}

			moved.push(id);
		}

		return { ok: true, result: { itemIds: moved } };
	}

	async #renameCasket({
		casketId,
		name,
	}: {
		casketId: string;
		name: string;
	}): Promise<RuntimeResult> {
		if (this.#casket(casketId) === undefined) {
			return failure(CompanionErrorCode.INVALID_ARGS, `No storage unit ${casketId} here`);
		}

		const { cs2 } = this.#deps;
		await this.#pace();

		// A first name gives the unit a new id; a rename keeps it. Both are notified.
		const id = await this.#sendAndAwait(
			ItemNotification.NameItem,
			COMPANION_STORAGE_UNIT_DEF_INDEX,
			() => cs2.nameItem(NO_NAME_TAG, casketId, name),
		);

		if (id === false)
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");

		return id !== null && cs2.inventory.find((item) => item.id === id)?.custom_name === name
			? { ok: true, result: null }
			: failure(CompanionErrorCode.TIMEOUT, "No GC confirmation for the rename", true);
	}

	/** A loose item (not in a storage unit). */
	#loose(id: string) {
		return this.#deps.cs2.inventory.find(
			(item) => item.id === id && item.casket_id === undefined,
		);
	}

	/**
	 * Listens for the GC's customization notification `request`, then sends. Resolves the id it
	 * names for an item of `defIndex` (actions give the item a new id), null after the timeout, or
	 * false when nothing reached Steam.
	 */
	#sendAndAwait(request: number, defIndex: number, send: () => boolean) {
		const { cs2 } = this.#deps;

		return new Promise<string | null | false>((resolve) => {
			const finish = (id: string | null | false) => {
				clearTimeout(timer);
				cs2.removeListener("itemCustomizationNotification", listener);
				resolve(id);
			};

			const listener = (ids: ReadonlyArray<string>, type: number) => {
				if (type !== request) return;

				const id = ids.find((candidate) =>
					cs2.inventory.some(
						(item) => item.id === candidate && item.def_index === defIndex,
					),
				);

				if (id !== undefined) finish(id);
			};

			const timer = setTimeout(() => finish(null), COMPANION_CASKET_ITEM_TIMEOUT_MS);
			cs2.on("itemCustomizationNotification", listener);

			if (!send()) finish(false);
		});
	}

	/** Emits `item.actionMismatch` when Steam's result differs from what was confirmed. */
	#check(confirmed: ConfirmedAction, observed: ObservedOutcome) {
		const result = checkItemAction(confirmed, observed);

		if (!result.match) {
			this.#emit({
				v: COMPANION_PROTOCOL_VERSION,
				event: CompanionEventName.ITEM_ACTION_MISMATCH,
				data: { cmd: confirmed.cmd, detail: result.detail },
			});
		}
	}

	/**
	 * Sends one item action, resolves the new id of the item it leaves (of `result`'s def; the
	 * target itself for most actions) and checks it. Never retries.
	 */
	async #act(
		confirmed: Exclude<ConfirmedAction, { cmd: CompanionCommand.CRAFT_TRADEUP }>,
		notification: number,
		result: Pick<CompanionItem, "def_index">,
		send: () => boolean,
	): Promise<RuntimeResult> {
		await this.#pace();
		const id = await this.#sendAndAwait(notification, result.def_index, send);

		if (id === false)
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");

		if (id === null) {
			return failure(
				CompanionErrorCode.TIMEOUT,
				`No GC confirmation for ${confirmed.cmd}`,
				true,
			);
		}

		return this.#done(confirmed, id);
	}

	#done(confirmed: ConfirmedAction, itemId: string): RuntimeResult {
		this.#check(confirmed, {
			item: this.#deps.cs2.inventory.find((item) => item.id === itemId) ?? null,
		});

		return { ok: true, result: { itemId } };
	}

	async #nameTag({
		nameTagId,
		itemId,
		name,
	}: Args<CompanionCommand.ITEM_RENAME>): Promise<RuntimeResult> {
		const tag = this.#loose(nameTagId);
		const target = this.#loose(itemId);

		if (tag?.def_index !== DEFINDEX_NAME_TAG || target === undefined) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Name tag or item not in this inventory",
			);
		}

		if (target.def_index === COMPANION_STORAGE_UNIT_DEF_INDEX) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Storage units are renamed with casket.rename",
			);
		}

		return this.#act(
			{ cmd: CompanionCommand.ITEM_RENAME, name },
			ItemNotification.NameItem,
			target,
			() => this.#deps.cs2.nameItem(tag.id, target.id, name),
		);
	}

	async #removeName({ itemId }: Args<CompanionCommand.ITEM_REMOVE_NAME>): Promise<RuntimeResult> {
		const target = this.#loose(itemId);

		if (
			target?.custom_name === undefined ||
			target.def_index === COMPANION_STORAGE_UNIT_DEF_INDEX
		) {
			return failure(CompanionErrorCode.INVALID_ARGS, `Item ${itemId} has no name tag here`);
		}

		return this.#act(
			{ cmd: CompanionCommand.ITEM_REMOVE_NAME },
			ItemNotification.RemoveItemName,
			target,
			() => this.#deps.cs2.removeItemName(target.id),
		);
	}

	async #applySticker(args: Args<CompanionCommand.STICKER_APPLY>): Promise<RuntimeResult> {
		const sticker = this.#loose(args.stickerItemId);
		const stickerId = sticker?.stickers[0]?.sticker_id;
		const target = this.#loose(args.itemId);

		// A weapon carries stickers too; only a sticker item may be used up.
		if (
			sticker?.def_index !== DEFINDEX_STICKER ||
			stickerId === undefined ||
			target === undefined
		) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Sticker or item not in this inventory",
			);
		}

		// The game never sends a scale; its field is not on any captured message.
		if (args.scale !== undefined) {
			return failure(CompanionErrorCode.INVALID_ARGS, "Sticker scale is not supported");
		}

		// ponytail: the capture shows the GC filling the next storage slot on an item without gaps.
		// Which slot it fills after a removal left a gap is unconfirmed, so that case is refused.
		const storage = target.stickers.map((entry) => entry.storage_slot);

		if (storage.some((slot, index) => slot !== index) || args.slot !== storage.length) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`The sticker would go in storage slot ${storage.length}; only gapless items are supported`,
			);
		}

		return this.#act(
			{
				cmd: CompanionCommand.STICKER_APPLY,
				stickerId,
				slot: args.anchor,
				offsetX: args.offsetX,
				offsetY: args.offsetY,
				rotation: args.rotation,
			},
			ItemNotification.ApplySticker,
			target,
			() =>
				this.#deps.cs2.applySticker(
					sticker.id,
					target.id,
					args.anchor,
					args.rotation,
					args.offsetX,
					args.offsetY,
				),
		);
	}

	async #scrapeSticker(args: Args<CompanionCommand.STICKER_SCRAPE>): Promise<RuntimeResult> {
		const { cs2 } = this.#deps;
		const target = this.#loose(args.itemId);

		const onAnchor = target?.stickers.filter((entry) => entry.slot === args.slot) ?? [];
		const sticker = onAnchor.length === 1 ? onAnchor[0] : undefined;
		const storageSlot = sticker?.storage_slot;

		if (target === undefined || sticker === undefined || storageSlot === undefined) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`No single sticker on anchor ${args.slot} here`,
			);
		}

		if ("removeCompletely" in args) {
			return this.#act(
				{
					cmd: CompanionCommand.STICKER_SCRAPE,
					stickerId: sticker.sticker_id,
					slot: args.slot,
					targetWear: null,
				},
				ItemNotification.RemoveSticker,
				target,
				() => cs2.scrapeSticker(target.id, storageSlot, sticker.wear, null),
			);
		}

		// The game's scrape slider has whole-percent steps, only goes up, and removes at the end.
		const percent = Math.round(args.targetWear * 100);

		if (
			Math.abs(args.targetWear * 100 - percent) > 1e-9 ||
			percent >= 100 ||
			percent <= (sticker.wear ?? 0) * 100
		) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Scrape to a whole percent above the current wear and below 100%",
			);
		}

		const targetWear = percent / 100;
		await this.#pace();
		// A partial scrape keeps the item's id: only an update follows.
		const changed = this.#awaitItem(target.id, (item) => item !== null);

		if (!cs2.scrapeSticker(target.id, storageSlot, sticker.wear, targetWear)) {
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");
		}

		if (!(await changed)) {
			return failure(
				CompanionErrorCode.TIMEOUT,
				"No GC confirmation for sticker.scrape",
				true,
			);
		}

		return this.#done(
			{
				cmd: CompanionCommand.STICKER_SCRAPE,
				stickerId: sticker.sticker_id,
				slot: args.slot,
				targetWear,
			},
			target.id,
		);
	}

	async #slab({
		stickerItemId,
		slabItemId,
	}: Args<CompanionCommand.STICKER_SLAB>): Promise<RuntimeResult> {
		const sticker = this.#loose(stickerItemId);

		const stickerId =
			sticker?.def_index === DEFINDEX_STICKER ? sticker.stickers[0]?.sticker_id : undefined;

		const slab = this.#loose(slabItemId);

		if (stickerId === undefined || slab?.def_index !== DEFINDEX_STICKER_SLAB) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"Sticker or empty Sticker Slab not in this inventory",
			);
		}

		return this.#act(
			{ cmd: CompanionCommand.STICKER_SLAB, stickerId },
			ItemNotification.EncapsulateSticker,
			{ def_index: DEFINDEX_CHARM },
			() => this.#deps.cs2.slabSticker(stickerItemId, slabItemId),
		);
	}

	async #unslab({ slabItemId }: Args<CompanionCommand.STICKER_UNSLAB>): Promise<RuntimeResult> {
		const charm = this.#loose(slabItemId);
		const stickerId = charm === undefined ? undefined : slabStickerId(charm);

		if (charm?.def_index !== DEFINDEX_CHARM || stickerId === undefined) {
			return failure(CompanionErrorCode.INVALID_ARGS, "Slab charm not in this inventory");
		}

		// The game sends the charm detach message for this; it spends no charge.
		return this.#act(
			{ cmd: CompanionCommand.STICKER_UNSLAB, stickerId },
			ItemNotification.ExtractSticker,
			{ def_index: DEFINDEX_STICKER },
			() => this.#deps.cs2.removeKeychain(slabItemId),
		);
	}

	async #applyKeychain(args: Args<CompanionCommand.KEYCHAIN_APPLY>): Promise<RuntimeResult> {
		const charm = this.#loose(args.keychainItemId);
		const keychainId = charm?.keychains[0]?.sticker_id;
		const target = this.#loose(args.itemId);

		// A weapon carries a charm too; only a charm item may be used up.
		if (
			charm?.def_index !== DEFINDEX_CHARM ||
			keychainId === undefined ||
			target === undefined
		) {
			return failure(CompanionErrorCode.INVALID_ARGS, "Charm or item not in this inventory");
		}

		if (target.keychains.length > 0) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`Item ${target.id} already has a charm`,
			);
		}

		const { offsetX, offsetY, offsetZ } = args;

		return this.#act(
			{ cmd: CompanionCommand.KEYCHAIN_APPLY, keychainId, offsetX, offsetY, offsetZ },
			ItemNotification.ApplyKeychain,
			target,
			() => this.#deps.cs2.applyKeychain(charm.id, target.id, offsetX, offsetY, offsetZ),
		);
	}

	/** With no charges left the game first opens a Charm Detachment Pack, as the user chose one. */
	async #removeKeychain(args: Args<CompanionCommand.KEYCHAIN_REMOVE>): Promise<RuntimeResult> {
		const { cs2 } = this.#deps;
		const target = this.#loose(args.itemId);
		const charges = cs2.keychainRemoveCharges ?? 0;

		if (target === undefined || target.keychains.length === 0) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`Item ${args.itemId} has no charm here`,
			);
		}

		if (charges > 0 && args.packItemId !== undefined) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`${charges} Charm Detachments left; no pack needed`,
			);
		}

		if (charges === 0) {
			const pack = args.packItemId === undefined ? undefined : this.#loose(args.packItemId);

			if (pack?.def_index !== DEFINDEX_KEYCHAIN_PACK) {
				return failure(
					CompanionErrorCode.INVALID_ARGS,
					"No Charm Detachments left and no pack to open",
				);
			}

			await this.#pace();
			const charged = this.#awaitCharges();

			if (!cs2.useItem(pack.id)) {
				return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");
			}

			if (!(await charged)) {
				return failure(
					CompanionErrorCode.TIMEOUT,
					"No GC confirmation for the Charm Detachment Pack",
					true,
				);
			}
		}

		return this.#act(
			{ cmd: CompanionCommand.KEYCHAIN_REMOVE },
			ItemNotification.RemoveKeychain,
			target,
			() => cs2.removeKeychain(target.id),
		);
	}

	/** True once the account has charm detachments, false after the timeout. */
	#awaitCharges() {
		const { cs2 } = this.#deps;

		return new Promise<boolean>((resolve) => {
			const finish = (value: boolean) => {
				clearTimeout(timer);
				cs2.removeListener("keychainRemoveChargesChanged", listener);
				resolve(value);
			};

			const listener = (charges: number) => {
				if (charges > 0) finish(true);
			};

			const timer = setTimeout(() => finish(false), COMPANION_CASKET_ITEM_TIMEOUT_MS);
			cs2.on("keychainRemoveChargesChanged", listener);
		});
	}

	async #tradeUp({
		recipe,
		itemIds,
	}: Args<CompanionCommand.CRAFT_TRADEUP>): Promise<RuntimeResult> {
		const { cs2 } = this.#deps;
		const inputs = itemIds.flatMap((id) => this.#loose(id) ?? []);

		if (inputs.length !== itemIds.length) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				"A trade-up input is not in this inventory",
			);
		}

		// The game picks the recipe from the inputs, so it never sends another one for them.
		if (tradeupRecipe(inputs) !== recipe) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`Recipe ${recipe} does not take these items together`,
			);
		}

		await this.#pace();

		const answer = await new Promise<
			{ recipe: number; ids: ReadonlyArray<string> } | null | false
		>((resolve) => {
			const finish = (
				value: { recipe: number; ids: ReadonlyArray<string> } | null | false,
			) => {
				clearTimeout(timer);
				cs2.removeListener("craftResponse", listener);
				resolve(value);
			};

			const listener = (answered: number, ids: ReadonlyArray<string>) =>
				finish({ recipe: answered, ids });

			const timer = setTimeout(() => finish(null), COMPANION_CASKET_ITEM_TIMEOUT_MS);
			cs2.on("craftResponse", listener);

			if (!cs2.craft(recipe, itemIds)) finish(false);
		});

		if (answer === false)
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");

		if (answer === null) {
			return failure(
				CompanionErrorCode.TIMEOUT,
				"No GC confirmation for craft.tradeup",
				true,
			);
		}

		const confirmed: ConfirmedAction = {
			cmd: CompanionCommand.CRAFT_TRADEUP,
			recipe,
			inputs,
		};

		const remainingInputIds = itemIds.filter((id) =>
			cs2.inventory.some((item) => item.id === id),
		);

		const anyTaken = remainingInputIds.length < itemIds.length;

		// The GC destroys the inputs before it answers, so a reply without the captured success
		// layout or with every input still here is a refusal. A refusal that took inputs anyway
		// is also a mismatch.
		if (answer.recipe !== recipe || !anyTaken) {
			if (anyTaken) this.#check(confirmed, { remainingInputIds, created: [] });

			return failure(CompanionErrorCode.INVALID_ARGS, "The GC refused the trade up");
		}

		this.#check(confirmed, {
			remainingInputIds,
			created: cs2.inventory.filter((item) => answer.ids.includes(item.id)),
		});

		return { ok: true, result: { itemIds: answer.ids } };
	}

	/** Purchase mismatches all switch off `store.purchase`, so no new order starts. */
	#purchaseMismatch(detail: string) {
		this.#emit({
			v: COMPANION_PROTOCOL_VERSION,
			event: CompanionEventName.ITEM_ACTION_MISMATCH,
			data: { cmd: CompanionCommand.STORE_PURCHASE, detail },
		});
	}

	/** The GC's price sheet: the one from this session's welcome, else asked for again. */
	#priceSheet(): Promise<PriceSheet | null> {
		const { cs2 } = this.#deps;

		if (cs2.priceSheet !== null) return Promise.resolve(cs2.priceSheet);

		return new Promise((resolve) => {
			const finish = (sheet: PriceSheet | null) => {
				clearTimeout(timer);
				cs2.removeListener("priceSheet", finish);
				resolve(sheet);
			};

			const timer = setTimeout(() => finish(null), COMPANION_CASKET_ITEM_TIMEOUT_MS);
			cs2.on("priceSheet", finish);

			if (!cs2.requestPriceSheet()) finish(null);
		});
	}

	/** The store's entries priced in the wallet currency. Sends only the read-only sheet request. */
	async #catalog(): Promise<RuntimeResult> {
		const wallet = this.#deps.user.wallet;

		if (wallet === null)
			return failure(
				CompanionErrorCode.ACTION_UNAVAILABLE,
				"Steam has not reported this account's wallet yet",
			);

		const sheet = await this.#priceSheet();

		if (sheet === null)
			return failure(CompanionErrorCode.TIMEOUT, "The GC sent no store price sheet");

		const catalog = storeCatalog(sheet, wallet.currency);

		return catalog === null
			? failure(
					CompanionErrorCode.ACTION_UNAVAILABLE,
					`No store prices for wallet currency ${wallet.currency}`,
				)
			: { ok: true, result: catalog };
	}

	/**
	 * Opens a store order for `quantity` at the price sheet's price for the wallet currency and
	 * returns Steam's figures for it. Nothing is charged here: the user authorizes on Steam's page,
	 * then finalizes.
	 */
	async #purchase({
		defIndex,
		quantity,
	}: Args<CompanionCommand.STORE_PURCHASE>): Promise<RuntimeResult> {
		const { user, cs2, log } = this.#deps;
		const wallet = user.wallet;

		// One line per stage, so a stalled order shows where it stopped. Ids and counts only.
		log("info", `store.purchase: item ${defIndex} ×${quantity} requested`);

		if (wallet === null)
			return failure(
				CompanionErrorCode.ACTION_UNAVAILABLE,
				"Steam has not reported this account's wallet yet",
			);

		const sheet = await this.#priceSheet();

		log("info", `store.purchase: price sheet ${sheet === null ? "missing" : "ready"}`);

		const entry =
			sheet === null
				? undefined
				: storeCatalog(sheet, wallet.currency)?.entries.find(
						(candidate) => candidate.defIndex === defIndex,
					);

		if (entry === undefined) {
			return failure(
				CompanionErrorCode.ACTION_UNAVAILABLE,
				sheet === null
					? "The GC sent no store price sheet"
					: `The store does not sell ${defIndex} in wallet currency ${wallet.currency}`,
			);
		}

		if (quantity > entry.maxQuantity)
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`The store sells at most ${entry.maxQuantity} of ${defIndex} per order`,
			);

		// As the game sends it: one line item with the quantity and the total for all of them.
		const price = entry.price * quantity;

		await this.#pace();

		// Steam's authorization request arrived before the GC's answer in the capture, so both are kept.
		const answer = await new Promise<
			| { order: string; auth: MicroTxnAuthRequest | null; unreadable: boolean }
			| { refused: number }
			| null
			| false
		>((resolve) => {
			const auths: Array<MicroTxnAuthRequest | null> = [];
			let order: string | null = null;

			const finish = (value: Parameters<typeof resolve>[0]) => {
				clearTimeout(timer);
				cs2.removeListener("storePurchaseInit", onInit);
				user.removeListener("microTxnAuthRequest", onAuth);
				resolve(value);
			};

			const settle = () => {
				const auth = auths.find((entry) => entry?.orderId === order);

				if (order !== null && auth !== undefined)
					finish({ order, auth, unreadable: false });
			};

			const onInit = (result: number, orderId: string) => {
				log("info", `store.purchase: GC answered (result ${result})`);

				if (result !== 1 || orderId === "0") return finish({ refused: result });
				order = orderId;
				settle();
			};

			const onAuth = (auth: MicroTxnAuthRequest | null) => {
				log(
					"info",
					`store.purchase: Steam authorization request received${auth === null ? " (unreadable)" : ""}`,
				);
				auths.push(auth);
				settle();
			};

			const timer = setTimeout(() => {
				log(
					"warn",
					`store.purchase: no ${order === null ? "GC answer" : "Steam authorization request"} in ${COMPANION_CASKET_ITEM_TIMEOUT_MS} ms`,
				);
				finish(
					order === null ? null : { order, auth: null, unreadable: auths.includes(null) },
				);
			}, COMPANION_CASKET_ITEM_TIMEOUT_MS);

			cs2.on("storePurchaseInit", onInit);
			user.on("microTxnAuthRequest", onAuth);

			if (cs2.purchaseInit(defIndex, quantity, price))
				log("info", "store.purchase: order sent to the GC");
			else finish(false);
		});

		if (answer === false)
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");

		// An order may exist, but nothing is charged until the user authorizes it on Steam.
		if (answer === null)
			return failure(CompanionErrorCode.TIMEOUT, "No GC answer to the store order", true);

		if ("refused" in answer) {
			return failure(
				CompanionErrorCode.PURCHASE_REFUSED,
				`The GC refused the store order (result ${answer.refused})`,
			);
		}

		const { auth } = answer;
		const currency = auth === null ? undefined : CURRENCY_CODES[auth.currency];

		if (
			auth === null ||
			auth.appId !== 730 ||
			currency === undefined ||
			auth.descriptions.length !== 1 ||
			auth.quantity !== quantity
		) {
			this.#purchaseMismatch(
				auth === null
					? answer.unreadable
						? "purchase.auth_unreadable"
						: "purchase.no_auth_request"
					: auth.appId !== 730
						? "purchase.app_id"
						: currency === undefined
							? "purchase.currency"
							: auth.descriptions.length !== 1
								? "purchase.line_items"
								: "purchase.quantity",
			);

			return failure(
				CompanionErrorCode.INTERNAL,
				"Steam's purchase request was not as expected",
			);
		}

		// Steam's total is what it charges and shows on its page; a difference means the sheet changed.
		if (auth.currency !== wallet.currency || auth.total !== price)
			log(
				"warn",
				`store price sheet differs from Steam: sent ${price} in ${wallet.currency}, Steam ${auth.total} in ${auth.currency}`,
			);

		log("info", "store.purchase: order opened; Steam's page authorizes it");

		return {
			ok: true,
			result: {
				orderId: auth.orderId,
				transId: auth.transId,
				description: auth.descriptions[0] ?? "",
				quantity: auth.quantity,
				total: auth.total,
				currency,
				...(auth.wallet?.currency === auth.currency
					? { walletBalance: auth.wallet.balance }
					: {}),
			},
		};
	}

	/**
	 * Completes an order. Anything but GC result 1 is "not purchased": cancelled on Steam's page,
	 * or not authorized yet, which a later call can still complete. Never retried here.
	 */
	async #finalizePurchase({
		orderId,
		defIndex,
		quantity,
	}: Args<CompanionCommand.STORE_PURCHASE_FINALIZE>): Promise<RuntimeResult> {
		const { cs2, log } = this.#deps;
		const acquired: Array<CompanionItem> = [];

		log("info", `store.finalize: item ${defIndex} ×${quantity} requested`);
		// A coupon (capsule, sticker, music kit) creates another item than the one bought.
		const grants = storeGrant(defIndex);

		await this.#pace();

		const answer = await new Promise<
			{ result: number; ids: ReadonlyArray<string> } | null | false
		>((resolve) => {
			const finish = (
				value: { result: number; ids: ReadonlyArray<string> } | null | false,
			) => {
				clearTimeout(timer);
				cs2.removeListener("storePurchaseFinalize", onFinalize);
				cs2.removeListener("itemAcquired", onItem);
				resolve(value);
			};

			const onFinalize = (result: number, ids: ReadonlyArray<string>) => {
				log("info", `store.finalize: GC answered (result ${result}, ${ids.length} items)`);
				finish({ result, ids });
			};

			const onItem = (item: CompanionItem) => void acquired.push(item);

			const timer = setTimeout(() => {
				log(
					"warn",
					`store.finalize: no GC answer in ${COMPANION_CASKET_ITEM_TIMEOUT_MS} ms`,
				);
				finish(null);
			}, COMPANION_CASKET_ITEM_TIMEOUT_MS);

			cs2.on("storePurchaseFinalize", onFinalize);
			cs2.on("itemAcquired", onItem);

			if (cs2.purchaseFinalize(orderId)) log("info", "store.finalize: sent to the GC");
			else finish(false);
		});

		if (answer === false)
			return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");

		if (answer === null) {
			return failure(
				CompanionErrorCode.TIMEOUT,
				"No GC answer to the purchase; check the inventory before trying again",
				true,
			);
		}

		if (answer.result !== 1)
			return { ok: true, result: { purchased: false, result: answer.result } };

		// The GC creates the items before it answers; a multi-item purchase answered with no ids.
		const itemIds =
			answer.ids.length > 0
				? [...new Set(answer.ids)]
				: acquired.flatMap((item) => (item.def_index === grants ? [item.id] : []));

		if (itemIds.length === 0) {
			this.#purchaseMismatch("purchase.no_item");

			return failure(
				CompanionErrorCode.INTERNAL,
				"Steam reported a purchase but no item",
				true,
			);
		}

		const items = itemIds.map((id) => cs2.inventory.find((entry) => entry.id === id));

		if (items.includes(undefined)) this.#purchaseMismatch("purchase.item_missing");
		else if (items.some((item) => item?.def_index !== grants))
			this.#purchaseMismatch("purchase.def_index");
		else if (itemIds.length !== quantity) this.#purchaseMismatch("purchase.item_count");

		return { ok: true, result: { purchased: true, itemIds } };
	}

	#gcPrecondition(): RuntimeResult | null {
		switch (this.#state) {
			case CompanionState.GC_CONNECTED:
				return null;
			case CompanionState.PLAYING_ELSEWHERE:
				return failure(
					CompanionErrorCode.PLAYING_ELSEWHERE,
					"CS2 is running elsewhere on this account",
				);
			case CompanionState.LOGGED_OUT:
				return failure(CompanionErrorCode.NOT_LOGGED_IN, "Not logged in to Steam");
			case CompanionState.LOGGED_IN:
				return failure(CompanionErrorCode.GC_UNAVAILABLE, "Not connected to the CS2 GC");
			default:
				return failure(CompanionErrorCode.NOT_CONNECTED, "Not connected to Steam");
		}
	}

	#serial<T>(run: () => Promise<T>): Promise<T> {
		const next = this.#lifecycle.then(run);
		this.#lifecycle = next.catch(() => {});

		return next;
	}

	/**
	 * Connects one stored account. Any other account's client logs off first, so only one game
	 * client ever runs. An explicit call is also the only retry after playing_elsewhere.
	 */
	async #connect(steamId: string): Promise<RuntimeResult> {
		this.#cancelReconnect();
		const { user } = this.#deps;

		if (this.#account === steamId && user.steamID !== null) {
			if (this.#state === CompanionState.PLAYING_ELSEWHERE) {
				this.#setState(CompanionState.LOGGED_IN);
				user.gamesPlayed([CS2_APP_ID]);
			}

			return { ok: true, result: null };
		}

		const account = await this.#deps.account(steamId);

		if (account === null) {
			return failure(
				CompanionErrorCode.INVALID_ARGS,
				`No account ${steamId} in the extension`,
			);
		}

		await this.#disconnect();
		this.#account = steamId;
		await this.#deps.setConnected(steamId);
		const started = await this.#logOn(account);

		if (!started.ok) await this.#disconnect();

		return started;
	}

	async #logOn(account: StoredAccount): Promise<RuntimeResult> {
		this.#setState(CompanionState.CONNECTING);

		if (account.refreshToken === undefined) {
			return failure(CompanionErrorCode.NOT_LOGGED_IN, "Add this account again");
		}

		this.#deps.user.logOn({ refreshToken: account.refreshToken });

		return { ok: true, result: null };
	}

	/** Stops the game client. Resolves once the client has let go, so a new logOn cannot clash. */
	async #disconnect() {
		this.#cancelReconnect();
		const idle = this.#account === null && this.#state === CompanionState.LOGGED_OUT;
		this.#account = null;
		// Set first so the disconnected event that logOff emits is not treated as a drop.
		this.#setState(CompanionState.LOGGED_OUT);
		await this.#deps.setConnected(null);
		const { user } = this.#deps;

		if (idle) return;

		// Not yet logged on: logOff still abandons a connection attempt in progress.
		if (user.steamID === null) {
			user.logOff();

			return;
		}

		const gone = new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, LOGOFF_TIMEOUT_MS);

			user.once("disconnected", () => {
				clearTimeout(timer);
				resolve();
			});
		});

		user.logOff();
		await gone;
	}

	/** Adds an account by QR sign-in without connecting it; its name is saved on first connect. */
	async #addQr(): Promise<RuntimeResult> {
		this.#qr?.cancelLoginAttempt();
		const qr = this.#deps.createQrSession();
		this.#qr = qr;
		qr.loginTimeout = QR_TIMEOUT_MS;
		const { qrChallengeUrl } = await qr.startWithQR();

		if (qrChallengeUrl === undefined) {
			return failure(CompanionErrorCode.INTERNAL, "Steam returned no QR challenge");
		}

		const end = (reason: string | null) => {
			if (this.#qr !== qr) return false;
			this.#qr = null;

			if (reason !== null) this.#deps.log("warn", `QR sign-in ended: ${reason}`);
			this.#emitQr(null);

			return true;
		};

		qr.once("timeout", () => end("timeout"));
		qr.once("error", (error) => end(String(error)));
		qr.once("authenticated", () => {
			if (!end(null) || qr.steamID === null) return;
			void this.#deps.saveAccount({
				steamId: qr.steamID,
				refreshToken: qr.refreshToken,
			});
		});

		this.#emitQr(qrChallengeUrl);

		return { ok: true, result: null };
	}

	#emitQr(url: string | null) {
		this.#emit({
			v: COMPANION_PROTOCOL_VERSION,
			event: CompanionEventName.QR_CHALLENGE,
			data: { url },
		});
	}

	#onError(error: SteamError) {
		const { eresult } = error;
		this.#deps.log("error", `Steam error: ${error.message} (eresult ${eresult})`);

		if (eresult === ERESULT.LoggedInElsewhere) {
			this.#cancelReconnect();
			this.#setState(CompanionState.PLAYING_ELSEWHERE);

			return;
		}

		if (eresult !== undefined && AUTH_ERESULTS.includes(eresult)) {
			const account = this.#account;
			void this.#disconnect();

			// A refused refresh token is dead for good.
			if (account !== null) void this.#deps.revokeToken(account);

			return;
		}

		this.#setState(CompanionState.OFFLINE);

		// No eresult means CM discovery or connection failure, which is transient too.
		if (eresult === undefined || TRANSIENT_ERESULTS.includes(eresult))
			this.#scheduleReconnect();
	}

	#scheduleReconnect() {
		this.#cancelReconnect();
		const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.#reconnectAttempt, RECONNECT_MAX_MS);
		this.#reconnectAttempt++;
		this.#deps.log("info", `reconnecting in ${delay} ms`);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;

			const account = this.#account;

			if (this.#state !== CompanionState.OFFLINE || account === null) return;
			void this.#deps.account(account).then(async (stored) => {
				const result = stored === null ? null : await this.#logOn(stored);

				if (result?.ok === false && this.#state === CompanionState.CONNECTING) {
					this.#setState(CompanionState.OFFLINE);
					this.#scheduleReconnect();
				}
			});
		}, delay);
	}

	#cancelReconnect() {
		if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
	}

	#setState(state: CompanionState) {
		if (state === this.#state) return;
		this.#state = state;
		this.#emitStatus();
	}

	#emitStatus() {
		this.#emit({
			v: COMPANION_PROTOCOL_VERSION,
			event: CompanionEventName.STATUS_CHANGED,
			data: this.status(),
		});
	}

	#emit(event: CompanionEvent) {
		this.#deps.emit(event);
	}
}
