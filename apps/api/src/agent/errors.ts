/**
 * Why a turn failed and what to do about it, in the spirit of Hermes Agent's error classifier
 * (MIT, Nous Research): each kind gets a plain message and a recovery instead of a raw error.
 * Codex retries dropped model connections itself, so a turn-level retry is a second line.
 */
import { systemName } from "../slack/system"
import { LostSessionError } from "./acp"

/**
 * A turn for someone who hasn't connected their agent yet: ChatGPT for Codex (account.ts), their
 * Claude plan for Claude Code (claude.ts), or Google / Gemini API key for Antigravity (agy.ts).
 */
export class NotSignedInError extends Error {
	constructor(readonly agent: "codex" | "claude" | "agy" = "codex") {
		super(
			agent === "claude"
				? "Not signed in to Claude"
				: agent === "agy"
					? "Not signed in to Antigravity"
					: "Not signed in to ChatGPT",
		)
	}
}

/** Their ChatGPT plan hit a Codex usage limit (structured `usageLimitExceeded` or limit text). */
export class CodexLimitError extends Error {}

/** Their Claude plan hit a usage limit; the message is Claude Code's ("… resets 5pm"). */
export class ClaudeLimitError extends Error {}

/** Their Antigravity account or Gemini key hit a usage limit. */
export class AgyLimitError extends Error {}

export type Failure = {
	kind:
		| "auth"
		| "claude_auth"
		| "agy_auth"
		| "usage_limit"
		| "free_limit"
		| "rate_limit"
		| "overloaded"
		| "context_full"
		| "safety"
		| "lost_thread"
		| "transient"
		| "workspace"
		| "unknown"
	/** What the person sees, without the "Something went wrong" boilerplate. */
	message: string
	/** Try the turn again (after `retryAfterMs`). */
	retry: boolean
	retryAfterMs: number
	/** Start a fresh conversation with the agent; resuming this one would fail the same way. */
	resetThread: boolean
}

const fail = (
	kind: Failure["kind"],
	message: string,
	options: Partial<Failure> = {},
): Failure => ({
	kind,
	message,
	retry: false,
	retryAfterMs: 0,
	resetThread: false,
	...options,
})

const firstLine = (text: string) => text.trim().split("\n")[0]!.slice(0, 300)

/** Matches Codex / ChatGPT OAuth refresh-token failures that require signing in again. */
export const CODEX_AUTH_ERROR_PATTERN =
	/refresh token.*(?:revoked|expired|reused|invalid)|token could not be refreshed|refresh_token_(?:revoked|reused|expired|invalidated)|invalid_grant|please log out and sign in again/i

export function classify(error: unknown): Failure {
	if (error instanceof NotSignedInError && error.agent === "claude")
		return fail(
			"claude_auth",
			`Claude isn't connected. Connect it under Settings on ${systemName()}'s Home tab, then send your message again.`,
		)
	if (error instanceof NotSignedInError && error.agent === "agy")
		return fail(
			"agy_auth",
			`Antigravity isn't connected. Connect it under Settings on ${systemName()}'s Home tab, then send your message again.`,
		)
	if (error instanceof CodexLimitError) {
		const when = error.message.match(
			/try again at\s+([^.\n]+?)\s*\.?\s*$/im,
		)?.[1]
		return fail(
			"usage_limit",
			when
				? `Your ChatGPT plan hit its usage limit. It resets at ${when} UTC.`
				: "Your ChatGPT plan hit its usage limit. Try again later.",
		)
	}
	if (error instanceof ClaudeLimitError)
		return fail(
			"usage_limit",
			`Your Claude plan hit its usage limit. ${error.message}`,
		)
	if (error instanceof AgyLimitError)
		return fail(
			"usage_limit",
			`Your Antigravity account hit its usage limit. ${error.message}`,
		)
	if (error instanceof NotSignedInError)
		return fail(
			"auth",
			`ChatGPT isn't connected. Connect it under Settings on ${systemName()}'s Home tab, then send your message again.`,
		)
	if (error instanceof LostSessionError)
		return fail(
			"lost_thread",
			`${systemName()} lost track of this conversation.`,
			{
				retry: true,
				resetThread: true,
			},
		)
	if (error instanceof Bun.$.ShellError) {
		// Docker commands (creating the container, copying files in): usually a hiccup worth one retry.
		const detail = firstLine(error.stderr.toString() || error.message)
		return fail(
			"workspace",
			`Couldn't start your workspace (${detail}). Send your message again.`,
			{ retry: true, retryAfterMs: 5_000 },
		)
	}

	const text = error instanceof Error ? error.message : String(error)
	if (CODEX_AUTH_ERROR_PATTERN.test(text))
		return fail(
			"auth",
			`Your ChatGPT sign-in expired or was revoked. Connect it under Settings on ${systemName()}'s Home tab, then send your message again.`,
		)
	// OpenCode's free models; only those who picked OpenCode are held up, so no pause for everyone.
	if (/free usage limit/i.test(text))
		return fail(
			"free_limit",
			`OpenCode's free models hit their usage limit. Try again later, or switch to Codex under Settings on ${systemName()}'s Home tab.`,
		)
	if (/usage limit/i.test(text)) {
		const when = text.match(/try again at\s+([^.\n]+?)\s*\.?\s*$/im)?.[1]
		return fail(
			"usage_limit",
			when
				? `Your ChatGPT plan hit its usage limit. It resets at ${when} UTC.`
				: "Your ChatGPT plan hit its usage limit. Try again later.",
		)
	}
	if (/ran out of room|context window/i.test(text)) {
		return fail("context_full", "This thread got too long.", {
			retry: true,
			resetThread: true,
		})
	}
	if (
		/blocked by (?:our )?safety systems|safety_system|content_policy_violation/i.test(
			text,
		)
	) {
		return fail(
			"safety",
			"The model's safety filter blocked this request.",
			{
				retry: false,
				resetThread: true,
			},
		)
	}
	if (/\b429\b|too many requests|rate[_ ]?limit/i.test(text)) {
		return fail(
			"rate_limit",
			"Hit the model's rate limit (429). Wait a moment and send your message again.",
			{
				retry: true,
				retryAfterMs: 15_000,
			},
		)
	}
	if (/overloaded|\b529\b|\b503\b/i.test(text)) {
		return fail(
			"overloaded",
			"The model is temporarily overloaded. Wait a moment and send your message again.",
			{
				retry: true,
				retryAfterMs: 15_000,
			},
		)
	}
	const serverStatus = text.match(
		/(?:unexpected|last) status:?\s*(5\d\d)\b/i,
	)?.[1]
	if (serverStatus || /internal server error/i.test(text)) {
		return fail(
			"transient",
			serverStatus
				? `The model returned a server error (${serverStatus}). Send your message again.`
				: "The model returned a server error. Send your message again.",
			{
				retry: true,
				retryAfterMs: 15_000,
			},
		)
	}
	if (
		/stream disconnected|connection failed|exceeded retry limit|timed? ?out|ECONNRESET|socket hang up/i.test(
			text,
		)
	) {
		return fail(
			"transient",
			"Lost the connection to the model. Send your message again.",
			{
				retry: true,
				retryAfterMs: 15_000,
			},
		)
	}
	return fail("unknown", `Something went wrong: ${firstLine(text)}`)
}

