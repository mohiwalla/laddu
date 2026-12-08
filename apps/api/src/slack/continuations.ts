/**
 * Pending sign-in continuations: when laddu asks someone to sign in mid-request (ChatGPT, Claude,
 * Antigravity, Microsoft, or Slack), it remembers the person, thread and request in memory so
 * finishing sign-in picks up automatically instead of making them send their message again.
 *
 * Each entry is bound to one (person, provider), expires after 15 minutes (matching the sign-in
 * links/codes), is single-use, and is cancelled if the person clicks or types Stop in that thread.
 */
import { sessionKey as makeSessionKey } from "../sessions"
import type { Trigger } from "./context"

export type TriggerSignInProvider = "codex" | "claude" | "agy"
export type ToolSignInProvider = "microsoft" | "slack"
export type SignInProvider = TriggerSignInProvider | ToolSignInProvider

export type Person = { teamId: string; userId: string }
export type Asker = Person & { channel: string; threadTs: string }

export type TriggerContinuation = {
	kind: "trigger"
	provider: TriggerSignInProvider
	person: Person
	sessionKey: string
	trigger: Trigger
	/** Switch their saved agent preference to `provider` before resuming (used by the multi-provider picker). */
	switchAgent?: boolean
	createdAt: number
	expiresAt: number
}

export type AnswerContinuation = {
	kind: "answer"
	provider: ToolSignInProvider
	person: Person
	sessionKey: string
	asker: Asker
	prompt: string
	createdAt: number
	expiresAt: number
}

export type PendingContinuation = TriggerContinuation | AnswerContinuation

type ResumeHandler = (entry: PendingContinuation) => boolean | void

/** Matches the 15-minute window of device codes, paste-code sign-ins and OAuth states. */
export const SIGN_IN_CONTINUATION_TTL_MS = 15 * 60_000

const pending = new Map<string, PendingContinuation>()
let resumeHandler: ResumeHandler | null = null

const entryKey = (person: Person, provider: SignInProvider) =>
	`${person.teamId}:${person.userId}:${provider}`

function prune(now = Date.now()) {
	for (const [id, entry] of pending)
		if (entry.expiresAt <= now) pending.delete(id)
}

/** Registers the handler invoked when a sign-in completes with an active pending continuation. */
export function registerSignInResume(handler: ResumeHandler | null): void {
	resumeHandler = handler
}

const AGENT_PROVIDERS: readonly TriggerSignInProvider[] = [
	"codex",
	"claude",
	"agy",
]

/** Remembers a turn that failed before running because the person isn't signed in to their agent. */
export function rememberTriggerSignIn(
	provider: TriggerSignInProvider,
	sessionKey: string,
	trigger: Trigger,
	ttlMs = SIGN_IN_CONTINUATION_TTL_MS,
	switchAgent = false,
): void {
	const now = Date.now()
	prune(now)
	const person: Person = { teamId: trigger.teamId, userId: trigger.userId }
	pending.set(entryKey(person, provider), {
		kind: "trigger",
		provider,
		person,
		sessionKey,
		trigger,
		...(switchAgent ? { switchAgent: true } : {}),
		createdAt: now,
		expiresAt: now + ttlMs,
	})
}

/**
 * Remembers a turn waiting on the multi-provider connect picker (ChatGPT, Claude, or Antigravity).
 * Whichever provider they connect switches their saved agent to that provider and clears the siblings.
 */
export function rememberAnyAgentSignIn(
	sessionKey: string,
	trigger: Trigger,
	ttlMs = SIGN_IN_CONTINUATION_TTL_MS,
): void {
	for (const provider of AGENT_PROVIDERS)
		rememberTriggerSignIn(provider, sessionKey, trigger, ttlMs, true)
}

/** Remembers a mid-turn integration sign-in (`ms connect`, `ado connect`, `slack connect`/`dm`). */
export function rememberToolSignIn(
	provider: ToolSignInProvider,
	asker: Asker,
	prompt: string,
	ttlMs = SIGN_IN_CONTINUATION_TTL_MS,
): void {
	const now = Date.now()
	prune(now)
	const person: Person = { teamId: asker.teamId, userId: asker.userId }
	const sessionKey = makeSessionKey(
		asker.channel,
		asker.threadTs,
		asker.userId,
	)
	pending.set(entryKey(person, provider), {
		kind: "answer",
		provider,
		person,
		sessionKey,
		asker: {
			teamId: asker.teamId,
			userId: asker.userId,
			channel: asker.channel,
			threadTs: asker.threadTs,
		},
		prompt,
		createdAt: now,
		expiresAt: now + ttlMs,
	})
}

/** Whether this session is waiting on a sign-in started since `since`. */
export function hasPendingSignIn(sessionKey: string, since = 0): boolean {
	prune()
	for (const entry of pending.values())
		if (entry.sessionKey === sessionKey && entry.createdAt >= since)
			return true
	return false
}

/** Cancels any pending sign-in continuations for this session (e.g. on Stop). */
export function cancelSignInContinuations(sessionKey: string): boolean {
	prune()
	let cancelled = false
	for (const [id, entry] of pending) {
		if (entry.sessionKey !== sessionKey) continue
		pending.delete(id)
		cancelled = true
	}
	return cancelled
}

/**
 * Resumes the pending continuation for `(person, provider)` if present and unexpired.
 * Single-use: removes the entry before invoking the handler. Returns true if resumed.
 */
export function resumeAfterSignIn(
	person: Person,
	provider: SignInProvider,
): boolean {
	prune()
	const id = entryKey(person, provider)
	const entry = pending.get(id)
	if (!entry) return false
	pending.delete(id)
	if (entry.kind === "trigger" && entry.switchAgent) {
		for (const sibling of AGENT_PROVIDERS) {
			const siblingId = entryKey(person, sibling)
			const candidate = pending.get(siblingId)
			if (
				candidate?.kind === "trigger" &&
				candidate.switchAgent &&
				candidate.sessionKey === entry.sessionKey
			)
				pending.delete(siblingId)
		}
	}
	if (!resumeHandler) return false
	return resumeHandler(entry) !== false
}

/** Drops all pending sign-in continuations (for tests). */
export function clearSignInContinuations(): void {
	pending.clear()
}
