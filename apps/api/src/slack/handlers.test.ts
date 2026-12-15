import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import * as inflight from "../inflight"
import * as sessions from "../sessions"
import * as agents from "../agent/agents"
import * as context from "./context"
import * as attachments from "./attachments"
import * as replies from "./reply"
import * as questions from "./questions"
import * as sharing from "./shares"
import * as early from "./early-reaction"
import * as learning from "../agent/learning"
import {
	AgyLimitError,
	classify,
	clearUsagePause,
	NotSignedInError,
	pauseForUsageLimit,
	usagePause,
} from "../agent/errors"
import * as account from "../agent/account"
import * as agy from "../agent/agy"
import * as claude from "../agent/claude"
import * as preferences from "../preferences"
import { setPreferences } from "../preferences"
import {
	clearSignInContinuations,
	rememberToolSignIn,
	resumeAfterSignIn,
} from "./continuations"
import { registerHandlers, scheduledRunner, triggerKey } from "./handlers"

const botUserId = "U_LADDU"
const userId = "U_PERSON"
const channel = "C_CHANNEL"
let sequence = 0
let started: ReturnType<typeof spyOn<typeof inflight, "markStarted">>
let serialized: ReturnType<typeof spyOn<typeof sessions, "serialize">>

beforeEach(() => {
	// Observe accepted turns without writing deployment state or starting Codex.
	started = spyOn(inflight, "markStarted").mockResolvedValue(undefined)
	serialized = spyOn(sessions, "serialize").mockResolvedValue(undefined)
})
afterEach(() => {
	started.mockRestore()
	serialized.mockRestore()
})

type Message = {
	ts?: string
	user?: string
	bot_id?: string
	bot_profile?: { id: string }
	subtype?: string
	thread_ts?: string
}

