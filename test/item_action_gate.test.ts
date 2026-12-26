import { expect, test } from "bun:test";
import {
	COMPANION_ITEM_ACTIONS,
	CompanionCommand,
	companionEvidenceText,
} from "../vendor/types/companion/index";
import {
	allowedItemActions,
	type Approval,
	type Fetcher,
	EMPTY_GATE,
	fetchApproval,
	GATE_MAX_AGE_MS,
	GATE_RECHECK_MS,
	GATE_RETRY_MS,
	type GateState,
	IMPLEMENTED_ITEM_ACTIONS,
	needsFetch,
} from "../src/background/item_action_gate";

const ALL_ON = {
	"item.rename": true,
	"sticker.apply": true,
	"sticker.scrape": true,
	"keychain.apply": true,
	"keychain.remove": true,
	"craft.tradeup": true,
	"store.purchase": true,
};

const NOW = 1_800_000_000_000;

const ALL = new Set(COMPANION_ITEM_ACTIONS);

const approval = (fields: Partial<Approval> = {}): Approval => ({
	build: 100,
	fetchedAt: NOW,
	actions: ALL_ON,
	...fields,
});

const state = (fields: Partial<GateState> = {}): GateState => ({
	build: 100,
	approval: approval(),
	mismatched: [],
	...fields,
});

test("every item action has an encoder, so a full site approval allows them all", () => {
	expect(IMPLEMENTED_ITEM_ACTIONS).toEqual(ALL);
	expect(allowedItemActions(state(), NOW)).toEqual([...COMPANION_ITEM_ACTIONS]);
});

test("an approval for the running build allows its actions; name removal follows the name tag", () => {
	expect(allowedItemActions(state(), NOW, ALL)).toEqual([...COMPANION_ITEM_ACTIONS]);

	const actions = { ...ALL_ON, "item.rename": false, "craft.tradeup": false };

	expect(allowedItemActions(state({ approval: approval({ actions }) }), NOW, ALL)).toEqual([
		CompanionCommand.STICKER_APPLY,
		CompanionCommand.STICKER_SCRAPE,
		CompanionCommand.STICKER_SLAB,
		CompanionCommand.STICKER_UNSLAB,
		CompanionCommand.KEYCHAIN_APPLY,
		CompanionCommand.KEYCHAIN_REMOVE,
		CompanionCommand.STORE_PURCHASE,
		CompanionCommand.STORE_PURCHASE_FINALIZE,
	]);
});

test("finalizing a purchase follows the store.purchase switch", () => {
	const actions = { ...ALL_ON, "store.purchase": false };
	const allowed = allowedItemActions(state({ approval: approval({ actions }) }), NOW, ALL);

	expect(allowed).not.toContain(CompanionCommand.STORE_PURCHASE);
	expect(allowed).not.toContain(CompanionCommand.STORE_PURCHASE_FINALIZE);
});

test("fails closed: unknown build, no approval, another build, stale or future approval", () => {
	for (const closed of [
		EMPTY_GATE,
		state({ build: null }),
		state({ approval: null }),
		state({ build: 101 }),
		state({ approval: approval({ fetchedAt: NOW - GATE_MAX_AGE_MS - 1 }) }),
		state({ approval: approval({ fetchedAt: NOW + 1 }) }),
	]) {
		expect(allowedItemActions(closed, NOW, ALL)).toEqual([]);
	}

	expect(
		allowedItemActions(
			state({ approval: approval({ fetchedAt: NOW - GATE_MAX_AGE_MS }) }),
			NOW,
			ALL,
		),
	).toHaveLength(COMPANION_ITEM_ACTIONS.length);
});

test("slabbing follows the sticker apply switch, unslabbing the scrape switch", () => {
	const actions = { ...ALL_ON, "sticker.apply": false };
	const allowed = allowedItemActions(state({ approval: approval({ actions }) }), NOW, ALL);

	expect(allowed).not.toContain(CompanionCommand.STICKER_SLAB);
	expect(allowed).toContain(CompanionCommand.STICKER_UNSLAB);

	const noScrape = { ...ALL_ON, "sticker.scrape": false };

	expect(
		allowedItemActions(state({ approval: approval({ actions: noScrape }) }), NOW, ALL),
	).not.toContain(CompanionCommand.STICKER_UNSLAB);
});

