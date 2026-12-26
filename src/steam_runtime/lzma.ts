// Valve's LZMA blobs (the GC store price sheet): a 17-byte header ("LZMA", u32 decoded size,
// u32 compressed size, 5 property bytes) then a raw LZMA1 stream. The decoder is a port of the
// LZMA SDK's public-domain reference decoder (LzmaSpec.cpp, Igor Pavlov) for a known output size.

const PROB_INIT = 1024;

const STATES = 12;

const POS_BITS_MAX = 4;

class RangeDecoder {
	#range = 0xffffffff;
	#code = 0;
	#at: number;
	readonly #bytes: Uint8Array;

	constructor(bytes: Uint8Array, at: number) {
		this.#bytes = bytes;
		this.#at = at + 1;

		if (bytes[at] !== 0) throw new RangeError("LZMA stream does not start with 0");

		for (let i = 0; i < 4; i++) this.#code = ((this.#code << 8) | this.#byte()) >>> 0;

		if (this.#code === this.#range) throw new RangeError("LZMA stream is corrupt");
	}

	#byte() {
		if (this.#at >= this.#bytes.length) throw new RangeError("LZMA stream ended early");

		return this.#bytes[this.#at++] ?? 0;
	}

	#normalize() {
		if (this.#range >= 0x1000000) return;
		this.#range = (this.#range << 8) >>> 0;
		this.#code = ((this.#code << 8) | this.#byte()) >>> 0;
	}

	direct(bits: number) {
		let result = 0;

		for (let i = 0; i < bits; i++) {
			this.#range >>>= 1;
			let bit = 0;

			if (this.#code >= this.#range) {
				this.#code -= this.#range;
				bit = 1;
			}

			result = ((result << 1) | bit) >>> 0;
			this.#normalize();
		}

		return result;
	}

	bit(probs: Uint16Array, index: number) {
		const p = probs[index] ?? 0;
		const bound = (this.#range >>> 11) * p;
		let bit: number;

		if (this.#code < bound) {
			probs[index] = p + ((2048 - p) >>> 5);
			this.#range = bound;
			bit = 0;
		} else {
			probs[index] = p - (p >>> 5);
			this.#code -= bound;
			this.#range -= bound;
			bit = 1;
		}

		this.#normalize();

		return bit;
	}

	tree(probs: Uint16Array, base: number, bits: number) {
		let m = 1;

		for (let i = 0; i < bits; i++) m = (m << 1) | this.bit(probs, base + m);

		return m - (1 << bits);
	}

	reverse(probs: Uint16Array, base: number, bits: number) {
		let m = 1;
		let symbol = 0;

		for (let i = 0; i < bits; i++) {
			const bit = this.bit(probs, base + m);
			m = (m << 1) | bit;
			symbol |= bit << i;
		}

		return symbol;
	}
}

const probs = (size: number) => new Uint16Array(size).fill(PROB_INIT);

/** choice, choice2, low[16] and mid[16] 3-bit trees, high 8-bit tree. */
function lengthDecoder(rc: RangeDecoder) {
	const choice = probs(2);
	const low = probs(16 << 3);
	const mid = probs(16 << 3);
	const high = probs(256);

	return (posState: number) => {
		if (rc.bit(choice, 0) === 0) return rc.tree(low, posState << 3, 3);

		if (rc.bit(choice, 1) === 0) return 8 + rc.tree(mid, posState << 3, 3);

		return 16 + rc.tree(high, 0, 8);
	};
}

/** Decodes a raw LZMA1 stream at `at` to exactly `size` bytes. */
export function lzmaDecode(
	bytes: Uint8Array,
	at: number,
	properties: Uint8Array,
	size: number,
): Uint8Array {
	let d = properties[0] ?? 0;

	if (d >= 9 * 5 * 5) throw new RangeError("LZMA properties are invalid");
	const lc = d % 9;
	d = Math.floor(d / 9);
	const lp = d % 5;
	const pb = Math.floor(d / 5);
	const view = new DataView(properties.buffer, properties.byteOffset, properties.byteLength);
	const dictionary = Math.max(view.getUint32(1, true), 4096);

	const out = new Uint8Array(size);
	const rc = new RangeDecoder(bytes, at);
	const literals = probs(0x300 << (lc + lp));
	const isMatch = probs(STATES << POS_BITS_MAX);
	const isRep = probs(STATES);
	const isRepG0 = probs(STATES);
	const isRepG1 = probs(STATES);
	const isRepG2 = probs(STATES);
	const isRep0Long = probs(STATES << POS_BITS_MAX);
	const posSlots = probs(4 << 6);
	const posDecoders = probs(1 + 128 - 14);
	const align = probs(1 << 4);
	const length = lengthDecoder(rc);
	const repLength = lengthDecoder(rc);

	let pos = 0;
	let state = 0;
	let rep0 = 0;
	let rep1 = 0;
	let rep2 = 0;
	let rep3 = 0;

	const byteBack = (distance: number) => out[pos - distance] ?? 0;

	const distance = (len: number) => {
		const slot = rc.tree(posSlots, Math.min(len, 3) << 6, 6);

		if (slot < 4) return slot;
		const direct = (slot >>> 1) - 1;
		let dist = ((2 | (slot & 1)) << direct) >>> 0;

		if (slot < 14) return dist + rc.reverse(posDecoders, dist - slot, direct);
		dist += rc.direct(direct - 4) * 16;

		return dist + rc.reverse(align, 0, 4);
	};

	while (pos < size) {
		const posState = pos & ((1 << pb) - 1);

		if (rc.bit(isMatch, (state << POS_BITS_MAX) + posState) === 0) {
			const previous = pos > 0 ? byteBack(1) : 0;
			const base = 0x300 * (((pos & ((1 << lp) - 1)) << lc) + (previous >>> (8 - lc)));
			let symbol = 1;

			if (state >= 7) {
				let match = byteBack(rep0 + 1);

				while (symbol < 0x100) {
					const matchBit = (match >>> 7) & 1;
					match <<= 1;
					const bit = rc.bit(literals, base + ((1 + matchBit) << 8) + symbol);
					symbol = (symbol << 1) | bit;

					if (matchBit !== bit) break;
				}
			}

			while (symbol < 0x100) symbol = (symbol << 1) | rc.bit(literals, base + symbol);
			out[pos++] = symbol - 0x100;
			state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
			continue;
		}

		let len: number;

		if (rc.bit(isRep, state) !== 0) {
			if (pos === 0) throw new RangeError("LZMA stream is corrupt");

			if (rc.bit(isRepG0, state) === 0) {
				if (rc.bit(isRep0Long, (state << POS_BITS_MAX) + posState) === 0) {
					state = state < 7 ? 9 : 11;
					out[pos] = byteBack(rep0 + 1);
					pos++;
					continue;
				}
			} else {
				let dist: number;

				if (rc.bit(isRepG1, state) === 0) dist = rep1;
				else {
					if (rc.bit(isRepG2, state) === 0) dist = rep2;
					else {
						dist = rep3;
						rep3 = rep2;
					}

					rep2 = rep1;
				}

				rep1 = rep0;
				rep0 = dist;
			}

			len = repLength(posState);
			state = state < 7 ? 8 : 11;
		} else {
			rep3 = rep2;
			rep2 = rep1;
			rep1 = rep0;
			len = length(posState);
			state = state < 7 ? 7 : 10;
			rep0 = distance(len);

			// The end marker; this decoder expects the size to end the stream instead.
			if (rep0 === 0xffffffff) throw new RangeError("LZMA stream ended early");

			if (rep0 >= dictionary || rep0 >= pos) throw new RangeError("LZMA stream is corrupt");
		}

		for (let i = len + 2; i > 0; i--) {
			if (pos >= size) throw new RangeError("LZMA stream is longer than its size");
			out[pos] = byteBack(rep0 + 1);
			pos++;
		}
	}

	return out;
}

/** Valve's `LZMA` header and stream, as in the GC price sheet. */
export function decodeValveLzma(bytes: Uint8Array): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	if (bytes.length < 17 || new TextDecoder().decode(bytes.subarray(0, 4)) !== "LZMA")
		throw new RangeError("Not a Valve LZMA blob");
	const size = view.getUint32(4, true);
	const compressed = view.getUint32(8, true);

	if (17 + compressed > bytes.length) throw new RangeError("Valve LZMA blob is truncated");

	return lzmaDecode(bytes.subarray(0, 17 + compressed), 17, bytes.subarray(12, 17), size);
}
