---
name: loadmission-runner-client
description: Prepare, publish and run missions on a named LoadMission runner using the LoadMission Runner Protocol (LRP). Check its runs and collect the result and attachments in the user's project, including from a later session.
---

# LoadMission Runner Client

A *runner* is a service that executes a mission using an agent runtime called a *harness*. You act as the client. Send a self-contained package to the runner the user names and collect the result in their project. The runner can keep working after the chat closes. Its agent receives the files you package and a remote workspace. Include any instructions or inputs it needs from the conversation, project or external definitions.

## Select a runner

The client script requires Python 3.9+ on macOS or Linux, network access to the runner and its LRP management credential. It uses the Python standard library. A packaged mission can use any interpreter available to the remote harness. The CSV example uses Python 3 on both sides.

Run the commands below **from the destination project directory**. Set `SKILL_DIR` to the directory containing this `SKILL.md`. For the personal Codex installation, the setup looks like this:

```sh
SKILL_DIR="$HOME/.codex/skills/loadmission-runner-client"
lrp() { python3 "$SKILL_DIR/scripts/lrp.py" "$@"; }
lrp runners
```

Each command can also be run directly as `python3 /path/to/skill/scripts/lrp.py …`. Select the alias the user requested. To register a new alias, obtain the runner URL and a reference to its **instance management bearer**. For example, if the invoking process already has `LAB_LRP_TOKEN` in its environment:

```sh
lrp register lab https://runner.example.org --token-env LAB_LRP_TOKEN
lrp inspect --runner lab
```

Alternatively, use `--token-file /private/path/to/token` for a file containing only the token. Keep its value out of the conversation, package and repository. Use HTTPS for a remote connection. The default registry, `~/.config/lrp/runners.json`, is shared across projects. Set `LRP_RUNNERS_FILE` to use a different registry.

`inspect` reports the instance ID, harness health, supported modes and parameters. Use `inspect --runner lab --model MODEL_ID` for model-specific options. If the user chooses a model, set `parameters.model` to its ID. If omitted, the script uses the runner's advertised default when available.

## Prepare a mission

Create a dedicated directory with a `mission.json` descriptor and a `files/` subdirectory. Write the objective, inputs, steps and verifiable deliverables in `files/mission.md`. Put the executing agent's role and instructions in `files/agent.md`. Include the necessary data, scripts, skills and skill resources under `files/`. **Every regular file in this subdirectory goes into the ZIP.**

The remote agent reads those files under `package/`. It writes deliverables under `output/`, which the runner returns as attachments. An optional `result.json` at the workspace root becomes the result's `data` field. The final reply becomes `text`.

Choose a stable `mission_id` that identifies the mission in the project. Each version identifies an immutable package. A *run* is one execution of that version on a runner. For “send this mission and bring back the result”, set `schedule` to `{"immediate": true}`. The publication receipt contains the `run_id`. To install for later execution, use `null`. See the [LRP reference](references/lrp-v1.md) for scheduled missions and manual starts.

## Example — summarize sales and bring back the CSV

The request is “Use the lab runner to summarize these sales by category and bring the CSV back to this project.” The [example mission](examples/sales-summary/mission.json) includes the task, agent instructions, three sample orders and a Python script that calculates totals using decimal arithmetic. To run the example, copy it into a new directory and publish it. For a real mission, adapt the inputs, instructions and identifier first.

```sh
mkdir -p missions
cp -R "$SKILL_DIR/examples/sales-summary" missions/sales-summary
lrp publish missions/sales-summary --runner lab
```

Read the `run_id` from the receipt. In a later session, read the same project's `.lrp/receipts/<runner_id>/sales-summary-demo/1.json`. The runner's instance ID can differ from its alias. To locate a scheduled run, list the mission's runs and identify the intended execution by version and start time.

```sh
lrp runs --runner lab --mission sales-summary-demo
lrp collect RUN_ID --runner lab --wait 30
```

Replace `RUN_ID` with the actual ID. If the command reports `running` or `queued` and the user requested the result, repeat collection for that ID. If the user requested dispatch only, return the receipt. To work from another directory, pass `--project /path/to/project` to `publish`, `run` and `collect`.

Open the `directory` returned by `collect`. The local `result.json` holds the full run record, and `attachments/` contains its files. For this example, verify that `data.orders` equals `3`, `data.total_eur` equals `"50.00"`, and `attachments/sales-summary.csv` contains:

```csv
category,orders,total_eur
Books,2,20.00
Services,1,30.00
```

Report the observed status and the project path to the deliverable. Runs with status `failed` or `interrupted` can also be collected. In those cases, check `error` and report any partial output. For network timeouts, version conflicts and manual runs, see [resuming an operation](references/lrp-v1.md#resuming-an-operation).
