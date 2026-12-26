import { afterAll, expect, test } from "bun:test";

const ID = "abcdefghijklmnopabcdefghijklmnop";

const BASE = `chrome-extension://${ID}/`;

const FRAME = {
	id: ID,
	url: "https://steamcommunity.com/robots.txt",
	origin: "https://steamcommunity.com",
};

/** What Chrome reports for the service worker: its script's address and no origin. */
const BACKGROUND = { id: ID, url: `${BASE}background.js` };

afterAll(() => {
	for (const name of ["document", "chrome"]) Reflect.deleteProperty(globalThis, name);
});

test("the offscreen page passes on only the background's messages, only to our Steam frame", async () => {
	const onMessage: Array<(message: unknown, sender: unknown) => void> = [];
	const onConnect: Array<(port: unknown) => void> = [];

	Object.assign(globalThis, {
		document: { createElement: () => ({}), body: { append() {} } },
		chrome: {
			runtime: {
				id: ID,
				getURL: (path: string) => BASE + path,
				onMessage: {
					addListener: (listener: (typeof onMessage)[number]) => onMessage.push(listener),
				},
				onConnect: {
					addListener: (listener: (typeof onConnect)[number]) => onConnect.push(listener),
				},
			},
		},
	});
	await import("../src/offscreen/offscreen");

	const connect = (sender: unknown, name = "steam-runtime") => {
		const got: Array<unknown> = [];

		for (const listener of onConnect)
			listener({
				name,
				sender,
				disconnect() {},
				onDisconnect: { addListener() {} },
				postMessage: (message: { id: number }) => got.push(message.id),
			});

		return got;
	};

	const send = (id: number, sender: unknown) => {
		for (const listener of onMessage)
			listener({ target: "offscreen", message: { kind: "command", id } }, sender);
	};

	// Sent before the frame is up: kept for it.
	send(1, BACKGROUND);
	const steamTab = connect({ ...FRAME, tab: { id: 1 } });
	const otherExtension = connect({ ...FRAME, id: "otherextensionotherextensionabcd" });
	const runtime = connect(FRAME);

	for (const sender of [
		{ id: ID, url: "https://skingrabbers.com/", origin: "https://skingrabbers.com", tab: {} },
		{ ...BACKGROUND, tab: { id: 1 } },
		{ ...BACKGROUND, id: "otherextensionotherextensionabcd" },
		{ ...BACKGROUND, url: `${BASE}popup/popup.html` },
		FRAME,
		{},
	])
		send(2, sender);

	send(3, BACKGROUND);
	expect(runtime).toEqual([1, 3]);
	expect(steamTab).toEqual([]);
	expect(otherExtension).toEqual([]);
});
