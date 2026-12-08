import { expect, test } from "bun:test"
import { AppServer } from "./app-server"
import {
	codexErrorText,
	codexRetryNotice,
	codexRetryTracker,
	isCodexAuthError,
	isCodexUsageLimit,
	parseCodexRetryLog,
} from "./codex"
import type { Step } from "./steps"

test("codexRetryNotice surfaces 429 rate limits with retry attempt and raw details", () => {
	expect(
		codexRetryNotice({
			message: "Reconnecting... 2/5",
			codexErrorInfo: {
				responseStreamDisconnected: { httpStatusCode: 429 },
			},
			additionalDetails:
				"exceeded retry limit, last status: 429 Too Many Requests",
		}),
	).toEqual({
		title: "Rate limited (429) — retrying 2/5",
		details: "exceeded retry limit, last status: 429 Too Many Requests",
	})

	expect(
		codexRetryNotice({
			message: "Reconnecting... 1/5",
			codexErrorInfo: "rateLimitExceeded",
			additionalDetails: null,
		}),
	).toEqual({
		title: "Rate limited — retrying 1/5",
	})
})

test("codexRetryNotice distinguishes overload, 5xx server errors, and connection drops", () => {
	expect(
		codexRetryNotice({
			message: "Reconnecting... 1/5",
			codexErrorInfo: "serverOverloaded",
			additionalDetails: "503 Service Unavailable",
		}),
	).toEqual({
		title: "Model overloaded — retrying 1/5",
		details: "503 Service Unavailable",
	})

	expect(
		codexRetryNotice({
			message: "Reconnecting... 3/5",
			codexErrorInfo: {
				httpConnectionFailed: { httpStatusCode: 502 },
			},
		}),
	).toEqual({
		title: "Model server error (502) — retrying 3/5",
	})

	expect(
		codexRetryNotice({
			message: "Reconnecting... 1/5",
			codexErrorInfo: {
				responseStreamDisconnected: { httpStatusCode: null },
			},
		}),
	).toEqual({
		title: "Connection interrupted — retrying 1/5",
	})
})

test("isCodexUsageLimit detects structured usageLimitExceeded and text notices", () => {
	expect(
		isCodexUsageLimit({
			message: "Reconnecting... 1/5",
			codexErrorInfo: "usageLimitExceeded",
		}),
	).toBe(true)
	expect(
		isCodexUsageLimit({
			message: "Reconnecting... 1/5",
			additionalDetails: "You've hit your usage limit.",
		}),
	).toBe(true)
	expect(
		isCodexUsageLimit({
			message: "Reconnecting... 1/5",
			codexErrorInfo: "rateLimitExceeded",
			additionalDetails: "429 Too Many Requests",
		}),
	).toBe(false)
})

test("isCodexAuthError detects revoked refresh tokens and structured unauthorized errors", () => {
	expect(
		isCodexAuthError(
			"Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
		),
	).toBe(true)
	expect(
		isCodexAuthError({
			message:
				"Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
		}),
	).toBe(true)
	expect(
		isCodexAuthError({
			message: "Turn failed",
			additionalDetails: "refresh_token_reused",
		}),
	).toBe(true)
	expect(isCodexAuthError("refresh token was revoked")).toBe(true)
	expect(isCodexAuthError("token could not be refreshed")).toBe(true)
	expect(isCodexAuthError("invalid_grant")).toBe(true)
	expect(isCodexAuthError("Please log out and sign in again")).toBe(true)
	expect(
		isCodexAuthError({
			message: "Request failed",
			codexErrorInfo: "unauthorized",
		}),
	).toBe(true)
	expect(
		isCodexAuthError({
			message: "Request failed",
			codexErrorInfo: { unauthorized: {} },
		}),
	).toBe(true)

	expect(isCodexAuthError(null)).toBe(false)
	expect(isCodexAuthError(undefined)).toBe(false)
	expect(isCodexAuthError("")).toBe(false)
	expect(
		isCodexAuthError({
			message: "Reconnecting... 1/5",
			codexErrorInfo: "rateLimitExceeded",
			additionalDetails: "429 Too Many Requests",
		}),
	).toBe(false)
	expect(
		isCodexAuthError({
			message: "You've hit your usage limit.",
			codexErrorInfo: "usageLimitExceeded",
		}),
	).toBe(false)
	expect(isCodexAuthError("stream disconnected before completion")).toBe(
		false,
	)
})

