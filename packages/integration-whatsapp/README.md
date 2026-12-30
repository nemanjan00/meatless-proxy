# @mp/integration-whatsapp

The first-party WhatsApp integration ([spec](../../docs/spec.md#whatsapp)), over Meta's official
[Cloud API](https://developers.facebook.com/documentation/business-messaging/whatsapp/). It implements `Integration` from
`@mp/mcp`: an MCP server whose tools act as the employee's business number, signed notifications turned into events, and
who wrote them. One-to-one chats only.

## API

`createWhatsAppIntegration({ secrets: { accessToken, appSecret, phoneNumberId, businessAccountId? }, fetch?, baseUrl?, logger?, retry?, sleep? })`:

- `createMcpServer()`: the tools `send_message`, `reply`, `react`, `list_templates`, `send_template`, `read_messages`,
  `get_file`, `upload_file`. The last three work in the harness only (`packages/server/src/integrations/whatsapp-tools.ts`).
- `handleWebhook(req)`: Meta's check of the address (`GET`, with the word `verifyTokenFor(appSecret, phoneNumberId)`), and
  its notifications (`POST`, signed with the app's secret).
- `resolveUser(id)`: the name, number and username from the person's own message. Always a `stranger`: WhatsApp says
  nothing about who someone is, so the harness links them only by an id an admin gave.
- `downloadFile`, `uploadFile`, and `client`.

Building blocks: `mapNotification`, `verifySignature`, `recipient`, `sendAs`, `markdownToWhatsApp`, `splitMessage`.

- **Retries.** A rate limit (codes 4, 80007, 130429, 131056) is waited out, for sends too: Meta didn't send. After a 5xx
  or a network error only reads are tried again, since a message may have gone out.
- **The token** goes to the Graph API and, for downloads, to Meta's file hosts only. It is redacted from errors.
- **Conversations.** A reply names only the message it answers, so the messages seen and sent are remembered (10,000): a
  reply lands in its conversation and shows what it answers.
- **People** may hide their number. They are then known by their id for the business (`RS.1349…`), which is also where
  messages to them go.

## Events

| Event | When |
|-------|------|
| `message.direct` | a message, with its text, file, place, contact card or the button they pressed |
| `message.edited` | an edit (Meta sends these only for some numbers) |
| `reaction.added` | an emoji on a message |
| `message.failed` | WhatsApp accepted a message of the employee's and could not deliver it, with Meta's reason |

## Setup

Use the guided setup on the employee's page (Integrations → WhatsApp). What it needs from
[Meta's dashboard](https://developers.facebook.com/apps):

1. A Business app with the WhatsApp product, and a phone number that isn't used in the WhatsApp app (API Setup). Copy its
   **Phone number ID** and the **WhatsApp Business Account ID**.
2. The app's secret (App settings → Basic).
3. A **system user** (Business settings) with the app and the WhatsApp account, and a token for it that doesn't expire, with
   `whatsapp_business_messaging` and `whatsapp_business_management`.
4. Once per app: the callback URL and verify token the page shows (WhatsApp → Configuration), subscribed to `messages`.

| Secret (scope: the employee) | What |
|------------------------------|------|
| `WHATSAPP_PHONE_NUMBER_ID` | makes the number this employee's |
| `WHATSAPP_ACCESS_TOKEN` | may be deployment-wide |
| `WHATSAPP_APP_SECRET` | may be deployment-wide |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | optional: lists templates |

Meta's [terms](https://www.whatsapp.com/legal/business-solution-terms) don't allow AI providers to offer a general assistant
as the service itself. Check them for how you use an employee.

## Tests

`npx vitest run packages/integration-whatsapp`, against a fake Graph API (`test/fake-graph.ts`). Nothing reaches Meta.
