# This repository is public

- Anyone can read what is pushed here at once, branches and pull requests included, and may copy it before it is removed.
- Keep the owner's health details, machine names, addresses and account details out of code, tests, commit messages, issues and pull requests.
  Use made-up data in tests, and never paste output from the real journal or its logs.
- Report a security problem to the owner privately, never in an issue or a pull request.

# Migration rules

- Rebuild tables only inside the runner's procedure in [Why it is this way](docs/design.md#why-it-is-this-way).
  Drop dependent views before dropping the old table and recreate them after renaming the replacement.
  Recreate indexes that the table drop removed in the same migration.

# Data home

- Set `HEALTH_HUB_HOME` to a temporary directory before running `hh` or the service while developing or reviewing.
  The default, `~/.health-hub/`, may hold a real archive.

# Wording sent to assistants

- Change the connection instructions, tool descriptions or `docs/guide.md` only with matched before and after runs of the [assistant evaluation](docs/assistant-eval.md).
- Do not add wording for a single observed misstep.
  Add it when the behavior recurs or a scenario fails, because every added sentence is sent in every conversation.
