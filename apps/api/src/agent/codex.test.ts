import { expect, test } from "bun:test"
import { codexErrorText, codexRetryNotice, isCodexUsageLimit } from "./codex"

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
