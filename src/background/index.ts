import {
	COMPANION_CASKET_ITEM_TIMEOUT_MS,
	COMPANION_COMMANDS,
	COMPANION_PROTOCOL_VERSION,
	COMPANION_SITE_PORT,
	COMPANION_TERMS_VERSION,
	CompanionCommand,
	CompanionErrorCode,
	CompanionEvent,
	CompanionEventName,
	type CompanionItemAction,
	CompanionRequest,
	type CompanionResponse,
	CompanionState,
	type CompanionStatus,
} from "../../vendor/types/companion/index";
import { Result, Schema } from "effect";
import {
	DescribedItems,
	type DescribeItems,
	type FetchRequest,
	type FetchResponse,
	type LogEntry,
	RELAY_URL_PREFIXES,
	type RuntimeResult,
	STORAGE_ACCOUNTS_KEY,
	STORAGE_ACTIVITY_KEY,
	STORAGE_CONNECTED_KEY,
	STORAGE_GATE_KEY,
	STORAGE_LOG_KEY,
	STORAGE_MUTATIONS_KEY,
	STORAGE_PURCHASES_KEY,
	STORAGE_QR_KEY,
	STORAGE_SELECTED_KEY,
	STORAGE_STATUS_KEY,
	STORAGE_TERMS_KEY,
	type StoredAccount,
	StoredAccountPatch,
	decodeStored,
	WorkerRequest,
} from "../protocol";
import { mintApproval } from "../approvals";
import { removeAccount } from "./accounts";
import { IDLE_ALARM, idleExpired } from "./idle";
import { appendCapped } from "./log";
import { buildConfirmationView, type ConfirmationView, IMAGE_HOSTS } from "./confirmation_view";
import {
	allowedItemActions,
	EMPTY_GATE,
	fetchApproval,
	type GateState,
	needsFetch,
	withBuild,
	withMismatch,
} from "./item_action_gate";
import { affectedItemIds, type Confirmation, createMutationGate, refusal } from "./mutation_gate";
import { purchaseHold, runPurchase } from "./purchases";
import { runtimeHost } from "./runtime_host";
import { CONFIRM_PATH, senderAllowed } from "./sender";
import { prepareCommand, sitePortAllowed } from "./site_bridge";

/** The site content script's manifest `matches`, injected at build time. */
declare const SITE_ORIGIN_PATTERNS: ReadonlyArray<string>;

/** The build's own site, where item action approvals come from (`scripts/site_origins.ts`). */
declare const SITE_ORIGIN: string;

const LOG_LIMIT = 500;

const COMMAND_TIMEOUT_MS = 60_000;

/** Covers the Steam client's own 4 s logoff wait. */
const LOGOFF_BUDGET_MS = 10_000;

// storage.local is exposed to content scripts by default; ours never read it, so tokens stay with
// extension pages and the worker. Firefox has no setAccessLevel: there its content scripts could
// read it, and ours never do.
if ("setAccessLevel" in chrome.storage.local) {
	chrome.storage.local
		.setAccessLevel({ accessLevel: chrome.storage.AccessLevel.TRUSTED_CONTEXTS })
		.catch((error: unknown) => console.error("storage access level not restricted", error));
}

function bytesToBase64(bytes: Uint8Array) {
	let binary = "";

	for (const byte of bytes) binary += String.fromCharCode(byte);

	return btoa(binary);
}

/** Fetches for the Steam runtime, which cannot reach api.steampowered.com from a page origin. */
async function relayFetch(request: FetchRequest): Promise<FetchResponse> {
	if (!RELAY_URL_PREFIXES.some((prefix) => request.url.startsWith(prefix))) {
		return { ok: false, error: `URL not allowed: ${request.url}` };
	}

	let body: BodyInit | undefined;

	if (request.form !== undefined) {
		const form = new FormData();

		for (const [key, value] of Object.entries(request.form)) form.append(key, value);
		body = form;
	} else if (request.bodyBase64 !== undefined) {
		body = Uint8Array.from(atob(request.bodyBase64), (char) => char.charCodeAt(0));
	}

	try {
		// Cookies stay out: the runtime authenticates through its own CM session.
		const response = await fetch(request.url, {
			method: request.method,
			headers: request.headers,
			body,
			credentials: "omit",
		});

		return {
			ok: true,
			status: response.status,
			url: response.url,
			headers: Object.fromEntries(response.headers),
			bodyBase64: bytesToBase64(new Uint8Array(await response.arrayBuffer())),
		};
	} catch (error) {
		return { ok: false, error: String(error) };
	}
}

