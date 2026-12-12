import { expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import * as account from "../agent/account"
import * as agy from "../agent/agy"
import * as agents from "../agent/agents"
import * as claude from "../agent/claude"
import { clearUsagePause, CodexLimitError } from "../agent/errors"
import * as learning from "../agent/learning"
import type { BotConfig } from "../config"
import * as inflight from "../inflight"
import * as sessions from "../sessions"
import { registerHandlers } from "./handlers"
import * as replies from "./reply"

type Listener = (payload: unknown) => Promise<void>
type Card = {
	channel: string
	thread_ts: string
	user?: string
	text: string
	blocks: {
		type: string
		elements?: {
			action_id: string
			text: { text: string }
			value: string
		}[]
	}[]
}

function setup(options: { tookStep?: boolean; externalAction?: boolean } = {}) {
	const person = { teamId: "T_RETRY", userId: `U_${crypto.randomUUID()}` }
	const channel = `C_RETRY_${crypto.randomUUID()}`
	const threadTs = "100.00001"
	const ts = "100.00002"
	const botUserId = "U_LADDU"
	const original = {
		ts,
		user: person.userId,
		text: "Answer the first request",
	}
	const later = {
		ts: "100.00003",
		user: person.userId,
		text: "Different request",
	}
	const messages = [
		{ ts: threadTs, user: person.userId, text: "Earlier conversation" },
		original,
		later,
	]
	const reply = {
		step: mock(() => {}),
		todos: mock(() => {}),
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const postEphemeral = mock(async (_card: Card) => ({ ok: true }))
	const postMessage = mock(async (_card: Card) => ({ ok: true }))
	const client = {
		apiCall: mock(async () => ({ ok: true })),
		chat: { postEphemeral, postMessage },
		conversations: {
			replies: mock(async () => ({ messages })),
			info: mock(async () => ({ channel: { name: "retry" } })),
		},
		reactions: { add: mock(async () => ({ ok: true })) },
		users: { info: mock(async () => ({ user: { real_name: "Tester" } })) },
	}
	const events = new Map<string, Listener>()
	const actions = new Map<string, Listener>()
	const app = {
		client,
		event: (name: string, listener: Listener) => events.set(name, listener),
		action: (name: string, listener: Listener) =>
			actions.set(name, listener),
		command: () => {},
		message: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	const config = { allowedUsers: "*", agent: "codex" } as BotConfig
	const seen: {
		engine: string
		threadId: string | undefined
		input: string
	}[] = []
	const finished = new Map<string, () => void>()
	const connected = spyOn(claude, "claudeAccount").mockResolvedValue({
		method: "plan",
		plan: "pro",
		email: null,
	})
	const getSession = spyOn(sessions, "getSession").mockResolvedValue({
		agent: "codex",
		threadId: "default-thread",
		lastSeenTs: threadTs,
	})
	const saveSession = spyOn(sessions, "saveSession").mockResolvedValue()
	const markStarted = spyOn(inflight, "markStarted").mockResolvedValue()
	const alternative = spyOn(agy, "agyAccount").mockResolvedValue(null)
	const spies = [
		connected,
		getSession,
		saveSession,
		markStarted,
		spyOn(account, "codexAccount").mockResolvedValue(null),
		alternative,
		spyOn(agents.AGENTS.claude, "listModels").mockResolvedValue([]),
		spyOn(inflight, "markRunning").mockResolvedValue(),
		spyOn(inflight, "recordedNoActions").mockResolvedValue(
			!options.externalAction,
		),
		spyOn(inflight, "markDone").mockImplementation(async key => {
			finished.get(key)?.()
		}),
		spyOn(replies, "openReply").mockResolvedValue(
			reply as unknown as replies.Reply,
		),
		spyOn(learning, "afterTurn").mockResolvedValue(),
		spyOn(agents, "runTurn").mockImplementation(async turn => {
			seen.push({
				engine: turn.config.agent,
				threadId: turn.threadId,
				input: turn.input,
			})
			if (seen.length === 1) {
				if (options.tookStep)
					turn.onStep?.({
						id: "tool",
						title: "Running a command",
						status: "in_progress",
					})
				throw new CodexLimitError("You've hit your usage limit.")
			}
			return {
				threadId: "answered-thread",
				text: "Answered.",
				files: [],
				skipped: [],
			}
		}),
	]
	registerHandlers(app, config, botUserId)

	async function mention(message = original) {
		const done = Promise.withResolvers<void>()
		finished.set(`${channel}:${message.ts}`, done.resolve)
		await events.get("app_mention")!({
			client,
			context: { teamId: person.teamId },
			event: { channel, thread_ts: threadTs, ...message },
		})
		await done.promise
	}

	async function stop() {
		await events.get("agent_session_stopped")!({
			client,
			event: { channel, thread_ts: threadTs, user: person.userId },
		})
	}

	function click(
		value: string,
		overrides: {
			userId?: string
			teamId?: string
			channel?: string
			engine?: string
		} = {},
	) {
		const ack = mock(async () => {})
		const respond = mock(async (_message: { text: string }) => {})
		const settled = actions.get(
			`retry_engine_${overrides.engine ?? "claude"}`,
		)!({
			client,
			ack,
			respond,
			action: { value },
			body: {
				type: "block_actions",
				team: { id: overrides.teamId ?? person.teamId },
				user: { id: overrides.userId ?? person.userId },
				channel: { id: overrides.channel ?? channel },
			},
		})
		return { ack, respond, settled }
	}

	return {
		channel,
		threadTs,
		original,
		later,
		person,
		mention,
		stop,
		click,
		seen,
		connected,
		alternative,
		postEphemeral,
		postMessage,
		saveSession,
		markStarted,
		reply,
		restore() {
			for (const spy of spies) spy.mockRestore()
			clearUsagePause(person, "codex")
		},
	}
}

function firstButton(card: Card | undefined) {
	const button = card?.blocks.find(
		block => block.type === "actions",
	)?.elements
	expect(button?.map(item => item.text.text)).toEqual(["Retry with Claude"])
	return button![0]!.value
}

test("a usage cap offers the requester a private, one-time retry of the original message", async () => {
	const fixture = setup()
	try {
		await fixture.mention()
		const card = fixture.postEphemeral.mock.calls[0]?.[0]
		expect(card).toMatchObject({
			channel: fixture.channel,
			thread_ts: fixture.threadTs,
			user: fixture.person.userId,
			text: expect.stringContaining("usage limit"),
		})
		expect(fixture.postMessage).not.toHaveBeenCalled()
		const value = firstButton(card)
		for (const overrides of [
			{ userId: "U_OTHER" },
			{ teamId: "T_OTHER" },
			{ channel: "C_OTHER" },
			{ engine: "agy" },
		]) {
			const attempt = fixture.click(value, overrides)
			await attempt.settled
			expect(attempt.ack).toHaveBeenCalledTimes(1)
			expect(attempt.respond).not.toHaveBeenCalled()
		}
		const owner = fixture.click(value)
		const duplicate = fixture.click(value)
		await Promise.all([owner.settled, duplicate.settled])
		expect(owner.respond).toHaveBeenCalledTimes(1)
		expect(duplicate.respond).not.toHaveBeenCalled()
		expect(
			fixture.seen.map(({ engine, threadId }) => ({ engine, threadId })),
		).toEqual([
			{ engine: "codex", threadId: "default-thread" },
			{ engine: "claude", threadId: undefined },
		])
		expect(fixture.seen[1]?.input).toContain(fixture.original.text)
		expect(fixture.seen[1]?.input).not.toContain(fixture.later.text)
		expect(fixture.saveSession).not.toHaveBeenCalled()
		expect(fixture.markStarted.mock.calls[1]?.[2]).toBe(false)

		await fixture.mention(fixture.later)
		expect(fixture.seen[2]).toMatchObject({
			engine: "codex",
			threadId: "default-thread",
		})
	} finally {
		fixture.restore()
	}
})

test.each([{ tookStep: true }, { externalAction: true }])(
	"a capped request with evidence of action has no retry card (%o)",
	async options => {
		const fixture = setup(options)
		try {
			await fixture.mention()
			expect(fixture.postEphemeral).not.toHaveBeenCalled()
			expect(fixture.reply.fail).toHaveBeenCalled()
		} finally {
			fixture.restore()
		}
	},
)

test.each([
	"new message",
	"edited message",
	"disconnected engine",
	"Stop",
	"wait past expiration",
])("a retry cannot run after a %s", async change => {
	const fixture = setup()
	try {
		await fixture.mention()
		const value = firstButton(fixture.postEphemeral.mock.calls[0]?.[0])
		if (change === "new message") await fixture.mention(fixture.later)
		if (change === "edited message")
			fixture.original.text = "Edited request"
		if (change === "disconnected engine")
			fixture.connected.mockResolvedValue(null)
		if (change === "Stop") await fixture.stop()
		const expired =
			change === "wait past expiration"
				? spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000)
				: undefined
		try {
			await fixture.click(value).settled
		} finally {
			expired?.mockRestore()
		}
		expect(fixture.seen.every(turn => turn.engine === "codex")).toBe(true)
	} finally {
		fixture.restore()
	}
})

test("a retry claimed while the first handler is still posting keeps its place in the queue", async () => {
	const f = setup()
	try {
		let queued: Promise<void> | undefined
		f.postEphemeral.mockImplementationOnce(async card => {
			queued = f.click(firstButton(card)).settled
			await Bun.sleep(0)
			expect(f.markStarted).toHaveBeenCalledTimes(2)
			return { ok: true }
		})
		await f.mention()
		await queued
		expect(f.seen.map(t => t.engine)).toEqual(["codex", "claude"])
	} finally {
		f.restore()
	}
})

test.each(["offer", "click"])(
	"Stop releases the session during a hung retry account check at %s",
	async phase => {
		const f = setup()
		const started = Promise.withResolvers<AbortSignal>()
		try {
			if (phase === "click") await f.mention()
			f.connected.mockImplementationOnce((_config, _user, signal) => {
				started.resolve(signal!)
				return new Promise(() => {})
			})
			const running =
				phase === "offer"
					? f.mention()
					: f.click(firstButton(f.postEphemeral.mock.calls[0]?.[0]))
							.settled
			const signal = await started.promise
			await f.stop()
			await running
			expect(signal.aborted).toBe(true)
			await f.mention(f.later)
			expect(f.seen.map(t => t.engine)).toEqual(["codex", "codex"])
			if (phase === "offer")
				expect(f.postEphemeral).not.toHaveBeenCalled()
		} finally {
			f.restore()
		}
	},
	1500,
)

test("a stalled alternative times out independently of connected engines", async () => {
	const f = setup()
	const deadline = spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController()
		setTimeout(() => controller.abort(), 25)
		return controller.signal
	})
	try {
		f.connected.mockImplementationOnce(() => new Promise(() => {}))
		f.alternative.mockResolvedValue({
			method: "plan",
			email: null,
		})
		await f.mention()
		const actions = f.postEphemeral.mock.calls[0]?.[0].blocks.find(
			b => b.type === "actions",
		)
		expect(actions?.elements?.map(b => b.action_id)).toEqual([
			"retry_engine_agy",
		])
	} finally {
		deadline.mockRestore()
		f.restore()
	}
})
