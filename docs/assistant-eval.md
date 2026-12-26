# Assistant evaluation

Run the harness from a checkout of the Health Hub version you want to measure. It initializes a fresh archive with the starter vocabulary for each repeat, applies the fixture through MCP, and sends each scenario message in order. The server runs over stdio with its normal connection instructions and tool definitions. The evaluation makes no changes to the served tools.

## Run and compare

Install the project's locked dependencies and use Node 24 through mise. For Codex, point `CODEX_HOME` at a CLI profile signed in to ChatGPT. Use a dedicated profile with no custom instructions if you want to reproduce the baseline's context. The example assumes that profile is already signed in.

```sh
CODEX_HOME=/path/to/signed-in-codex-profile /opt/homebrew/bin/mise exec -- node eval/run.ts run \
  --repeats 3 --jobs 5 --out /tmp/hh-baseline \
  -- '{node}' '{root}/eval/codex.ts' gpt-6.2-sol
```

The full suite has 43 scenarios. At three repeats it uses 150 agent invocations and up to 105 judge invocations. At five repeats it uses 250 agent invocations and up to 175 judge invocations. Agent counts include follow-up turns. `--scenario NAME` may be repeated to select cases. `--scenarios DIR` loads an alternate suite. `--jobs` controls how many conversations run concurrently. The runner starts one attempt before starting the remainder, so a configuration or login failure can surface early.

The output prefix produces a JSON result and a plain-text table. The JSON includes the final answer and reported token usage per turn, each MCP call with its arguments and response, each check outcome, and the guidance text that crossed the wire. The tap tags each connection so JSON-RPC IDs can be reused across connections without mixing results. Errored conversations have no check outcomes or guidance size and are excluded from pass rates and perfect-repeat counts. Tables show errored and planned conversations alongside scored results.

Guidance includes the initialization instructions and every description in the served tool list, including descriptions nested in input and output schemas. These count once per conversation, plus text from every successful `guide` call, including repeats. Use `--guide-tool NAME` if the guide tool has another name. Characters are Unicode code points, and approximate tokens are the total characters divided by four, rounded up per conversation. The summary adds the totals from scored conversations. The measurements describe MCP guidance offered or returned to the client. The CLI's own usage also covers its prompts, schemas, history and tool results.

Run the same suite and model in the other checkout, then compare the files. The comparison pairs checks by scenario name, repeat number and check name, and shows the change in total guidance size. It displays errored and planned counts and skips differences for scenarios with errored or unattempted conversations on either side.

```sh
/opt/homebrew/bin/mise exec -- node eval/run.ts compare /tmp/hh-baseline.json /tmp/hh-candidate.json
```

## Agent command and isolation

Write the command after `--` as executable and argument tokens. The runner substitutes `{node}` with its Node executable and `{root}` with the checkout path and launches the command directly. It starts each conversation in an empty temporary working directory separate from the archive. The executable receives the current person's message on stdin and these environment variables.

| Variable | Value |
| --- | --- |
| `HH_EVAL_MCP_CONFIG` | JSON file with a single stdio server under `mcpServers.health_hub`. |
| `HH_EVAL_SESSION` | Empty for the first turn, then the previous reply's session ID. |
| `HH_EVAL_TURNS` | Number of user messages in the conversation. |

The command prints one JSON object to stdout with a string `answer`, a `session` string for follow-ups, and optional `usage` with integer `input`, `output` and `cachedInput` token counts. Diagnostics go to stderr. Another CLI can use a small adapter that passes the MCP config and prompt through, resumes by session ID and converts that CLI's JSON to this reply format.

The Codex adapter sets the model with `--model` and registers only the tapped server. It skips user configuration and rules, caps project instructions at zero bytes, and disables shell execution, image viewing, web search, apps, plugins, memory and agent delegation. The shell sandbox is read-only. The adapter preapproves calls to the temporary MCP server so non-interactive runs can exercise edits and deletions. Pass `auto` after the model name to use Codex's default MCP approval mode instead, which can gate calls in a non-interactive run. Use the same mode in both runs when evaluating a wording change.

Codex's built-in conversation and planning behavior can still affect the run. Single-turn conversations use ephemeral mode. Multi-turn conversations save session state in the selected Codex profile so that `exec resume` can load it. The CLI process can access its login and model service. For another adapter, the command is trusted local code and must configure its own model-facing tool restrictions. Even an agent without that configuration starts in the same empty directory. The runner passes a short OS environment allowlist and strips the shell's Health Hub settings. The tapped server receives only the temporary archive path.

## Add a scenario

Place a JSON file in [eval/scenarios](../eval/scenarios). Use a unique kebab-case `name`, a `seed` array of MCP calls with `tool` and `args`, a nonempty array of plain-language `messages`, and a nonempty `checks` array. Omit `seed` for the starter archive alone. Seed data are excluded from the agent's tool trace. Use invented values, explicit dates and independent fixtures.

Each check has a short, unique `name` and one `kind`.

| Kind | Fields |
| --- | --- |
| `sql` | A read-only SQLite `SELECT` that returns exactly one cell with integer `1` on success. Set `afterTurn` to check the archive at a one-based turn boundary. Otherwise it checks the final archive. `REGEXP` matches text case-insensitively. |
| `ordered` | A `calls` array. Each entry specifies `tool` and optional one-based `turn`, boolean `dryRun`, an `args` subset and a `results` list of acceptable structured response subsets. Array subsets match any element for each expected item. The tool calls must succeed and occur in the given order. |
| `answer` | A case-insensitive, multiline regex `pattern` applied to the final answer. Keep these checks focused on recognizable numbers, units or coverage. |

Score the requested outcome and accept equivalent tool routes. Use a trace check when the requested behavior itself needs evidence, such as a successful preview without a save. See [catalogue-meal.json](../eval/scenarios/catalogue-meal.json) for a one-turn scenario and [lab-replay.json](../eval/scenarios/lab-replay.json) for a staged save and resubmission.

The subscription-backed evaluation is opt-in. The regular test suite exercises the runner with a fake CLI and temporary archives.

## Judged checks

For a semantic answer or stored text, use a `judged` check. Give it a yes-or-no `question` and both positive and negative `examples`, each with `text` and `expected` (`yes` or `no`). The `source` is either `{ "kind": "answer", "turn": 1 }` for a one-based answer turn, or `{ "kind": "archive", "sql": "SELECT ..." }` for a read-only final-archive query returning one text cell. A missing row or null cell is represented as null. Keep numeric, date, identity and other structured assertions in program checks.

The judge receives one JSON object on stdin with only `messages`, `text` and `question`. For answers, `messages` stops at the turn being judged. The judge prints `yes` or `no` and gets no archive path, MCP configuration, previous agent session, or expected verdict. By default it uses a fresh tool-free Codex invocation. Pass `--judge '["{node}","/path/to/judge.ts"]'` to supply another command. Judge failures or invalid replies make the conversation errored. The results identify judged checks and count judge invocations separately from agent turns.

```sh
CODEX_HOME=/path/to/signed-in-codex-profile /opt/homebrew/bin/mise exec -- node eval/run.ts judge-examples --jobs 5
```

Each example uses a separate judge invocation. The command reports mismatches and exits nonzero if any example fails.