test("codexErrorText combines message and additionalDetails without duplication", () => {
	expect(
		codexErrorText({
			message: "Reconnecting... 2/5",
			additionalDetails: "last status: 429 Too Many Requests",
		}),
	).toBe("Reconnecting... 2/5: last status: 429 Too Many Requests")
	expect(
		codexErrorText({
			message: "last status: 429 Too Many Requests",
			additionalDetails: "429 Too Many Requests",
		}),
	).toBe("last status: 429 Too Many Requests")
	expect(codexErrorText(null)).toBeNull()
})

test("codexRetryNotice includes a readable wait duration when delayMs is at least 1s", () => {
	expect(
		codexRetryNotice(
			{
				message: "Reconnecting... 1/5",
				additionalDetails:
					"exceeded retry limit, last status: 429 Too Many Requests",
			},
			{ delayMs: 509_999 },
		),
	).toEqual({
		title: "Rate limited (429) — retrying 1/5 in 8m 30s",
		details: "exceeded retry limit, last status: 429 Too Many Requests",
	})

	expect(
		codexRetryNotice(
			{
				message: "Reconnecting... 1/5",
				additionalDetails: "stream closed before response.completed",
			},
			{ delayMs: 250 },
		),
	).toEqual({
		title: "Connection interrupted — retrying 1/5",
		details: "stream closed before response.completed",
	})
})

test("parseCodexRetryLog parses ANSI-colored and plain responses_retry lines", () => {
	const ansiLine =
		"\u001b[2m2026-12-01T20:11:53.941863Z\u001b[0m \u001b[33m WARN\u001b[0m \u001b[2mcodex_core::responses_retry\u001b[0m\u001b[2m:\u001b[0m stream disconnected - retrying sampling request (1/5 in 509.999827421s)... \u001b[3mturn_id\u001b[0m\u001b[2m=\u001b[0m01a2333c-3313-7182-9f3f-14f5c32a8300 \u001b[3mretries\u001b[0m\u001b[2m=\u001b[0m1 \u001b[3mmax_retries\u001b[0m\u001b[2m=\u001b[0m5 \u001b[3msampling_error\u001b[0m\u001b[2m=\u001b[0mexceeded retry limit, last status: 429 Too Many Requests"
	expect(parseCodexRetryLog(ansiLine)).toEqual({
		attempt: "1/5",
		delayMs: 510_000,
		turnId: "01a2333c-3313-7182-9f3f-14f5c32a8300",
		error: "exceeded retry limit, last status: 429 Too Many Requests",
	})

	const msLine =
		"2026-12-01T20:11:53Z WARN codex_core::responses_retry: stream disconnected - retrying sampling request (1/5 in 250ms)... turn_id=t-1 retries=1 max_retries=5 sampling_error=503 Service Unavailable"
	expect(parseCodexRetryLog(msLine)).toEqual({
		attempt: "1/5",
		delayMs: 250,
		turnId: "t-1",
		error: "503 Service Unavailable",
	})

	expect(
		parseCodexRetryLog(
			"2026-12-01T20:11:04Z ERROR codex_app_server: Codex could not find bubblewrap on PATH.",
		),
	).toBeNull()
})

