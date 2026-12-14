import { contextFooterBlock } from "../attribution"
import type { SlackClient } from "./api"

/** Null means no send was attempted. MCP only accepts plain Markdown messages. */
export async function nativeSend(
	client: SlackClient,
	token: string,
	args: Record<string, unknown>,
	footer?: string,
): Promise<
	| (Awaited<ReturnType<SlackClient["apiCall"]>> & Record<string, unknown>)
	| null
> {
	const { channel, text, thread_ts, reply_broadcast, ...other } = args
	if (
		Bun.env.SLACK_MCP_SEND !== "true" ||
		Object.keys(other).length ||
		typeof channel !== "string" ||
		typeof text !== "string" ||
		!text ||
		(thread_ts !== undefined && typeof thread_ts !== "string") ||
		(reply_broadcast !== undefined && typeof reply_broadcast !== "boolean")
	)
		return null
	const message = footer ? `${text}\n\n_${footer}_` : text
	if (message.length > 5000) return null

	// Never retry via chat.postMessage after dispatch. A lost response can mean delivery.
	let context: { message_ts: string; channel_id: string }
	try {
		const response = await fetch("https://mcp.slack.com/mcp", {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(20000),
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "slack_send_message",
					arguments: {
						channel_id: channel,
						message,
						thread_ts,
						reply_broadcast,
					},
				},
			}),
		})
		const { result } = (await response.json()) as {
			result?: { isError?: boolean; content?: { text: string }[] }
		}
		if (!response.ok || result?.isError || !result?.content?.[0])
			throw new Error()
		context = JSON.parse(result.content[0].text).message_context
		if (!context?.message_ts || !context.channel_id) throw new Error()
	} catch {
		throw new Error(
			"Slack MCP did not confirm delivery. Check Slack before resending.",
		)
	}
	const sent = {
		ok: true,
		channel: context.channel_id,
		ts: context.message_ts,
	}
	if (!footer) return sent
	// Restore the normal context block on the same message, keeping Slack’s native badge.
	try {
		const updated = await client.apiCall("chat.update", {
			token,
			channel: sent.channel,
			ts: sent.ts,
			text,
			blocks: [{ type: "markdown", text }, contextFooterBlock(footer)],
		})
		if (updated.ok) return { ...updated, ...sent }
	} catch {
		/* The original already includes the model. */
	}
	console.warn(
		"[slack] Kept inline model attribution after formatting failed",
	)
	return sent
}
