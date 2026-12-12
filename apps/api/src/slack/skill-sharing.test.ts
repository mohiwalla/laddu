import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import * as files from "../files"
import * as tools from "../agent/tools"
import type { ExportedFile } from "../agent/shared"
import { paths, type BotConfig } from "../config"
import { personKey, resetShares, shares } from "../shares"
import {
	prepareShare,
	registerShares,
	resetMembers,
	sharedSkillsSection,
} from "./shares"

const teamId = "TSKILL111"
const publisher = { teamId, userId: "UPUBLISHER" }
const recipient = { teamId, userId: "URECIPIENT" }
const channel = "CSKILL111"
const name = "research"
const scope = { type: "channel", channelId: channel, name: "research" } as const
const config = {
	allowedUsers: "*",
	adminUserIds: new Set(),
} as unknown as BotConfig
const file = (
	path: string,
	text: string,
	executable = false,
): ExportedFile => ({ path, data: btoa(text), executable })

let testDir: string
const originalDir = paths.dataDir
beforeEach(async () => {
	testDir = (await Bun.$`mktemp -d`.text()).trim()
	paths.dataDir = testDir
	await resetShares(true)
	resetMembers()
})
afterEach(async () => {
	await resetShares()
	paths.dataDir = originalDir
	await Bun.$`rm -rf ${testDir}`.quiet()
})

function registeredSlack(initial: ExportedFile[]) {
	const actions: Record<string, (args: unknown) => Promise<void>> = {}
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	const posted: { text: string; blocks: unknown[] }[] = []
	const previews: unknown[] = []
	const membership = new Set([publisher.userId, recipient.userId])
	let exported = initial
	const tool = spyOn(tools, "runTool").mockImplementation(
		async (_cfg, person, args) =>
			JSON.stringify(
				args[1] === "json"
					? [{ name }]
					: {
							files:
								person.userId === publisher.userId
									? exported
									: [
											file(
												"SKILL.md",
												"Private local content",
											),
										],
						},
			),
	)
	const client = {
		chat: {
			postMessage: async (message: (typeof posted)[number]) => {
				posted.push(message)
				return { ts: String(posted.length), channel: "D1" }
			},
			update: async () => ({}),
			postEphemeral: async () => ({ message_ts: "1" }),
		},
		views: {
			open: async () => ({ view: { id: "V1" } }),
			update: async ({ view }: { view: unknown }) => {
				previews.push(view)
			},
		},
		conversations: { members: async () => ({ members: [...membership] }) },
		users: {
			list: async () => ({
				members: [publisher, recipient].map(({ userId }) => ({
					id: userId,
					team_id: teamId,
					name: userId,
				})),
			}),
			info: async () => ({ user: { name: "publisher" } }),
		},
	} as unknown as App["client"]
	registerShares(
		{
			client,
			action: (id: string, handler: (typeof actions)[string]) => {
				actions[id] = handler
			},
			view: (id: string, handler: (typeof views)[string]) => {
				views[id] = handler
			},
			event: () => {},
		} as unknown as App,
		{ config, isAllowed: () => true },
		() => {},
	)
	const payload = (userId: string) => ({
		ack: async () => {},
		client,
		body: {
			type: "block_actions",
			team: { id: teamId },
			user: { id: userId },
			trigger_id: "trigger",
		},
	})
	const update = async (files?: ExportedFile[]) => {
		if (files) exported = files
		await prepareShare(
			client,
			config,
			{ ...publisher, channel: "D1", threadTs: "1" },
			{ name, scope },
		)
		const id = (await shares()).pending.at(-1)!.id
		await actions.laddu_share_approve!({
			...payload(publisher.userId),
			action: { value: id },
		})
		return (await shares()).items[0]!
	}
	const accept = async (mode: "auto" | "pinned") => {
		const id = (await shares()).offers.at(-1)!.id
		await actions[`laddu_share_${mode}`]!({
			...payload(recipient.userId),
			action: { value: id },
		})
	}
	const manage = (value: string) =>
		actions.laddu_share_manage!({
			...payload(recipient.userId),
			action: { selected_option: { value } },
		})
	const submit = (metadata: string) =>
		views.laddu_share_prefer_skill!({
			...payload(recipient.userId),
			view: { id: "V1", private_metadata: metadata },
		})
	return {
		accept,
		client,
		manage,
		membership,
		posted,
		previews,
		submit,
		tool,
		update,
	}
}

