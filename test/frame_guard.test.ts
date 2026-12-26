import { expect, test } from "bun:test";
import { insideExtensionPage } from "../src/frame_guard";

const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

test("runs only when the sole ancestor is the extension page", () => {
	expect(insideExtensionPage([EXTENSION], EXTENSION)).toBe(true);

	for (const ancestors of [
		[],
		["https://evil.com"],
		["https://steamcommunity.com"],
		["null"],
		[EXTENSION, "https://evil.com"],
		["https://evil.com", EXTENSION],
	]) {
		expect(insideExtensionPage(ancestors, EXTENSION)).toBe(false);
	}

	expect(
		insideExtensionPage(["chrome-extension://otherextensionotherextensionabcd"], EXTENSION),
	).toBe(false);
});

test("the Steam client stays off in any other robots.txt frame", async () => {
	const calls: Array<string> = [];

	const load = (ancestorOrigins: Array<string>) => {
		Object.assign(globalThis, {
			location: { ancestorOrigins },
			chrome: {
				runtime: {
					getURL: (path: string) => `${EXTENSION}/${path}`,
					connect: () => {
						calls.push("connect");

						return { onMessage: { addListener() {} } };
					},
					sendMessage: async ({ kind }: { kind: string }) => {
						calls.push(kind);

						return null;
					},
				},
			},
		});

		return import(`../src/steam_runtime/index.ts?${crypto.randomUUID()}`);
	};

	await load(["https://evil.com"]);
	await load([]);
	// Another Firefox add-on's page: its frames get our content script too.
	await load(["moz-extension://0b8e2c4a-1f3d-4e5a-9b6c-7d8e9f0a1b2c"]);
	expect(calls).toEqual([]);

	await load([EXTENSION]);
	expect(calls).toContain("connect");
});
