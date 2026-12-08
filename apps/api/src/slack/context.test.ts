import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import { buildTurnInput, steerInput } from "./context"
import * as userTokens from "./user-tokens"

const restores: (() => void)[] = []
afterEach(() => {
	while (restores.length) restores.pop()!()
})

const users: Record<string, string> = {
	U0KAMAL01: "Kamaljot Singh",
	U0MOAZZ02: "Moazzam Rahman",
	U0BOT0003: "dot",
}

function slackError(code: string) {
	return Object.assign(new Error(code), { data: { error: code } })
}

function baseClient(overrides: {
	info?: (args: Record<string, unknown>) => Promise<unknown>
	members?: (args: Record<string, unknown>) => Promise<unknown>
	history?: (args: Record<string, unknown>) => Promise<unknown>
	replies?: (args: Record<string, unknown>) => Promise<unknown>
}) {
	return {
		users: {
			info: mock(async ({ user }: { user: string }) => ({
				user: {
					real_name: users[user] ?? user,
					profile: { display_name: users[user] ?? user },
					tz: "UTC",
				},
			})),
		},
		conversations: {
			info: mock(
				overrides.info ??
					(async ({ channel }: { channel: string }) => ({
						channel: { id: channel, name: "sales-navigator" },
					})),
			),
			members: mock(overrides.members ?? (async () => ({ members: [] }))),
			history: mock(
				overrides.history ?? (async () => ({ messages: [] })),
			),
			replies: mock(
				overrides.replies ?? (async () => ({ messages: [] })),
			),
		},
	}
}

