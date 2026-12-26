import { COMPANION_WINDOW_TAG, CompanionWindowMessage } from "../vendor/types/companion/index";
import { Option, Schema } from "effect";
import QRCode from "qrcode";

// Dev-only stand-in for the site: `bun run dev:site` serves it on localhost, which dev builds add
// to the site content script's matches. It talks to that content script as the site does.
type Message = { event?: string; data?: { url?: string | null }; id?: string; result?: unknown };

const logPre = document.querySelector<HTMLPreElement>("#log");

const qrCanvas = document.querySelector<HTMLCanvasElement>("#qr");

const decodeItems = Schema.decodeUnknownOption(
	Schema.Struct({
		items: Schema.Array(Schema.Struct({ id: Schema.String, def_index: Schema.Number })),
	}),
);

const decodeEnvelope = Schema.decodeUnknownOption(CompanionWindowMessage);

let port: string | null = null;

let nextId = 1;

let firstCasketId: string | null = null;

function log(label: string, value: unknown) {
	if (logPre === null) return;
	logPre.textContent = `${new Date().toLocaleTimeString()} ${label} ${JSON.stringify(value, null, 1)}\n${logPre.textContent}`;
}

function onMessage(message: Message) {
	if (message.event === "qr.challenge" && qrCanvas !== null) {
		const url = message.data?.url ?? null;
		qrCanvas.hidden = url === null;

		if (url !== null) void QRCode.toCanvas(qrCanvas, url, { width: 240 });
	}

	const items = Option.getOrUndefined(decodeItems(message.result))?.items;
	firstCasketId ??= items?.find((item) => item.def_index === 1201)?.id ?? null;
	log("←", message);
}

function send(cmd: string, args: unknown = {}) {
	const request = { v: 1, id: String(nextId++), cmd, args };
	log("→", request);

	if (port !== null) post(port, "message", request);
}

function post(id: string, kind: CompanionWindowMessage["kind"], message?: unknown) {
	const envelope: CompanionWindowMessage = {
		tag: COMPANION_WINDOW_TAG,
		to: "extension",
		port: id,
		kind,
		...(message === undefined ? {} : { message }),
	};

	window.postMessage(envelope, location.origin);
}

window.addEventListener("message", (event) => {
	if (event.source !== window) return;
	const envelope = Option.getOrUndefined(decodeEnvelope(event.data));

	if (envelope?.to !== "page" || envelope.port !== port) return;

	if (envelope.kind !== "message") return void log(envelope.kind, null);

	// SAFETY: dev page; a reply is only logged and probed for optional fields.
	onMessage(envelope.message as Message);
});

document.querySelector("#connect")?.addEventListener("click", () => {
	if (port !== null) post(port, "disconnect");
	port = crypto.randomUUID();
	post(port, "connect");
});

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-cmd]")) {
	button.addEventListener("click", () =>
		send(button.dataset.cmd ?? "", JSON.parse(button.dataset.args ?? "{}")),
	);
}

document.querySelector("#casket")?.addEventListener("click", () => {
	if (firstCasketId === null) log("run inventory.get first; no storage unit seen", null);
	else send("casket.contents", { casketId: firstCasketId });
});
