import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import { paths } from "../config"
import * as tools from "../agent/tools"
import { personDir } from "../agent/shared"
import { resetShares, shares } from "../shares"
import {
	handleShareApi,
	registerShares,
	resetMembers,
	resolveScope,
	ShareError,
	sharedSkillsSection,
} from "./shares"

const team = "T1"
const KAMAL = "UKAMAL"
const ASHIMA = "UASHIMA"
const OUTSIDER = "UOUTSIDE"
const ADMIN = "UADMIN"
const config = {
	allowedUsers: new Set([KAMAL, ASHIMA, ADMIN]),
	adminUserIds: new Set([ADMIN]),
} as unknown as BotConfig

let skill =
	"---\nname: lead-research\ndescription: Find leads\n---\nStep one.\n"
const exported = () =>
	JSON.stringify({
		files: [
			{ path: "SKILL.md", data: btoa(skill) },
			{
				path: "scripts/find.py",
				data: btoa("print(1)\n"),
				executable: true,
			},
		],
	})

function fakeClient(channelMembers: Record<string, string[]>) {
	const posted: Record<string, any>[] = []
	const ephemeral: Record<string, any>[] = []
	const updated: Record<string, any>[] = []
	const views: Record<string, any>[] = []
	const client = {
		chat: {
			postMessage: async (args: Record<string, unknown>) => {
				posted.push(args)
				return {
					ts: `9.${posted.length}`,
					channel: `D-${args.channel}`,
				}
			},
			postEphemeral: async (args: Record<string, unknown>) => {
				ephemeral.push(args)
				return { message_ts: `8.${ephemeral.length}` }
			},
			update: async (args: Record<string, unknown>) => {
				updated.push(args)
				return {}
			},
		},
		views: {
			open: async (args: Record<string, unknown>) => {
				views.push(args)
				return { view: { id: "V1" } }
			},
		},
		conversations: {
			members: async ({ channel }: { channel: string }) => ({
				members: channelMembers[channel] ?? [],
			}),
			info: async ({ channel }: { channel: string }) => ({
				channel: {
					id: channel,
					name:
						channel === "CSALES" ? "sales" : channel.toLowerCase(),
				},
			}),
			list: async () => ({
				channels: [{ id: "CSALES", name: "sales" }],
			}),
			open: async ({ users }: { users: string }) => ({
				channel: { id: `D-${users}` },
			}),
		},
		users: {
			list: async () => ({
				members: [KAMAL, ASHIMA, OUTSIDER, ADMIN].map(id => ({
					id,
					name: id.slice(1).toLowerCase(),
					real_name: id.slice(1),
					team_id: team,
					profile: {
						email: `${id.slice(1).toLowerCase()}@example.com`,
					},
				})),
			}),
			info: async ({ user }: { user: string }) => ({
				user: {
					id: user,
					name: user.slice(1).toLowerCase(),
					team_id: team,
				},
			}),
		},
	} as unknown as App["client"]
	return { client, posted, ephemeral, updated, views }
}

function register() {
	const actions: Record<string, (args: unknown) => Promise<void>> = {}
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	const events: Record<string, (args: unknown) => Promise<void>> = {}
	const answers: { asker: unknown; message: string }[] = []
	registerShares(
		{
			action: (id: string, handler: (args: unknown) => Promise<void>) => {
				actions[id] = handler
			},
			view: (id: string, handler: (args: unknown) => Promise<void>) => {
				views[id] = handler
			},
			event: (id: string, handler: (args: unknown) => Promise<void>) => {
				events[id] = handler
			},
		} as unknown as App,
		{
			config,
			isAllowed: user =>
				config.allowedUsers !== "*" && config.allowedUsers.has(user),
		},
		(asker, message) => answers.push({ asker, message }),
	)
	return { actions, views, events, answers }
}

const click = (
	client: App["client"],
	user: string,
	value: string,
	extra: Record<string, unknown> = {},
) => ({
	ack: async () => {},
	client,
	action: { value },
	body: {
		type: "block_actions",
		user: { id: user, team_id: team },
		team: { id: team },
		channel: { id: "C-or-D" },
		trigger_id: "trigger",
		message: { ts: "9.9" },
		...extra,
	},
})

