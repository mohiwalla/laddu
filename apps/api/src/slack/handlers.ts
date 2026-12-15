/**
 * Slack → Codex → Slack. Every Slack thread maps to one Codex thread; replies always go in-thread.
 */
import type { App } from "@slack/bolt"
import { ruleEvents, type SlackAutomations } from "./automations"
import { registerShareCard } from "./channel-share-card"
import { runnerOf } from "./channel-sharing"
import { registerRevisionCard } from "./revision-card"
import { decideJobRevision, shareJob } from "./shared-schedules"
import type { SlackForms } from "./forms"
import type { BotConfig } from "../config"
import { runTurn } from "../agent/agents"
import {
	earlyStopContinuation,
	MAX_CONTINUATIONS,
	resolveContinuationFiles,
} from "../agent/continuation"
import type { Steer, TurnResult } from "../agent/turn"
import { signIn } from "../agent/account"
import { signInAgy } from "../agent/agy"
import { signInClaude } from "../agent/claude"
import { sendNotice, systemName, type Where } from "./system"
import {
	classify,
	clearUsagePause,
	markUsagePauseNotified,
	pauseForUsageLimit,
	retryStepTitle,
	shouldNotifyUsagePause,
	usagePause,
	type Failure,
} from "../agent/errors"
import { afterTurn } from "../agent/learning"
import {
	deleteSession,
	getSession,
	hasQueued,
	saveSession,
	serialize,
	sessionKey,
} from "../sessions"
import {
	buildTurnInput,
	SKIP,
	steerInput,
	threadMembers,
	userName,
	userTimezone,
	type Trigger,
	type TurnInput,
} from "./context"
import { downloadAttachments, uploadFiles } from "./attachments"
import { userToken } from "./user-tokens"
import {
	closeInterrupted,
	keepList,
	openReply,
	postMarkdownMessage,
	type Reply,
} from "./reply"
import { startEarlyReaction, alreadyReacted } from "./early-reaction"
import { AgentSessions } from "./agent-sessions"
import {
	beginEngineRetryRequest,
	cancelEngineRetry,
	engineAvailable,
	finishEngineRetryRequest,
	isCurrentRetryRequest,
	offerEngineRetry,
	registerEngineRetry,
	type EngineRetry,
} from "./engine-retry"
import {
	attributionEnabled,
	configFor,
	preferences,
	setPreferences,
} from "../preferences"
import {
	clearTurnAttribution,
	formatAttribution,
	setTurnAttribution,
	type Attribution,
} from "../attribution"
import { nameNote, postAs } from "../appearance"
import {
	closeWithMessage,
	hasOpenQuestion,
	registerQuestions,
	withdrawQuestions,
} from "./questions"
import { computerInUse } from "../agent/desktop"
import { refreshHome, registerHome } from "./home"
import { askedForKey, registerKeys } from "./keys"
import { registerShares } from "./shares"
import {
	cancelSignInContinuations,
	hasPendingSignIn,
	registerSignInResume,
	rememberAnyAgentSignIn,
	rememberTriggerSignIn,
} from "./continuations"
import type { Step } from "../agent/steps"
import {
	markDone,
	markReply,
	markRunning,
	markStarted,
	recordedNoActions,
	takeInterrupted,
	watchScheduled,
} from "../inflight"
import {
	forgetWords,
	hasOpenApproval,
	hearWords,
	registerApprovals,
	withdrawApprovals,
	wordsFor,
} from "./approvals"
import { chunkMarkdown } from "./reply"
import {
	describeWhen,
	willRetry,
	type Job,
	type RunOutcome,
} from "../scheduler"

type WebClient = App["client"]

/** Interrupted turns younger than this are retried after a restart; older ones just get a note. */
const RESUME_WITHIN_MS = 30 * 60 * 1000
const DEDUPE_MS = 10 * 60 * 1000
/** A turn is tried at most this many times when its failure is worth retrying (see errors.ts). */
const MAX_ATTEMPTS = 2
const agentSessions = new AgentSessions()

/**
 * Prompts a first-time user (no saved agent yet) or someone who hit OpenCode's free limit to
 * connect ChatGPT, Claude, or Antigravity privately where they asked.
 */
export async function sendAgentConnectPicker(
	client: WebClient,
	user: { teamId: string; userId: string },
	where: Where,
	reason: "first_time" | "free_limit",
): Promise<void> {
	const name = systemName()
	await sendNotice(client, user, where, {
		icon: ":key:",
		title:
			reason === "free_limit"
				? "OpenCode's free limit is reached"
				: "Connect an AI account",
		text:
			reason === "free_limit"
				? "OpenCode's shared free tier hit its usage limit. Connect your own ChatGPT, Claude, or Antigravity plan and your request will pick up automatically:"
				: `${name} runs on your own ChatGPT, Claude, or Antigravity plan. Pick one to connect and your request will pick up automatically:`,
		buttons: [
			{
				label: "Connect ChatGPT",
				action: "home_chatgpt",
				value: "signin",
				primary: true,
			},
			{
				label: "Connect Claude",
				action: "home_claude_connect",
				value: "connect",
			},
			{
				label: "Connect Antigravity",
				action: "home_agy_connect",
				value: "connect",
			},
		],
		footer: `Only you can see this. You can also connect with an API key under Settings on ${name}'s Home tab.`,
	})
}

/** Waits `ms`, rejecting immediately if `signal` aborts (e.g. user clicked Stop during retry backoff). */
function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason)
	if (ms <= 0) return Promise.resolve()
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		signal.addEventListener("abort", onAbort, { once: true })
	})
}

/** A turn that failed for good, already classified and logged. */
class TurnFailed extends Error {
	constructor(readonly failure: Failure) {
		super(failure.message)
	}
}

/**
 * One request: a message, or someone's reaction, /laddu or shortcut on it. An answer with its own
 * ID (a share card's) is keyed by that, since several can come back to the same thread.
 */
export const triggerKey = (trigger: Trigger) =>
	trigger.via === "answer" && trigger.answerId
		? `${trigger.channel}:${trigger.ts}:answer:${trigger.answerId}:${trigger.userId}`
		: trigger.via
			? `${trigger.channel}:${trigger.ts}:${trigger.via}:${trigger.userId}`
			: `${trigger.channel}:${trigger.ts}`

/** Slack can deliver an event twice (e.g. after a socket reconnect); answer each request once. */
const handled = new Map<string, number>()
function firstDelivery(trigger: Trigger): boolean {
	const now = Date.now()
	for (const [id, at] of handled) if (now - at > DEDUPE_MS) handled.delete(id)
	const id = triggerKey(trigger)
	if (handled.has(id)) return false
	handled.set(id, now)
	return true
}

/** Messages added to a running turn: the newest one's ts, and each as Codex got it. */
type Steered = { seen: string; lines: string[] }
/**
 * Turns running now that can take more input, by session (channel:thread:user): what the person
 * says in the thread meanwhile goes into the turn instead of waiting for it to end.
 */
const steering = new Map<
	string,
	{
		steer: Steer
		steered: Steered
		promote: () => Promise<void>
		isQuiet: () => boolean
	}
>()

/**
 * Threads laddu has looked at, by channel:thread: whether it's part of each and who wrote there,
 * so untagged replies are checked without reading the thread every time.
 */
