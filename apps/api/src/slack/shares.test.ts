import {
	afterEach,
	beforeEach,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import { paths } from "../config"
import * as files from "../files"
import { turnEnv } from "../agent/turn"
import * as tools from "../agent/tools"
import * as sharedFiles from "../agent/shared"
import { beforeTurn, personDir, SharedKeyRevoked } from "../agent/shared"
import { resetShares, shares } from "../shares"
import { AGENTS, runTurn } from "../agent/agents"
import {
	handleShareApi,
	reconcileAll,
	retryCleanup,
	registerShares,
	resetMembers,
	resolveScope,
	ShareError,
	sharedKeysSection,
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

function fakeClient(
	channelMembers: Record<string, string[]>,
	slack = { usersFail: false },
) {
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
						channel === "CSALES"
							? "sales"
							: channel === "CTEAM"
								? "team"
								: channel.toLowerCase(),
				},
			}),
			list: async () => ({
				channels: [
					{ id: "CSALES", name: "sales" },
					{ id: "CTEAM", name: "team" },
				],
			}),
			open: async ({ users }: { users: string }) => ({
				channel: { id: `D-${users}` },
			}),
		},
		users: {
			list: async () => {
				if (slack.usersFail) throw new Error("ratelimited")
				return {
					members: [KAMAL, ASHIMA, OUTSIDER, ADMIN].map(id => ({
						id,
						name: id.slice(1).toLowerCase(),
						real_name: id.slice(1),
						team_id: team,
						profile: {
							email: `${id.slice(1).toLowerCase()}@example.com`,
						},
					})),
				}
			},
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

function register(client?: App["client"]) {
	const actions: Record<string, (args: unknown) => Promise<void>> = {}
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	const events: Record<string, (args: unknown) => Promise<void>> = {}
	const answers: { asker: unknown; message: string }[] = []
	registerShares(
		{
			client,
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

const SECRET = "treg-live-0123456789abcdef"
let keyValue = SECRET
let runTool: ReturnType<typeof spyOn>
beforeEach(async () => {
	skill =
		"---\nname: lead-research\ndescription: Find leads\n---\nStep one.\n"
	keyValue = SECRET
	await resetShares(true)
	resetMembers()
	await Bun.$`rm -rf ${paths.dataDir}/shares`.quiet()
	runTool = spyOn(tools, "runTool").mockImplementation(
		async (_config, _person, args) =>
			args[0] === "connections" ? keyValue : exported(),
	)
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	await actions.laddu_share_auto!(click(client, ASHIMA, store.offers[0]!.id))
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).text(),
	).toContain("Step one.")
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/scripts/find.py",
		).exists(),
	).toBe(true)
	const index = await sharedFile(ASHIMA, "index.json").json()
	expect(index.items[0]).toMatchObject({
		qualified: "sales/lead-research",
		version: 1,
		mode: "auto",
		path: "/opt/laddu/shared/skills/channel-csales-ukamal/lead-research",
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
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).text(),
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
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
				"skills/everyone-uadmin/lead-research/SKILL.md",
			).exists(),
		).toBe(true)
	expect(
		await sharedFile(
			OUTSIDER,
			"skills/everyone-uadmin/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	// Switched off on their Home tab: gone.
	await actions.laddu_share_everyone!({
		...click(client, ASHIMA, "off"),
	})
	expect(
		await sharedFile(
			ASHIMA,
			"skills/everyone-uadmin/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect(
		await sharedFile(
			KAMAL,
			"skills/everyone-uadmin/lead-research/SKILL.md",
		).exists(),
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
	// One folder per share, as agent/shared.ts lays them out.
	for (const [folder, name, text] of [
		["everyone-uadmin", "lead-research", "everyone"],
		["channel-csales-uashima", "lead-research", "sales"],
		["channel-cops-uashima", "lead-research", "ops"],
		["everyone-uadmin", "notes", "everyone"],
	] as const)
		await write(`shared/skills/${folder}/${name}/SKILL.md`, text)
	await write(
		"shared/index.json",
		JSON.stringify({
			items: [
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "everyone",
					path: `${shared}/skills/everyone-uadmin/lead-research`,
				},
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "sales",
					channel: "CSALES",
					path: `${shared}/skills/channel-csales-uashima/lead-research`,
				},
				{
					kind: "skill",
					name: "lead-research",
					qualifier: "ops",
					channel: "COPS",
					path: `${shared}/skills/channel-cops-uashima/lead-research`,
				},
				{
					kind: "skill",
					name: "notes",
					qualifier: "everyone",
					path: `${shared}/skills/everyone-uadmin/notes`,
				},
			],
		}),
	)
	const run = (dest: string, channel: string, flat = false) =>
		Bun.$`python3 ${import.meta.dir}/../../runtime/share link-skills ${dest} ${flat ? ["--flat"] : []}`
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
	// Claude Code and Antigravity link into one flat folder next to their own skills.
	await Bun.$`mkdir -p ${root}/flat`.quiet()
	await run(`${root}/flat`, "COPS", true)
	expect(
		(await Bun.$`ls ${root}/flat`.text()).split("\n").filter(Boolean),
	).toEqual(["lead-research"])
	expect(await Bun.file(`${root}/flat/lead-research/SKILL.md`).text()).toBe(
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

// ---- review fixes ---------------------------------------------------------------------------

/** Shares lead-research from Kamal into #sales and has Ashima accept auto-sync. */
async function sharedIntoSales(
	client: App["client"],
	actions: Record<string, (args: unknown) => Promise<void>>,
) {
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
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(true)
}

test("approving after the publisher left the channel shares nothing", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client } = fakeClient(members)
	const { actions, answers } = register(client)
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	// Kamal leaves #sales after the card is posted (the cached member list still has him).
	members.CSALES = [ASHIMA]
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	expect((await shares()).items).toHaveLength(0)
	expect(answers.at(-1)!.message).toContain("no longer in #sales")
	// No fresh card either: they can't share into #sales any more.
	expect((await shares()).pending).toHaveLength(0)
})

test("a demoted admin's pending Everyone card no longer shares", async () => {
	const { client } = fakeClient({})
	const { actions, answers } = register(client)
	await api(client, caller(ADMIN, "D1"), "skill", {
		name: "lead-research",
		to: "everyone",
	})
	config.adminUserIds.delete(ADMIN)
	try {
		await actions.laddu_share_approve!(
			click(client, ADMIN, (await shares()).pending[0]!.id),
		)
	} finally {
		config.adminUserIds.add(ADMIN)
	}
	expect((await shares()).items).toHaveLength(0)
	expect(answers.at(-1)!.message).toContain("Only admins")
})

test("when who a share reaches changed, Approve posts a fresh card instead", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client, ephemeral } = fakeClient(members)
	const { actions } = register(client)
	await api(client, caller(KAMAL), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const first = (await shares()).pending[0]!.id
	members.CSALES = [KAMAL, ASHIMA, ADMIN]
	await actions.laddu_share_approve!(click(client, KAMAL, first))
	expect((await shares()).items).toHaveLength(0)
	const fresh = (await shares()).pending
	expect(fresh).toHaveLength(1)
	expect(fresh[0]!.id).not.toBe(first)
	expect(JSON.stringify(ephemeral.at(-1)!.blocks)).toContain(`<@${ADMIN}>`)
	await actions.laddu_share_approve!(click(client, KAMAL, fresh[0]!.id))
	expect((await shares()).items).toHaveLength(1)
})

test("someone who left the channel can't View or re-add it, and a missed leave is caught before their next turn", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client, views } = fakeClient(members)
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	const id = (await shares()).items[0]!.id
	// She leaves, and the leave event never arrives.
	members.CSALES = [KAMAL]
	await actions.laddu_share_manage!({
		...click(client, ASHIMA, ""),
		action: { selected_option: { value: `view|${id}` } },
	})
	expect(views).toHaveLength(0)
	await actions.laddu_share_manage!({
		...click(client, ASHIMA, ""),
		action: { selected_option: { value: `pinned|${id}` } },
	})
	expect((await shares()).people[`${team}-${ASHIMA}`]!.subs[id]!.mode).toBe(
		"auto",
	)
	// The member list is cached for a short while; once it's re-read her next turn drops the files.
	resetMembers()
	await beforeTurn({ teamId: team, userId: ASHIMA })
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
})