async function readStored() {
	return decodeStored(
		await chrome.storage.local.get([
			STORAGE_ACCOUNTS_KEY,
			STORAGE_ACTIVITY_KEY,
			STORAGE_CONNECTED_KEY,
			STORAGE_GATE_KEY,
			STORAGE_LOG_KEY,
			STORAGE_MUTATIONS_KEY,
			STORAGE_PURCHASES_KEY,
			STORAGE_QR_KEY,
			STORAGE_SELECTED_KEY,
			STORAGE_STATUS_KEY,
			STORAGE_TERMS_KEY,
		]),
	);
}

// Serialized: concurrent read-modify-write cycles would drop entries.
let logQueue = Promise.resolve();

function appendLog(entry: LogEntry) {
	logQueue = logQueue.then(async () => {
		const stored = await readStored();
		const log = appendCapped(stored[STORAGE_LOG_KEY] ?? [], entry, LOG_LIMIT);
		await chrome.storage.local.set({ [STORAGE_LOG_KEY]: log });
	});

	return logQueue;
}

// Serialized like the log: account edits are read-modify-write too.
let accountQueue = Promise.resolve();

function editAccounts(edit: (accounts: Record<string, StoredAccount>) => void) {
	accountQueue = accountQueue.then(async () => {
		const accounts = { ...(await readStored())[STORAGE_ACCOUNTS_KEY] };
		edit(accounts);
		await chrome.storage.local.set({ [STORAGE_ACCOUNTS_KEY]: accounts });
		await publishStatus();
	});

	return accountQueue;
}

// Serialized like the log: gate edits are read-modify-write too.
let gateQueue = Promise.resolve();

const readGate = async () => (await readStored())[STORAGE_GATE_KEY] ?? EMPTY_GATE;

function editGate(edit: (gate: GateState) => GateState) {
	gateQueue = gateQueue.then(async () => {
		await chrome.storage.local.set({ [STORAGE_GATE_KEY]: edit(await readGate()) });
	});

	return gateQueue;
}

let gateAttemptAt = 0;

let gateFetch: Promise<void> | null = null;

/**
 * Fetches the site's approval when `needsFetch` says so (always at a session start, retry spacing
 * permitting), or joins the fetch already running.
 */
async function refreshGate(sessionStart = false) {
	const gate = await readGate();
	const { build } = gate;

	if (gateFetch === null) {
		if (build === null || !needsFetch(gate, Date.now(), gateAttemptAt, sessionStart)) return;
		gateAttemptAt = Date.now();
		gateFetch = (async () => {
			const approval = await fetchApproval(SITE_ORIGIN, build, Date.now);

			// Fail closed: a failed fetch drops any approval. Local switch-offs stay either way.
			await editGate((current) =>
				current.build === build ? { ...current, approval } : current,
			);
			await appendLog({
				at: Date.now(),
				level: approval === null ? "warn" : "info",
				message:
					approval === null
						? `item action approval for build ${build} unavailable; item actions off`
						: `item action approval for build ${build} loaded`,
			});
			await publishStatus();
		})().finally(() => {
			gateFetch = null;
		});
	}

	await gateFetch;
}

/** Rechecks an approval past `GATE_RECHECK_MS` first; a failed recheck answers false. */
async function itemActionAllowed(cmd: CompanionItemAction) {
	await refreshGate();
	// A mismatch still being stored counts.
	await gateQueue;

	return allowedItemActions(await readGate(), Date.now()).includes(cmd);
}

