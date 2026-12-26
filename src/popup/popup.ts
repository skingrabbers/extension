import {
	COMPANION_PROTOCOL_VERSION,
	COMPANION_TERMS_VERSION,
	type CompanionAccount,
	CompanionCommand,
	CompanionError,
	CompanionErrorCode,
	CompanionState,
} from "../../vendor/types/companion/index";
import { Option, Schema } from "effect";
import QRCode from "qrcode";
import {
	decodeStored,
	type LogEntry,
	STORAGE_ACCOUNTS_KEY,
	STORAGE_LOG_KEY,
	STORAGE_QR_KEY,
	STORAGE_SELECTED_KEY,
	STORAGE_STATUS_KEY,
	type WorkerRequest,
} from "../protocol";

function element<T extends HTMLElement>(selector: string) {
	const found = document.querySelector<T>(selector);

	if (found === null) throw new Error(`popup.html is missing ${selector}`);

	return found;
}

const picker = element<HTMLSelectElement>("#account");

const deleteButton = element<HTMLButtonElement>("#delete");

const confirmBox = element("#confirm");

const confirmText = element("#confirm-text");

const confirmCancel = element<HTMLButtonElement>("#confirm-cancel");

const confirmDelete = element<HTMLButtonElement>("#confirm-delete");

const addButton = element<HTMLButtonElement>("#add");

const termsBox = element("#terms");

const termsForm = element<HTMLFormElement>("#terms-form");

const termsAgree = element<HTMLInputElement>("#terms-agree");

const termsCancel = element<HTMLButtonElement>("#terms-cancel");

const termsContinue = element<HTMLButtonElement>("#terms-continue");

const qrCanvas = element<HTMLCanvasElement>("#qr");

const qrBox = element("#qr-box");

const errorText = element("#error");

const disconnectButton = element<HTMLButtonElement>("#disconnect");

let nextId = 1;

const send = (request: WorkerRequest) => chrome.runtime.sendMessage(request);

const decodeFailure = Schema.decodeUnknownOption(
	Schema.Struct({ ok: Schema.Literal(false), error: CompanionError }),
);

function showError(message: string | null) {
	errorText.hidden = message === null;
	errorText.textContent = message ?? "";
}

/** Runs a contract command through the worker; shows its error, or the terms it asks for. */
async function command(cmd: CompanionCommand, args: Record<string, unknown> = {}) {
	showError(null);

	const reply = await send({
		kind: "popup:command",
		request: { v: COMPANION_PROTOCOL_VERSION, id: `popup-${nextId++}`, cmd, args },
	});

	Option.map(decodeFailure(reply), ({ error }) =>
		error.code === CompanionErrorCode.TERMS_REQUIRED ? openTerms() : showError(error.message),
	);
}

/** The Steam profile name; empty until the account first connects. Never the login name. */
function label({ steamId, name }: CompanionAccount) {
	return name || `Steam account ending ${steamId.slice(-4)}`;
}

let accounts: ReadonlyArray<CompanionAccount> = [];

const selected = () => accounts.find((account) => account.steamId === picker.value);

function closeConfirm() {
	if (confirmBox.hidden) return;
	confirmBox.hidden = true;
	deleteButton.focus();
}

picker.addEventListener("change", () => {
	closeConfirm();
	void send({ kind: "popup:select", steamId: picker.value });
});

/** The account the open confirmation names, so a re-render cannot swap it. */
let deleting: CompanionAccount | undefined;

deleteButton.addEventListener("click", () => {
	const account = selected();

	if (account === undefined) return;
	deleting = account;
	confirmText.textContent = `Delete ${label(account)} from the Skin Grabbers extension? Its Steam sign-in is removed from this browser.`;
	confirmBox.hidden = false;
	confirmCancel.focus();
});

confirmCancel.addEventListener("click", closeConfirm);

confirmBox.addEventListener("keydown", (event) => event.key === "Escape" && closeConfirm());

confirmDelete.addEventListener("click", () => {
	confirmBox.hidden = true;

	if (deleting !== undefined)
		void command(CompanionCommand.ACCOUNT_REMOVE, { steamId: deleting.steamId });
	deleting = undefined;
	deleteButton.focus();
});

/** The terms take the Add button's place until they are answered. */
function openTerms() {
	termsForm.reset();
	termsContinue.disabled = true;
	addButton.hidden = true;
	termsBox.hidden = false;
	termsBox.focus();
}

