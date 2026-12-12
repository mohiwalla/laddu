/**
 * The agents laddu can run a turn on, one per person (picked on the Home tab, see preferences.ts):
 * Codex on their own ChatGPT plan (native app-server), Claude Code on their own Claude plan
 * (headless `claude`), Antigravity on their own Google account (over ACP), or OpenCode's free
 * models (over ACP).
 * Everything for a person runs on their pick, background memory reviews included.
 */
import { listAgyModels, runAgyTurn } from "./agy"
import { listClaudeModels, runClaudeTurn } from "./claude"
import { listCodexModels, runCodexTurn } from "./codex"
import { listOpenCodeModels, runOpenCodeTurn } from "./opencode"
import { beforeTurn, trackTurn } from "./shared"
import type { BotConfig } from "../config"
import type { ModelOption, TurnOptions, TurnResult, TurnUser } from "./turn"

export type AgentId = "codex" | "claude" | "agy" | "opencode"

export const AGENTS: Record<
	AgentId,
	{
		name: string
		/** What it runs on, for the Home tab. */
		plan: string
		/** The models this person can pick. */
		listModels: (
			config: BotConfig,
			user: TurnUser,
		) => Promise<ModelOption[]>
		runTurn: (options: TurnOptions) => Promise<TurnResult>
	}
> = {
	codex: {
		name: "Codex",
		plan: "Your ChatGPT plan",
		listModels: listCodexModels,
		runTurn: runCodexTurn,
	},
	claude: {
		name: "Claude Code",
		plan: "Your Claude plan",
		listModels: listClaudeModels,
		runTurn: runClaudeTurn,
	},
	agy: {
		name: "Antigravity",
		plan: "Your Google account",
		listModels: listAgyModels,
		runTurn: runAgyTurn,
	},
	opencode: {
		name: "OpenCode",
		plan: "Free models",
		listModels: () => listOpenCodeModels(),
		runTurn: runOpenCodeTurn,
	},
}

export const isAgent = (value: unknown): value is AgentId =>
	typeof value === "string" && Object.hasOwn(AGENTS, value)

/**
 * Runs the turn on the agent its config names (configFor() in preferences.ts sets it per person),
 * after bringing what others shared with them in line with what they may have now.
 */
export function runTurn(options: TurnOptions): Promise<TurnResult> {
	// Every turn (in a thread, scheduled, an automation) is tracked, so revoking a key it could
	// read stops it.
	return trackTurn(options.user, options.signal, async signal => {
		await beforeTurn(options.user, options.slack?.keyChoice)
		signal.throwIfAborted()
		return AGENTS[options.config.agent].runTurn({ ...options, signal })
	})
}
