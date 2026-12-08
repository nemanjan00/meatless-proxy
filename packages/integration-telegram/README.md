# @mp/integration-telegram

The first-party Telegram integration ([spec](../../docs/spec.md#integrations)). It has three parts:

- An MCP server with Telegram tools. They act as the employee's bot, over the
  [Bot API](https://core.telegram.org/bots/api).
- Webhook updates in, verified by their secret token and turned into events.
- User lookup, for matching Telegram users to contacts, and file downloads and uploads for the harness.

It implements `Integration` from `@mp/mcp`. The server (`packages/server/src/integrations`) builds one instance per
employee from that employee's secrets, connects its MCP server in-process, and mounts the webhook at
`/webhooks/telegram/<employee>` (and `/webhooks/telegram` for a deployment-wide bot).

## API

`createTelegramIntegration({ secrets: { botToken, webhookSecret }, fetch?, baseUrl?, clock?, logger?, retry?, sleep? })`
returns a `TelegramIntegration` (an `Integration` named `telegram`):

- `createMcpServer()`: a fresh SDK `McpServer` with the [tools](#tools). In the harness they are `mcp.telegram.<tool>`.
- `handleWebhook(req)`: checks the secret token and returns `{ status, body, events }`. See [updates in](#updates-in).
- `resolveUser(userId)`: `{ handle: { system: 'telegram', id }, name?, displayName?: '@username', aliases?: [username],
  bot? }`, from the updates the instance has seen (no API call), else `getChat`, which only knows people who messaged
  the bot. Unknown: `null`.
- `downloadFile(fileId, { maxBytes?, name?, signal? })`: `getFile`, then the file, at most 20 MB (Telegram's limit for
  bots). Returns `{ id, uniqueId?, name, size, bytes }`.
- `uploadFile({ bytes, filename, chat_id, mime?, reply_to_message_id?, message_thread_id?, caption? })`: images (png,
  jpeg, webp, at most 10 MB) with `sendPhoto`, anything else with `sendDocument` (at most 50 MB). Empty and too large
  files are refused before any call. Returns `{ chat_id, message_id, subject, sent_as }`.
- `me()`: `getMe`, looked up once.
- `client`: the Bot API client.

Building blocks: `createTelegramClient`, `mapTelegramUpdate`, `verifyTelegramSecret`, `ConversationMap`,
`markdownToTelegramHtml`, `splitMessage`, `escapeHtml`, `escapeMarkdownV2`, `createTelegramMcpServer`, `sendText`,
`failure`, and the limits (`TELEGRAM_FILE_MAX_BYTES`, `TELEGRAM_UPLOAD_MAX_BYTES`, `TELEGRAM_PHOTO_MAX_BYTES`).

### Bot API client

- Every method is a `POST` with a JSON body (multipart for uploads) to `{baseUrl}/bot<token>/<method>`. The default
  `baseUrl` is `https://api.telegram.org`; a [self-hosted Bot API server](https://github.com/tdlib/telegram-bot-api)
  works the same (the server's `TELEGRAM_API_URL`). `fetch` is injectable; tests never touch the network.
- The token is part of every URL, so it is redacted from every error message, and never logged.
- `ok: false` throws `MpError('integration_request')` with `details.error_code` and `details.description`
  (`telegramErrorCode`, `telegramErrorDescription`).
- **Flood control**: a 429 waits out `parameters.retry_after`, then retries, for writes too (Telegram didn't execute
  it). Longer than `retry.maxDelayMs` (30 s), or out of attempts (`retry.attempts`, 3): `UnavailableError`.
- **5xx and network errors** are retried with exponential backoff on reads only. A write fails at once with
  `UnavailableError`, since it may have been executed; the harness journal decides what happens next.
- Downloads (`{baseUrl}/file/bot<token>/<file_path>`) don't follow redirects, accept only plain file paths, and stop
  at the size limit, declared or actual (`LimitError`).

## Tools

Results are compact JSON. Failures are `isError` results `{ error, message, hint?, retryable? }`, where `error` is
`telegram_<code>` and `hint` says what to do (a chat the bot isn't in, a person who never messaged the bot, a reaction
Telegram doesn't allow, a message the bot can't edit).

| Tool | Bot API | Arguments | Result |
|------|---------|-----------|--------|
| `send_message` | `sendMessage` | `chat_id`, `text`, `reply_to_message_id?`, `message_thread_id?`, `format?` (`markdown`, default, or `plain`), `disable_link_preview?` | `{ chat_id, message_id, message_ids?, message_thread_id?, subject }` |
| `reply` | `sendMessage` with `reply_parameters` | `chat_id`, `message_id`, `text`, `message_thread_id?`, `format?` | as `send_message` |
| `edit_message` | `editMessageText` | `chat_id`, `message_id`, `text`, `format?` | `{ chat_id, message_id, unchanged? }` |
| `react` | `setMessageReaction` | `chat_id`, `message_id`, `emoji?` (default 👀; names such as `eyes`, `thumbsup` work) | `{ ok, emoji }` |
| `unreact` | `setMessageReaction` with none | `chat_id`, `message_id` | `{ ok }` |
| `get_chat` | `getChat` | `chat_id` | `{ id, type, title?, username?, first_name?, last_name?, description?, bio?, is_forum? }` |
| `read_messages` | none | `chat_id`, `message_thread_id?`, `since_hours?` (24, max 168), `limit?` (50, max 200) | In the harness: the stored events of the chat, `{ messages, total, note }`. Outside it: `not_supported`. |
| `get_file` | `getFile` | `file_id`, `name?` | In the harness: saved into the employee's files, `{ path, name, mime, size, text? }`. Outside it: `{ file_id, file_unique_id, size }`. |
| `upload_file` | `sendPhoto` / `sendDocument` | `path`, `chat_id`, `reply_to_message_id?`, `message_thread_id?`, `caption?` | In the harness: `{ chat_id, message_id, subject, sent_as }`. Outside it: `not_supported` (no file store; bytes never go through the model). |

- **Formatting.** Telegram's Markdown modes fail on any stray `_` or `*`, so text is sent as HTML: everything is escaped
  (`&`, `<`, `>`), then the model's Markdown becomes Telegram's tags (`**bold**`, `_italic_`, `~~strike~~`, `` `code` ``,
  fenced blocks, `[links](https://…)` with http, https, tg or mailto only, `#` headings as bold, `-` bullets as `•`,
  `>` quotes). Snake_case and `2 * 3` stay as they are. A message Telegram still can't parse is sent again as written.
- **Long texts** are split into messages of at most 3,500 characters of Markdown (Telegram's limit is 4,096 after
  parsing), at line breaks; a code block cut in two is closed and opened again. Only the first one is a reply.
- `subject` names the conversation the message is in (below), so the harness follows it.
- **History.** Bots can't read a chat's history through the Bot API. `read_messages` says so in its description and
  reads what the harness received instead: in groups, all messages once the bot's privacy mode is off, else only
  mentions of it, replies to it and commands. The bot's own messages aren't events, so they aren't in it.

## Updates in

`POST /webhooks/telegram/<employee>` receives the bot's [updates](https://core.telegram.org/bots/api#update).

1. **Secret token**: `setWebhook`'s `secret_token` comes back in `X-Telegram-Bot-Api-Secret-Token` on every update. It is
   compared in constant time (both sides hashed first). Missing or wrong: `401`, no events. Not a POST: `405`. A body
   that isn't an update: `400`.
2. One update becomes at most one event. Everything else is acknowledged with `200` and no events, so Telegram doesn't
   resend it.

Every event has `source: 'integration:telegram'`, `dedupeKey: 'telegram:<bot id>:<update_id>'` (a resent update is
stored once), a subject, an `actor` `{ system: 'telegram', id: '<user id>' }` for people (not bots or channels), and a
text like:

```
Telegram group "Ops" (message 42, reply to message 40 by Bo (telegram 1002): "deploy?") Ana Lima (@ana, telegram 1001): prod please
```

| Update | Event type | Payload |
|--------|------------|---------|
| `message` in a private chat | `message.direct` | `chat_id, chat_type, message_id, root, user_id, username?, user_name?, text, date, is_reply, reply_to?, dm: true, files?, forwarded_from?` |
| `message` in a group that @mentions the bot, replies to its message, or is a `/command@bot` | `message.mentioned` | the same with `chat_title`, `message_thread_id?`, `topic_name?`, `mentions_app: true` |
| other replies in a group | `message.replied` | the same, `mentions_app: false`, `plainConversation: true` |
| other group messages, and `channel_post` | `message.posted` | the same; `addressedToOthers` when it opens with @mentions of others |
| `edited_message`, `edited_channel_post` | `message.edited` | the same, with the new text |
| `message_reaction` with a reaction added | `reaction.added` | `chat_id, message_id, user_id, reaction, reactions, item_is_own?` |

Ignored: the bot's own messages and reactions, service messages (joins, pins, topic changes: no text and no file),
reactions taken away, and other update types (`callback_query`, `my_chat_member`, …).

- **Conversations.** Telegram has no threads: a reply names only the message it answers. The instance remembers which
  message replies to which (and the messages its bot sent), up to 10,000, so a reply chain is one subject,
  `telegram:<chat id>/<first message id>`. A chain it hasn't seen from the start (after a restart) is keyed by the
  message replied to. A forum topic is one subject, `telegram:<chat id>/t<topic id>`; its first message isn't a reply.
- **Files**: photos (the largest size), documents, videos, animations, audio, voice and video notes are listed in the
  text as `[photo: name, telegram file <file_id>]` and in the payload's `files`, so the model knows to call `get_file`.
  Stickers read as `[sticker 👍]`.
- **Untrusted.** The harness treats every webhook event as information from people, not instructions.

## Setup

**Use the guided setup on the employee's page** (`/employees/<id>` → Integrations → Telegram). It checks the token
with `getMe`, registers the webhook with a secret token it generates, says whether the bot reads whole group
conversations, and adds the recommended trigger (`packages/server/src/setup/telegram.ts`). The steps below are the
manual fallback.

Each employee is its **own Telegram bot**, so people see who they're talking to.

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and give the bot the employee's name and a
   username ending in `bot`. BotFather answers with the bot token (`123456789:AA…`). Optionally set a picture and a
   description that says it's an AI (`/setuserpic`, `/setdescription`).
2. **Groups**: by default (privacy mode) a bot in a group sees only messages that mention it, reply to it, and
   commands. That's enough for it to answer when asked. To let it read whole conversations (for `read_messages` and
   context), send BotFather `/setprivacy`, pick the bot, choose **Disable**, then remove the bot from each group and
   add it again. Reactions in a group reach it only when it's an admin there.
3. Set the employee's secrets (scope: the employee) in *Settings → Secrets* or through the API:

   | Secret | What |
   |--------|------|
   | `TELEGRAM_BOT_TOKEN` | the token from BotFather |
   | `TELEGRAM_WEBHOOK_SECRET` | a random secret token, 1-256 characters of `A-Z a-z 0-9 _ -` |

   The same secrets with the global scope are the deployment-wide bot, for `POST /webhooks/telegram`.
4. Point the bot's webhook at the harness with the same secret token. Telegram only delivers to a public `https://`
   URL on port 443, 80, 88 or 8443:

   ```sh
   curl https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook \
     -H 'content-type: application/json' \
     -d '{ "url": "https://harness.example.com/webhooks/telegram/<employee id>",
           "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
           "allowed_updates": ["message", "edited_message", "channel_post", "edited_channel_post", "message_reaction"] }'
   ```

   `getWebhookInfo` shows where it points and Telegram's last delivery error. A bot has one webhook: setting it
   replaces any other (and stops `getUpdates` polling).
5. Add the recommended trigger, which sends DMs and mentions to the employee's router context:

   ```json
   {
     "name": "Telegram: mentions and DMs",
     "employeeId": "emp_…",
     "match": { "source": "integration:telegram", "filter": { "type": { "$in": ["message.mentioned", "message.direct"] } } },
     "target": { "type": "router" },
     "fork": false,
     "mode": "ephemeral"
   }
   ```

Until `TELEGRAM_BOT_TOKEN` resolves for an employee, its `mcp.telegram.*` tools are out of sight, and a webhook URL
whose secret isn't set answers `404`.

**Answers go back to Telegram.** When a run caused by a Telegram message it was expected to act on ends with a final
answer (not `NO_REPLY`), without answering in Telegram itself (`send_message`, `reply`, `edit_message`,
`upload_file`), the server posts it: a DM's top-level message at the DM's top level, anything else as a reply to the
message. The bot reacts 👀 to a message as soon as it sets the employee to work. A session that posts in a chat follows
that conversation, and in a DM the person's next top-level messages there for a while, as in Slack.

**People** are matched to contacts by their numeric user id (`telegram:<id>`). A contact whose Telegram handle is the
person's username (`telegram:ana`) is matched too, and gets the id added. Telegram has no email, so there is no email
match.

## Tests

`npx vitest run --project node packages/integration-telegram` runs against `test/fake-telegram.ts`, a fake Bot API as
a `fetch` function (Telegram's response shapes, multipart uploads, file downloads). They cover:

- The client: results and errors, flood control on writes, 5xx and network retries on reads only, the token never in
  a message, downloads with their limit and odd paths refused.
- Formatting: escaping, every Markdown form, code untouched, unsafe links kept as text, splitting long texts and code
  blocks.
- Updates: the secret token (missing, wrong, other methods, bodies that aren't updates), every event type, mentions by
  username, text mention, command and reply, reply chains and forum topics, files, the bot's own and service messages,
  reactions, edits and channel posts, long texts, forwarded messages; identity from updates and `getChat`.
- Every tool through a real MCP client over `InMemoryTransport`; uploads as photos and documents, refused before any
  call when empty or too large.

The live smoke test is opt-in. It makes two reads (`getMe`, `getWebhookInfo`) and changes nothing:

```sh
MP_LIVE_TELEGRAM=1 TELEGRAM_BOT_TOKEN=… npx vitest run packages/integration-telegram/test/live.test.ts
```

## Replacing

Implement `Integration` from `@mp/mcp` in another package, or point the harness at any other Telegram MCP server, then
switch the server's integration wiring (`packages/server/src/integrations/specs.ts`).