test("startup reconciles everyone's shared files against live membership", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client } = fakeClient(members)
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	members.CSALES = [KAMAL]
	resetMembers()
	await reconcileAll(client)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
})

test("revoking an Everyone share removes every copy even when the Slack directory can't be read", async () => {
	const slack = { usersFail: false }
	const { client } = fakeClient({}, slack)
	const { actions } = register(client)
	await api(client, caller(ADMIN, "D1"), "skill", {
		name: "lead-research",
		to: "everyone",
	})
	await actions.laddu_share_approve!(
		click(client, ADMIN, (await shares()).pending[0]!.id),
	)
	for (const user of [KAMAL, ASHIMA])
		expect(
			await sharedFile(
				user,
				"skills/everyone-uadmin/lead-research/SKILL.md",
			).exists(),
		).toBe(true)
	slack.usersFail = true
	// Past the directory cache, so a lookup would really go to Slack.
	setSystemTime(new Date(Date.now() + 60 * 60_000))
	try {
		const revoked = await api(client, caller(ADMIN, "D1"), "revoke", {
			name: "lead-research",
		})
		expect(revoked.status).toBe(200)
	} finally {
		setSystemTime()
	}
	for (const user of [KAMAL, ASHIMA])
		expect(
			await sharedFile(
				user,
				"skills/everyone-uadmin/lead-research/SKILL.md",
			).exists(),
		).toBe(false)
})

test("a revoke that couldn't remove every copy says so, and the cleanup is retried", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	const real = sharedFiles.materialise
	const failing = spyOn(sharedFiles, "materialise").mockImplementation(
		(teamId, userId, active) =>
			userId === ASHIMA
				? Promise.reject(new Error("disk full"))
				: real(teamId, userId, active),
	)
	let revoked: { status: number; text: string }
	try {
		revoked = await api(client, caller(KAMAL), "revoke", {
			name: "lead-research",
		})
	} finally {
		failing.mockRestore()
	}
	expect(revoked.status).toBe(202)
	expect(revoked.text).toContain("Still removing")
	expect(revoked.text).toContain(`<@${ASHIMA}>`)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(true)
	// Kept across a restart, then retried.
	await resetShares()
	expect(await retryCleanup(client)).toEqual([])
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect(
		Object.values((await shares()).mounts).flatMap(m => m.items),
	).toEqual([])
})

test("a damaged shares.json loads without its bad records, and startup clears their files", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	const saved = await Bun.file(`${paths.dataDir}/shares.json`).json()
	saved.items = [{ ...saved.items[0], scope: null }, 7]
	saved.pending = [null, { id: 3 }]
	saved.offers = [null]
	saved.people = { [`${team}-${ASHIMA}`]: { subs: null }, x: 5 }
	saved.mounts = { y: { items: [null] } }
	await Bun.write(`${paths.dataDir}/shares.json`, JSON.stringify(saved))
	await resetShares()
	const store = await shares()
	expect(store.items).toEqual([])
	expect(store.pending).toEqual([])
	expect(store.offers).toEqual([])
	expect(store.people).toEqual({})
	expect(store.mounts).toEqual({})
	await reconcileAll(client)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect((await sharedFile(ASHIMA, "index.json").json()).items).toEqual([])

	// Not JSON at all: starts empty.
	await Bun.write(`${paths.dataDir}/shares.json`, "{not json")
	await resetShares()
	expect((await shares()).items).toEqual([])
})

test("an older card can't undo a revoke: approving one share closes the other open cards for it", async () => {
	const { client, updated } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const older = (await shares()).pending[0]!.id
	skill = skill.replace("Step one.", "Step two.")
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const newer = (await shares()).pending.find(entry => entry.id !== older)!.id
	await actions.laddu_share_approve!(click(client, KAMAL, newer))
	expect((await shares()).pending.map(entry => entry.id)).not.toContain(older)
	expect(JSON.stringify(updated)).toContain("newer share")
	await api(client, caller(KAMAL, "D1"), "revoke", { name: "lead-research" })
	await actions.laddu_share_approve!(click(client, KAMAL, older))
	expect((await shares()).items).toHaveLength(0)
})

