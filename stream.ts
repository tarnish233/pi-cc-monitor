/**
 * Line splitting, event batching and flood detection.
 *
 * Claude Code: "Stdout lines within 200ms are batched into a single
 * notification, so multiline output from a single event groups naturally."
 *
 * Notifications are capped the way Claude Code caps them: a line keeps at
 * most 500 characters, a notification at most 3000, and a line that never
 * ends keeps only its last megabyte. Blank lines are not events.
 *
 * The rate limiter is Claude Code's: a burst of 10 notifications, then one
 * every 2 seconds, and a monitor whose output stays over that budget for 30
 * seconds is stopped.
 */

import { StringDecoder } from "node:string_decoder";

/** Claude Code truncates a single line to this many characters. */
export const MAX_LINE_CHARS = 500;
/** Claude Code truncates a single notification to this many characters. */
export const MAX_BATCH_CHARS = 3000;
/** Claude Code keeps at most this much of a line that has not ended yet. */
export const MAX_PARTIAL_LINE_CHARS = 1_048_576;
/** The marker Claude Code appends to truncated output. */
export const TRUNCATED = "...(truncated)";

export interface BatcherOptions {
	/** Lines arriving within this window are merged into one notification. */
	windowMs: number;
	/** Called with the batched lines (capped) and the number of events they hold. */
	onBatch: (lines: string[], count: number) => void;
	/** Called for every line, before batching. */
	onLine?: (line: string) => void;
	maxLineChars?: number;
	maxBatchChars?: number;
	maxPartialLineChars?: number;
}

/** Keep clipping from leaving an unmatched UTF-16 surrogate. */
function safePrefix(text: string, chars: number): string {
	let end = Math.max(0, Math.floor(chars));
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return text.slice(0, end);
}

/** Keep a tail slice from starting on the low half of a split surrogate pair. */
export function safeSuffix(text: string, chars: number): string {
	let start = Math.max(0, text.length - Math.floor(chars));
	const first = text.charCodeAt(start);
	if (first >= 0xdc00 && first <= 0xdfff) start++;
	return text.slice(start);
}

/** Bound composed event lines, including separators and the truncation marker. */
export function capEventLines(lines: string[], maxChars = MAX_BATCH_CHARS): string[] {
	const cap = Math.max(0, Math.floor(maxChars));
	if (lines.join("\n").length <= cap) return lines;
	const clipped: string[] = [];
	const budget = Math.max(0, cap - TRUNCATED.length - 1);
	let size = 0;
	for (const line of lines) {
		const separator = clipped.length ? 1 : 0;
		const remaining = budget - size - separator;
		if (remaining <= 0) break;
		const text = safePrefix(line, remaining);
		clipped.push(text);
		size += separator + text.length;
		if (text.length < line.length) break;
	}
	return clipped.length ? [...clipped, TRUNCATED] : [TRUNCATED.slice(0, cap)];
}

export class LineBatcher {
	private buffer = "";
	private pending: string[] = [];
	/** Total events since the last flush; most are counted, not retained. */
	private pendingCount = 0;
	/** Joined length of the retained prefix, separators included. */
	private pendingChars = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	/** Keeps a multi-byte character that is split across two chunks intact. */
	private decoder = new StringDecoder("utf8");
	private closed = false;

	constructor(private readonly options: BatcherOptions) {}

	/** Feed raw output. Ignored once the batcher is closed. */
	push(chunk: string | Buffer): void {
		if (this.closed) return;
		this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			this.accept(this.buffer.slice(0, index));
			this.buffer = this.buffer.slice(index + 1);
			index = this.buffer.indexOf("\n");
		}
		const cap = this.options.maxPartialLineChars ?? MAX_PARTIAL_LINE_CHARS;
		if (this.buffer.length > cap) this.buffer = safeSuffix(this.buffer, cap);
	}

	/** A WebSocket text frame is one event, even when it contains newlines. */
	pushEvent(frame: string): void {
		if (!this.closed) this.accept(frame, false);
	}

	/** Emit whatever is pending right away. */
	flush(): void {
		this.clearTimer();
		if (!this.pendingCount) return;
		const pending = this.pending;
		const count = this.pendingCount;
		this.pending = [];
		this.pendingCount = 0;
		this.pendingChars = 0;
		this.options.onBatch(capEventLines(pending, this.options.maxBatchChars ?? MAX_BATCH_CHARS), count);
	}

	/** Take the pending final batch without publishing it before the terminal result. */
	drain(): { lines: string[]; count: number } | undefined {
		if (this.closed) return undefined;
		const rest = this.buffer + this.decoder.end();
		this.buffer = "";
		if (rest) this.accept(rest);
		this.clearTimer();
		const pending = this.pending;
		const count = this.pendingCount;
		this.pending = [];
		this.pendingCount = 0;
		this.pendingChars = 0;
		return count ? { lines: capEventLines(pending, this.options.maxBatchChars ?? MAX_BATCH_CHARS), count } : undefined;
	}

	/** Restore a drained event batch from the same observation after reload. */
	restoreBatch(batch: { lines: string[]; count: number }): void {
		this.pending = batch.lines;
		this.pendingCount = batch.count;
		this.pendingChars = batch.lines.join("\n").length;
		this.schedule();
	}

	/** An explicit policy update discards unpublished old output, not the raw log. */
	discard(): void {
		this.clearTimer();
		this.pending = [];
		this.pendingCount = 0;
		this.pendingChars = 0;
		this.buffer = "";
		this.decoder = new StringDecoder("utf8");
	}

	/** Drop anything pending and ignore all later output. */
	close(): void {
		this.closed = true;
		this.clearTimer();
		this.pending = [];
		this.pendingCount = 0;
		this.pendingChars = 0;
		this.buffer = "";
	}

	private accept(raw: string, trim = true): void {
		const line = trim ? raw.trimEnd() : raw;
		if (trim && !line) return;
		this.options.onLine?.(line);
		this.pendingCount++;
		// A burst can outrun the flush timer, so retain only the prefix
		// capEventLines can read: through the first line that overflows the
		// batch cap. Every later event is counted, not kept in memory.
		const batchCap = Math.max(0, Math.floor(this.options.maxBatchChars ?? MAX_BATCH_CHARS));
		if (this.pendingChars <= batchCap) {
			const cap = this.options.maxLineChars ?? MAX_LINE_CHARS;
			const display = line.length > cap ? `${safePrefix(line, cap - TRUNCATED.length)}${TRUNCATED.slice(0, Math.max(0, cap))}` : line;
			// Detach the kept line from a giant frame's V8 slice backing; the
			// UTF-16 roundtrip copies code units exactly, lone surrogates included.
			this.pending.push(Buffer.from(display, "utf16le").toString("utf16le"));
			this.pendingChars += (this.pending.length > 1 ? 1 : 0) + display.length;
		}
		this.schedule();
	}

	private schedule(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.flush();
		}, this.options.windowMs);
		this.timer.unref?.();
	}

	private clearTimer(): void {
		if (!this.timer) return;
		clearTimeout(this.timer);
		this.timer = null;
	}
}

