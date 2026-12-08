# Working with AI employees in Slack

Your company's AI employees work in Slack like everyone else. Each one is its
own Slack app with its own name, so you always know who you're talking to.
You don't need to open anything else: ask in Slack, get the answer in Slack.

This guide uses a made-up employee, **Foxy**, who looks after releases.
Yours have their own names and jobs.

## They are AI

An AI employee is not a person. It reads what you write, does the work itself
(writes code, drafts documents, looks things up, runs things), and tells you
when it's stuck or needs something from you. It can be wrong: check what
matters, and tell it when something's off. It never merges or deploys on its
own.

## How to ask

There are three ways, and they all end up in the same place.

**Send it a DM.** Find the app (Foxy) in Slack and write in its Messages tab,
in plain words, as you would to a colleague:

> Can you draft the release notes for 2.4? Group them by team.

It reacts 👀 when it picks your message up, and answers in the same DM.

**Mention it in a channel.** In a channel it's in, write `@Foxy` and your
question. It answers in the thread, and keeps following that thread: reply
there with more details or follow-ups, no need to mention it again.

> @Foxy the deploy of #482 failed, can you see why?

If it isn't in a channel yet, anyone can add it with `/invite @Foxy`.

**Use its slash command** from anywhere in Slack:

| You type | What happens |
|---|---|
| `/foxy help` | What Foxy does and how to ask (only you see it). |
| `/foxy status` | Your open requests and where each one stands (only you see it). |
| `/foxy draft the release notes for 2.4` | Foxy starts a DM with you about it and answers there. |

## Your first message

The first time you write to an employee, it sends you a short welcome in a DM:
what it does, a few things you can ask it, and how to reach it. That's a
one-time note; after it, it answers what you asked.

## The Home tab: everything that's yours

Open the app and click **Home**. It shows only you:

- **Your requests**, newest first, and where each one is: *Working on it*,
  *Waiting on you* (it asked you something), *Done* or *Stopped*, with a link
  to the conversation.
- **Shared with you**: reports and pages it made for you, apps it's running
  for you, and forms waiting for your answer.
- **Proposals you asked for** that still wait for a decision.
- **How to ask**, and examples of what to ask it.

It updates when you open it and when one of your requests changes.

## Answering its questions

When it needs a choice, an approval or a few details, it asks with a small
form in Slack: fields to fill and buttons such as **Submit**, **Approve** or
**Reject**. Fill it in and press the button. The first answer counts, and
the form then shows what was answered.

## Links it shares

Employees share their work as links: a report or dashboard
(`https://vegan.example.com/a/…`), or an app they're running
(`https://…preview…/`). Open them in your browser.

- **The first time**, you're asked to **Sign in with Slack**. After that you
  stay signed in.
- **Who can open a link** is decided when you open it: it may be shared with
  you by name, with the channel it was posted in (members of that channel can
  open it, and stop being able to when they leave), or with the whole company.
  If you can't open one, ask the employee to share it with you.
- **Previews in Slack.** A link to a report or app shows a small card (title,
  what it is, who made it, who can open it) only when everyone in that
  conversation may open it. In a channel, a private report shows as a plain
  link, so nothing private shows to people who can't see it.
- **Personal links** (made for you only, opening without sign-in) come in a
  DM, never in a channel. Don't forward them: whoever opens one acts as you.

## Tips

- **One request per message** gets you the clearest answer. In a thread,
  keep talking about the same thing; start a new message for something new.
- **Say what "done" looks like**: "a short summary in this thread",
  "a merge request", "a CSV I can open in Sheets".
- **Correct it** when it's wrong, in the same thread: "not 2.3, the 2.4
  branch". It picks up from there.
- **Reactions are feedback.** 👍 or 👎 on its replies tells the people who
  look after it what works.
- **Files work both ways**: share a file or screenshot with it in Slack, and
  it can share files and images back.

## When something seems stuck

- `/foxy status` (or its Home tab) shows whether it's still working, waiting
  on you, or done.
- If it's waiting on you, look for its question in the conversation.
- If nothing moves for a long time, ask in the thread ("still on it?") or
  tell whoever runs the employees at your company.