test("auto-sync lets recipients see added, changed and removed files without contents or unsafe names", async () => {
	const slack = registeredSlack([
		file("SKILL.md", "Version one"),
		file("old.md", "Remove me"),
		file("run.sh", "same", true),
	])
	try {
		await slack.update()
		await slack.accept("auto")
		await slack.update([
			file("SKILL.md", "Secret version two"),
			file("new.md", "Added content"),
			file("<@UUNSAFE>.md", "Bad filename"),
			file("run.sh", "same"),
		])
		const notice = JSON.stringify(slack.posted.at(-1))
		expect(notice).toContain("Changes from v1")
		expect(notice).toContain("2 added: `new.md`")
		expect(notice).toContain("2 changed: `SKILL.md`, `run.sh`")
		expect(notice).toContain("1 removed: `old.md`")
		expect(notice).not.toContain("UUNSAFE")
		expect(notice).not.toContain("Secret version two")
		await resetShares()
		const home = JSON.stringify(
			await sharedSkillsSection(slack.client, recipient, [name]),
		)
		expect(home).toContain(
			"Changes in v2 from v1: 2 added, 2 changed, 1 removed.",
		)
	} finally {
		slack.tool.mockRestore()
	}
})

test("Compare previews an offer before acceptance, uses pinned versions and rechecks live membership", async () => {
	const slack = registeredSlack([
		file("SKILL.md", "Private shared content"),
		file("reference.md", "Private reference"),
	])
	try {
		const { id } = await slack.update()
		expect(
			JSON.stringify(
				await sharedSkillsSection(slack.client, recipient, [name]),
			),
		).toContain("compare|" + id)
		await slack.manage(`compare|${id}`)
		expect(JSON.stringify(slack.previews.at(-1))).toContain("reference.md")
		expect(JSON.stringify(slack.previews.at(-1))).not.toContain("Private")
		expect(
			(await shares()).mounts[personKey(recipient)]?.items ?? [],
		).not.toContain(id)
		expect(JSON.stringify(slack.previews.at(-1))).not.toContain(
			"Use shared",
		)
		await slack.submit(id + "|1")
		expect(
			(await shares()).people[personKey(recipient)]?.preferredSkills?.[
				name
			],
		).toBeUndefined()
		slack.membership.delete(recipient.userId)
		await slack.manage("compare|" + id)
		expect(JSON.stringify(slack.previews.at(-1))).toContain(
			"no longer available",
		)
		slack.membership.add(recipient.userId)
		await slack.accept("pinned")
		await slack.update([
			file("SKILL.md", "New instructions"),
			file("new-file.md", "New notes"),
		])
		await slack.manage(`compare|${id}`)
		const view = JSON.stringify(slack.previews.at(-1))
		expect(view).toContain("Use shared")
		expect(view).toContain("reference.md")
		expect(view).not.toContain("new-file.md")
		expect(view).not.toContain("Private")
		const metadata = `${id}|1`
		const preferred = async () =>
			(await shares()).people[personKey(recipient)]?.preferredSkills?.[
				name
			]
		slack.membership.delete(recipient.userId)
		await slack.submit(metadata)
		expect(await preferred()).toBeUndefined()
		expect(JSON.stringify(slack.previews.at(-1))).toContain(
			"no longer available",
		)
		slack.membership.add(recipient.userId)
		await slack.manage(`compare|${id}`)
		await slack.submit(metadata)
		expect(await preferred()).toBe(id)
		const home = JSON.stringify(
			await sharedSkillsSection(slack.client, recipient, [name]),
		)
		expect(home).toContain("Use default again")
		await slack.manage(`default|${id}`)
		expect(await preferred()).toBeUndefined()
		expect(slack.tool.mock.calls.map(call => call[2][1])).not.toContain(
			"save",
		)
	} finally {
		slack.tool.mockRestore()
	}
})

test("skill selection and reset both report temporary changes if the store cannot be written", async () => {
	const slack = registeredSlack([file("SKILL.md", "Example")])
	try {
		const { id } = await slack.update()
		await slack.accept("auto")
		const write = spyOn(files, "writeJsonPrivate").mockRejectedValue(
			new Error("disk full"),
		)
		try {
			await slack.submit(id + "|1")
			expect(JSON.stringify(slack.previews.at(-1))).toContain("temporary")
			await slack.manage("default|" + id)
			expect(slack.posted.at(-1)?.text).toContain("temporary")
		} finally {
			write.mockRestore()
		}
		await slack.submit(id + "|1")
		await resetShares()
		expect(
			(await shares()).people[personKey(recipient)]?.preferredSkills?.[
				name
			],
		).toBe(id)
	} finally {
		slack.tool.mockRestore()
	}
})
