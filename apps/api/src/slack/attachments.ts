/**
 * Files between Slack and Codex: attachments are downloaded for Codex to read, and files Codex
 * leaves in its outbox are uploaded to the thread.
 */
import type { App } from "@slack/bolt"
import type { TurnFile } from "../agent/turn"
import type { SlackAttachment } from "./context"

type WebClient = App["client"]

/** Keeps the original name (and so the extension tools rely on) but makes it safe as a path. */
const safeName = (name: string) =>
	name
		.replace(/[^\w.-]+/g, "_")
		.replace(/^\.+/, "")
		.slice(-100) || "file"

async function fetchAttachment(
	url: string,
	token: string,
	mimetype: string,
): Promise<Uint8Array> {
	const response = await fetch(url, {
		headers: { authorization: `Bearer ${token}` },
	})
	// Without access Slack answers 200 with its HTML sign-in page.
	const type = response.headers.get("content-type") ?? ""
	const signInPage = type.startsWith("text/html") && mimetype !== "text/html"
	if (!response.ok || signInPage)
		throw new Error(`HTTP ${response.status} ${type}`)
	return response.bytes()
}

/**
 * Fetches each attachment with the bot token (needs `files:read`), falling back to the requester's
 * user token for files from DMs or channels the bot isn't in. Ones that fail are skipped, not fatal.
 */
export async function downloadAttachments(
	token: string,
	attachments: SlackAttachment[],
	fallbackToken?: string | null,
): Promise<TurnFile[]> {
	const results = await Promise.all(
		attachments.map(async (attachment): Promise<TurnFile | null> => {
			try {
				let data: Uint8Array
				try {
					data = await fetchAttachment(
						attachment.url,
						token,
						attachment.mimetype,
					)
				} catch (error) {
					if (!fallbackToken) throw error
					data = await fetchAttachment(
						attachment.url,
						fallbackToken,
						attachment.mimetype,
					)
				}
				return {
					// Prefixed with the Slack file ID: two attachments can share a name.
					fileName: `${attachment.id}-${safeName(attachment.name)}`,
					title: attachment.title,
					data,
					image: attachment.image,
				}
			} catch (error) {
				console.warn(
					`[attachments] could not download ${attachment.id} (${attachment.title}):`,
					error,
				)
				return null
			}
		}),
	)
	return results.filter(file => file !== null)
}

/**
 * Uploads files as one message, in a thread or (no `threadTs`) the channel (needs `files:write`),
 * wearing the name and picture the person gave laddu (`as`, appearance.ts).
 */
export async function uploadFiles(
	client: WebClient,
	channel: string,
	threadTs: string | undefined,
	files: { name: string; data: Uint8Array }[],
	as: { username?: string; icon_url?: string } = {},
): Promise<void> {
	if (!files.length) return
	const uploaded = await Promise.all(
		files.map(async ({ name, data }) => {
			const { upload_url, file_id } =
				await client.files.getUploadURLExternal({
					filename: name,
					length: data.length,
				})
			const response = await fetch(upload_url!, {
				method: "POST",
				body: data,
			})
			if (!response.ok)
				throw new Error(
					`Uploading ${name} failed: HTTP ${response.status}`,
				)
			return { id: file_id!, title: name }
		}),
	)
	await client.files.completeUploadExternal({
		files: uploaded as [(typeof uploaded)[number], ...typeof uploaded],
		channel_id: channel,
		...(threadTs ? { thread_ts: threadTs } : {}),
		// Slack takes these (chat:write.customize); the SDK's types don't list them yet.
		...(as as object),
	})
}
