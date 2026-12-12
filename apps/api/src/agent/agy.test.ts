import { expect, test } from "bun:test"
import type { AcpSessionInfo } from "./acp"
import {
	agyLimitErrorFrom,
	agySignInLink,
	assertNotAgyQuotaReply,
	parseAgyModels,
} from "./agy"
import { AgyLimitError, classify, NotSignedInError } from "./errors"

test("a sign-in that prints after its link still ends cleanly", async () => {
	// Like `agy acp --login`: the link, a wait for the code, then confirmation and exit 0.
	const proc = Bun.spawn(
		[
			"sh",
			"-c",
			'echo "Open this link: https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz"; read code; sleep 0.2; echo "Logged in."',
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	)
	expect(await agySignInLink(proc.stdout)).toBe(
		"https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz",
	)
	proc.stdin.write("4/0A-sample-code\n")
	await proc.stdin.flush()
	proc.stdin.end()
	expect(await proc.exited).toBe(0)
	expect(proc.signalCode).toBeNull()
})

test("a sign-in link split across multiple stdout chunks resolves complete before EOF", async () => {
	const proc = Bun.spawn(
		[
			"sh",
			"-c",
			'printf "Open: https://accounts.google.com/o/oauth2/auth?client_id=abc"; sleep 0.05; printf "&redirect_uri=https%%3A%%2F%%2Fantigravity.google%%2Foauth-callback"; sleep 0.05; printf "&state=xyz\\nEnter code: "; read code; echo "ok"',
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	)
	expect(await agySignInLink(proc.stdout)).toBe(
		"https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz",
	)
	proc.stdin.write("code\n")
	await proc.stdin.flush()
	proc.stdin.end()
	expect(await proc.exited).toBe(0)
	expect(proc.signalCode).toBeNull()
})

test("no sign-in link is an error that says what was printed instead", async () => {
	const proc = Bun.spawn(["sh", "-c", "echo 'login cancelled: offline'"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	})
	await expect(agySignInLink(proc.stdout)).rejects.toThrow(
		"login cancelled: offline",
	)
})

test("parseAgyModels extracts models, sorted thinking levels, and default selection", () => {
	const session: AcpSessionInfo = {
		sessionId: "sess-1",
		images: true,
		models: {
			currentModelId: "gemini-3.1-pro-low",
			availableModels: [
				{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
				{
					modelId: "gemini-4-neon-xhigh",
					name: "Gemini 4 Neon (XHigh)",
				},
				{
					modelId: "gemini-4-neon-medium",
					name: "Gemini 4 Neon (Medium)",
				},
				{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
				{
					modelId: "gemini-3.1-pro-high",
					name: "Gemini 3.1 Pro (High)",
				},
				{ modelId: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
			],
		},
		configOptions: [
			{
				id: "model",
				name: "Model",
				category: "model",
				type: "select",
				currentValue: "gemini-3.1-pro",
				options: [
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
				],
			},
			{
				id: "thought_level",
				name: "Thinking Level",
				category: "thought_level",
				type: "select",
				currentValue: "low",
				options: [
					{ value: "low", name: "Low" },
					{ value: "high", name: "High" },
				],
			},
		],
	}
	expect(parseAgyModels(session)).toEqual([
		{
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			description: "",
			efforts: [
				{ id: "low", description: "" },
				{ id: "medium", description: "" },
				{ id: "high", description: "" },
				{ id: "xhigh", description: "" },
			],
			defaultEffort: "high",
			fast: false,
			images: true,
		},
		{
			id: "gemini-3.1-pro",
			name: "Gemini 3.1 Pro",
			description: "",
			efforts: [
				{ id: "low", description: "" },
				{ id: "high", description: "" },
			],
			defaultEffort: "low",
			fast: false,
			images: true,
			isDefault: true,
		},
	])
})

test("Antigravity auth and quota errors classify cleanly", () => {
	const auth = classify(new NotSignedInError("agy"))
	expect(auth.kind).toBe("agy_auth")
	expect(auth.message).toContain("Antigravity isn't connected")

	const limit = classify(new AgyLimitError("RESOURCE_EXHAUSTED"))
	expect(limit.kind).toBe("usage_limit")
	expect(limit.message).toContain("Antigravity")
	expect(limit.message).toContain("RESOURCE_EXHAUSTED")
})

test("Antigravity quota-reached reply text throws AgyLimitError instead of posting as a normal answer", () => {
	for (const reply of [
		"⚠ Individual quota reached for Gemini 4 Neon (High). Resets in 45m.",
		"⚠️ Individual quota reached. Try again in 10 minutes.",
		":warning: Quota exceeded for this model.",
		"Quota reached — resets in 20m.",
	]) {
		let caught: unknown
		try {
			assertNotAgyQuotaReply(reply, 0)
		} catch (error) {
			caught = error
		}
		expect(caught).toBeInstanceOf(AgyLimitError)
		expect(classify(caught).kind).toBe("usage_limit")
	}

	// Normal warnings without quota language, replies with outbox files, and regular answers pass through.
	expect(() =>
		assertNotAgyQuotaReply("⚠ Back up the database before migrating.", 0),
	).not.toThrow()
	expect(() =>
		assertNotAgyQuotaReply(
			"⚠ Individual quota reached for Gemini 4 Neon (High).",
			1,
		),
	).not.toThrow()
	expect(() =>
		assertNotAgyQuotaReply("Here is the weekly summary.", 0),
	).not.toThrow()

	expect(
		agyLimitErrorFrom(new Error("Individual quota reached")),
	).toBeInstanceOf(AgyLimitError)
	expect(agyLimitErrorFrom(new Error("RESOURCE_EXHAUSTED"))).toBeInstanceOf(
		AgyLimitError,
	)
	expect(agyLimitErrorFrom(new Error("random network error"))).toBeNull()
})

test("Antigravity gets a private MCP config with only this turn's selected keys", async () => {
	const home = `/tmp/laddu-agy-conn-${crypto.randomUUID()}`
	const connections = Bun.fileURLToPath(
		new URL("../../runtime/connections", import.meta.url),
	)
	const run = (
		args: string[],
		stdin?: string,
		keys?: { API_TOKEN?: string; HEADER_KEY?: string },
	) =>
		Bun.spawn([connections, ...args], {
			env: {
				...Bun.env,
				HOME: home,
				PATH: `${home}:${Bun.env.PATH}`,
				API_TOKEN: "",
				HEADER_KEY: "",
				LADDU_CALLER: "ambient-only",
				...keys,
			},
			stdin: stdin ? new Response(stdin) : "ignore",
			stdout: "pipe",
			stderr: "pipe",
		})
	try {
		const configDir = `${home}/.gemini/config`
		const appData = `${home}/.gemini/antigravity-cli`
		await Bun.$`mkdir -p ${configDir} ${appData}`.quiet()
		const agy = `${home}/agy`
		await Bun.write(
			agy,
			`#!/bin/sh
set -eu
test "$2" = --gemini-dir
test "$(readlink "$3/antigravity-cli")" = "$HOME/.gemini/antigravity-cli"
cat "$3/config/mcp_config.json"
`,
		)
		await Bun.$`chmod +x ${agy}`.quiet()
		expect(
			await run(["key", "save", "API_TOKEN"], "personal-token\n").exited,
		).toBe(0)
		expect(
			await run([
				"mcp",
				"add",
				"docs",
				"--url",
				"https://mcp.example.com",
				"--bearer",
				"API_TOKEN",
				"--header",
				"X-API-Key=HEADER_KEY",
				"--header",
				"X-Unrelated=LADDU_CALLER",
			]).exited,
		).toBe(0)
		expect(
			await run([
				"mcp",
				"add",
				"local",
				"--command",
				"my-mcp --flag",
				"--env",
				"API_TOKEN",
			]).exited,
		).toBe(0)
		const runSession = async (keys?: {
			API_TOKEN?: string
			HEADER_KEY?: string
		}) => {
			const keyArgs = Object.keys(keys ?? {}).flatMap(name => [
				"--key",
				name,
			])
			const proc = run(["agy-run", ...keyArgs, "acp"], undefined, keys)
			const out = await new Response(proc.stdout).text()
			expect(await proc.exited).toBe(0)
			return JSON.parse(out).mcpServers
		}
		const [channel, elsewhere, ambiguous] = await Promise.all([
			runSession({
				API_TOKEN: "channel-token",
				HEADER_KEY: "shared-header",
			}),
			runSession({ API_TOKEN: "personal-token" }),
			runSession(),
		])
		expect(channel).toEqual({
			docs: {
				serverUrl: "https://mcp.example.com",
				headers: {
					"X-API-Key": "shared-header",
					Authorization: "Bearer channel-token",
				},
			},
			local: {
				command: "my-mcp",
				args: ["--flag"],
				env: { API_TOKEN: "channel-token" },
			},
		})
		expect(elsewhere.docs.headers).toEqual({
			Authorization: "Bearer personal-token",
		})
		expect(elsewhere.local.env).toEqual({ API_TOKEN: "personal-token" })
		expect(ambiguous.docs.headers).toEqual({})
		expect(ambiguous.local.env).toEqual({})
		expect(await Bun.file(`${home}/.laddu/agy-mcp.json`).exists()).toBe(
			false,
		)
	} finally {
		await Bun.$`rm -rf ${home}`.quiet().nothrow()
	}
})