test("forwarded 1:1 DM includes inline forwarded text and resolves the DM via the requester's Slack token", async () => {
	const tokenSpy = spyOn(userTokens, "userToken").mockResolvedValue(
		"xoxp-kamal",
	)
	restores.push(() => tokenSpy.mockRestore())

	const forwardedFile = {
		id: "F0DM00001",
		name: "sheet.csv",
		title: "USA Fintech",
		mimetype: "text/csv",
		size: 120,
		url_private_download:
			"https://files.slack.com/files-pri/T1-F0DM00001/download/sheet.csv",
	}

	const client = baseClient({
		info: async ({ channel, token }) => {
			if (channel === "C0SALES01")
				return {
					channel: {
						id: "C0SALES01",
						name: "sales-navigator",
						is_private: true,
					},
				}
			if (channel === "D0DM00001") {
				if (token === "xoxp-kamal")
					return {
						channel: {
							id: "D0DM00001",
							is_im: true,
							user: "U0MOAZZ02",
						},
					}
				throw slackError("channel_not_found")
			}
			throw slackError("channel_not_found")
		},
		history: async ({ channel }) => {
			if (channel === "C0SALES01")
				return {
					messages: [
						{
							ts: "1796738700.000100",
							user: "U0KAMAL01",
							text: "<@U0BOT0003>",
							attachments: [
								{
									is_share: true,
									author_id: "U0MOAZZ02",
									author_name: "Moazzam Rahman",
									channel_name: "Direct message",
									text: "Hello <@U0KAMAL01> please add data in USA Fintech",
									from_url:
										"https://sifars.slack.com/archives/D0DM00001/p1796738580000100",
									files: [forwardedFile],
								},
							],
						},
					],
				}
			return { messages: [] }
		},
		replies: async ({ channel, ts, token }) => {
			if (channel === "D0DM00001" && ts === "1796738580.000100") {
				expect(token).toBe("xoxp-kamal")
				return {
					messages: [
						{
							ts: "1796738580.000100",
							user: "U0MOAZZ02",
							text: "Hello <@U0KAMAL01> please add data in USA Fintech",
							files: [forwardedFile],
						},
					],
				}
			}
			return { messages: [] }
		},
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0SALES01",
			ts: "1796738700.000100",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.text).toContain(
		"[forwarded from Moazzam Rahman (Direct message): Hello @Kamaljot Singh please add data in USA Fintech [attached file: USA Fintech]]",
	)
	expect(turn.text).toContain(
		"Linked message in a direct message with Moazzam Rahman, oldest first:",
	)
	expect(turn.text).toContain(
		"Moazzam Rahman: Hello @Kamaljot Singh please add data in USA Fintech",
	)
	expect(turn.text).toContain("- Moazzam Rahman: <@U0MOAZZ02>")
	expect(turn.linked).toEqual(["D0DM00001:1796738580.000100"])
	expect(turn.attachments.map(file => file.id)).toEqual(["F0DM00001"])
})

test("forwarded 1:1 DM without a connected user token still surfaces forwarded text and link id", async () => {
	const tokenSpy = spyOn(userTokens, "userToken").mockResolvedValue(null)
	restores.push(() => tokenSpy.mockRestore())

	const client = baseClient({
		info: async ({ channel }) => {
			if (channel === "C0SALES02")
				return {
					channel: {
						id: "C0SALES02",
						name: "sales-navigator",
					},
				}
			throw slackError("channel_not_found")
		},
		history: async () => ({
			messages: [
				{
					ts: "1796738800.000100",
					user: "U0KAMAL01",
					text: "<@U0BOT0003>",
					attachments: [
						{
							is_share: true,
							author_name: "Moazzam Rahman",
							channel_name: "Direct message",
							text: "Please add data in USA Fintech",
							from_url:
								"https://sifars.slack.com/archives/D0DM00002/p1796738580000100",
						},
						{
							// Non-Slack link unfurl should not be formatted as a forwarded Slack message.
							from_url: "https://example.com/article",
							text: "Unrelated website preview",
						},
					],
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0SALES02",
			ts: "1796738800.000100",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.text).toContain(
		"[forwarded from Moazzam Rahman (Direct message): Please add data in USA Fintech]",
	)
	expect(turn.text).not.toContain("Unrelated website preview")
	expect(turn.text).toContain(
		"Linked conversation (D0DM00002:1796738580.000100, not included): I can't see that conversation; I'm probably not in it.",
	)
	expect(turn.linked).toEqual([])
})

test("private channel the bot is in still blocks non-members without using a user token", async () => {
	const tokenSpy = spyOn(userTokens, "userToken").mockResolvedValue(
		"xoxp-kamal",
	)
	restores.push(() => tokenSpy.mockRestore())

	const client = baseClient({
		info: async ({ channel }) => {
			if (channel === "C0PUB0001")
				return { channel: { id: "C0PUB0001", name: "general" } }
			if (channel === "C0SECRET1")
				return {
					channel: {
						id: "C0SECRET1",
						name: "exec-only",
						is_private: true,
					},
				}
			throw slackError("channel_not_found")
		},
		members: async ({ channel }) =>
			channel === "C0SECRET1"
				? { members: ["U0MOAZZ02"] }
				: { members: [] },
		history: async () => ({
			messages: [
				{
					ts: "1796738900.000100",
					user: "U0KAMAL01",
					text: "<@U0BOT0003> check https://sifars.slack.com/archives/C0SECRET1/p1796738580000100",
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0PUB0001",
			ts: "1796738900.000100",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(tokenSpy).not.toHaveBeenCalled()
	expect(turn.text).toContain(
		"It's in #exec-only, which the person asking isn't a member of, so I left it out.",
	)
})

test("mentioned channel the bot is not in falls back to the requester's Slack token", async () => {
	const tokenSpy = spyOn(userTokens, "userToken").mockResolvedValue(
		"xoxp-kamal",
	)
	restores.push(() => tokenSpy.mockRestore())

	const client = baseClient({
		info: async ({ channel }) => {
			if (channel === "C0ASK0001")
				return { channel: { id: "C0ASK0001", name: "general" } }
			if (channel === "C0OTHER01")
				return { channel: { id: "C0OTHER01", name: "deals" } }
			throw slackError("channel_not_found")
		},
		history: async ({ channel, token }) => {
			if (channel === "C0ASK0001")
				return {
					messages: [
						{
							ts: "1796739000.000100",
							user: "U0KAMAL01",
							text: "<@U0BOT0003> summarize <#C0OTHER01|deals>",
						},
					],
				}
			if (channel === "C0OTHER01") {
				if (!token) throw slackError("not_in_channel")
				expect(token).toBe("xoxp-kamal")
				return {
					messages: [
						{
							ts: "1796738950.000100",
							user: "U0MOAZZ02",
							text: "Closed USA Fintech pilot",
						},
					],
				}
			}
			return { messages: [] }
		},
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0ASK0001",
			ts: "1796739000.000100",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.text).toContain("Recent messages in #deals")
	expect(turn.text).toContain("Moazzam Rahman: Closed USA Fintech pilot")
})

test("revoked user token during link fallback is forgotten", async () => {
	const tokenSpy = spyOn(userTokens, "userToken").mockResolvedValue(
		"xoxp-revoked",
	)
	const forgetSpy = spyOn(userTokens, "forget").mockResolvedValue(undefined)
	restores.push(() => {
		tokenSpy.mockRestore()
		forgetSpy.mockRestore()
	})

	const client = baseClient({
		info: async ({ channel, token }) => {
			if (channel === "C0REVOKE1")
				return { channel: { id: "C0REVOKE1", name: "general" } }
			if (token === "xoxp-revoked") throw slackError("token_revoked")
			throw slackError("channel_not_found")
		},
		history: async () => ({
			messages: [
				{
					ts: "1796739100.000100",
					user: "U0KAMAL01",
					text: "<@U0BOT0003> https://sifars.slack.com/archives/D0REVOKED/p1796738580000100",
				},
			],
		}),
	})

	await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0REVOKE1",
			ts: "1796739100.000100",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(forgetSpy).toHaveBeenCalledWith({
		teamId: "T0TEST001",
		userId: "U0KAMAL01",
	})
})

test("untagged group prompt guides the model to act on requests referencing someone else and only skip direct human-to-human talk", async () => {
	const client = baseClient({
		info: async () => ({
			channel: { id: "C0SALES01", name: "sales-navigator" },
		}),
		replies: async () => ({
			messages: [
				{
					ts: "1796738647.934709",
					user: "U0KAMAL01",
					text: "<@U0BOT0003> could you continue?",
				},
				{
					ts: "1796738700.000100",
					user: "U0BOT0003",
					text: "Done — moved 4 leads.",
				},
				{
					ts: "1796739200.000100",
					user: "U0KAMAL01",
					text: "inform <@U0MOAZZ02>",
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0SALES01",
			ts: "1796739200.000100",
			threadTs: "1796738647.934709",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "inform <@U0MOAZZ02>",
			untagged: "group",
		},
		session: {
			agent: "agy",
			threadId: "t-1",
			lastSeenTs: "1796738700.000100",
		},
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.text).toContain("Kamaljot Singh: inform @Moazzam Rahman")
	expect(turn.text).toContain("- Moazzam Rahman: <@U0MOAZZ02>")
	expect(turn.text).toContain("asking you to act on or notify someone else")
	expect(turn.text).toContain("[SKIP]")
})

test("steerInput makes untagged group steers conditional so unrelated side-talk leaves the running task unchanged", async () => {
	const client = baseClient({
		replies: async () => ({
			messages: [
				{
					ts: "1796739300.000100",
					user: "U0KAMAL01",
					text: "<@U0MOAZZ02> what do you think?",
				},
			],
		}),
	})

	const groupSteer = await steerInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0SALES01",
			ts: "1796739300.000100",
			threadTs: "1796738647.934709",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "<@U0MOAZZ02> what do you think?",
			untagged: "group",
		},
		botUserId: "U0BOT0003",
	})
	expect(groupSteer?.text).toContain("ignore it and keep working")
	expect(groupSteer?.text).not.toContain("where it conflicts")

	const directSteer = await steerInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0SALES01",
			ts: "1796739300.000100",
			threadTs: "1796738647.934709",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "<@U0BOT0003> actually skip that",
		},
		botUserId: "U0BOT0003",
	})
	expect(directSteer?.text).toContain("It updates their request")
})

test("new top-level DM includes only the triggering message and excludes older DM messages", async () => {
	const historyCalls: Record<string, unknown>[] = []
	const client = baseClient({
		history: async args => {
			historyCalls.push(args)
			return {
				messages: [
					{
						ts: "1796800000.000200",
						user: "U0KAMAL01",
						text: "Fresh unrelated question",
					},
					{
						ts: "1796700000.000100",
						user: "U0KAMAL01",
						text: "Old task from last week",
					},
					{
						ts: "1796600000.000100",
						user: "U0BOT0003",
						text: "Enter device code ABCD-1234",
					},
				],
			}
		},
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "D0KAMAL01",
			ts: "1796800000.000200",
			isDm: true,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "Fresh unrelated question",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(historyCalls).toEqual([
		{
			channel: "D0KAMAL01",
			latest: "1796800000.000200",
			oldest: "1796800000.000200",
			inclusive: true,
			limit: 1,
		},
	])
	expect(turn.text).toContain("Kamaljot Singh: Fresh unrelated question")
	expect(turn.text).not.toContain("Old task from last week")
	expect(turn.text).not.toContain("Enter device code ABCD-1234")
	expect(turn.transcript).not.toContain("Old task from last week")
})

test("top-level channel mention still includes surrounding channel messages", async () => {
	const historyCalls: Record<string, unknown>[] = []
	const client = baseClient({
		info: async () => ({
			channel: { id: "C0GEN0001", name: "general" },
		}),
		history: async args => {
			historyCalls.push(args)
			return {
				messages: [
					{
						ts: "1796800100.000200",
						user: "U0KAMAL01",
						text: "<@U0BOT0003> summarize what was just decided",
					},
					{
						ts: "1796800050.000100",
						user: "U0MOAZZ02",
						text: "Let's ship v2 on Friday",
					},
				],
			}
		},
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0GEN0001",
			ts: "1796800100.000200",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "<@U0BOT0003> summarize what was just decided",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(historyCalls).toEqual([
		{
			channel: "C0GEN0001",
			latest: "1796800100.000200",
			inclusive: true,
			limit: 20,
		},
	])
	expect(turn.text).toContain("Moazzam Rahman: Let's ship v2 on Friday")
	expect(turn.text).toContain(
		"Kamaljot Singh: @you summarize what was just decided",
	)
})

test("reply inside a DM thread still includes that thread's messages", async () => {
	const client = baseClient({
		replies: async () => ({
			messages: [
				{
					ts: "1796800200.000100",
					user: "U0KAMAL01",
					text: "Draft an outline for Q3",
				},
				{
					ts: "1796800210.000100",
					user: "U0BOT0003",
					text: "Here is the Q3 outline.",
				},
				{
					ts: "1796800220.000100",
					user: "U0KAMAL01",
					text: "Add a risks section",
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "D0KAMAL01",
			ts: "1796800220.000100",
			threadTs: "1796800200.000100",
			isDm: true,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "Add a risks section",
		},
		session: undefined,
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(client.conversations.history).not.toHaveBeenCalled()
	expect(turn.text).toContain("Kamaljot Singh: Draft an outline for Q3")
	expect(turn.text).toContain("you (the bot): Here is the Q3 outline.")
	expect(turn.text).toContain("Kamaljot Singh: Add a risks section")
})

test("plain message trigger already covered by session.lastSeenTs returns an empty turn", async () => {
	const client = baseClient({
		info: async () => ({
			channel: { id: "C0RACE001", name: "general" },
		}),
		replies: async () => ({
			messages: [
				{
					ts: "1796800300.000100",
					user: "U0KAMAL01",
					text: "Earlier message",
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0RACE001",
			ts: "1796800300.000100",
			threadTs: "1796800300.000050",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			text: "Earlier message",
		},
		session: {
			agent: "codex",
			threadId: "t-race",
			lastSeenTs: "1796800300.000200",
		},
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.empty).toBe(true)
	expect(turn.transcript).toBe("")
	expect(turn.attachments).toEqual([])
})

test("via answer trigger with ts <= session.lastSeenTs is not empty and includes the answer cleanly", async () => {
	const client = baseClient({
		info: async () => ({
			channel: { id: "C0RACE002", name: "general" },
		}),
		replies: async () => ({
			messages: [
				{
					ts: "1796800400.000100",
					user: "U0BOT0003",
					text: "Should I ship this?",
				},
			],
		}),
	})

	const turn = await buildTurnInput({
		client: client as unknown as App["client"],
		trigger: {
			channel: "C0RACE002",
			ts: "1796800400.000100",
			threadTs: "1796800400.000050",
			isDm: false,
			teamId: "T0TEST001",
			userId: "U0KAMAL01",
			via: "answer",
			request: 'They answered "Ship it".',
		},
		session: {
			agent: "codex",
			threadId: "t-ans",
			lastSeenTs: "1796800400.000300",
		},
		botUserId: "U0BOT0003",
		contextMessages: 20,
	})

	expect(turn.empty).toBe(false)
	expect(turn.text).toContain('They answered "Ship it".')
	expect(turn.text).not.toContain("New Slack messages in the same thread")
})

test.each([
	["reaction", "robot_face", "reacted with :robot_face:"],
	["shortcut", "Summarize this", 'used "Ask'],
] as const)(
	"via %s trigger with ts <= session.lastSeenTs still includes the targeted message",
	async (via, request, expectedPrompt) => {
		const client = baseClient({
			info: async () => ({
				channel: { id: "C0RACE003", name: "general" },
			}),
			replies: async () => ({
				messages: [
					{
						ts: "1796800500.000100",
						user: "U0KAMAL01",
						text: "Draft the Q4 report",
					},
				],
			}),
		})

		const turn = await buildTurnInput({
			client: client as unknown as App["client"],
			trigger: {
				channel: "C0RACE003",
				ts: "1796800500.000100",
				threadTs: "1796800500.000050",
				isDm: false,
				teamId: "T0TEST001",
				userId: "U0KAMAL01",
				via,
				request,
			},
			session: {
				agent: "codex",
				threadId: "t-via",
				lastSeenTs: "1796800500.000300",
			},
			botUserId: "U0BOT0003",
			contextMessages: 20,
		})

		expect(turn.empty).toBe(false)
		expect(turn.text).toContain("Kamaljot Singh: Draft the Q4 report")
		expect(turn.text).toContain(expectedPrompt)
	},
)