/** Claude Code's notification budget: a burst of 10, then one every 2 seconds. */
export const BUCKET_CAPACITY = 10;
export const TOKEN_REFILL_MS = 2_000;
/** Suppression that goes on for longer than this is a firehose: the monitor is stopped. */
export const SUSTAINED_SUPPRESSION_KILL_MS = 30_000;
/** A pause this long since the last suppressed batch starts a fresh suppression window. */
export const QUIET_GAP_MS = TOKEN_REFILL_MS * 3;

export interface RateLimiterOptions {
	capacity?: number;
	refillMs?: number;
	killAfterMs?: number;
	quietGapMs?: number;
	now?: () => number;
}

export interface RateLimiterCheckpoint {
	tokens: number; refilledAt: number; pending: number;
	suppressionStart?: number; lastSuppressedAt?: number;
}

export type RateVerdict =
	| { deliver: true; suppressed: number }
	| { deliver: false; flood: boolean; suppressedForMs: number };

/**
 * Claude Code's monitor rate limit. Every batch costs one token from a bucket
 * of 10 that refills one token every 2 seconds. A batch without a token is
 * suppressed; the next batch that gets through reports how many events were
 * suppressed in between. When suppression lasts longer than 30 seconds the
 * monitor is a firehose and should be stopped.
 */
export class RateLimiter {
	private tokens: number;
	private refilledAt: number;
	/** Events suppressed since the last batch that got through. */
	private pending = 0;
	private suppressionStart: number | undefined;
	private lastSuppressedAt: number | undefined;

	constructor(private readonly options: RateLimiterOptions = {}, state?: RateLimiterCheckpoint) {
		this.tokens = state?.tokens ?? options.capacity ?? BUCKET_CAPACITY;
		this.refilledAt = state?.refilledAt ?? this.now();
		this.pending = state?.pending ?? 0;
		this.suppressionStart = state?.suppressionStart;
		this.lastSuppressedAt = state?.lastSuppressedAt;
	}

	checkpoint(): RateLimiterCheckpoint {
		const { tokens, refilledAt, pending, suppressionStart, lastSuppressedAt } = this;
		return { tokens, refilledAt, pending, suppressionStart, lastSuppressedAt };
	}

	/** Ask to deliver a batch of `count` events. */
	take(count: number): RateVerdict {
		const now = this.now();
		this.refill(now);
		if (this.tokens > 0) {
			this.tokens -= 1;
			const suppressed = this.pending;
			this.pending = 0;
			const quietGap = this.options.quietGapMs ?? QUIET_GAP_MS;
			if (this.lastSuppressedAt !== undefined && now - this.lastSuppressedAt > quietGap) {
				this.suppressionStart = undefined;
			}
			return { deliver: true, suppressed };
		}
		this.pending += count;
		this.lastSuppressedAt = now;
		this.suppressionStart ??= now;
		const suppressedForMs = now - this.suppressionStart;
		return {
			deliver: false,
			flood: suppressedForMs > (this.options.killAfterMs ?? SUSTAINED_SUPPRESSION_KILL_MS),
			suppressedForMs,
		};
	}

	private refill(now: number): void {
		const refillMs = this.options.refillMs ?? TOKEN_REFILL_MS;
		const earned = Math.floor((now - this.refilledAt) / refillMs);
		if (earned <= 0) return;
		this.tokens = Math.min(this.options.capacity ?? BUCKET_CAPACITY, this.tokens + earned);
		this.refilledAt += earned * refillMs;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}
}
