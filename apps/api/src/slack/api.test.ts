import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { callSlack, capabilities, methods, type SlackClient } from "./api"
import * as tokens from "./user-tokens"
import { transfer } from "./transfers"

const person = { teamId: "T00000001", userId: "U00000001" }
const apiCall = mock(
	async (_method: string, _args: Record<string, unknown>) => ({
		ok: true,
		messages: [{ text: "Found" }],
		response_metadata: { next_cursor: "next-page" },
	}),
)
const members = mock(async (_args: unknown) => ({
	members: [person.userId],
	response_metadata: {},
}))
const info = mock(async (_args: unknown) => ({
	channel: { id: "C00000001", is_private: true, is_member: true },
}))
const client = {
	apiCall,
	conversations: {
		info,
		members,
		list: async () => ({
			channels: [{ id: "C00000001", name: "general" }],
		}),
	},
} as unknown as SlackClient
let connection: ReturnType<typeof spyOn<typeof tokens, "connection">>
beforeEach(() => {
	connection = spyOn(tokens, "connection").mockResolvedValue(null)
	apiCall.mockClear()
	apiCall.mockImplementation(async () => ({
		ok: true,
		messages: [{ text: "Found" }],
		response_metadata: { next_cursor: "next-page" },
	}))
	members.mockImplementation(async () => ({
		members: [person.userId],
		response_metadata: {},
	}))
	info.mockClear()
})
afterEach(() => connection.mockRestore())

test("private bot access checks requester membership before reading or writing", async () => {
	members.mockResolvedValueOnce({
		members: ["U_OTHER"],
		response_metadata: {},
	})
	await expect(
		callSlack(client, person, {
			method: "conversations.history",
			args: { channel: "C00000001" },
		}),
	).rejects.toThrow("aren't a member")
	expect(apiCall).not.toHaveBeenCalled()
	members.mockResolvedValueOnce({
		members: ["U_OTHER"],
		response_metadata: {},
	})
	await expect(
		callSlack(client, person, {
			method: "chat.postMessage",
			args: { channel: "C00000001", text: "hello" },
			as: "laddu",
		}),
	).rejects.toThrow("aren't a member")
	expect(apiCall).not.toHaveBeenCalled()
})

test("user searches use only the requester's host token and preserve pagination", async () => {
	connection.mockResolvedValue({
		token: "private-token",
		scopes: ["search:read"],
		connectedAt: "2026-10-16",
	})
	const result = await callSlack(client, person, {
		method: "search.messages",
		args: { query: "in:general decision", count: 20, page: 2 },
	})
	expect(apiCall).toHaveBeenCalledWith("search.messages", {
		token: "private-token",
		query: "in:general decision",
		count: 20,
		page: 2,
	})
	expect(result.result.response_metadata?.next_cursor).toBe("next-page")
	expect(JSON.stringify(result)).not.toContain("private-token")
	expect(info).not.toHaveBeenCalled()
})

test("tokens, other-user overrides, paid and arbitrary methods are rejected", async () => {
	for (const method of [
		"admin.users.remove",
		"lists.create",
		"views.open",
		"oauth.v2.access",
		"__proto__",
		"constructor",
	])
		await expect(callSlack(client, person, { method })).rejects.toThrow(
			"isn't exposed",
		)
	for (const args of [
		{ query: "x", token: "other-token" },
		{ query: "x", team_id: "other-team" },
	])
		await expect(
			callSlack(client, person, { method: "search.messages", args }),
		).rejects.toThrow("Unsupported argument")
	await expect(
		callSlack(client, person, {
			method: "users.profile.set",
			args: { profile: {}, user: "U_OTHER" },
		}),
	).rejects.toThrow("Unsupported argument")
	expect(apiCall).not.toHaveBeenCalled()
})

test("user-only operations never silently fall back to the bot", async () => {
	await expect(
		callSlack(client, person, {
			method: "search.messages",
			args: { query: "decision" },
		}),
	).rejects.toThrow("Connect your Slack")
	await expect(
		callSlack(client, person, {
			method: "conversations.create",
			args: { name: "new-channel" },
			as: "laddu",
		}),
	).rejects.toThrow("requires --as user")
	expect(apiCall).not.toHaveBeenCalled()
})

test("channel names resolve exactly and bot calls cannot impersonate a person", async () => {
	await callSlack(client, person, {
		method: "chat.postMessage",
		args: { channel: "#general", text: "hello" },
		as: "laddu",
	})
	expect(apiCall).toHaveBeenCalledWith("chat.postMessage", {
		channel: "C00000001",
		text: "hello",
	})
	await expect(
		callSlack(client, person, {
			method: "chat.postMessage",
			args: { channel: "C00000001", text: "x", username: "Boss" },
		}),
	).rejects.toThrow("Unsupported argument")
})

