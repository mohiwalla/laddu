import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import { paths } from "../config"
import { readJson, writeJsonPrivate } from "../files"
import * as tools from "../agent/tools"
import * as home from "./home"
import {
	clearKeys,
	loadKeys,
	registerKeys,
	requestKey,
	resetKeysCache,
} from "./keys"

const asker = { teamId: "T1", userId: "U1", channel: "C1", threadTs: "1.1" }
const dmAsker = { teamId: "T1", userId: "U1", channel: "D1", threadTs: "2.1" }
const pendingKeysFile = `${paths.dataDir}/pending-keys.json`

function fakeClient() {
	const posted: Record<string, unknown>[] = []
	const ephemeral: Record<string, unknown>[] = []
	const updated: Record<string, unknown>[] = []
	const views: Record<string, unknown>[] = []
	const client = {
		chat: {
			postMessage: async (args: Record<string, unknown>) => {
				posted.push(args)
				return { ts: `9.${posted.length}` }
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
				return {}
			},
		},
	} as unknown as App["client"]
	return { client, posted, ephemeral, updated, views }
}

function register() {
	const added: { request: unknown; message: string }[] = []
	const actions: Record<string, (args: unknown) => Promise<void>> = {}
	const views: Record<string, (args: unknown) => Promise<void>> = {}
	registerKeys(
		{
			action: (id: string, handler: (args: unknown) => Promise<void>) => {
				actions[id] = handler
			},
			view: (id: string, handler: (args: unknown) => Promise<void>) => {
				views[id] = handler
			},
		} as unknown as App,
		{ config: {} as BotConfig, isAllowed: () => true },
		(request, message) => added.push({ request, message }),
	)
	return {
		added,
		clickAdd: (args: unknown) => actions.laddu_key_add!(args),
		submitSave: (args: unknown) => views.laddu_key_save!(args),
	}
}

afterEach(async () => {
	await clearKeys()
})

test("key request persists metadata on disk and survives simulated restarts across click and save", async () => {
	const { client, ephemeral, views } = fakeClient()
	const runToolSpy = spyOn(tools, "runTool").mockResolvedValue("")
	const refreshSpy = spyOn(home, "refreshHome").mockResolvedValue(undefined)
	const fetchCalls: { url: string; body: string }[] = []
	const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				fetchCalls.push({
					url: String(input),
					body: String(init?.body ?? ""),
				})
				return new Response("ok")
			},
			{ preconnect: globalThis.fetch.preconnect },
		),
	)
	try {
		await requestKey(client, asker, {
			name: "GITHUB_TOKEN",
			note: "Open PRs",
		})
		const buttonValue = (
			(ephemeral[0]!.blocks as Record<string, unknown>[])[1] as {
				elements: { value: string }[]
			}
		).elements[0]!.value

		// Verify metadata persisted to disk without any secret value.
		const savedBefore =
			await readJson<Record<string, unknown>[]>(pendingKeysFile)
		expect(savedBefore).toHaveLength(1)
		expect(savedBefore![0]).toMatchObject({
			id: buttonValue,
			teamId: asker.teamId,
			userId: asker.userId,
			channel: asker.channel,
			threadTs: asker.threadTs,
			name: "GITHUB_TOKEN",
			note: "Open PRs",
			ephemeral: true,
		})

		// Simulate a bot restart before the user clicks the button.
		resetKeysCache()
		const { added, clickAdd, submitSave } = register()
		await clickAdd({
			ack: mock(async () => {}),
			body: {
				type: "block_actions",
				user: { id: asker.userId },
				channel: { id: asker.channel },
				trigger_id: "trig-1",
				response_url: "https://hooks.slack.test/resp-1",
			},
			action: { value: buttonValue },
			client,
		})
		expect(views).toHaveLength(1)
		expect(
			(views[0]!.view as { private_metadata: string }).private_metadata,
		).toBe(buttonValue)

		// Simulate another restart while the modal is open: responseUrl should survive too.
		resetKeysCache()
		await submitSave({
			ack: mock(async () => {}),
			body: { user: { id: asker.userId } },
			view: {
				private_metadata: buttonValue,
				state: {
					values: {
						secret: { value: { value: "ghp_supersecret" } },
					},
				},
			},
			client,
		})

		expect(runToolSpy).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				teamId: asker.teamId,
				userId: asker.userId,
			}),
			[
				"connections",
				"key",
				"save",
				"GITHUB_TOKEN",
				"--note",
				"Open PRs",
			],
			"ghp_supersecret",
		)
		expect(fetchCalls).toHaveLength(1)
		expect(fetchCalls[0]!.url).toBe("https://hooks.slack.test/resp-1")
		expect(fetchCalls[0]!.body).toContain("GITHUB_TOKEN")
		expect(added).toHaveLength(1)
		expect(added[0]!.message).toContain("GITHUB_TOKEN")

		// Removed from disk once saved, and the secret value was never written there.
		const savedAfter = await readJson<unknown[]>(pendingKeysFile)
		expect(savedAfter).toEqual([])
		expect(await Bun.file(pendingKeysFile).text()).not.toContain(
			"ghp_supersecret",
		)
	} finally {
		runToolSpy.mockRestore()
		refreshSpy.mockRestore()
		fetchSpy.mockRestore()
	}
})

test("failed key save restores the persisted request on disk for retry", async () => {
	const { client, posted } = fakeClient()
	const runToolSpy = spyOn(tools, "runTool").mockRejectedValueOnce(
		new Error("container offline"),
	)
	try {
		await requestKey(client, dmAsker, {
			name: "API_KEY",
			note: "External API",
		})
		const buttonValue = (
			(posted[0]!.blocks as Record<string, unknown>[])[1] as {
				elements: { value: string }[]
			}
		).elements[0]!.value

		resetKeysCache()
		const { submitSave } = register()
		await submitSave({
			ack: mock(async () => {}),
			body: { user: { id: dmAsker.userId } },
			view: {
				private_metadata: buttonValue,
				state: {
					values: { secret: { value: { value: "secret-123" } } },
				},
			},
			client,
		})

		const saved = await readJson<{ id: string }[]>(pendingKeysFile)
		expect(saved?.map(entry => entry.id)).toEqual([buttonValue])
	} finally {
		runToolSpy.mockRestore()
	}
})

test("expired key requests are pruned on load and rejected when clicked", async () => {
	const { client, ephemeral } = fakeClient()
	await writeJsonPrivate(pendingKeysFile, [
		{
			...asker,
			id: "expired-key-1",
			name: "OLD_KEY",
			note: "Expired",
			ts: "1.2",
			ephemeral: true,
			askedAt: Date.now() - 25 * 3600_000,
		},
	])
	resetKeysCache()
	const { clickAdd } = register()
	await loadKeys()
	expect(await readJson<unknown[]>(pendingKeysFile)).toEqual([])

	await clickAdd({
		ack: mock(async () => {}),
		body: {
			type: "block_actions",
			user: { id: asker.userId },
			channel: { id: asker.channel },
			trigger_id: "trig-expired",
		},
		action: { value: "expired-key-1" },
		client,
	})
	expect(ephemeral).toHaveLength(1)
	expect(ephemeral[0]!.text).toContain("This isn't open any more.")
})
