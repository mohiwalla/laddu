import { expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import { postAs, setAppearance } from "../appearance"
import { openReply, showTodos } from "./reply"

type StreamArgs = Parameters<App["client"]["chat"]["appendStream"]>[0]
type StopArgs = Parameters<App["client"]["chat"]["stopStream"]>[0]
type StartArgs = Parameters<App["client"]["chat"]["startStream"]>[0]
const target = {
	channel: "C_ONE",
	threadTs: "1.001",
	userId: "U_ONE",
	teamId: "T_ONE",
}

function streamingClient() {
	const startStream = mock(async (_args: StartArgs) => ({
		ok: true,
		ts: "2.001",
	}))
	const appendStream = mock(async (_args: StreamArgs) => ({ ok: true }))
	const stopStream = mock(async (_args: StopArgs) => ({ ok: true }))
	const postMessage = mock(
		async (_args: Parameters<App["client"]["chat"]["postMessage"]>[0]) => ({
			ok: true,
			ts: "3.001",
		}),
	)
	const update = mock(
		async (_args: Parameters<App["client"]["chat"]["update"]>[0]) => ({
			ok: true,
		}),
	)
	const remove = mock(async () => ({ ok: true }))
	const client = {
		chat: {
			startStream,
			appendStream,
			stopStream,
			postMessage,
			update,
			delete: remove,
		},
	} as unknown as App["client"]
	return {
		client,
		startStream,
		appendStream,
		stopStream,
		postMessage,
		update,
		remove,
	}
}

test("a failed tool attempt stays visible without failing a recovered plan", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	const reply = await openReply(client, target)
	try {
		reply.step({
			id: "download",
			title: "Reading the canvas",
			status: "error",
			details: "slack download F_ONE canvas.html",
		})
		// Exercise a failure already published to Slack, not only one pending at finish.
		expect(startStream).toHaveBeenCalled()
		reply.step({
			id: "browser",
			title: "Reading the canvas in the browser",
			status: "complete",
		})
	} finally {
		await reply.finish("Converted all 10 points into checkboxes.")
	}
	const chunks = [
		...startStream.mock.calls,
		...appendStream.mock.calls,
		...stopStream.mock.calls,
	].flatMap(([args]) => args.chunks ?? [])
	expect(
		chunks.some(
			chunk => chunk.type === "task_update" && chunk.status === "error",
		),
	).toBe(false)
	expect(chunks).toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "download",
			title: "Attempt failed: Reading the canvas",
			details: expect.stringContaining("slack download"),
		}),
	)
	expect(chunks).toContainEqual({
		type: "markdown_text",
		text: "Converted all 10 points into checkboxes.",
	})
})

test("retry notice opens the progress stream, updates in place across attempts, and finishes cleanly", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	const reply = await openReply(client, target)
	try {
		reply.step({
			id: "codex-retry-1",
			title: "Rate limited (429) — retrying 1/5",
			status: "in_progress",
			details: "exceeded retry limit, last status: 429 Too Many Requests",
			notice: true,
		})
		expect(startStream).toHaveBeenCalledTimes(1)
		expect(startStream.mock.calls[0]![0].chunks).toContainEqual(
			expect.objectContaining({
				type: "task_update",
				id: "codex-retry-1",
				title: "Rate limited (429) — retrying 1/5",
				status: "in_progress",
				details: expect.stringContaining("429 Too Many Requests"),
			}),
		)
		reply.step({
			id: "codex-retry-1",
			title: "Rate limited (429) — retrying 2/5",
			status: "in_progress",
			details: "exceeded retry limit, last status: 429 Too Many Requests",
			notice: true,
		})
		reply.step({
			id: "codex-retry-1",
			title: "Rate limited (429) — retrying 2/5",
			status: "complete",
			notice: true,
		})
	} finally {
		await reply.finish("Here is the researched lead.")
	}
	const laterChunks = [
		...appendStream.mock.calls,
		...stopStream.mock.calls,
	].flatMap(([args]) => args.chunks ?? [])
	expect(laterChunks).toContainEqual({
		type: "task_update",
		id: "codex-retry-1",
		title: "Rate limited (429) — retrying 2/5",
		status: "complete",
	})
	expect(laterChunks).toContainEqual({
		type: "markdown_text",
		text: "Here is the researched lead.",
	})
})

test("a terminal failure still marks the plan failed and explains the failure", async () => {
	const { client, stopStream } = streamingClient()
	const reply = await openReply(client, target)
	reply.step({ id: "read", title: "Reading", status: "in_progress" })
	await reply.fail("The model connection could not be restored.")
	const chunks = stopStream.mock.calls[0]![0].chunks!
	expect(chunks).toContainEqual(
		expect.objectContaining({ type: "task_update", status: "error" }),
	)
	expect(chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Failed after /),
		}),
	)
	expect(chunks).toContainEqual({
		type: "markdown_text",
		text: ":warning: The model connection could not be restored.",
	})
})