const decodeAccountPatch = Schema.decodeUnknownSync(StoredAccountPatch);

/** The runtime's state, with the account list the worker owns. */
async function currentStatus(): Promise<CompanionStatus> {
	const stored = await readStored();

	const accounts = Object.values(stored[STORAGE_ACCOUNTS_KEY] ?? {}).map(({ steamId, name }) => ({
		steamId,
		name,
	}));

	void refreshGate();

	return {
		...(stored[STORAGE_STATUS_KEY] ?? { state: CompanionState.LOGGED_OUT }),
		accounts,
		itemActions: allowedItemActions(stored[STORAGE_GATE_KEY] ?? EMPTY_GATE, Date.now()),
		// Unpacked installs never auto-update; the site compares this with the latest release.
		version: chrome.runtime.getManifest().version,
	};
}

async function publishStatus() {
	const data = await currentStatus();
	const event = { v: COMPANION_PROTOCOL_VERSION, event: CompanionEventName.STATUS_CHANGED, data };

	for (const port of ports) port.postMessage(event);
}

const ports = new Set<chrome.runtime.Port>();

const decodeEvent = Schema.decodeUnknownResult(CompanionEvent);

function broadcast(event: unknown) {
	const decoded = decodeEvent(event);

	if (Result.isFailure(decoded)) {
		void appendLog({
			at: Date.now(),
			level: "error",
			message: `bad event: ${decoded.failure}`,
		});

		return;
	}

	switch (decoded.success.event) {
		case CompanionEventName.STATUS_CHANGED:
			// Sent on with the accounts added, once stored.
			void chrome.storage.local
				.set({ [STORAGE_STATUS_KEY]: decoded.success.data })
				.then(publishStatus);

			return;
		case CompanionEventName.QR_CHALLENGE:
			void chrome.storage.local.set({ [STORAGE_QR_KEY]: decoded.success.data.url });
			break;
		case CompanionEventName.ITEM_ACTION_MISMATCH: {
			const { cmd, detail } = decoded.success.data;
			void appendLog({
				at: Date.now(),
				level: "error",
				message: `${cmd} mismatch: ${detail}; off in this extension until CS2 updates`,
			});
			void editGate((gate) => withMismatch(gate, cmd)).then(publishStatus);
			break;
		}
	}

	for (const port of ports) port.postMessage(decoded.success);
}

let nextCommandId = 1;

const pendingCommands = new Map<number, (result: RuntimeResult) => void>();

/**
 * Runs one decoded command in the Steam runtime, creating its frame if needed. There is only ever
 * one frame, so the extension never runs two game clients.
 */
async function runInRuntime(
	request: CompanionRequest | DescribeItems,
	timeoutMs = COMMAND_TIMEOUT_MS,
	approval?: string,
): Promise<RuntimeResult> {
	await runtimeHost.ensure();
	const id = nextCommandId++;

	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			pendingCommands.delete(id);
			resolve({
				ok: false,
				error: {
					code: CompanionErrorCode.TIMEOUT,
					message: `no runtime reply in ${timeoutMs} ms`,
					// A mutation may have reached the GC; the site reconciles from inventory.
					uncertain: "cmd" in request && request.cmd !== "internal.describe",
				},
			});
		}, timeoutMs);

		pendingCommands.set(id, (result) => {
			clearTimeout(timer);
			pendingCommands.delete(id);
			resolve(result);
		});

		runtimeHost.send({
			kind: "command",
			id,
			request,
			...(approval === undefined ? {} : { approval }),
		});
	});
}

/** Waits for one item per GC confirmation, with headroom for pacing and contents loading. */
const commandTimeout = (request: CompanionRequest) =>
	request.cmd === CompanionCommand.CASKET_MOVE
		? COMMAND_TIMEOUT_MS + request.args.itemIds.length * COMPANION_CASKET_ITEM_TIMEOUT_MS
		: COMMAND_TIMEOUT_MS;

