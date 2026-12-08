import { expect, test } from "bun:test"
import {
	AgyLimitError,
	ClaudeLimitError,
	classify,
	clearUsagePause,
	CodexLimitError,
	formatRetryDelay,
	markUsagePauseNotified,
	parseUsagePauseMs,
	pauseForUsageLimit,
	retryStepTitle,
	shouldNotifyUsagePause,
	usagePause,
} from "./errors"

test("classifies 429 and rate limits explicitly instead of as generic connection drops", () => {
	for (const message of [
		"exceeded retry limit, last status: 429 Too Many Requests",
		"unexpected status 429",
		"rate_limit_error: too many requests",
	]) {
		const failure = classify(new Error(message))
		expect(failure.kind).toBe("rate_limit")
		expect(failure.message).toContain("rate limit (429)")
		expect(failure.retry).toBe(true)
		expect(failure.retryAfterMs).toBe(15_000)
	}
})

test("classifies model overload separately from connection loss", () => {
	for (const message of [
		"overloaded_error: Overloaded",
		"unexpected status 529",
		"last status: 503 Service Unavailable",
	]) {
		const failure = classify(new Error(message))
		expect(failure.kind).toBe("overloaded")
		expect(failure.message).toContain("overloaded")
		expect(failure.retry).toBe(true)
	}
})

test("classifies 5xx server errors with status code when present", () => {
	const withCode = classify(new Error("unexpected status 502 Bad Gateway"))
	expect(withCode.kind).toBe("transient")
	expect(withCode.message).toContain("server error (502)")
	expect(withCode.retry).toBe(true)

	const generic = classify(new Error("Internal Server Error"))
	expect(generic.kind).toBe("transient")
	expect(generic.message).toContain("server error")
	expect(generic.retry).toBe(true)
})

test("keeps hard ChatGPT usage limits non-retryable ahead of 429/rate-limit rules", () => {
	const failure = classify(
		new Error("You've hit your usage limit (429). Try again at 14:30."),
	)
	expect(failure.kind).toBe("usage_limit")
	expect(failure.retry).toBe(false)
	expect(failure.message).toContain("14:30 UTC")

	const typed = classify(
		new CodexLimitError("Reconnecting... 1/5: 429 Too Many Requests"),
	)
	expect(typed.kind).toBe("usage_limit")
	expect(typed.retry).toBe(false)
	expect(typed.message).toContain("usage limit")
})

test("keeps stream disconnects and timeouts as transient connection errors", () => {
	const failure = classify(new Error("stream disconnected before completion"))
	expect(failure.kind).toBe("transient")
	expect(failure.message).toContain("Lost the connection")
	expect(failure.retry).toBe(true)
})

test("classifies transient DNS and network connection errors as retryable transient", () => {
	for (const message of [
		"API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)",
		"getaddrinfo ENOTFOUND api.anthropic.com",
		"connect ECONNREFUSED 127.0.0.1:443",
		"connect ENETUNREACH 1.2.3.4:443",
		"connect EHOSTUNREACH 1.2.3.4:443",
	]) {
		const failure = classify(new Error(message))
		expect(failure.kind).toBe("transient")
		expect(failure.retry).toBe(true)
		expect(failure.retryAfterMs).toBe(15_000)
		expect(failure.message).toContain("Lost the connection")
	}
})

test("classifies revoked or unrefreshable ChatGPT refresh tokens as auth errors", () => {
	for (const message of [
		"Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
		"refresh token was revoked",
		"refresh_token_reused",
		"token could not be refreshed",
		"invalid_grant",
		"Please log out and sign in again",
	]) {
		const failure = classify(new Error(message))
		expect(failure.kind).toBe("auth")
		expect(failure.retry).toBe(false)
		expect(failure.resetThread).toBe(false)
		expect(failure.message).toContain(
			"ChatGPT sign-in expired or was revoked",
		)
	}

	const unknown = classify(new Error("unexpected parser failure"))
	expect(unknown.kind).toBe("unknown")
})

test("classifies safety-system blocks and resets the thread without retrying", () => {
	for (const message of [
		"This request was blocked by our safety systems. Reason: Potentially unintended activity.",
		"Request blocked by safety systems",
		"safety_system: request rejected",
		"content_policy_violation",
	]) {
		const failure = classify(new Error(message))
		expect(failure.kind).toBe("safety")
		expect(failure.retry).toBe(false)
		expect(failure.resetThread).toBe(true)
		expect(failure.message).toBe(
			"The model's safety filter blocked this request.",
		)
	}
})

