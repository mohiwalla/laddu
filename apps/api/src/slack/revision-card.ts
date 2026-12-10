/**
 * New instructions for a shared automation or scheduled task that someone other than its runner
 * asked for (#106). They'd run on the runner's account, so the runner gets a private Approve / Deny
 * card first and the current version keeps running until they approve. The held change lives on the
 * item itself (`pending`, channel-sharing.ts); the card only carries which change it's about.
 */
import type { App, types } from "@slack/bolt"
import type { Person, SlackClient } from "./api"
import type { Approval, Revision } from "./channel-sharing"

export type RevisionKind = "automation" | "schedule"
/** Approves or denies the held change; returns what to show on the card. */
export type RevisionDecider = (
	kind: RevisionKind,
	person: Person,
	itemId: string,
	revisionId: string,
	approve: boolean,
) => Promise<string>

const what = (kind: RevisionKind) =>
	kind === "automation" ? "automation" : "scheduled task"
const plain = (text: string) => ({
	type: "plain_text" as const,
	text,
	emoji: true,
})

function blocks(
	kind: RevisionKind,
	item: { id: string; name: string; channel: string },
	revision: Revision,
	shown: string,
	lead = `<@${revision.by}> wants to change what shared ${what(kind)} "${item.name}" in <#${item.channel}> does. It runs on your account, so it waits for your OK; until then it keeps doing what it did.`,
): types.KnownBlock[] {
	const value = JSON.stringify({ kind, item: item.id, revision: revision.id })
	return [
		{
			type: "section",
			text: {
				type: "mrkdwn",
				text: `:lock: ${lead}\n*New instructions:*\n>${shown.slice(0, 2500).replace(/\n/g, "\n>")}`,
			},
		},
		{
			type: "actions",
			elements: [
				{
					type: "button",
					action_id: "shared_revision_approve",
					text: plain("Approve"),
					style: "primary",
					value,
				},
				{
					type: "button",
					action_id: "shared_revision_deny",
					text: plain("Deny"),
					style: "danger",
					value,
				},
			],
		},
	]
}

/**
 * DMs someone who could run the item, but never approved what it runs now, the card for it: it
 * won't run on their account until they approve.
 */
export async function askApproval(
	client: SlackClient,
	kind: RevisionKind,
	item: { id: string; name: string; channel: string },
	approval: Approval,
	userId: string,
	shown: string,
) {
	await askRunner(
		client,
		kind,
		item,
		{
			id: approval.id,
			by: approval.by,
			runner: userId,
			changes: {},
			at: new Date().toISOString(),
		},
		shown,
		`Shared ${what(kind)} "${item.name}" in <#${item.channel}> needs someone to run it, and you're one of its runners. <@${approval.by}> wrote what it does now and you haven't approved that, so it won't run on your account until you do.`,
	)
}

/** DMs the runner the card for a held change. */
export async function askRunner(
	client: SlackClient,
	kind: RevisionKind,
	item: { id: string; name: string; channel: string },
	revision: Revision,
	shown: string,
	lead?: string,
) {
	await client.chat
		.postMessage({
			channel: revision.runner,
			text: `Shared ${what(kind)} "${item.name}" has instructions waiting for your OK.`,
			blocks: blocks(kind, item, revision, shown, lead),
		})
		.catch(error =>
			console.warn(
				`[sharing] couldn't ask ${revision.runner} about a change`,
				error,
			),
		)
}

export function registerRevisionCard(app: App, decide: RevisionDecider) {
	for (const [actionId, approve] of [
		["shared_revision_approve", true],
		["shared_revision_deny", false],
	] as const)
		app.action(actionId, async ({ ack, body, action, respond }) => {
			await ack()
			if (body.type !== "block_actions" || !("value" in action)) return
			let parsed: {
				kind?: RevisionKind
				item?: string
				revision?: string
			}
			try {
				parsed = JSON.parse(action.value ?? "{}")
			} catch {
				return
			}
			const { kind, item, revision } = parsed
			if (!kind || !item || !revision) return
			let outcome: string
			try {
				outcome = await decide(
					kind,
					{
						teamId: body.team?.id ?? body.user.team_id ?? "",
						userId: body.user.id,
					},
					item,
					revision,
					approve,
				)
			} catch (error) {
				outcome = `:warning: ${error instanceof Error ? error.message : String(error)}`
			}
			await respond({
				replace_original: true,
				text: outcome,
				blocks: [
					{
						type: "section",
						text: { type: "mrkdwn", text: outcome },
					},
				],
			}).catch(error =>
				console.warn(
					"[sharing] couldn't update the change card",
					error,
				),
			)
		})
}
