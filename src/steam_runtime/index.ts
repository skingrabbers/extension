import { CompanionErrorCode, CompanionRequest } from "../../vendor/types/companion/index";
import { Result, Schema } from "effect";
import { insideExtensionPage } from "../frame_guard";
import { DescribeItems, RUNTIME_PORT, type RuntimeMessage, StoredAccount } from "../protocol";
import { SteamClient } from "./cm";
import { Cs2Gc } from "./gc";
import { QrLogin } from "./qr";
import { DEV, log, relay } from "./relay";
import { CompanionSession } from "./session";

// Our content script in the steamcommunity.com/robots.txt frame. It has to be there because Steam's
// connection servers refuse a WebSocket whose Origin is an extension page; a content script's
// carries the page's.
//
// The frame is not ours alone: Firefox also runs other add-ons' content scripts in it. So the
// client stays in our isolated world and talks to the extension over `chrome.runtime` only. No
// `window.postMessage`, nothing on the page's objects, and no promise from a page API: in Firefox
// those settle through the page's own prototypes, which another add-on can replace.
const EXTENSION_ORIGIN = chrome.runtime.getURL("").replace(/\/$/, "");

// The manifest cannot limit injection to our own frame. Anywhere else (a Steam tab, a website
// framing robots.txt) no second Steam client starts.
if (insideExtensionPage(location.ancestorOrigins, EXTENSION_ORIGIN)) start();

function start() {
	const user = new SteamClient();

	const cs2 = new Cs2Gc(user);

	const decodeAccount = Schema.decodeUnknownSync(Schema.NullOr(StoredAccount));

	const session = new CompanionSession({
		user,
		cs2,
		createQrSession: () => new QrLogin(),
		account: async (steamId) => decodeAccount(await relay({ kind: "account:get", steamId })),
		saveAccount: (account) => relay({ kind: "account:save", account }),
		revokeToken: (steamId) => relay({ kind: "account:revoke", steamId }),
		setConnected: (steamId) => relay({ kind: "account:connected", steamId }),
		emit: (event) => void relay({ kind: "event", event }),
		log,
		reportBuild: (build) => void relay({ kind: "cs2:build", build }),
	});

	const decodeSteamId = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

	// Commands wait for the resume so it is not raced by an early account.connect.
	const ready = relay({ kind: "runtime:ready" }).then((steamId) =>
		session.resume(decodeSteamId(steamId)),
	);

	const decodeRequest = Schema.decodeUnknownResult(CompanionRequest);

	const decodeDescribe = Schema.decodeUnknownResult(DescribeItems);

	// Kept open by the host page, which lives as long as this frame; the worker's sleep in Chrome
	// does not close it.
	const port = chrome.runtime.connect({ name: RUNTIME_PORT });

	port.onMessage.addListener((message: RuntimeMessage) => {
		if (message.kind === "approval") return session.approve(message.approval);
		const { id, request, approval } = message;

		void ready.then(async () => {
			const describe = decodeDescribe(request);

			if (Result.isSuccess(describe)) {
				const items = session.describe(describe.success.itemIds);

				return void relay({
					kind: "command:result",
					id,
					result: { ok: true, result: items },
				});
			}

			// The worker already decoded it; decoding again restores the typed shape.
			const decoded = decodeRequest(request);

			const result = Result.isSuccess(decoded)
				? await session.handle(decoded.success, approval)
				: {
						ok: false as const,
						error: {
							code: CompanionErrorCode.INVALID_ARGS,
							message: "malformed command",
							uncertain: false,
						},
					};

			await relay({ kind: "command:result", id, result });
		});
	});

	if (DEV) Object.assign(globalThis, { sgProbe: anonymousProbe });
	log("info", "Steam runtime loaded");
}

/**
 * Dev builds only: one anonymous CM session (logon, a heartbeat, logoff) on its own client,
 * so the CM path can be checked live without a Steam account. Never touches the real session.
 */
function anonymousProbe(holdMs = 12_000) {
	const client = new SteamClient();
	const events: Array<string> = [];

	return new Promise<Array<string>>((resolve) => {
		const done = (event: string) => {
			events.push(event);
			resolve(events);
		};

		const timer = setTimeout(() => {
			client.logOff();
			done("timeout");
		}, holdMs + 30_000);

		client.on("error", (error) => {
			clearTimeout(timer);
			done(`error ${error.message} eresult ${error.eresult}`);
		});
		client.on("disconnected", (eresult, message) => {
			clearTimeout(timer);
			done(`disconnected ${eresult} ${message}`);
		});
		client.on("loggedOn", () => {
			events.push(`loggedOn ${client.steamID}`);
			setTimeout(() => client.logOff(), holdMs);
		});
		client.logOn({ anonymous: true });
	});
}