test("a local mismatch switches that action off", () => {
	expect(
		allowedItemActions(state({ mismatched: [CompanionCommand.STICKER_APPLY] }), NOW, ALL),
	).not.toContain(CompanionCommand.STICKER_APPLY);
});

test("a fetch is needed for a known build without a fresh approval for it", () => {
	expect(needsFetch(state(), NOW)).toBe(false);
	expect(needsFetch(state({ build: null, approval: null }), NOW)).toBe(false);
	expect(needsFetch(state({ approval: null }), NOW)).toBe(true);
	expect(needsFetch(state({ build: 101 }), NOW)).toBe(true);
	expect(needsFetch(state(), NOW + GATE_MAX_AGE_MS + 1)).toBe(true);
	expect(needsFetch(state(), NOW - 1)).toBe(true);
});

test("an approval past the recheck age is fetched again before it is used", () => {
	expect(needsFetch(state(), NOW + GATE_RECHECK_MS)).toBe(false);
	expect(needsFetch(state(), NOW + GATE_RECHECK_MS + 1)).toBe(true);
});

test("a session start fetches even for the same build with a fresh approval", () => {
	expect(needsFetch(state(), NOW, Number.NEGATIVE_INFINITY, true)).toBe(true);
	expect(needsFetch(state({ build: null, approval: null }), NOW, 0, true)).toBe(false);
});

test("retry spacing holds for rechecks, session starts and failed fetches", () => {
	const later = NOW + GATE_RECHECK_MS + 1;

	expect(needsFetch(state(), later, later - GATE_RETRY_MS + 1)).toBe(false);
	expect(needsFetch(state(), later, later - GATE_RETRY_MS)).toBe(true);
	expect(needsFetch(state(), NOW, NOW - 1, true)).toBe(false);
	expect(needsFetch(state({ approval: null }), NOW, NOW - 1)).toBe(false);
	expect(needsFetch(state({ approval: null }), NOW, NOW - GATE_RETRY_MS)).toBe(true);
	// Spacing must never stall a recheck: the last attempt is always older than the recheck age.
	expect(GATE_RETRY_MS).toBeLessThan(GATE_RECHECK_MS);
});

test("a recheck honours a switch turned off, and a failed recheck turns everything off", async () => {
	const later = NOW + GATE_RECHECK_MS + 1;
	const gate = state();

	expect(needsFetch(gate, later, NOW)).toBe(true);

	const off = { ...ALL_ON, "item.rename": false };

	const answer =
		(body: unknown, status = 200): Fetcher =>
		async () =>
			new Response(JSON.stringify(body), { status });

	const rechecked = await fetchApproval(
		"https://site",
		100,
		() => later,
		answer({ actions: off }),
	);

	expect(allowedItemActions({ ...gate, approval: rechecked }, later, ALL)).not.toContain(
		CompanionCommand.ITEM_RENAME,
	);

	// The worker stores a failed fetch as a null approval.
	const failed = await fetchApproval("https://site", 100, () => later, answer({}, 503));

	expect(failed).toBeNull();
	expect(allowedItemActions({ ...gate, approval: failed }, later, ALL)).toEqual([]);
});

test("the approval fetch accepts only the exact response; anything else is null", async () => {
	const urls: Array<string> = [];

	const respond =
		(body: string, status = 200): Fetcher =>
		async (url) => {
			urls.push(String(url));

			return new Response(body, {
				status,
			});
		};

	expect(
		await fetchApproval(
			"https://site.test",
			100,
			() => NOW,
			respond(JSON.stringify({ actions: ALL_ON })),
		),
	).toEqual(approval());
	expect(urls).toEqual([
		`https://site.test/api/companion/item-actions?build=100&evidence=${companionEvidenceText()}`,
	]);

	for (const [body, status] of [
		[JSON.stringify({ actions: ALL_ON }), 404],
		["not json", 200],
		[JSON.stringify({ actions: { ...ALL_ON, "craft.tradeup": "yes" } }), 200],
		[JSON.stringify({ actions: { "item.rename": true } }), 200],
		[JSON.stringify({ actions: { ...ALL_ON, "patch.apply": true } }), 200],
		[JSON.stringify({ actions: ALL_ON, extra: 1 }), 200],
	] as const) {
		expect(
			await fetchApproval("https://site.test", 100, () => NOW, respond(body, status)),
		).toBeNull();
	}

	const failing: Fetcher = async () => {
		throw new TypeError("offline");
	};

	expect(await fetchApproval("https://site.test", 100, () => NOW, failing)).toBeNull();
});
