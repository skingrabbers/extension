import { expect, test } from "bun:test";
import { senderAllowed } from "../src/background/sender";
import type { WorkerRequest } from "../src/protocol";

const ID = "abcdefghijklmnopabcdefghijklmnop";

const BASE = `chrome-extension://${ID}/`;

const RUNTIME_FRAME = {
	id: ID,
	url: "https://steamcommunity.com/robots.txt",
	origin: "https://steamcommunity.com",
};

const POPUP = { id: ID, url: `${BASE}popup/popup.html`, origin: BASE.slice(0, -1) };

const CONFIRM = { ...POPUP, url: `${BASE}confirm/confirm.html?id=x`, tab: { id: 3 } };

const STEAM_TAB = { ...RUNTIME_FRAME, tab: { id: 1 } };

const RUNTIME_KINDS: Array<WorkerRequest["kind"]> = [
	"fetch",
	"log",
	"runtime:ready",
	"account:get",
	"account:save",
	"account:revoke",
	"account:connected",
	"event",
	"command:result",
];

type Sender = Parameters<typeof senderAllowed>[1];

const allowed = (kind: WorkerRequest["kind"], sender: Sender) =>
	senderAllowed(kind, sender, ID, BASE);

test("runtime kinds (refresh tokens included) only from the offscreen robots.txt frame", () => {
	for (const kind of RUNTIME_KINDS) {
		expect(allowed(kind, RUNTIME_FRAME)).toBe(true);

		for (const sender of [
			STEAM_TAB,
			POPUP,
			CONFIRM,
			{ ...RUNTIME_FRAME, id: "otherextension" },
			{ ...RUNTIME_FRAME, url: "https://steamcommunity.com/market/" },
			{ ...RUNTIME_FRAME, origin: "https://evil.com" },
			{},
		]) {
			expect(allowed(kind, sender)).toBe(false);
		}
	}
});

test("popup and confirmation kinds only from their own pages", () => {
	for (const kind of ["popup:command", "popup:select"] as const) {
		expect(allowed(kind, POPUP)).toBe(true);

		for (const sender of [RUNTIME_FRAME, STEAM_TAB, CONFIRM, { ...POPUP, id: "other" }]) {
			expect(allowed(kind, sender)).toBe(false);
		}
	}

	for (const kind of ["confirm:get", "confirm:answer"] as const) {
		expect(allowed(kind, CONFIRM)).toBe(true);

		for (const sender of [RUNTIME_FRAME, STEAM_TAB, POPUP]) {
			expect(allowed(kind, sender)).toBe(false);
		}
	}
});