const caller = (userId: string, channel = "CSALES") => ({
	teamId: team,
	userId,
	channel,
	threadTs: "1.1",
	scheduled: false,
})

async function api(
	client: App["client"],
	who: ReturnType<typeof caller>,
	action: string,
	body?: unknown,
) {
	const response = await handleShareApi(
		new Request(`http://bot/share/${action}`, {
			method: body ? "POST" : "GET",
			...(body ? { body: JSON.stringify(body) } : {}),
		}),
		who,
		action,
		{ config, client },
	)
	return {
		status: response.status,
		text: ((await response.json()) as { text: string }).text,
	}
}

const sharedFile = (userId: string, path: string) =>
	Bun.file(`${personDir(team, userId)}/${path}`)

let runTool: ReturnType<typeof spyOn>
beforeEach(async () => {
	skill =
		"---\nname: lead-research\ndescription: Find leads\n---\nStep one.\n"
	await resetShares(true)
	resetMembers()
	await Bun.$`rm -rf ${paths.dataDir}/shares`.quiet()
	runTool = spyOn(tools, "runTool").mockImplementation(async () => exported())
})
afterEach(() => runTool.mockRestore())

test("only admins share with everyone, only into channels they're in, only with people who use laddu", async () => {
	const { client } = fakeClient({ CSALES: [ASHIMA] })
	const kamal = { teamId: team, userId: KAMAL }
	await expect(
		resolveScope(client, config, kamal, "everyone"),
	).rejects.toThrow(ShareError)
	expect(
		await resolveScope(
			client,
			config,
			{ teamId: team, userId: ADMIN },
			"everyone",
		),
	).toEqual({ type: "everyone" })
	await expect(resolveScope(client, config, kamal, "#sales")).rejects.toThrow(
		/channel they're in/,
	)
	expect(
		await resolveScope(
			client,
			config,
			{ teamId: team, userId: ASHIMA },
			"#sales",
		),
	).toEqual({ type: "channel", channelId: "CSALES", name: "sales" })
	await expect(
		resolveScope(client, config, kamal, `<@${OUTSIDER}>`),
	).rejects.toThrow(/doesn't use/)
	await expect(
		resolveScope(client, config, kamal, `<@${KAMAL}>`),
	).rejects.toThrow(ShareError)
	expect(await resolveScope(client, config, kamal, "@ashima")).toEqual({
		type: "person",
		userId: ASHIMA,
	})
})

test("share → sender card → Approve → recipient opts in → files appear read-only; updates auto-sync; revoke removes them", async () => {
	const { client, ephemeral, posted } = fakeClient({
		CSALES: [KAMAL, ASHIMA, OUTSIDER],
	})
	const { actions, answers } = register()

	const asked = await api(client, caller(KAMAL), "skill", {
		name: "lead-research",
		to: "#sales",
		note: "How we research leads",
	})
	expect(asked.status).toBe(200)
	expect(asked.text).toContain("End your turn now")
	// The card: what, which files, who (people who use laddu, not the publisher or outsiders).
	const card = JSON.stringify(ephemeral[0]!.blocks)
	expect(ephemeral[0]!.user).toBe(KAMAL)
	expect(card).toContain("lead-research")
	expect(card).toContain("scripts/find.py")
	expect(card).toContain("#sales: 1 person")
	expect(card).toContain(`<@${ASHIMA}>`)
	expect(card).not.toContain(OUTSIDER)
	for (const id of [
		"laddu_share_approve",
		"laddu_share_other",
		"laddu_share_deny",
	])
		expect(card).toContain(id)
	expect(card).toContain('"style":"primary"')
	expect(card).toContain('"style":"danger"')
	// Nothing is shared before Approve.
	expect((await shares()).items).toHaveLength(0)

	const pendingId = (await shares()).pending[0]!.id
	// Someone else can't approve it.
	await actions.laddu_share_approve!(click(client, ASHIMA, pendingId))
	expect((await shares()).items).toHaveLength(0)
	await actions.laddu_share_approve!(click(client, KAMAL, pendingId))
	const store = await shares()
	expect(store.items).toHaveLength(1)
	expect(answers.at(-1)!.message).toContain("They approved")

	// Ashima's offer card, and nothing in her laddu until she accepts.
	const offer = posted.find(message => message.channel === ASHIMA)!
	expect(JSON.stringify(offer.blocks)).toContain("Accept & auto-sync updates")
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	await actions.laddu_share_auto!(click(client, ASHIMA, store.offers[0]!.id))
	expect(
		await sharedFile(ASHIMA, "skills/sales/lead-research/SKILL.md").text(),
	).toContain("Step one.")
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/scripts/find.py",
		).exists(),
	).toBe(true)
	const index = await sharedFile(ASHIMA, "index.json").json()
	expect(index.items[0]).toMatchObject({
		qualified: "sales/lead-research",
		version: 1,
		mode: "auto",
		path: "/opt/laddu/shared/skills/sales/lead-research",
	})

	// Sharing it unchanged is refused; an update reaches her on its own, with a quiet note.
	expect(
		(
			await api(client, caller(KAMAL), "skill", {
				name: "lead-research",
				to: "#sales",
			})
		).status,
	).toBe(400)
	skill = skill.replace("Step one.", "Step two.")
	await api(client, caller(KAMAL), "skill", {
		name: "lead-research",
		to: "#sales",
		note: "Now with step two",
	})
	const before = posted.length
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	const note = posted
		.slice(before)
		.find(message => message.channel === ASHIMA)!
	expect(JSON.stringify(note.blocks)).toContain("updated to v2")
	expect(JSON.stringify(note.blocks)).toContain("laddu_share_unsub")
	expect(
		await sharedFile(ASHIMA, "skills/sales/lead-research/SKILL.md").text(),
	).toContain("Step two.")

	// Revoke: gone from her laddu at once.
	const revoked = await api(client, caller(KAMAL), "revoke", {
		kind: "skill",
		name: "lead-research",
	})
	expect(revoked.status).toBe(200)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect((await sharedFile(ASHIMA, "index.json").json()).items).toEqual([])
})