function closeTerms() {
	termsBox.hidden = true;
	addButton.hidden = false;
	addButton.focus();
}

addButton.addEventListener("click", () => void command(CompanionCommand.ACCOUNT_ADD));

termsAgree.addEventListener("change", () => (termsContinue.disabled = !termsAgree.checked));

termsCancel.addEventListener("click", closeTerms);

termsBox.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") return;
	// Escape would close the whole popup.
	event.preventDefault();
	closeTerms();
});

termsForm.addEventListener("submit", (event) => {
	event.preventDefault();

	if (!termsAgree.checked) return;
	closeTerms();
	void command(CompanionCommand.ACCOUNT_ADD, { acceptedTerms: COMPANION_TERMS_VERSION });
});

disconnectButton.addEventListener("click", () => {
	disconnectButton.disabled = true;
	void command(CompanionCommand.ACCOUNT_DISCONNECT).finally(
		() => (disconnectButton.disabled = false),
	);
});

let drawnQr: string | null = null;

async function render() {
	const stored = decodeStored(
		await chrome.storage.local.get([
			STORAGE_ACCOUNTS_KEY,
			STORAGE_QR_KEY,
			STORAGE_SELECTED_KEY,
			STORAGE_STATUS_KEY,
		]),
	);

	const status = stored[STORAGE_STATUS_KEY] ?? { state: CompanionState.LOGGED_OUT };

	const live =
		status.state !== CompanionState.LOGGED_OUT && status.state !== CompanionState.DISABLED;

	const liveId = live ? status.persona?.steamId : undefined;
	const qr = stored[STORAGE_QR_KEY] ?? null;

	accounts = Object.values(stored[STORAGE_ACCOUNTS_KEY] ?? {});

	// The running account wins; otherwise the stored pick, falling back to the first account.
	const pick =
		accounts.find((account) => account.steamId === liveId) ??
		accounts.find((account) => account.steamId === stored[STORAGE_SELECTED_KEY]) ??
		accounts[0];

	picker.replaceChildren(
		...(accounts.length === 0
			? [new globalThis.Option("No Steam accounts yet", "")]
			: accounts.map(
					(account) =>
						new globalThis.Option(
							account.steamId === liveId
								? `${label(account)} (connected)`
								: label(account),
							account.steamId,
						),
				)),
	);
	picker.value = pick?.steamId ?? "";
	// Switching accounts happens on the inventory page; disconnect here first to pick another.
	picker.disabled = accounts.length === 0 || live;
	deleteButton.disabled = pick === undefined;
	deleteButton.setAttribute("aria-label", pick ? `Delete ${label(pick)}` : "Delete account");
	deleteButton.title = deleteButton.getAttribute("aria-label") ?? "";

	if (pick === undefined) confirmBox.hidden = true;

	disconnectButton.hidden = !live;
	qrBox.hidden = qr === null;
	addButton.disabled = qr !== null;

	if (qr !== null && qr !== drawnQr) void QRCode.toCanvas(qrCanvas, qr, { width: 200 });
	drawnQr = qr;
}

void render();

const logList = element<HTMLOListElement>("#log");

const copyLog = element<HTMLButtonElement>("#copy-log");

const logLine = (entry: LogEntry) => `${new Date(entry.at).toLocaleTimeString()} ${entry.message}`;

let logText = "";

copyLog.addEventListener("click", () => {
	void navigator.clipboard.writeText(logText).then(() => {
		copyLog.textContent = "Copied";
		setTimeout(() => (copyLog.textContent = "Copy"), 1500);
	});
});

// Separate from render(): a log write must not rebuild the picker or reset an armed delete.
async function renderLog() {
	const entries =
		decodeStored(await chrome.storage.local.get(STORAGE_LOG_KEY))[STORAGE_LOG_KEY] ?? [];

	logText = entries.map(logLine).join("\n");
	logList.replaceChildren(
		...entries
			.slice(-100)
			.reverse()
			.map((entry) => {
				const item = document.createElement("li");

				item.className = entry.level;
				item.textContent = logLine(entry);

				return item;
			}),
	);
}

void renderLog();

chrome.storage.local.onChanged.addListener((changes) => {
	if (STORAGE_LOG_KEY in changes) void renderLog();

	if (
		STORAGE_ACCOUNTS_KEY in changes ||
		STORAGE_QR_KEY in changes ||
		STORAGE_SELECTED_KEY in changes ||
		STORAGE_STATUS_KEY in changes
	)
		void render();
});