async function reactTo(message: Message | null, lookupFails = false) {
	const ts = `1792100000.${String(++sequence).padStart(6, "0")}`
	let onReaction!: (args: unknown) => Promise<void>
	const app = {
		event: (name: string, handler: typeof onReaction) => {
			if (name === "reaction_added") onReaction = handler
		},
		action: () => {},
		message: () => {},
		command: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	registerHandlers(
		app,
		{ allowedUsers: "*", triggerEmoji: "robot_face" } as BotConfig,
		botUserId,
	)
	const replies = mock(async () => {
		if (lookupFails) throw new Error("Slack unavailable")
		return { messages: message ? [{ ts, ...message }] : [] }
	})
	await onReaction({
		event: {
			reaction: "robot_face",
			user: userId,
			item: { type: "message", channel, ts },
		},
		client: { conversations: { replies } },
		context: { teamId: "T_TEAM" },
	})
	return ts
}

test.each([
	["laddu's own reply", { user: botUserId }],
	["another bot's message", { user: "U_OTHER_BOT", bot_id: "B_OTHER" }],
	["a bot profile", { user: "U_OTHER_BOT", bot_profile: { id: "B_OTHER" } }],
	["a legacy bot message", { user: "U_OTHER_BOT", subtype: "bot_message" }],
	["a message without a user", {}],
] satisfies [string, Message][])(
	"robot reactions ignore %s",
	async (_, message) => {
		await reactTo(message)
		expect(started).not.toHaveBeenCalled()
		expect(serialized).not.toHaveBeenCalled()
	},
)

test("robot reactions ignore messages that cannot be retrieved", async () => {
	await reactTo(null)
	await reactTo(null, true)
	expect(started).not.toHaveBeenCalled()
	expect(serialized).not.toHaveBeenCalled()
})

test.each([undefined, "file_share", "thread_broadcast"])(
	"robot reactions still trigger user messages with subtype %s",
	async subtype => {
		const threadTs = "1792100000.000000"
		const ts = await reactTo({ user: userId, subtype, thread_ts: threadTs })
		expect(started).toHaveBeenCalledWith(
			`${channel}:${ts}:reaction:${userId}`,
			expect.objectContaining({
				channel,
				ts,
				threadTs,
				userId,
				via: "reaction",
			}),
		)
		expect(serialized).toHaveBeenCalledWith(
			`${channel}:${threadTs}:${userId}`,
			expect.any(Function),
		)
	},
)

test.each(["success", "reaction with file", "failure", "stop"] as const)(
	"agent DM lifecycle: %s clears working status and persists only successful work",
	async outcome => {
		serialized.mockImplementation(async (_key, task) => task())
		const extraSpies: { mockRestore(): void }[] = []
		let finished!: () => void
		const done = new Promise<void>(resolve => {
			finished = resolve
		})
		let running!: () => void
		const ready = new Promise<void>(resolve => {
			running = resolve
		})
		const reply = {
			ts: "3.001",
			streaming: true,
			step: mock(() => {}),
			todos: mock(() => {}),
			finish: mock(async (_text: string, _footer?: string) => {}),
			fail: mock(async () => {}),
			cancel: mock(async () => {}),
			discard: mock(async () => {}),
		}
		const withReaction = outcome === "reaction with file"
		const added = Promise.withResolvers<void>()
		const observed = Promise.withResolvers<object>()
		extraSpies.push(
			spyOn(early, "predict").mockResolvedValue({
				score: 0.99,
				emoji: "wave",
			}),
			spyOn(early, "observe").mockImplementation(
				async (_socket, sample) => observed.resolve(sample),
			),
		)
		const files = [{ name: "Report.xlsx", data: new Uint8Array([1]) }]
		const uploaded = spyOn(attachments, "uploadFiles").mockResolvedValue(
			undefined,
		)
		const save = spyOn(sessions, "saveSession").mockResolvedValue(undefined)
		const run = spyOn(agents, "runTurn").mockImplementation(
			async ({ signal }) => {
				await Promise.race([added.promise, Bun.sleep(150)])
				running()
				if (outcome === "stop") {
					await new Promise((_, reject) =>
						signal!.addEventListener(
							"abort",
							() => reject(signal!.reason),
							{ once: true },
						),
					)
				}
				if (outcome === "failure") throw new Error("Example failure")
				return {
					threadId: "codex-thread",
					text: withReaction ? "[REACT:speech_balloon]" : "Done",
					files: withReaction ? files : [],
					skipped: [],
				}
			},
		)
		extraSpies.push(
			save,
			run,
			spyOn(sessions, "getSession").mockResolvedValue(undefined),
			spyOn(inflight, "markReply").mockResolvedValue(undefined),
			spyOn(inflight, "markDone").mockImplementation(async () => {
				finished()
			}),
			spyOn(replies, "openReply").mockResolvedValue(reply),
			spyOn(context, "buildTurnInput").mockResolvedValue({
				text: "Do a task",
				transcript: "Do a task",
				attachments: [],
				linked: [],
				place: "DM",
			}),
			spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
			spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
			uploaded,
			spyOn(learning, "afterTurn").mockResolvedValue(undefined),
		)
		try {
			let onMessage!: (args: unknown) => Promise<void>
			let onStop!: (args: unknown) => Promise<void>
			const apiCall = mock(async () => ({ ok: true }))
			const client = {
				apiCall,
				reactions: {
					add: mock(async ({ name }: { name: string }) => {
						if (name === "wave") added.resolve()
						return { ok: true }
					}),
					remove: mock(async () => ({ ok: true })),
				},
			}
			const app = {
				event: (name: string, handler: typeof onStop) => {
					if (name === "agent_session_stopped") onStop = handler
				},
				message: (handler: typeof onMessage) => {
					onMessage = handler
				},
				action: () => {},
				command: () => {},
				shortcut: () => {},
				view: () => {},
			} as unknown as App
			registerHandlers(
				app,
				{
					allowedUsers: new Set([userId, "U_OTHER"]),
					layaSocket: "/test/laya.sock",
					layaEarly: true,
					agent: "codex",
				} as BotConfig,
				botUserId,
			)
			const ts = `1792200000.${String(++sequence).padStart(6, "0")}`
			await onMessage({
				message: {
					channel: "D_AGENT",
					text: "hello",
					channel_type: "im",
					user: userId,
					ts,
				},
				client,
				context: { teamId: "T_TEAM" },
			})
			await ready
			if (outcome === "stop") {
				const signal = run.mock.calls[0]![0].signal!
				const postEphemeral = mock(async () => ({ ok: true }))
				const stopClient = { chat: { postEphemeral } }
				await onStop({
					event: {
						channel: "D_AGENT",
						thread_ts: ts,
						user: "U_OTHER",
					},
					client: stopClient,
				})
				expect(signal.aborted).toBe(false)
				expect(postEphemeral).toHaveBeenCalledWith(
					expect.objectContaining({
						user: "U_OTHER",
						thread_ts: ts,
						text: expect.stringContaining(
							`Only <@${userId}> can stop this.`,
						),
					}),
				)
				await onStop({
					event: { channel: "D_AGENT", thread_ts: ts, user: userId },
					client: stopClient,
				})
				expect(postEphemeral).toHaveBeenCalledTimes(1)
				expect(signal.aborted).toBe(true)
			}
			await done
			expect(client.reactions.add.mock.calls[0]?.[0].name).toBe("wave")
			const sample = await observed.promise
			expect(JSON.stringify(sample)).not.toContain("hello")
			expect(sample).toMatchObject({
				prediction: "wave",
				delivery: "removed",
			})
			expect(client.reactions.remove).toHaveBeenCalledWith({
				channel: "D_AGENT",
				timestamp: ts,
				name: "wave",
			})
			if (withReaction)
				expect(sample).toMatchObject({
					work: true,
					emoji: "speech_balloon",
				})
			expect(apiCall).toHaveBeenLastCalledWith(
				"agents.sessions.setStatus",
				{
					channel_id: "D_AGENT",
					thread_ts: ts,
					status: "active",
					username: "laddu",
				},
			)
			expect(run).toHaveBeenCalledTimes(1)
			expect(save).toHaveBeenCalledTimes(
				outcome === "success" || withReaction ? 1 : 0,
			)
			if (withReaction) {
				expect(reply.discard).toHaveBeenCalledTimes(1)
				expect(client.reactions.add).toHaveBeenCalledWith({
					channel: "D_AGENT",
					timestamp: ts,
					name: "speech_balloon",
				})
				expect(uploaded).toHaveBeenCalledTimes(1)
				expect(uploaded).toHaveBeenCalledWith(
					client,
					"D_AGENT",
					ts,
					files,
					expect.anything(),
				)
			}
			expect(reply.finish).toHaveBeenCalledTimes(
				outcome === "success" ? 1 : 0,
			)
			expect(reply.fail).toHaveBeenCalledTimes(
				outcome === "failure" ? 1 : 0,
			)
			expect(reply.cancel).toHaveBeenCalledTimes(
				outcome === "stop" ? 1 : 0,
			)
		} finally {
			for (const spy of extraSpies) spy.mockRestore()
		}
	},
)

async function dm(text: string, threadTs = "1792300000.000000") {
	const ts = `1792300000.${String(++sequence).padStart(6, "0")}`
	let onMessage!: (args: unknown) => Promise<void>
	const app = {
		event: () => {},
		action: () => {},
		message: (handler: typeof onMessage) => {
			onMessage = handler
		},
		command: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	registerHandlers(app, { allowedUsers: "*" } as BotConfig, botUserId)
	const postMessage = mock(async () => ({ ok: true }))
	await onMessage({
		message: {
			channel: "D_PERSON",
			channel_type: "im",
			ts,
			thread_ts: threadTs,
			user: userId,
			text,
		},
		client: {
			chat: { postMessage },
			reactions: { add: mock(async () => ({})) },
		},
		context: { teamId: "T_TEAM" },
	})
	await Bun.sleep(0)
	return postMessage
}

test("STOP with nothing running says so, and starts no turn", async () => {
	const postMessage = await dm("STOP")
	expect(started).not.toHaveBeenCalled()
	expect(serialized).not.toHaveBeenCalled()
	expect(postMessage).toHaveBeenCalledWith(
		expect.objectContaining({ markdown_text: "_Nothing to stop._" }),
	)
})

test.each(["stop", "Stop", "STOP please", "please STOP"])(
	"%s is an ordinary message",
	async text => {
		await dm(text)
		expect(serialized).toHaveBeenCalled()
	},
)

/** An untagged reply in a channel thread, with `thread` as what Slack says is in that thread. */
async function replyInThread(
	text: string,
	thread: { user?: string; bot_id?: string; text?: string }[],
	options: {
		author?: string
		subtype?: "file_share" | "thread_broadcast"
		omitThreadTs?: boolean
	} = {},
) {
	const author = options.author ?? userId
	const threadTs = `1792200000.${String(++sequence).padStart(6, "0")}`
	const ts = `1792200001.${String(sequence).padStart(6, "0")}`
	let onMessage!: (args: unknown) => Promise<void>
	const app = {
		event: () => {},
		action: () => {},
		message: (handler: typeof onMessage) => {
			onMessage = handler
		},
		command: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	registerHandlers(app, { allowedUsers: "*" } as BotConfig, botUserId)
	context.recognizeOwnMessages("B_LADDU", botUserId)
	const replies = mock(async () => ({
		messages: [
			{ ts: threadTs, ...thread[0] },
			...thread.slice(1).map((message, index) => ({
				ts: `1792200000.9${String(index).padStart(5, "0")}`,
				thread_ts: threadTs,
				...message,
			})),
		],
	}))
	await onMessage({
		message: {
			channel,
			channel_type: "channel",
			user: author,
			text,
			ts,
			...(options.subtype ? { subtype: options.subtype } : {}),
			...(options.omitThreadTs ? {} : { thread_ts: threadTs }),
			...(options.subtype === "thread_broadcast"
				? { root: { thread_ts: threadTs } }
				: {}),
		},
		client: { conversations: { replies } },
		context: { teamId: "T_TEAM" },
	})
	return { ts, threadTs, replies }
}

test("an untagged reply where laddu is talking with just them is for laddu", async () => {
	const { ts } = await replyInThread("and the weekly one too", [
		{ user: userId, text: `<@${botUserId}> pull the daily numbers` },
		{ user: botUserId, text: "Here they are" },
	])
	expect(started).toHaveBeenCalledWith(
		`${channel}:${ts}`,
		expect.objectContaining({ untagged: "alone" }),
	)
})

test("with others in the thread laddu decides whether it's for it", async () => {
	const { ts } = await replyInThread("can you also add March?", [
		{ user: userId, text: `<@${botUserId}> pull the numbers` },
		{ user: botUserId, text: "Here they are" },
		{ user: "U0COLLEAGUE", text: "nice" },
	])
	expect(started).toHaveBeenCalledWith(
		`${channel}:${ts}`,
		expect.objectContaining({ untagged: "group" }),
	)
})

test("untagged replies are ignored in threads laddu isn't part of", async () => {
	await replyInThread("sounds good", [
		{ user: "U0COLLEAGUE", text: "lunch?" },
	])
	expect(started).not.toHaveBeenCalled()
})

test.each(["inform <@U0COLLEAGUE>", "<@U0COLLEAGUE> what do you think?"])(
	"untagged reply %j mentioning someone else in laddu's thread goes to the model to decide",
	async text => {
		const { ts } = await replyInThread(text, [
			{ user: userId, text: `<@${botUserId}> pull the numbers` },
			{ user: botUserId, text: "Here they are" },
		])
		expect(started).toHaveBeenCalledWith(
			`${channel}:${ts}`,
			expect.objectContaining({ untagged: "group", text }),
		)
	},
)

test("untagged replies mentioning someone else are ignored in threads laddu isn't part of", async () => {
	await replyInThread("<@U0COLLEAGUE> what do you think?", [
		{ user: "U0COLLEAGUE", text: "lunch?" },
	])
	expect(started).not.toHaveBeenCalled()
})

test("untagged thread_broadcast replies in laddu's thread still reach laddu", async () => {
	const { ts } = await replyInThread(
		"inform <@U0COLLEAGUE>",
		[
			{ user: userId, text: `<@${botUserId}> pull the numbers` },
			{ user: botUserId, text: "Here they are" },
		],
		{ subtype: "thread_broadcast", omitThreadTs: true },
	)
	expect(started).toHaveBeenCalledWith(
		`${channel}:${ts}`,
		expect.objectContaining({ untagged: "group" }),
	)
})

test("untagged reply arriving before laddu posts in a reaction-joined thread is not dropped", async () => {
	const threadTs = `1792200000.${String(++sequence).padStart(6, "0")}`
	const replyTs = `1792200001.${String(sequence).padStart(6, "0")}`
	let onReaction!: (args: unknown) => Promise<void>
	let onMessage!: (args: unknown) => Promise<void>
	const app = {
		event: (name: string, handler: typeof onReaction) => {
			if (name === "reaction_added") onReaction = handler
		},
		message: (handler: typeof onMessage) => {
			onMessage = handler
		},
		action: () => {},
		command: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	registerHandlers(
		app,
		{ allowedUsers: "*", triggerEmoji: "robot_face" } as BotConfig,
		botUserId,
	)
	context.recognizeOwnMessages("B_LADDU", botUserId)
	// Before laddu finishes posting, Slack only has the original human parent message.
	const replies = mock(async () => ({
		messages: [{ ts: threadTs, user: userId, text: "enrich these leads" }],
	}))
	const client = { conversations: { replies } }
	await onReaction({
		event: {
			reaction: "robot_face",
			user: userId,
			item: { type: "message", channel, ts: threadTs },
		},
		client,
		context: { teamId: "T_TEAM" },
	})
	await onMessage({
		message: {
			channel,
			channel_type: "channel",
			user: userId,
			text: "also include phone numbers",
			ts: replyTs,
			thread_ts: threadTs,
		},
		client,
		context: { teamId: "T_TEAM" },
	})
	expect(started).toHaveBeenCalledWith(
		`${channel}:${replyTs}`,
		expect.objectContaining({ untagged: "alone", threadTs }),
	)
})

test("auto-continues when an agent ends early with incomplete work or unfinished to-dos", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	let currentTodos:
		| {
				items: {
					text: string
					status: "pending" | "in_progress" | "completed"
				}[]
		  }
		| undefined
	const reply = {
		ts: "4.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(list => {
			currentTodos = list
		}),
		latestTodos: () => currentTodos,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const uploaded = spyOn(attachments, "uploadFiles").mockResolvedValue(
		undefined,
	)
	const saved = spyOn(sessions, "saveSession").mockResolvedValue(undefined)
	let calls = 0
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep, onTodos, threadId }) => {
			calls++
			if (calls === 1) {
				onStep?.({
					id: "s1",
					title: "Researching leads",
					status: "complete",
				})
				onTodos?.({
					items: [
						{ text: "Batch 1", status: "completed" },
						{ text: "Remaining leads", status: "in_progress" },
					],
				})
				return {
					threadId: "codex-thread-1",
					text: "The research is incomplete. Another 2,931 leads still need public checks.",
					files: [
						{ name: "Partial.xlsx", data: new Uint8Array([1]) },
					],
					skipped: [],
				}
			}
			expect(threadId).toBe("codex-thread-1")
			// Session cursor must not advance before continuation completes (for restart recovery).
			expect(saved).not.toHaveBeenCalled()
			onStep?.({ id: "s2", title: "Finishing leads", status: "complete" })
			onTodos?.({
				items: [
					{ text: "Batch 1", status: "completed" },
					{ text: "Remaining leads", status: "completed" },
				],
			})
			return {
				threadId: "codex-thread-1",
				text: "Attached Final.xlsx with all leads researched.",
				files: [{ name: "Final.xlsx", data: new Uint8Array([2]) }],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		uploaded,
		saved,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Then proceed.",
			transcript: "Then proceed.",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792400000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_CONTINUE",
				channel_type: "im",
				user: userId,
				text: "Then proceed.",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).toHaveBeenCalledTimes(2)
		expect(reply.finish).toHaveBeenCalledWith(
			"Attached Final.xlsx with all leads researched.",
			"Codex",
		)
		expect(uploaded).toHaveBeenCalledWith(
			client,
			"D_CONTINUE",
			ts,
			[{ name: "Final.xlsx", data: new Uint8Array([2]) }],
			expect.anything(),
		)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("does not auto-continue when the agent reports a genuine run-wide blocker", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "5.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep }) => {
			onStep?.({ id: "s1", title: "Checking Lusha", status: "complete" })
			return {
				threadId: "codex-thread-2",
				text: "29 of 50 leads verified. Lusha has now hit its monthly search limit and says access will renew next cycle.",
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Verify 50 leads",
			transcript: "Verify 50 leads",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792500000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_BLOCKER",
				channel_type: "im",
				user: userId,
				text: "Verify 50 leads",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).toHaveBeenCalledTimes(1)
		expect(reply.finish).toHaveBeenCalledTimes(1)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("0-step continuation exits cleanly and preserves earlier outbox files", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	let currentTodos:
		| {
				items: {
					text: string
					status: "pending" | "in_progress" | "completed"
				}[]
		  }
		| undefined
	const reply = {
		ts: "6.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(list => {
			currentTodos = list
		}),
		latestTodos: () => currentTodos,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const uploaded = spyOn(attachments, "uploadFiles").mockResolvedValue(
		undefined,
	)
	let calls = 0
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep, onTodos }) => {
			calls++
			if (calls === 1) {
				onStep?.({
					id: "s1",
					title: "Building report",
					status: "complete",
				})
				onTodos?.({
					items: [{ text: "Build report", status: "in_progress" }],
				})
				return {
					threadId: "codex-thread-3",
					text: "Report ready.",
					files: [{ name: "Report.xlsx", data: new Uint8Array([9]) }],
					skipped: [],
				}
			}
			// Confirms the work was already finished without taking more tool steps.
			return {
				threadId: "codex-thread-3",
				text: "Everything requested is complete; Report.xlsx is the final file.",
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		uploaded,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Build the report",
			transcript: "Build the report",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792600000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_PRESERVE",
				channel_type: "im",
				user: userId,
				text: "Build the report",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).toHaveBeenCalledTimes(2)
		expect(uploaded).toHaveBeenCalledWith(
			client,
			"D_PRESERVE",
			ts,
			[{ name: "Report.xlsx", data: new Uint8Array([9]) }],
			expect.anything(),
		)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("yields continuation immediately when a newer human message is queued", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "7.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep }) => {
			onStep?.({ id: "s1", title: "Checking leads", status: "complete" })
			return {
				threadId: "codex-thread-4",
				text: "The research is incomplete. Remaining leads still need checks.",
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		spyOn(sessions, "hasQueued").mockReturnValue(true),
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Check 500 leads",
			transcript: "Check 500 leads",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792700000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_QUEUED",
				channel_type: "im",
				user: userId,
				text: "Check 500 leads",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).toHaveBeenCalledTimes(1)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("interactive Codex turns still run after a usage-limit pause and clear it on success", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "7.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = mock(async () => ({
		threadId: "thread-after-reset",
		text: "Continuing now.",
		files: [],
		skipped: [],
	}))
	const person = { teamId: "T_TEAM", userId: "U_RESET" }
	pauseForUsageLimit(
		person,
		classify(new Error("You've hit your usage limit.")),
	)
	expect(usagePause(person)).not.toBeNull()
	extraSpies.push(
		spyOn(agents, "runTurn").mockImplementation(run),
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "continue",
			transcript: "continue",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("Asia/Kolkata"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792800000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_RESET",
				channel_type: "im",
				user: person.userId,
				text: "continue",
				ts,
			},
			client,
			context: { teamId: person.teamId },
		})
		await done
		expect(run).toHaveBeenCalledTimes(1)
		expect(reply.finish).toHaveBeenCalledWith("Continuing now.", "Codex")
		expect(reply.fail).not.toHaveBeenCalled()
		expect(usagePause(person)).toBeNull()
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("model attribution is enabled by default and omitted when opted out", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const person = { teamId: "T_ATTR", userId: "U_ATTR" }
	const runWith = async (optOut: boolean) => {
		await setPreferences(person, {
			attribution: optOut ? false : undefined,
		})
		const extraSpies: { mockRestore(): void }[] = []
		let finished!: () => void
		const done = new Promise<void>(resolve => {
			finished = resolve
		})
		const reply = {
			ts: "8.001",
			streaming: false,
			step: mock(() => {}),
			todos: mock(() => {}),
			latestTodos: () => undefined,
			finish: mock(async (_text: string, _footer?: string) => {}),
			fail: mock(async () => {}),
			cancel: mock(async () => {}),
			discard: mock(async () => {}),
		}
		extraSpies.push(
			spyOn(agents, "runTurn").mockResolvedValue({
				threadId: "t-attr",
				text: "Answer",
				files: [],
				skipped: [],
				attribution: {
					agent: "claude",
					model: "claude-sonnet-5-5-20260929",
					effort: "max",
				},
			}),
			spyOn(sessions, "getSession").mockResolvedValue(undefined),
			spyOn(sessions, "saveSession").mockResolvedValue(undefined),
			spyOn(inflight, "markDone").mockImplementation(async () => {
				finished()
			}),
			spyOn(replies, "openReply").mockResolvedValue(reply),
			spyOn(context, "buildTurnInput").mockResolvedValue({
				text: "hi",
				transcript: "hi",
				attachments: [],
				linked: [],
				place: "DM",
			}),
			spyOn(context, "userTimezone").mockResolvedValue("UTC"),
			spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
			spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
			spyOn(learning, "afterTurn").mockResolvedValue(undefined),
		)
		try {
			let onMessage!: (args: unknown) => Promise<void>
			const client = {
				apiCall: mock(async () => ({ ok: true })),
				reactions: { add: mock(async () => ({})) },
			}
			const app = {
				event: () => {},
				message: (handler: typeof onMessage) => {
					onMessage = handler
				},
				action: () => {},
				command: () => {},
				shortcut: () => {},
				view: () => {},
			} as unknown as App
			registerHandlers(
				app,
				{ allowedUsers: "*", agent: "codex" } as BotConfig,
				botUserId,
			)
			const ts = `1792900000.${String(++sequence).padStart(6, "0")}`
			await onMessage({
				message: {
					channel: "D_ATTR",
					channel_type: "im",
					user: person.userId,
					text: "hi",
					ts,
				},
				client,
				context: { teamId: person.teamId },
			})
			await done
			return reply.finish.mock.calls[0]
		} finally {
			for (const spy of extraSpies) spy.mockRestore()
		}
	}
	try {
		expect(await runWith(false)).toEqual([
			"Answer",
			"Claude Sonnet 5.5 max",
		])
		expect(await runWith(true)).toEqual(["Answer", undefined])
	} finally {
		await setPreferences(person, { attribution: undefined })
	}
})

