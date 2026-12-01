/**
 * Runs Codex turns on each person's own ChatGPT plan. Everyone signs in with their own account
 * (account.ts), and the login stays in their container, in Codex's own `auth.json`: Codex calls
 * the model and refreshes the login itself, so all of Codex works, sub-agents included.
 *
 * Each turn starts a `codex app-server` in the person's container (scripts/codex-docker.sh stands
 * in for the codex binary); unlike `codex exec` it takes more input mid-turn (steering) and stops
 * a turn cleanly (app-server.ts).
 */
import type { Attribution } from "../attribution"
import type { BotConfig } from "../config"
import {
	CODEX_DOCKER_WRAPPER,
	CONTAINER_WORKDIR,
	ensureContainer,
	stopRun,
} from "./containers"
import { AppServer, asThreadItem } from "./app-server"
import { CodexLimitError, NotSignedInError } from "./errors"
import { stepTracker } from "./steps"
import { runTool } from "./tools"
import {
	childEnv,
	collectOutbox,
	containerWorkspace,
	loadMemory,
	memoryNote,
	newTurnId,
	outboxNote,
	saveAttachments,
	turnEnv as makeTurnEnv,
	type ModelOption,
	type TurnFile,
	type TurnOptions,
	type TurnResult,
	type TurnUser,
} from "./turn"

/** Config overrides as `-c key=value` arguments (values in TOML), nested keys dotted. */
function configArgs(config: Record<string, unknown>, prefix = ""): string[] {
	const toml = (value: unknown): string =>
		Array.isArray(value)
			? `[${value.map(toml).join(", ")}]`
			: typeof value === "string"
				? JSON.stringify(value)
				: String(value)
	return Object.entries(config).flatMap(([key, value]) => {
		if (value === undefined) return []
		const path = prefix ? `${prefix}.${key}` : key
		return value !== null &&
			typeof value === "object" &&
			!Array.isArray(value)
			? configArgs(value as Record<string, unknown>, path)
			: ["-c", `${path}=${toml(value)}`]
	})
}

/**
 * A Codex app-server in this person's container, initialized. `env` is the turn's (turnEnv());
 * its LADDU_TURN names the process, so stopRun() ends exactly this one.
 */
export async function openCodex(
	config: BotConfig,
	user: TurnUser,
	env: Record<string, string>,
	overrides: Record<string, unknown> = {},
): Promise<{ server: AppServer; container: string }> {
	const container = await ensureContainer(config, user.teamId, user.userId)
	const server = new AppServer(
		[CODEX_DOCKER_WRAPPER, "app-server", ...configArgs(overrides)],
		childEnv({ LADDU_CONTAINER: container, ...env }),
	)
	try {
		await Promise.race([
			server.request("initialize", {
				clientInfo: {
					name: "codex_sdk_ts",
					title: "laddu",
					version: "1",
				},
				capabilities: null,
			}),
			Bun.sleep(30_000).then(() => {
				throw new Error("Codex didn't start in time")
			}),
		])
		server.notify("initialized")
	} catch (error) {
		server.close()
		throw error
	}
	return { server, container }
}

/** A short-lived app-server for one question (models, account), closed after. */
export async function askCodex<T>(
	config: BotConfig,
	user: TurnUser,
	ask: (server: AppServer) => Promise<T>,
): Promise<T> {
	const { server } = await openCodex(config, user, {
		LADDU_TURN: `ask-${crypto.randomUUID().slice(0, 8)}`,
	})
	try {
		return await Promise.race([
			ask(server),
			Bun.sleep(20_000).then(() => {
				throw new Error("Codex didn't answer in time")
			}),
		])
	} finally {
		server.close()
	}
}

const MODELS_MS = 6 * 3600_000
const models = new Map<string, { list: Promise<ModelOption[]>; at: number }>()
const resolvedModels = new Map<string, ModelOption[]>()

/**
 * The models Codex offers this person, as `model/list` reports them for their plan (Codex
 * fetches the live list once they're signed in), cached for a few hours. Empty if it can't be read.
 */
export function listCodexModels(
	config: BotConfig,
	user: TurnUser,
): Promise<ModelOption[]> {
	const key = `${user.teamId}-${user.userId}`
	const cached = models.get(key)
	if (cached && Date.now() - cached.at < MODELS_MS) return cached.list
	const list = askCodex(config, user, async server => {
		const listed = await server.request<{
			data: Record<string, unknown>[]
		}>("model/list", {})
		const parsed = listed.data
			.filter(model => !model.hidden)
			.map(model => ({
				id: String(model.model ?? model.id),
				name: String(model.displayName ?? model.id),
				description: String(model.description ?? ""),
				efforts: (
					(model.supportedReasoningEfforts as {
						reasoningEffort: string
						description: string
					}[]) ?? []
				).map(effort => ({
					id: effort.reasoningEffort,
					description: effort.description,
				})),
				defaultEffort: String(model.defaultReasoningEffort ?? "medium"),
				fast: ((model.serviceTiers as unknown[]) ?? []).length > 0,
				images: true,
				...(model.isDefault ? { isDefault: true } : {}),
			}))
		resolvedModels.set(key, parsed)
		return parsed
	}).catch(error => {
		console.warn("[codex] couldn't list models:", error)
		models.delete(key)
		return []
	})
	models.set(key, { list, at: Date.now() })
	return list
}