test("revoking closes open cards for the same share", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	skill = skill.replace("Step one.", "Step two.")
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const update = (await shares()).pending[0]!.id
	await api(client, caller(KAMAL, "D1"), "revoke", { name: "lead-research" })
	expect((await shares()).pending).toHaveLength(0)
	await actions.laddu_share_approve!(click(client, KAMAL, update))
	expect((await shares()).items).toHaveLength(0)
})

test("a Something else… correction that loses the race says so instead of vanishing", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions, views: modals, answers } = register(client)
	await api(client, caller(KAMAL, "D1"), "skill", {
		name: "lead-research",
		to: "#sales",
	})
	const id = (await shares()).pending[0]!.id
	await actions.laddu_share_other!(click(client, KAMAL, id))
	await actions.laddu_share_approve!(click(client, KAMAL, id))
	const acked: unknown[] = []
	await modals.laddu_share_other!({
		ack: async (response?: unknown) => void acked.push(response),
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
	expect(answers.at(-1)!.message).not.toContain("Only share it with Ashima")
	const response = JSON.stringify(acked[0])
	expect(response).toContain('"response_action":"update"')
	expect(response).toContain("already")
	expect(response).toContain("Only share it with Ashima")
})

test("skills export refuses a skill whose folder is a link (e.g. to a skill shared with them)", async () => {
	const root = (await Bun.$`mktemp -d`.text()).trim()
	await Bun.write(`${root}/shared/skills/sales/lead/SKILL.md`, "theirs", {
		createPath: true,
	})
	await Bun.write(`${root}/elsewhere/SKILL.md`, "x", { createPath: true })
	await Bun.$`mkdir -p ${root}/skills/inner`.quiet()
	await Bun.write(`${root}/skills/mine/SKILL.md`, "mine", {
		createPath: true,
	})
	await Bun.$`ln -s ${root}/shared/skills/sales/lead ${root}/skills/lead`.quiet()
	await Bun.$`ln -s ../elsewhere ${root}/skills/rel`.quiet()
	const run = (name: string) =>
		Bun.$`python3 ${import.meta.dir}/../../runtime/skills export ${name}`
			.env({
				...Bun.env,
				LADDU_SKILLS_DIR: `${root}/skills`,
				LADDU_SHARED_DIR: `${root}/shared`,
			})
			.quiet()
			.nothrow()
	await Bun.write(
		`${root}/skills/mine/SKILL.md.bak-2026-11-04`,
		"old version",
	)
	const result = await run("mine")
	expect(result.exitCode).toBe(0)
	expect(
		JSON.parse(result.stdout.toString()).files.map(
			(f: { path: string }) => f.path,
		),
	).toEqual(["SKILL.md"])
	for (const name of ["lead", "rel"]) {
		const result = await run(name)
		expect(result.exitCode).not.toBe(0)
		expect(result.stderr.toString()).toContain("link")
	}
	await Bun.$`rm -rf ${root}`.quiet()
})

test("a key: note required, value never on a card or in the store; recipients get it read-only; revoke removes it and says to rotate", async () => {
	const { client, ephemeral, posted } = fakeClient({
		CSALES: [KAMAL, ASHIMA],
	})
	const { actions } = register()
	const noNote = await api(client, caller(KAMAL), "key", {
		name: "TREG_API_KEY",
		to: "#sales",
	})
	expect(noNote.status).toBe(400)
	expect(
		(
			await api(client, caller(KAMAL), "key", {
				name: "lowercase",
				to: "#sales",
				note: "x",
			})
		).status,
	).toBe(400)

	const asked = await api(client, caller(KAMAL), "key", {
		name: "TREG_API_KEY",
		to: "#sales",
		note: "Treg, for lead research",
	})
	expect(asked.status).toBe(200)
	const card = JSON.stringify(ephemeral[0]!.blocks)
	expect(card).toContain("Share a key?")
	expect(card).toContain("TREG_API_KEY")
	expect(card).toContain(
		"can read and use this key until you stop sharing it",
	)
	expect(card).not.toContain(SECRET)
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	const offer = posted.find(message => message.channel === ASHIMA)!
	expect(JSON.stringify(offer.blocks)).toContain("the key *TREG_API_KEY*")
	expect(JSON.stringify(offer.blocks)).not.toContain(SECRET)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	const SALES_KEY =
		"keys/" + sharedFiles.keyPath((await shares()).items[0]!, 1)
	expect(await sharedFile(ASHIMA, SALES_KEY).text()).toBe(SECRET)
	// Keys are never bundled with skills.
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/TREG_API_KEY",
		).exists(),
	).toBe(false)
	expect(
		(await sharedFile(ASHIMA, "index.json").json()).items[0],
	).toMatchObject({
		kind: "key",
		qualified: "sales/TREG_API_KEY",
		note: "Treg, for lead research",
		path: `/opt/laddu/shared/${SALES_KEY}`,
	})
	expect(await Bun.file(`${paths.dataDir}/shares.json`).text()).not.toContain(
		SECRET,
	)

	// Home tab: her own key of the same name stays hers outside #sales.
	const home = JSON.stringify(
		await sharedKeysSection(client, { teamId: team, userId: ASHIMA }, [
			"TREG_API_KEY",
		]),
	)
	expect(home).toContain("Keys shared with you")
	expect(home).toContain("this one is used in #sales, yours everywhere else")
	expect(home).not.toContain("view|")

	const before = posted.length
	const revoked = await api(client, caller(KAMAL), "revoke", {
		kind: "key",
		name: "TREG_API_KEY",
	})
	expect(revoked.text).toContain("rotate")
	expect(await sharedFile(ASHIMA, SALES_KEY).exists()).toBe(false)
	const told = posted
		.slice(before)
		.find(message => message.channel === KAMAL)!
	expect(JSON.stringify(told.blocks)).toContain("rotate it with the provider")
})

