import { afterAll, beforeEach, expect, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import type { PendingContinuation } from "../slack/continuations"

// Keep sign-ins created by these tests away from any deployment's tokens.
const dataDir = (await Bun.$`mktemp -d`.text()).trim()
const previousDataDir = Bun.env.DATA_DIR
Bun.env.DATA_DIR = dataDir
const { callerCredential, startBotApi } = await import("./bot-api")
const { sendDesktopLink } = await import("./desktop")
const { oauthCallback } = await import("../slack/user-tokens")
const microsoft = await import("../integrations/microsoft")
const {
	clearApprovals,
	forgetWords,
	hearWords,
	registerApprovals,
	resetApprovalsCache,
} = await import("../slack/approvals")
const { sessionKey } = await import("../sessions")
const { setPreferences } = await import("../preferences")
const { clearTurnAttribution, setTurnAttribution } =
	await import("../attribution")
const { setSystemName } = await import("../slack/system")
const { clearSignInContinuations, registerSignInResume } =
	await import("../slack/continuations")
if (previousDataDir === undefined) delete Bun.env.DATA_DIR
else Bun.env.DATA_DIR = previousDataDir

const caller = {
	teamId: "T00000001",
	userId: "U00000001",
	channel: "D00000001",
	threadTs: "1792100000.000001",
	scheduled: false,
}
const settings = {
	clientId: "test-client",
	clientSecret: "test-secret",
	redirectUrl: "https://laddu.example.com/slack/oauth",
}
const posts: Record<string, unknown>[] = []
const ephemerals: Record<string, unknown>[] = []
const updates: Record<string, unknown>[] = []
const opens: Record<string, unknown>[] = []
const slackCalls: { method: string; args: Record<string, unknown> }[] = []
const client = {
	apiCall: async (method: string, args: Record<string, unknown>) => {
		slackCalls.push({ method, args })
		return {
			ok: true,
			ts: "1792100000.000010",
			response_metadata: { next_cursor: "next" },
		}
	},
	users: {
		info: async ({ user }: { user: string }) => ({
			user: {
				id: user,
				team_id: caller.teamId,
				real_name: "Test Person",
				profile: { email: "person@example.com" },
			},
		}),
	},
	chat: {
		postMessage: async (args: Record<string, unknown>) => {
			posts.push(args)
			return {
				ok: true,
				ts: `1792100000.${String(posts.length).padStart(6, "0")}`,
			}
		},
		update: async (args: Record<string, unknown>) => {
			updates.push(args)
			return { ok: true }
		},
		postEphemeral: async (args: Record<string, unknown>) => {
			ephemerals.push(args)
			return { ok: true }
		},
	},
	conversations: {
		info: async () => ({
			channel: { id: caller.channel, is_member: true },
		}),
		members: async () => ({ members: [caller.userId] }),
		open: async (args: Record<string, unknown>) => {
			opens.push(args)
			return { channel: { id: "D00000002" } }
		},
	},
} as unknown as App["client"]
const { SlackAutomations } = await import("../slack/automations")
const { SlackForms } = await import("../slack/forms")
const slackFeatures = {
	automations: new SlackAutomations(client, "U_LADDU", {
		file: `${dataDir}/rules.json`,
	}),
	forms: new SlackForms(client, `${dataDir}/forms.json`),
}
const api = startBotApi("127.0.0.1", {
	client,
	slack: slackFeatures,
	config: {
		desktop: true,
		desktopViewer: {
			publicUrl: "https://desktop.example.com",
			tailnetUsers: new Map<string, string>(),
		},
		slackSignIn: settings,
		microsoft: {
			clientId: "test-ms-client",
			tenant: "organizations",
			graphScopes: [],
		},
		codeCommit: {
			profiles: { [caller.userId]: "test-aws" },
			cli: `${dataDir}/aws`,
		},
	} as unknown as BotConfig,
})
const credential = callerCredential(caller)

beforeEach(() => {
	posts.length = 0
	ephemerals.length = 0
	updates.length = 0
	opens.length = 0
	slackCalls.length = 0
})
afterAll(async () => {
	await Bun.$`rm -rf ${dataDir}`.quiet()
})

function dm(
	scheduled = false,
	text = "Please send a status update.",
	asked = false,
) {
	return fetch(`${api.url}/slack/dm`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-laddu-caller": callerCredential({ ...caller, scheduled }),
			...(asked ? { "x-laddu-asked": "1" } : {}),
		},
		body: JSON.stringify({ to: "U00000002", text }),
	})
}

test("unconnected DM exits cleanly and sends only the sender a sign-in link", async () => {
	const command = Bun.spawn(
		[
			"python3",
			Bun.fileURLToPath(new URL("../../runtime/slack", import.meta.url)),
			"dm",
			"U00000002",
			"Please send a status update.",
		],
		{
			env: { ...Bun.env, LADDU_API: api.url, LADDU_CALLER: credential },
			stdout: "pipe",
			stderr: "pipe",
		},
	)
	const output = await new Response(command.stdout).text()
	expect(await command.exited).toBe(0)
	expect(output).toContain("Not sent yet:")
	expect(posts).toHaveLength(1)
	// Where they asked (their DM with laddu here), not somewhere else.
	expect(posts[0]?.channel).toBe(caller.channel)
	expect(posts[0]?.text).toContain("https://slack.com/oauth/v2/authorize?")
	expect(opens).toHaveLength(0)
})

test("scheduled runs cannot start sign-in or send an unconnected DM", async () => {
	const response = await dm(true)
	expect(response.status).toBe(400)
	expect(posts).toHaveLength(0)
	expect(opens).toHaveLength(0)
})

test("invalid messages do not start sign-in", async () => {
	const response = await dm(false, " ")
	expect(response.status).toBe(400)
	expect(posts).toHaveLength(0)
	expect(opens).toHaveLength(0)
})

test("unsigned requests cannot send messages or sign-in links", async () => {
	const response = await fetch(`${api.url}/slack/dm`, { method: "POST" })
	expect(response.status).toBe(401)
	expect(posts).toHaveLength(0)
})