test("scheduled tasks include attribution by default and omit it when opted out", async () => {
	const person = { teamId: "T_SCHED_ATTR", userId: "U_SCHED_ATTR" }
	const postMessage = mock(async (_args: unknown) => ({ ok: true }))
	const client = {
		chat: { postMessage },
		users: { info: async () => ({ user: { real_name: "Tester" } }) },
	} as unknown as App["client"]
	const runSpy = spyOn(agents, "runTurn").mockResolvedValue({
		threadId: "sched-1",
		text: "Weekly summary.",
		files: [],
		skipped: [],
		attribution: {
			agent: "codex",
			model: "gpt-6.2-astra",
			effort: "high",
			fast: true,
		},
	})
	const uploadSpy = spyOn(attachments, "uploadFiles").mockResolvedValue(
		undefined,
	)
	const learnSpy = spyOn(learning, "afterTurn").mockResolvedValue(undefined)
	const job = {
		id: "job-1",
		...person,
		name: "Weekly",
		task: "Summarize",
		at: new Date().toISOString(),
		timezone: "UTC",
		post: "channel" as const,
		channel: "C_SCHED",
		threadTs: "1.001",
		createdAt: "2026-11-28T00:00:00Z",
	}
	try {
		const runner = scheduledRunner(client, { agent: "codex" } as BotConfig)
		await runner.run(job)
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				channel: "C_SCHED",
				blocks: [
					expect.objectContaining({ type: "markdown" }),
					{
						type: "context",
						elements: [
							{
								type: "mrkdwn",
								text: "Codex GPT-6.2 Astra high fast",
							},
						],
					},
				],
			}),
		)
		postMessage.mockClear()
		await setPreferences(person, { attribution: false })
		await runner.run(job)
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				channel: "C_SCHED",
				markdown_text: expect.stringContaining("Weekly summary."),
			}),
		)
	} finally {
		await setPreferences(person, { attribution: undefined })
		runSpy.mockRestore()
		uploadSpy.mockRestore()
		learnSpy.mockRestore()
	}
})