const threads = new Map<string, { laddu: boolean; people: Set<string> }>()
/** Threads laddu was explicitly invoked in, so early untagged replies don't cache laddu: false. */
const joinedThreads = new Set<string>()
const MAX_THREADS = 5000

/** laddu was asked something in this thread: it's part of it from now on. */
function joinThread(trigger: Trigger) {
	const key = `${trigger.channel}:${trigger.threadTs ?? trigger.ts}`
	joinedThreads.add(key)
	if (joinedThreads.size > MAX_THREADS)
		joinedThreads.delete(joinedThreads.values().next().value!)
	const known = threads.get(key)
	if (!known) return
	known.laddu = true
	known.people.add(trigger.userId)
}

async function threadFor(client: WebClient, channel: string, threadTs: string) {
	const key = `${channel}:${threadTs}`
	let known = threads.get(key)
	if (!known) {
		known = await threadMembers(client, channel, threadTs)
		if (joinedThreads.has(key)) known.laddu = true
		threads.set(key, known)
		if (threads.size > MAX_THREADS)
			threads.delete(threads.keys().next().value!)
	}
	return known
}

/** A mention or DM's own words, without mentions. */
const ownWords = (trigger: Trigger) =>
	trigger.via
		? ""
		: (trigger.text ?? "").replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, "").trim()

/**
 * What they wrote themselves to ask for this turn: their message, or what they typed with /laddu or
 * the shortcut. Not the emoji of a reaction, nor an answer to a question laddu asked.
 */
const typedRequest = (trigger: Trigger) =>
	!trigger.via
		? trigger.text
		: trigger.via === "command" || trigger.via === "shortcut"
			? trigger.request
			: undefined

/** "STOP" on its own, in capitals (a mention of laddu around it is fine, not someone else). */
const isStop = (trigger: Trigger, botUserId: string) =>
	!trigger.via &&
	(trigger.text ?? "")
		.replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g"), "")
		.trim() === "STOP"

/** Ordinary mention, DM or thread-reply triggers (not answers, reactions, shortcuts or commands). */
const isPlainMessageTrigger = (trigger: Trigger) =>
	!trigger.via && !trigger.request?.trim()

/** Keeps the newer Slack timestamp so older callbacks or out-of-order events never rewind lastSeenTs. */
function newerTs(a: string | undefined, b: string | undefined): string {
	if (!a) return b ?? ""
	if (!b) return a
	const na = Number(a)
	const nb = Number(b)
	if (Number.isNaN(na)) return b
	if (Number.isNaN(nb)) return a
	return nb > na ? b : a
}

/** Adds a reaction; false if Slack refused it (unknown emoji, no access). */
async function react(
	client: WebClient,
	channel: string,
	ts: string,
	name: string,
): Promise<boolean> {
	return client.reactions
		.add({ channel, timestamp: ts, name })
		.then(() => true, alreadyReacted)
}