/** Human-readable delay for retry notices ("15s", "2m 30s"). */
export function formatRetryDelay(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000))
	if (seconds < 60) return `${seconds}s`
	const mins = Math.floor(seconds / 60)
	const rem = seconds % 60
	return rem ? `${mins}m ${rem}s` : `${mins}m`
}

/** Short Slack progress step title while laddu waits to retry a failed turn attempt. */
export function retryStepTitle(
	failure: Failure,
	options?: { retrying?: boolean; attempt?: number; maxAttempts?: number },
): string {
	const reason =
		failure.kind === "rate_limit"
			? "Rate limited (429)"
			: failure.kind === "overloaded"
				? "Model overloaded"
				: failure.kind === "workspace"
					? "Workspace startup failed"
					: failure.kind === "context_full"
						? "Thread got too long"
						: failure.kind === "lost_thread"
							? "Lost conversation state"
							: /server error/i.test(failure.message)
								? "Model server error"
								: "Lost connection to model"
	if (options?.retrying) {
		const count =
			options.attempt && options.maxAttempts
				? ` (${options.attempt}/${options.maxAttempts})`
				: ""
		return failure.resetThread
			? `${reason} — starting fresh and retrying${count}`
			: `${reason} — retrying${count}`
	}
	const wait =
		failure.retryAfterMs > 0
			? ` in ${formatRetryDelay(failure.retryAfterMs)}`
			: ""
	return failure.resetThread
		? `${reason} — starting fresh and retrying${wait}`
		: `${reason} — retrying${wait}`
}

/**
 * After a usage-limit failure, skip background and scheduled Codex work for that person for a
 * while instead of spamming a limited account. Interactive turns always try Codex directly (it
 * fails fast on a real limit) and clear this pause as soon as a turn succeeds.
 */
const PAUSE_MS = 10 * 60 * 1000
const paused = new Map<string, { until: number; message: string }>()
const personKey = (person: { teamId: string; userId: string }) =>
	`${person.teamId}-${person.userId}`

export function pauseForUsageLimit(
	person: { teamId: string; userId: string },
	failure: Failure,
) {
	paused.set(personKey(person), {
		until: Date.now() + (failure.retryAfterMs || PAUSE_MS),
		message: failure.message,
	})
}

/** Clears an active usage-limit pause once a Codex turn succeeds again. */
export function clearUsagePause(person: { teamId: string; userId: string }) {
	paused.delete(personKey(person))
}

/** Their usage-limit message while paused, else null. */
export function usagePause(person: {
	teamId: string
	userId: string
}): string | null {
	const pause = paused.get(personKey(person))
	if (pause && Date.now() > pause.until) paused.delete(personKey(person))
	return paused.get(personKey(person))?.message ?? null
}
