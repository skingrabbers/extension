import { afterEach, expect, test } from "bun:test";
import { CompanionCommand, CompanionErrorCode } from "../vendor/types/companion/index";
import { siteOrigin, siteOriginPatterns } from "../scripts/site_origins";
import { originAllowed, prepareCommand, sitePortAllowed } from "../src/background/site_bridge";

const PROD = [siteOriginPatterns(false), siteOrigin(false)] as const;

const DEV = [siteOriginPatterns(true), siteOrigin(true)] as const;

afterEach(() => {
	delete process.env.SG_COMPANION_SITE_ORIGIN;
});

test("production builds allow exactly the production origin", () => {
	expect(PROD[0]).toEqual(["https://skingrabbers.com/*"]);
	expect(DEV[0]).toEqual(["https://skingrabbers.com/*", "http://localhost/*"]);
	// Item action approvals come from an origin the bridge already trusts.
	expect(originAllowed(siteOrigin(false), ...PROD)).toBe(true);
	expect(originAllowed(siteOrigin(true), ...DEV)).toBe(true);
});

test("origin allowlist", () => {
	expect(originAllowed("https://skingrabbers.com", ...PROD)).toBe(true);
	expect(originAllowed("http://localhost:5173", ...PROD)).toBe(false);
	expect(originAllowed("http://localhost:5173", ...DEV)).toBe(true);

	for (const origin of [
		undefined,
		"https://evil.com",
		"https://skingrabbers.com.evil.com",
		"https://evil.skingrabbers.com",
		"http://skingrabbers.com",
		"http://localhost.evil.com:5173",
		"http://localhost:5173.evil.com",
		"https://localhost:5173",
		// The browser injects the content script on any port of the host; only ours is the site.
		"https://skingrabbers.com:8443",
		"https://skingrabbers.com:443",
	]) {
		expect(originAllowed(origin, ...PROD)).toBe(false);
		expect(originAllowed(origin, ...DEV)).toBe(false);
	}
});

test("SG_COMPANION_SITE_ORIGIN adds exactly its origin to a dev build and nothing to production", () => {
	process.env.SG_COMPANION_SITE_ORIGIN = "https://example.test:9443";
	const dev = [siteOriginPatterns(true), siteOrigin(true)] as const;
	const production = [siteOriginPatterns(false), siteOrigin(false)] as const;

	// Firefox takes no port in a manifest pattern.
	expect(dev[0]).toEqual([...DEV[0], "https://example.test/*"]);
	expect(production).toEqual(PROD);

	for (const origin of ["https://example.test:9443", "https://skingrabbers.com"])
		expect(originAllowed(origin, ...dev)).toBe(true);

	for (const origin of [
		"https://example.test:8443",
		"https://example.test",
		"http://example.test:9443",
		"https://skingrabbers.com:9443",
	])
		expect(originAllowed(origin, ...dev)).toBe(false);
	expect(originAllowed("https://example.test:9443", ...production)).toBe(false);
});

test("site ports only from our content script in an allowed top frame", () => {
	const ID = "abcdefghijklmnopabcdefghijklmnop";
	const site = { id: ID, tab: {}, frameId: 0, origin: "https://skingrabbers.com" };

	expect(sitePortAllowed(site, ID, ...PROD)).toBe(true);
	expect(sitePortAllowed({ ...site, origin: "http://localhost:5173" }, ID, ...DEV)).toBe(true);

	for (const sender of [
		undefined,
		{ ...site, id: "otherextensionotherextensionabcd" },
		{ ...site, tab: undefined },
		{ ...site, frameId: 3 },
		{ ...site, frameId: undefined },
		{ ...site, origin: undefined },
		{ ...site, origin: "https://evil.com" },
		{ ...site, origin: "http://localhost:5173" },
		{ ...site, origin: "https://skingrabbers.com:8443" },
	]) {
		expect(sitePortAllowed(sender, ID, ...PROD)).toBe(false);
	}
});

test("malformed messages get INVALID_ARGS", () => {
	for (const message of [
		null,
		"status",
		{ v: 1, id: "a", cmd: "nope", args: {} },
		{ v: 2, id: "a", cmd: "status", args: {} },
		{ v: 1, id: "a", cmd: "casket.contents", args: { casketId: "-1" } },
		{ v: 1, id: "a", cmd: "login.start", args: { method: "password" } },
	]) {
		const prepared = prepareCommand(message);

		expect("reply" in prepared && !prepared.reply.ok && prepared.reply.error.code).toBe(
			CompanionErrorCode.INVALID_ARGS,
		);
	}
});

test("read commands are forwarded", () => {
	expect(prepareCommand({ v: 1, id: "a", cmd: "status", args: {} })).toEqual({
		forward: { v: 1, id: "a", cmd: CompanionCommand.STATUS, args: {} },
	});
});

test("casket moves and item actions are forwarded to the worker's gates; others are rejected", () => {
	const forward = (cmd: CompanionCommand, args: unknown) =>
		"forward" in prepareCommand({ v: 1, id: "m", cmd, args });

	expect(
		forward(CompanionCommand.CASKET_MOVE, { casketId: "1", itemIds: ["2"], direction: "in" }),
	).toBe(true);
	expect(forward(CompanionCommand.ITEM_RENAME, { nameTagId: "1", itemId: "2", name: "x" })).toBe(
		true,
	);

	const prepared = prepareCommand({
		v: 1,
		id: "p",
		cmd: CompanionCommand.PATCH_REMOVE,
		args: { itemId: "2", slot: 0 },
	});

	expect("reply" in prepared && !prepared.reply.ok && prepared.reply.error.message).toBe(
		"patch.remove is not implemented",
	);
});