test("stopping a turn does not label it failed", async () => {
	const { client, stopStream } = streamingClient()
	const reply = await openReply(client, target)
	reply.step({ id: "read", title: "Reading", status: "error" })
	await reply.cancel()
	const chunks = stopStream.mock.calls[0]![0].chunks!
	expect(
		chunks.some(
			chunk => chunk.type === "task_update" && chunk.status === "error",
		),
	).toBe(false)
	expect(chunks).toContainEqual({ type: "plan_update", title: "Stopped" })
})

test("a direct answer creates no progress message before the final response", async () => {
	const { client, startStream, postMessage } = streamingClient()
	const recorded = mock(
		async (_message: { ts: string; streaming: boolean }) => {},
	)
	const reply = await openReply(client, target, recorded)
	expect(startStream).not.toHaveBeenCalled()
	expect(postMessage).not.toHaveBeenCalled()
	expect(recorded).not.toHaveBeenCalled()
	await reply.finish("You're welcome.")
	expect(startStream).not.toHaveBeenCalled()
	expect(postMessage).toHaveBeenCalledTimes(1)
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "You're welcome.",
	})
	expect(recorded).toHaveBeenCalledWith({ ts: "3.001", streaming: false })
})

test.each(["reaction", "files"])(
	"%s-only turns create no empty accordion or placeholder",
	async kind => {
		const { client, startStream, postMessage, remove } = streamingClient()
		const reply = await openReply(client, target)
		if (kind === "reaction") await reply.discard()
		else await reply.finish("")
		expect(startStream).not.toHaveBeenCalled()
		expect(postMessage).not.toHaveBeenCalled()
		expect(remove).not.toHaveBeenCalled()
	},
)

test("failure before any action posts only the error", async () => {
	const { client, startStream, postMessage } = streamingClient()
	const reply = await openReply(client, target)
	await reply.fail("Please sign in again.")
	expect(startStream).not.toHaveBeenCalled()
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: ":warning: Please sign in again.",
	})
})

test("the first action opens an accordion with real command details and no synthetic stages", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	const recorded = mock(
		async (_message: { ts: string; streaming: boolean }) => {},
	)
	const reply = await openReply(client, target, recorded)
	const first = {
		id: "read",
		title: "Reading your checklist",
		status: "in_progress" as const,
		details: "slack canvas read F_ONE",
	}
	reply.step(first)
	reply.step({ ...first, status: "complete" })
	await reply.finish("Updated your checklist.")
	expect(startStream).toHaveBeenCalledTimes(1)
	expect(startStream.mock.calls[0]![0].chunks).toContainEqual({
		type: "plan_update",
		title: first.title,
	})
	expect(recorded).toHaveBeenCalledWith({ ts: "2.001", streaming: true })
	const chunks = [
		...startStream.mock.calls,
		...appendStream.mock.calls,
		...stopStream.mock.calls,
	].flatMap(([args]) => args.chunks ?? [])
	const tasks = chunks.filter(chunk => chunk.type === "task_update")
	expect(tasks.every(task => task.id === first.id)).toBe(true)
	expect(
		tasks.filter(task => task.details?.includes(first.details)),
	).toHaveLength(1)
	expect(
		chunks.some(
			chunk =>
				chunk.type === "plan_update" &&
				/Working on it|Thinking|Reading the conversation/.test(
					chunk.title,
				),
		),
	).toBe(false)
	expect(chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Done · 1 step · /),
		}),
	)
})

test("finishing waits for stream creation and preserves steps received while it opens", async () => {
	const { client, startStream, stopStream } = streamingClient()
	let release!: (message: { ok: boolean; ts: string }) => void
	startStream.mockImplementation(
		() =>
			new Promise(resolve => {
				release = resolve
			}),
	)
	const reply = await openReply(client, target)
	reply.step({ id: "read", title: "Reading", status: "in_progress" })
	reply.step({ id: "read", title: "Reading", status: "complete" })
	reply.step({ id: "edit", title: "Updating", status: "complete" })
	const finishing = reply.finish("Done")
	expect(stopStream).not.toHaveBeenCalled()
	release({ ok: true, ts: "2.001" })
	await finishing
	expect(stopStream.mock.calls[0]![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "edit",
			status: "complete",
		}),
	)
})

test("streaming fallback starts with the actual action and ends with the answer", async () => {
	const { client, startStream, postMessage, update } = streamingClient()
	startStream.mockRejectedValue({ data: { error: "feature_disabled" } })
	const recorded = mock(
		async (_message: { ts: string; streaming: boolean }) => {},
	)
	const reply = await openReply(client, target, recorded)
	expect(postMessage).not.toHaveBeenCalled()
	reply.step({
		id: "edit",
		title: "Updating your checklist",
		status: "in_progress",
	})
	await reply.finish("Done")
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "Updating your checklist",
	})
	expect(recorded).toHaveBeenCalledWith({ ts: "3.001", streaming: false })
	expect(update).toHaveBeenLastCalledWith({
		channel: target.channel,
		ts: "3.001",
		markdown_text: "Done",
	})
})

