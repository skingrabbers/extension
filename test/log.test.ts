import { expect, jest, test } from "bun:test";
import { appendCapped } from "../src/background/log";
import type { LogEntry } from "../src/protocol";

const line = (message: string, level: LogEntry["level"] = "info"): LogEntry => ({
	at: 0,
	level,
	message,
});

test("a trace burst evicts older trace lines, never the lines that say what happened", () => {
	let log: Array<LogEntry> = [
		line("store.purchase: item 1200 ×1 requested"),
		line("trace: GC send 2510 (20 bytes)"),
	];

	for (let index = 0; index < 500; index++)
		log = appendCapped(log, line(`trace: GC recv 23 (${index} bytes)`), 5);
	log = appendCapped(log, line("store.purchase: no GC answer in 15000 ms", "warn"), 5);

	expect(log.map((entry) => entry.message)).toEqual([
		"store.purchase: item 1200 ×1 requested",
		"trace: GC recv 23 (497 bytes)",
		"trace: GC recv 23 (498 bytes)",
		"trace: GC recv 23 (499 bytes)",
		"store.purchase: no GC answer in 15000 ms",
	]);
});

test("the runtime collapses a burst of trace lines into counts before relaying them", async () => {
	const relayed: Array<string> = [];

	Object.assign(globalThis, {
		chrome: {
			runtime: {
				sendMessage: async ({ message }: { message: string }) => relayed.push(message),
			},
		},
	});
	jest.spyOn(console, "info").mockImplementation(() => {});
	jest.useFakeTimers();

	try {
		const { trace, TRACE_LINES_PER_WINDOW, TRACE_WINDOW_MS } =
			await import("../src/steam_runtime/relay");

		for (let index = 0; index < 409; index++) {
			trace("CM recv 5453 (53 bytes)");
			trace("GC recv 23 (34 bytes)");
		}

		for (let index = 0; index < TRACE_LINES_PER_WINDOW + 5; index++)
			trace(`GC recv 21 (${index} bytes)`);

		jest.advanceTimersByTime(TRACE_WINDOW_MS);

		expect(relayed).toHaveLength(TRACE_LINES_PER_WINDOW + 3);
		expect(relayed.slice(0, 2)).toEqual([
			"trace: CM recv 5453 (53 bytes)",
			"trace: GC recv 23 (34 bytes)",
		]);
		expect(relayed.slice(-3)).toEqual([
			"trace: CM recv 5453 (53 bytes) ×408 more",
			"trace: GC recv 23 (34 bytes) ×408 more",
			`trace: 7 other lines in ${TRACE_WINDOW_MS} ms not shown`,
		]);
	} finally {
		jest.useRealTimers();
	}
});