async function handle(
	client: WebClient,
	config: BotConfig,
	botUserId: string,
	trigger: Trigger,
	options?: { skipDedupe?: boolean; retry?: EngineRetry; plainDm?: boolean },
) {
	if (!options?.skipDedupe && !firstDelivery(trigger)) return
	const retry = options?.retry
	joinThread(trigger)
	const threadTs = trigger.threadTs ?? trigger.ts
	// Untagged in a thread with others: laddu may decide it isn't for it, so it shows nothing
	// (no status, no reply, no errors) until it starts working on it (or they explicitly address it).
	let quiet = trigger.untagged === "group"
	// Per user: each person in a shared thread has their own Codex thread, in their own container.
	const key = sessionKey(trigger.channel, threadTs, trigger.userId)
	// STOP ends this person's work in this thread (running and queued), nobody else's; their reply
	// there says Stopped.
	if (isStop(trigger, botUserId)) {
		const stopped = agentSessions.stop(
			trigger.channel,
			threadTs,
			trigger.userId,
		)
		// Also what's waiting on them here: requests for their OK, questions, and pending sign-ins.
		const withdrawn = [
			withdrawApprovals(client, key),
			withdrawQuestions(client, key),
			cancelSignInContinuations(key),
			cancelEngineRetry(key),
		].some(Boolean)
		if (stopped || withdrawn)
			await react(client, trigger.channel, trigger.ts, "white_check_mark")
		else
			await client.chat
				.postMessage({
					channel: trigger.channel,
					thread_ts: threadTs,
					markdown_text: "_Nothing to stop._",
					...(await postAs(trigger)),
				})
				.catch(() => {})
		return
	}
	const retryRequest = retry?.request ?? beginEngineRetryRequest(key, trigger)
	const staleRetry =
		"This retry is no longer available. Send a new message to try again."
	// laddu asked them something here (`slack ask`): a typed reply answers it, as their next message.
	// For quiet group replies, defer closing until the model accepts the message (doesn't [SKIP]).
	const hasTypedWords = Boolean(ownWords(trigger))
	if (!retry && !quiet && hasTypedWords) closeWithMessage(client, key)
	// laddu is already working on something of theirs here: this message goes into that turn.
	if (
		!retry &&
		!trigger.keyChoice &&
		steering.has(key) &&
		(await steerInto(client, config, botUserId, trigger, key))
	) {
		finishEngineRetryRequest(retryRequest)
		return
	}
	// Keyed by request, not session: several can be queued for one thread.
	const inflightKey = retry
		? `${triggerKey(trigger)}:engine-retry`
		: triggerKey(trigger)
	const agent = agentSessions.track(client, {
		channel: trigger.channel,
		threadTs,
		userId: trigger.userId,
		teamId: trigger.teamId,
	})
	await (
		retry
			? markStarted(inflightKey, trigger, false)
			: markStarted(inflightKey, trigger)
	).catch(() => {})

	await serialize(key, async () => {
		await markRunning(inflightKey).catch(() => {})
		// Only this turn's own words count when a risky request says they asked for it (approvals.ts).
		forgetWords(key)
		hearWords(key, typedRequest(trigger))
		let reply: Reply | undefined
		let started = false
		let agentName: BotConfig["agent"] | undefined
		let early: ReturnType<typeof startEarlyReaction>
		let worked = false
		let replaySafe = true
		let sourceVersion: string | undefined
		const user = { teamId: trigger.teamId, userId: trigger.userId }
		const turnTarget = {
			...user,
			channel: trigger.channel,
			threadTs,
			scheduled: false,
		}
		try {
			if (retry && !isCurrentRetryRequest(retryRequest))
				return await retry.explain(staleRetry)
			if (
				retry &&
				!(await engineAvailable(
					config,
					user,
					retry.engine,
					agent.signal,
				))
			)
				return await retry.explain(
					"That engine is unavailable. Send a new message to try again.",
				)
			const personal = await configFor(config, user, retry?.engine)
			agentName = personal.agent
			// Their agent's own conversation; one from another agent (they switched) starts over.
			let session = retry
				? undefined
				: await getSession(key).then(found =>
						found?.agent === personal.agent ? found : undefined,
					)
			// An earlier turn already included this message (out-of-order delivery or steering).
			if (
				isPlainMessageTrigger(trigger) &&
				session &&
				Number(trigger.ts) <= Number(session.lastSeenTs)
			)
				return
			// Only original DM deliveries opt in. No shortcuts on restart, sign-in,
			// retries, steering or messages with files. The agent always runs.
			if (options?.plainDm && !agent.signal.aborted) {
				early = startEarlyReaction(
					client,
					config,
					trigger,
					!trigger.threadTs && !session,
					agent.signal,
				)
			}
			const readInput = () =>
				buildTurnInput({
					client,
					trigger,
					session,
					botUserId,
					contextMessages: config.contextMessages,
				})
			const retryInput = retry ? await readInput() : undefined
			if (
				retry &&
				(retryInput?.sourceVersion !== retry.sourceVersion ||
					!isCurrentRetryRequest(retryRequest))
			)
				return await retry.explain(staleRetry)
			if (retry) quiet = false
			const as = await postAs(user)
			if (!quiet) {
				await agent.start(as)
				started = true
			}
			reply = await openReply(
				client,
				{
					channel: trigger.channel,
					threadTs,
					...user,
					as,
				},
				message => markReply(inflightKey, message).catch(() => {}),
			)
			// The first time this turn uses laddu's computer: a fresh link in their Home tab (and, the very
			// first time ever, a note saying where it is).
			let linkSent = false
			let subturnSteps = 0
			let activeTurnRetry: { id: string; title: string } | null = null
			const suppressedNotices = new Map<string, Step>()
			const clearTurnRetry = () => {
				if (!activeTurnRetry) return
				notifyStep({
					id: activeTurnRetry.id,
					title: activeTurnRetry.title,
					status: "complete",
					notice: true,
				})
				activeTurnRetry = null
			}
			const turnStarted = Date.now()
			let questionClosed = !quiet
			const closeDeferredQuestions = () => {
				if (questionClosed || !hasTypedWords) return
				questionClosed = true
				closeWithMessage(client, key, turnStarted)
			}
			const promote = async () => {
				if (!quiet) return
				quiet = false
				closeDeferredQuestions()
				if (!started) {
					started = true
					await agent.start(as).catch(() => {})
				}
				for (const step of suppressedNotices.values()) reply!.step(step)
				suppressedNotices.clear()
			}
			const notifyStep = (step: Step) => {
				if (step.notice && step.status !== "in_progress")
					suppressedNotices.delete(step.id)
				if (step.notice && quiet && !started) {
					if (step.status === "in_progress")
						suppressedNotices.set(step.id, step)
					return
				}
				if (!step.notice) closeDeferredQuestions()
				if (!started) {
					started = true
					suppressedNotices.clear()
					agent.start(as).catch(() => {})
				}
				reply!.step(step)
				if (!step.computer || linkSent) return
				linkSent = true
				computerInUse(client, config, {
					...user,
					channel: trigger.channel,
					threadTs,
				}).catch(error =>
					console.warn(
						`[${key}] couldn't send the desktop link`,
						error,
					),
				)
			}
			const onStep = (step: Step) => {
				if (!step.notice) {
					worked = true
					replaySafe = false
					clearTurnRetry()
					subturnSteps++
				}
				notifyStep(step)
			}
			const showAttribution = await attributionEnabled(user)
			let currentAttribution: Attribution = {
				agent: personal.agent,
				model: personal.model || undefined,
				effort: personal.reasoningEffort || undefined,
				fast: personal.fast,
			}
			setTurnAttribution(turnTarget, currentAttribution)
			const onAttribution = (next: Attribution) => {
				currentAttribution = next
				setTurnAttribution(turnTarget, next)
			}
			let turn: TurnInput
			// Messages added to this turn while it runs (steerInto).
			const steered: Steered = {
				seen: newerTs(session?.lastSeenTs, trigger.ts),
				lines: [],
			}
			const onSteerable =
				retry || trigger.keyChoice
					? undefined
					: (steer: Steer | null) => {
							if (steer)
								steering.set(key, {
									steer,
									steered,
									promote,
									isQuiet: () => quiet,
								})
							else if (steering.get(key)?.steered === steered)
								steering.delete(key)
						}
			const timezone = await userTimezone(client, trigger.userId)
			let result: TurnResult
			for (let attempt = 1; ; attempt++) {
				try {
					agent.signal.throwIfAborted()
					subturnSteps = 0
					// Rebuilt each attempt: after a thread reset the fresh thread needs the whole conversation.
					turn = retryInput ?? (await readInput())
					if (isPlainMessageTrigger(trigger) && turn.empty) {
						await reply.discard()
						return
					}
					const files = await downloadAttachments(
						config.slackBotToken,
						turn.attachments,
						turn.attachments.length ? await userToken(user) : null,
					)
					const input = [await nameNote(user), turn.text]
						.filter(Boolean)
						.join("\n\n")
					if (retry && !isCurrentRetryRequest(retryRequest)) {
						await reply.discard()
						return await retry.explain(staleRetry)
					}
					sourceVersion = turn.sourceVersion
					result = await runTurn({
						signal: agent.signal,
						config: personal,
						user,
						threadId: session?.threadId,
						input,
						files,
						slack: {
							channel: trigger.channel,
							threadTs,
							timezone,
							...(trigger.keyChoice
								? { keyChoice: trigger.keyChoice }
								: {}),
						},
						onStep,
						onTodos: todos => reply!.todos(todos),
						onAttribution,
						onSteerable,
					})
					replaySafe = false
					clearUsagePause(user, personal.agent)
					clearTurnRetry()
					break
				} catch (error) {
					if (agent.signal.aborted) throw error
					const failure = classify(error)
					console.error(
						`[${key}] attempt ${attempt} failed (${failure.kind}):`,
						error,
					)
					if (failure.resetThread && session) {
						await deleteSession(key)
						session = undefined
						steered.seen = trigger.ts
					}
					if (retry || !failure.retry || attempt >= MAX_ATTEMPTS)
						throw new TurnFailed(failure)
					const retryId = `turn-retry-${attempt}`
					const waitingTitle = retryStepTitle(failure)
					const detail =
						error instanceof Error ? error.message : String(error)
					activeTurnRetry = { id: retryId, title: waitingTitle }
					notifyStep({
						id: retryId,
						title: waitingTitle,
						status: "in_progress",
						details: detail,
						notice: true,
					})
					await sleepWithSignal(failure.retryAfterMs, agent.signal)
					const retryingTitle = retryStepTitle(failure, {
						retrying: true,
						attempt: attempt + 1,
						maxAttempts: MAX_ATTEMPTS,
					})
					activeTurnRetry = { id: retryId, title: retryingTitle }
					notifyStep({
						id: retryId,
						title: retryingTitle,
						status: "in_progress",
						notice: true,
					})
				}
			}
			// If the agent stopped mid-task with unfinished to-dos or self-reported incomplete work
			// and no run-wide blocker, resume the same thread before posting a partial reply.
			for (let continuations = 0; ; continuations++) {
				// Yield immediately if the person already queued a follow-up message in this thread.
				if (hasQueued(key)) break
				const nudge = earlyStopContinuation({
					text: result.text,
					steps: subturnSteps,
					todos: reply.latestTodos?.(),
					requests: wordsFor(key),
					waitingOnUser:
						hasOpenQuestion(key, turnStarted) ||
						hasOpenApproval(key, turnStarted) ||
						hasPendingSignIn(key, turnStarted) ||
						askedForKey(
							{ ...user, channel: trigger.channel, threadTs },
							turnStarted,
						),
					continuations,
					withheldFiles: result.files.map(file => file.name),
				})
				if (!nudge) break
				agent.signal.throwIfAborted()
				console.log(
					`[${key}] auto-continuing (${continuations + 1}/${MAX_CONTINUATIONS}): ${nudge.reason}`,
				)
				const noteId = `continue-${continuations + 1}`
				notifyStep({
					id: noteId,
					title: "Continuing unfinished work",
					status: "in_progress",
				})
				const previous = result
				let next: TurnResult
				let resumeId: string | undefined = previous.threadId
				for (let attempt = 1; ; attempt++) {
					try {
						agent.signal.throwIfAborted()
						subturnSteps = 0
						next = await runTurn({
							signal: agent.signal,
							config: personal,
							user,
							threadId: resumeId,
							input: nudge.prompt,
							slack: {
								channel: trigger.channel,
								threadTs,
								timezone,
								...(trigger.keyChoice
									? { keyChoice: trigger.keyChoice }
									: {}),
							},
							onStep,
							onTodos: todos => reply!.todos(todos),
							onAttribution,
							onSteerable,
						})
						clearTurnRetry()
						break
					} catch (error) {
						if (agent.signal.aborted) throw error
						const failure = classify(error)
						console.error(
							`[${key}] continuation ${continuations + 1} attempt ${attempt} failed (${failure.kind}):`,
							error,
						)
						if (!retry && failure.resetThread) {
							await deleteSession(key)
							session = undefined
							resumeId = undefined
						}
						if (retry || !failure.retry || attempt >= MAX_ATTEMPTS)
							throw new TurnFailed(failure)
						const retryId = `continue-${continuations + 1}-retry-${attempt}`
						const waitingTitle = retryStepTitle(failure)
						const detail =
							error instanceof Error
								? error.message
								: String(error)
						activeTurnRetry = { id: retryId, title: waitingTitle }
						notifyStep({
							id: retryId,
							title: waitingTitle,
							status: "in_progress",
							details: detail,
							notice: true,
						})
						await sleepWithSignal(
							failure.retryAfterMs,
							agent.signal,
						)
						const retryingTitle = retryStepTitle(failure, {
							retrying: true,
							attempt: attempt + 1,
							maxAttempts: MAX_ATTEMPTS,
						})
						activeTurnRetry = { id: retryId, title: retryingTitle }
						notifyStep({
							id: retryId,
							title: retryingTitle,
							status: "in_progress",
							notice: true,
						})
					}
				}
				notifyStep({
					id: noteId,
					title: "Continuing unfinished work",
					status: "complete",
				})
				const resolved = resolveContinuationFiles(previous, next, {
					reason: nudge.reason,
					steps: subturnSteps,
				})
				result = { ...next, ...resolved }
			}
			agent.signal.throwIfAborted()
			if (!retry)
				await saveSession(key, {
					agent: personal.agent,
					threadId: result.threadId,
					lastSeenTs: newerTs(session?.lastSeenTs, steered.seen),
					linked: [
						...new Set([
							...(session?.linked ?? []),
							...turn.linked,
						]),
					],
				})
			// Untagged and not for laddu: it stays out of it.
			if (quiet && result.text.trim() === SKIP && !result.files.length) {
				await reply.discard()
				return
			}
			closeDeferredQuestions()
			// A standalone [REACT:emoji] replaces the text reply. Files still upload below.
			// Asking them for a key: the private request is its message, and it carries on once they've
			// added it.
			const reaction = askedForKey(
				{ ...user, channel: trigger.channel, threadTs },
				turnStarted,
			)
				? "speech_balloon"
				: result.text.trim().match(/^\[REACT:([a-z0-9_+'-]+)\]$/i)?.[1]
			const transcript = [turn.transcript, ...steered.lines].join("\n")
			const matched = early?.finish(
				{
					emoji: reaction?.toLowerCase(),
					work:
						worked ||
						!!result.files.length ||
						!!result.skipped.length ||
						!!steered.lines.length ||
						!!turn.attachments.length ||
						hasOpenQuestion(key, turnStarted) ||
						hasOpenApproval(key, turnStarted) ||
						hasPendingSignIn(key, turnStarted) ||
						askedForKey(
							{ ...user, channel: trigger.channel, threadTs },
							turnStarted,
						),
					ref: new Bun.CryptoHasher("sha256")
						.update(`${trigger.channel}:${threadTs}\n${transcript}`)
						.digest("hex"),
				},
				recordedNoActions(inflightKey).catch(() => false),
			)
			if (reaction) {
				await reply.discard()
				if (
					!(await matched) &&
					!(await react(
						client,
						trigger.channel,
						trigger.ts,
						reaction.toLowerCase(),
					))
				)
					await react(client, trigger.channel, trigger.ts, "+1")
			} else {
				const footer = showAttribution
					? formatAttribution(
							result.attribution ?? currentAttribution,
						)
					: undefined
				await reply.finish(result.text, footer)
			}
			void afterTurn(
				config,
				{ teamId: trigger.teamId, userId: trigger.userId },
				{
					place: turn.place,
					thread: `${trigger.channel}:${threadTs}`,
					messages: transcript,
					reply: reaction
						? `(reacted :${reaction}:)`
						: result.text ||
							`(sent files: ${result.files.map(file => file.name).join(", ")})`,
				},
			).catch(error =>
				console.warn(`[${key}] after-turn work failed`, error),
			)

			// After the answer is posted, so a failed upload doesn't replace it with an error.
			const problems: string[] = []
			await uploadFiles(
				client,
				trigger.channel,
				threadTs,
				result.files,
				as,
			).catch(error => {
				console.error(`[${key}] upload failed`, error)
				problems.push(
					`Couldn't upload ${result.files.map(file => file.name).join(", ")}: ${error instanceof Error ? error.message : error}`,
				)
			})
			if (result.skipped.length)
				problems.push(
					`Not uploaded (empty, over 50 MB, or past 10 files): ${result.skipped.join(", ")}`,
				)
			for (const problem of problems) {
				await client.chat.postMessage({
					channel: trigger.channel,
					thread_ts: threadTs,
					markdown_text: `:warning: ${problem}`,
				})
			}
		} catch (error) {
			early?.finish({ interrupted: true })
			if (agent.signal.aborted) {
				if (reply)
					await reply
						.cancel()
						.catch(failed =>
							console.warn(
								`[${key}] couldn't confirm stop`,
								failed,
							),
						)
				return
			}
			const failure =
				error instanceof TurnFailed ? error.failure : classify(error)
			if (!(error instanceof TurnFailed)) console.error(`[${key}]`, error)
			if (
				(failure.kind === "usage_limit" ||
					failure.kind === "free_limit") &&
				agentName
			)
				pauseForUsageLimit(user, failure, agentName)
			// Nobody asked laddu, so it doesn't post a failure about it.
			if (quiet && !started) return
			// Not signed in to ChatGPT, Claude or Antigravity, or hit OpenCode's free-tier limit:
			// bring the sign-in to them privately where they asked. First-time users without a
			// saved agent (and OpenCode free-limit hits) get a picker for all three plans.
			if (
				!retry &&
				(failure.kind === "auth" ||
					failure.kind === "claude_auth" ||
					failure.kind === "agy_auth" ||
					failure.kind === "free_limit")
			) {
				const where = { channel: trigger.channel, threadTs }
				const picked =
					failure.kind === "free_limit"
						? null
						: await preferences(user).catch(() => null)
				const usePicker =
					failure.kind === "free_limit" || !picked?.agent
				const provider =
					failure.kind === "auth"
						? "codex"
						: failure.kind === "claude_auth"
							? "claude"
							: "agy"
				const sent = await (
					usePicker
						? sendAgentConnectPicker(
								client,
								user,
								where,
								failure.kind === "free_limit"
									? "free_limit"
									: "first_time",
							)
						: provider === "codex"
							? signIn(config, client, user, where)
							: provider === "claude"
								? signInClaude(client, user, where)
								: signInAgy(client, user, where)
				).then(
					() => true,
					error => {
						console.warn(
							`[${key}] couldn't start the sign-in`,
							error,
						)
						return false
					},
				)
				if (sent) {
					if (usePicker) rememberAnyAgentSignIn(key, trigger)
					else rememberTriggerSignIn(provider, key, trigger)
					await reply?.discard().catch(() => {})
					return
				}
			}
			const message =
				!retry && failure.resetThread
					? `${failure.message} It starts fresh now; send your message again.`
					: failure.message
			if (reply)
				await reply
					.fail(message)
					.catch(failed =>
						console.error(
							`[${key}] couldn't report the error`,
							failed,
						),
					)
			// Couldn't even post there (e.g. not in that channel): tell them directly.
			else await notifyDirectly(client, trigger, message)
			await react(client, trigger.channel, trigger.ts, "x")
			// A callback from an approval or sign-in can already have completed work.
			if (
				!retry &&
				trigger.via !== "answer" &&
				replaySafe &&
				sourceVersion &&
				agentName &&
				failure.kind === "usage_limit" &&
				isCurrentRetryRequest(retryRequest) &&
				(await recordedNoActions(inflightKey))
			)
				await offerEngineRetry(
					client,
					config,
					retryRequest,
					agentName,
					failure.message,
					sourceVersion,
					agent.signal,
				).catch(failed =>
					console.warn(
						`[${key}] couldn't offer an engine retry`,
						failed,
					),
				)
		} finally {
			early?.finish({ interrupted: true })
			clearTurnAttribution(turnTarget)
			forgetWords(key)
			if (agent.signal.aborted) {
				withdrawQuestions(client, key)
				withdrawApprovals(client, key)
				cancelSignInContinuations(key)
			}
			await agent.finish()
			await markDone(inflightKey).catch(() => {})
			finishEngineRetryRequest(retryRequest)
		}
	})
}

/**
 * Adds the message to this person's running turn in the thread, if there is one that takes it;
 * laddu reacts with :eyes: so they know it got through. False: it starts its own turn as usual.
 */
async function steerInto(
	client: WebClient,
	config: BotConfig,
	botUserId: string,
	trigger: Trigger,
	key: string,
): Promise<boolean> {
	const running = steering.get(key)
	if (!running || trigger.via) return false
	if (Number(trigger.ts) <= Number(running.steered.seen)) return false
	try {
		const input = await steerInput({ client, trigger, botUserId })
		if (!input) return false
		const files = await downloadAttachments(
			config.slackBotToken,
			input.attachments,
			input.attachments.length
				? await userToken({
						teamId: trigger.teamId,
						userId: trigger.userId,
					})
				: null,
		)
		// It may have ended while the message was read.
		const explicit = trigger.untagged !== "group"
		const steerText =
			explicit && running.isQuiet()
				? `${input.text}\nThey explicitly addressed you — this request is definitely for you; do not reply ${SKIP}.`
				: input.text
		if (
			steering.get(key) !== running ||
			!(await running.steer(steerText, files))
		)
			return false
		running.steered.seen = newerTs(running.steered.seen, trigger.ts)
		hearWords(key, trigger.text)
		running.steered.lines.push(input.line)
		if (explicit) {
			await running.promote()
			await react(client, trigger.channel, trigger.ts, "eyes")
		}
		return true
	} catch (error) {
		console.warn(
			`[${key}] couldn't add the message to the running turn`,
			error,
		)
		return false
	}
}

async function notifyDirectly(
	client: WebClient,
	trigger: Trigger,
	message: string,
) {
	const notInChannel = /not_in_channel|channel_not_found/.test(message)
	const text = notInChannel
		? `${systemName()} couldn't answer in <#${trigger.channel}>: it isn't in that channel. Add it with \`/invite @${systemName()}\`, or ask here.`
		: `${systemName()} couldn't answer in <#${trigger.channel}>. ${message}`
	const { channel } = await client.conversations
		.open({ users: trigger.userId })
		.catch(() => ({ channel: undefined }))
	if (channel?.id)
		await client.chat
			.postMessage({ channel: channel.id, markdown_text: text })
			.catch(() => {})
}

/**
 * Picks up turns a previous bot process didn't finish (it was restarted or crashed mid-answer):
 * closes their half-done reply and answers again. Call after stopping orphaned Codex runs.
 */
export async function resumeInterrupted(
	client: WebClient,
	config: BotConfig,
	botUserId: string,
): Promise<void> {
	for (const {
		trigger,
		startedAt,
		reply,
		list,
		actions,
		retryOnRestart,
	} of await takeInterrupted()) {
		// Starting over would do these again (a second DM, a second PR…), so it's left to them.
		const retry =
			retryOnRestart !== false &&
			Date.now() - startedAt < RESUME_WITHIN_MS &&
			!actions?.length
		const note = actions?.length
			? `_${systemName()} restarted mid-answer, after it had already:_\n${actions.map(action => `• ${action}`).join("\n")}\n_It didn't start over, so none of that happens twice. Send your message again for the rest._`
			: retry
				? `_${systemName()} restarted mid-answer; starting over below._`
				: `_${systemName()} restarted mid-answer. Send your message again._`
		if (reply)
			await closeInterrupted(
				client,
				{
					channel: trigger.channel,
					threadTs: trigger.threadTs ?? trigger.ts,
				},
				reply,
				note,
			).catch(error =>
				console.warn("[resume] couldn't close reply:", error),
			)
		// The list stays as it was; the retried turn updates it.
		if (list)
			keepList(
				{
					channel: trigger.channel,
					threadTs: trigger.threadTs ?? trigger.ts,
				},
				list,
			)
		console.log(
			`[resume] ${retry ? "retrying" : "dropping"} ${trigger.channel}:${trigger.ts}`,
		)
		if (retry) void handle(client, config, botUserId, trigger)
		else await react(client, trigger.channel, trigger.ts, "x")
	}
}

export function registerHandlers(
	app: App,
	config: BotConfig,
	botUserId: string,
	features?: { automations: SlackAutomations; forms: SlackForms },
) {
	const isAllowed = (userId: string | undefined): userId is string =>
		userId !== undefined &&
		userId !== botUserId &&
		(config.allowedUsers === "*" || config.allowedUsers.has(userId))
	registerEngineRetry(app, isAllowed, (client, retry) =>
		handle(client, config, botUserId, retry.request.trigger, {
			skipDedupe: true,
			retry,
		}),
	)

	// Answers to `slack ask`, and decisions on risky actions: a turn of their own, or into theirs if
	// one is running here.
	const answer = (
		question: Parameters<Parameters<typeof registerQuestions>[1]>[0] & {
			answerId?: string
			keyChoice?: Trigger["keyChoice"]
		},
		request: string,
	) =>
		void handle(app.client, config, botUserId, {
			teamId: question.teamId,
			userId: question.userId,
			channel: question.channel,
			ts: question.ts,
			threadTs: question.threadTs,
			isDm: question.channel.startsWith("D"),
			via: "answer",
			request,
			...(question.keyChoice ? { keyChoice: question.keyChoice } : {}),
			...(question.answerId ? { answerId: question.answerId } : {}),
		})
	registerQuestions(app, answer)
	registerApprovals(app, answer)
	// Sharing an automation or scheduled task to its channel: their decision on the private card.
	registerShareCard(
		app,
		async (kind, person, id, revision) => {
			if (kind === "schedule") {
				const job = await shareJob(app.client, person, id, revision)
				return `scheduled task "${job.name}" is now shared in <#${job.channel}>.`
			}
			if (!features) throw new Error("Automations aren't configured.")
			const rule = await features.automations.share(person, id, revision)
			return `automation "${rule.name}" is now shared in <#${rule.channel}>.`
		},
		answer,
	)
	// The runner's OK on new instructions someone else gave a shared automation or scheduled task.
	registerRevisionCard(app, async (kind, person, id, revision, approve) => {
		if (kind === "schedule")
			return decideJobRevision(app.client, person, id, revision, approve)
		if (!features) throw new Error("Automations aren't configured.")
		return features.automations.decideRevision(
			person,
			id,
			revision,
			approve,
		)
	})

	// Keys they add when asked (`connections key request`): carry on like an answer.
	registerKeys(app, { config, isAllowed }, (request, message) => {
		void handle(app.client, config, botUserId, {
			teamId: request.teamId,
			userId: request.userId,
			channel: request.channel,
			ts: request.ts,
			threadTs: request.threadTs,
			isDm: request.channel.startsWith("D"),
			via: "answer",
			request: message,
		})
	})

	// Shares (`share skill …`): the publisher's decision goes back to laddu like an answer.
	registerShares(app, { config, isAllowed }, answer)

	// Sign-ins laddu asked for mid-request: carry on once they finish connecting.
	registerSignInResume(entry => {
		const userId =
			entry.kind === "trigger" ? entry.trigger.userId : entry.asker.userId
		if (!isAllowed(userId)) return false
		if (entry.kind === "trigger") {
			void (async () => {
				if (entry.switchAgent) {
					await setPreferences(entry.person, {
						agent: entry.provider,
						model: undefined,
						effort: undefined,
						fast: undefined,
					})
					void refreshHome(app.client, entry.person).catch(() => {})
				}
				await handle(app.client, config, botUserId, entry.trigger, {
					skipDedupe: true,
				})
			})().catch(error =>
				console.warn("[sign-in] couldn't resume request", error),
			)
			return true
		}
		void handle(
			app.client,
			config,
			botUserId,
			{
				teamId: entry.asker.teamId,
				userId: entry.asker.userId,
				channel: entry.asker.channel,
				ts: entry.asker.threadTs,
				threadTs: entry.asker.threadTs,
				isDm: entry.asker.channel.startsWith("D"),
				via: "answer",
				request: entry.prompt,
			},
			{ skipDedupe: true },
		)
		return true
	})

	// Slack's Stop button: anyone in the thread sees it, so it only stops the clicker's own work.
	// Slack ends the progress message on any click (a reply carries on in a new one on its next
	// update) and shows "Stopping…" until the status changes: it goes back to working for anyone
	// else's, and a click that stopped nothing tells the clicker whose work it is.
	app.event("agent_session_stopped", async ({ event, client }) => {
		if (!isAllowed(event.user)) return
		const stopped = agentSessions.stop(
			event.channel,
			event.thread_ts,
			event.user,
		)
		const key = sessionKey(event.channel, event.thread_ts, event.user)
		const cancelled = [
			cancelSignInContinuations(key),
			cancelEngineRetry(key),
		].some(Boolean)
		console.log(
			`[agent session] Stop from ${event.user} in ${event.channel}:${event.thread_ts}: stopped ${stopped}`,
		)
		await agentSessions.resume(event.channel, event.thread_ts)
		if (stopped || cancelled) return
		const askers = agentSessions.askers(event.channel, event.thread_ts)
		if (!askers.length) return
		await client.chat
			.postEphemeral({
				channel: event.channel,
				user: event.user,
				thread_ts: event.thread_ts,
				text: `Only ${askers.map(id => `<@${id}>`).join(" or ")} can stop this. ${systemName()} keeps working.`,
			})
			.catch(() => {})
	})

	if (features) {
		for (const name of ruleEvents)
			app.event(name, async ({ event, body, context }) => {
				try {
					await features.automations.receive(
						context.teamId!,
						body.event_id,
						event as unknown as Record<string, unknown>,
					)
				} catch (error) {
					console.error(`[slack rules] ${name} failed`, error)
				}
			})
		features.forms.register(
			app,
			isAllowed,
			(person, channel, ts, threadTs, request) => {
				void handle(app.client, config, botUserId, {
					...person,
					channel,
					ts,
					threadTs,
					request,
					via: "shortcut",
					isDm: channel.startsWith("D"),
				})
			},
		)
	}

	// laddu's Home tab: their settings page (home.ts).
	registerHome(app, {
		config,
		agentSessions,
		automations: features?.automations,
		isAllowed,
	})

	// @mentions in channels (and in threads inside channels).
	app.event("app_mention", async ({ event, client, context }) => {
		if (!isAllowed(event.user)) return
		void handle(client, config, botUserId, {
			channel: event.channel,
			ts: event.ts,
			threadTs: event.thread_ts,
			isDm: false,
			teamId: context.teamId!,
			userId: event.user,
			text: event.text,
		})
	})

	// Every message in a DM with the bot (no mention needed), mentions in group DMs, where Slack
	// sends no app_mention, and untagged replies in threads laddu is part of.
	app.message(async ({ message, client, context }) => {
		// Plain messages, attachments ("file_share") and replies also sent to the channel
		// ("thread_broadcast"); edits, joins etc. carry other subtypes.
		if (
			message.subtype !== undefined &&
			message.subtype !== "file_share" &&
			message.subtype !== "thread_broadcast"
		)
			return
		if (!isAllowed(message.user)) return
		const text = message.text ?? ""
		const threadTs =
			message.thread_ts ??
			(message.subtype === "thread_broadcast"
				? message.root?.thread_ts
				: undefined)
		const tagged = text.includes(`<@${botUserId}>`)
		const groupMention = message.channel_type === "mpim" && tagged
		if (message.channel_type !== "im" && !groupMention) {
			// Tagged ones come as app_mention; top-level messages aren't laddu's business.
			if (tagged || !threadTs || threadTs === message.ts) return
			const thread = await threadFor(
				client,
				message.channel,
				threadTs,
			).catch(error => {
				console.warn("[untagged] couldn't read the thread", error)
				return null
			})
			if (!thread?.laddu) return
			thread.people.add(message.user)
			// Once laddu is in the thread, never drop untagged replies up front: let the model
			// decide when other people are in the thread or mentioned in the message.
			const mentionsOther = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/.test(text)
			void handle(client, config, botUserId, {
				channel: message.channel,
				ts: message.ts,
				threadTs,
				isDm: false,
				teamId: context.teamId!,
				userId: message.user,
				text,
				untagged:
					thread.people.size > 1 || mentionsOther ? "group" : "alone",
			})
			return
		}
		void handle(
			client,
			config,
			botUserId,
			{
				channel: message.channel,
				ts: message.ts,
				threadTs,
				isDm: message.channel_type === "im",
				teamId: context.teamId!,
				userId: message.user,
				text: message.text,
			},
			{
				plainDm:
					message.channel_type === "im" &&
					!message.subtype &&
					!("files" in message && message.files?.length) &&
					!("attachments" in message && message.attachments?.length),
			},
		)
	})

	// Reacting with the trigger emoji to a user message asks laddu to handle that message.
	app.event("reaction_added", async ({ event, client, context }) => {
		if (
			event.user === botUserId ||
			event.reaction !== config.triggerEmoji ||
			event.item.type !== "message"
		)
			return
		if (!isAllowed(event.user)) return
		const { channel, ts } = event.item
		// Answer in the message's thread: find out whether it's a reply.
		const found = await client.conversations
			.replies({ channel, ts, limit: 1 })
			.catch(() => null)
		const message = found?.messages?.find(candidate => candidate.ts === ts)
		// Only user-authored messages can trigger a turn; bot replies would allow endless loops.
		if (
			!message?.user ||
			message.user === botUserId ||
			message.bot_id ||
			message.bot_profile ||
			("subtype" in message && message.subtype === "bot_message")
		)
			return
		const threadTs =
			message.thread_ts && message.thread_ts !== ts
				? message.thread_ts
				: undefined
		void handle(client, config, botUserId, {
			channel,
			ts,
			threadTs,
			isDm: channel.startsWith("D"),
			teamId: context.teamId!,
			userId: event.user,
			via: "reaction",
			request: event.reaction,
		})
	})

	// `/laddu <request>`: laddu posts the request where it was typed and answers in its thread. Any
	// command name: `laddu setup` names it after the bot, and Slack only sends this app's own.
	app.command(/^\//, async ({ command, ack, respond, client, context }) => {
		await ack()
		if (!isAllowed(command.user_id)) {
			await respond({
				response_type: "ephemeral",
				text: `You don't have access to ${systemName()}. Ask whoever runs it to add you.`,
			})
			return
		}
		const request = command.text.trim()
		if (!request) {
			await respond({
				response_type: "ephemeral",
				text: `Add your request after the command, e.g. \`/${command.command.replace(/^\//, "")} summarize this channel's last week\`.`,
			})
			return
		}
		const echo = await client.chat
			.postMessage({
				channel: command.channel_id,
				markdown_text: `<@${command.user_id}> asked: ${request}`,
				...(await postAs({
					teamId: context.teamId!,
					userId: command.user_id,
				})),
			})
			.catch(() => null)
		if (!echo?.ts) {
			await respond({
				response_type: "ephemeral",
				text: `${systemName()} can't post here. Add it with \`/invite @${systemName()}\`, or use the command in your DM with ${systemName()}.`,
			})
			return
		}
		void handle(client, config, botUserId, {
			channel: command.channel_id,
			ts: echo.ts,
			isDm: command.channel_id.startsWith("D"),
			teamId: context.teamId!,
			userId: command.user_id,
			via: "command",
			request,
		})
	})

	// Message shortcut "Ask laddu": asks what to do with the message, then answers in its thread.
	app.shortcut("ask_laddu", async ({ shortcut, ack, client }) => {
		await ack()
		if (shortcut.type !== "message_action") return
		await client.views.open({
			trigger_id: shortcut.trigger_id,
			view: {
				type: "modal",
				callback_id: "ask_laddu",
				title: { type: "plain_text", text: "Ask laddu" },
				submit: { type: "plain_text", text: "Ask" },
				close: { type: "plain_text", text: "Cancel" },
				private_metadata: JSON.stringify({
					channel: shortcut.channel.id,
					ts: shortcut.message.ts,
					threadTs: shortcut.message.thread_ts,
				}),
				blocks: [
					{
						type: "input",
						block_id: "question",
						optional: true,
						label: {
							type: "plain_text",
							text: `What should ${systemName()} do with this message?`,
						},
						element: {
							type: "plain_text_input",
							action_id: "text",
							multiline: true,
							placeholder: {
								type: "plain_text",
								text: "Leave empty to let it work out how to help.",
							},
						},
					},
				],
			},
		})
	})
	app.view("ask_laddu", async ({ ack, view, body, client, context }) => {
		await ack()
		if (!isAllowed(body.user.id)) return
		const { channel, ts, threadTs } = JSON.parse(view.private_metadata) as {
			channel: string
			ts: string
			threadTs?: string
		}
		void handle(client, config, botUserId, {
			channel,
			ts,
			threadTs: threadTs && threadTs !== ts ? threadTs : undefined,
			isDm: channel.startsWith("D"),
			teamId: context.teamId!,
			userId: body.user.id,
			via: "shortcut",
			request: view.state.values.question?.text?.value ?? "",
		})
	})
}

/** Where a scheduled task's answer goes. */
async function jobTarget(
	client: WebClient,
	job: Job,
): Promise<{ channel: string; threadTs?: string }> {
	if (job.post === "thread")
		return { channel: job.channel, threadTs: job.threadTs }
	if (job.post === "channel") return { channel: job.channel }
	const { channel } = await client.conversations.open({ users: job.userId })
	return { channel: channel!.id! }
}

/** Posts for the person who set the task up, with the name and picture they gave laddu. */
async function postTo(
	client: WebClient,
	target: { channel: string; threadTs?: string },
	text: string,
	person: { teamId: string; userId: string },
	footer?: string,
) {
	const as = await postAs(person)
	const parts = chunkMarkdown(text)
	for (let i = 0; i < parts.length; i++) {
		await postMarkdownMessage(client, {
			channel: target.channel,
			...(target.threadTs ? { thread_ts: target.threadTs } : {}),
			text: parts[i]!,
			footer: i === parts.length - 1 ? footer : undefined,
			...as,
		})
	}
}

const SCHEDULED_MAX_ATTEMPTS = 3

/**
 * Runs scheduled tasks (see scheduler.ts): a fresh Codex turn for the person who set the task up,
 * with their memory, posted where they asked unless it replies [SILENT].
 */
export function scheduledRunner(
	client: WebClient,
	config: BotConfig,
	options: { sleep?: (ms: number) => Promise<void> } = {},
) {
	const sleep = options.sleep ?? (ms => Bun.sleep(ms))
	const run = async (job: Job): Promise<RunOutcome> => {
		// A shared task runs as its runner (shared-schedules.ts picks them), on their plan.
		const user = { teamId: job.teamId, userId: runnerOf(job) }
		const label = `_:alarm_clock: ${job.name}_`
		const target = await jobTarget(client, job)
		const where =
			job.post === "dm"
				? "to them in a direct message"
				: job.post === "channel"
					? "in the channel"
					: "in the thread where it was set up"
		const requester = await userName(client, job.userId)
		const input = [
			`Scheduled task "${job.name}", set up by ${requester} (<@${job.userId}>) on ${job.createdAt.slice(0, 10)}; ${describeWhen(job)}.${job.shared ? ` It's shared with everyone in <#${job.channel}>; you're running it for the channel as <@${user.userId}>.` : ""}`,
			"",
			`Task: ${job.task}`,
			"",
			`Do it now. Your reply is posted ${where} as-is${job.post === "dm" ? "" : `; mention <@${job.userId}> if it's a reminder or needs their attention`}. If there's nothing worth posting this time (e.g. nothing changed), reply exactly [SILENT].`,
		].join("\n")
		let agentName: BotConfig["agent"] | undefined
		// What this run does outside: a usage pause after any of it means it can't simply run again.
		const watched = watchScheduled(
			sessionKey(job.channel, job.threadTs, user.userId),
		)
		// Whether the agent took any step (a command, a tool, an edit), in any attempt: it could have
		// changed something the bot never saw, so the run only counts as having done nothing outside
		// while this stays false and nothing outside was recorded.
		let acted = false
		const turnTarget = {
			...user,
			channel: job.channel,
			threadTs: job.threadTs,
			scheduled: true,
		}
		const notifyPauseOnce = async (
			pauseAgent: BotConfig["agent"],
			message: string,
		) => {
			if (willRetry(job) || !shouldNotifyUsagePause(user, pauseAgent))
				return
			markUsagePauseNotified(user, pauseAgent)
			const dmTarget =
				job.post === "dm"
					? target
					: await jobTarget(client, {
							...job,
							userId: user.userId,
							post: "dm",
						}).catch(() => null)
			if (dmTarget)
				await postTo(
					client,
					dmTarget,
					`${label}\n\n:warning: Paused scheduled tasks and automations for now. ${message}`,
					user,
				).catch(() => {})
		}
		try {
			const personal = await configFor(config, user)
			const showAttribution = await attributionEnabled(user)
			agentName = personal.agent
			let currentAttribution: Attribution = {
				agent: personal.agent,
				model: personal.model || undefined,
				effort: personal.reasoningEffort || undefined,
				fast: personal.fast,
			}
			setTurnAttribution(turnTarget, currentAttribution)
			const onAttribution = (next: Attribution) => {
				currentAttribution = next
				setTurnAttribution(turnTarget, next)
			}
			const paused = usagePause(user, personal.agent)
			if (paused) {
				console.info(
					`[scheduler] ${job.id} "${job.name}" skipped (paused for ${personal.agent})`,
				)
				await notifyPauseOnce(personal.agent, paused)
				return "paused"
			}
			let subturnSteps = 0
			const runScheduledTurn = async (
				turnInput: string,
				initialThreadId?: string,
			) => {
				let resumeId = initialThreadId
				for (let attempt = 1; ; attempt++) {
					try {
						subturnSteps = 0
						return await runTurn({
							config: personal,
							user,
							threadId: resumeId,
							input: turnInput,
							slack: {
								channel: job.channel,
								threadTs: job.threadTs,
								timezone: job.timezone,
								scheduled: true,
							},
							onAttribution,
							onStep: step => {
								if (step.notice) return
								subturnSteps++
								acted = true
							},
						})
					} catch (error) {
						const failure = classify(error)
						if (failure.resetThread) resumeId = undefined
						if (!failure.retry || attempt >= SCHEDULED_MAX_ATTEMPTS)
							throw new TurnFailed(failure)
						const delayMs = failure.retryAfterMs * attempt
						console.warn(
							`[scheduler] ${job.id} "${job.name}" attempt ${attempt}/${SCHEDULED_MAX_ATTEMPTS} failed (${failure.kind}); retrying in ${delayMs}ms:`,
							error,
						)
						if (delayMs > 0) await sleep(delayMs)
					}
				}
			}
			let result = await runScheduledTurn(
				[await nameNote(user), input].filter(Boolean).join("\n\n"),
			)
			clearUsagePause(user, personal.agent)
			for (let continuations = 0; ; continuations++) {
				const nudge = earlyStopContinuation({
					text: result.text,
					steps: subturnSteps,
					requests: [job.task],
					waitingOnUser: false,
					continuations,
					withheldFiles: result.files.map(file => file.name),
				})
				if (!nudge) break
				console.log(
					`[scheduler] ${job.id} auto-continuing (${continuations + 1}/${MAX_CONTINUATIONS}): ${nudge.reason}`,
				)
				const previous = result
				const next = await runScheduledTurn(
					nudge.prompt,
					previous.threadId,
				)
				const resolved = resolveContinuationFiles(previous, next, {
					reason: nudge.reason,
					steps: subturnSteps,
				})
				result = { ...next, ...resolved }
			}
			const silent =
				result.text.trim() === "[SILENT]" && !result.files.length
			console.log(
				`[scheduler] ${job.id} "${job.name}" ran${silent ? " (silent)" : ""}`,
			)
			if (silent) return "done"
			const footer = showAttribution
				? formatAttribution(result.attribution ?? currentAttribution)
				: undefined
			await postTo(
				client,
				target,
				`${label}\n\n${result.text}`,
				user,
				footer,
			)
			await uploadFiles(
				client,
				target.channel,
				target.threadTs,
				result.files,
				await postAs(user),
			).catch(error =>
				console.error(`[scheduler] ${job.id} upload failed`, error),
			)
			void afterTurn(config, user, {
				place: `scheduled task "${job.name}"`,
				thread: `${job.channel}:${job.threadTs}`,
				messages: `[scheduled] ${job.task}`,
				reply: result.text,
			}).catch(() => {})
			return "done"
		} catch (error) {
			const failure =
				error instanceof TurnFailed ? error.failure : classify(error)
			console.error(
				`[scheduler] ${job.id} "${job.name}" failed (${failure.kind}):`,
				error,
			)
			const pauseable =
				failure.kind === "usage_limit" ||
				failure.kind === "free_limit" ||
				failure.kind === "auth" ||
				failure.kind === "claude_auth" ||
				failure.kind === "agy_auth"
			if (pauseable) {
				const pauseAgent = agentName ?? config.agent
				pauseForUsageLimit(user, failure, pauseAgent)
				await notifyPauseOnce(pauseAgent, failure.message)
				// Replayed (as a backup) only when it's known to have done nothing outside.
				if (acted || watched.actions.length) {
					console.warn(
						`[scheduler] ${job.id} "${job.name}" stopped part way after: ${watched.actions.join("; ") || "the agent had started working"}`,
					)
					return "partial"
				}
				return "paused"
			}
			if (!willRetry(job))
				await postTo(
					client,
					target,
					`${label}\n\n:warning: This scheduled task failed. ${failure.message}`,
					user,
				).catch(() => {})
			return "failed"
		} finally {
			watched.stop()
			clearTurnAttribution(turnTarget)
		}
	}

	const missed = async (job: Job) => {
		const target = await jobTarget(client, job)
		const due = new Intl.DateTimeFormat("en-GB", {
			timeZone: job.timezone,
			dateStyle: "medium",
			timeStyle: "short",
		}).format(new Date(job.at!))
		await postTo(
			client,
			target,
			`_:alarm_clock: ${job.name}_\n\n:warning: Didn't run: ${systemName()} was offline when this was due (${due}). Ask again if you still need it.`,
			{ teamId: job.teamId, userId: job.userId },
		)
	}

	return { run, missed }
}
