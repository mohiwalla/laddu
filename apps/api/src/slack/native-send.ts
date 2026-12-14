import type { SlackClient } from "./api"

/** Web API text uses mrkdwn. Keep formatting-sensitive posts on that renderer. */
export function needsMrkdwn(text: unknown) {
	return typeof text === "string" && /[*~]|<[^>]+\|[^>]+>/.test(text)
}

const uncertain = () =>
	new Error(
		"Slack MCP did not confirm delivery. Check Slack before resending.",
	)

type Envelope = {
	error?: { message?: string; data?: { error?: string } } | string
	result?: { isError?: boolean; content?: { text: string }[] }
}

function rejection({ error, result }: Envelope) {
	if (error)
		return typeof error === "string"
			? error
			: (error.data?.error ?? error.message)
	const text = result?.content?.[0]?.text
	if (!result?.isError || !text) return
	try {
		return JSON.parse(text)?.error
	} catch {
		return text.trim()
	}
}

/** Null means the Web API can safely send this message. */
export async function nativeSend(
	token: string,
	args: Record<string, unknown>,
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
	if (text.length > 5000) return null

	// A lost response can mean delivery. Only a definite channel refusal permits fallback.
	let response: Response
	let body: Envelope
	try {
		response = await fetch("https://mcp.slack.com/mcp", {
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
						message: text,
						thread_ts,
						reply_broadcast,
					},
				},
			}),
		})
		body = (await response.json()) as Envelope
	} catch {
		throw uncertain()
	}
	const code = rejection(body)
	if (code === "mcp_externally_shared_channel_restricted") return null
	if (
		code === "invalid_auth" ||
		code === "account_inactive" ||
		code === "token_revoked"
	) {
		throw Object.assign(new Error(code), { data: { error: code } })
	}
	const { result } = body
	if (!response.ok || body.error || result?.isError || !result?.content?.[0])
		throw uncertain()
	try {
		const context = JSON.parse(result.content[0].text).message_context
		if (!context?.message_ts || !context.channel_id) throw uncertain()
		return { ok: true, channel: context.channel_id, ts: context.message_ts }
	} catch {
		throw uncertain()
	}
}