test("a long turn moves its progress to a new message before Slack ends the stream", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
	const posted: string[] = []
	const now = Date.now()
	const clock = spyOn(Date, "now").mockReturnValue(now)
	try {
		const reply = await openReply(client, target, async m => {
			posted.push(m.ts)
		})
		reply.step({ id: "a", title: "Building", status: "in_progress" })
		reply.step({ id: "b", title: "Testing", status: "complete" })
		await Bun.sleep(900)
		clock.mockReturnValue(now + 9 * 60_000 + 1_000)
		reply.step({ id: "c", title: "Fixing", status: "in_progress" })
		await reply.finish("Shipped")
	} finally {
		clock.mockRestore()
	}
	expect(posted).toEqual(["2.001", "2.002"])
	const closed = stopStream.mock.calls[0]![0]
	expect(closed.ts).toBe("2.001")
	expect(closed.chunks).toContainEqual(
		expect.objectContaining({ id: "a", status: "complete" }),
	)
	// The new message carries the running step and the next one, not finished ones.
	const ids = [
		...(startStream.mock.calls[1]![0].chunks ?? []),
		...appendStream.mock.calls
			.filter(([args]) => args.ts === "2.002")
			.flatMap(([args]) => args.chunks ?? []),
		...(stopStream.mock.calls[1]![0].chunks ?? []),
	].flatMap(chunk => (chunk.type === "task_update" ? [chunk.id] : []))
	expect(new Set(ids)).toEqual(new Set(["a", "c"]))
	expect(stopStream.mock.calls[1]![0].chunks).toContainEqual(
		expect.objectContaining({
			title: expect.stringMatching(/^Done · 3 steps/),
		}),
	)
})

test("progress continues in a new message when Slack already ended the stream", async () => {
	const { client, startStream, appendStream } = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
	appendStream.mockRejectedValueOnce({
		data: { error: "message_not_in_streaming_state" },
	})
	const reply = await openReply(client, target)
	reply.step({ id: "a", title: "Building", status: "in_progress" })
	reply.step({ id: "a", title: "Building", status: "complete" })
	reply.step({ id: "b", title: "Testing", status: "in_progress" })
	await Bun.sleep(900)
	await reply.finish("Done")
	expect(startStream).toHaveBeenCalledTimes(2)
	expect(startStream.mock.calls[1]![0].chunks).toContainEqual(
		expect.objectContaining({ id: "b", status: "in_progress" }),
	)
})

const todos = (current: number) => ({
	title: "Scheduled exports",
	items: ["Design the table", "Cron dispatcher", "Backfill job"].map(
		(text, index) => ({
			text,
			status:
				index < current
					? ("completed" as const)
					: index === current
						? ("in_progress" as const)
						: ("pending" as const),
		}),
	),
})

test("a to-do list goes above the steps, which carry on below it with the answer", async () => {
	const {
		client,
		startStream,
		appendStream,
		stopStream,
		postMessage,
		remove,
	} = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
	const reply = await openReply(client, target)
	reply.step({ id: "read", title: "Reading", status: "complete" })
	reply.step({
		id: "todo",
		title: "Updating the to-do list",
		status: "in_progress",
	})
	reply.todos(todos(0))
	reply.todos(todos(1))
	await Bun.sleep(1_100)
	reply.step({ id: "cron", title: "Writing the cron", status: "in_progress" })
	await reply.finish("All three are in.")
	// Batched: one message with the latest list.
	expect(postMessage).toHaveBeenCalledTimes(1)
	const list = postMessage.mock.calls[0]![0] as {
		blocks: { text?: { text: string } }[]
	}
	expect(list.blocks[0]!.text!.text).toBe(
		":heavy_check_mark: Design the table\n:loading: *Cron dispatcher*\n:white_circle: Backfill job",
	)
	expect(list.blocks[1]!.text!.text).toBe("Scheduled exports")
	// The steps above it went; they start again below it, every one, and the answer ends them.
	expect(remove).toHaveBeenCalledWith({ channel: "C_ONE", ts: "2.001" })
	expect(startStream).toHaveBeenCalledTimes(2)
	const ids = [
		...(startStream.mock.calls[1]![0].chunks ?? []),
		...appendStream.mock.calls
			.filter(([args]) => args.ts === "2.002")
			.flatMap(([args]) => args.chunks ?? []),
		...(stopStream.mock.calls.at(-1)![0].chunks ?? []),
	].flatMap(chunk => (chunk.type === "task_update" ? [chunk.id] : []))
	expect(new Set(ids)).toEqual(new Set(["read", "todo", "cron"]))
	const last = stopStream.mock.calls.at(-1)![0]
	expect(last.ts).toBe("2.002")
	expect(last.chunks).toContainEqual({
		type: "markdown_text",
		text: "All three are in.",
	})
})