test("which key is $NAME: this channel's shared key beats theirs, theirs wins elsewhere, several shared ones need asking", async () => {
	const root = (await Bun.$`mktemp -d`.text()).trim()
	const shared = `${root}/shared`
	const key = async (qualifier: string, name: string, channel?: string) => {
		await Bun.write(`${shared}/keys/${qualifier}/${name}`, qualifier, {
			createPath: true,
		})
		return {
			kind: "key",
			name,
			qualifier,
			...(channel ? { channel } : {}),
			path: `${shared}/keys/${qualifier}/${name}`,
		}
	}
	await Bun.write(
		`${shared}/index.json`,
		JSON.stringify({
			items: [
				await key("sales", "TREG_API_KEY", "CSALES"),
				await key("team", "ONLY_SHARED"),
				await key("team", "TWICE"),
				await key("@kamal", "TWICE"),
			],
		}),
	)
	await Bun.write(`${root}/home/.laddu/keys/TREG_API_KEY`, "mine", {
		createPath: true,
	})
	const env = (channel: string) =>
		keyEnv(root, shared, `${team}.${ASHIMA}.${channel}.1.1.0.sig`)
	const here = await env("CSALES")
	expect(Object.keys(here).sort()).toEqual(["ONLY_SHARED", "TREG_API_KEY"])
	expect(await Bun.file(here.TREG_API_KEY!).text()).toBe("sales")
	// Elsewhere their own TREG_API_KEY stays; TWICE is ambiguous, so it's left unset.
	expect(Object.keys(await env("COTHER"))).toEqual(["ONLY_SHARED"])
	await Bun.$`rm -rf ${root}`.quiet()
})

/** What `share key-env` exports for a turn: NAME → the file its value comes from. */
async function keyEnv(
	root: string,
	shared: string,
	callerId: string,
	choice = "",
): Promise<Record<string, string>> {
	const out =
		await Bun.$`python3 ${import.meta.dir}/../../runtime/share key-env`
			.env({
				...Bun.env,
				HOME: `${root}/home`,
				LADDU_SHARED_DIR: shared,
				LADDU_CALLER: callerId,
				LADDU_KEY_CHOICE: choice,
			})
			.text()
	return Object.fromEntries(
		out
			.split("\n")
			.filter(Boolean)
			.map(line => [
				line.slice(0, line.indexOf("=")),
				line.slice(line.indexOf("=") + 1),
			]),
	)
}