type PendingConfirmation = {
	view: ConfirmationView;
	windowId: number | null;
	resolve: (approved: boolean) => void;
};

const confirmations = new Map<string, PendingConfirmation>();

/** Set from a request until its answer, so no second window can open under the user's click. */
let confirming = false;

async function confirm(request: CompanionRequest): Promise<Confirmation> {
	if (confirming) return "busy";
	confirming = true;

	try {
		if (!(await openConfirmation(request))) return "declined";
		const approval = mintApproval(request, Date.now());

		// Ahead of the command, which carries only the token. `account.remove` never goes to Steam.
		if (COMPANION_COMMANDS[request.cmd].destructive)
			runtimeHost.send({ kind: "approval", approval });

		return { approval: approval.token };
	} finally {
		confirming = false;
	}
}

/** Opens the extension-owned confirmation window; only its approve click resolves true. */
async function openConfirmation(request: CompanionRequest): Promise<boolean> {
	const itemIds = affectedItemIds(request);

	// Nothing to look up when no item is touched, so no Steam runtime starts for it.
	const described: RuntimeResult =
		itemIds.length === 0
			? { ok: true, result: [] }
			: await runInRuntime({ cmd: "internal.describe", itemIds });

	if (!described.ok) return false;
	const items = Schema.decodeUnknownSync(DescribedItems)(described.result);
	const stored = await readStored();
	const confirmationId = crypto.randomUUID();

	const view = buildConfirmationView(request, items, {
		keychainRemoveCharges: stored[STORAGE_STATUS_KEY]?.keychainRemoveCharges ?? null,
		accounts: stored[STORAGE_ACCOUNTS_KEY] ?? {},
		imageHosts: IMAGE_HOSTS,
	});

	return new Promise((resolve) => {
		const entry: PendingConfirmation = {
			view,
			windowId: null,
			resolve: (approved) => {
				confirmations.delete(confirmationId);
				resolve(approved);
			},
		};

		confirmations.set(confirmationId, entry);
		void chrome.windows
			.create({
				url: chrome.runtime.getURL(`${CONFIRM_PATH}?id=${confirmationId}`),
				type: "popup",
				width: 440,
				height: 560,
				focused: true,
			})
			.then(async (window) => {
				if (window?.id === undefined) return entry.resolve(false);
				entry.windowId = window.id;
				// Rejects when the window closed before its id arrived, which onRemoved cannot match.
				await chrome.windows.get(window.id);
			})
			.catch(() => entry.resolve(false));
	});
}

// Closing the window without a click declines.
chrome.windows.onRemoved.addListener((windowId) => {
	for (const entry of confirmations.values()) {
		if (entry.windowId === windowId) entry.resolve(false);
	}
});

const gate = createMutationGate({
	account: async () => (await readStored())[STORAGE_STATUS_KEY]?.persona?.steamId ?? null,
	history: async (account) => (await readStored())[STORAGE_MUTATIONS_KEY]?.[account] ?? [],
	saveHistory: async (account, sentAt) => {
		const all = (await readStored())[STORAGE_MUTATIONS_KEY] ?? {};
		await chrome.storage.local.set({ [STORAGE_MUTATIONS_KEY]: { ...all, [account]: sentAt } });
	},
	confirm,
	itemActionAllowed,
	now: Date.now,
});