test("the to-do list moves back to the bottom once the thread moves on", async () => {
	const { client, postMessage, update, remove } = streamingClient()
	let latest = "3.001"
	let bot: string | undefined
	;(client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: thread.threadTs }, { ts: latest, bot_id: bot }],
		})),
	}
	const thread = { ...target, threadTs: "0.601" }
	const reply = await openReply(client, thread)
	reply.todos(todos(0))
	await Bun.sleep(1_100)
	expect(postMessage).toHaveBeenCalledTimes(1)
	// Nothing new since: edited in place.
	reply.todos(todos(1))
	await Bun.sleep(1_100)
	expect(update).toHaveBeenCalledTimes(1)
	// Its own posts don't move it.
	bot = "B1"
	latest = "3.501"
	reply.todos(todos(1))
	await Bun.sleep(1_100)
	expect(update).toHaveBeenCalledTimes(2)
	// Someone replied: posted again below, the old one removed.
	bot = undefined
	latest = "4.001"
	reply.todos(todos(2))
	await reply.cancel()
	expect(update).toHaveBeenCalledTimes(2)
	expect(postMessage).toHaveBeenCalledTimes(3)
	expect(remove).toHaveBeenCalledWith({ channel: "C_ONE", ts: "3.001" })
	expect(postMessage.mock.calls[2]![0]).toMatchObject({
		markdown_text: "_Stopped._",
	})
})

test("the answer goes below parts posted while it worked", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	;(client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: target.threadTs }, { ts: "9.001", bot_id: "B1" }],
		})),
	}
	const reply = await openReply(client, target)
	reply.step({ id: "post", title: "Posting the haiku", status: "complete" })
	await reply.finish("All three are up.")
	const chunks = stopStream.mock.calls[0]![0].chunks ?? []
	expect(chunks.some(chunk => chunk.type === "markdown_text")).toBe(false)
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "All three are up.",
	})
})

test("another person's reply posted meanwhile doesn't push the answer out of its steps", async () => {
	const thread = { ...target, threadTs: "1.002" }
	const mine = streamingClient()
	;(mine.client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: thread.threadTs }, { ts: "2.004", bot_id: "B1" }],
		})),
	}
	const theirs = streamingClient()
	theirs.postMessage.mockResolvedValue({ ok: true, ts: "2.004" })
	const reply = await openReply(mine.client, thread)
	reply.step({ id: "read", title: "Reading the file", status: "complete" })
	// They asked at the same time; their answer (no steps) lands below these steps.
	const other = await openReply(theirs.client, { ...thread, userId: "U_TWO" })
	await other.finish("Hi!")
	await reply.finish("It says hello.")
	const chunks = mine.stopStream.mock.calls[0]![0].chunks ?? []
	expect(chunks).toContainEqual({
		type: "markdown_text",
		text: "It says hello.",
	})
	expect(mine.postMessage).not.toHaveBeenCalled()
})

test("a part it posted on a later page of the thread still puts the answer below", async () => {
	const thread = { ...target, threadTs: "1.003" }
	const theirs = streamingClient()
	theirs.postMessage.mockResolvedValue({ ok: true, ts: "2.005" })
	await (
		await openReply(theirs.client, { ...thread, userId: "U_TWO" })
	).finish("Hi!")
	const mine = streamingClient()
	const replies = mock(async (args: { cursor?: string }) =>
		args.cursor
			? { messages: [{ ts: "2.006", bot_id: "B1" }] }
			: {
					// The first page holds only another person's reply.
					messages: [
						{ ts: thread.threadTs },
						{ ts: "2.005", bot_id: "B1" },
					],
					response_metadata: { next_cursor: "next" },
				},
	)
	;(mine.client as unknown as { conversations: unknown }).conversations = {
		replies,
	}
	const reply = await openReply(mine.client, thread)
	reply.step({ id: "post", title: "Posting the haiku", status: "complete" })
	await reply.finish("All three are up.")
	expect(replies).toHaveBeenCalledTimes(2)
	expect(mine.postMessage).toHaveBeenCalledWith(
		expect.objectContaining({ markdown_text: "All three are up." }),
	)
})

test("a reply's message in another channel with the same ts doesn't hide one here", async () => {
	const thread = { ...target, threadTs: "1.004" }
	const elsewhere = streamingClient()
	elsewhere.postMessage.mockResolvedValue({ ok: true, ts: "2.007" })
	await (
		await openReply(elsewhere.client, {
			...thread,
			channel: "C_TWO",
			userId: "U_TWO",
		})
	).finish("Hi!")
	const mine = streamingClient()
	;(mine.client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: thread.threadTs }, { ts: "2.007", user: "U_TWO" }],
		})),
	}
	const reply = await openReply(mine.client, thread)
	reply.step({ id: "read", title: "Reading the file", status: "complete" })
	await reply.finish("It says hello.")
	expect(mine.postMessage).toHaveBeenCalledWith(
		expect.objectContaining({ markdown_text: "It says hello." }),
	)
})

test("`slack todo` reaches the reply in progress for that person and thread", async () => {
	const { client, postMessage } = streamingClient()
	const thread = { ...target, threadTs: "7.001" }
	const reply = await openReply(client, thread)
	expect(showTodos({ ...thread, userId: "U_TWO" }, todos(0))).toBe(false)
	expect(showTodos(thread, todos(0))).toBe(true)
	await reply.finish("Done.")
	expect(postMessage).toHaveBeenCalledTimes(2)
	expect(showTodos(thread, todos(1))).toBe(false)
})