test("a #team key and an Everyone key of the same name stay separate, and each turn gets its channel's", async () => {
	const { client } = fakeClient({ CTEAM: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	keyValue = "team-channel-value-1234567890"
	await api(client, caller(KAMAL), "key", {
		name: "TREG_API_KEY",
		to: "#team",
		note: "Treg for #team",
	})
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	keyValue = "everyone-value-0987654321"
	await api(client, caller(ADMIN, "D1"), "key", {
		name: "TREG_API_KEY",
		to: "everyone",
		note: "Treg for everyone",
	})
	await actions.laddu_share_approve!(
		click(client, ADMIN, (await shares()).pending[0]!.id),
	)
	const index = (await sharedFile(ASHIMA, "index.json").json()).items as {
		path: string
		channel?: string
	}[]
	expect(index).toHaveLength(2)
	expect(new Set(index.map(entry => entry.path)).size).toBe(2)
	const valueAt = (entry: { path: string }) =>
		sharedFile(ASHIMA, entry.path.replace("/opt/laddu/shared/", "")).text()
	expect(await valueAt(index.find(entry => entry.channel === "CTEAM")!)).toBe(
		"team-channel-value-1234567890",
	)
	expect(await valueAt(index.find(entry => !entry.channel)!)).toBe(
		"everyone-value-0987654321",
	)

	// A turn in #team gets #team's key, and nothing is written for another turn to read.
	const root = (await Bun.$`mktemp -d`.text()).trim()
	await Bun.$`cp -R ${personDir(team, ASHIMA)} ${root}/shared`.quiet()
	const index2 = {
		items: index.map(entry => ({
			...entry,
			path: entry.path.replace("/opt/laddu/shared", `${root}/shared`),
		})),
	}
	await Bun.write(`${root}/shared/index.json`, JSON.stringify(index2))
	const inTeam = await keyEnv(
		root,
		`${root}/shared`,
		`${team}.${ASHIMA}.CTEAM.1.1.0.sig`,
	)
	expect(await Bun.file(inTeam.TREG_API_KEY!).text()).toBe(
		"team-channel-value-1234567890",
	)
	expect(
		await Bun.$`ls -A ${root}/home/.laddu 2>/dev/null`.nothrow().text(),
	).toBe("")
	await Bun.$`rm -rf ${root}`.quiet()
})

test("the wrappers export shared keys per turn, not from a folder every turn shares", async () => {
	for (const agent of ["codex", "claude", "agy", "opencode"]) {
		const script = await Bun.file(
			`${import.meta.dir}/../../scripts/${agent}-docker.sh`,
		).text()
		expect(script).toContain("share key-env")
		expect(script).not.toContain("shared-env")
	}
})

test("a reserved name (PATH, HOME, LD_*, CODEX_HOME, LADDU_*…) can't be shared as a key or exported from one", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	register(client)
	for (const name of [
		"PATH",
		"HOME",
		"LD_PRELOAD",
		"CODEX_HOME",
		"LADDU_API",
		"SHELL",
	]) {
		const response = await api(client, caller(KAMAL), "key", {
			name,
			to: "#sales",
			note: "x",
		})
		expect(response.status).toBe(400)
		expect(response.text).toContain("reserved")
	}
	expect((await shares()).pending).toHaveLength(0)

	const root = (await Bun.$`mktemp -d`.text()).trim()
	const shared = `${root}/shared`
	const items = []
	for (const name of ["PATH", "LD_PRELOAD", "LADDU_CALLER", "TREG_API_KEY"]) {
		await Bun.write(`${shared}/keys/x/${name}`, "v", { createPath: true })
		items.push({
			kind: "key",
			name,
			qualifier: "team",
			path: `${shared}/keys/x/${name}`,
		})
	}
	await Bun.write(`${shared}/index.json`, JSON.stringify({ items }))
	expect(
		Object.keys(
			await keyEnv(root, shared, `${team}.${ASHIMA}.C1.1.1.0.sig`),
		),
	).toEqual(["TREG_API_KEY"])
	await Bun.$`rm -rf ${root}`.quiet()
})

test("revoking a key stops every running turn that could read it: in a thread, scheduled or an automation", async () => {
	const { client, posted } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await api(client, caller(KAMAL), "key", {
		name: "TREG_API_KEY",
		to: "#sales",
		note: "Treg",
	})
	await actions.laddu_share_approve!(
		click(client, KAMAL, (await shares()).pending[0]!.id),
	)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	let started = 0
	const agent = spyOn(AGENTS.codex, "runTurn").mockImplementation(
		options =>
			new Promise((_, reject) => {
				started++
				options.signal?.addEventListener("abort", () =>
					reject(options.signal!.reason),
				)
			}),
	)
	const turn = (
		userId: string,
		extra: Partial<Parameters<typeof runTurn>[0]> = {},
	) =>
		runTurn({
			config: { ...config, agent: "codex" } as BotConfig,
			user: { teamId: team, userId },
			input: "hi",
			...extra,
		}).then(
			() => "finished",
			(error: unknown) => error,
		)
	const stop = new AbortController()
	const settled: unknown[] = []
	try {
		const inThread = turn(ASHIMA, { signal: new AbortController().signal })
		const scheduled = turn(ASHIMA, {
			slack: {
				channel: "C9",
				threadTs: "5.5",
				timezone: "UTC",
				scheduled: true,
			},
		})
		const automation = turn(ASHIMA)
		// Admin isn't in #sales, so never had the key: that turn goes on.
		void turn(ADMIN, { signal: stop.signal }).then(result =>
			settled.push(result),
		)
		while (started < 4) await Bun.sleep(1)
		const before = posted.length
		await api(client, caller(KAMAL), "revoke", {
			kind: "key",
			name: "TREG_API_KEY",
		})
		for (const result of await Promise.all([
			inThread,
			scheduled,
			automation,
		]))
			expect(result).toBeInstanceOf(SharedKeyRevoked)
		await Bun.sleep(5)
		expect(settled).toHaveLength(0)
		const told = posted
			.slice(before)
			.find(message => message.channel === ASHIMA)!
		expect(JSON.stringify(told)).toContain("stopped")
		expect(JSON.stringify(told)).toContain("TREG_API_KEY")
		expect(JSON.stringify(told)).toContain("3 requests")
	} finally {
		stop.abort()
		agent.mockRestore()
	}
})

test("a key's note can't contain its value, or part of it", async () => {
	const { client, ephemeral } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	register(client)
	for (const note of [
		`use ${SECRET}`,
		"the one ending 0123456789abcdef",
		"starts treg-live-012",
	]) {
		const response = await api(client, caller(KAMAL), "key", {
			name: "TREG_API_KEY",
			to: "#sales",
			note,
		})
		expect(response.status).toBe(400)
		expect(response.text).not.toContain(SECRET.slice(10))
	}
	expect(ephemeral).toHaveLength(0)
	expect((await shares()).pending).toHaveLength(0)
	expect(await Bun.file(`${paths.dataDir}/shares.json`).text()).not.toContain(
		"0123456789ab",
	)
})

// ---- one folder per share ---------------------------------------------------------------------

const indexOf = async (userId: string) =>
	(
		(await sharedFile(userId, "index.json").json()) as {
			items: { qualified: string; path: string; name: string }[]
		}
	).items

test("a skill shared into #team and one shared with Everyone don't land on the same path", async () => {
	const { client } = fakeClient({ CTEAM: [ADMIN, ASHIMA] })
	const { actions } = register(client)
	skill = "---\nname: lead-research\n---\nFrom #team.\n"
	await api(client, caller(ADMIN, "D1"), "skill", {
		name: "lead-research",
		to: "#team",
	})
	await actions.laddu_share_approve!(
		click(client, ADMIN, (await shares()).pending[0]!.id),
	)
	await actions.laddu_share_auto!(
		click(client, ASHIMA, (await shares()).offers[0]!.id),
	)
	skill = "---\nname: lead-research\n---\nFor everyone.\n"
	await api(client, caller(ADMIN, "D1"), "skill", {
		name: "lead-research",
		to: "everyone",
	})
	await actions.laddu_share_approve!(
		click(client, ADMIN, (await shares()).pending[0]!.id),
	)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-cteam-uadmin/lead-research/SKILL.md",
		).text(),
	).toContain("From #team.")
	expect(
		await sharedFile(
			ASHIMA,
			"skills/everyone-uadmin/lead-research/SKILL.md",
		).text(),
	).toContain("For everyone.")
	const items = await indexOf(ASHIMA)
	expect(items.map(item => item.qualified).sort()).toEqual([
		"everyone/lead-research",
		"team/lead-research",
	])
	expect(new Set(items.map(item => item.path)).size).toBe(2)
	// Each index path is where the files are (as the container sees them).
	for (const item of items)
		expect(
			await sharedFile(
				ASHIMA,
				`${item.path.replace("/opt/laddu/shared/", "")}/SKILL.md`,
			).exists(),
		).toBe(true)
	// Revoking one leaves the other in place.
	await api(client, caller(ADMIN, "D1"), "revoke", {
		kind: "skill",
		name: "lead-research",
		to: "everyone",
	})
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-cteam-uadmin/lead-research/SKILL.md",
		).exists(),
	).toBe(true)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/everyone-uadmin/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
})

test("two people sharing a skill of the same name into one channel each keep theirs, named by publisher", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA, ADMIN] })
	const { actions } = register(client)
	for (const [publisher, text] of [
		[KAMAL, "Kamal's way."],
		[ASHIMA, "Ashima's way."],
	] as const) {
		skill = `---\nname: lead-research\n---\n${text}\n`
		await api(client, caller(publisher), "skill", {
			name: "lead-research",
			to: "#sales",
		})
		await actions.laddu_share_approve!(
			click(client, publisher, (await shares()).pending[0]!.id),
		)
	}
	for (const offer of (await shares()).offers.filter(
		offer => offer.userId === ADMIN,
	))
		await actions.laddu_share_auto!(click(client, ADMIN, offer.id))
	expect(
		await sharedFile(
			ADMIN,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).text(),
	).toContain("Kamal's way.")
	expect(
		await sharedFile(
			ADMIN,
			"skills/channel-csales-uashima/lead-research/SKILL.md",
		).text(),
	).toContain("Ashima's way.")
	expect((await indexOf(ADMIN)).map(item => item.qualified).sort()).toEqual([
		"sales/lead-research (@ashima)",
		"sales/lead-research (@kamal)",
	])
	// The Home tab tells them apart too, and flags the one not used by name.
	const home = JSON.stringify(
		await sharedSkillsSection(client, { teamId: team, userId: ADMIN }, []),
	)
	expect(home).toContain("sales/lead-research (@kamal)")
	expect(home).toContain("sales/lead-research (@ashima)")
	expect(home).toContain("Another shared *lead-research* is used by name")
	expect(home).not.toContain("You have your own")
	// Someone who has only one of them sees the plain name.
	await actions.laddu_share_auto!(
		click(
			client,
			KAMAL,
			(await shares()).offers.find(offer => offer.userId === KAMAL)!.id,
		),
	)
	expect((await indexOf(KAMAL)).map(item => item.qualified)).toEqual([
		"sales/lead-research",
	])
})