async function handle(
	request: WorkerRequest,
	sender: chrome.runtime.MessageSender,
): Promise<unknown> {
	switch (request.kind) {
		case "fetch":
			return relayFetch(request);
		case "log":
			// Answered before it is stored: the runtime never waits on the log's storage writes.
			void appendLog({ at: Date.now(), level: request.level, message: request.message });

			return { ok: true };
		case "runtime:ready":
			return (await readStored())[STORAGE_CONNECTED_KEY] ?? null;

		case "account:get":
			return (await readStored())[STORAGE_ACCOUNTS_KEY]?.[request.steamId] ?? null;
		case "account:save": {
			const patch = decodeAccountPatch(request.account);

			await editAccounts((accounts) => {
				// Name stays empty until the first connect reports the Steam profile name.
				const stored = accounts[patch.steamId];

				// A new account needs a refresh token; a partial save only updates a stored one.
				if (stored !== undefined || patch.refreshToken !== undefined)
					accounts[patch.steamId] = { ...(stored ?? { name: "" }), ...patch };
			});

			// A freshly added account becomes the popup's pick.
			if (patch.refreshToken !== undefined)
				await chrome.storage.local.set({ [STORAGE_SELECTED_KEY]: patch.steamId });

			return { ok: true };
		}

		case "account:revoke":
			await editAccounts((accounts) => {
				const account = accounts[request.steamId];

				if (account === undefined) return;
				const { refreshToken: _revoked, ...rest } = account;
				accounts[request.steamId] = rest;
			});

			return { ok: true };
		case "account:connected":
			sessionConnected = request.steamId !== null;

			if (request.steamId === null) {
				await chrome.storage.local.set({ [STORAGE_CONNECTED_KEY]: null });
				await chrome.alarms.clear(IDLE_ALARM);
			} else {
				// The connect counts as activity, so the idle window starts now.
				await chrome.storage.local.set({
					[STORAGE_CONNECTED_KEY]: request.steamId,
					[STORAGE_SELECTED_KEY]: request.steamId,
					[STORAGE_ACTIVITY_KEY]: Date.now(),
				});
				await chrome.alarms.create(IDLE_ALARM, { periodInMinutes: 1 });
			}

			return { ok: true };
		case "cs2:build":
			if ((await readGate()).build !== request.build) gateAttemptAt = 0;
			await editGate((gate) => withBuild(gate, request.build));
			// Every session start refetches, so a reconnect picks up the site's latest answer.
			await refreshGate(true);
			await publishStatus();

			return { ok: true };
		case "event":
			broadcast(request.event);

			return { ok: true };
		case "command:result":
			pendingCommands.get(request.id)?.(request.result);

			return { ok: true };
		case "popup:command": {
			const decoded = Schema.decodeUnknownResult(CompanionRequest)(request.request);

			if (Result.isFailure(decoded)) return { ok: false, error: String(decoded.failure) };

			return runCommand(decoded.success, "popup");
		}

		case "popup:select":
			await chrome.storage.local.set({ [STORAGE_SELECTED_KEY]: request.steamId });

			return { ok: true };
		case "confirm:get":
			return confirmations.get(request.confirmationId)?.view ?? null;
		case "confirm:answer": {
			const entry = confirmations.get(request.confirmationId);

			// Content scripts share this extension id; only the confirmation page itself may answer.
			if (
				entry === undefined ||
				sender.tab?.windowId !== entry.windowId ||
				!sender.url?.startsWith(chrome.runtime.getURL(CONFIRM_PATH))
			) {
				return { ok: false };
			}

			// A blocked view has no Approve button; an approval sent anyway declines.
			entry.resolve(request.approve && entry.view.blocked === null);

			if (entry.windowId !== null) void chrome.windows.remove(entry.windowId);

			return { ok: true };
		}
	}
}

const markActivity = () => chrome.storage.local.set({ [STORAGE_ACTIVITY_KEY]: Date.now() });

/** Commands running now; the idle disconnect waits for them. Lost with the worker, as they are. */
let inFlight = 0;

/** Runs work the idle disconnect must not cut short, counting its start and end as activity. */
async function busy<T>(work: () => Promise<T>): Promise<T> {
	inFlight++;
	await markActivity();

	try {
		return await work();
	} finally {
		inFlight--;
		await markActivity();
	}
}

/** True while a Steam session is up; read once at start, then kept by `account:connected`. */
let sessionConnected = false;

void readStored().then((stored) => {
	sessionConnected ||= Boolean(stored[STORAGE_CONNECTED_KEY]);
});