test("a later turn in the thread picks up its to-do list instead of adding another", async () => {
	const { client, postMessage, update, remove } = streamingClient()
	const thread = { ...target, threadTs: "5.001" }
	let person = false
	;(client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: person ? [{ ts: "9.001", user: "U_ONE" }] : [],
		})),
	}
	const first = await openReply(client, thread)
	first.todos(todos(0))
	await first.finish("")
	expect(postMessage).toHaveBeenCalledTimes(1)
	// Nobody posted since: the next turn edits it.
	const second = await openReply(client, thread)
	second.todos(todos(1))
	await second.finish("")
	expect(update).toHaveBeenCalledTimes(1)
	expect(postMessage).toHaveBeenCalledTimes(1)
	// They replied: the next turn's list goes below it, and the old one goes.
	person = true
	const third = await openReply(client, thread)
	third.todos(todos(2))
	await third.finish("")
	expect(postMessage).toHaveBeenCalledTimes(2)
	expect(remove).toHaveBeenCalledWith({ channel: "C_ONE", ts: "3.001" })
})

test("direct answer with attribution footer uses markdown + context blocks", async () => {
	const { client, postMessage } = streamingClient()
	const reply = await openReply(client, target)
	await reply.finish("Here is your answer.", "Codex 6.2 Astra high fast")
	expect(postMessage).toHaveBeenCalledTimes(1)
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		text: "Here is your answer.",
		blocks: [
			{ type: "markdown", text: "Here is your answer." },
			{
				type: "context",
				elements: [
					{ type: "mrkdwn", text: "Codex 6.2 Astra high fast" },
				],
			},
		],
	})
})

test("streamed answer attaches attribution context block to stopStream", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	const reply = await openReply(client, target)
	reply.step({ id: "s1", title: "Reading", status: "complete" })
	await reply.finish("Done.", "Claude Sonnet 5.5 max")
	expect(postMessage).not.toHaveBeenCalled()
	expect(stopStream).toHaveBeenCalledWith(
		expect.objectContaining({
			blocks: [
				{
					type: "context",
					elements: [
						{ type: "mrkdwn", text: "Claude Sonnet 5.5 max" },
					],
				},
			],
		}),
	)
})

test("buried streamed answer puts attribution only on the final posted message", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	;(client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: target.threadTs }, { ts: "9.001", bot_id: "B1" }],
		})),
	}
	const reply = await openReply(client, target)
	reply.step({ id: "s1", title: "Posting part 1", status: "complete" })
	await reply.finish("Final wrap-up.", "Codex GPT-6.2 Sol high fast")
	expect(stopStream.mock.calls[0]![0].blocks).toBeUndefined()
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		text: "Final wrap-up.",
		blocks: [
			{ type: "markdown", text: "Final wrap-up." },
			{
				type: "context",
				elements: [
					{ type: "mrkdwn", text: "Codex GPT-6.2 Sol high fast" },
				],
			},
		],
	})
})

test("invalid_blocks falls back cleanly to markdown_text with italic attribution", async () => {
	const { client, postMessage } = streamingClient()
	postMessage.mockRejectedValueOnce({ data: { error: "invalid_blocks" } })
	const reply = await openReply(client, target)
	await reply.finish("Table answer", "Codex 6.2 Astra high fast")
	expect(postMessage).toHaveBeenCalledTimes(2)
	expect(postMessage).toHaveBeenLastCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "Table answer\n\n_Codex 6.2 Astra high fast_",
	})
})

test("placeholder fallback clips fallback text and falls back to fresh post on msg_too_long", async () => {
	const { client, startStream, postMessage, update, remove } =
		streamingClient()
	startStream.mockRejectedValue({ data: { error: "feature_disabled" } })
	update.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
	const longAnswer = "a".repeat(5_000)
	const reply = await openReply(client, target)
	reply.step({ id: "s1", title: "Working", status: "in_progress" })
	await reply.finish(longAnswer, "Codex 6.2 Astra high fast")
	expect(update).toHaveBeenCalledWith(
		expect.objectContaining({
			text: expect.stringMatching(/^a{3499}…$/),
			blocks: [
				{ type: "markdown", text: longAnswer },
				{
					type: "context",
					elements: [
						{ type: "mrkdwn", text: "Codex 6.2 Astra high fast" },
					],
				},
			],
		}),
	)
	expect(postMessage).toHaveBeenLastCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		text: expect.stringMatching(/^a{3499}…$/),
		blocks: [
			{ type: "markdown", text: longAnswer },
			{
				type: "context",
				elements: [
					{ type: "mrkdwn", text: "Codex 6.2 Astra high fast" },
				],
			},
		],
	})
	expect(remove).toHaveBeenCalledWith({
		channel: target.channel,
		ts: "3.001",
	})
})