test("startup moves folders laid out the old way (by channel name) to one folder per share", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	// As an older bot left it: skills/<channel name>/<skill>, with its fingerprint.
	const dir = personDir(team, ASHIMA)
	await Bun.$`rm -rf ${dir}/skills`.quiet()
	await Bun.write(`${dir}/skills/sales/lead-research/SKILL.md`, "old", {
		createPath: true,
	})
	const store = await shares()
	store.mounts[`${team}-${ASHIMA}`]!.sig = "from-the-old-layout"
	await reconcileAll(client)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/sales/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).text(),
	).toContain("Step one.")
})

/** Holds the next `conversations.members` read until released. */
function holdNextMembersRead(client: App["client"]) {
	const conversations = client.conversations as unknown as {
		members: (args: { channel: string }) => Promise<unknown>
	}
	const original = conversations.members
	let release = () => {}
	const gate = new Promise<void>(resolve => (release = resolve))
	let reached = false
	let armed = true
	conversations.members = async args => {
		if (armed) {
			armed = false
			reached = true
			await gate
		}
		return original(args)
	}
	return { release, reached: () => reached }
}

test("an approval already under way can't publish after another card for it was approved and revoked", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	const { actions } = register(client)
	for (let i = 0; i < 2; i++)
		await api(client, caller(KAMAL, "D1"), "skill", {
			name: "lead-research",
			to: "#sales",
		})
	const [first, second] = (await shares()).pending.map(entry => entry.id)
	// The first click waits on Slack while the second card is approved and then revoked.
	const hold = holdNextMembersRead(client)
	const clicking = actions.laddu_share_approve!(click(client, KAMAL, first!))
	while (!hold.reached()) await Bun.sleep(1)
	await actions.laddu_share_approve!(click(client, KAMAL, second!))
	expect((await shares()).items).toHaveLength(1)
	await api(client, caller(KAMAL, "D1"), "revoke", { name: "lead-research" })
	hold.release()
	await clicking
	expect((await shares()).items).toHaveLength(0)
	// The counter it was checked against survives the revoke (and a restart).
	await resetShares()
	expect(Object.values((await shares()).generations)).toEqual([2])
})

test("a turn re-reads channel membership: a missed leave drops the files even while the list is cached", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client } = fakeClient(members)
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	// She leaves, the leave event never arrives, and the cached list still has her.
	members.CSALES = [KAMAL]
	await beforeTurn({ teamId: team, userId: ASHIMA })
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
})

test("when Slack can't say who's in the channel, that channel's shares sit out the turn", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client } = fakeClient(members)
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	const conversations = client.conversations as unknown as {
		members: () => Promise<unknown>
	}
	const original = conversations.members
	conversations.members = async () => {
		throw new Error("ratelimited")
	}
	const warn = spyOn(console, "warn").mockImplementation(() => {})
	let logged = ""
	try {
		await beforeTurn({ teamId: team, userId: ASHIMA })
		logged = JSON.stringify(warn.mock.calls)
	} finally {
		warn.mockRestore()
		conversations.members = original
	}
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
	expect(logged).toContain("CSALES")
	// Once Slack answers again, it's back.
	await beforeTurn({ teamId: team, userId: ASHIMA })
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(true)
})

test("when the folder can't be rewritten before a turn, channel shares are taken out anyway", async () => {
	const members = { CSALES: [KAMAL, ASHIMA] }
	const { client } = fakeClient(members)
	const { actions } = register(client)
	await sharedIntoSales(client, actions)
	members.CSALES = [KAMAL]
	const materialise = spyOn(sharedFiles, "materialise").mockImplementation(
		async () => {
			throw new Error("disk full")
		},
	)
	const warn = spyOn(console, "warn").mockImplementation(() => {})
	try {
		await beforeTurn({ teamId: team, userId: ASHIMA })
	} finally {
		materialise.mockRestore()
		warn.mockRestore()
	}
	expect(
		await sharedFile(
			ASHIMA,
			"skills/channel-csales-ukamal/lead-research/SKILL.md",
		).exists(),
	).toBe(false)
})

const SHELL_NAMES = [
	"SHELLOPTS",
	"BASHOPTS",
	"BASH",
	"BASHPID",
	"BASH_ARGV",
	"BASH_COMPAT",
	"IFS",
	"PS1",
	"PS3",
	"PS4",
	"PROMPT_COMMAND",
	"ENV",
	"UID",
	"EUID",
	"PPID",
	"GROUPS",
	"HISTFILE",
	"POSIXLY_CORRECT",
	"GLOBIGNORE",
]

test("shell control names (SHELLOPTS, BASH_*, IFS, PS1-4, UID…) can't be shared as keys or exported from one", async () => {
	const { client } = fakeClient({ CSALES: [KAMAL, ASHIMA] })
	register(client)
	for (const name of SHELL_NAMES) {
		const response = await api(client, caller(KAMAL), "key", {
			name,
			to: "#sales",
			note: "x",
		})
		expect([name, response.status]).toEqual([name, 400])
		expect(response.text).toContain("reserved")
	}
	const root = (await Bun.$`mktemp -d`.text()).trim()
	const shared = `${root}/shared`
	const items = []
	for (const name of [...SHELL_NAMES, "TREG_API_KEY"]) {
		await Bun.write(`${shared}/keys/x/${name}`, "v", { createPath: true })
		items.push({
			kind: "key",
			name,
			qualifier: "team",
			path: `${shared}/keys/x/${name}`,
		})
	}
	await Bun.write(`${shared}/index.json`, JSON.stringify({ items }))
	expect(
		Object.keys(
			await keyEnv(root, shared, `${team}.${ASHIMA}.C1.1.1.0.sig`),
		),
	).toEqual(["TREG_API_KEY"])
	await Bun.$`rm -rf ${root}`.quiet()
})