test("missing scopes produce reconnect guidance without discarding a valid token", async () => {
	connection.mockResolvedValue({
		token: "private-token",
		scopes: ["chat:write"],
		connectedAt: "2026-10-16",
	})
	apiCall.mockRejectedValueOnce({
		data: { error: "missing_scope", needed: "search:read" },
	})
	await expect(
		callSlack(client, person, {
			method: "search.messages",
			args: { query: "x" },
		}),
	).rejects.toThrow("Reconnect with slack connect")
})

test("capability discovery never returns tokens or enables standalone canvases", async () => {
	connection.mockResolvedValue({
		token: "private-token",
		scopes: ["chat:write"],
		connectedAt: "2026-10-16",
	})
	const catalog = await capabilities(client, person)
	expect(catalog.connected).toBe(true)
	expect(JSON.stringify(catalog)).not.toContain("private-token")
	expect(methods["canvases.create"]?.required).toContain("channel_id")
	expect(methods["lists.create"]).toBeUndefined()
})

test("file downloads reject a non-Slack host before sending credentials", async () => {
	connection.mockResolvedValue({
		token: "private-token",
		scopes: ["files:read"],
		connectedAt: "2026-10-16",
	})
	const fetcher = spyOn(globalThis, "fetch")
	try {
		const fileClient = {
			files: {
				info: async () => ({
					file: {
						url_private_download: "https://attacker.example/file",
						size: 10,
					},
				}),
			},
		} as unknown as SlackClient
		await expect(
			transfer(
				fileClient,
				person,
				new Request("http://local/slack/download?file=F123"),
				"download",
			),
		).rejects.toThrow("unexpected file host")
		expect(fetcher).not.toHaveBeenCalled()
	} finally {
		fetcher.mockRestore()
	}
})

test("file transfers carry bytes through Slack's external upload protocol", async () => {
	connection.mockResolvedValue({
		token: "private-token",
		scopes: ["files:read", "files:write"],
		connectedAt: "2026-10-16",
	})
	const bytes = new Uint8Array([0, 255, 1, 128])
	const complete = mock(async (_args: unknown) => ({
		ok: true,
		files: [{ id: "F123" }],
	}))
	const files = {
		getUploadURLExternal: mock(async (_args: unknown) => ({
			upload_url: "https://files.slack.com/upload/v1/abc",
			file_id: "F123",
		})),
		completeUploadExternal: complete,
		info: mock(async (_args: unknown) => ({
			file: {
				size: bytes.length,
				mimetype: "application/octet-stream",
				url_private_download: "https://files.slack.com/download/F123",
			},
		})),
	}
	const fetcher = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response("OK"))
		.mockResolvedValueOnce(new Response(bytes))
	try {
		const fileClient = { ...client, files } as unknown as SlackClient
		const response = await transfer(
			fileClient,
			person,
			new Request(
				"http://local/slack/upload?channel=C00000001&filename=test.bin&thread_ts=123.456",
				{ method: "PUT", body: bytes },
			),
			"upload",
		)
		expect(response.status).toBe(200)
		expect(complete).toHaveBeenCalledWith({
			token: "private-token",
			files: [{ id: "F123", title: "test.bin" }],
			channel_id: "C00000001",
			thread_ts: "123.456",
		})
		const downloaded = await transfer(
			fileClient,
			person,
			new Request("http://local/slack/download?file=F123"),
			"download",
		)
		expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes)
	} finally {
		fetcher.mockRestore()
	}
})

test("chat.postMessage appends a Sent-by context block when attribution footer is provided", async () => {
	await callSlack(client, person, {
		method: "chat.postMessage",
		args: { channel: "#general", text: "Release is live" },
		as: "laddu",
		footer: "Sent by @dot — Codex 6.2 Astra high fast",
	})
	expect(apiCall).toHaveBeenCalledWith("chat.postMessage", {
		channel: "C00000001",
		text: "Release is live",
		blocks: [
			{
				type: "section",
				text: { type: "mrkdwn", text: "Release is live" },
			},
			{
				type: "context",
				elements: [
					{
						type: "mrkdwn",
						text: "Sent by @dot — Codex 6.2 Astra high fast",
					},
				],
			},
		],
	})
})

test("chat.postMessage appends attribution context block to caller-provided blocks and falls back on invalid_blocks", async () => {
	await callSlack(client, person, {
		method: "chat.postMessage",
		args: {
			channel: "C00000001",
			text: "Fallback",
			blocks: [{ type: "divider" }],
		},
		as: "laddu",
		footer: "Sent by @dot — Claude Sonnet 5.5 max",
	})
	expect(apiCall).toHaveBeenCalledWith("chat.postMessage", {
		channel: "C00000001",
		text: "Fallback",
		blocks: [
			{ type: "divider" },
			{
				type: "context",
				elements: [
					{
						type: "mrkdwn",
						text: "Sent by @dot — Claude Sonnet 5.5 max",
					},
				],
			},
		],
	})
	apiCall.mockClear()
	apiCall.mockRejectedValueOnce({ data: { error: "invalid_blocks" } })
	await callSlack(client, person, {
		method: "chat.postMessage",
		args: { channel: "C00000001", text: "Fallback text" },
		as: "laddu",
		footer: "Sent by @dot — Claude Sonnet 5.5 max",
	})
	expect(apiCall).toHaveBeenLastCalledWith("chat.postMessage", {
		channel: "C00000001",
		text: "Fallback text\n\n_Sent by @dot — Claude Sonnet 5.5 max_",
	})
})

