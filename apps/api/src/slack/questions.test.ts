import { afterEach, expect, test } from "bun:test"
import type { App } from "@slack/bolt"
import { paths } from "../config"
import { readJson, writeJsonPrivate } from "../files"
import { sessionKey } from "../sessions"
import {
	clearApprovals,
	confirmGitPush,
	loadApprovals,
	registerApprovalRunner,
	registerApprovals,
	requestOk,
	resetApprovalsCache,
	withdrawApprovals,
	type ApprovalPayload,
} from "./approvals"
import {
	ask,
	clearQuestions,
	closeWithMessage,
	loadQuestions,
	QuestionError,
	registerQuestions,
	resetQuestionsCache,
	withdrawQuestions,
} from "./questions"

const pendingQuestionsFile = `${paths.dataDir}/pending-questions.json`
const pendingApprovalsFile = `${paths.dataDir}/pending-approvals.json`

const asker = { teamId: "T1", userId: "U1", channel: "C1", threadTs: "1.1" }
const key = sessionKey(asker.channel, asker.threadTs, asker.userId)

function fakeClient() {
	const posted: Record<string, unknown>[] = []
	const updated: Record<string, unknown>[] = []
	const ephemeral: Record<string, unknown>[] = []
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
			postEphemeral: async (args: Record<string, unknown>) => {
				ephemeral.push(args)
				return { message_ts: `8.${ephemeral.length}` }
			},
		},
	} as unknown as App["client"]
	return { client, posted, updated, ephemeral }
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

/** Registers the handlers; returns the answers sent on to laddu and the action/modal handlers. */
function register() {
	const answers: string[] = []
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	const actions: {
		pattern: string | RegExp
		handler: (args: unknown) => Promise<void>
	}[] = []
	registerQuestions(
		{
			action: (
				pattern: string | RegExp,
				handler: (args: unknown) => Promise<void>,
			) => actions.push({ pattern, handler }),
			view: (id: string, handler: (args: unknown) => Promise<void>) =>
				(views[id] = handler),
		} as unknown as App,
		(_question, request) => answers.push(request),
	)
	const act = (actionId: string, args: unknown) => {
		const match = actions.find(({ pattern }) =>
			typeof pattern === "string"
				? pattern === actionId
				: pattern.test(actionId),
		)
		return match!.handler(args)
	}
	return {
		answers,
		act,
		submit: (args: unknown) => views.laddu_ask_submit!(args),
	}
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
			state: {
				values: { answer: { value: { value: "sample-only-123" } } },
			},
		},
	})
	expect(answers[0]).toContain(
		'You asked: "Which?" Their answer: sample-only-123',
	)
	expect(JSON.stringify(updated)).not.toContain("sample-only-123")
	expect(JSON.stringify(updated[0])).toContain("<@U1> answered")
})

test("Something else warns before sending and never displays the custom answer", async () => {
	const { client, updated } = fakeClient()
	const { act, answers, submit } = register()
	const id = await ask(client, asker, { text: "Which?", choices: ["A", "B"] })
	const opened: unknown[] = []
	const args = {
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: "U1" },
			trigger_id: "trigger",
		},
		client: {
			chat: client.chat,
			views: {
				open: async (payload: unknown) => {
					opened.push(payload)
				},
			},
		},
	}
	await act("laddu_ask_type", { ...args, action: { value: id } })
	expect(JSON.stringify(opened)).toContain("The AI receives your answer")
	expect(JSON.stringify(opened)).toContain("Don’t enter passwords")
	await submit({
		...args,
		view: {
			private_metadata: id,
			state: {
				values: { answer: { value: { value: "custom-response" } } },
			},
		},
	})
	expect(answers[0]).toContain("without quoting")
	expect(answers[0]).toContain("custom-response")
	expect(JSON.stringify(updated)).not.toContain("custom-response")
	expect(JSON.stringify(updated[0])).toContain("<@U1> answered")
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
	expect(answers[0]).toContain(
		`You asked: "Trip details" Their answer: ${JSON.stringify({ City: "Pune", "Who's coming": ["U2", "U3"] })}`,
	)
	expect(JSON.stringify(updated)).not.toMatch(/Pune|U2|U3|City/)
	expect(JSON.stringify(updated[0])).toContain("<@U1> answered")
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