/** Forgets their model list (after they sign in or out, the plan's list may differ). */
export const forgetCodexModels = (user: TurnUser) => {
	const key = `${user.teamId}-${user.userId}`
	models.delete(key)
	resolvedModels.delete(key)
}

/** Codex v2 `TurnError` shape carried by `error` and `turn/completed` notifications. */
export type CodexErrorPayload = {
	message?: string | null
	codexErrorInfo?: unknown
	additionalDetails?: string | null
}

function codexErrorTag(info: unknown): {
	kind?: string
	httpStatusCode?: number
} {
	if (typeof info === "string") return { kind: info }
	if (!info || typeof info !== "object") return {}
	for (const [kind, value] of Object.entries(
		info as Record<string, unknown>,
	)) {
		const status =
			value &&
			typeof value === "object" &&
			typeof (value as { httpStatusCode?: unknown }).httpStatusCode ===
				"number"
				? (value as { httpStatusCode: number }).httpStatusCode
				: undefined
		return { kind, httpStatusCode: status }
	}
	return {}
}

/** Combines Codex's `message` and `additionalDetails` without repeating identical text. */
export function codexErrorText(
	error: CodexErrorPayload | null | undefined,
): string | null {
	const message = error?.message?.trim() || ""
	const details = error?.additionalDetails?.trim() || ""
	if (!message && !details) return null
	if (!details) return message
	if (!message) return details
	if (message.includes(details)) return message
	if (details.includes(message)) return details
	return `${message}: ${details}`
}

/** True when a Codex error is a hard plan usage limit (not a transient rate limit). */
export function isCodexUsageLimit(
	error: CodexErrorPayload | null | undefined,
): boolean {
	const { kind } = codexErrorTag(error?.codexErrorInfo)
	if (kind === "usageLimitExceeded") return true
	const text = codexErrorText(error)
	return !!text && /usage limit/i.test(text)
}

/** Plain-language Slack step notice for a Codex `error` notification with `willRetry: true`. */
export function codexRetryNotice(error: CodexErrorPayload | null | undefined): {
	title: string
	details?: string
} {
	const message = error?.message?.trim() || ""
	const additional = error?.additionalDetails?.trim() || ""
	const combined = [message, additional].filter(Boolean).join(" ")
	const { kind, httpStatusCode } = codexErrorTag(error?.codexErrorInfo)
	const statusMatch = combined.match(/\b(429|5\d\d)\b/)?.[1]
	const httpStatus =
		httpStatusCode ?? (statusMatch ? Number(statusMatch) : undefined)
	const attempt = message.match(/\b(\d+\/\d+)\b/)?.[1]

	let reason: string
	if (
		kind === "rateLimitExceeded" ||
		httpStatus === 429 ||
		/\b429\b|too many requests|rate[_ ]?limit/i.test(combined)
	) {
		reason =
			httpStatus === 429 || /\b429\b/.test(combined)
				? "Rate limited (429)"
				: "Rate limited"
	} else if (
		kind === "serverOverloaded" ||
		httpStatus === 503 ||
		httpStatus === 529 ||
		/overloaded/i.test(combined)
	) {
		reason = "Model overloaded"
	} else if (
		kind === "internalServerError" ||
		(httpStatus !== undefined && httpStatus >= 500)
	) {
		reason = httpStatus
			? `Model server error (${httpStatus})`
			: "Model server error"
	} else if (
		kind === "httpConnectionFailed" ||
		kind === "responseStreamConnectionFailed" ||
		kind === "responseStreamDisconnected" ||
		kind === "responseTooManyFailedAttempts" ||
		/stream disconnected|connection failed|reconnecting/i.test(combined)
	) {
		reason = httpStatus
			? `Connection interrupted (${httpStatus})`
			: "Connection interrupted"
	} else {
		const first = message
			.split("\n")[0]
			?.replace(/\.{3,}$/, "")
			.trim()
		reason = first || "Temporary model error"
	}

	const title = `${reason} — retrying${attempt ? ` ${attempt}` : ""}`
	const details =
		additional ||
		(message && !/^reconnecting\b/i.test(message) ? message : undefined)
	return details ? { title, details } : { title }
}

