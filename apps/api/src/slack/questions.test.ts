import { afterEach, expect, test } from "bun:test"
import type { App } from "@slack/bolt"
import { sessionKey } from "../sessions"
import { clearApprovals, requestOk } from "./approvals"
import {
	ask,
	clearQuestions,
	closeWithMessage,
	QuestionError,
	registerQuestions,
	withdrawQuestions,
} from "./questions"

const asker = { teamId: "T1", userId: "U1", channel: "C1", threadTs: "1.1" }
const key = sessionKey(asker.channel, asker.threadTs, asker.userId)

function fakeClient() {
	const posted: Record<string, unknown>[] = []
	const updated: Record<string, unknown>[] = []
	const client = {
		chat: {
			postMessage: async (args: Record<string, unknown>) => {
				posted.push(args)
				return { ts: `9.${posted.length}` }
			},
			update: async (args: Record<string, unknown>) => {
				updated.push(args)
				return {}
			},
		},
	} as unknown as App["client"]
	return { client, posted, updated }
}

afterEach(() => {
	clearQuestions()
	clearApprovals()
})

test("short single-select choices default to one-click buttons with markdown and danger styling", async () => {
	const { client, posted } = fakeClient()
	await ask(client, asker, {
		text: "**Approve 100 phone lookups?**\n- Balance: $111.00",
		choices: ["Approve", "Don't approve"],
		other: false,
	})
	expect(posted[0]!.thread_ts).toBe("1.1")
	const blocks = posted[0]!.blocks as Record<string, unknown>[]
	expect(blocks[0]).toEqual({
		type: "markdown",
		text: "**Approve 100 phone lookups?**\n- Balance: $111.00",
	})
	expect(JSON.stringify(blocks)).not.toContain('"radio_buttons"')
	const actions = blocks[1] as { elements: Record<string, unknown>[] }
	expect(actions.elements).toEqual([
		expect.objectContaining({
			action_id: "laddu_ask_choice_0",
			text: { type: "plain_text", text: "Approve" },
			style: "primary",
		}),
		expect.objectContaining({
			action_id: "laddu_ask_choice_1",
			text: { type: "plain_text", text: "Don't approve" },
			style: "danger",
		}),
	])
})

test("explicit buttons: false, long choices, or >5 choices use radio buttons", async () => {
	const { client, posted } = fakeClient()
	await ask(client, asker, {
		text: "Which?",
		choices: ["A", "B"],
		buttons: false,
	})
	expect(JSON.stringify(posted[0]!.blocks)).toContain('"radio_buttons"')
	expect(JSON.stringify(posted[0]!.blocks)).toContain("Something else")

	await ask(client, asker, {
		text: "Which plan?",
		choices: [
			"Keep existing rows and backfill only missing phone numbers",
			"Replace every row with newly fetched data from Treg",
		],
	})
	expect(JSON.stringify(posted[1]!.blocks)).toContain('"radio_buttons"')

	await ask(client, asker, {
		text: "Pick a day",
		choices: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
	})
	expect(JSON.stringify(posted[2]!.blocks)).toContain('"radio_buttons"')
})

test("explicit choice styles work and danger choice 0 does not become primary", async () => {
	const { client, posted } = fakeClient()
	await ask(client, asker, {
		text: "Delete this draft?",
		choices: ["Delete", { text: "Keep", style: "primary" }],
		other: false,
	})
	const actions = (posted[0]!.blocks as Record<string, unknown>[])[1] as {
		elements: Record<string, unknown>[]
	}
	expect(actions.elements[0]!.style).toBe("danger")
	expect(actions.elements[1]!.style).toBe("primary")
})

test("markdown block falls back to section/mrkdwn on invalid_blocks", async () => {
	const posted: Record<string, unknown>[] = []
	const updated: Record<string, unknown>[] = []
	let postAttempt = 0
	let updateAttempt = 0
	const client = {
		chat: {
			postMessage: async (args: Record<string, unknown>) => {
				postAttempt++
				if (postAttempt === 1)
					throw { data: { error: "invalid_blocks" } }
				posted.push(args)
				return { ts: "9.1" }
			},
			update: async (args: Record<string, unknown>) => {
				updateAttempt++
				if (updateAttempt === 1)
					throw { data: { error: "invalid_blocks" } }
				updated.push(args)
				return {}
			},
		},
	} as unknown as App["client"]

	await ask(client, asker, { text: "**Ship it?**", choices: ["Yes", "No"] })
	expect((posted[0]!.blocks as Record<string, unknown>[])[0]).toEqual({
		type: "section",
		text: { type: "mrkdwn", text: "**Ship it?**" },
	})
	withdrawQuestions(client, key)
	await Bun.sleep(10)
	expect((updated[0]!.blocks as Record<string, unknown>[])[0]).toEqual({
		type: "section",
		text: { type: "mrkdwn", text: "**Ship it?**" },
	})
})

test("rejects bash $0-expanded text like /bin/bash.001", async () => {
	const { client } = fakeClient()
	await expect(
		ask(client, asker, {
			text: "Treg lists /bin/bash.001–/bin/bash.90 per match.",
			choices: ["Approve", "Deny"],
		}),
	).rejects.toThrow(QuestionError)
})