test("chat.postMessage keeps mrkdwn section blocks for long messages past 3,000 chars", async () => {
	const longText = `*Status*\n${"x".repeat(2_500)}\n\n*Details*\n${"y".repeat(2_500)}`
	await callSlack(client, person, {
		method: "chat.postMessage",
		args: { channel: "C00000001", text: longText },
		as: "laddu",
		footer: "Sent by @dot — Codex 6.2 Astra high fast",
	})
	const [, sent] = apiCall.mock.calls.at(-1)!
	const blocks = sent.blocks as {
		type: string
		text?: { type: string; text: string }
	}[]
	expect(blocks).toHaveLength(3)
	expect(blocks[0]).toMatchObject({
		type: "section",
		text: { type: "mrkdwn" },
	})
	expect(blocks[1]).toMatchObject({
		type: "section",
		text: { type: "mrkdwn" },
	})
	expect(blocks[2]).toEqual({
		type: "context",
		elements: [
			{
				type: "mrkdwn",
				text: "Sent by @dot — Codex 6.2 Astra high fast",
			},
		],
	} as unknown as (typeof blocks)[number])
})

test("on-behalf sends use only the native badge without an edit or duplicate post", async () => {
	const previous = Bun.env.SLACK_MCP_SEND
	Bun.env.SLACK_MCP_SEND = "true"
	connection.mockResolvedValue({
		token: "user-token",
		scopes: ["chat:write"],
		connectedAt: "today",
	})
	const response = Response.json({
		result: {
			content: [
				{
					text: JSON.stringify({
						message_context: {
							message_ts: "123.456",
							channel_id: "C00000001",
						},
					}),
				},
			],
		},
	})
	const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(response)
	const send = () =>
		callSlack(client, person, {
			method: "chat.postMessage",
			as: "user",
			args: { channel: "C00000001", text: "Hello", thread_ts: "123.123" },
			footer: "Codex high",
		})
	try {
		await send()
		expect(
			JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).params
				.arguments,
		).toEqual({
			channel_id: "C00000001",
			message: "Hello",
			thread_ts: "123.123",
		})
		fetcher.mockRejectedValueOnce(new Error("timeout"))
		await expect(send()).rejects.toThrow()
		expect(fetcher).toHaveBeenCalledTimes(2)
		expect(apiCall).not.toHaveBeenCalled()
	} finally {
		fetcher.mockRestore()
		if (previous === undefined) delete Bun.env.SLACK_MCP_SEND
		else Bun.env.SLACK_MCP_SEND = previous
	}
})

test("explicit MCP rejections preserve token cleanup and Slack Connect delivery", async () => {
	const previous = Bun.env.SLACK_MCP_SEND
	Bun.env.SLACK_MCP_SEND = "true"
	connection.mockResolvedValue({
		token: "user-token",
		scopes: ["chat:write"],
		connectedAt: "today",
	})
	const forget = spyOn(tokens, "forget").mockResolvedValue(undefined)
	const restricted = "mcp_externally_shared_channel_restricted"
	const fetcher = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json(
				{ error: { code: -32001, message: "token_revoked" } },
				{ status: 401 },
			),
		)
		.mockResolvedValueOnce(
			Response.json({ error: { message: restricted } }),
		)
		.mockResolvedValueOnce(
			Response.json({
				result: {
					isError: true,
					content: [{ text: JSON.stringify({ error: restricted }) }],
				},
			}),
		)
		.mockRejectedValue(new Error("unexpected dispatch"))
	const send = (text = "Hello") =>
		callSlack(client, person, {
			method: "chat.postMessage",
			as: "user",
			args: { channel: "C00000001", text },
			footer: "Codex high",
		})
	try {
		await expect(send()).rejects.toThrow("token_revoked")
		expect(forget).toHaveBeenCalledWith(person)
		expect(apiCall).not.toHaveBeenCalled()
		await send()
		await send()
		expect(apiCall).toHaveBeenCalledTimes(2)
		for (const text of [
			"*urgent*",
			"~removed~",
			"<https://example.com|details>",
		]) {
			await send(text)
			expect(apiCall).toHaveBeenLastCalledWith(
				"chat.postMessage",
				expect.objectContaining({ text, token: "user-token" }),
			)
		}
		expect(fetcher).toHaveBeenCalledTimes(3)
		expect(JSON.stringify(apiCall.mock.calls)).not.toContain("Codex")
	} finally {
		forget.mockRestore()
		fetcher.mockRestore()
		if (previous === undefined) delete Bun.env.SLACK_MCP_SEND
		else Bun.env.SLACK_MCP_SEND = previous
	}
})