test("streamed failure closes the plan and posts the error separately on msg_too_long", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	stopStream.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
	const reply = await openReply(client, target)
	reply.step({
		id: "batch",
		title: "Creating batch script",
		status: "in_progress",
	})
	await reply.fail(
		"Your ChatGPT plan hit its usage limit. It resets at 6:56 PM UTC.",
	)
	expect(stopStream).toHaveBeenCalledTimes(2)
	expect(stopStream.mock.calls[1]![0].chunks).toEqual([
		expect.objectContaining({
			type: "task_update",
			id: "batch",
			status: "error",
		}),
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Failed after /),
		}),
	])
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text:
			":warning: Your ChatGPT plan hit its usage limit. It resets at 6:56 PM UTC.",
	})
})

test("streamed failure still closes the header and posts the error if task updates also hit msg_too_long", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	stopStream
		.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
		.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
	const reply = await openReply(client, target)
	reply.step({
		id: "batch",
		title: "Creating batch script",
		status: "in_progress",
	})
	await reply.fail("Your ChatGPT plan hit its usage limit.")
	expect(stopStream).toHaveBeenCalledTimes(3)
	expect(stopStream.mock.calls[2]![0].chunks).toEqual([
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Failed after /),
		}),
	])
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: ":warning: Your ChatGPT plan hit its usage limit.",
	})
})

test("buried streamed failure posts the error below earlier messages", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	;(client as unknown as { conversations: unknown }).conversations = {
		replies: mock(async () => ({
			messages: [{ ts: target.threadTs }, { ts: "9.001", bot_id: "B1" }],
		})),
	}
	const reply = await openReply(client, target)
	reply.step({ id: "post", title: "Posting update", status: "in_progress" })
	await reply.fail("Usage limit reached.")
	const chunks = stopStream.mock.calls[0]![0].chunks ?? []
	expect(chunks.some(chunk => chunk.type === "markdown_text")).toBe(false)
	expect(chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Failed after /),
		}),
	)
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: ":warning: Usage limit reached.",
	})
})

test("streamed stop closes the plan before posting _Stopped._ separately on msg_too_long", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	stopStream.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
	const reply = await openReply(client, target)
	reply.step({ id: "run", title: "Running script", status: "in_progress" })
	await reply.cancel()
	expect(stopStream).toHaveBeenCalledTimes(2)
	expect(stopStream.mock.calls[1]![0].chunks).toEqual([
		expect.objectContaining({
			type: "task_update",
			id: "run",
			status: "complete",
		}),
		{ type: "plan_update", title: "Stopped" },
	])
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "_Stopped._",
	})
})

test("placeholder failure falls back to posting a fresh message on msg_too_long", async () => {
	const { client, startStream, postMessage, update, remove } =
		streamingClient()
	startStream.mockRejectedValue({ data: { error: "feature_disabled" } })
	update.mockRejectedValueOnce({ data: { error: "msg_too_long" } })
	const reply = await openReply(client, target)
	reply.step({ id: "s1", title: "Working", status: "in_progress" })
	await reply.fail("Your ChatGPT plan hit its usage limit.")
	expect(postMessage).toHaveBeenLastCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: ":warning: Your ChatGPT plan hit its usage limit.",
	})
	expect(remove).toHaveBeenCalledWith({
		channel: target.channel,
		ts: "3.001",
	})
})

test("a stream rolls over to a new message before exceeding Slack's 50-task limit", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
	const posted: string[] = []
	const reply = await openReply(client, target, async message => {
		posted.push(message.ts)
	})
	reply.step({ id: "s1", title: "Running parent", status: "in_progress" })
	for (let i = 2; i <= 50; i++)
		reply.step({ id: `s${i}`, title: `Step ${i}`, status: "complete" })
	await Bun.sleep(900)
	// Stream 1 now holds exactly 50 unique tasks. Step 51 must roll over cleanly.
	reply.step({ id: "s51", title: "Step 51", status: "complete" })
	await reply.finish("All 51 done.")

	expect(posted).toEqual(["2.001", "2.002"])
	expect(startStream).toHaveBeenCalledTimes(2)
	const stream1Ids = new Set(
		[
			...(startStream.mock.calls[0]![0].chunks ?? []),
			...appendStream.mock.calls
				.filter(([args]) => args.ts === "2.001")
				.flatMap(([args]) => args.chunks ?? []),
			...(stopStream.mock.calls[0]![0].chunks ?? []),
		].flatMap(chunk => (chunk.type === "task_update" ? [chunk.id] : [])),
	)
	expect(stream1Ids.size).toBe(50)
	expect(stream1Ids.has("s51")).toBe(false)
	expect(stopStream.mock.calls[0]![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/· continued below$/),
		}),
	)
	const stream2Ids = new Set(
		[
			...(startStream.mock.calls[1]![0].chunks ?? []),
			...appendStream.mock.calls
				.filter(([args]) => args.ts === "2.002")
				.flatMap(([args]) => args.chunks ?? []),
			...(stopStream.mock.calls[1]![0].chunks ?? []),
		].flatMap(chunk => (chunk.type === "task_update" ? [chunk.id] : [])),
	)
	expect(stream2Ids).toEqual(new Set(["s1", "s51"]))
	expect(stopStream.mock.calls[1]![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Done · 51 steps/),
		}),
	)
})

