// oxlint-disable-next-line typescript/no-explicit-any -- listener parameter lists vary per event
type Events = Record<string, (...args: any[]) => void>;

/** The `on` / `once` / `removeListener` subset of Node's EventEmitter that the session uses. */
export class Emitter<E extends Events> {
	readonly #listeners = new Map<keyof E, Set<E[keyof E]>>();

	on<K extends keyof E>(event: K, listener: E[K]) {
		const set = this.#listeners.get(event) ?? new Set();
		set.add(listener);
		this.#listeners.set(event, set);

		return this;
	}

	once<K extends keyof E>(event: K, listener: E[K]) {
		// SAFETY: forwards exactly the arguments the event carries.
		const wrapped = ((...args: Parameters<E[K]>) => {
			this.removeListener(event, wrapped);
			listener(...args);
		}) as E[K];

		return this.on(event, wrapped);
	}

	removeListener<K extends keyof E>(event: K, listener: E[K]) {
		this.#listeners.get(event)?.delete(listener);

		return this;
	}

	protected emit<K extends keyof E>(event: K, ...args: Parameters<E[K]>) {
		for (const listener of Array.from(this.#listeners.get(event) ?? [])) listener(...args);
	}
}
