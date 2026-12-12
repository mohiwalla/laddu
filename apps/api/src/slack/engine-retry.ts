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
	codex: (config: BotConfig, person: Person) => codexAccount(config, person),
	claude: (config: BotConfig, person: Person) =>
		claudeAccount(config, person),
	agy: (config: BotConfig, person: Person) => agyAccount(config, person),
}
const ENGINES: Engine[] = ["codex", "claude", "agy"]
const TTL_MS = 15 * 60_000

type Request = {
	key: string
	trigger: Trigger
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
	if (isCurrentRetryRequest(request) && !request.offer)
		latest.delete(request.key)
}

export async function engineAvailable(
	config: BotConfig,
	person: Person,
	engine: Engine,
): Promise<boolean> {
	return (
		!usagePause(person, engine) &&
		Boolean(await connected[engine](config, person).catch(() => null))
	)
}

/** Private to the requester, in the conversation where the original message was handled. */
export async function offerEngineRetry(
	client: App["client"],
	config: BotConfig,
	request: Request,
	failedEngine: BotConfig["agent"],
	failureMessage: string,
	sourceVersion: string,
) {
	if (!isCurrentRetryRequest(request) || failedEngine === "opencode") return
	const { trigger } = request
	const engines = (
		await Promise.all(
			ENGINES.filter(engine => engine !== failedEngine).map(
				async engine =>
					(await engineAvailable(config, trigger, engine))
						? engine
						: null,
			),
		)
	).filter(engine => engine !== null)
	if (!engines.length || !isCurrentRetryRequest(request)) return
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
				// Consume before awaiting anything, including the account recheck.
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
					finishEngineRetryRequest(request)
				}
			},
		)
}