test("a mid-turn flush past 50 unique tasks rolls over before sending task 51", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
	const reply = await openReply(client, target)
	for (let i = 1; i <= 50; i++)
		reply.step({ id: `s${i}`, title: `Step ${i}`, status: "complete" })
	await Bun.sleep(900)
	reply.step({ id: "s51", title: "Step 51", status: "in_progress" })
	await Bun.sleep(900)
	expect(startStream).toHaveBeenCalledTimes(2)
	expect(
		appendStream.mock.calls.some(
			([args]) =>
				args.ts === "2.001" &&
				(args.chunks ?? []).some(
					chunk => chunk.type === "task_update" && chunk.id === "s51",
				),
		),
	).toBe(false)
	expect(startStream.mock.calls[1]![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "s51",
			status: "in_progress",
		}),
	)
	await reply.finish("Done.")
	expect(stopStream.mock.calls[1]![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Done · 51 steps/),
		}),
	)
})

test("unflushed bursts past 50 tasks distribute across streams during flush and settle without exceeding 50 per stream", async () => {
	const { client, startStream, appendStream, stopStream } = streamingClient()
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockResolvedValueOnce({ ok: true, ts: "2.002" })
		.mockResolvedValueOnce({ ok: true, ts: "2.003" })
	const reply = await openReply(client, target)
	// s1 opens stream 1; s2..s53 (52 unflushed tasks) all arrive before settle.
	reply.step({ id: "s1", title: "Step 1", status: "complete" })
	for (let i = 2; i <= 53; i++)
		reply.step({ id: `s${i}`, title: `Step ${i}`, status: "complete" })
	await reply.finish("All 53 done.")

	expect(startStream).toHaveBeenCalledTimes(3)
	for (const ts of ["2.001", "2.002", "2.003"]) {
		const ids = new Set(
			[
				...startStream.mock.calls
					.filter((_, index) => `2.00${index + 1}` === ts)
					.flatMap(([args]) => args.chunks ?? []),
				...appendStream.mock.calls
					.filter(([args]) => args.ts === ts)
					.flatMap(([args]) => args.chunks ?? []),
				...stopStream.mock.calls
					.filter(([args]) => args.ts === ts)
					.flatMap(([args]) => args.chunks ?? []),
			].flatMap(chunk =>
				chunk.type === "task_update" ? [chunk.id] : [],
			),
		)
		expect(ids.size).toBeLessThanOrEqual(50)
	}
	const delivered = new Set(
		[
			...startStream.mock.calls,
			...appendStream.mock.calls,
			...stopStream.mock.calls,
		].flatMap(([args]) =>
			(args.chunks ?? []).flatMap(chunk =>
				chunk.type === "task_update" ? [chunk.id] : [],
			),
		),
	)
	expect(delivered.size).toBe(53)
	expect(stopStream.mock.calls.at(-1)![0].chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Done · 53 steps/),
		}),
	)
})

test("a carried step that completes while rollover startStream is awaiting is not marked error on fail", async () => {
	const { client, startStream, stopStream } = streamingClient()
	let releaseSecond!: (value: { ok: boolean; ts: string }) => void
	startStream
		.mockResolvedValueOnce({ ok: true, ts: "2.001" })
		.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseSecond = resolve
				}),
		)
	const now = Date.now()
	const clock = spyOn(Date, "now").mockReturnValue(now)
	try {
		const reply = await openReply(client, target)
		reply.step({ id: "a", title: "Building", status: "in_progress" })
		await Bun.sleep(900)
		// Trigger rollover via 9-minute lifetime.
		clock.mockReturnValue(now + 9 * 60_000 + 1_000)
		reply.step({ id: "b", title: "Testing", status: "in_progress" })
		await Bun.sleep(900)
		// While the second startStream is still pending, step `a` finishes and its flush timer fires.
		reply.step({ id: "a", title: "Building", status: "complete" })
		await Bun.sleep(900)
		releaseSecond({ ok: true, ts: "2.002" })
		await reply.fail("Usage limit reached.")
	} finally {
		clock.mockRestore()
	}
	const lastStop = stopStream.mock.calls.at(-1)![0].chunks ?? []
	expect(lastStop).not.toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "a",
			status: "error",
		}),
	)
	expect(lastStop).toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "b",
			status: "error",
		}),
	)
})

