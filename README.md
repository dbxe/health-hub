# health-hub

A health journal you keep by talking to your AI assistant.

I log food by telling ChatGPT what I ate or sending it a photo. Lab reports go in the same way, and my watch's sleep, steps and workouts arrive on their own. It all lands in one database on my Mac, so an assistant can look across everything at once, tell me what it notices and suggest something concrete to change.

> "Dinner: 150 g chicken thigh, 200 g rice, half a pack of tofu, a tablespoon of soy sauce."
>
> "Log my usual breakfast."
>
> "On days I used the sauna after 7 pm, how did I sleep?"

There is no app. Your assistant is the interface, and health-hub gives it tools over the [Model Context Protocol](https://modelcontextprotocol.io). The assistant reads the photo or the PDF and makes the estimates. Health-hub checks the numbers, converts units, stores them and does the arithmetic. It keeps estimates apart from measured values, and it says when a total is incomplete instead of treating a missing value as zero.

[The guide](docs/guide.md) shows what you can ask for.

## Where your data goes

Your records are stored in a SQLite database on your own machine. Whatever the assistant sends or reads also passes through its provider, such as OpenAI. Connecting an assistant from outside your machine puts the service on the public internet, behind a sign-in that only your approval secret completes. Read [the design note](docs/design.md) for the known limits before you do that.

Health-hub stores records and describes them. It is not a medical device, and what an assistant makes of your data is not medical advice.

## Try it

You need Node 24.10 or later (24.x) and Bun 1.4.5; [mise](https://mise.jdx.dev) sets up both.

```sh
mise install
mise exec -- bun install
mise exec -- bun run hh init --time-zone Europe/Paris --day-start-hour 4
```

Put your own time zone in the last command. A journal day starts at the hour you choose there, and that can't be changed later.

Then point an MCP client on the same machine at the server. Give it the full path that `mise which node` prints as the command, and the full path of `src/server.ts` as its argument. Your records go in `~/.health-hub`. To keep them somewhere else, set `HEALTH_HUB_HOME` for both the command above and the client.

To use it from ChatGPT, bring in watch data or set up nightly backups, follow [the operations guide](docs/operations.md). It assumes a Mac and Tailscale. Watch data comes through an Android phone, and sleep and workouts are accepted only from the Fitbit app.

## Status

I built this for myself, for one person on one Mac, and I use it with ChatGPT. I share it as it is. You are welcome to use it, fork it or take ideas from it, but I may not answer issues or take changes.

To work on it, run `mise exec -- bun run typecheck` and `mise exec -- bun run test`, and read [AGENTS.md](AGENTS.md) first.

[MIT license](LICENSE). To report a security problem, see [SECURITY.md](SECURITY.md).