/** Whether a Codex thread's reported `serviceTier` is fast mode ("priority" or "fast"). */
export function codexFastTier(
	serviceTier: string | null | undefined,
	fallback: boolean,
): boolean {
	if (serviceTier == null) return fallback
	return serviceTier === "fast" || serviceTier === "priority"
}

export async function runCodexTurn(options: TurnOptions): Promise<TurnResult> {
	options.signal?.throwIfAborted()
	const { config, input, slack } = options
	const track = stepTracker(
		step => options.onStep?.(step),
		todos => options.onTodos?.(todos),
	)

	const turnId = newTurnId()
	const { server, container } = await openCodex(
		config,
		options.user,
		makeTurnEnv(turnId, options.user, slack),
		{
			...(config.fast ? { service_tier: "fast" } : {}),
			model_reasoning_effort: config.reasoningEffort,
			// Nobody is around to approve commands mid-turn.
			approval_policy: "never",
		},
	)
	// Closing the app-server only ends `docker exec` on the host; the run inside needs ending too.
	const stop = () => stopRun(container, turnId)
	let workspace: Awaited<ReturnType<typeof containerWorkspace>>
	try {
		const account = await server.request<{ account: unknown }>(
			"account/read",
			{},
		)
		if (!account.account) throw new NotSignedInError()
		workspace = await containerWorkspace(container, turnId)
		options.signal?.throwIfAborted()
	} catch (error) {
		server.close()
		await stop()
		throw error
	}
	const { saveFile, outbox, listOutbox } = workspace

	// The CLI reads image paths itself, so files must exist where it runs (inside the container).
	const attach = async (files: TurnFile[]) => {
		const { note, images } = await saveAttachments(files, saveFile, true)
		return {
			note,
			images: images.map(({ path }) => ({ type: "localImage", path })),
		}
	}
	const text = (value: string) => ({
		type: "text",
		text: value,
		text_elements: [],
	})

	let threadId = options.threadId ?? null
	let activeTurn: string | null = null
	let finished = false
	let activeRetry: { id: string; title: string } | null = null
	let retrySequence = 0
	const clearRetry = () => {
		if (!activeRetry) return
		options.onStep?.({
			id: activeRetry.id,
			title: activeRetry.title,
			status: "complete",
			notice: true,
		})
		activeRetry = null
	}
	// Stopping: ask Codex to end the turn (it reports it as interrupted), then end the process.
	let stopping: Promise<void> | undefined
	const onAbort = () => {
		stopping = (async () => {
			if (threadId && activeTurn)
				await Promise.race([
					server.request("turn/interrupt", {
						threadId,
						turnId: activeTurn,
					}),
					Bun.sleep(3000),
				]).catch(() => {})
			server.close()
			await stop()
		})().catch(() => {})
	}
	options.signal?.addEventListener("abort", onAbort, { once: true })
	try {
		const threadParams = {
			// Unset: Codex's default model for their plan.
			...(config.model ? { model: config.model } : {}),
			cwd: CONTAINER_WORKDIR,
			// The container is the boundary (network is set on the container), so no nested sandbox.
			sandbox: "danger-full-access",
			approvalPolicy: "never",
		}
		const opened = await server.request<{
			thread: { id: string }
			model?: string
			reasoningEffort?: string | null
			serviceTier?: string | null
		}>(
			options.threadId ? "thread/resume" : "thread/start",
			options.threadId
				? {
						threadId: options.threadId,
						...threadParams,
						excludeTurns: true,
					}
				: threadParams,
		)
		threadId = opened.thread.id
		const modelId = opened.model || config.model || undefined
		const known = modelId
			? resolvedModels
					.get(`${options.user.teamId}-${options.user.userId}`)
					?.find(entry => entry.id === modelId)
			: undefined
		const attribution: Attribution = {
			agent: "codex",
			model: modelId,
			modelName: known?.name,
			effort:
				opened.reasoningEffort ?? (config.reasoningEffort || undefined),
			fast: codexFastTier(opened.serviceTier, config.fast),
		}
		options.onAttribution?.(attribution)
		options.signal?.throwIfAborted()

		// Loaded once per Codex thread, like a system prompt; resumed threads already have it.
		const memory = options.threadId
			? null
			: await loadMemory(() =>
					runTool(config, options.user, ["memory", "show"]),
				)
		const { note, images } = await attach(options.files ?? [])
		const recalled = memoryNote(memory)
		const notes = [note, outboxNote(outbox)].filter(Boolean)

		let answer = ""
		let lastError: string | null = null
		let lastUsageLimit = false
		// Subscribed before the turn starts, so no event is missed.
		const outcome = new Promise<{
			status: string
			error: string | null
			usageLimit?: boolean
		}>(resolve => {
			server.listen(({ method, params }) => {
				if (
					params.threadId !== undefined &&
					params.threadId !== threadId
				)
					return
				switch (method) {
					case "item/started":
					case "item/completed": {
						const raw = params.item as Record<string, unknown>
						if (raw?.type !== "userMessage") clearRetry()
						const item = asThreadItem(raw)
						if (!item) return
						// The last message is the answer; earlier ones are notes before actions (see steps.ts).
						if (
							method === "item/completed" &&
							item.type === "agent_message"
						)
							answer = item.text
						track(item, method === "item/completed")
						return
					}
					case "turn/plan/updated": {
						clearRetry()
						const plan =
							(params.plan as
								| { step: string; status: string }[]
								| undefined) ?? []
						track(
							{
								type: "plan",
								title:
									typeof params.explanation === "string"
										? params.explanation
										: undefined,
								items: plan.map(todo => ({
									text: todo.step,
									status:
										todo.status === "completed"
											? "completed"
											: todo.status === "inProgress"
												? "in_progress"
												: "pending",
								})),
							},
							false,
						)
						return
					}
					case "error": {
						const err = params.error as
							CodexErrorPayload | undefined
						const detail = codexErrorText(err)
						const usageLimit = isCodexUsageLimit(err)
						// Retry notices ("Reconnecting... 1/5", 429s, overloads) are surfaced as live
						// progress steps instead of silent loading; hard usage limits still fail fast.
						if (!params.willRetry) {
							lastError = detail
							lastUsageLimit = usageLimit
							if (detail)
								console.warn(
									`[codex] ${threadId} error: ${detail}`,
								)
						} else if (usageLimit) {
							if (threadId && activeTurn)
								void server
									.request("turn/interrupt", {
										threadId,
										turnId: activeTurn,
									})
									.catch(() => {})
							resolve({
								status: "failed",
								error: detail ?? "usage limit",
								usageLimit: true,
							})
						} else {
							const notice = codexRetryNotice(err)
							console.warn(
								`[codex] ${threadId} retrying: ${notice.title}${notice.details ? ` (${notice.details})` : ""}`,
							)
							if (!activeRetry)
								activeRetry = {
									id: `codex-retry-${turnId}-${++retrySequence}`,
									title: notice.title,
								}
							else activeRetry.title = notice.title
							options.onStep?.({
								id: activeRetry.id,
								title: notice.title,
								status: "in_progress",
								details: notice.details,
								notice: true,
							})
						}
						return
					}
					case "turn/completed": {
						const turn = params.turn as {
							id: string
							status: string
							error: CodexErrorPayload | null
						}
						if (activeTurn && turn.id !== activeTurn) return
						if (turn.status === "completed") clearRetry()
						resolve({
							status: turn.status,
							error: codexErrorText(turn.error),
							usageLimit: isCodexUsageLimit(turn.error),
						})
					}
				}
			})
		})
		const started = await server.request<{ turn: { id: string } }>(
			"turn/start",
			{
				threadId,
				input: [
					text(
						[recalled, input, ...notes]
							.filter(Boolean)
							.join("\n\n"),
					),
					...images,
				],
			},
		)
		activeTurn = started.turn.id
		options.onSteerable?.(async (more, files = []) => {
			if (finished || options.signal?.aborted) return false
			try {
				const { note, images } = await attach(files)
				if (finished) return false
				await server.request("turn/steer", {
					threadId,
					expectedTurnId: activeTurn,
					input: [
						text([more, note].filter(Boolean).join("\n\n")),
						...images,
					],
				})
				return true
			} catch (error) {
				console.warn("[codex] couldn't steer the turn:", error)
				return false
			}
		})

		const ended = await Promise.race([
			outcome,
			server.exited.then(() => null),
		])
		finished = true
		options.onSteerable?.(null)
		options.signal?.throwIfAborted()
		if (!ended) {
			if (lastUsageLimit)
				throw new CodexLimitError(lastError ?? "usage limit")
			throw new Error(
				lastError ?? "Codex stopped before finishing the turn",
			)
		}
		if (ended.status === "failed") {
			if (ended.usageLimit || lastUsageLimit)
				throw new CodexLimitError(
					ended.error ?? lastError ?? "usage limit",
				)
			throw new Error(ended.error ?? lastError ?? "Codex failed the turn")
		}
		if (ended.status !== "completed")
			throw new Error(
				ended.error ?? `Codex ended the turn (${ended.status})`,
			)
		const { files, skipped } = await collectOutbox(await listOutbox())
		return {
			threadId,
			text:
				answer ||
				(files.length ? "" : "_(Codex finished without a reply.)_"),
			files,
			skipped,
			attribution,
		}
	} finally {
		clearRetry()
		finished = true
		options.onSteerable?.(null)
		options.signal?.removeEventListener("abort", onAbort)
		await stopping
		server.close()
	}
}
