import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { sessionKey } from "../sessions"
import type { Trigger } from "./context"
import {
	cancelSignInContinuations,
	clearSignInContinuations,
	hasPendingSignIn,
	registerSignInResume,
	rememberAnyAgentSignIn,
	rememberToolSignIn,
	rememberTriggerSignIn,
	resumeAfterSignIn,
	SIGN_IN_CONTINUATION_TTL_MS,
	type PendingContinuation,
} from "./continuations"

const alice = { teamId: "T_TEAM", userId: "U_ALICE" }
const bob = { teamId: "T_TEAM", userId: "U_BOB" }

const makeTrigger = (overrides: Partial<Trigger> = {}): Trigger => ({
	channel: "C_GENERAL",
	ts: "1792100000.000100",
	threadTs: "1792100000.000001",
	isDm: false,
	teamId: alice.teamId,
	userId: alice.userId,
	text: "<@U_LADDU> summarize my emails",
	...overrides,
})

const resumed: PendingContinuation[] = []
const onResume = mock((entry: PendingContinuation) => {
	resumed.push(entry)
})

beforeEach(() => {
	resumed.length = 0
	onResume.mockClear()
	clearSignInContinuations()
	registerSignInResume(onResume)
})

afterEach(() => {
	clearSignInContinuations()
	registerSignInResume(null)
})

test.each(["codex", "claude", "agy"] as const)(
	"resumes original trigger once for agent sign-in provider %s",
	provider => {
		const trigger = makeTrigger({ text: `run with ${provider}` })
		const key = sessionKey(
			trigger.channel,
			trigger.threadTs!,
			trigger.userId,
		)
		rememberTriggerSignIn(provider, key, trigger)

		expect(hasPendingSignIn(key)).toBe(true)
		expect(resumeAfterSignIn(alice, provider)).toBe(true)
		expect(resumed).toHaveLength(1)
		expect(resumed[0]).toMatchObject({
			kind: "trigger",
			provider,
			person: alice,
			sessionKey: key,
			trigger,
		})
		// Single-use: a second sign-in completion does not re-run the request.
		expect(hasPendingSignIn(key)).toBe(false)
		expect(resumeAfterSignIn(alice, provider)).toBe(false)
		expect(resumed).toHaveLength(1)
	},
)

test.each(["microsoft", "slack"] as const)(
	"resumes follow-up answer turn once for mid-turn tool sign-in provider %s",
	provider => {
		const asker = {
			...alice,
			channel: "C_WORK",
			threadTs: "1792200000.000010",
		}
		const key = sessionKey(asker.channel, asker.threadTs, asker.userId)
		const prompt = `Connected ${provider}; carry on.`
		rememberToolSignIn(provider, asker, prompt)

		expect(hasPendingSignIn(key)).toBe(true)
		expect(resumeAfterSignIn(alice, provider)).toBe(true)
		expect(resumed).toHaveLength(1)
		expect(resumed[0]).toMatchObject({
			kind: "answer",
			provider,
			person: alice,
			sessionKey: key,
			asker,
			prompt,
		})
		// Single-use: second completion does not re-run.
		expect(resumeAfterSignIn(alice, provider)).toBe(false)
		expect(resumed).toHaveLength(1)
	},
)

test("binds continuation strictly to person and provider", () => {
	const trigger = makeTrigger()
	const key = sessionKey(trigger.channel, trigger.threadTs!, trigger.userId)
	rememberTriggerSignIn("codex", key, trigger)

	// Wrong person (different userId or different teamId) does not trigger or consume it.
	expect(resumeAfterSignIn(bob, "codex")).toBe(false)
	expect(
		resumeAfterSignIn({ teamId: "T_OTHER", userId: alice.userId }, "codex"),
	).toBe(false)
	// Wrong provider does not trigger or consume it.
	expect(resumeAfterSignIn(alice, "claude")).toBe(false)
	expect(resumeAfterSignIn(alice, "microsoft")).toBe(false)
	expect(resumed).toHaveLength(0)

	// Right person and provider still resumes the original trigger.
	expect(resumeAfterSignIn(alice, "codex")).toBe(true)
	expect(resumed).toHaveLength(1)
})

test("expires continuations after TTL so stale sign-ins do not replay old requests", () => {
	let now = 1_700_000_000_000
	const clock = spyOn(Date, "now").mockImplementation(() => now)
	try {
		const trigger = makeTrigger()
		const key = sessionKey(
			trigger.channel,
			trigger.threadTs!,
			trigger.userId,
		)
		rememberTriggerSignIn("claude", key, trigger)
		rememberToolSignIn(
			"microsoft",
			{ ...alice, channel: "D_ALICE", threadTs: "1792100000.000200" },
			"Connected Microsoft.",
		)

		now += SIGN_IN_CONTINUATION_TTL_MS + 1
		expect(hasPendingSignIn(key)).toBe(false)
		expect(resumeAfterSignIn(alice, "claude")).toBe(false)
		expect(resumeAfterSignIn(alice, "microsoft")).toBe(false)
		expect(resumed).toHaveLength(0)
	} finally {
		clock.mockRestore()
	}
})