test("a key the shell won't take (a read-only name) is skipped; the agent still starts", async () => {
	const root = (await Bun.$`mktemp -d`.text()).trim()
	await Bun.write(`${root}/home/.laddu/keys/MY_KEY`, "mine", {
		createPath: true,
	})
	await Bun.write(`${root}/home/.laddu/keys/UID`, "1", { createPath: true })
	await Bun.write(`${root}/TREG_API_KEY`, "shared")
	await Bun.write(`${root}/SHELLOPTS`, "x")
	await Bun.write(
		`${root}/key-env`,
		`#!/bin/sh\necho TREG_API_KEY=${root}/TREG_API_KEY\necho SHELLOPTS=${root}/SHELLOPTS\n`,
	)
	await Bun.$`chmod +x ${root}/key-env`.quiet()
	for (const agent of ["codex", "claude", "agy", "opencode"]) {
		const script = await Bun.file(
			`${import.meta.dir}/../../scripts/${agent}-docker.sh`,
		).text()
		const loops = script
			.split("\n")
			.reduce<{ lines: string[]; inside: boolean }>(
				(state, line) => {
					if (/^\s*(for key in .*keys|shared_keys=)/.test(line))
						state.inside = true
					if (state.inside) state.lines.push(line)
					if (state.inside && /^\s*done &&/.test(line))
						state.inside = false
					return state
				},
				{ lines: [], inside: false },
			)
			.lines.join("\n")
			.replace("/opt/laddu/runtime/bin/share key-env", `${root}/key-env`)
		expect(loops).toContain("key-env")
		const out =
			await Bun.$`bash -c ${`${loops}\necho "launched $MY_KEY $TREG_API_KEY"`}`
				.env({ ...Bun.env, HOME: `${root}/home` })
				.nothrow()
				.quiet()
		expect([agent, out.stdout.toString().trim()]).toEqual([
			agent,
			"launched mine shared",
		])
	}
	await Bun.$`rm -rf ${root}`.quiet()
})

test("a private key choice survives a restart and is scoped to its channel and recipient", async () => {
	const members = { CSALES: [KAMAL, ADMIN, ASHIMA] }
	const { client, ephemeral } = fakeClient(members)
	const { actions, answers } = register(client)
	const name = "LEAD_API_KEY"
	for (const publisher of [KAMAL, ADMIN]) {
		keyValue = SECRET + publisher
		expect(
			(
				await api(client, caller(publisher), "key", {
					name,
					to: "#sales",
					note: "Research",
				})
			).status,
		).toBe(200)
		await actions.laddu_share_approve!(
			click(client, publisher, (await shares()).pending[0]!.id),
		)
		const offer = (await shares()).offers.find(o => o.userId === ASHIMA)
		if (offer)
			await actions.laddu_share_auto!(click(client, ASHIMA, offer.id))
	}
	const root = (await Bun.$`mktemp -d`.text()).trim()
	const path = `${root}/shared`
	const lookup = async (channel: string) => {
		const index = await sharedFile(ASHIMA, "index.json").json()
		index.items = index.items.map((entry: { path: string }) => ({
			...entry,
			path: entry.path.replace(
				"/opt/laddu/shared",
				personDir(team, ASHIMA),
			),
		}))
		await Bun.write(path + "/index.json", JSON.stringify(index), {
			createPath: true,
		})
		return (
			await keyEnv(root, path, `${team}.${ASHIMA}.${channel}.1.1.0.sig`)
		)[name]
	}
	const ask = async () => {
		expect(
			(await api(client, caller(ASHIMA), "choose-key", { name })).status,
		).toBe(200)
		const prompt = ephemeral.at(-1)!
		expect(prompt.user).toBe(ASHIMA)
		expect(JSON.stringify(prompt)).not.toContain(SECRET)
		return prompt.blocks[0].accessory.options[1].value
	}
	const pick = (value: string, user = ASHIMA, channel = "CSALES") =>
		actions.laddu_choose_key!({
			...click(client, user, "", { channel: { id: channel } }),
			respond: async () => {},
			action: { selected_option: { value } },
		})
	try {
		await Bun.write(root + "/home/.laddu/keys/" + name, "mine", {
			createPath: true,
		})
		expect(await lookup("CSALES")).toBe("")
		expect(await lookup("COTHER")).toBeUndefined()
		const stale = await ask()
		const current = await ask()
		await resetShares()
		await pick(stale)
		await pick(current, KAMAL)
		await pick(current, ASHIMA, "COTHER")
		expect(await lookup("CSALES")).toBe("")
		const prior = answers.length
		await Promise.all([pick(current), pick(current)])
		expect(answers).toHaveLength(prior + 1)
		await resetShares()
		await beforeTurn({ teamId: team, userId: ASHIMA })
		expect(await Bun.file((await lookup("CSALES"))!).text()).toBe(
			SECRET + ADMIN,
		)
		expect(await lookup("COTHER")).toBeUndefined()
		const latest = await ask()
		members.CSALES = [KAMAL, ADMIN]
		await pick(latest)
		expect(answers).toHaveLength(prior + 1)
		await beforeTurn({ teamId: team, userId: ASHIMA })
		expect(await lookup("CSALES")).toBeUndefined()
		members.CSALES.push(ASHIMA)
		await api(client, caller(ADMIN), "revoke", { kind: "key", name })
		expect(
			Object.values(
				(await shares()).people[team + "-" + ASHIMA]?.preferredKeys ??
					{},
			),
		).toHaveLength(0)
		expect(JSON.stringify(await shares())).not.toContain(SECRET)
	} finally {
		await Bun.$`rm -rf ${root}`.quiet()
	}
})