test("Deny and Something else… go back to laddu and share nothing", async () => {
	const { client, views } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions, views: modals, answers } = register()
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	await actions.laddu_share_deny!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	expect(answers.at(-1)!.message).toContain("They denied")
	expect(answers.at(-1)!.asker).toMatchObject({
		channel: "D1",
		threadTs: "1.1",
	})

	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const id = (await shares()).pending[0]!.id
	await actions.laddu_share_other!(click(client, KAMAL, id))
	expect(views[0]!.view.callback_id).toBe("laddu_share_other")
	expect(JSON.stringify(views[0]!.view.blocks)).toContain("multiline")
	await modals.laddu_share_other!({
		ack: async () => {},
		client,
		body: { user: { id: KAMAL } },
		view: {
			private_metadata: id,
			state: {
				values: {
					text: { value: { value: "Only share it with Ashima" } },
				},
			},
		},
	})
	expect(answers.at(-1)!.message).toContain(
		'Instead they said: "Only share it with Ashima"',
	)
	expect((await shares()).items).toHaveLength(0)
	expect((await shares()).pending).toHaveLength(0)
})

test("channel scope follows membership: joining offers it, leaving removes it", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client, posted } = fakeClient(members)
	const { actions, events } = register()
	await api(client, caller(KAMAL), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(true)

	members.CSALES = [KAMAL]
	await events.member_left_channel!({
		event: { user: ASHIMA, channel: "CSALES" },
		client,
		context: { teamId: team },
	})
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(false)

	// An admin joins: offered once, in a DM.
	members.CSALES = [KAMAL, ADMIN]
	await events.member_joined_channel!({
		event: { user: ADMIN, channel: "CSALES" },
		client,
		context: { teamId: team },
	})
	expect(posted.at(-1)!.channel).toBe(ADMIN)
	expect(JSON.stringify(posted.at(-1)!.blocks)).toContain("laddu_share_auto")
	// Ashima rejoins: she'd accepted auto-sync, so it's simply back.
	members.CSALES = [KAMAL, ADMIN, ASHIMA]
	await events.member_joined_channel!({
		event: { user: ASHIMA, channel: "CSALES" },
		client,
		context: { teamId: team },
	})
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(true)
})

