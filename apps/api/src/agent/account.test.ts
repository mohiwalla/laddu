import { expect, test } from "bun:test"
import { noticeMessage } from "../slack/system"
import { SECURITY_URL } from "./account"

test("ChatGPT security settings link uses the device code sign-in anchor", () => {
	expect(SECURITY_URL).toBe(
		"https://chatgpt.com/settings/security#security-device-code-sign-in",
	)
	const { blocks } = noticeMessage({
		title: "Connect your ChatGPT account",
		steps: [
			`Turn on *device code sign-in for Codex* in <${SECURITY_URL}|ChatGPT security settings> (once).`,
		],
	})
	const list = blocks.find(block => block.type === "rich_text")
	expect(JSON.stringify(list)).toContain(
		JSON.stringify({
			type: "link",
			url: "https://chatgpt.com/settings/security#security-device-code-sign-in",
			text: "ChatGPT security settings",
		}),
	)
})