test("slack ask choice button, Send button, and modal survive simulated restarts", async () => {
	const { client, updated } = fakeClient()
	const buttonId = await ask(client, asker, {
		text: "Deploy now?",
		choices: ["Yes", "No"],
		buttons: true,
	})
	const radioId = await ask(client, asker, {
		text: "Pick env",
		choices: ["Staging", "Prod"],
		buttons: false,
	})
	const modalId = await ask(client, asker, { text: "Release notes?" })

	expect(await readJson<unknown[]>(pendingQuestionsFile)).toHaveLength(3)

	// Simulate a bot restart: clear in-memory cache without touching disk.
	resetQuestionsCache()
	const { answers, act, submit } = register()

	await act("laddu_ask_choice_0", {
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: `${buttonId}:0` },
		client,
	})
	expect(answers[0]).toBe('You asked: "Deploy now?" Their answer: Yes')

	resetQuestionsCache()
	await act("laddu_ask_send", {
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
			state: {
				values: {
					laddu_ask_choices: {
						laddu_ask_pick: { selected_option: { value: "1" } },
					},
				},
			},
		},
		action: { value: radioId },
		client,
	})
	expect(answers[1]).toBe('You asked: "Pick env" Their answer: Prod')

	resetQuestionsCache()
	await submit({
		ack: async () => {},
		body: { user: { id: asker.userId } },
		client,
		view: {
			private_metadata: modalId,
			state: { values: { answer: { value: { value: "All set" } } } },
		},
	})
	expect(answers[2]).toContain(
		'You asked: "Release notes?" Their answer: All set',
	)
	expect(updated).toHaveLength(3)
	expect(JSON.stringify(updated[0])).toContain("<@U1>: Yes")
	expect(JSON.stringify(updated[1])).toContain("<@U1>: Prod")
	expect(JSON.stringify(updated[2])).not.toContain("All set")
	expect(await readJson<unknown[]>(pendingQuestionsFile)).toEqual([])
})

test("closeWithMessage and withdrawQuestions remove persisted questions from disk", async () => {
	const { client, ephemeral } = fakeClient()
	const id1 = await ask(client, asker, { text: "First?" })
	expect(closeWithMessage(client, key)).toBe(true)

	// Reload from disk: closed question must stay closed.
	resetQuestionsCache()
	const { answers, act } = register()
	await act("laddu_ask_type", {
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
			trigger_id: "t1",
		},
		action: { value: id1 },
		client,
	})
	expect(answers).toEqual([])
	expect(ephemeral[0]?.text).toContain("isn't open any more")

	const id2 = await ask(client, asker, { text: "Second?" })
	expect(withdrawQuestions(client, key)).toBe(true)

	resetQuestionsCache()
	await loadQuestions()
	expect(await readJson<unknown[]>(pendingQuestionsFile)).toEqual([])
	expect(closeWithMessage(client, key)).toBe(false)
	expect(id2).toBeTruthy()
})

test("expired questions are pruned on reload", async () => {
	const { client, ephemeral } = fakeClient()
	await writeJsonPrivate(pendingQuestionsFile, [
		{
			...asker,
			id: "expired-q",
			key,
			ts: "9.1",
			text: "Old question",
			choices: [{ text: "Yes" }, { text: "No" }],
			multiple: false,
			buttons: true,
			other: false,
			title: "Answer laddu",
			askedAt: Date.now() - 25 * 3600_000,
		},
	])
	resetQuestionsCache()
	const { act } = register()
	await act("laddu_ask_choice_0", {
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: "expired-q:0" },
		client,
	})
	expect(ephemeral[0]?.text).toContain("isn't open any more")
	expect(await readJson<unknown[]>(pendingQuestionsFile)).toEqual([])
})

function registerApprovalHandlers() {
	const decisions: string[] = []
	const actions: Record<string, (args: unknown) => Promise<void>> = {}
	registerApprovals(
		{
			action: (id: string, handler: (args: unknown) => Promise<void>) => {
				actions[id] = handler
			},
		} as unknown as App,
		(_approval, request) => decisions.push(request),
	)
	return {
		decisions,
		allow: (args: unknown) => actions.laddu_ok_allow!(args),
		deny: (args: unknown) => actions.laddu_ok_deny!(args),
	}
}

