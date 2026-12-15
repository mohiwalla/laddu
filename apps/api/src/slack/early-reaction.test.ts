import { expect, mock, spyOn, test } from "bun:test"
import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import * as early from "./early-reaction"

const config = {
	layaSocket: "/unused",
	layaEarly: true,
	triggerEmoji: "robot_face",
} as BotConfig
const dm = {
	isDm: true,
	teamId: "T",
	userId: "U",
	channel: "D",
	ts: "1",
	text: "Yo!",
}

function setup() {
	const sent = Promise.withResolvers<void>()
	const logged = Promise.withResolvers<object>()
	const add = mock(async () => {
		sent.resolve()
		return { ok: true }
	})
	const remove = mock(async () => ({ ok: true }))
	const client = { reactions: { add, remove } } as unknown as App["client"]
	const predict = spyOn(early, "predict").mockResolvedValue({
		emoji: "wave",
		score: 0.98,
	})
	const observe = spyOn(early, "observe").mockImplementation(
		async (_socket, data) => logged.resolve(data),
	)
	return {
		client,
		add,
		remove,
		predict,
		sent: sent.promise,
		logged: logged.promise,
		[Symbol.dispose]() {
			predict.mockRestore()
			observe.mockRestore()
		},
	}
}

test("the agent can confirm the same reaction without a second add", async () => {
	using f = setup()
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	await f.sent
	expect(await trial.finish({ emoji: "wave" })).toBe(true)
	expect(await f.logged).toMatchObject({
		prediction: "wave",
		emoji: "wave",
		delivery: "added",
	})
	expect(f.add).toHaveBeenCalledTimes(1)
	expect(f.remove).not.toHaveBeenCalled()
})
test("a late Slack add is undone even when the agent finishes first", async () => {
	using f = setup()
	const ack = Promise.withResolvers<{ ok: boolean }>()
	f.add.mockImplementation(async () => ack.promise)
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	await Bun.sleep(0)
	expect(f.add).toHaveBeenCalledTimes(1)
	trial.finish({ emoji: "heart" })
	ack.resolve({ ok: true })
	expect(await f.logged).toMatchObject({ delivery: "removed" })
	expect(f.remove).toHaveBeenCalledTimes(1)
})
test("a late prediction is evaluated without posting to Slack", async () => {
	using f = setup()
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	trial.finish({ work: true })
	expect(await f.logged).toMatchObject({
		prediction: "wave",
		delivery: "shadow",
		work: true,
	})
	expect(f.add).not.toHaveBeenCalled()
})
test("a failed early add leaves the normal reaction path available", async () => {
	using f = setup()
	f.add.mockRejectedValue(new Error("offline"))
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	await Bun.sleep(0)
	expect(await trial.finish({ emoji: "wave" })).toBe(false)
	expect(await f.logged).toMatchObject({ delivery: "failed" })
})
test("an existing reaction is never removed on disagreement", async () => {
	using f = setup()
	f.add.mockRejectedValue({ data: { error: "already_reacted" } })
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	await Bun.sleep(0)
	trial.finish({})
	expect(await f.logged).toMatchObject({ delivery: "existing" })
	expect(f.remove).not.toHaveBeenCalled()
})
test("groups, unconfigured instances, links and long messages never enter the predictor", () => {
	using f = setup()
	for (const input of [
		{ isDm: false },
		{ text: "<https://example.com>" },
		{ text: "a".repeat(97) },
	]) {
		expect(
			early.startEarlyReaction(
				f.client,
				config,
				{ ...dm, ...input },
				true,
			),
		).toBeUndefined()
	}
	expect(
		early.startEarlyReaction(
			f.client,
			{ ...config, layaSocket: "" },
			dm,
			true,
		),
	).toBeUndefined()
	expect(f.predict).not.toHaveBeenCalled()
})
test.each([
	"shadow",
	"thread",
	"multiword",
	"question",
	"below cutoff",
	"trigger",
])("no speculative add for %s", async kind => {
	using f = setup()
	if (kind === "below cutoff")
		f.predict.mockResolvedValue({ score: 0.92, emoji: "heart" })
	const trial = early.startEarlyReaction(
		f.client,
		{
			...config,
			layaEarly: kind !== "shadow",
			triggerEmoji: kind === "trigger" ? "wave" : "robot_face",
		},
		{
			...dm,
			text:
				kind === "multiword"
					? "thanks, ship it"
					: kind === "question"
						? "hi?"
						: "Yo!",
		},
		kind !== "thread",
	)!
	await Bun.sleep(0)
	trial.finish({ work: true })
	expect(await f.logged).toMatchObject({ delivery: "shadow" })
	expect(f.add).not.toHaveBeenCalled()
})
test("missing predictor cannot prevent the turn completing", async () => {
	using f = setup()
	f.predict.mockRejectedValue(new Error("offline"))
	const trial = early.startEarlyReaction(f.client, config, dm, true)!
	expect(trial.finish({ emoji: "wave" })).toBeUndefined()
	await Bun.sleep(0)
	expect(f.add).not.toHaveBeenCalled()
})
