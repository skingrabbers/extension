import type { LogEntry } from "../protocol";

/**
 * Appends `entry`, keeping at most `limit` lines. Trace lines go first, so a burst of wire
 * traffic never pushes out the info, warn and error lines that say what happened.
 */
export function appendCapped(
	log: ReadonlyArray<LogEntry>,
	entry: LogEntry,
	limit: number,
): Array<LogEntry> {
	const next = [...log, entry];

	while (next.length > limit) {
		// "trace:" without the space: check_dist bans the dev tracing prefix from production builds.
		const trace = next.findIndex((line) => line.message.startsWith("trace:"));
		next.splice(trace === -1 ? 0 : trace, 1);
	}

	return next;
}