test("formats retry delays and retry step titles cleanly", () => {
	expect(formatRetryDelay(5_000)).toBe("5s")
	expect(formatRetryDelay(15_000)).toBe("15s")
	expect(formatRetryDelay(120_000)).toBe("2m")
	expect(formatRetryDelay(158_000)).toBe("2m 38s")

	const rateLimit = classify(new Error("last status: 429 Too Many Requests"))
	expect(retryStepTitle(rateLimit)).toBe(
		"Rate limited (429) — retrying in 15s",
	)
	expect(
		retryStepTitle(rateLimit, {
			retrying: true,
			attempt: 2,
			maxAttempts: 2,
		}),
	).toBe("Rate limited (429) — retrying (2/2)")

	const overloaded = classify(new Error("overloaded_error"))
	expect(retryStepTitle(overloaded)).toBe(
		"Model overloaded — retrying in 15s",
	)

	const contextFull = classify(new Error("context window exceeded"))
	expect(retryStepTitle(contextFull)).toBe(
		"Thread got too long — starting fresh and retrying",
	)
})

test("usage pauses are scoped per (user, agent), parse reset hints, and deduplicate notices per window", () => {
	const person = { teamId: "T_ERR", userId: `U_${crypto.randomUUID()}` }
	try {
		const agyFailure = classify(
			new AgyLimitError(
				"⚠ Individual quota reached for Gemini 4 Neon (High). Resets in 45m.",
			),
		)
		const claudeFailure = classify(
			new ClaudeLimitError("Limit reached, try again in 10 minutes."),
		)
		const opencodeFailure = classify(
			new Error("Hit OpenCode free usage limit"),
		)
		expect(opencodeFailure.kind).toBe("free_limit")

		pauseForUsageLimit(person, agyFailure, "agy")
		expect(usagePause(person, "agy")).toContain("Antigravity")
		expect(usagePause(person, "codex")).toBeNull()
		expect(usagePause(person)).toBeNull()
		expect(usagePause(person, "claude")).toBeNull()
		expect(usagePause(person, "opencode")).toBeNull()

		// Notice deduplication within an active pause window.
		expect(shouldNotifyUsagePause(person, "agy")).toBe(true)
		markUsagePauseNotified(person, "agy")
		expect(shouldNotifyUsagePause(person, "agy")).toBe(false)
		// Re-pausing during the same active window preserves the notified flag.
		pauseForUsageLimit(person, agyFailure, "agy")
		expect(shouldNotifyUsagePause(person, "agy")).toBe(false)

		// Other engines track independently.
		pauseForUsageLimit(person, claudeFailure, "claude")
		pauseForUsageLimit(person, opencodeFailure, "opencode")
		pauseForUsageLimit(person, classify(new CodexLimitError("usage limit")))
		expect(usagePause(person, "claude")).toContain("Claude")
		expect(usagePause(person, "opencode")).toContain("OpenCode")
		expect(usagePause(person)).toContain("ChatGPT")
		expect(shouldNotifyUsagePause(person, "claude")).toBe(true)

		// Clearing one engine leaves the others paused, and a subsequent pause notifies again.
		clearUsagePause(person, "agy")
		expect(usagePause(person, "agy")).toBeNull()
		expect(usagePause(person, "claude")).not.toBeNull()
		pauseForUsageLimit(person, agyFailure, "agy")
		expect(shouldNotifyUsagePause(person, "agy")).toBe(true)

		// Reset-hint duration parsing and 60-minute cap.
		expect(parseUsagePauseMs("Resets in 45m.")).toBe(45 * 60 * 1000)
		expect(parseUsagePauseMs("Try again in 10 minutes.")).toBe(
			10 * 60 * 1000,
		)
		expect(parseUsagePauseMs("Resets in 3 hours.")).toBe(60 * 60 * 1000)
		expect(parseUsagePauseMs("Resets in 1h30m")).toBe(60 * 60 * 1000)
		expect(parseUsagePauseMs("Resets in 5 months")).toBeNull()
		expect(parseUsagePauseMs("Try again later.")).toBeNull()
	} finally {
		for (const agent of ["codex", "claude", "agy", "opencode"])
			clearUsagePause(person, agent)
	}
})