test("honours Stop by cancelling continuations for that thread session only", () => {
	const thread1 = makeTrigger({
		channel: "C_ONE",
		threadTs: "1792100000.000001",
		ts: "1792100000.000002",
	})
	const thread2 = makeTrigger({
		channel: "C_TWO",
		threadTs: "1792100000.000010",
		ts: "1792100000.000011",
	})
	const key1 = sessionKey(thread1.channel, thread1.threadTs!, alice.userId)
	const key2 = sessionKey(thread2.channel, thread2.threadTs!, alice.userId)
	const bobKey1 = sessionKey(thread1.channel, thread1.threadTs!, bob.userId)

	rememberTriggerSignIn("codex", key1, thread1)
	rememberToolSignIn(
		"microsoft",
		{ ...alice, channel: thread1.channel, threadTs: thread1.threadTs! },
		"Connected Microsoft.",
	)
	rememberToolSignIn(
		"slack",
		{ ...alice, channel: thread2.channel, threadTs: thread2.threadTs! },
		"Connected Slack.",
	)
	rememberTriggerSignIn(
		"codex",
		bobKey1,
		makeTrigger({
			userId: bob.userId,
			channel: thread1.channel,
			threadTs: thread1.threadTs!,
		}),
	)

	// Stopping Alice in thread1 cancels both of Alice's pending sign-ins in thread1.
	expect(cancelSignInContinuations(key1)).toBe(true)
	// Calling cancel again returns false (nothing left to cancel).
	expect(cancelSignInContinuations(key1)).toBe(false)

	expect(resumeAfterSignIn(alice, "codex")).toBe(false)
	expect(resumeAfterSignIn(alice, "microsoft")).toBe(false)

	// Alice's continuation in thread2 and Bob's continuation in thread1 remain intact.
	expect(resumeAfterSignIn(alice, "slack")).toBe(true)
	expect(resumeAfterSignIn(bob, "codex")).toBe(true)
	expect(resumed).toHaveLength(2)
})

test("Stop returns false when the only continuation for the session has already expired", () => {
	let now = 1_700_000_000_000
	const clock = spyOn(Date, "now").mockImplementation(() => now)
	try {
		const trigger = makeTrigger()
		const key = sessionKey(
			trigger.channel,
			trigger.threadTs!,
			trigger.userId,
		)
		rememberTriggerSignIn("agy", key, trigger)
		now += SIGN_IN_CONTINUATION_TTL_MS + 1
		expect(cancelSignInContinuations(key)).toBe(false)
	} finally {
		clock.mockRestore()
	}
})

test("replaces an older pending continuation for the same person and provider", () => {
	const first = makeTrigger({
		ts: "1792100000.000100",
		text: "first request",
	})
	const second = makeTrigger({
		channel: "C_SECOND",
		threadTs: "1792100000.000200",
		ts: "1792100000.000201",
		text: "second request",
	})
	const key1 = sessionKey(first.channel, first.threadTs!, alice.userId)
	const key2 = sessionKey(second.channel, second.threadTs!, alice.userId)

	rememberTriggerSignIn("codex", key1, first)
	rememberTriggerSignIn("codex", key2, second)

	expect(hasPendingSignIn(key1)).toBe(false)
	expect(hasPendingSignIn(key2)).toBe(true)
	expect(resumeAfterSignIn(alice, "codex")).toBe(true)
	expect(resumed).toHaveLength(1)
	expect(resumed[0]).toMatchObject({
		kind: "trigger",
		sessionKey: key2,
		trigger: second,
	})
})

test("returns false if no resume handler is registered or handler declines", () => {
	const trigger = makeTrigger()
	const key = sessionKey(trigger.channel, trigger.threadTs!, trigger.userId)

	registerSignInResume(null)
	rememberTriggerSignIn("codex", key, trigger)
	expect(resumeAfterSignIn(alice, "codex")).toBe(false)

	registerSignInResume(() => false)
	rememberTriggerSignIn("codex", key, trigger)
	expect(resumeAfterSignIn(alice, "codex")).toBe(false)
})

test("rememberAnyAgentSignIn queues all three agents and clears siblings when one connects", () => {
	const trigger = makeTrigger({ text: "first message" })
	const key = sessionKey(trigger.channel, trigger.threadTs!, trigger.userId)

	rememberAnyAgentSignIn(key, trigger)
	expect(hasPendingSignIn(key)).toBe(true)

	expect(resumeAfterSignIn(alice, "claude")).toBe(true)
	expect(resumed).toHaveLength(1)
	expect(resumed[0]).toMatchObject({
		kind: "trigger",
		provider: "claude",
		switchAgent: true,
		sessionKey: key,
		trigger,
	})
	// Sibling providers for the same session were cleared when Claude connected.
	expect(hasPendingSignIn(key)).toBe(false)
	expect(resumeAfterSignIn(alice, "codex")).toBe(false)
	expect(resumeAfterSignIn(alice, "agy")).toBe(false)

	// STOP cancels all three.
	rememberAnyAgentSignIn(key, trigger)
	expect(cancelSignInContinuations(key)).toBe(true)
	expect(hasPendingSignIn(key)).toBe(false)
})