/**
 * Any extension API call resets the browser's 30 s idle timer. A Chrome service worker can sleep
 * (the offscreen document keeps the session), but a Firefox event page takes the Steam frame
 * down with it, so the background stays up while a session, a page or a command needs it.
 */
const KEEPALIVE_MS = 20_000;

setInterval(() => {
	if (sessionConnected || ports.size > 0 || inFlight > 0) void chrome.runtime.getPlatformInfo();
}, KEEPALIVE_MS);

/**
 * Stores an acceptance that comes with `account.add`; without one, refuses unless the current terms
 * were accepted before. A page newer than this extension may send a later version, which counts.
 */
async function termsRefusal(accepted: number | undefined): Promise<RuntimeResult | null> {
	if (accepted !== undefined && accepted >= COMPANION_TERMS_VERSION) {
		await chrome.storage.local.set({
			[STORAGE_TERMS_KEY]: { version: accepted, acceptedAt: Date.now() },
		});

		return null;
	}

	const stored = (await readStored())[STORAGE_TERMS_KEY];

	if (stored !== undefined && stored.version >= COMPANION_TERMS_VERSION) return null;

	return {
		ok: false,
		error: {
			code: CompanionErrorCode.TERMS_REQUIRED,
			message: "Agree to the Terms of use before you add a Steam account",
			uncertain: false,
		},
	};
}

/** Every contract command, from the site or the popup, goes through here. */
async function runCommand(
	request: CompanionRequest,
	from: "page" | "popup",
): Promise<RuntimeResult> {
	// `status` is the hidden tab's poll and never counts as activity; `keepalive` does.
	if (request.cmd === CompanionCommand.STATUS) {
		return { ok: true, result: await currentStatus() };
	}

	if (request.cmd === CompanionCommand.KEEPALIVE) {
		await markActivity();

		return { ok: true, result: await currentStatus() };
	}

	return busy(async () => {
		if (request.cmd === CompanionCommand.ACCOUNT_ADD) {
			const refused = await termsRefusal(request.args.acceptedTerms);

			if (refused !== null) return refused;
		}

		if (request.cmd !== CompanionCommand.ACCOUNT_REMOVE)
			return gate(request, (approval) => execute(request, approval));

		// The popup asks first on its own; a page's request gets a confirmation window.
		const answer = from === "page" ? await confirm(request) : null;

		if (answer === "declined" || answer === "busy") return refusal(answer);

		// Removing an account is the worker's own business; its client stops first.
		return removeAccount(request.args.steamId, {
			connectedId: async () => (await readStored())[STORAGE_CONNECTED_KEY] ?? null,
			disconnect: () =>
				runInRuntime({ ...request, cmd: CompanionCommand.ACCOUNT_DISCONNECT, args: {} }),
			editAccounts,
		});
	});
}

/** Runs a gated command; purchases also record the orders they open or complete. */
async function execute(request: CompanionRequest, approval?: string): Promise<RuntimeResult> {
	const run = () => runInRuntime(request, commandTimeout(request), approval);

	if (
		request.cmd !== CompanionCommand.STORE_PURCHASE &&
		request.cmd !== CompanionCommand.STORE_PURCHASE_FINALIZE
	)
		return run();

	// Inside the gate's queue, so two tabs finalizing one order run one after the other.
	return runPurchase(
		request,
		(await readStored())[STORAGE_STATUS_KEY]?.persona?.steamId ?? "",
		{
			read: readPurchases,
			write: (pending) => chrome.storage.local.set({ [STORAGE_PURCHASES_KEY]: pending }),
		},
		run,
		Date.now(),
	);
}

const readPurchases = async () => (await readStored())[STORAGE_PURCHASES_KEY] ?? {};