test("codexRetryTracker deduplicates stderr and JSON-RPC notices while preserving wait times", () => {
	const steps: Step[] = []
	const logs: string[] = []
	const tracker = codexRetryTracker(
		"turn-1",
		step => steps.push(step),
		notice => logs.push(notice.title),
	)

	// Stderr arrives first for 1/5 with Retry-After, then JSON-RPC arrives without delay: keep wait time, no dupes.
	tracker.report(
		{
			title: "Rate limited (429) — retrying 1/5 in 3m 26s",
			details: "429 Too Many Requests",
		},
		{ attempt: "1/5", delayMs: 206_000, source: "stderr" },
	)
	tracker.report(
		{
			title: "Rate limited (429) — retrying 1/5",
			details: "429 Too Many Requests",
		},
		{ attempt: "1/5", source: "rpc" },
	)
	expect(steps).toHaveLength(1)
	expect(logs).toEqual(["Rate limited (429) — retrying 1/5 in 3m 26s"])

	// JSON-RPC arrives first for 2/5 without delay, then stderr arrives with delay: upgrade in place.
	tracker.report(
		{
			title: "Rate limited (429) — retrying 2/5",
			details: "429 Too Many Requests",
		},
		{ attempt: "2/5", source: "rpc" },
	)
	tracker.report(
		{
			title: "Rate limited (429) — retrying 2/5 in 10m",
			details: "429 Too Many Requests",
		},
		{ attempt: "2/5", delayMs: 599_000, source: "stderr" },
	)
	expect(steps.map(s => [s.id, s.title, s.status])).toEqual([
		[
			"codex-retry-turn-1-1",
			"Rate limited (429) — retrying 1/5 in 3m 26s",
			"in_progress",
		],
		[
			"codex-retry-turn-1-1",
			"Rate limited (429) — retrying 2/5",
			"in_progress",
		],
		[
			"codex-retry-turn-1-1",
			"Rate limited (429) — retrying 2/5 in 10m",
			"in_progress",
		],
	])

	tracker.clear()
	expect(steps.at(-1)).toEqual({
		id: "codex-retry-turn-1-1",
		title: "Rate limited (429) — retrying 2/5 in 10m",
		status: "complete",
		notice: true,
	})

	// If a JSON-RPC retry clears before its trailing stderr line is read, ignore that stale line
	// without blocking a genuine subsequent retry.
	tracker.report(
		{
			title: "Connection interrupted — retrying 1/5",
			details: "stream closed",
		},
		{ attempt: "1/5", source: "rpc" },
	)
	tracker.clear()
	const beforeStale = steps.length
	tracker.report(
		{
			title: "Connection interrupted — retrying 1/5 in 2s",
			details: "stream closed",
		},
		{ attempt: "1/5", delayMs: 2_000, source: "stderr" },
	)
	expect(steps).toHaveLength(beforeStale)
	tracker.report(
		{
			title: "Rate limited (429) — retrying 1/5 in 3m",
			details: "429 Too Many Requests",
		},
		{ attempt: "1/5", delayMs: 180_000, source: "stderr" },
	)
	expect(steps.at(-1)).toEqual({
		id: "codex-retry-turn-1-3",
		title: "Rate limited (429) — retrying 1/5 in 3m",
		status: "in_progress",
		details: "429 Too Many Requests",
		notice: true,
	})
})

test("AppServer.listenStderr streams stderr lines without duplicating unterminated EOF text", async () => {
	const lines: string[] = []
	const server = new AppServer(
		[
			"sh",
			"-c",
			"printf 'first line\\nsecond ' >&2; sleep 0.02; printf 'line\\nlast line' >&2; exit 1",
		],
		{},
	)
	const unlisten = server.listenStderr(line => lines.push(line))
	const pending = server.request("ping", {}).catch((e: Error) => e.message)
	const code = await server.exited
	unlisten()

	expect(code).toBe(1)
	expect(lines).toEqual(["first line", "second line", "last line"])
	expect(await pending).toBe(
		"Codex app-server exited (1): first line\nsecond line\nlast line",
	)
})