test("mid-turn appearance change closes the stream cleanly and posts the answer with the new identity", async () => {
	const { client, startStream, stopStream, postMessage } = streamingClient()
	const initialAs = {
		username: "OldBot",
		icon_url: "https://laddu.example.com/_laddu/pictures/jalebi.png?v=2",
	}
	let currentAs = { ...initialAs }
	const recorded = mock(
		async (_message: { ts: string; streaming: boolean }) => {},
	)
	const reply = await openReply(
		client,
		{ ...target, as: initialAs },
		recorded,
		async () => currentAs,
	)
	reply.step({
		id: "rename",
		title: "Updating appearance",
		status: "in_progress",
	})
	currentAs = {
		username: "Rasgulla",
		icon_url: "https://laddu.example.com/_laddu/pictures/rasgulla.png?v=2",
	}
	await reply.finish("I'm Rasgulla now.", "Codex 6.2 Astra high fast")

	expect(startStream).toHaveBeenCalledWith(expect.objectContaining(initialAs))
	expect(stopStream).toHaveBeenCalledTimes(1)
	const stopCall = stopStream.mock.calls[0]![0]
	expect(stopCall.blocks).toBeUndefined()
	expect(
		(stopCall.chunks ?? []).some(chunk => chunk.type === "markdown_text"),
	).toBe(false)
	expect(stopCall.chunks).toContainEqual(
		expect.objectContaining({
			type: "task_update",
			id: "rename",
			status: "complete",
		}),
	)
	expect(stopCall.chunks).toContainEqual(
		expect.objectContaining({
			type: "plan_update",
			title: expect.stringMatching(/^Done · 1 step · /),
		}),
	)
	expect(postMessage).toHaveBeenCalledTimes(1)
	expect(postMessage).toHaveBeenCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		text: "I'm Rasgulla now.",
		blocks: [
			{ type: "markdown", text: "I'm Rasgulla now." },
			{
				type: "context",
				elements: [
					{ type: "mrkdwn", text: "Codex 6.2 Astra high fast" },
				],
			},
		],
		username: "Rasgulla",
		icon_url: "https://laddu.example.com/_laddu/pictures/rasgulla.png?v=2",
	})
	expect(recorded).toHaveBeenLastCalledWith({
		ts: "3.001",
		streaming: false,
	})
})

test("mid-turn appearance reset deletes a placeholder reply and posts fresh with default identity", async () => {
	const { client, startStream, postMessage, update, remove } =
		streamingClient()
	startStream.mockRejectedValue({ data: { error: "feature_disabled" } })
	let currentAs: { username?: string; icon_url?: string } = {
		username: "OldBot",
	}
	const reply = await openReply(
		client,
		{ ...target, as: currentAs },
		async () => {},
		async () => currentAs,
	)
	reply.step({
		id: "reset",
		title: "Resetting appearance",
		status: "in_progress",
	})
	currentAs = {}
	await reply.finish("Back to default.")

	expect(update).not.toHaveBeenCalled()
	expect(remove).toHaveBeenCalledWith({
		channel: target.channel,
		ts: "3.001",
	})
	expect(postMessage).toHaveBeenCalledTimes(2)
	expect(postMessage).toHaveBeenLastCalledWith({
		channel: target.channel,
		thread_ts: target.threadTs,
		markdown_text: "Back to default.",
	})
})

test("unchanged appearance keeps the streamed answer inline in stopStream", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	const initialAs = {
		username: "Jalebi",
		icon_url: "https://laddu.example.com/_laddu/pictures/jalebi.png?v=2",
	}
	const reply = await openReply(
		client,
		{ ...target, as: initialAs },
		async () => {},
		async () => ({ ...initialAs }),
	)
	reply.step({ id: "s1", title: "Reading", status: "complete" })
	await reply.finish("Still Jalebi.", "Claude Sonnet 5.5 max")

	expect(postMessage).not.toHaveBeenCalled()
	expect(stopStream).toHaveBeenCalledTimes(1)
	expect(stopStream.mock.calls[0]![0].chunks).toContainEqual({
		type: "markdown_text",
		text: "Still Jalebi.",
	})
	expect(stopStream.mock.calls[0]![0].blocks).toEqual([
		{
			type: "context",
			elements: [{ type: "mrkdwn", text: "Claude Sonnet 5.5 max" }],
		},
	])
})

test("mid-turn setAppearance updates the reply identity via default postAs lookup", async () => {
	const { client, stopStream, postMessage } = streamingClient()
	const person = { teamId: "T_APPEARANCE", userId: "U_APPEARANCE" }
	await setAppearance(person, { name: undefined, picture: undefined })
	try {
		const initialAs = await postAs(person)
		const reply = await openReply(client, {
			...target,
			...person,
			as: initialAs,
		})
		reply.step({
			id: "rename",
			title: "Changing name",
			status: "complete",
		})
		await setAppearance(person, { name: "Jalebi" })
		await reply.finish("Call me Jalebi.")

		expect(
			(stopStream.mock.calls[0]![0].chunks ?? []).some(
				chunk => chunk.type === "markdown_text",
			),
		).toBe(false)
		expect(postMessage).toHaveBeenCalledWith({
			channel: target.channel,
			thread_ts: target.threadTs,
			markdown_text: "Call me Jalebi.",
			username: "Jalebi",
		})
	} finally {
		await setAppearance(person, { name: undefined, picture: undefined })
	}
})
