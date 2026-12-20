# LoadMission Runner

LoadMission Runner (LMR) executes missions using the LoadMission Runner Protocol (LRP v1). An HTTP client sends a ZIP containing the task, agent instructions, skills and input files. The runner stores the published version, executes it on its own schedule and keeps the result until the client acknowledges receipt. Clients authenticate with the instance token.

The [Load Mission Console](load-mission-console/README.md) is a local web client that runs in Docker. It provides a mission board, an editor, a result archive and MCP access for agents.

## Public runner images

Codex, Pi and Copilot v0.1.2 are public on GitHub Container Registry (GHCR). Anyone can pull them without a GitHub account or `docker login`. Docker selects `linux/amd64` or `linux/arm64` to match your host.

```sh
docker pull ghcr.io/caporro/loadmission-runner:codex-v0.1.2
docker pull ghcr.io/caporro/loadmission-runner:pi-v0.1.2
docker pull ghcr.io/caporro/loadmission-runner:copilot-v0.1.2
```

You can [start any of these images with Docker alone](#running-without-compose) or use the Compose examples below from a checkout. To run missions, Codex uses your ChatGPT sign-in, Pi uses your provider API key and Copilot uses your GitHub account with Copilot access. For Antigravity, [build the image locally](#build-the-antigravity-image-locally).

## Install the client skill for Codex

Install the skill on the machine where you use Codex. The installer runs through `npx` (Node.js and npm). The mission client uses Python 3.9+ on macOS or Linux.

```sh
npx skills add caporro/lmr --skill loadmission-runner-client -a codex -g
```

The `skills` CLI interprets `caporro/lmr` as the GitHub repository `https://github.com/caporro/lmr`. The `--skill` option selects the client from that repository, `-a codex` selects Codex, and `-g` makes the skill available to your user across projects.

Run this command to update only the client skill from its recorded source.

```sh
npx skills update loadmission-runner-client -g
```

### Configure your first runner

Ask the runner operator for its HTTPS URL and instance management token (`LRP_TOKEN`). Save just the token in a private file, for example `~/.config/lrp/lab.token` with permissions `0600`. In this example, `lab` is the name you will use in Codex. Replace `https://runner.example.org` with your runner's URL.

```sh
client="$HOME/.agents/skills/loadmission-runner-client/scripts/lrp.py"
python3 "$client" register lab https://runner.example.org --token-file "$HOME/.config/lrp/lab.token"
python3 "$client" inspect --runner lab
```

`inspect` connects to the runner and reports its identity and harness status. The client saves the alias, URL and token file path in `~/.config/lrp/runners.json`, so the configuration survives skill updates. From your project, you can now ask Codex to “send this mission to `lab` and collect the result here.” [Example mission](skills/loadmission-runner-client/SKILL.md#example--summarize-sales-and-bring-back-the-csv)

## Codex runner

The `codex` Docker target adds Codex CLI with ChatGPT sign-in to the same LRP server. It supports model discovery, reasoning effort, unattended missions, schedules, persistent workspaces, mission environment variables, Telegram tools, usage and account limits.
Follow the [Codex runner guide](docs/codex.md#setup-and-first-sign-in) to create the instance secrets and export `LRP_TOKEN_PATH` and `LRP_STORAGE_KEY_PATH`. From the repository root, start v0.1.2 and sign in to ChatGPT on the running instance.

```sh
LMR_IMAGE=ghcr.io/caporro/loadmission-runner:codex-v0.1.2 docker compose -f compose.codex.yaml -p lm-codex1 up -d --no-build --pull always
docker compose -f compose.codex.yaml -p lm-codex1 exec runner codex login --device-auth
```

## One container per runner

Each image contains the LRP server, the scheduler and the harness selected at build time. The `runner` service starts the CLI as a local process for each mission and gives it tools for the mission workspace. The `antigravity` target includes Antigravity CLI (`agy`) 1.5.14, verified with SHA-512. The `copilot` target includes GitHub Copilot CLI 1.0.114 and Microsoft Copilot SDK 2.0.1. The `pi` target includes Pi CLI 1.6.0 and uses metered APIs. The `codex` target includes Codex CLI 0.171.0 and uses ChatGPT sign-in.

The `runner-data` volume is mounted at `/data`. New instances store SQLite in `/data/runner/`, persistent projects in `/data/missions/` and the Antigravity profile in `/data/antigravity/`. Copilot uses `/data/copilot/` and Codex uses `/data/codex/`. Antigravity and Copilot keep the Linux keyring and its unlock material in their harness profiles. Volume administrators can access these credentials. Give each active instance a dedicated volume.

The runner requires an instance secret, `LRP_TOKEN`. A client presenting it can access every mission and result on that instance. Each harness uses separate provider credentials. The shared stack uses TypeScript, Node.js 26, Fastify and SQLite. To add a harness, implement `Harness` from `src/contract.ts`, pass it to `startRunner()` in the variant's entry point and add a Dockerfile target.

## Antigravity runner and Google plans

LMR executes missions by invoking Google's official CLI with `agy -p`. The operator chooses an account when signing in through the CLI. LMR reuses that session.

Google documents `agy -p` for direct scripting and CI. For personal plans, including Google AI Pro and Ultra, Google says that wrapping the CLI in a third-party application is unsupported. LMR uses the CLI as its execution engine. For Gemini Enterprise and the business offerings listed in the Antigravity terms, the organization's agreement applies. Check with your administrator whether it covers this use. [Antigravity CLI FAQ](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-in-third-party-coding-agents-or-automate-account-switching) · [Antigravity terms](https://antigravity.google/terms)

You can [build the Antigravity image locally](#build-the-antigravity-image-locally) from LMR source. The build downloads Google's official binary for the selected architecture, verifies its SHA-512 checksum and includes it in the local image. The account's plan terms also apply to a local installation.

## Pi runner with an API key

From the checkout, give each instance a private environment file, Compose project name, volume and port. For example, create `.env.pi-personal` with permissions `0600` and replace the two placeholders with your own values.

```dotenv
COMPOSE_PROJECT_NAME=lm-pi-personal
RUNNER_ID=pi-personal
LRP_PORT=4111
LRP_TOKEN=<instance LRP token>
LRP_PI_API_KEY=<OpenAI API key>
```

Start Pi v0.1.2 with that environment file.

```sh
LMR_IMAGE=ghcr.io/caporro/loadmission-runner:pi-v0.1.2 docker compose --env-file .env.pi-personal -f compose.yaml -f compose.pi.yaml up -d --no-build --pull always runner
```

To build and start Pi from source, use a local image.

```sh
docker build --target pi -t lm-runner:pi .
LMR_IMAGE=lm-runner:pi docker compose --env-file .env.pi-personal -f compose.yaml -f compose.pi.yaml up -d --pull never runner
```

For OpenAI, `LRP_PI_API_KEY` is the only provider credential required. `GET /v1/parameters` returns the installed Pi CLI's model catalog for that provider in `parameters.model.options`. The runner reads it locally through the `get_available_models` RPC and caches it for 60 seconds. The first inference request verifies the key's access to the selected model.

To restrict model selection, set `LRP_PI_MODELS` to a comma-separated list such as `gpt-5.4-mini`. An unset or empty filter exposes the full catalog. If no IDs match, the endpoint returns HTTP 503 with `models_unavailable`. The runner validates missions against the same list. Each mission specifies a model and can set `timeout_seconds` from 1 to 3600 (default 600).

For a gateway, use a second file with a separate instance ID, credentials and port. Set `LRP_PI_BASE_URL` to the API base URL, including any required path such as `/v1`. Set `LRP_PI_API` to `openai-completions` or `openai-responses`, and `LRP_PI_GATEWAY_MODELS` to the custom Pi provider's comma-separated model IDs. The gateway receives the API key as a bearer token. When migrating an older gateway configuration, move the model IDs to `LRP_PI_GATEWAY_MODELS`. Use `LRP_PI_MODELS` to filter that catalog.

Each run opens a temporary RPC session with file access and MCP tools scoped to the mission workspace. Scripts under `package/` and `scripts/` use the same `run_script` tool as Copilot, with the mission environment and the runner's Linux permissions. Pi receives the model API key. It reads packaged LRP skills with or without frontmatter. Files in `output/` and the root `result.json` follow the common LRP delivery rules.

Pi reports available token counts per run, including those observed before an interruption. For OpenAI, a positive cost computed from Pi's catalog is marked as an estimate. For a gateway, the runner reports tokens. The `accountLimits` capability is disabled. To test the real Pi CLI with a simulated provider on loopback, build the project and run `LRP_TEST_PI_BIN=/absolute/path/to/pi node --test test/pi.test.mjs`.

## Copilot runner and browser sign-in

From the checkout, create a dedicated Compose instance for the public Copilot image. The following environment file gives it its own port, identity, volume and two keys.

```sh
(
  set -euC
  umask 077
  printf 'COMPOSE_PROJECT_NAME=lm-cop1\nRUNNER_ID=cop1\nLRP_PORT=4110\nLMR_IMAGE=ghcr.io/caporro/loadmission-runner:copilot-v0.1.2\nLRP_TOKEN=%s\nLRP_SECRETS_KEY=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env.copilot
)
docker compose --env-file .env.copilot up -d --no-build --pull always runner
docker compose --env-file .env.copilot exec runner copilot login --device-code
```

For a local build, run `docker build --target copilot -t lmr-copilot:local .` and set `LMR_IMAGE=lmr-copilot:local` in the environment file. Start it with `docker compose --env-file .env.copilot up -d --pull never runner` and use the same sign-in command.

Open the GitHub URL shown in the terminal. You can use a browser on another computer. Enter the device code, choose the account with Copilot access and confirm. Wait for confirmation in the terminal. The runner reuses the CLI profile on every run. Keep the same environment file and Compose volume across restarts and upgrades. [GitHub Copilot CLI authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)

```sh
. ./.env.copilot
base="http://127.0.0.1:$LRP_PORT"
auth="Authorization: Bearer $LRP_TOKEN"
curl -fsS -H "$auth" "$base/v1/health"
curl -fsS -H "$auth" "$base/v1/parameters"
```

Before sign-in, the harness reports `login_required`. After authorization, `ready` means the runtime can also read the model catalog. To try a mission, follow [Publish and run a mission](#publish-and-run-a-mission).

For each run, the adapter starts an SDK runtime over stdio and supplies the session with the `agent` instructions. The `run_script` tool executes files in `package/` or `scripts/` with Node, Python, sh or bash and receives the mission's declared environment variables. These scripts run as the container user and must be trusted. Copilot can use the workspace file tools and, when the mission allows it, the `lrp-invia_messaggio` Telegram tool. Usage comes from per-model events and quotas from `account.getQuota`. [TypeScript SDK](https://github.com/microsoft/copilot-sdk/tree/main/nodejs) · [Usage metrics](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/usage-and-billing.md)

## Publishing images to GHCR

The release workflow publishes Codex, Pi and Copilot to the [public GHCR package](https://github.com/users/caporro/packages/container/package/loadmission-runner). The moving tags are `:codex`, `:pi` and `:copilot`. The [pull commands above](#public-runner-images) pin each image to v0.1.2.

[Build Antigravity locally](#build-the-antigravity-image-locally) for the default Compose setup. Antigravity is excluded from the public release workflow.

Pushing a new `vMAJOR.MINOR.PATCH` Git tag triggers a release. The workflow selects affected images relative to its last successful release. A shared runtime, publishing workflow or LMR license change selects all three runners. An adapter or CLI license change selects its runner. Documentation-only releases run the tests. Releases run one at a time.

For each selected runner the workflow builds a two-platform image index, checks the licenses and runs the CLI on both platforms. It then applies the runner tag, a version tag such as `pi-v0.1.2`, and a commit tag such as `pi-<full-commit-sha>`. Set `LMR_IMAGE` to the full versioned reference or the digest from the workflow summary to pin a deployment.

### Private Antigravity image

The `antigravity-vMAJOR.MINOR.PATCH` Git tags trigger a separate workflow for the private `ghcr.io/caporro/lmr` package. It tests `agy` on Linux amd64 and arm64, publishes the matching version tag and checks that anonymous pulls are denied. Existing image tags keep their digests.

With a GitHub account that has read access to this package, sign in to GHCR using a personal access token (classic) with `read:packages` at the password prompt.

```sh
docker login ghcr.io --username YOUR_GITHUB_USERNAME
docker pull ghcr.io/caporro/lmr:antigravity-v0.1.3
```

To use the private image with Compose, set `LMR_IMAGE=ghcr.io/caporro/lmr:antigravity-v0.1.3` in the runner's `.env` after pulling it. The [Google sign-in](#google-sign-in) uses the runner operator's own Google account.

## First sign-in from a headless VM

Connect to the VM over SSH. From the LMR checkout, create `.env` once for the Antigravity runner. The host needs Docker with Compose, a shell and OpenSSL. The command refuses to overwrite an existing file.

```sh
(
  set -euC
  umask 077
  token=$(openssl rand -hex 32)
  storage_key=$(openssl rand -hex 32)
  printf 'COMPOSE_PROJECT_NAME=lm-agy1\nRUNNER_ID=agy1\nLRP_PORT=4100\nLRP_TOKEN=%s\nLRP_SECRETS_KEY=%s\n' "$token" "$storage_key" > .env
)
```

### Build the Antigravity image locally

From the repository root on the machine that will host the runner, build the `antigravity` target.

```sh
docker build --target antigravity -t lm-runner:antigravity .
```

Start the runner. The base Compose file defaults to the local `lm-runner:antigravity` tag and disables pulls. If an existing `.env` pins an older registry image, set `LMR_IMAGE=lm-runner:antigravity` there.

```sh
docker compose up -d --pull never runner
```

### Google sign-in

Once the runner is up, sign in through the official CLI.

```sh
docker compose exec runner agy acp --login
```

1. Copy the link from the VM terminal and open it in a browser on your computer.
2. Select the Google account for this instance and authorize access. See [Antigravity runner and Google plans](#antigravity-runner-and-google-plans) when choosing the account.
3. Paste the authorization code into the waiting SSH terminal and press Enter. The CLI also accepts the entire final URL from the browser's address bar.
4. Run `docker compose exec runner agy models`. A successful model listing confirms that a new CLI process can use the session.

The login command runs inside the existing container. The browser can run on a separate machine. [Antigravity terminal sign-in](https://antigravity.google/docs/ide/extensions/acp)

**Session lifetime.** The CLI reuses the profile and renews access through OAuth. Google can revoke access or require a fresh sign-in. One documented reason for refresh-token expiration is six months of inactivity. If `agy models` requests sign-in, repeat the login command in the same container. Retain the `runner-data` volume across upgrades. The LRP token stays valid until the operator changes it. [Google OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

To check the API from the VM, run:

```sh
. ./.env
base="http://127.0.0.1:$LRP_PORT"
auth="Authorization: Bearer $LRP_TOKEN"
curl -fsS -H "$auth" "$base/v1/health"
curl -fsS -H "$auth" "$base/v1/parameters"
```

Compose binds the port to loopback. To connect a remote client over HTTPS, configure a reverse proxy or set `TLS_CERT_FILE` and `TLS_KEY_FILE` on the runner.

### Three accounts on one VM

Use the same `compose.yaml` and a separate Compose project for each account. Create a file for each project, such as `~/.config/lm-runner/lm-agy2.env`, with distinct `RUNNER_ID`, `LRP_PORT`, `LRP_TOKEN` and `LRP_SECRETS_KEY` values as in the first sign-in example. Compose creates a `<project>_runner-data` volume for each. To update an existing runner, keep its original project name, port, environment file and keys.

Build the local image once on the VM. If the first runner is already active, start the other two from the Compose directory using their respective environment files.

```sh
for project in lm-agy2 lm-agy3; do
  (
    set -a
    file="$HOME/.config/lm-runner/$project.env"
    . "$file" || exit 1
    docker compose -f compose.yaml --env-file "$file" -p "$project" up -d --pull never runner
  ) || break
done
```

At first startup, run `docker exec -it lm-agy2-runner-1 agy acp --login`. Repeat for `lm-agy3-runner-1` and choose the other Google account. The Compose projects share the locally built image.

### Upgrading from the two-volume layout

Before starting the new image, stop the previous instance using its existing Compose configuration. Keep the same project and `runner-data` volume. The runner automatically opens the existing database at the volume root, including its WAL and lock.

To transfer an existing login, mount the old profile volume read-only for a one-time import. Run the following from the new configuration for the `lm-agy1` Compose project.

```sh
docker build --target antigravity -t lm-runner:antigravity .
docker volume inspect lm-agy1_agy-home lm-agy1_runner-data >/dev/null &&
docker run --pull never --rm --entrypoint import-antigravity-home \
  --mount type=volume,src=lm-agy1_agy-home,dst=/legacy-home,readonly \
  --mount type=volume,src=lm-agy1_runner-data,dst=/data lm-runner:antigravity
```

After a successful import, run `docker compose up -d --remove-orphans` and verify with `docker compose exec runner agy models`. The import copies the complete profile and stops if the destination already exists. For a new installation, follow the first sign-in procedure.

## Running without Compose

For each runner you want to start, create a separate private environment file (mode `0600`). Set `LRP_TOKEN` to a unique secret, for example one generated with `openssl rand -hex 32`. Clients use this token to call the runner API. For Pi, also set `LRP_PI_API_KEY` to your provider API key. Write each entry as `NAME=value` on its own line.

For Codex, use `codex.env`. The second command starts device sign-in and saves the ChatGPT session in the runner volume.

```sh
docker run -d --init --name lmr-codex --env-file codex.env -e RUNNER_ID=codex1 -e TLS_PROXY=1 \
  -p 127.0.0.1:4101:4100 -v lmr-codex-data:/data ghcr.io/caporro/loadmission-runner:codex-v0.1.2
docker exec -it lmr-codex codex login --device-auth
```

For Pi, use `pi.env`.

```sh
docker run -d --init --name lmr-pi --env-file pi.env -e RUNNER_ID=pi1 -e TLS_PROXY=1 \
  -p 127.0.0.1:4111:4100 -v lmr-pi-data:/data ghcr.io/caporro/loadmission-runner:pi-v0.1.2
```

For Copilot, use `copilot.env` and complete the device sign-in with a GitHub account that has Copilot access.

```sh
docker run -d --init --name lmr-copilot --env-file copilot.env -e RUNNER_ID=cop1 -e TLS_PROXY=1 \
  -p 127.0.0.1:4110:4100 -v lmr-copilot-data:/data ghcr.io/caporro/loadmission-runner:copilot-v0.1.2
docker exec -it lmr-copilot copilot login --device-code
```

These examples bind the API to loopback. For remote use, configure HTTPS or place the runner behind a TLS proxy. In Kubernetes, use one active Pod per identity and SQLite store, give UID 1000 write access to the volume and provide a writable `/tmp`. To sign in to a locally built Antigravity image, run `kubectl exec -it <pod-name> -- agy acp --login` and follow the same browser procedure.

## Publish and run a mission

The example requires Node.js 26, `zip`, `curl`, `jq` and the `base` and `auth` variables defined above. It selects a model from the runner's catalog and records the chosen model in the package. Keep the exact ZIP to retry a publication if the response is lost.

```sh
model=$(curl -fsS -H "$auth" "$base/v1/parameters" | jq -er '.parameters.model.options[0]')
dir=$(mktemp -d)
node examples/make-mission.mjs "$model" "$dir/mission.zip"
curl -fsS -H "$auth" -H 'Content-Type: application/zip' \
  --data-binary "@$dir/mission.zip" "$base/v1/missions"
request=$(node -p 'crypto.randomUUID()')
run=$(curl -fsS -H "$auth" --json "{\"request_id\":\"$request\"}" \
  "$base/v1/missions/example/run" | jq -er .run_id)
curl -fsS -H "$auth" "$base/v1/runs/$run"
```

The mission asks the agent to read an input file, reply with its contents and deliver `receipt.txt`. Save the completed result in a persistent inbox directory. The example checks the expected attachment before acknowledging receipt. A general-purpose client must verify each attachment.

```sh
(
  set -eu
  inbox="inbox/$RUNNER_ID/$run"
  mkdir -p "$inbox"
  curl -fsS -H "$auth" "$base/v1/runs/$run" -o "$inbox/result.json"
  jq -e '.status == "succeeded" and (.attachments | length) == 1 and .attachments[0].name == "receipt.txt"' "$inbox/result.json" >/dev/null
  path=$(jq -er '.attachments[0].download_path' "$inbox/result.json")
  curl -fsS -H "$auth" "$base$path" -o "$inbox/receipt.txt"
  node --input-type=module - "$inbox" <<'JS'
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const dir = process.argv[2];
const file = readFileSync(dir + "/receipt.txt");
const [meta] = JSON.parse(readFileSync(dir + "/result.json")).attachments;
if (file.length !== meta.size_bytes || createHash("sha256").update(file).digest("hex") !== meta.sha256) process.exit(1);
JS
  curl -fsS -H "$auth" --json "{\"run_id\":\"$run\"}" "$base/v1/outbox/ack"
)
```

## Start modes and workspaces

### Mission environment

A manifest can declare up to 64 variables.

```json
{ "env": { "JIRA_API_TOKEN": "$JIRA_TOKEN", "ONE_TIME_TOKEN": "example-value", "DOLLAR_TEXT": "$$TOKEN" } }
```

A script reads `JIRA_API_TOKEN` from its environment. A whole string of the form `$NAME` references a runner variable. Two leading dollar signs encode a literal dollar sign. Other strings are literal, including `abc$123`. Values are expanded once. Names can contain ASCII letters, digits and underscores and must start with a letter or underscore. The runner reserves administrative and process-control variables, including `LRP_*`, `PATH`, `HOME` and `NODE_OPTIONS`.

The Docker environment supplies variables listed in the comma-separated `LRP_ENV_ALLOW` setting and passed into the container. A value saved through the API takes precedence for subsequent runs. The API can also create a variable that has no container value. Updates leave the server process environment and active runs unchanged.

| Authenticated operation | Effect |
| --- | --- |
| `GET /v1/environment` | Returns `items` with `name` and `source` (`container` or `override`). |
| `PUT /v1/environment/JIRA_TOKEN` with `{"value":"…"}` | Creates or replaces the value. Returns 204 after saving. |
| `DELETE /v1/environment/JIRA_TOKEN` | Removes the override and restores the container value if present. Returns 204 even if no override existed. |

To set the first token on the VM, export it locally and send the JSON request body through stdin.

```sh
node -e 'const value = process.env.JIRA_TOKEN; if (!value) process.exit(1); process.stdout.write(JSON.stringify({value}))' |
  curl --fail-with-body -X PUT -H "$auth" -H 'Content-Type: application/json' --data-binary @- "$base/v1/environment/JIRA_TOKEN"
```

`LRP_SECRETS_KEY` is the deployment encryption key (32 random bytes, hex-encoded). Store it separately from the volume and reuse it after restarts. Set it to store API overrides and packages containing literal secret values. You can add it to an existing deployment. References to Docker variables also work without the key. In `/v1/info`, the `missionEnvironment` and `secretStorage` capabilities indicate support for `env` and secret storage respectively. Operations that need a missing key return 503.

The runner snapshots the current values when it admits each run. For a manual start or immediate publication, an unresolved reference returns 409 `missing_variable`. For cron and one-time schedules, the runner skips the occurrence and reports the missing name in `last_skipped`. You can publish missions in those three modes before setting their variables. Mission details preserve references and display literal values as `null`. Protect the original client ZIP. The runner uses AES-256-GCM to encrypt API overrides and packages with literal secrets. Values are intended for trusted mission scripts. If the exact value appears in result text, data or attachments, the runner discards the delivery and records a failure. The mission is responsible for transformed values or copies a script writes to the workspace or external systems.

### Telegram for missions

The runner advertises `telegram` in `capabilities.outboundChannels`. A manifest can define its own chat destinations and select additional ones from the runner's optional catalog. This example uses a private chat defined in the mission and a catalog group.

```json
{
  "channels": {
    "bot_triage": {
      "type": "telegram",
      "token": "$TELEGRAM_TOKEN",
      "destinations": {
        "personal": { "name": "Claudio", "chat_id": "12345678" }
      }
    }
  },
  "allowed_destinations": ["support-group"]
}
```

A mission that declares only `channels` can be published with an empty catalog. You can put a literal bot token in the ZIP in place of `$TELEGRAM_TOKEN`. The runner then requires `LRP_SECRETS_KEY`, encrypts the package and returns `null` for the token in read responses. References follow the `$NAME` rules above. The runner's Telegram service uses the channel token. The agent does not need it in `env`.

Register the example group's bot and destination once through the authenticated API. Substitute your own chat IDs for the sample numbers. The bot needs posting permission in the group. A private recipient must have started the bot first. [Telegram bots](https://core.telegram.org/bots)

```sh
curl --fail-with-body -H "$auth" --json '{"id":"bot-team","type":"telegram","token":"$TELEGRAM_TOKEN"}' "$base/v1/channels"
curl --fail-with-body -H "$auth" --json '{"id":"support-group","name":"Support team","channel_id":"bot-team","chat_id":"-1001234567890"}' "$base/v1/destinations"
```

List catalog entries with `GET /v1/channels` and `GET /v1/destinations`, using `limit` and `offset`. Use `PATCH /v1/channels/{id}` to change a name, enabled state or token, and `PATCH /v1/destinations/{id}` to change a name or enabled state. Create a new destination to assign a different chat. The runner validates catalog entries at publication and checks that both the destination and bot are enabled before every send. Catalog changes persist and take effect immediately. For example, disable a destination with the following request.

```sh
curl --fail-with-body -X PATCH -H "$auth" --json '{"enabled":false}' "$base/v1/destinations/support-group"
```

During a run, Antigravity receives the MCP tool `invia_messaggio(destinazione, testo)` with the destination IDs authorized for that version. A mission can ask, “Send a summary to personal.” The runner calls `sendMessage` with up to 4,096 characters of plain text. It makes one attempt per tool call and reports an uncertain outcome if Telegram does not confirm delivery. MCP authorization is temporary and scoped to the run. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage) · [MCP in Antigravity](https://antigravity.google/docs/mcp)

To test both paths with an authenticated Antigravity CLI, build the runner and execute `node test/live-telegram.mjs <flash-model-id>`. The test uses one model run and records both deliveries in memory.

### Scheduling

The manifest requires `"format_version": "1.0"`. If the field is missing or contains another value, publication returns HTTP 422. `GET /v1/info` reports `protocolVersion: "1.0"`, `capabilities.startModes` and `capabilities.workspaceModes`.

On restart, the runner suspends installed missions with an unsupported format. Existing results remain available for collection. To resume execution, publish a v1 package with a higher mission version.

| Mode | `schedule` value | Behavior |
| --- | --- | --- |
| Manual | `null` or omitted | The mission can remain installed indefinitely or start via the API. |
| Cron | `{"cron":"0 9 * * *","timezone":"Europe/Rome"}` | Runs on a recurring schedule in the mission's time zone. |
| One-time | `{"at":"2026-12-01T09:00:00+01:00"}` | Runs once at the specified time. The runner records a missed occurrence if the time has already passed at publication or falls during downtime. |
| Immediate | `{"immediate":true}` | Installs the enabled version and assigns one `run_id` in the same transaction. Resending the ZIP returns the same receipt. If the runner is at capacity or the mission is active, publication returns 409 and can be retried. |

Any enabled mission can start manually regardless of schedule. To run a new version immediately, publish it with an immediate schedule. A `PATCH` can enable or suspend a mission or set a manual, cron or one-time schedule.

The `workspace` field accepts `temporary` (default) or `persistent`. At each run the runner rebuilds `package/` from the ZIP, empties `tmp/` and `output/`, and removes the previous root `result.json`. The adapter refreshes its agent file and explains these conventions in the prompt. In persistent mode, other project files, such as `scripts/sync.py` and `data/jira.sqlite`, remain available to the same mission after restart or republication. Each mission has a directory under `/data/missions/<SHA-256 of mission_id>/`. Removing the mission leaves its project files on the volume. Temporary workspaces use separate directories that the runner removes after execution.

For example, `GET /v1/health` can return `{"status":"degraded","harness":{"type":"antigravity","status":"login_required"}}`. The harness reports `ready`, `login_required` (an explicit CLI signal), `unavailable` (an operational problem) or `unknown` (inconclusive diagnostics). Clients can still collect completed results while the harness is unavailable.

### API triggers

Enable an API trigger on an installed mission, independently of its schedule. The runner advertises `api_trigger` in `capabilities.startModes`. With the instance bearer, `POST /v1/missions/{id}/trigger-token` issues a credential for that mission alone and returns `{"token":"…"}`. Issuing another token replaces the previous one. `DELETE` on the same path revokes it. Rotation and revocation preserve accepted events.

The external caller sends a JSON object up to 1 MiB with a stable `event_id` per mission and an optional JSON `payload`. In the example, `base` is the runner URL and `TRIGGER_TOKEN` is the mission credential.

```sh
curl --fail-with-body -H "Authorization: Bearer $TRIGGER_TOKEN" \
  --json '{"event_id":"ticket-4821-opened","payload":{"ticket_id":"HIS-4821"}}' \
  "$base/v1/missions/triage/trigger"

curl --fail-with-body -H "Authorization: Bearer $TRIGGER_TOKEN" \
  --json '{"event_id":"sync-2026-11-27"}' "$base/v1/missions/triage/trigger"
```

The runner saves the event, package version and run in one SQLite transaction and returns HTTP 202 with `event_id` and `run_id`. Retrying the same event returns the same run even after restart or acknowledgement. Reusing its ID with different data returns 409 `event_conflict`. Object key order is immaterial. An omitted payload is distinct from `null`.

Each event gets its own run. If the mission or runner is busy, the run stays `queued`. The runner starts the earliest eligible event in arrival order, respecting the global concurrency limit and allowing one active run per mission. The package version is fixed at acceptance. Environment references resolve at execution time. The harness finds the event in `tmp/event.json` in the same format as the request. Run history and the Outbox include `origin: "api_trigger"`, `event_id` and `accepted_at`. While queued, `started_at` is `null`. Use the instance bearer to read `GET /v1/runs/{run_id}`. Completed results follow the usual Outbox and ACK flow.

Suspending a mission rejects new events with 409 `suspended` and pauses queued ones until the mission is enabled. Removing the mission revokes its token and marks queued runs `interrupted`. After a restart, queued runs resume for enabled missions. Runs already executing at shutdown follow the usual interruption rule.

## Runner behavior

| Operation | Behavior |
| --- | --- |
| Publication | `POST /v1/missions` installs the initial version. `PUT /v1/missions/{id}` installs a later version. Repeating the same version with identical bytes confirms installation. Different bytes return 409. |
| Schedule | Five-field cron and IANA time zones. The runner skips occurrences missed during downtime or while the mission is already running. `last_skipped` records the latest reason. Croner handles daylight-saving transitions in the mission's time zone. |
| Capacity | `MAX_CONCURRENT_RUNS` defaults to 1. At capacity, manual starts return 409 and scheduled occurrences are skipped. A mission can have only one active run across all its versions. |
| Start | `POST /v1/missions/{id}/run` accepts a client-generated `request_id`. `GET /v1/missions/{id}/requests/{request_id}` recovers an accepted request. A client can reconnect and check the outcome without queuing another command. |
| Operational changes | `PATCH` changes the enabled state or schedule. A new version applies its manifest values. Suspended missions reject new starts. `DELETE` removes the mission from scheduling and allows its active run to finish. |
| Restart | Any run still active at restart becomes `interrupted` and appears in the Outbox. The association between a manual request and its run survives restart. |
| Delivery | `GET /v1/outbox` returns results awaiting collection. Authorized clients share the same Outbox. ACK is idempotent and releases attachment bytes for every client. The result remains in run history. |
| Lists and limits | Lists return `items` and accept `limit` (1–100) and `offset`. Each mission can contain a 16 MiB ZIP with 32 MiB of expanded content. Each run can return up to 128 attachments totalling 8 MiB and a 1 MiB `result.json`. |

## Antigravity adapter

`GET /v1/parameters` exposes all IDs from `agy models` in `parameters.model.options`, preserving their order. The first is the client default. To restrict mission choices, set a filter such as `AGY_MODELS=gemini-3.8-flash-low,claude-sonnet-4-6` in the runner environment. An unset or empty filter enables the whole catalog. If no models on the account match, the endpoint returns HTTP 503 with `models_unavailable`. Each mission specifies a `model` and can set `timeout_seconds` from 1 to 3600 (default 600).

`GET /v1/usage/limits` reads the signed-in account's quotas using the built-in `agy --print /usage --output-format json` command. Each entry in `limits` represents a model group sharing the same quota windows. `group` is the CLI's group name and `scope_id` identifies it on that runner. Two runners on the same subscription may draw on the same quota. `AGY_MODELS` filters execution choices. All quota groups remain visible.

Each window includes the provider's `id` and, when available, `duration_minutes`, `remaining_percent` (0–100) and `resets_at`. The runner caches reads for up to 60 seconds. `observed_at` records the observation time. A failed CLI command or unreadable output returns HTTP 503 with `limits_unavailable`. The next request retries.

Set `AGY_SANDBOX_MODE` to choose isolation for the instance. `GET /v1/info` reports the effective mode under `harness.sandbox`. Only deployment configuration can set the mode.

| Value | Behavior |
| --- | --- |
| `container` | Default in the Antigravity image and Compose. Docker provides the isolation boundary. The CLI can run a script without interactive approval using `python3`, `node`, `sh` or `bash` followed by a workspace-relative path under `package/` or `scripts/`. |
| `antigravity` | Default for the adapter outside the container. The CLI uses its own terminal sandbox. On Linux, the runtime must support unprivileged user namespaces. |

In Docker mode, for example, a cron mission can run `python3 package/sync_jira.py` as the `node` user. The script receives mission variables and can reach Jira over the container network. The standard Docker profile is sufficient. Give each trust group its own instance and volume. Scripts share the runner's Linux user and can access files it can read or write, including `/data`. The CLI approves script invocations by path, so anyone who can republish a script controls what it does.

To change the mode, set `AGY_SANDBOX_MODE=antigravity` or `container` in the Compose environment file and recreate the service with `docker compose up -d`. Installed missions use the new mode on their next run. [CLI permissions](https://antigravity.google/docs/cli-permissions)

To check an authenticated test instance, build the project and run `node --env-file=.env test/compose-cron.mjs http://127.0.0.1:4100` from its directory, adjusting the port. The test needs an available model and `LRP_SECRETS_KEY` on the runner. It publishes a cron mission with a synthetic value, verifies the hash produced by Python at the next eligible minute, acknowledges receipt and removes the mission and variable.

The harness's final reply becomes `text`. Files in `output/` become attachments, and `result.json` in the workspace root becomes `data`. The runner records any token counters the CLI reports for that run. The adapter advertises `runUsage: true` for those counters and `accountLimits: true` for subscription quotas.

## Development and testing

[Agent instructions](AGENTS.md) · [Open ADR gaps](ADR-GAPS.md) · [Critical proposals](ADR-CRITICAL-TASKS.md)

To try a runner change, repeat the [local Antigravity build](#build-the-antigravity-image-locally). Run the test suite from the repository root with npm.

```sh
npm ci
npm test
```

The automated tests use the LRP API, a simulated local CLI process and temporary databases. To try the complete flow using a Google account already signed in on the machine, run `npm run build` and then `node test/live-smoke.mjs FLASH_MODEL_ID`. This uses a synthetic mission, checks the attachment through ACK and consumes one run on the account.

## License

LoadMission Runner's source code, documentation, examples and client skill are licensed under the [Apache License, Version 2.0](LICENSE).

Third-party software in runner images, including provider CLIs and dependencies, is covered by its own licenses. When you run a mission, the terms of your provider account or subscription also apply.

Each runner image includes LMR's license at `/usr/share/doc/lm-runner/LICENSE`. The Codex image includes the CLI's Apache license, NOTICE and attribution files in `/usr/share/doc/lm-runner/codex/`. The Pi image includes the CLI's MIT license in `/usr/share/doc/lm-runner/pi/`. The Copilot image includes the GitHub Copilot CLI license, the QuickJS and rquickjs notices, the Copilot SDK's MIT license and their sources in `/usr/share/doc/lm-runner/copilot/`. The Docker build selects these files by the installed CLI version. When updating a version, refresh its files under `docker/licenses/` from the matching upstream release. Refresh the SDK license when updating the Copilot SDK. Dependencies retain the notices shipped in their installed packages. [Codex license and notices](https://github.com/openai/codex/tree/rust-v0.171.0) · [Pi license](https://github.com/earendil-works/pi/blob/v1.6.0/LICENSE)
