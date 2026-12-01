import { expect, test } from "bun:test"
import { claudeRetryNotice, signInLink } from "./claude"

test("a sign-in that prints after its link still ends cleanly", async () => {
	// Like `claude auth login`: the link, a wait for the code, then "Login successful." and exit 0.
	const proc = Bun.spawn(
		[
			"sh",
			"-c",
			'echo "visit: https://claude.com/cai/oauth/authorize?code=true&state=abc"; read code; sleep 0.2; echo "Login successful."',
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	)
	expect(await signInLink(proc.stdout)).toBe(
		"https://claude.com/cai/oauth/authorize?code=true&state=abc",
	)
	proc.stdin.write("code#state\n")
	await proc.stdin.flush()
	proc.stdin.end()
	expect(await proc.exited).toBe(0)
	expect(proc.signalCode).toBeNull()
})

test("no sign-in link is an error that says what was printed instead", async () => {
	const proc = Bun.spawn(["sh", "-c", "echo 'Login failed: offline'"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	})
	await expect(signInLink(proc.stdout)).rejects.toThrow(
		"Login failed: offline",
	)
})

test("claudeRetryNotice formats api_retry events with reason, count, and delay", () => {
	expect(
		claudeRetryNotice({
			attempt: 2,
			max_retries: 5,
			retry_delay_ms: 15_000,
			error_status: 429,
			error: "rate_limit",
		}),
	).toEqual({
		title: "Rate limited (429) — retrying 2/5 in 15s",
		details: "HTTP 429 · rate_limit · retry_delay_ms=15000",
	})

	expect(
		claudeRetryNotice({
			attempt: 1,
			max_retries: 3,
			retry_delay_ms: 5_000,
			error_status: 529,
			error: "overloaded",
		}),
	).toEqual({
		title: "Model overloaded — retrying 1/3 in 5s",
		details: "HTTP 529 · overloaded · retry_delay_ms=5000",
	})
})