/** Disconnects a session the inventory page has left alone for `IDLE_DISCONNECT_MS`. */
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name !== IDLE_ALARM) return;

	void (async () => {
		const stored = await readStored();

		if (!stored[STORAGE_CONNECTED_KEY]) return void (await chrome.alarms.clear(IDLE_ALARM));

		// An order waiting for approval on Steam's page holds the session for PURCHASE_HOLD_MS.
		const expired = async () =>
			idleExpired({
				now: Date.now(),
				lastActivityAt: (await readStored())[STORAGE_ACTIVITY_KEY] ?? null,
				inFlight,
				heldUntil: purchaseHold(await readPurchases(), Date.now()),
			});

		if (!(await expired())) return;

		// No runtime means no session; forget it so the next browser start does not resume it.
		if (!(await runtimeHost.exists())) {
			sessionConnected = false;
			await chrome.storage.local.set({ [STORAGE_CONNECTED_KEY]: null });
			await chrome.alarms.clear(IDLE_ALARM);

			return;
		}

		// A command or keepalive may have come in meanwhile.
		if (!(await expired())) return;
		await appendLog({ at: Date.now(), level: "info", message: "idle; disconnecting" });
		await runInRuntime(
			{
				v: COMPANION_PROTOCOL_VERSION,
				id: "idle",
				cmd: CompanionCommand.ACCOUNT_DISCONNECT,
				args: {},
			},
			LOGOFF_BUDGET_MS,
		);
	})();
});

const decodeRequest = Schema.decodeUnknownResult(WorkerRequest);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	const request = decodeRequest(message);

	// Offscreen-targeted and other non-worker messages are not ours to answer.
	if (Result.isFailure(request)) return;

	if (
		!senderAllowed(request.success.kind, sender, chrome.runtime.id, chrome.runtime.getURL(""))
	) {
		sendResponse({ ok: false, error: "sender not allowed" });

		return;
	}

	handle(request.success, sender).then(sendResponse, (error: unknown) =>
		sendResponse({ ok: false, error: String(error) }),
	);

	return true;
});

// Site bridge: one port per page connection, opened by the site content script. The manifest
// injects that script only on the site; the re-check keeps a manifest mistake, a frame or another
// extension from opening the bridge.
chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== COMPANION_SITE_PORT) return;

	if (!sitePortAllowed(port.sender, chrome.runtime.id, SITE_ORIGIN_PATTERNS, SITE_ORIGIN)) {
		port.disconnect();

		return;
	}

	ports.add(port);
	port.onDisconnect.addListener(() => ports.delete(port));
	port.onMessage.addListener((message: unknown) => {
		const prepared = prepareCommand(message);

		if ("reply" in prepared) {
			port.postMessage(prepared.reply);

			return;
		}

		const request = prepared.forward;
		const { mutates } = COMPANION_COMMANDS[request.cmd];
		const startedAt = Date.now();

		// Item actions and purchases log their round trip, so a stall shows which side held it.
		if (mutates)
			void appendLog({ at: startedAt, level: "info", message: `${request.cmd} received` });

		void runCommand(request, "page").then((result) => {
			const { id } = request;
			const response: CompanionResponse = { v: COMPANION_PROTOCOL_VERSION, id, ...result };
			const answered = ports.has(port);

			if (answered) port.postMessage(response);

			if (mutates)
				void appendLog({
					at: Date.now(),
					level: answered && result.ok ? "info" : "warn",
					message: `${request.cmd} ${result.ok ? "ok" : `failed: ${result.error.code} ${result.error.message}`} after ${Date.now() - startedAt} ms${answered ? "" : "; the page had disconnected"}`,
				});
		});
	});
});

// Only resume the account the user left connected; otherwise the game client waits for
// account.connect.
chrome.runtime.onStartup.addListener(() => {
	void readStored().then((stored) => {
		void chrome.storage.local.set({ [STORAGE_QR_KEY]: null });

		if (stored[STORAGE_CONNECTED_KEY]) void runtimeHost.ensure();
	});
});

// Older builds kept one refresh token and connected on their own; that session is not carried
// over, so nothing connects until the user adds and connects an account. The popup's power
// switch is gone too, so a build left switched off comes back on.
chrome.runtime.onInstalled.addListener(() => {
	void chrome.storage.local.remove(["refreshToken", "enabled"]);
});
