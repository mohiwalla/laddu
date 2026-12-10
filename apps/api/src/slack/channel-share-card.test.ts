import { beforeEach, expect, mock, test } from "bun:test"
import type { App } from "@slack/bolt"
import {
	openShareRequests,
	registerShareCard,
	requestShare,
	ShareChanged,
} from "./channel-share-card"

type Handler = (args: Record<string, unknown>) => Promise<void>
const actions = new Map<string, Handler>()
const views = new Map<string, Handler>()
const app = {
	action: (id: string, handler: Handler) => actions.set(id, handler),
	view: (id: string, handler: Handler) => views.set(id, handler),
} as unknown as App
const postEphemeral = mock(async (_args: unknown) => ({ ok: true }))
const open = mock(async (_args: unknown) => ({ ok: true }))
const client = {
	chat: { postEphemeral },
	views: { open },
} as unknown as App["client"]
const share = mock(
	async (_kind: string, _person: unknown, id: string, _revision?: string) =>
		`shared ${id}`,
)
const decided = mock((_asker: unknown, _message: string) => {})
registerShareCard(app, share, decided)

const asker = {
	teamId: "T1",
	userId: "U_KAMAL",
	channel: "C_PIPE",
	threadTs: "10.000",
}
beforeEach(() => {
	postEphemeral.mockClear()
	share.mockClear()
	decided.mockClear()
	open.mockClear()
})

async function card() {
	await requestShare(
		client,
		asker,
		"automation",
		"rule-1",
		"*Lead triage* …",
		"rev-1",
	)
	const posted = postEphemeral.mock.calls.at(-1)![0] as {
		user: string
		thread_ts: string
		blocks: {
			type: string
			elements?: {
				text: { text: string }
				style?: string
				value: string
			}[]
		}[]
	}
	const buttons = posted.blocks.find(
		block => block.type === "actions",
	)!.elements!
	return { posted, buttons, id: buttons[0]!.value }
}
const click = (actionId: string, id: string, user = asker.userId) => {
	const respond = mock(async (_message: unknown) => ({}))
	return actions.get(actionId)!({
		ack: async () => {},
		body: {
			type: "block_actions",
			user: { id: user },
			trigger_id: "trigger",
			response_url: "https://hooks.example/r",
		},
		action: { value: id },
		respond,
		client,
	}).then(() => respond)
}

test("the card is private to the asker with Approve, Something else… and Deny", async () => {
	const { posted, buttons } = await card()
	expect(posted).toMatchObject({ user: "U_KAMAL", thread_ts: "10.000" })
	expect(buttons.map(button => [button.text.text, button.style])).toEqual([
		["Approve", "primary"],
		["Something else…", undefined],
		["Deny", "danger"],
	])
	expect(share).not.toHaveBeenCalled()
})

test("Approve shares it once and tells laddu; a second click does nothing", async () => {
	const { id } = await card()
	const respond = await click("channel_share_approve", id)
	await click("channel_share_approve", id)
	expect(share).toHaveBeenCalledTimes(1)
	expect(share.mock.calls[0]).toEqual([
		"automation",
		expect.objectContaining({ userId: "U_KAMAL" }),
		"rule-1",
		"rev-1",
	])
	expect(respond.mock.calls[0]?.[0]).toMatchObject({ replace_original: true })
	expect(decided).toHaveBeenCalledTimes(1)
	expect(decided.mock.calls[0]?.[1]).toContain(
		"approved sharing automation rule-1",
	)
})

test("someone else can't answer it", async () => {
	const { id } = await card()
	await click("channel_share_approve", id, "U_PIYUSH")
	expect(share).not.toHaveBeenCalled()
	expect((await openShareRequests()).some(pending => pending.id === id)).toBe(
		true,
	)
})

test("Deny shares nothing and says so", async () => {
	const { id } = await card()
	await click("channel_share_deny", id)
	expect(share).not.toHaveBeenCalled()
	expect(decided.mock.calls[0]?.[1]).toContain("denied sharing")
})

test("Something else… opens a box and passes their correction back without sharing", async () => {
	const { id } = await card()
	await click("channel_share_other", id)
	const view = (
		open.mock.calls[0]?.[0] as {
			view: { callback_id: string; private_metadata: string }
		}
	).view
	expect(view.callback_id).toBe("channel_share_other_view")
	await views.get("channel_share_other_view")!({
		ack: async () => {},
		body: { user: { id: "U_KAMAL" } },
		view: {
			private_metadata: JSON.stringify({ id }),
			state: {
				values: {
					correction: {
						text: {
							value: "Share it, but make Piyush a co-maintainer.",
						},
					},
				},
			},
		},
	})
	expect(share).not.toHaveBeenCalled()
	expect(decided.mock.calls[0]?.[1]).toContain("make Piyush a co-maintainer")
	expect((await openShareRequests()).some(pending => pending.id === id)).toBe(
		false,
	)
})

test("approving a card for a version that has since changed shares nothing and posts a fresh card", async () => {
	const { id } = await card()
	share.mockImplementationOnce(async () => {
		throw new ShareChanged("*Lead triage* now posts everywhere", "rev-2")
	})
	const respond = await click("channel_share_approve", id)
	expect(respond.mock.calls[0]?.[0]).toMatchObject({
		replace_original: true,
		text: expect.stringContaining("changed since this card"),
	})
	// Laddu is still waiting on their decision; the fresh card shows what it is now.
	expect(decided).not.toHaveBeenCalled()
	expect(postEphemeral).toHaveBeenCalledTimes(2)
	const fresh = JSON.stringify(postEphemeral.mock.calls[1]?.[0])
	expect(fresh).toContain("now posts everywhere")
	const reopened = (await openShareRequests()).find(
		pending => pending.itemId === "rule-1" && pending.revision === "rev-2",
	)
	expect(reopened).toBeDefined()
	share.mockClear()
	await click("channel_share_approve", reopened!.id)
	expect(share.mock.calls[0]?.[3]).toBe("rev-2")
})

test("each answer carries its request's ID, so a second correction in the same thread isn't a repeat", async () => {
	const first = await card()
	const second = await card()
	for (const { id } of [first, second])
		await views.get("channel_share_other_view")!({
			ack: async () => {},
			body: { user: { id: "U_KAMAL" } },
			view: {
				private_metadata: JSON.stringify({ id }),
				state: {
					values: { correction: { text: { value: `fix ${id}` } } },
				},
			},
		})
	expect(decided).toHaveBeenCalledTimes(2)
	const [a, b] = decided.mock.calls.map(
		call => call[0] as { ts: string; answerId: string },
	)
	expect(a!.ts).toBe(b!.ts)
	expect(a!.answerId).toBe(first.id)
	expect(b!.answerId).toBe(second.id)
})