test("an admin's share to everyone is on by default, without cards", async () => {
	const { client, posted } = fakeClient({})
	const { actions } = register()
	await api(client, caller(ADMIN, "D1"), "skill", {
		name: "lead-research",
		to: "everyone",
	})
	await actions.laddu_share_approve!(
		click(client, ADMIN, (await shares()).pending[0]!.id),
	)
	expect(posted.filter(message => message.channel === ASHIMA)).toHaveLength(0)
	for (const user of [KAMAL, ASHIMA])
		expect(
			await sharedFile(
				user,
				"skills/team/lead-research/SKILL.md",
			).exists(),
		).toBe(true)
	expect(
		await sharedFile(
			OUTSIDER,
			"skills/team/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	// Switched off on their Home tab: gone.
	await actions.laddu_share_everyone!({
		...click(client, ASHIMA, "off"),
	})
	expect(
		await sharedFile(ASHIMA, "skills/team/lead-research/SKILL.md").exists(),
	).toBe(false)
	expect(
		await sharedFile(KAMAL, "skills/team/lead-research/SKILL.md").exists(),
	).toBe(true)
})

test("a scheduled run can't share", async () => {
	const { client } = fakeClient({})
	const response = await api(
		client,
		{ ...caller(KAMAL), scheduled: true },
		"skill",
		{
			name: "lead-research",
			to: "@ashima",
		},
	)
	expect(response.status).toBe(403)
})

test("the container links shared skills under names still free; theirs always win", async () => {
	const root = (await Bun.$`mktemp -d`.text()).trim()
	const shared = `${root}/shared`
	const write = (path: string, text: string) =>
		Bun.write(`${root}/${path}`, text, { createPath: true })
	await write("codex/skills/notes/SKILL.md", "mine")
	for (const [qualifier, name] of [
		["team", "lead-research", undefined],
		["sales", "lead-research", "CSALES"],
		["ops", "lead-research", "COPS"],
		["team", "notes", undefined],
	] as const)
		await write(`shared/skills/${qualifier}/${name}/SKILL.md`, qualifier)
	await write(
		"shared/index.json",
		JSON.stringify({
			items: [
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "team",
					path: `${shared}/skills/team/lead-research`,
				},
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "sales",
					channel: "CSALES",
					path: `${shared}/skills/sales/lead-research`,
				},
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "ops",
					channel: "COPS",
					path: `${shared}/skills/ops/lead-research`,
				},
				{
					kind: "skill",
					name: "notes",
					qualifier: "team",
					path: `${shared}/skills/team/notes`,
				},
			],
		}),
	)
	const run = (dest: string, channel: string) =>
		Bun.$`python3 ${import.meta.dir}/../../runtime/share link-skills ${dest}`
			.env({
				...Bun.env,
				LADDU_SHARED_DIR: shared,
				CODEX_HOME: `${root}/codex`,
				LADDU_CALLER: `${team}.${KAMAL}.${channel}.1.1.0.sig`,
			})
			.quiet()
	await run(`${root}/links`, "CSALES")
	expect(
		(await Bun.$`ls ${root}/links`.text()).split("\n").filter(Boolean),
	).toEqual(["lead-research"])
	expect(await Bun.file(`${root}/links/lead-research/SKILL.md`).text()).toBe(
		"sales",
	)
	// In another channel, that channel's version is the one used.
	await run(`${root}/links`, "COPS")
	expect(await Bun.file(`${root}/links/lead-research/SKILL.md`).text()).toBe(
		"ops",
	)
	await Bun.$`rm -rf ${root}`.quiet()
})

test("the Home tab shows where a shared skill came from and flags one their own skill shadows", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register()
	await api(client, caller(KAMAL), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	const person = { teamId: team, userId: ASHIMA }
	const plain = JSON.stringify(await sharedSkillsSection(client, person, []))
	expect(plain).toContain("sales/lead-research")
	expect(plain).toContain(`from <@${KAMAL}> in #sales`)
	expect(plain).toContain("v1, auto-sync")
	expect(plain).not.toContain("yours is used")
	const shadowed = JSON.stringify(
		await sharedSkillsSection(client, person, ["lead-research"]),
	)
	expect(shadowed).toContain(
		"You have your own *lead-research*, so yours is used",
	)
	// The publisher sees it under "Shared by you", with Stop sharing.
	const mine = JSON.stringify(
		await sharedSkillsSection(client, { teamId: team, userId: KAMAL }, []),
	)
	expect(mine).toContain("Shared by you")
	expect(mine).toContain("revoke|")
})