test("after sign-in, the DM uses the sender's token and their conversation", async () => {
	await dm()
	const link = /(https:\/\/slack\.com\/oauth\/v2\/authorize\?\S+)/.exec(
		String(posts[0]?.text),
	)![1]!
	const state = new URL(link).searchParams.get("state")!
	const exchange = spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			ok: true,
			team: { id: caller.teamId },
			authed_user: {
				id: caller.userId,
				access_token: "test-user-token",
				scope: "chat:write,im:write",
			},
		}),
	)
	try {
		const resumed: PendingContinuation[] = []
		registerSignInResume(entry => {
			resumed.push(entry)
		})
		const response = await oauthCallback(
			new Request(
				`${settings.redirectUrl}?state=${state}&code=test-code`,
			),
			settings,
			client,
		)
		expect(response.status).toBe(200)
		expect(await response.text()).toContain("picking up your request now")
		expect(resumed).toHaveLength(1)
		expect(resumed[0]).toMatchObject({
			kind: "answer",
			provider: "slack",
			asker: {
				teamId: caller.teamId,
				userId: caller.userId,
				channel: caller.channel,
				threadTs: caller.threadTs,
			},
		})
	} finally {
		registerSignInResume(null)
		clearSignInContinuations()
		exchange.mockRestore()
	}
	posts.length = 0
	// Sent as them, so it waits for their OK: buttons in their thread, nothing sent yet.
	const response = await dm()
	expect(response.status).toBe(428)
	expect(((await response.json()) as { text: string }).text).toContain(
		"needs their OK",
	)
	expect(opens).toHaveLength(0)
	expect(posts).toHaveLength(1)
	expect(posts[0]).toMatchObject({
		channel: caller.channel,
		thread_ts: caller.threadTs,
		text: "Needs your OK: send a Slack DM as them to U00000002",
	})
	expect(JSON.stringify(posts[0]?.blocks)).toContain("laddu_ok_allow")
})

test("--asked skips their OK only when their own words this turn name the recipient", async () => {
	const key = sessionKey(caller.channel, caller.threadTs, caller.userId)
	const sentAsThem = () =>
		opens.filter(open => open.token === "test-user-token").length
	const waits = async (response: Response) => {
		expect(response.status).toBe(428)
		expect(sentAsThem()).toBe(0)
		posts.length = 0
	}
	try {
		// The header alone, from anything in the container, isn't enough.
		await waits(await dm(false, "Status update", true))
		// Their words are about something else (the DM came from a file, page or someone else).
		hearWords(key, "summarize the incident doc for me")
		await waits(await dm(false, "Status update", true))
		// Their words name the recipient, but laddu didn't say they asked: its own step, so it asks.
		forgetWords(key)
		hearWords(key, "DM <@U00000002> a status update")
		await waits(await dm(false, "Status update"))
		// A scheduled run in the same thread has no live words of theirs.
		await waits(await dm(true, "Status update", true))
		// They asked for exactly this.
		const response = await dm(false, "Status update", true)
		expect(response.status).toBe(200)
		expect(sentAsThem()).toBe(1)
		expect(posts.map(post => post.text)).not.toContain(
			"Needs your OK: send a Slack DM as them to U00000002",
		)
	} finally {
		forgetWords(key)
	}
})

test("expanded Slack CLI commands reach signed API tools and persisted rules", async () => {
	async function command(args: string[], signed = credential) {
		const child = Bun.spawn(
			[
				"python3",
				Bun.fileURLToPath(
					new URL("../../runtime/slack", import.meta.url),
				),
				...args,
			],
			{
				env: { ...Bun.env, LADDU_API: api.url, LADDU_CALLER: signed },
				stdout: "pipe",
				stderr: "pipe",
			},
		)
		const [out, err, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		])
		return { out, err, exit }
	}
	expect((await command(["capabilities"])).out).toContain(
		'"planTarget":"free"',
	)
	const sent = await command([
		"send",
		"C00000001",
		"Requested message",
		"--as",
		"laddu",
	])
	expect(sent.exit, sent.err).toBe(0)
	expect(slackCalls).toEqual([
		{
			method: "chat.postMessage",
			args: { channel: "C00000001", text: "Requested message" },
		},
	])
	const denied = await command([
		"api",
		"search.messages",
		'{"query":"x","token":"override"}',
	])
	expect(denied.exit).toBe(1)
	expect(denied.err).toContain("Unsupported argument token")
	const forged = await command(
		["send", "C00000001", "Not authorized"],
		credential.replace(caller.userId, "U00000099"),
	)
	expect(forged.exit).toBe(1)
	expect(slackCalls).toHaveLength(1)
	const welcome = await command([
		"automate",
		"welcome",
		"C00000001",
		"Welcome <@{user}>!",
	])
	expect(welcome.exit, welcome.err).toBe(0)
	expect((await command(["automate", "list"])).out).toContain(
		"member_joined_channel",
	)
	const background = await command(
		["automate", "welcome", "C00000002", "Welcome!"],
		callerCredential({ ...caller, scheduled: true }),
	)
	expect(background.exit).toBe(1)
	expect(background.err).toContain("Background tasks")
})