async function directKeyPicker() {
	const { client, ephemeral } = fakeClient({})
	const { actions, answers } = register(client)
	const name = "CHOICE_KEY"
	for (const publisher of [KAMAL, ADMIN]) {
		keyValue = SECRET + publisher
		expect(
			(
				await api(client, caller(publisher), "key", {
					name,
					to: "@ashima",
					note: "Research",
				})
			).status,
		).toBe(200)
		await actions.laddu_share_approve!(
			click(client, publisher, (await shares()).pending[0]!.id),
		)
		await actions.laddu_share_auto!(
			click(
				client,
				ASHIMA,
				(await shares()).offers.find(o => o.userId === ASHIMA)!.id,
			),
		)
	}
	const ask = async (threadTs = "1.1") => {
		const response = await api(
			client,
			{ ...caller(ASHIMA), threadTs },
			"choose-key",
			{ name },
		)
		expect(response.status).toBe(200)
		return ephemeral
			.at(-1)!
			.blocks[0].accessory.options.map(
				(o: { value: string }) => o.value,
			) as string[]
	}
	const pick = async (value: string) => {
		let message = ""
		await actions.laddu_choose_key!({
			...click(client, ASHIMA, "", { channel: { id: "CSALES" } }),
			respond: async ({ text }: { text: string }) => {
				message = text
			},
			action: { selected_option: { value } },
		})
		return message
	}
	answers.length = 0
	return { ask, pick, client, answers, name }
}

test("two threads can choose different keys and each resumed request keeps its version", async () => {
	const { ask, pick, answers, client, name } = await directKeyPicker()
	const first = await ask("1.1")
	const second = await ask("2.2")
	await pick(first[0]!)
	await pick(second[1]!)
	expect(answers).toHaveLength(2)
	const [a, b] = answers.map(
		answer =>
			answer.asker as {
				threadTs: string
				keyChoice: sharedFiles.KeyChoice
			},
	)
	const person = { teamId: team, userId: ASHIMA }
	const root = (await Bun.$`mktemp -d`.text()).trim()
	const resolve = async (choice?: sharedFiles.KeyChoice) => {
		const index = await sharedFile(ASHIMA, "index.json").json()
		for (const entry of index.items)
			entry.path = entry.path.replace(
				"/opt/laddu/shared",
				personDir(team, ASHIMA),
			)
		await Bun.write(root + "/index.json", JSON.stringify(index))
		const env = turnEnv("test", person, {
			channel: "CSALES",
			threadTs: "1.1",
			timezone: "UTC",
			keyChoice: choice,
		})
		expect(JSON.stringify(env)).not.toContain(SECRET)
		return (
			await keyEnv(root, root, env.LADDU_CALLER!, env.LADDU_KEY_CHOICE)
		)[name]
	}
	try {
		await Bun.write(root + "/home/.laddu/keys/" + name, "personal", {
			createPath: true,
		})
		expect(a!.threadTs).toBe("1.1")
		expect(b!.threadTs).toBe("2.2")
		await beforeTurn(person, a!.keyChoice)
		expect(await Bun.file((await resolve(a!.keyChoice))!).text()).toBe(
			SECRET + KAMAL,
		)
		expect(await Bun.file((await resolve(b!.keyChoice))!).text()).toBe(
			SECRET + ADMIN,
		)
		expect(await resolve()).toBe(await resolve(b!.keyChoice))
		const stale = { ...a!.keyChoice, version: 2 }
		await expect(beforeTurn(person, stale)).rejects.toThrow(
			SharedKeyRevoked,
		)
		await expect(resolve(stale)).rejects.toThrow()
		await api(client, caller(KAMAL), "revoke", { kind: "key", name })
		await expect(beforeTurn(person, a!.keyChoice)).rejects.toThrow(
			SharedKeyRevoked,
		)
		await expect(resolve(a!.keyChoice)).rejects.toThrow()
		const options = await ask()
		expect(options).toHaveLength(1)
		expect(options[0]).toEndWith("|default")
		expect(await pick(options[0]!)).toContain("cleared")
		expect(await resolve()).toBeUndefined()
		expect(answers).toHaveLength(2)
	} finally {
		await Bun.$`rm -rf ${root}`.quiet()
	}
})

test("a failed picker replacement leaves the prior card usable", async () => {
	const { ask, pick, answers, client, name } = await directKeyPicker()
	const first = await ask()
	const failure = spyOn(client.chat, "postEphemeral").mockRejectedValueOnce(
		new Error("Slack rejected replacement"),
	)
	try {
		expect(
			(await api(client, caller(ASHIMA), "choose-key", { name })).status,
		).toBe(502)
	} finally {
		failure.mockRestore()
	}
	await pick(first[0]!)
	expect(answers).toHaveLength(1)
})

test.each([true, false])(
	"failed key materialisation closes the card without resuming, including cleanup failure %s",
	async cleanupFails => {
		const { ask, pick, answers } = await directKeyPicker()
		const [first] = await ask()
		const fail = spyOn(sharedFiles, "materialise").mockRejectedValueOnce(
			new Error("disk full"),
		)
		const cleanup = cleanupFails
			? spyOn(sharedFiles, "unmountChannels").mockRejectedValueOnce(
					new Error("busy"),
				)
			: undefined
		try {
			const text = await pick(first!)
			expect(text).toContain("saved")
			expect(text).toContain("didn’t resume")
			expect(text).toContain("again")
			expect(answers).toHaveLength(0)
		} finally {
			fail.mockRestore()
			cleanup?.mockRestore()
		}
	},
)

test("a failed key preference write is reported and later writes still work", async () => {
	const { ask, pick } = await directKeyPicker()
	const first = await ask()
	const write = spyOn(files, "writeJsonPrivate").mockRejectedValue(
		new Error("disk full"),
	)
	try {
		expect(await pick(first[0]!)).toContain("temporary")
	} finally {
		write.mockRestore()
	}
	const next = await ask()
	expect(await pick(next[1]!)).toContain("saved")
	await resetShares()
	expect(
		(await shares()).people[team + "-" + ASHIMA]?.preferredKeys?.[
			"CSALES|CHOICE_KEY"
		],
	).toBe(next[1]!.split("|")[1]!)
})