test("surfaces a visible retry step on transient failures and cancels retry wait on Stop", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	let retrying!: () => void
	const waitingToRetry = new Promise<void>(resolve => {
		retrying = resolve
	})
	const steps: Parameters<replies.Reply["step"]>[0][] = []
	const reply = {
		ts: "9.001",
		streaming: true,
		step: mock((step: Parameters<replies.Reply["step"]>[0]) => {
			steps.push(step)
			if (step.notice && step.status === "in_progress") retrying()
		}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockRejectedValue(
		new Error("exceeded retry limit, last status: 429 Too Many Requests"),
	)
	extraSpies.push(
		run,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "research this lead",
			transcript: "research this lead",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		let onStop!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: (name: string, handler: typeof onStop) => {
				if (name === "agent_session_stopped") onStop = handler
			},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1793000000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_RETRY_STOP",
				channel_type: "im",
				user: userId,
				text: "research this lead",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await waitingToRetry
		expect(steps[0]).toEqual(
			expect.objectContaining({
				id: "turn-retry-1",
				title: "Rate limited (429) — retrying in 15s",
				status: "in_progress",
				notice: true,
			}),
		)
		const startedAt = Date.now()
		await onStop({
			event: { channel: "D_RETRY_STOP", thread_ts: ts, user: userId },
			client: {
				chat: { postEphemeral: mock(async () => ({ ok: true })) },
			},
		})
		await done
		// Must abort the 15s backoff immediately rather than waiting it out.
		expect(Date.now() - startedAt).toBeLessThan(2_000)
		expect(reply.cancel).toHaveBeenCalledTimes(1)
		expect(run).toHaveBeenCalledTimes(1)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("retry notices stay silent on untagged group messages that skip and do not count as work steps", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "10.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep }) => {
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "in_progress",
				notice: true,
			})
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "complete",
				notice: true,
			})
			return {
				threadId: "codex-thread-quiet",
				text: context.SKIP,
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "sounds good",
			transcript: "sounds good",
			attachments: [],
			linked: [],
			place: "#general",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const apiCall = mock(async () => ({ ok: true }))
		const threadTs = `1793100000.${String(++sequence).padStart(6, "0")}`
		const ts = `1793100001.${String(sequence).padStart(6, "0")}`
		const client = {
			apiCall,
			reactions: { add: mock(async () => ({})) },
			conversations: {
				replies: mock(async () => ({
					messages: [
						{
							ts: threadTs,
							user: userId,
							text: `<@${botUserId}> pull numbers`,
						},
						{
							ts: `${threadTs}1`,
							thread_ts: threadTs,
							user: botUserId,
							text: "Here they are",
						},
						{
							ts: `${threadTs}2`,
							thread_ts: threadTs,
							user: "U_OTHER",
							text: "thanks",
						},
					],
				})),
			},
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		context.recognizeOwnMessages("B_LADDU", botUserId)
		await onMessage({
			message: {
				channel: "C_QUIET_RETRY",
				channel_type: "channel",
				user: userId,
				text: "sounds good",
				ts,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(reply.step).not.toHaveBeenCalled()
		expect(apiCall).not.toHaveBeenCalled()
		expect(reply.discard).toHaveBeenCalledTimes(1)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("turn retry surfaces waiting and retrying steps and settles them on recovery", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const steps: Parameters<replies.Reply["step"]>[0][] = []
	const reply = {
		ts: "11.001",
		streaming: true,
		step: mock((step: Parameters<replies.Reply["step"]>[0]) => {
			steps.push(step)
		}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	let calls = 0
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep }) => {
			calls++
			if (calls === 1) throw new Error("context window exceeded")
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "in_progress",
				notice: true,
			})
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "complete",
				notice: true,
			})
			return {
				threadId: "codex-thread-recovered",
				text: "Recovered cleanly.",
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "summarize",
			transcript: "summarize",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({})) },
		}
		const app = {
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1793200000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_RECOVER",
				channel_type: "im",
				user: userId,
				text: "summarize",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).toHaveBeenCalledTimes(2)
		expect(steps).toEqual([
			expect.objectContaining({
				id: "turn-retry-1",
				title: "Thread got too long — starting fresh and retrying",
				status: "in_progress",
				notice: true,
			}),
			expect.objectContaining({
				id: "turn-retry-1",
				title: "Thread got too long — starting fresh and retrying (2/2)",
				status: "in_progress",
				notice: true,
			}),
			expect.objectContaining({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "in_progress",
				notice: true,
			}),
			expect.objectContaining({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "complete",
				notice: true,
			}),
			expect.objectContaining({
				id: "turn-retry-1",
				title: "Thread got too long — starting fresh and retrying (2/2)",
				status: "complete",
				notice: true,
			}),
		])
		expect(reply.finish).toHaveBeenCalledWith("Recovered cleanly.", "Codex")
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("explicit @mention steered into a quiet group turn promotes status and surfaces suppressed retry notices", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	let steerableReady!: () => void
	const waitingSteerable = new Promise<void>(resolve => {
		steerableReady = resolve
	})
	let releaseTurn!: () => void
	const holdTurn = new Promise<void>(resolve => {
		releaseTurn = resolve
	})
	const steps: Parameters<replies.Reply["step"]>[0][] = []
	const reply = {
		ts: "12.001",
		streaming: true,
		step: mock((step: Parameters<replies.Reply["step"]>[0]) => {
			steps.push(step)
		}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const steerCalls: string[] = []
	const run = spyOn(agents, "runTurn").mockImplementation(
		async ({ onStep, onSteerable }) => {
			onSteerable?.(async text => {
				steerCalls.push(text)
				return true
			})
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5 in 4m 41s",
				status: "in_progress",
				details:
					"exceeded retry limit, last status: 429 Too Many Requests",
				notice: true,
			})
			steerableReady()
			await holdTurn
			onStep?.({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5 in 4m 41s",
				status: "complete",
				notice: true,
			})
			onSteerable?.(null)
			return {
				threadId: "codex-thread-promoted",
				text: "Here is your WhatsApp draft.",
				files: [],
				skipped: [],
			}
		},
	)
	extraSpies.push(
		run,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "draft me message",
			transcript: "draft me message",
			attachments: [],
			linked: [],
			place: "#pipeline",
		}),
		spyOn(context, "steerInput").mockResolvedValue({
			text: "New message from Kamal: @you",
			attachments: [],
			line: "Kamal: @you",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		let onMention!: (args: unknown) => Promise<void>
		const apiCall = mock(async () => ({ ok: true }))
		const reactAdd = mock(async () => ({ ok: true }))
		const threadTs = `1793300000.${String(++sequence).padStart(6, "0")}`
		const firstTs = `1793300001.${String(sequence).padStart(6, "0")}`
		const mentionTs = `1793300002.${String(sequence).padStart(6, "0")}`
		const client = {
			apiCall,
			reactions: { add: reactAdd },
			conversations: {
				replies: mock(async () => ({
					messages: [
						{ ts: threadTs, user: "U_YASH", text: "Prospect post" },
						{
							ts: `${threadTs}1`,
							thread_ts: threadTs,
							user: botUserId,
							text: "Verified match",
						},
					],
				})),
			},
		}
		const app = {
			event: (name: string, handler: typeof onMention) => {
				if (name === "app_mention") onMention = handler
			},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		context.recognizeOwnMessages("B_LADDU", botUserId)

		// 1. Untagged reply in a multi-person thread starts quiet and suppresses the 429 notice.
		await onMessage({
			message: {
				channel: "C_PROMOTE",
				channel_type: "channel",
				user: userId,
				text: "This number is on whatsapp, draft me message",
				ts: firstTs,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await waitingSteerable
		expect(apiCall).not.toHaveBeenCalled()
		expect(steps).toEqual([])

		// 2. Explicit @mention steers into the running quiet turn and immediately promotes it.
		await onMention({
			event: {
				channel: "C_PROMOTE",
				user: userId,
				text: `<@${botUserId}>`,
				ts: mentionTs,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await Bun.sleep(0)
		expect(steerCalls).toHaveLength(1)
		expect(steerCalls[0]).toContain("do not reply [SKIP]")
		expect(apiCall).toHaveBeenCalledWith(
			"agents.sessions.setStatus",
			expect.objectContaining({
				channel_id: "C_PROMOTE",
				thread_ts: threadTs,
				status: "processing",
			}),
		)
		expect(steps).toEqual([
			expect.objectContaining({
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5 in 4m 41s",
				status: "in_progress",
				notice: true,
			}),
		])
		expect(reactAdd).toHaveBeenCalledWith({
			channel: "C_PROMOTE",
			timestamp: mentionTs,
			name: "eyes",
		})

		releaseTurn()
		await done
		expect(reply.finish).toHaveBeenCalledWith(
			"Here is your WhatsApp draft.",
			"Codex",
		)
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("a colleague mention with STOP does not execute STOP; only direct STOP or @bot STOP does", async () => {
	const { ts } = await replyInThread("<@U0COLLEAGUE> STOP", [
		{ user: userId, text: `<@${botUserId}> pull the numbers` },
		{ user: botUserId, text: "Here they are" },
	])
	expect(started).toHaveBeenCalledWith(
		`${channel}:${ts}`,
		expect.objectContaining({
			untagged: "group",
			text: "<@U0COLLEAGUE> STOP",
		}),
	)
	started.mockClear()
	const postMessage = await dm(`<@${botUserId}> STOP`, "1792300099.000000")
	expect(started).not.toHaveBeenCalled()
	expect(postMessage).toHaveBeenCalledWith(
		expect.objectContaining({ markdown_text: "_Nothing to stop._" }),
	)
})

test.each([context.SKIP, "Sure, moving them now."] as const)(
	"quiet group reply (%s) only closes open questions when the model does not skip",
	async modelReply => {
		serialized.mockImplementation(async (_key, task) => task())
		const extraSpies: { mockRestore(): void }[] = []
		let finished!: () => void
		const done = new Promise<void>(resolve => {
			finished = resolve
		})
		const reply = {
			ts: "13.001",
			streaming: true,
			step: mock(() => {}),
			todos: mock(() => {}),
			latestTodos: () => undefined,
			finish: mock(async () => {}),
			fail: mock(async () => {}),
			cancel: mock(async () => {}),
			discard: mock(async () => {}),
		}
		const closeSpy = spyOn(questions, "closeWithMessage").mockReturnValue(
			false,
		)
		extraSpies.push(
			closeSpy,
			spyOn(agents, "runTurn").mockResolvedValue({
				threadId: "t-quiet-q",
				text: modelReply,
				files: [],
				skipped: [],
			}),
			spyOn(sessions, "getSession").mockResolvedValue(undefined),
			spyOn(sessions, "saveSession").mockResolvedValue(undefined),
			spyOn(inflight, "markDone").mockImplementation(async () => {
				finished()
			}),
			spyOn(replies, "openReply").mockResolvedValue(reply),
			spyOn(context, "buildTurnInput").mockResolvedValue({
				text: "<@U0COLLEAGUE> what do you think?",
				transcript: "<@U0COLLEAGUE> what do you think?",
				attachments: [],
				linked: [],
				place: "#general",
			}),
			spyOn(context, "userTimezone").mockResolvedValue("UTC"),
			spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
			spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
			spyOn(learning, "afterTurn").mockResolvedValue(undefined),
		)
		try {
			const threadTs = `1793400000.${String(++sequence).padStart(6, "0")}`
			const ts = `1793400001.${String(sequence).padStart(6, "0")}`
			let onMessage!: (args: unknown) => Promise<void>
			const client = {
				apiCall: mock(async () => ({ ok: true })),
				reactions: { add: mock(async () => ({})) },
				conversations: {
					replies: mock(async () => ({
						messages: [
							{
								ts: threadTs,
								user: userId,
								text: `<@${botUserId}> pull numbers`,
							},
							{
								ts: `${threadTs}1`,
								thread_ts: threadTs,
								user: botUserId,
								text: "Which sheet?",
							},
						],
					})),
				},
			}
			const app = {
				event: () => {},
				message: (handler: typeof onMessage) => {
					onMessage = handler
				},
				action: () => {},
				command: () => {},
				shortcut: () => {},
				view: () => {},
			} as unknown as App
			registerHandlers(
				app,
				{ allowedUsers: "*", agent: "codex" } as BotConfig,
				botUserId,
			)
			context.recognizeOwnMessages("B_LADDU", botUserId)
			await onMessage({
				message: {
					channel: "C_QUIET_Q",
					channel_type: "channel",
					user: userId,
					text: "<@U0COLLEAGUE> what do you think?",
					ts,
					thread_ts: threadTs,
				},
				client,
				context: { teamId: "T_TEAM" },
			})
			await done
			if (modelReply === context.SKIP) {
				expect(closeSpy).not.toHaveBeenCalled()
				expect(reply.discard).toHaveBeenCalledTimes(1)
			} else {
				expect(closeSpy).toHaveBeenCalledWith(
					client,
					`C_QUIET_Q:${threadTs}:${userId}`,
					expect.any(Number),
				)
				expect(reply.finish).toHaveBeenCalledTimes(1)
			}
		} finally {
			for (const spy of extraSpies) spy.mockRestore()
		}
	},
)

test("untagged group message steered into a running turn does not add an eyes reaction", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	let steerableReady!: () => void
	const waitingSteerable = new Promise<void>(resolve => {
		steerableReady = resolve
	})
	let releaseTurn!: () => void
	const holdTurn = new Promise<void>(resolve => {
		releaseTurn = resolve
	})
	const reply = {
		ts: "14.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const steerCalls: string[] = []
	extraSpies.push(
		spyOn(agents, "runTurn").mockImplementation(async ({ onSteerable }) => {
			onSteerable?.(async text => {
				steerCalls.push(text)
				return true
			})
			steerableReady()
			await holdTurn
			onSteerable?.(null)
			return {
				threadId: "t-steer-group",
				text: "Done.",
				files: [],
				skipped: [],
			}
		}),
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "run report",
			transcript: "run report",
			attachments: [],
			linked: [],
			place: "#general",
		}),
		spyOn(context, "steerInput").mockResolvedValue({
			text: "New untagged message ... ignore it and keep working on your current task unchanged:\nKamal: @Colleague what do you think?",
			attachments: [],
			line: "Kamal: @Colleague what do you think?",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMention!: (args: unknown) => Promise<void>
		let onMessage!: (args: unknown) => Promise<void>
		const reactAdd = mock(async () => ({ ok: true }))
		const threadTs = `1793500000.${String(++sequence).padStart(6, "0")}`
		const sideTs = `1793500001.${String(sequence).padStart(6, "0")}`
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: reactAdd },
			conversations: {
				replies: mock(async () => ({
					messages: [
						{
							ts: threadTs,
							user: userId,
							text: `<@${botUserId}> run report`,
						},
					],
				})),
			},
		}
		const app = {
			event: (name: string, handler: typeof onMention) => {
				if (name === "app_mention") onMention = handler
			},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		context.recognizeOwnMessages("B_LADDU", botUserId)
		await onMention({
			event: {
				channel: "C_STEER_GROUP",
				user: userId,
				text: `<@${botUserId}> run report`,
				ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await waitingSteerable
		await onMessage({
			message: {
				channel: "C_STEER_GROUP",
				channel_type: "channel",
				user: userId,
				text: "<@U0COLLEAGUE> what do you think?",
				ts: sideTs,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await Bun.sleep(0)
		expect(steerCalls).toHaveLength(1)
		expect(reactAdd).not.toHaveBeenCalled()
		releaseTurn()
		await done
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("skips a normal message trigger whose ts <= session.lastSeenTs without invoking runTurn", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "15.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockResolvedValue({
		threadId: "t-seen",
		text: "Your last message came through empty.",
		files: [],
		skipped: [],
	})
	const save = spyOn(sessions, "saveSession").mockResolvedValue(undefined)
	const opened = spyOn(replies, "openReply").mockResolvedValue(reply)
	const threadTs = `1793600000.${String(++sequence).padStart(6, "0")}`
	const olderTs = `1793600001.${String(sequence).padStart(6, "0")}`
	const newerSeenTs = `1793600002.${String(sequence).padStart(6, "0")}`
	extraSpies.push(
		run,
		save,
		opened,
		spyOn(sessions, "getSession").mockResolvedValue({
			agent: "codex",
			threadId: "t-seen",
			lastSeenTs: newerSeenTs,
		}),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMention!: (args: unknown) => Promise<void>
		const apiCall = mock(async () => ({ ok: true }))
		const client = {
			apiCall,
			reactions: { add: mock(async () => ({ ok: true })) },
			users: {
				info: mock(async ({ user }: { user: string }) => ({
					user: { real_name: user, tz: "UTC" },
				})),
			},
			conversations: {
				info: mock(async () => ({
					channel: { id: "C_SEEN", name: "general" },
				})),
				replies: mock(async () => ({
					messages: [
						{
							ts: olderTs,
							user: userId,
							text: `<@${botUserId}> earlier message`,
						},
					],
				})),
			},
		}
		const app = {
			event: (name: string, handler: typeof onMention) => {
				if (name === "app_mention") onMention = handler
			},
			message: () => {},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		await onMention({
			event: {
				channel: "C_SEEN",
				user: userId,
				text: `<@${botUserId}> earlier message`,
				ts: olderTs,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).not.toHaveBeenCalled()
		expect(save).not.toHaveBeenCalled()
		expect(reply.finish).not.toHaveBeenCalled()
		expect(opened).not.toHaveBeenCalled()
		expect(apiCall).not.toHaveBeenCalled()
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("skips a normal message trigger when buildTurnInput produces an empty turn", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	const extraSpies: { mockRestore(): void }[] = []
	let finished!: () => void
	const done = new Promise<void>(resolve => {
		finished = resolve
	})
	const reply = {
		ts: "16.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		latestTodos: () => undefined,
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockResolvedValue({
		threadId: "t-deleted",
		text: "Your last message came through empty.",
		files: [],
		skipped: [],
	})
	const save = spyOn(sessions, "saveSession").mockResolvedValue(undefined)
	const threadTs = `1793700000.${String(++sequence).padStart(6, "0")}`
	const seenTs = `1793700001.${String(sequence).padStart(6, "0")}`
	const deletedTs = `1793700002.${String(sequence).padStart(6, "0")}`
	extraSpies.push(
		run,
		save,
		spyOn(sessions, "getSession").mockResolvedValue({
			agent: "codex",
			threadId: "t-deleted",
			lastSeenTs: seenTs,
		}),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			finished()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
		spyOn(learning, "afterTurn").mockResolvedValue(undefined),
	)
	try {
		let onMention!: (args: unknown) => Promise<void>
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({ ok: true })) },
			users: {
				info: mock(async ({ user }: { user: string }) => ({
					user: { real_name: user, tz: "UTC" },
				})),
			},
			conversations: {
				info: mock(async () => ({
					channel: { id: "C_DELETED", name: "general" },
				})),
				// Triggering message was already deleted before fetchMessages ran.
				replies: mock(async () => ({
					messages: [
						{
							ts: seenTs,
							user: userId,
							text: "already seen message",
						},
					],
				})),
			},
		}
		const app = {
			event: (name: string, handler: typeof onMention) => {
				if (name === "app_mention") onMention = handler
			},
			message: () => {},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		await onMention({
			event: {
				channel: "C_DELETED",
				user: userId,
				text: `<@${botUserId}> deleted right away`,
				ts: deletedTs,
				thread_ts: threadTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await done
		expect(run).not.toHaveBeenCalled()
		expect(save).not.toHaveBeenCalled()
		expect(reply.discard).toHaveBeenCalledTimes(1)
		expect(reply.finish).not.toHaveBeenCalled()
	} finally {
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test.each(["question", "key picker"])(
	"a %s answer older than lastSeenTs runs with its context and does not rewind the session",
	async source => {
		serialized.mockImplementation(async (_key, task) => task())
		const extraSpies: { mockRestore(): void }[] = []
		let finished!: () => void
		const done = new Promise<void>(resolve => {
			finished = resolve
		})
		const reply = {
			ts: "17.001",
			streaming: true,
			step: mock(() => {}),
			todos: mock(() => {}),
			latestTodos: () => undefined,
			finish: mock(async () => {}),
			fail: mock(async () => {}),
			cancel: mock(async () => {}),
			discard: mock(async () => {}),
		}
		const threadTs = `1793800000.${String(++sequence).padStart(6, "0")}`
		const olderCardTs = `1793800001.${String(sequence).padStart(6, "0")}`
		const newerSeenTs = `1793800005.${String(sequence).padStart(6, "0")}`
		let capturedInput = ""
		const run = spyOn(agents, "runTurn").mockImplementation(
			async options => {
				capturedInput = options.input
				return {
					threadId: "t-answer",
					text: "Proceeding with option B.",
					files: [],
					skipped: [],
				}
			},
		)
		const save = spyOn(sessions, "saveSession").mockResolvedValue(undefined)
		let onAnswer!: Parameters<typeof questions.registerQuestions>[1]
		let onShare!: Parameters<typeof sharing.registerShares>[2]
		extraSpies.push(
			run,
			save,
			spyOn(sharing, "registerShares").mockImplementation(
				(_app, _deps, handler) => {
					onShare = handler
				},
			),
			spyOn(questions, "registerQuestions").mockImplementation(
				(_app, handler) => {
					onAnswer = handler
				},
			),
			spyOn(sessions, "getSession").mockResolvedValue({
				agent: "codex",
				threadId: "t-answer",
				lastSeenTs: newerSeenTs,
			}),
			spyOn(inflight, "markDone").mockImplementation(async () => {
				finished()
			}),
			spyOn(replies, "openReply").mockResolvedValue(reply),
			spyOn(context, "userTimezone").mockResolvedValue("UTC"),
			spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
			spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
			spyOn(learning, "afterTurn").mockResolvedValue(undefined),
		)
		try {
			const client = {
				apiCall: mock(async () => ({ ok: true })),
				reactions: { add: mock(async () => ({ ok: true })) },
				users: {
					info: mock(async ({ user }: { user: string }) => ({
						user: { real_name: user, tz: "UTC" },
					})),
				},
				conversations: {
					info: mock(async () => ({
						channel: { id: "C_ANSWER", name: "general" },
					})),
					replies: mock(async () => ({
						messages: [
							{
								ts: olderCardTs,
								user: botUserId,
								text: "Which option should I use?",
							},
						],
					})),
				},
			}
			const app = {
				client,
				event: () => {},
				message: () => {},
				action: () => {},
				command: () => {},
				shortcut: () => {},
				view: () => {},
			} as unknown as App
			registerHandlers(
				app,
				{ allowedUsers: "*", agent: "codex" } as BotConfig,
				botUserId,
			)
			const question = {
				teamId: "T_TEAM",
				userId,
				channel: "C_ANSWER",
				threadTs,
				ts: olderCardTs,
			}
			const keyChoice = { name: "SAMPLE_KEY", id: "selected", version: 3 }
			const message = 'They answered "Proceed with option B".'
			if (source === "question") onAnswer(question, message)
			else
				onShare({ ...question, answerId: "unique", keyChoice }, message)
			await done
			expect(run).toHaveBeenCalledTimes(1)
			expect(run.mock.calls[0]![0].slack?.keyChoice).toEqual(
				source === "question" ? undefined : keyChoice,
			)
			if (source !== "question")
				expect(run.mock.calls[0]![0].onSteerable).toBeUndefined()
			expect(capturedInput).toContain(
				'They answered "Proceed with option B".',
			)
			expect(save).toHaveBeenCalledWith(
				`C_ANSWER:${threadTs}:${userId}`,
				expect.objectContaining({
					agent: "codex",
					threadId: "t-answer",
					lastSeenTs: newerSeenTs,
				}),
			)
			expect(reply.finish).toHaveBeenCalledWith(
				"Proceeding with option B.",
				"Codex",
			)
		} finally {
			for (const spy of extraSpies) spy.mockRestore()
		}
	},
)

test.each([
	["codex", "codex"],
	["claude", "claude"],
	["agy", "agy"],
] as const)(
	"resumes original request automatically after %s sign-in and skips duplicate dedupe",
	async (agentKind, provider) => {
		serialized.mockImplementation(async (_key, task) => task())
		clearSignInContinuations()
		const extraSpies: { mockRestore(): void }[] = []
		let turnCount = 0
		let secondDone!: () => void
		const finishedSecond = new Promise<void>(resolve => {
			secondDone = resolve
		})
		let firstDone!: () => void
		const finishedFirst = new Promise<void>(resolve => {
			firstDone = resolve
		})
		const reply = {
			ts: "3.001",
			streaming: true,
			step: mock(() => {}),
			todos: mock(() => {}),
			finish: mock(async (_text: string, _footer?: string) => {}),
			fail: mock(async () => {}),
			cancel: mock(async () => {}),
			discard: mock(async () => {}),
		}
		const run = spyOn(agents, "runTurn").mockImplementation(async () => {
			turnCount++
			if (turnCount === 1) throw new NotSignedInError(agentKind)
			return {
				threadId: `${agentKind}-thread`,
				text: "Picked up after sign-in",
				files: [],
				skipped: [],
			}
		})
		const signInSpy =
			provider === "codex"
				? spyOn(account, "signIn").mockResolvedValue(undefined)
				: provider === "claude"
					? spyOn(claude, "signInClaude").mockResolvedValue(undefined)
					: spyOn(agy, "signInAgy").mockResolvedValue(undefined)
		let doneCalls = 0
		extraSpies.push(
			run,
			signInSpy,
			spyOn(preferences, "preferences").mockResolvedValue({
				agent: agentKind,
			}),
			spyOn(preferences, "configFor").mockResolvedValue({
				allowedUsers: "*",
				agent: agentKind,
			} as BotConfig),
			spyOn(sessions, "getSession").mockResolvedValue(undefined),
			spyOn(sessions, "saveSession").mockResolvedValue(undefined),
			spyOn(inflight, "markReply").mockResolvedValue(undefined),
			spyOn(inflight, "markDone").mockImplementation(async () => {
				doneCalls++
				if (doneCalls === 1) firstDone()
				if (doneCalls === 2) secondDone()
			}),
			spyOn(replies, "openReply").mockResolvedValue(reply),
			spyOn(context, "buildTurnInput").mockResolvedValue({
				text: "Summarize my emails",
				transcript: "Summarize my emails",
				attachments: [],
				linked: [],
				place: "DM",
			}),
			spyOn(context, "userTimezone").mockResolvedValue("UTC"),
			spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
			spyOn(attachments, "uploadFiles").mockResolvedValue(undefined),
			spyOn(learning, "afterTurn").mockResolvedValue(undefined),
		)
		try {
			let onMessage!: (args: unknown) => Promise<void>
			const client = {
				apiCall: mock(async () => ({ ok: true })),
				reactions: { add: mock(async () => ({ ok: true })) },
			}
			const app = {
				client,
				event: () => {},
				message: (handler: typeof onMessage) => {
					onMessage = handler
				},
				action: () => {},
				command: () => {},
				shortcut: () => {},
				view: () => {},
			} as unknown as App
			registerHandlers(
				app,
				{ allowedUsers: "*", agent: agentKind } as BotConfig,
				botUserId,
			)
			const ts = `1792900000.${String(++sequence).padStart(6, "0")}`
			await onMessage({
				message: {
					channel: "D_SIGNIN",
					channel_type: "im",
					user: userId,
					text: "Summarize my emails",
					ts,
				},
				client,
				context: { teamId: "T_TEAM" },
			})
			await finishedFirst
			expect(signInSpy).toHaveBeenCalledTimes(1)
			expect(reply.discard).toHaveBeenCalledTimes(1)
			expect(reply.finish).not.toHaveBeenCalled()

			expect(
				resumeAfterSignIn({ teamId: "T_TEAM", userId }, provider),
			).toBe(true)
			await finishedSecond
			expect(run).toHaveBeenCalledTimes(2)
			expect(reply.finish).toHaveBeenCalledWith(
				"Picked up after sign-in",
				expect.any(String),
			)
		} finally {
			clearSignInContinuations()
			for (const spy of extraSpies) spy.mockRestore()
		}
	},
)

test("STOP cancels a pending sign-in continuation and reacts with white_check_mark", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	clearSignInContinuations()
	const extraSpies: { mockRestore(): void }[] = []
	let firstDone!: () => void
	const finishedFirst = new Promise<void>(resolve => {
		firstDone = resolve
	})
	const reply = {
		ts: "3.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const run = spyOn(agents, "runTurn").mockRejectedValue(
		new NotSignedInError("codex"),
	)
	extraSpies.push(
		run,
		spyOn(account, "signIn").mockResolvedValue(undefined),
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			firstDone()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Do the task",
			transcript: "Do the task",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const reactAdd = mock(async () => ({ ok: true }))
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: reactAdd },
			chat: { postMessage: mock(async () => ({ ok: true })) },
		}
		const app = {
			client,
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792910000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_STOP_SIGNIN",
				channel_type: "im",
				user: userId,
				text: "Do the task",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await finishedFirst

		const stopTs = `1792910000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_STOP_SIGNIN",
				channel_type: "im",
				user: userId,
				text: "STOP",
				thread_ts: ts,
				ts: stopTs,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		expect(reactAdd).toHaveBeenCalledWith({
			channel: "D_STOP_SIGNIN",
			timestamp: stopTs,
			name: "white_check_mark",
		})
		expect(resumeAfterSignIn({ teamId: "T_TEAM", userId }, "codex")).toBe(
			false,
		)
		expect(run).toHaveBeenCalledTimes(1)
	} finally {
		clearSignInContinuations()
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("mid-turn tool sign-in resumes as an answer turn for Microsoft and Slack in the same thread", async () => {
	clearSignInContinuations()
	const client = {
		apiCall: mock(async () => ({ ok: true })),
		reactions: { add: mock(async () => ({ ok: true })) },
	}
	const app = {
		client,
		event: () => {},
		message: () => {},
		action: () => {},
		command: () => {},
		shortcut: () => {},
		view: () => {},
	} as unknown as App
	registerHandlers(
		app,
		{ allowedUsers: "*", agent: "codex" } as BotConfig,
		botUserId,
	)
	const asker = {
		teamId: "T_TEAM",
		userId,
		channel: "C_TOOL_SIGNIN",
		threadTs: "1792920000.000001",
	}
	try {
		rememberToolSignIn("microsoft", asker, "Microsoft connected.")
		expect(
			resumeAfterSignIn({ teamId: "T_TEAM", userId }, "microsoft"),
		).toBe(true)
		expect(started).toHaveBeenCalledTimes(1)
		expect(started).toHaveBeenLastCalledWith(
			`${asker.channel}:${asker.threadTs}:answer:${userId}`,
			expect.objectContaining({
				channel: asker.channel,
				threadTs: asker.threadTs,
				via: "answer",
				request: "Microsoft connected.",
			}),
		)

		// A second mid-turn tool sign-in in the same thread also resumes (not blocked by dedupe).
		rememberToolSignIn("slack", asker, "Slack connected.")
		expect(resumeAfterSignIn({ teamId: "T_TEAM", userId }, "slack")).toBe(
			true,
		)
		expect(started).toHaveBeenCalledTimes(2)
		expect(started).toHaveBeenLastCalledWith(
			`${asker.channel}:${asker.threadTs}:answer:${userId}`,
			expect.objectContaining({
				via: "answer",
				request: "Slack connected.",
			}),
		)
	} finally {
		clearSignInContinuations()
	}
})

test("scheduled automations suppress public channel spam and send at most one owner DM while paused on usage or auth limits", async () => {
	const person = {
		teamId: "T_QUOTA",
		userId: `U_QUOTA_${crypto.randomUUID().slice(0, 8)}`,
	}
	const postMessage = mock(async (_args: unknown) => ({ ok: true }))
	const open = mock(async ({ users }: { users: string }) => ({
		channel: { id: `D_${users}` },
	}))
	const client = {
		chat: { postMessage },
		conversations: { open },
		users: { info: async () => ({ user: { real_name: "Owner" } }) },
	} as unknown as App["client"]
	let currentAgent: BotConfig["agent"] = "agy"
	const configSpy = spyOn(preferences, "configFor").mockImplementation(
		async config => ({ ...config, agent: currentAgent }),
	)
	const runSpy = spyOn(agents, "runTurn").mockRejectedValue(
		new AgyLimitError(
			"⚠ Individual quota reached for Gemini 4 Neon (High). Resets in 45m.",
		),
	)
	const job = {
		id: "auto-1",
		...person,
		name: "Lead research",
		task: "Research prospect",
		at: new Date().toISOString(),
		timezone: "UTC",
		post: "thread" as const,
		channel: "C_PUBLIC",
		threadTs: "10.001",
		createdAt: "2026-12-08T00:00:00Z",
		failures: 99,
	}
	try {
		const runner = scheduledRunner(client, { agent: "codex" } as BotConfig)

		// Three triggers while quota-limited: runTurn runs once, 0 public posts, 1 private DM.
		expect(await runner.run(job)).toBe("paused")
		expect(
			await runner.run({ ...job, id: "auto-2", threadTs: "10.002" }),
		).toBe("paused")
		expect(
			await runner.run({ ...job, id: "auto-3", threadTs: "10.003" }),
		).toBe("paused")
		expect(runSpy).toHaveBeenCalledTimes(1)
		expect(usagePause(person, "agy")).toContain("Individual quota reached")
		expect(usagePause(person, "codex")).toBeNull()
		expect(postMessage).toHaveBeenCalledTimes(1)
		expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
			channel: `D_${person.userId}`,
			markdown_text: expect.stringContaining("Individual quota reached"),
		})
		expect(
			postMessage.mock.calls.some(
				call =>
					(call[0] as { channel?: string }).channel === "C_PUBLIC",
			),
		).toBe(false)

		// Auth failures also suppress public channel posts and deduplicate the owner DM.
		clearUsagePause(person, "agy")
		postMessage.mockClear()
		runSpy.mockClear()
		runSpy.mockRejectedValue(new NotSignedInError("agy"))
		expect(await runner.run(job)).toBe("paused")
		expect(await runner.run({ ...job, id: "auto-4" })).toBe("paused")
		expect(runSpy).toHaveBeenCalledTimes(1)
		expect(postMessage).toHaveBeenCalledTimes(1)
		expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
			channel: `D_${person.userId}`,
			markdown_text: expect.stringContaining(
				"Antigravity isn't connected",
			),
		})

		// OpenCode free_limit pauses only opencode and deduplicates DM scheduled jobs too.
		postMessage.mockClear()
		runSpy.mockClear()
		currentAgent = "opencode"
		runSpy.mockRejectedValue(new Error("Hit free usage limit"))
		const dmJob = { ...job, id: "dm-1", post: "dm" as const }
		expect(await runner.run(dmJob)).toBe("paused")
		expect(await runner.run({ ...dmJob, id: "dm-2" })).toBe("paused")
		expect(runSpy).toHaveBeenCalledTimes(1)
		expect(usagePause(person, "opencode")).toContain("OpenCode")
		expect(postMessage).toHaveBeenCalledTimes(1)
	} finally {
		clearUsagePause(person, "agy")
		clearUsagePause(person, "opencode")
		configSpy.mockRestore()
		runSpy.mockRestore()
	}
})

test("scheduledRunner retries transient DNS/network errors with backoff before failing", async () => {
	const person = {
		teamId: "T_DNS",
		userId: `U_DNS_${crypto.randomUUID().slice(0, 8)}`,
	}
	const postMessage = mock(async (_args: unknown) => ({ ok: true }))
	const client = {
		chat: { postMessage },
		conversations: {
			open: async ({ users }: { users: string }) => ({
				channel: { id: `D_${users}` },
			}),
		},
		users: {
			info: async () => ({ user: { real_name: "Test User" } }),
		},
	} as unknown as App["client"]
	const configSpy = spyOn(preferences, "configFor").mockImplementation(
		async base => ({ ...base, agent: "claude" }),
	)
	let calls = 0
	const runSpy = spyOn(agents, "runTurn").mockImplementation(async () => {
		calls++
		if (calls <= 2)
			throw new Error(
				"API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)",
			)
		return {
			threadId: "thread-dns-ok",
			text: "Scrape finished cleanly.",
			files: [],
			skipped: [],
		}
	})
	const learnSpy = spyOn(learning, "afterTurn").mockResolvedValue()
	const delays: number[] = []
	const job = {
		id: "dns-job-1",
		...person,
		name: "Overnight scrape",
		task: "Run scrape",
		at: new Date().toISOString(),
		timezone: "UTC",
		post: "dm" as const,
		channel: `D_${person.userId}`,
		threadTs: "",
		createdAt: "2026-12-08T00:00:00Z",
		failures: 99,
	}
	try {
		const runner = scheduledRunner(
			client,
			{ agent: "claude" } as BotConfig,
			{
				sleep: async ms => {
					delays.push(ms)
				},
			},
		)
		expect(await runner.run(job)).toBe("done")
		expect(runSpy).toHaveBeenCalledTimes(3)
		expect(delays).toEqual([15_000, 30_000])
		expect(postMessage).toHaveBeenCalledTimes(1)
		expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
			text: expect.stringContaining("Scrape finished cleanly."),
		})
	} finally {
		learnSpy.mockRestore()
		configSpy.mockRestore()
		runSpy.mockRestore()
	}
})

test("first-time unauthenticated user gets a ChatGPT/Claude/Antigravity picker and auto-resumes on the chosen engine", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	clearSignInContinuations()
	const newUserId = `U_NEW_${crypto.randomUUID().slice(0, 8)}`
	const newPerson = { teamId: "T_TEAM", userId: newUserId }
	const extraSpies: { mockRestore(): void }[] = []
	let turnCount = 0
	let firstDone!: () => void
	let secondDone!: () => void
	const finishedFirst = new Promise<void>(resolve => {
		firstDone = resolve
	})
	const finishedSecond = new Promise<void>(resolve => {
		secondDone = resolve
	})
	const reply = {
		ts: "3.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const seenAgents: string[] = []
	const run = spyOn(agents, "runTurn").mockImplementation(async options => {
		turnCount++
		seenAgents.push(options.config.agent)
		if (turnCount === 1) throw new NotSignedInError("codex")
		return {
			threadId: "claude-picked-thread",
			text: "Answered on Claude after connecting",
			files: [],
			skipped: [],
		}
	})
	const listSpy = spyOn(agents.AGENTS.claude, "listModels").mockResolvedValue(
		[],
	)
	const signInSpy = spyOn(account, "signIn").mockResolvedValue(undefined)
	let doneCalls = 0
	extraSpies.push(
		run,
		listSpy,
		signInSpy,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			doneCalls++
			if (doneCalls === 1) firstDone()
			if (doneCalls === 2) secondDone()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Help me draft an email",
			transcript: "Help me draft an email",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(learning, "afterTurn").mockResolvedValue(),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const postMessage = mock(async (_args: unknown) => ({
			ok: true,
			ts: "9.001",
			channel: "D_NEW_USER",
		}))
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({ ok: true })) },
			chat: {
				postMessage,
				postEphemeral: mock(async () => ({ ok: true })),
			},
			views: { publish: mock(async () => ({ ok: true })) },
		}
		const app = {
			client,
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792950000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_NEW_USER",
				channel_type: "im",
				user: newUserId,
				text: "Help me draft an email",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await finishedFirst

		// First-time user gets the 3-provider connect picker instead of a ChatGPT-only device code.
		expect(signInSpy).not.toHaveBeenCalled()
		expect(postMessage).toHaveBeenCalledTimes(1)
		const noticeJson = JSON.stringify(postMessage.mock.calls[0]?.[0])
		expect(noticeJson).toContain("Connect an AI account")
		expect(noticeJson).toContain("home_chatgpt")
		expect(noticeJson).toContain("home_claude_connect")
		expect(noticeJson).toContain("home_agy_connect")

		// Connecting Claude saves their agent preference and automatically runs the original request.
		expect(resumeAfterSignIn(newPerson, "claude")).toBe(true)
		await finishedSecond
		expect((await preferences.preferences(newPerson)).agent).toBe("claude")
		expect(seenAgents).toEqual(["codex", "claude"])
		expect(reply.finish).toHaveBeenCalledWith(
			"Answered on Claude after connecting",
			expect.any(String),
		)
	} finally {
		clearSignInContinuations()
		await setPreferences(newPerson, { agent: undefined })
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("OpenCode free_limit shows the multi-provider connect picker and resumes after connecting", async () => {
	serialized.mockImplementation(async (_key, task) => task())
	clearSignInContinuations()
	const ocUserId = `U_OC_${crypto.randomUUID().slice(0, 8)}`
	const ocPerson = { teamId: "T_TEAM", userId: ocUserId }
	await setPreferences(ocPerson, { agent: "opencode" })
	const extraSpies: { mockRestore(): void }[] = []
	let turnCount = 0
	let firstDone!: () => void
	let secondDone!: () => void
	const finishedFirst = new Promise<void>(resolve => {
		firstDone = resolve
	})
	const finishedSecond = new Promise<void>(resolve => {
		secondDone = resolve
	})
	const reply = {
		ts: "3.001",
		streaming: true,
		step: mock(() => {}),
		todos: mock(() => {}),
		finish: mock(async () => {}),
		fail: mock(async () => {}),
		cancel: mock(async () => {}),
		discard: mock(async () => {}),
	}
	const seenAgents: string[] = []
	const run = spyOn(agents, "runTurn").mockImplementation(async options => {
		turnCount++
		seenAgents.push(options.config.agent)
		if (turnCount === 1) throw new Error("Hit OpenCode free usage limit")
		return {
			threadId: "agy-picked-thread",
			text: "Answered on Antigravity",
			files: [],
			skipped: [],
		}
	})
	const ocListSpy = spyOn(
		agents.AGENTS.opencode,
		"listModels",
	).mockResolvedValue([])
	const agyListSpy = spyOn(agents.AGENTS.agy, "listModels").mockResolvedValue(
		[],
	)
	let doneCalls = 0
	extraSpies.push(
		run,
		ocListSpy,
		agyListSpy,
		spyOn(sessions, "getSession").mockResolvedValue(undefined),
		spyOn(sessions, "saveSession").mockResolvedValue(undefined),
		spyOn(inflight, "markReply").mockResolvedValue(undefined),
		spyOn(inflight, "markDone").mockImplementation(async () => {
			doneCalls++
			if (doneCalls === 1) firstDone()
			if (doneCalls === 2) secondDone()
		}),
		spyOn(replies, "openReply").mockResolvedValue(reply),
		spyOn(context, "buildTurnInput").mockResolvedValue({
			text: "Research leads",
			transcript: "Research leads",
			attachments: [],
			linked: [],
			place: "DM",
		}),
		spyOn(context, "userTimezone").mockResolvedValue("UTC"),
		spyOn(attachments, "downloadAttachments").mockResolvedValue([]),
		spyOn(learning, "afterTurn").mockResolvedValue(),
	)
	try {
		let onMessage!: (args: unknown) => Promise<void>
		const postMessage = mock(async (_args: unknown) => ({
			ok: true,
			ts: "9.002",
			channel: "D_OC_USER",
		}))
		const client = {
			apiCall: mock(async () => ({ ok: true })),
			reactions: { add: mock(async () => ({ ok: true })) },
			chat: {
				postMessage,
				postEphemeral: mock(async () => ({ ok: true })),
			},
			views: { publish: mock(async () => ({ ok: true })) },
		}
		const app = {
			client,
			event: () => {},
			message: (handler: typeof onMessage) => {
				onMessage = handler
			},
			action: () => {},
			command: () => {},
			shortcut: () => {},
			view: () => {},
		} as unknown as App
		registerHandlers(
			app,
			{ allowedUsers: "*", agent: "codex" } as BotConfig,
			botUserId,
		)
		const ts = `1792960000.${String(++sequence).padStart(6, "0")}`
		await onMessage({
			message: {
				channel: "D_OC_USER",
				channel_type: "im",
				user: ocUserId,
				text: "Research leads",
				ts,
			},
			client,
			context: { teamId: "T_TEAM" },
		})
		await finishedFirst

		expect(reply.fail).not.toHaveBeenCalled()
		expect(postMessage).toHaveBeenCalledTimes(1)
		const noticeJson = JSON.stringify(postMessage.mock.calls[0]?.[0])
		expect(noticeJson).toContain("OpenCode's free limit is reached")
		expect(noticeJson).toContain("home_chatgpt")
		expect(noticeJson).toContain("home_claude_connect")
		expect(noticeJson).toContain("home_agy_connect")

		expect(resumeAfterSignIn(ocPerson, "agy")).toBe(true)
		await finishedSecond
		expect((await preferences.preferences(ocPerson)).agent).toBe("agy")
		expect(seenAgents).toEqual(["opencode", "agy"])
	} finally {
		clearSignInContinuations()
		clearUsagePause(ocPerson, "opencode")
		await setPreferences(ocPerson, { agent: undefined })
		for (const spy of extraSpies) spy.mockRestore()
	}
})

test("a shared scheduled task runs on its runner's account, and their pause is theirs", async () => {
	const owner = { teamId: "T_SHARED_RUN", userId: "U_SHARED_OWNER" }
	const runner = `U_SHARED_RUNNER_${crypto.randomUUID().slice(0, 8)}`
	const postMessage = mock(async (_args: unknown) => ({ ok: true }))
	const open = mock(async ({ users }: { users: string }) => ({
		channel: { id: `D_${users}` },
	}))
	const client = {
		chat: { postMessage },
		conversations: { open },
		users: { info: async () => ({ user: { real_name: "Owner" } }) },
	} as unknown as App["client"]
	const runSpy = spyOn(agents, "runTurn").mockResolvedValueOnce({
		threadId: "shared-1",
		text: "Pipeline digest.",
		files: [],
		skipped: [],
	})
	const uploadSpy = spyOn(attachments, "uploadFiles").mockResolvedValue(
		undefined,
	)
	const learnSpy = spyOn(learning, "afterTurn").mockResolvedValue(undefined)
	const job = {
		id: "shared-job",
		...owner,
		name: "Pipeline digest",
		task: "Summarize leads",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "channel" as const,
		channel: "C_PIPE",
		threadTs: "1.001",
		createdAt: "2026-12-10T00:00:00Z",
		shared: true,
		runner,
	}
	try {
		const scheduled = scheduledRunner(client, {
			agent: "codex",
		} as BotConfig)
		expect(await scheduled.run(job)).toBe("done")
		const turn = runSpy.mock.calls[0]?.[0] as {
			user: { userId: string }
			input: string
		}
		expect(turn.user.userId).toBe(runner)
		expect(turn.input).toContain("set up by Owner (<@U_SHARED_OWNER>)")
		expect(turn.input).toContain(
			`you're running it for the channel as <@${runner}>`,
		)

		// The runner hits their limit: the pause DM goes to the runner, not the owner.
		runSpy.mockRejectedValueOnce(
			new AgyLimitError("⚠ Individual quota reached. Resets in 45m."),
		)
		const configSpy = spyOn(preferences, "configFor").mockImplementation(
			async config => ({ ...config, agent: "agy" }),
		)
		try {
			expect(await scheduled.run(job)).toBe("paused")
		} finally {
			configSpy.mockRestore()
		}
		expect(open).toHaveBeenCalledWith({ users: runner })
		expect(
			usagePause({ teamId: owner.teamId, userId: runner }, "agy"),
		).toContain("quota")
		expect(usagePause(owner, "agy")).toBeNull()
	} finally {
		runSpy.mockRestore()
		uploadSpy.mockRestore()
		learnSpy.mockRestore()
	}
})

test("two answers to share cards in the same thread are two requests, not a repeat", () => {
	const answer = {
		teamId: "T1",
		userId: "U_KAMAL",
		channel: "C_PIPE",
		ts: "10.000",
		threadTs: "10.000",
		isDm: false,
		via: "answer" as const,
	}
	expect(triggerKey({ ...answer, answerId: "share-1" })).not.toBe(
		triggerKey({ ...answer, answerId: "share-2" }),
	)
})

test("a scheduled run that hits a usage limit after doing something outside reports it stopped part way", async () => {
	const person = {
		teamId: "T_PARTIAL",
		userId: `U_PARTIAL_${crypto.randomUUID().slice(0, 8)}`,
	}
	const client = {
		chat: { postMessage: mock(async () => ({ ok: true })) },
		conversations: {
			open: async () => ({ channel: { id: "D_PARTIAL" } }),
		},
		users: { info: async () => ({ user: { real_name: "Owner" } }) },
	} as unknown as App["client"]
	const job = {
		id: "partial-job",
		...person,
		name: "Lead follow-ups",
		task: "Email each new lead.",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "channel" as const,
		channel: "C_PIPE",
		threadTs: "1.001",
		createdAt: "2026-12-10T00:00:00Z",
	}
	const session = sessions.sessionKey(
		job.channel,
		job.threadTs,
		person.userId,
	)
	const runSpy = spyOn(agents, "runTurn")
		.mockImplementationOnce(async () => {
			inflight.markScheduledAction(session, "sent a Slack DM to @lead")
			throw new AgyLimitError(
				"⚠ Individual quota reached. Resets in 45m.",
			)
		})
		.mockImplementationOnce(async () => {
			throw new AgyLimitError(
				"⚠ Individual quota reached. Resets in 45m.",
			)
		})
	const configSpy = spyOn(preferences, "configFor").mockImplementation(
		async config => ({ ...config, agent: "agy" }),
	)
	try {
		const scheduled = scheduledRunner(client, {
			agent: "codex",
		} as BotConfig)
		expect(await scheduled.run(job)).toBe("partial")
		clearUsagePause(person, "agy")
		// Nothing done outside yet: an ordinary pause, safe to run again (as a backup).
		expect(await scheduled.run(job)).toBe("paused")
	} finally {
		clearUsagePause(person, "agy")
		runSpy.mockRestore()
		configSpy.mockRestore()
	}
})

test("a scheduled run that hits a usage limit after the agent started acting isn't replayed, even with nothing recorded outside", async () => {
	const person = {
		teamId: "T_UNKNOWN",
		userId: `U_UNKNOWN_${crypto.randomUUID().slice(0, 8)}`,
	}
	const client = {
		chat: { postMessage: mock(async () => ({ ok: true })) },
		conversations: {
			open: async () => ({ channel: { id: "D_UNKNOWN" } }),
		},
		users: { info: async () => ({ user: { real_name: "Owner" } }) },
	} as unknown as App["client"]
	const job = {
		id: "unknown-job",
		...person,
		name: "Lead follow-ups",
		task: "Email each new lead.",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "channel" as const,
		channel: "C_PIPE",
		threadTs: "1.002",
		createdAt: "2026-12-10T00:00:00Z",
	}
	// It ran a command (say, curl to a mail API) that the bot never saw, then hit the limit.
	const runSpy = spyOn(agents, "runTurn").mockImplementationOnce(
		async options => {
			options.onStep?.({
				id: "cmd-1",
				title: "Running a command",
				status: "complete",
			})
			throw new AgyLimitError(
				"⚠ Individual quota reached. Resets in 45m.",
			)
		},
	)
	const configSpy = spyOn(preferences, "configFor").mockImplementation(
		async config => ({ ...config, agent: "agy" }),
	)
	try {
		const scheduled = scheduledRunner(client, {
			agent: "codex",
		} as BotConfig)
		expect(await scheduled.run(job)).toBe("partial")
	} finally {
		clearUsagePause(person, "agy")
		runSpy.mockRestore()
		configSpy.mockRestore()
	}
})