test("coding tasks share cached repos, isolate worktrees and update PRs in both providers", async () => {
	const root = `${dataDir}/git`
	const bare = `${root}/test/Project/_git/Repo`
	const seed = `${dataDir}/seed`
	const nativeFetch = globalThis.fetch
	const token = spyOn(microsoft, "accessToken").mockResolvedValue(
		"test-ms-token",
	)
	const account = spyOn(microsoft, "account").mockResolvedValue({
		name: "Test Person",
		email: "person@example.com",
		refreshToken: "unused",
		tokens: {},
		devops: { organizations: ["test"], defaultOrganization: "test" },
	})
	const pullRequests: {
		pullRequestId: number
		status: string
		[key: string]: unknown
	}[] = []
	let upstreamPushes = 0
	const upstreamHeaders: Headers[] = []
	const awsHeaders: Headers[] = []
	const upstream = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const request =
					input instanceof Request
						? new Request(input, init)
						: new Request(String(input), init)
				const url = new URL(request.url)
				const isAws =
					url.hostname === "git-codecommit.us-east-2.amazonaws.com"
				if (url.hostname !== "dev.azure.com" && !isAws)
					return nativeFetch(input, init)
				;(isAws ? awsHeaders : upstreamHeaders).push(request.headers)
				if (url.pathname.includes("/_apis/git/repositories/")) {
					if (/\/pullrequests(\/42)?$/.test(url.pathname)) {
						if (request.method === "POST") {
							const body = (await request.json()) as Record<
								string,
								unknown
							>
							pullRequests.push({
								...body,
								pullRequestId: 42,
								status: "active",
							})
							return Response.json(
								{ pullRequestId: 42 },
								{ status: 201 },
							)
						}
						if (request.method === "PATCH") {
							Object.assign(
								pullRequests[0]!,
								await request.json(),
							)
							return Response.json(pullRequests[0])
						}
						return Response.json({ value: pullRequests })
					}
					return Response.json({
						id: "repo-id",
						defaultBranch: "refs/heads/main",
					})
				}
				if (url.pathname.includes("/_git/Redirect/"))
					return new Response(null, {
						status: 302,
						headers: { location: "https://other.example.com" },
					})
				if (
					request.method === "POST" &&
					url.pathname.endsWith("git-receive-pack")
				)
					upstreamPushes++
				// A real Git smart HTTP server, without any external repo or network writes.
				const child = Bun.spawn(["git", "http-backend"], {
					env: {
						...Bun.env,
						GIT_PROJECT_ROOT: root,
						GIT_HTTP_EXPORT_ALL: "1",
						PATH_INFO: decodeURIComponent(url.pathname),
						QUERY_STRING: url.search.slice(1),
						REQUEST_METHOD: request.method,
						CONTENT_TYPE: request.headers.get("content-type") ?? "",
						HTTP_CONTENT_ENCODING:
							request.headers.get("content-encoding") ?? "",
						GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
					},
					stdin: new Uint8Array(await request.arrayBuffer()),
					stdout: "pipe",
					stderr: "pipe",
				})
				const bytes = new Uint8Array(
					await new Response(child.stdout).arrayBuffer(),
				)
				const error = await new Response(child.stderr).text()
				expect(await child.exited, error).toBe(0)
				let split = 0
				while (
					split < bytes.length &&
					!(
						bytes[split] === 13 &&
						bytes[split + 1] === 10 &&
						bytes[split + 2] === 13 &&
						bytes[split + 3] === 10
					)
				)
					split++
				const headers = new Headers()
				for (const line of new TextDecoder()
					.decode(bytes.subarray(0, split))
					.split("\r\n")) {
					const at = line.indexOf(":")
					if (at !== -1)
						headers.set(
							line.slice(0, at),
							line.slice(at + 1).trim(),
						)
				}
				return new Response(bytes.subarray(split + 4), {
					headers,
					status: Number(headers.get("status")?.split(" ")[0] ?? 200),
				})
			},
			{ preconnect: nativeFetch.preconnect },
		),
	)
	const ado = Bun.fileURLToPath(new URL("../../runtime/ado", import.meta.url))
	const env = {
		...Bun.env,
		LADDU_API: api.url,
		LADDU_CALLER: credential,
		LADDU_CODE_DIR: `${dataDir}/code`,
	}
	async function command(args: string[], cwd?: string, extraEnv = env) {
		const child = Bun.spawn(args, {
			cwd,
			env: extraEnv,
			stdout: "pipe",
			stderr: "pipe",
		})
		const [out, err, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		])
		return { out, err, exit }
	}
	async function checked(args: string[], cwd?: string) {
		const result = await command(args, cwd)
		expect(result.exit, result.err || result.out).toBe(0)
		return result.out.trim()
	}
	try {
		await checked(["git", "init", "--bare", "--initial-branch=main", bare])
		await checked(["git", "-C", bare, "config", "http.receivepack", "true"])
		await checked(["git", "init", "--initial-branch=main", seed])
		await checked(["git", "config", "user.name", "Test Person"], seed)
		await checked(
			["git", "config", "user.email", "person@example.com"],
			seed,
		)
		await Bun.write(`${seed}/README.md`, "Original\n")
		await Bun.write(`${seed}/remove.txt`, "Remove this\n")
		await checked(["git", "add", "."], seed)
		await checked(["git", "commit", "-m", "Initial"], seed)
		await checked(["git", "push", bare, "main"], seed)
		const main = await checked(["git", "rev-parse", "main"], seed)
		const [clone, second] = await Promise.all([
			checked([
				"python3",
				ado,
				"checkout",
				"https://test@dev.azure.com/test/Project/_git/Repo",
			]),
			checked([
				"python3",
				ado,
				"checkout",
				"https://dev.azure.com/test/Project/_git/Repo",
			]),
		])
		const path = /^Checkout: (.+)$/m.exec(clone)![1]!
		const secondPath = /^Checkout: (.+)$/m.exec(second)![1]!
		expect(second).not.toContain(`Checkout: ${path}\n`)
		expect(await Bun.file(`${path}/README.md`).text()).toBe("Original\n")
		const commonDir = await checked(
			["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
			path,
		)
		expect(
			await checked(
				[
					"git",
					"rev-parse",
					"--path-format=absolute",
					"--git-common-dir",
				],
				secondPath,
			),
		).toBe(commonDir)
		expect((await Bun.file(`${path}/.git`).stat()).isFile()).toBe(true)
		const config = await Bun.file(`${commonDir}/config`).text()
		expect(config).toContain("https://dev.azure.com/test/Project/_git/Repo")
		expect(config).not.toContain(credential)
		expect(config).not.toContain("test-ms-token")
		expect(await checked(["git", "config", "user.email"], path)).toBe(
			"person@example.com",
		)
		await checked(
			[
				"git",
				"config",
				"--worktree",
				"user.email",
				"second-task@example.com",
			],
			secondPath,
		)
		expect(await checked(["git", "config", "user.email"], path)).toBe(
			"person@example.com",
		)
		const bodyFile = `${dataDir}/pr.md`
		await Bun.write(
			bodyFile,
			"Fix the example.\n\nValidation: fixture checks passed.",
		)
		const publish = [
			"python3",
			ado,
			"pr",
			"--title",
			"Fix example",
			"--body-file",
			bodyFile,
		]
		expect((await command(publish, path)).err).toContain(
			"no committed changes",
		)
		await Bun.write(`${path}/README.md`, "Fixed\n")
		await checked(["git", "mv", "remove.txt", "renamed ü.txt"], path)
		const binary = new Uint8Array([0, 255, 1, 128, 17])
		await Bun.write(`${path}/binary.dat`, binary)
		expect((await command(publish, path)).err).toContain("must be clean")
		await checked(["git", "add", "."], path)
		expect(
			await checked(
				["git", "diff", "--cached", "--name-only"],
				secondPath,
			),
		).toBe("")
		expect(await Bun.file(`${secondPath}/README.md`).text()).toBe(
			"Original\n",
		)
		await checked(["git", "commit", "-m", "Fix example"], path)
		expect((await command(publish, secondPath)).err).toContain(
			"no committed changes",
		)
		const clicks = new Map<string, (args: unknown) => Promise<void>>()
		registerApprovals(
			{
				action: (
					id: string,
					handler: (args: unknown) => Promise<void>,
				) => clicks.set(id, handler),
			} as unknown as App,
			() => {
				throw new Error("Git already has a waiting caller")
			},
		)
		let allow = false
		const cards: string[] = []
		const postMessage = client.chat.postMessage
		using approvalPosts = spyOn(
			client.chat,
			"postMessage",
		).mockImplementation(async args => {
			const result = await postMessage(args)
			const card = JSON.stringify("blocks" in args ? args.blocks : [])
			cards.push(card)
			const id = JSON.parse(card)[1].elements[0].value
			const click = clicks.get(
				allow ? "laddu_ok_allow" : "laddu_ok_deny",
			)!
			setTimeout(
				() =>
					void click({
						ack: async () => {},
						body: {
							type: "block_actions",
							user: { id: caller.userId },
							channel: { id: caller.channel },
						},
						action: { value: id },
						client,
					}),
				5,
			)
			return result
		})
		const before = upstreamPushes
		expect((await command(publish, path)).exit).not.toBe(0)
		expect(upstreamPushes).toBe(before)
		expect(cards[0]).toContain("test/Project/_git/Repo")
		expect(cards[0]).toContain(
			await checked(["git", "rev-parse", "HEAD"], path),
		)
		allow = true
		const result = await checked(publish, path)
		expect(upstreamPushes).toBe(before + 1)
		expect(result).toContain(
			"https://dev.azure.com/test/Project/_git/repo-id/pullrequest/42",
		)
		expect(pullRequests).toHaveLength(1)
		expect(pullRequests[0]).toMatchObject({
			isDraft: true,
			targetRefName: "refs/heads/main",
			title: "Fix example",
			description:
				"Fix the example.\n\nValidation: fixture checks passed.",
		})
		const branch = await checked(["git", "branch", "--show-current"], path)
		expect(pullRequests[0]?.sourceRefName).toBe(`refs/heads/${branch}`)
		expect(await checked(["git", "-C", bare, "rev-parse", branch])).toBe(
			await checked(["git", "rev-parse", "HEAD"], path),
		)
		expect(
			await checked([
				"git",
				"-C",
				bare,
				"show",
				`${branch}:renamed ü.txt`,
			]),
		).toBe("Remove this")
		const blob = Bun.spawn(
			["git", "-C", bare, "show", `${branch}:binary.dat`],
			{ stdout: "pipe" },
		)
		expect(
			new Uint8Array(await new Response(blob.stdout).arrayBuffer()),
		).toEqual(binary)
		expect(await blob.exited).toBe(0)
		await Bun.write(`${path}/README.md`, "Follow-up fix\n")
		await checked(["git", "add", "README.md"], path)
		await checked(["git", "commit", "-m", "Follow-up fix"], path)
		await Bun.write(
			bodyFile,
			"Follow-up fix.\n\nValidation: updated checks passed.",
		)
		expect(await checked(publish, path)).toContain("Updated PR:")
		expect(pullRequests).toHaveLength(1)
		expect(pullRequests[0]?.description).toBe(
			"Follow-up fix.\n\nValidation: updated checks passed.",
		)
		expect(await checked(["git", "-C", bare, "rev-parse", branch])).toBe(
			await checked(["git", "rev-parse", "HEAD"], path),
		)

		const gitEnv = {
			...env,
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: `url.${api.url}/ado/git/test/Project/_git/Repo.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://dev.azure.com/test/Project/_git/Repo",
			GIT_CONFIG_KEY_1: `http.${api.url}/ado/git/test/Project/_git/Repo.extraHeader`,
			GIT_CONFIG_VALUE_1: `x-laddu-caller: ${credential}`,
		}
		const pushesBefore = upstreamPushes
		for (const refspec of [
			"HEAD:main",
			`:refs/heads/${branch}`,
			"HEAD:refs/heads/laddu/another-user/task",
		])
			expect(
				(
					await command(
						["git", "push", "origin", refspec],
						path,
						gitEnv,
					)
				).exit,
			).not.toBe(0)
		expect(upstreamPushes).toBe(pushesBefore)
		expect(await checked(["git", "-C", bare, "rev-parse", "main"])).toBe(
			main,
		)
		expect(
			upstreamHeaders.every(
				headers =>
					headers.get("authorization") === "Bearer test-ms-token",
			),
		).toBe(true)
		expect(
			upstreamHeaders.every(headers => !headers.has("x-laddu-caller")),
		).toBe(true)
		const redirects = await fetch(
			`${api.url}/ado/git/test/Project/_git/Redirect/info/refs?service=git-upload-pack`,
			{ headers: { "x-laddu-caller": credential } },
		)
		expect(redirects.status).toBe(502)
		const unsigned = await fetch(
			`${api.url}/ado/git/test/Project/_git/Repo/info/refs?service=git-upload-pack`,
		)
		expect(unsigned.status).toBe(401)
		const post = (body: string) =>
			fetch(
				`${api.url}/ado/git/test/Project/_git/Repo/git-receive-pack`,
				{
					method: "POST",
					headers: {
						"x-laddu-caller": credential,
						"content-type":
							"application/x-git-receive-pack-request",
					},
					body,
				},
			)
		const packet = (line: string) =>
			`${(line.length + 4).toString(16).padStart(4, "0")}${line}`
		const hash = "1".repeat(40)
		const beforeRefusal = upstreamPushes
		expect(
			(
				await post(
					`${packet(`${hash} ${hash} refs/heads/${branch}\0report-status\n`)}${packet(`${hash} ${hash} refs/heads/main\n`)}0000PACK`,
				)
			).status,
		).toBe(403)
		expect((await post("zzzz0000PACK")).status).toBe(403)
		expect(upstreamPushes).toBe(beforeRefusal)

		// Each new task fetches the latest base, including a branch absent from the initial clone.
		await Bun.write(`${seed}/README.md`, "Updated base\n")
		await checked(["git", "add", "README.md"], seed)
		await checked(["git", "commit", "-m", "Update base"], seed)
		await checked(["git", "push", bare, "main", "HEAD:release"], seed)
		const fresh = /^Checkout: (.+)$/m.exec(
			await checked([
				"python3",
				ado,
				"checkout",
				"https://dev.azure.com/test/Project/_git/Repo",
			]),
		)![1]!
		expect(await Bun.file(`${fresh}/README.md`).text()).toBe(
			"Updated base\n",
		)
		const release = /^Checkout: (.+)$/m.exec(
			await checked([
				"python3",
				ado,
				"checkout",
				"https://dev.azure.com/test/Project/_git/Repo",
				"--base",
				"release",
			]),
		)![1]!
		expect(
			await checked(
				[
					"git",
					"rev-parse",
					"--path-format=absolute",
					"--git-common-dir",
				],
				release,
			),
		).toBe(commonDir)
		expect(await Bun.file(`${release}/README.md`).text()).toBe(
			"Updated base\n",
		)
		expect(await checked(["git", "rev-parse", "HEAD"], secondPath)).toBe(
			main,
		)
		expect(await Bun.file(`${secondPath}/README.md`).text()).toBe(
			"Original\n",
		)
		const anotherUser = await command(
			[
				"python3",
				ado,
				"checkout",
				"https://dev.azure.com/test/Project/_git/Repo",
			],
			undefined,
			{
				...env,
				LADDU_CALLER: callerCredential({
					...caller,
					userId: "U00000099",
				}),
			},
		)
		expect(anotherUser.exit, anotherUser.err).toBe(0)
		const otherPath = /^Checkout: (.+)$/m.exec(anotherUser.out)![1]!
		expect(
			await checked(
				[
					"git",
					"rev-parse",
					"--path-format=absolute",
					"--git-common-dir",
				],
				otherPath,
			),
		).not.toBe(commonDir)
		const legacy = `${dataDir}/legacy`
		await checked(["git", "clone", "--branch", "main", bare, legacy])
		const legacyBranch = `laddu/${caller.userId.toLowerCase()}/legacy`
		await checked(["git", "checkout", "-b", legacyBranch], legacy)
		const taskFile = await checked(
			[
				"git",
				"rev-parse",
				"--path-format=absolute",
				"--git-path",
				"laddu-task.json",
			],
			path,
		)
		const legacyTask = {
			...((await Bun.file(taskFile).json()) as object),
			branch: legacyBranch,
			start: await checked(["git", "rev-parse", "HEAD"], legacy),
		}
		await Bun.write(
			`${legacy}/.git/laddu-task.json`,
			JSON.stringify(legacyTask),
		)
		expect((await command(publish, legacy)).err).toContain(
			"no committed changes",
		)
		token.mockResolvedValueOnce(null)
		const disconnected = await fetch(
			`${api.url}/ado/git/test/Project/_git/Repo/info/refs?service=git-upload-pack`,
			{ headers: { "x-laddu-caller": credential } },
		)
		expect(disconnected.status).toBe(409)
		pullRequests[0]!.status = "completed"
		expect((await command(publish, path)).err).toContain("closed PR")
		expect(upstreamPushes).toBe(beforeRefusal)

		// Exercise the CodeCommit CLI adapter and the same real Git transport end to end.
		await Bun.$`mkdir -p ${`${root}/v1/repos`}`.quiet()
		await Bun.$`ln -s ${bare} ${`${root}/v1/repos/Repo`}`.quiet()
		const awsState = `${dataDir}/aws-state.json`
		await Bun.write(
			`${dataDir}/aws`,
			`#!/usr/bin/env bun
const args = Bun.argv.slice(2)
const option = name => args[args.indexOf(name) + 1]
const action = args[args.indexOf("codecommit") + 1]
if (option("--profile") !== "test-aws") throw new Error("Wrong AWS profile")
const file = Bun.file(${JSON.stringify(awsState)})
let pr = await file.exists() ? await file.json() : null
if (action === "credential-helper") console.log("username=test-aws-user\\npassword=test-aws-signature")
else if (action === "get-repository") console.log(JSON.stringify({repositoryMetadata:{repositoryId:"aws-repo",defaultBranch:"main"}}))
else if (action === "list-pull-requests") console.log(JSON.stringify({pullRequestIds:pr ? [pr.pullRequestId] : []}))
else if (action === "get-pull-request") console.log(JSON.stringify({pullRequest:pr}))
else if (action === "create-pull-request") {
  const target = JSON.parse(option("--targets"))[0]
  pr = {pullRequestId:"43",pullRequestStatus:"OPEN",title:option("--title"),description:option("--description"),pullRequestTargets:[target]}
  await Bun.write(file,JSON.stringify(pr)); console.log(JSON.stringify({pullRequest:pr}))
} else if (action === "update-pull-request-title" || action === "update-pull-request-description") {
  if(action.endsWith("title")) pr.title=option("--title"); else pr.description=option("--description")
  await Bun.write(file,JSON.stringify(pr)); console.log(JSON.stringify({pullRequest:pr}))
} else throw new Error("Unexpected CodeCommit action: " + action)
`,
		)
		await Bun.$`chmod 755 ${`${dataDir}/aws`}`.quiet()
		const code = Bun.fileURLToPath(
			new URL("../../runtime/code", import.meta.url),
		)
		const awsClone = await checked([
			"python3",
			code,
			"checkout",
			"https://git-codecommit.us-east-2.amazonaws.com/v1/repos/Repo",
		])
		const awsPath = /^Checkout: (.+)$/m.exec(awsClone)![1]!
		await Bun.write(`${awsPath}/README.md`, "CodeCommit fix\n")
		await checked(["git", "add", "README.md"], awsPath)
		await checked(
			["git", "commit", "-m", "Fix CodeCommit example"],
			awsPath,
		)
		const awsPublish = [
			"python3",
			code,
			"pr",
			"--title",
			"Fix CodeCommit example",
			"--body-file",
			bodyFile,
		]
		expect(await checked(awsPublish, awsPath)).toContain(
			"/codecommit/repositories/Repo/pull-requests/43?region=us-east-2",
		)
		expect(cards.at(-1)).toContain(
			"git-codecommit.us-east-2.amazonaws.com/v1/repos/Repo",
		)
		const awsPr = (await Bun.file(awsState).json()) as {
			pullRequestId: string
			title: string
			description: string
			pullRequestStatus: string
		}
		expect(awsPr.pullRequestId).toBe("43")
		expect(awsPr.title).toBe("Fix CodeCommit example")
		await Bun.write(bodyFile, "Updated CodeCommit checks.")
		await checked(awsPublish, awsPath)
		expect((await Bun.file(awsState).json()).description).toBe(
			"Updated CodeCommit checks.",
		)
		expect(
			awsHeaders.every(
				headers =>
					headers.get("authorization") ===
					`Basic ${btoa("test-aws-user:test-aws-signature")}`,
			),
		).toBe(true)
		expect(
			awsHeaders.every(headers => !headers.has("x-laddu-caller")),
		).toBe(true)
		const awsCommonDir = await checked(
			["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
			awsPath,
		)
		const awsGitConfig = await Bun.file(`${awsCommonDir}/config`).text()
		expect(awsGitConfig).not.toContain("test-aws-signature")
		expect(awsGitConfig).not.toContain(credential)
		const unassigned = await fetch(`${api.url}/codecommit/repository`, {
			method: "POST",
			headers: {
				"x-laddu-caller": callerCredential({
					...caller,
					userId: "U00000099",
				}),
				"content-type": "application/json",
			},
			body: JSON.stringify({ region: "us-east-2", repository: "Repo" }),
		})
		expect(unassigned.status).toBe(502)
		expect(((await unassigned.json()) as { text: string }).text).toContain(
			"isn't connected for this Slack account",
		)
		await Bun.write(
			awsState,
			JSON.stringify({ ...awsPr, pullRequestStatus: "CLOSED" }),
		)
		expect((await command(awsPublish, awsPath)).err).toContain(
			"PR is closed",
		)
	} finally {
		upstream.mockRestore()
		token.mockRestore()
		account.mockRestore()
	}
}, 30_000)

test("only bot-authored messages carry model attribution unless opted out", async () => {
	const person = { teamId: caller.teamId, userId: caller.userId }
	const key = sessionKey(caller.channel, caller.threadTs, caller.userId)
	setSystemName("dot")
	setTurnAttribution(caller, {
		agent: "codex",
		model: "gpt-6.2-astra",
		modelName: "6.2 Astra",
		effort: "high",
		fast: true,
	})
	hearWords(key, "DM <@U00000002> hello")
	try {
		// 1. DM as user (user token already connected by earlier test)
		const dmAsUser = await dm(false, "Hello from turn", true)
		expect(dmAsUser.status).toBe(200)
		expect(posts.at(-1)).toMatchObject({
			token: "test-user-token",
			text: "Hello from turn",
			blocks: [
				{ type: "markdown", text: "Hello from turn" },
				{
					type: "context",
					elements: [
						{
							type: "mrkdwn",
							text: "Sent by @dot",
						},
					],
				},
			],
		})

		// 2. DM from laddu (--from-laddu)
		posts.length = 0
		const dmFromBot = await fetch(`${api.url}/slack/dm`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": credential,
			},
			body: JSON.stringify({
				to: "U00000002",
				text: "From dot",
				fromLaddu: true,
			}),
		})
		expect(dmFromBot.status).toBe(200)
		expect(posts.at(-1)).toMatchObject({
			blocks: [
				{
					type: "markdown",
					text: `<@${caller.userId}> asked dot to send you this:\n\nFrom dot`,
				},
				{
					type: "context",
					elements: [
						{
							type: "mrkdwn",
							text: `To answer, message them directly.\nCodex 6.2 Astra high fast`,
						},
					],
				},
			],
		})

		// 3. Channel message via slack send (`chat.postMessage`)
		slackCalls.length = 0
		const sent = await fetch(`${api.url}/slack/api`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": credential,
			},
			body: JSON.stringify({
				method: "chat.postMessage",
				args: { channel: "C00000001", text: "Channel update" },
				as: "laddu",
			}),
		})
		expect(sent.status).toBe(200)
		expect(slackCalls.at(-1)).toEqual({
			method: "chat.postMessage",
			args: {
				channel: "C00000001",
				text: "Channel update",
				blocks: [
					{
						type: "section",
						text: { type: "mrkdwn", text: "Channel update" },
					},
					{
						type: "context",
						elements: [
							{
								type: "mrkdwn",
								text: "Codex 6.2 Astra high fast",
							},
						],
					},
				],
			},
		})

		// 4. Interim reply via `slack post` uses plain model attribution (not "Sent by @dot")
		posts.length = 0
		const interim = await fetch(`${api.url}/slack/post`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": credential,
			},
			body: JSON.stringify({ text: "Part 1 done", files: [] }),
		})
		expect(interim.status).toBe(200)
		expect(posts.at(-1)).toMatchObject({
			text: "Part 1 done",
			blocks: [
				{ type: "markdown", text: "Part 1 done" },
				{
					type: "context",
					elements: [
						{ type: "mrkdwn", text: "Codex 6.2 Astra high fast" },
					],
				},
			],
		})

		// 5. Opted out: no attribution added
		await setPreferences(person, { attribution: false })
		posts.length = 0
		slackCalls.length = 0
		expect((await dm(false, "Quiet DM", true)).status).toBe(200)
		expect(posts.at(-1)).toEqual({
			token: "test-user-token",
			channel: "D00000002",
			markdown_text: "Quiet DM",
		})
		const quietSend = await fetch(`${api.url}/slack/api`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": credential,
			},
			body: JSON.stringify({
				method: "chat.postMessage",
				args: { channel: "C00000001", text: "Quiet channel" },
				as: "laddu",
			}),
		})
		expect(quietSend.status).toBe(200)
		expect(slackCalls.at(-1)).toEqual({
			method: "chat.postMessage",
			args: { channel: "C00000001", text: "Quiet channel" },
		})
	} finally {
		clearTurnAttribution(caller)
		forgetWords(key)
		await setPreferences(person, { attribution: undefined })
		setSystemName("laddu")
	}
})

test("slack ask CLI reads stdin (-), styles --danger buttons, and supports --radio", async () => {
	const slackBin = Bun.fileURLToPath(
		new URL("../../runtime/slack", import.meta.url),
	)
	const prompt =
		"**Approve 100 lookups?**\n- Cost: ~$1.76\n- Balance: $111.00"
	const command = Bun.spawn(
		[
			"python3",
			slackBin,
			"ask",
			"-",
			"--choice",
			"Approve",
			"--danger",
			"Deny",
			"--no-other",
		],
		{
			env: { ...Bun.env, LADDU_API: api.url, LADDU_CALLER: credential },
			stdin: new Blob([prompt]),
			stdout: "pipe",
			stderr: "pipe",
		},
	)
	const out = await new Response(command.stdout).text()
	expect(await command.exited).toBe(0)
	expect(out).toContain("Asked in the thread.")
	const blocks = posts.at(-1)?.blocks as Record<string, unknown>[]
	expect(blocks[0]).toEqual({ type: "markdown", text: prompt })
	const actions = blocks[1] as { elements: Record<string, unknown>[] }
	expect(actions.elements).toEqual([
		expect.objectContaining({
			text: { type: "plain_text", text: "Approve" },
			style: "primary",
		}),
		expect.objectContaining({
			text: { type: "plain_text", text: "Deny" },
			style: "danger",
		}),
	])

	const radio = Bun.spawn(
		[
			"python3",
			slackBin,
			"ask",
			"Pick one",
			"--choice",
			"A",
			"--choice",
			"B",
			"--radio",
		],
		{
			env: { ...Bun.env, LADDU_API: api.url, LADDU_CALLER: credential },
			stdout: "pipe",
			stderr: "pipe",
		},
	)
	expect(await radio.exited).toBe(0)
	expect(JSON.stringify(posts.at(-1)?.blocks)).toContain('"radio_buttons"')
})

test("desktop link sends a durable DM from channels, posts in-thread in DMs, and falls back to ephemeral", async () => {
	const desktopConfig = {
		desktop: true,
		desktopViewer: {
			publicUrl: "https://desktop.example.com",
			tailnetUsers: new Map<string, string>(),
		},
	} as unknown as BotConfig
	setSystemName("dot")
	try {
		// 1. From a channel: sendDesktopLink opens a DM and posts durably (no ephemeral).
		const channelWhere = await sendDesktopLink(
			client,
			desktopConfig,
			{
				teamId: caller.teamId,
				userId: caller.userId,
				channel: "C00000001",
				threadTs: caller.threadTs,
			},
			"Sign in to Jira.",
		)
		expect(channelWhere).toBe("dm")
		expect(opens).toEqual([{ users: caller.userId }])
		expect(ephemerals).toHaveLength(0)
		expect(posts).toHaveLength(1)
		expect(posts[0]?.channel).toBe("D00000002")
		expect(posts[0]?.thread_ts).toBeUndefined()
		expect(String(posts[0]?.text)).toContain("Sign in to Jira.")
		expect(String(posts[0]?.text)).toContain(
			"https://desktop.example.com/open/",
		)

		// 2. From a DM: sendDesktopLink posts durably in that DM thread without opening a DM.
		posts.length = 0
		opens.length = 0
		const dmWhere = await sendDesktopLink(
			client,
			desktopConfig,
			{
				teamId: caller.teamId,
				userId: caller.userId,
				channel: "D00000001",
				threadTs: caller.threadTs,
			},
			"Sign in to Jira.",
		)
		expect(dmWhere).toBe("thread")
		expect(opens).toHaveLength(0)
		expect(ephemerals).toHaveLength(0)
		expect(posts).toHaveLength(1)
		expect(posts[0]?.channel).toBe("D00000001")
		expect(posts[0]?.thread_ts).toBe(caller.threadTs)

		// 3. From a channel when conversations.open fails: falls back to chat.postEphemeral.
		posts.length = 0
		opens.length = 0
		const failedOpen = spyOn(
			client.conversations,
			"open",
		).mockRejectedValueOnce(new Error("cannot_dm_bot"))
		try {
			const fallbackWhere = await sendDesktopLink(
				client,
				desktopConfig,
				{
					teamId: caller.teamId,
					userId: caller.userId,
					channel: "C00000001",
					threadTs: caller.threadTs,
				},
				"Sign in to Jira.",
			)
			expect(fallbackWhere).toBe("ephemeral")
			expect(posts).toHaveLength(0)
			expect(ephemerals).toHaveLength(1)
			expect(ephemerals[0]).toMatchObject({
				channel: "C00000001",
				user: caller.userId,
				thread_ts: caller.threadTs,
			})
		} finally {
			failedOpen.mockRestore()
		}

		// 4. From a channel when conversations.open returns no channel id: falls back to ephemeral.
		posts.length = 0
		ephemerals.length = 0
		const emptyOpen = spyOn(
			client.conversations,
			"open",
		).mockResolvedValueOnce({
			ok: true,
			channel: {},
		} as Awaited<ReturnType<typeof client.conversations.open>>)
		try {
			const emptyFallback = await sendDesktopLink(client, desktopConfig, {
				teamId: caller.teamId,
				userId: caller.userId,
				channel: "G00000001",
				threadTs: caller.threadTs,
			})
			expect(emptyFallback).toBe("ephemeral")
			expect(posts).toHaveLength(0)
			expect(ephemerals).toHaveLength(1)
			expect(ephemerals[0]).toMatchObject({
				channel: "G00000001",
				user: caller.userId,
				thread_ts: caller.threadTs,
			})
		} finally {
			emptyOpen.mockRestore()
		}

		// 5. POST /desktop/link tells the agent exactly where the link was sent.
		const postLink = async (channel: string) => {
			const response = await fetch(`${api.url}/desktop/link`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-laddu-caller": callerCredential({ ...caller, channel }),
				},
				body: JSON.stringify({ reason: "Sign in" }),
			})
			return {
				status: response.status,
				body: (await response.json()) as { text: string },
			}
		}

		posts.length = 0
		ephemerals.length = 0
		opens.length = 0
		const fromChannel = await postLink("C00000001")
		expect(fromChannel.status).toBe(200)
		expect(fromChannel.body.text).toContain("in their DM with dot")
		expect(opens).toEqual([{ users: caller.userId }])
		expect(posts).toHaveLength(1)
		expect(ephemerals).toHaveLength(0)

		posts.length = 0
		opens.length = 0
		const fromDm = await postLink("D00000001")
		expect(fromDm.status).toBe(200)
		expect(fromDm.body.text).toContain("right here in this DM")
		expect(opens).toHaveLength(0)
		expect(posts).toHaveLength(1)
		expect(posts[0]?.channel).toBe("D00000001")
		expect(posts[0]?.thread_ts).toBe(caller.threadTs)

		posts.length = 0
		ephemerals.length = 0
		const failedApiOpen = spyOn(
			client.conversations,
			"open",
		).mockRejectedValueOnce(new Error("dm_unavailable"))
		try {
			const fromFallback = await postLink("C00000001")
			expect(fromFallback.status).toBe(200)
			expect(fromFallback.body.text).toContain(
				"only they can see in this thread",
			)
			expect(posts).toHaveLength(0)
			expect(ephemerals).toHaveLength(1)
		} finally {
			failedApiOpen.mockRestore()
		}
	} finally {
		setSystemName("laddu")
	}
})

test("risky bot-api approval survives a simulated restart and executes on Allow", async () => {
	const response = await dm(false, "After-restart DM")
	expect(response.status).toBe(428)
	const approvalBlocks = posts.at(-1)?.blocks as Record<string, unknown>[]
	const approvalId = (approvalBlocks[1] as { elements: { value: string }[] })
		.elements[0]!.value

	// Simulate bot restart: drop in-memory approvals without touching disk.
	resetApprovalsCache()
	const decisions: string[] = []
	let onAllow!: (args: unknown) => Promise<void>
	registerApprovals(
		{
			action: (id: string, handler: typeof onAllow) => {
				if (id === "laddu_ok_allow") onAllow = handler
			},
		} as unknown as App,
		(_approval, request) => decisions.push(request),
	)

	await onAllow({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: caller.userId },
			channel: { id: caller.channel },
		},
		action: { value: approvalId },
		client,
	})

	expect(opens.some(open => open.token === "test-user-token")).toBe(true)
	expect(
		posts.some(
			post =>
				post.channel === "D00000002" &&
				post.token === "test-user-token" &&
				JSON.stringify(post).includes("After-restart DM"),
		),
	).toBe(true)
	expect(JSON.stringify(updates.at(-1))).toContain(
		`Allowed by <@${caller.userId}> and done`,
	)
	expect(decisions[0]).toContain("They allowed you to send a Slack DM")
	expect(decisions[0]).toContain("Done:")
	await clearApprovals()
})

test("a scheduled run reading a task's history isn't counted as doing something outside", async () => {
	const { addJob } = await import("../scheduler")
	const { watchScheduled } = await import("../inflight")
	const job = await addJob({
		teamId: caller.teamId,
		userId: caller.userId,
		name: "Digest",
		task: "Summarize.",
		cron: "0 9 * * *",
		timezone: "UTC",
		post: "dm",
		channel: caller.channel,
		threadTs: caller.threadTs,
	})
	if (typeof job === "string") throw new Error(job)
	const watching = watchScheduled(
		sessionKey(caller.channel, caller.threadTs, caller.userId),
	)
	try {
		const response = await fetch(`${api.url}/schedule/${job.id}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": callerCredential({
					...caller,
					scheduled: true,
				}),
			},
			body: JSON.stringify({ operation: "history" }),
		})
		expect(response.status).toBe(200)
		expect(watching.actions).toEqual([])
	} finally {
		watching.stop()
	}
})

test("a scheduled run's request that isn't a known read counts as outside, whatever it answered", async () => {
	const { watchScheduled } = await import("../inflight")
	const watching = watchScheduled(
		sessionKey(caller.channel, caller.threadTs, caller.userId),
	)
	const send = (path: string, method: string, body?: unknown) =>
		fetch(`${api.url}${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				"x-laddu-caller": callerCredential({
					...caller,
					scheduled: true,
				}),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		})
	try {
		// Reads leave it replayable.
		await send("/slack/status", "GET")
		expect(watching.actions).toEqual([])
		// An endpoint the classifier has no rule for, even one that refused, doesn't.
		await send("/ado/use", "POST", { organization: "contoso" })
		expect(watching.actions).toEqual(["POST /ado/use"])
	} finally {
		watching.stop()
	}
})