test("bad choices are refused", async () => {
	const { client } = fakeClient()
	await expect(
		ask(client, asker, { text: "Which?", choices: ["A"] }),
	).rejects.toThrow(QuestionError)
	await expect(
		ask(client, asker, { text: "Which?", choices: ["A", "A"] }),
	).rejects.toThrow(QuestionError)
	await expect(
		ask(client, asker, {
			text: "Which?",
			choices: [{ text: "A", style: "warning" }, "B"],
		}),
	).rejects.toThrow(QuestionError)
})

/** Registers the handlers; returns the answers sent on to laddu and the modal submit handler. */
function register() {
	const answers: string[] = []
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	registerQuestions(
		{
			action: () => {},
			view: (id: string, handler: (args: unknown) => Promise<void>) =>
				(views[id] = handler),
		} as unknown as App,
		(_question, request) => answers.push(request),
	)
	return { answers, submit: (args: unknown) => views.laddu_ask_submit!(args) }
}

test("a reply typed in the thread closes the question and is their next message", async () => {
	const { client, updated } = fakeClient()
	const { answers } = register()
	await ask(client, asker, { text: "Which?", choices: ["A", "B"] })
	expect(closeWithMessage(client, key)).toBe(true)
	expect(JSON.stringify(updated[0])).toContain("Answered in the thread")
	expect(answers).toEqual([])
	expect(closeWithMessage(client, key)).toBe(false)
})

test("STOP withdraws the question", async () => {
	const { client, updated } = fakeClient()
	await ask(client, asker, { text: "Which?" })
	withdrawQuestions(client, key)
	expect(JSON.stringify(updated[0])).toContain("No longer needed")
	expect(closeWithMessage(client, key)).toBe(false)
})

test("a typed answer in the modal goes to laddu", async () => {
	const { client, updated } = fakeClient()
	const { answers, submit } = register()
	const id = await ask(client, asker, { text: "Which?" })
	await submit({
		ack: async () => {},
		body: { user: { id: "U1" } },
		client,
		view: {
			private_metadata: id,
			state: { values: { answer: { value: { value: "B" } } } },
		},
	})
	expect(answers).toEqual(['You asked: "Which?" Their answer: B'])
	expect(JSON.stringify(updated[0])).toContain("B")
})

test("only the asker can answer in the modal", async () => {
	const { client } = fakeClient()
	const { answers, submit } = register()
	const id = await ask(client, asker, { text: "Which?" })
	await submit({
		ack: async () => {},
		body: { user: { id: "U2" } },
		client,
		view: {
			private_metadata: id,
			state: { values: { answer: { value: { value: "B" } } } },
		},
	})
	expect(answers).toEqual([])
})

test("buttons answer in one click; many choices make a dropdown", async () => {
	const { client, posted } = fakeClient()
	await ask(client, asker, {
		text: "Ship it?",
		choices: ["Yes", "No"],
		buttons: true,
	})
	expect(JSON.stringify(posted[0]!.blocks)).toContain('"laddu_ask_choice_1"')
	await ask(client, asker, {
		text: "Which city?",
		choices: Array.from({ length: 20 }, (_, i) => `City ${i}`),
	})
	expect(JSON.stringify(posted[1]!.blocks)).toContain('"static_select"')
	await expect(
		ask(client, asker, {
			text: "x",
			choices: ["a", "b", "c", "d", "e", "f"],
			buttons: true,
		}),
	).rejects.toThrow(QuestionError)
})

test("a form's answers come back as JSON by label", async () => {
	const { client, updated } = fakeClient()
	const { answers, submit } = register()
	const id = await ask(client, asker, {
		text: "Trip details",
		fields: [
			{ name: "city", label: "City", type: "text" },
			{ name: "who", label: "Who's coming", type: "users" },
		],
	})
	await submit({
		ack: async () => {},
		body: { user: { id: "U1" } },
		client,
		view: {
			private_metadata: id,
			state: {
				values: {
					city: { value: { value: "Pune" } },
					who: { value: { selected_users: ["U2", "U3"] } },
				},
			},
		},
	})
	expect(answers).toEqual([
		`You asked: "Trip details" Their answer: ${JSON.stringify({ City: "Pune", "Who's coming": ["U2", "U3"] })}`,
	])
	expect(JSON.stringify(updated[0])).toContain("<@U2>, <@U3>")
})

test("built-in approval buttons style Allow as primary and Don't allow as danger", async () => {
	const { client, posted } = fakeClient()
	await requestOk(
		client,
		asker,
		{ label: "send a DM", detail: "Send a DM to @alice" },
		async () => ({ ok: true, text: "sent" }),
	)
	const actions = (posted[0]!.blocks as Record<string, unknown>[])[1] as {
		elements: Record<string, unknown>[]
	}
	expect(actions.elements).toEqual([
		expect.objectContaining({
			action_id: "laddu_ok_allow",
			style: "primary",
		}),
		expect.objectContaining({
			action_id: "laddu_ok_deny",
			style: "danger",
		}),
	])
	expect(posted[0]).toMatchObject({
		unfurl_links: false,
		unfurl_media: false,
	})
})
