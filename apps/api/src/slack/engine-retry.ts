import type { App } from "@slack/bolt"
import { codexAccount } from "../agent/account"
import { agyAccount } from "../agent/agy"
import { claudeAccount } from "../agent/claude"
import { usagePause } from "../agent/errors"
import type { BotConfig } from "../config"
import type { Trigger } from "./context"
import { noticeMessage } from "./system"

const ACCOUNT_NAMES = {
	codex: "ChatGPT",
	claude: "Claude",
	agy: "Antigravity",
}
type Engine = keyof typeof ACCOUNT_NAMES
type Person = Pick<Trigger, "teamId" | "userId">

const connected = {
	codex: (config: BotConfig, person: Person, signal: AbortSignal) =>
		codexAccount(config, person, signal),
	claude: (config: BotConfig, person: Person, signal: AbortSignal) =>
		claudeAccount(config, person, signal),
	agy: (config: BotConfig, person: Person, signal: AbortSignal) =>
		agyAccount(config, person, signal),
}
const ENGINES: Engine[] = ["codex", "claude", "agy"]
const TTL_MS = 15 * 60_000

type Request = {
	key: string
	trigger: Trigger
	claimed?: boolean
	offer?: {
		id: string
		engines: Engine[]
		sourceVersion: string
		expiresAt: number
	}
}

export type EngineRetry = {
	request: Request
	engine: Engine
	sourceVersion: string
	explain: (text: string) => Promise<void>
}

const latest = new Map<string, Request>()

function prune() {
	const now = Date.now()
	for (const [key, { offer }] of latest)
		if (offer && offer.expiresAt <= now) latest.delete(key)
}

/** A newer request or Stop invalidates the card, including while a click is being checked. */
export function beginEngineRetryRequest(key: string, trigger: Trigger) {
	prune()
	const request: Request = { key, trigger }
	latest.set(key, request)
	return request
}

export function cancelEngineRetry(key: string): boolean {
	const hasOffer = latest.get(key)?.offer !== undefined
	latest.delete(key)
	return hasOffer
}

export const isCurrentRetryRequest = (request: Request) =>
	latest.get(request.key) === request

export function finishEngineRetryRequest(request: Request) {
	if (isCurrentRetryRequest(request) && !request.offer && !request.claimed)
		latest.delete(request.key)
}

export async function engineAvailable(
	config: BotConfig,
	person: Person,
	engine: Engine,
	stop: AbortSignal,
): Promise<boolean> {
	if (stop.aborted || usagePause(person, engine)) return false
	const signal = AbortSignal.any([stop, AbortSignal.timeout(4000)])
	const aborted = Promise.withResolvers<boolean>()
	const cancel = () => aborted.resolve(false)
	signal.addEventListener("abort", cancel, { once: true })
	try {
		return await Promise.race([
			connected[engine](config, person, signal).then(Boolean),
			aborted.promise,
		])
	} catch {
		return false
	} finally {
		signal.removeEventListener("abort", cancel)
	}
}

/** Private to the requester, in the conversation where the original message was handled. */
export async function offerEngineRetry(
	client: App["client"],
	config: BotConfig,
	request: Request,
	failedEngine: BotConfig["agent"],
	failureMessage: string,
	sourceVersion: string,
	signal: AbortSignal,
) {
	if (!isCurrentRetryRequest(request) || failedEngine === "opencode") return
	const { trigger } = request
	const engines = (
		await Promise.all(
			ENGINES.filter(engine => engine !== failedEngine).map(
				async engine =>
					(await engineAvailable(config, trigger, engine, signal))
						? engine
						: null,
			),
		)
	).filter(engine => engine !== null)
	if (signal.aborted || !engines.length || !isCurrentRetryRequest(request))
		return
	const id = crypto.randomUUID()
	request.offer = {
		id,
		engines,
		sourceVersion,
		expiresAt: Date.now() + TTL_MS,
	}
	const message = noticeMessage({
		title: "Retry this message",
		text: failureMessage,
		footer: "This retries the original message once and keeps your default engine. The buttons expire in 15 minutes.",
		buttons: engines.map(engine => ({
			action: `retry_engine_${engine}`,
			label: `Retry with ${ACCOUNT_NAMES[engine]}`,
			value: id,
		})),
	})
	const target = {
		channel: trigger.channel,
		thread_ts: trigger.threadTs ?? trigger.ts,
		...message,
	}
	try {
		if (trigger.isDm) await client.chat.postMessage(target)
		else
			await client.chat.postEphemeral({ ...target, user: trigger.userId })
	} catch (error) {
		request.offer = undefined
		throw error
	}
}

export function registerEngineRetry(
	app: App,
	isAllowed: (id: string) => boolean,
	run: (client: App["client"], retry: EngineRetry) => Promise<void>,
) {
	for (const engine of ENGINES)
		app.action(
			`retry_engine_${engine}`,
			async ({ ack, action, body, client, respond }) => {
				await ack()
				if (
					body.type !== "block_actions" ||
					!("value" in action) ||
					!isAllowed(body.user.id)
				)
					return
				prune()
				const request = [...latest.values()].find(
					candidate => candidate.offer?.id === action.value,
				)
				const offer = request?.offer
				const teamId = body.team?.id ?? body.user.team_id
				const channel = body.channel?.id ?? body.container?.channel_id
				if (
					!request ||
					!offer ||
					request.trigger.teamId !== teamId ||
					request.trigger.userId !== body.user.id ||
					request.trigger.channel !== channel ||
					!offer.engines.includes(engine)
				)
					return
				// The original handler may still be finishing while this retry queues.
				request.claimed = true
				request.offer = undefined
				const replace = async (text: string) => {
					await respond({
						replace_original: true,
						text,
						blocks: [],
					}).catch(() => {})
				}
				const requested = replace(
					`Retry requested with ${ACCOUNT_NAMES[engine]}.`,
				)
				try {
					await run(client, {
						request,
						engine,
						sourceVersion: offer.sourceVersion,
						explain: async text => {
							await requested
							await replace(text)
						},
					})
				} finally {
					request.claimed = false
					finishEngineRetryRequest(request)
				}
			},
		)
}
