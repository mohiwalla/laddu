/**
 * New instructions for a shared automation or scheduled task that someone other than its runner
 * asked for (#106). They'd run on the runner's account, so the runner gets a private Approve / Deny
 * card first and the current version keeps running until they approve. The held change lives on the
 * item itself (`pending`, channel-sharing.ts); the card only carries which change it's about.
 */
import type { App, types } from "@slack/bolt"
import type { Person, SlackClient } from "./api"
import type { Revision } from "./channel-sharing"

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
	outcome?: string,
): types.KnownBlock[] {
	const value = JSON.stringify({ kind, item: item.id, revision: revision.id })
	return [
		{
			type: "section",
			text: {
				type: "mrkdwn",
				text: `:lock: <@${revision.by}> wants to change what shared ${what(kind)} "${item.name}" in <#${item.channel}> does. It runs on your account, so it waits for your OK; until then it keeps doing what it did.\n*New instructions:*\n>${shown.slice(0, 2500).replace(/\n/g, "\n>")}`,
			},
		},
		outcome
			? { type: "context", elements: [{ type: "mrkdwn", text: outcome }] }
			: {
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

/** DMs the runner the card for a held change. */
export async function askRunner(
	client: SlackClient,
	kind: RevisionKind,
	item: { id: string; name: string; channel: string },
	revision: Revision,
	shown: string,
) {
	await client.chat
		.postMessage({
			channel: revision.runner,
			text: `<@${revision.by}> wants to change shared ${what(kind)} "${item.name}"; it waits for your OK.`,
			blocks: blocks(kind, item, revision, shown),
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
