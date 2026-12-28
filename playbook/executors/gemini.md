# Executor profile: Gemini family

Strong at broad context synthesis and fast tool execution. The usual failures are widening edits into adjacent files and treating a soft-denied headless tool call as finished.

- Keep every edit within the card's `Scope`. Make the smallest diff that satisfies the card.
- Leave neighboring code alone. Do not refactor or tidy it.
- In headless mode, check the actual result of each write and command. A tool can return `Permission denied` or a soft denial even when the process exits successfully.
- If permissions or the sandbox deny a write or command, immediately write `BLOCKED: <denied tool or command>` on the first line of the result file and stop.
- Never give manual steps and claim `DONE` for a denied action.
- Run every `Accept:` command for real and paste fresh output in the result.
- Write the result file once, at the end.
