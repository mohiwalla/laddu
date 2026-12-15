import type { App } from "@slack/bolt"
import type { BotConfig } from "../config"
import type { Trigger } from "./context"

type Guess = { emoji: "wave" | "heart"; score: number }
type Outcome = {
	emoji?: string
	work?: boolean
	interrupted?: boolean
	ref?: string
}

async function post(socket: string, path: string, body: unknown) {
	const response = await fetch("http://localhost/" + path, {
		unix: socket,
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(500),
	})
	if (!response.ok) throw new Error("Laya unavailable")
	return response.json()
}

export async function predict(
	socket: string,
	text: string,
	fresh: boolean,
): Promise<Guess> {
	const guess = (await post(socket, "predict", { text, fresh })) as Guess
	if (
		!["wave", "heart"].includes(guess?.emoji) ||
		!Number.isFinite(guess.score) ||
		guess.score < 0 ||
		guess.score > 1
	)
		throw new Error("Invalid prediction")
	return guess
}

// Compare against the actual turn later without copying its message or Slack IDs.
export async function observe(socket: string, sample: object) {
	await post(socket, "observe", sample)
}

export function alreadyReacted(error: unknown) {
	return (
		(error as { data?: { error?: string } } | null)?.data?.error ===
		"already_reacted"
	)
}

/** Runs alongside the agent. No caller waits for a prediction, logging or cleanup. */
export function startEarlyReaction(
	client: App["client"],
	config: BotConfig,
	trigger: Trigger,
	fresh: boolean,
	signal?: AbortSignal,
) {
	const socket = config.layaSocket
	const text = trigger.text?.trim()
	if (
		!socket?.startsWith("/") ||
		!trigger.isDm ||
		!text ||
		text.length > 96 ||
		text.split(/\s+/).length > 12 ||
		/[<>\r\n]/.test(text)
	)
		return
	const visible = config.layaEarly && fresh && /^[\p{L}]+[.!]*$/u.test(text)
	const start = performance.now()
	const elapsed = () => Math.round(performance.now() - start)
	let final: Outcome | undefined
	let sending: { name: string; added: Promise<boolean> } | undefined
	let delivery = "shadow"
	let shownMs: number | undefined
	const target = { channel: trigger.channel, timestamp: trigger.ts }
	const pending = predict(socket, text, fresh)
		.then(async guess => {
			const modelMs = elapsed()
			const prediction = guess.score >= 0.9 ? guess.emoji : "agent"
			if (
				visible &&
				guess.score >= 0.95 &&
				!final &&
				!signal?.aborted &&
				modelMs <= 250 &&
				guess.emoji !== config.triggerEmoji
			) {
				const name = guess.emoji
				const added = client.reactions.add({ ...target, name }).then(
					() => {
						shownMs = elapsed()
						delivery = "added"
						return true
					},
					error => {
						delivery = alreadyReacted(error) ? "existing" : "failed"
						return alreadyReacted(error)
					},
				)
				sending = { name, added }
				await added
			}
			return { prediction, score: guess.score, modelMs }
		})
		.catch(() => undefined)
	return {
		// Once sealed, even a late model result cannot put an emoji on a finished turn.
		finish(outcome: Outcome, noActions?: Promise<boolean>) {
			if (final) return
			final = outcome
			const agentMs = elapsed()
			void pending
				.then(async guess => {
					if (!guess) return
					if (
						sending &&
						delivery === "added" &&
						sending.name !== outcome.emoji
					) {
						try {
							await client.reactions.remove({
								...target,
								name: sending.name,
							})
							delivery = "removed"
						} catch {
							delivery = "remove_failed"
							console.warn(
								"[laya] couldn't remove a provisional reaction",
							)
						}
					}
					const work =
						outcome.work || (noActions ? !(await noActions) : false)
					await observe(socket, {
						...guess,
						...outcome,
						work,
						agentMs,
						fresh,
						delivery,
						shownMs,
					})
				})
				.catch(() =>
					console.warn("[laya] couldn't record the comparison"),
				)
			// Only join an identical Slack write already in progress. A failed add
			// still gets the normal agent reaction and fallback.
			return sending && sending.name === outcome.emoji
				? Promise.race([
						sending.added,
						Bun.sleep(1000).then(() => false),
					])
				: undefined
		},
	}
}