test("persisted approval survives a simulated restart and replays through the registered runner", async () => {
	const { client, posted, updated, ephemeral } = fakeClient()
	const payload: ApprovalPayload = {
		url: "http://127.0.0.1:9999/slack/dm",
		method: "POST",
		headers: [["content-type", "application/json"]],
		raw: JSON.stringify({ to: "U2", text: "Hello" }),
		caller: { ...asker, scheduled: false },
		attribution: "Codex",
	}
	await requestOk(
		client,
		asker,
		{ label: "send a DM to @bob", detail: "Send a DM *as you* to <@U2>" },
		payload,
	)
	const approvalId = (
		(posted[0]!.blocks as Record<string, unknown>[])[1] as {
			elements: { value: string }[]
		}
	).elements[0]!.value

	const saved =
		await readJson<Record<string, unknown>[]>(pendingApprovalsFile)
	expect(saved).toHaveLength(1)
	expect(saved![0]!.id).toBe(approvalId)

	// Simulate restart: clear in-memory Map, register runner + handlers anew.
	resetApprovalsCache()
	const executed: ApprovalPayload[] = []
	registerApprovalRunner(async next => {
		executed.push(next)
		return { ok: true, text: "Sent DM to U2." }
	})
	const { decisions, allow } = registerApprovalHandlers()

	await allow({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: approvalId },
		client,
	})

	expect(executed).toEqual([payload])
	expect(JSON.stringify(updated.at(-1))).toContain(
		"Allowed by <@U1> and done",
	)
	expect(decisions).toEqual([
		"They allowed you to send a DM to @bob. Done: Sent DM to U2.",
	])
	expect(await readJson<unknown[]>(pendingApprovalsFile)).toEqual([])

	// Clicking again after another restart must not re-run it.
	resetApprovalsCache()
	await allow({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: approvalId },
		client,
	})
	expect(executed).toHaveLength(1)
	expect(ephemeral[0]?.text).toContain("isn't open any more")
})

test("denying, withdrawing, and expiring approvals remove them from disk", async () => {
	const { client, posted, ephemeral } = fakeClient()
	const payload: ApprovalPayload = {
		url: "http://127.0.0.1:9999/ms/request",
		method: "POST",
		headers: [["content-type", "application/json"]],
		raw: JSON.stringify({ method: "DELETE", path: "/me/messages/1" }),
		caller: { ...asker, scheduled: false },
	}
	await requestOk(
		client,
		asker,
		{ label: "delete an email", detail: "Delete an email" },
		payload,
	)
	const denyId = (
		(posted[0]!.blocks as Record<string, unknown>[])[1] as {
			elements: { value: string }[]
		}
	).elements[0]!.value

	resetApprovalsCache()
	const { decisions, deny } = registerApprovalHandlers()
	await deny({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: denyId },
		client,
	})
	expect(decisions[0]).toContain("didn't allow you to delete an email")
	expect(await readJson<unknown[]>(pendingApprovalsFile)).toEqual([])

	await requestOk(
		client,
		asker,
		{ label: "delete another email", detail: "Delete another email" },
		payload,
	)
	expect(withdrawApprovals(client, key)).toBe(true)
	resetApprovalsCache()
	await loadApprovals()
	expect(await readJson<unknown[]>(pendingApprovalsFile)).toEqual([])
	expect(withdrawApprovals(client, key)).toBe(false)

	await writeJsonPrivate(pendingApprovalsFile, [
		{
			...asker,
			id: "expired-ok",
			key,
			ts: "9.9",
			label: "old action",
			detail: "Old action",
			askedAt: Date.now() - 25 * 3600_000,
			payload,
		},
	])
	resetApprovalsCache()
	await deny({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
		},
		action: { value: "expired-ok" },
		client,
	})
	expect(ephemeral[0]?.text).toContain("isn't open any more")
	expect(await readJson<unknown[]>(pendingApprovalsFile)).toEqual([])
})

test("Stop and disconnect cancel a live push without leaving a replayable approval", async () => {
	for (const stop of [true, false]) {
		const { client, posted } = fakeClient()
		const controller = new AbortController()
		const ready = Promise.withResolvers<void>()
		const post = client.chat.postMessage
		client.chat.postMessage = async args => {
			const message = await post(args)
			ready.resolve()
			return message
		}
		const result = confirmGitPush(
			client,
			asker,
			"example.org/repo",
			["branch → sha"],
			controller.signal,
		)
		await ready.promise
		await Bun.sleep(0)
		expect(posted).toHaveLength(1)
		if (stop)
			expect(
				withdrawApprovals(
					client,
					sessionKey(asker.channel, asker.threadTs, asker.userId),
				),
			).toBe(true)
		else controller.abort()
		expect(await result).toBe(false)
		expect((await readJson<unknown[]>(pendingApprovalsFile)) ?? []).toEqual(
			[],
		)
	}
})
