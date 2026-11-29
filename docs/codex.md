# Codex runner with ChatGPT sign-in

The `codex` Docker target uses the same LRP server, scheduler, SQLite store and Outbox as the Antigravity runner. Its adapter implements `Harness` and accepts the same packages and HTTP requests under LRP `1.0`. The Antigravity target and its startup command remain available.

The image pins Codex CLI to `0.171.0` and uses the project's pinned Node 26 base image. This adapter authenticates with a ChatGPT account. It checks the account type with `account/read` and sets `forced_login_method="chatgpt"` for every invocation. An OpenAI API key is unnecessary. The account's plan limits apply.

## Setup and first sign-in

From the repository root on a Linux machine with Docker and Compose, create the instance secrets once and export their paths.

```sh
mkdir -p secrets
chmod 700 secrets
(
  set -euC
  umask 077
  openssl rand -hex 32 > secrets/lrp-token
  openssl rand -hex 32 > secrets/lrp-storage-key
)
export LRP_TOKEN_PATH="$PWD/secrets/lrp-token"
export LRP_STORAGE_KEY_PATH="$PWD/secrets/lrp-storage-key"
export RUNNER_ID=codex1
```

The container's UID 1000 must be able to read the secret files. If the user who created them on the host has a different UID, assign the appropriate ownership while keeping the files private. Keep them out of version control.

After the first release, start the prebuilt image for Linux amd64 or arm64. Compose defaults to `ghcr.io/caporro/loadmission-runner:codex`.

```sh
docker compose -f compose.codex.yaml -p lm-codex1 up -d --no-build --pull always
```

For a source build, including before the first release, build and start the local image instead.

```sh
export LMR_IMAGE=lm-runner:codex
docker build --target codex -t "$LMR_IMAGE" .
docker compose -f compose.codex.yaml -p lm-codex1 up -d --no-build --pull never
```

Sign in to the running instance.

```sh
docker compose -f compose.codex.yaml -p lm-codex1 exec runner codex login --device-auth
```

Complete the one-time sign-in in your browser. The ChatGPT workspace must allow device-code sign-in. If it is disabled, use an authentication flow that your administrator allows. [Codex authentication](https://developers.openai.com/codex/auth/#login-on-headless-devices)

If you already have an authorized ChatGPT login on a machine with a browser, you can import its cache into a trusted runner over stdin without printing the credentials.

```sh
cat /private/path/to/auth.json |
  docker compose -f compose.codex.yaml -p lm-codex1 exec -T runner sh -c 'umask 077; cat > "$CODEX_HOME/auth.json"'
docker compose -f compose.codex.yaml -p lm-codex1 exec runner codex login status
```

Import into a dedicated instance and let it maintain its own profile on the volume. Repeatedly synchronizing caches from other clients can overwrite the updated profile. Protect `auth.json` like a password.

The `runner-data` volume holds `/data/runner` (database and Outbox), `/data/missions` (persistent projects) and `/data/codex` (ChatGPT profile). Compose mounts the LRP encryption key separately. Keep the same instance identity, key and volume across upgrades. Databases from other LRP implementations may have a different schema and must not overwrite this one.

## Running the service

Compose configures `restart: unless-stopped`, an init process for child processes and a 30-second shutdown grace period. The server keeps listening between missions. Each run starts a noninteractive Codex process with a timeout. Once publication is confirmed, you can close the client or disconnect SSH.

The Docker health check calls the authenticated `/v1/info` endpoint. It checks service liveness without consuming a model run. To check the harness, use `/v1/health`, which reports `ready`, `login_required`, `unavailable` or `unknown`. Completed results remain available during a harness outage. Docker restarts an exited process. An `unhealthy` status alone does not trigger a restart. A revoked login requires operator action, and plan limits still apply.

The example allows one concurrent run, 768 MiB of memory, one CPU, a read-only root filesystem and a 256 MiB `/tmp`. Docker rotates the logs. Adjust resource limits for your missions. Large builds and datasets may need more space or memory. The Outbox keeps attachments until the client acknowledges receipt. Collect results and monitor free space on the volume.

The example binds the API to `127.0.0.1:4101`. For remote access, use an SSH tunnel or an authenticated HTTPS proxy. Keep the plain HTTP listener behind the proxy when using `TLS_PROXY=1`. Attachment downloads also require the instance token.

## Parameters and missions

`/v1/parameters` reads `model/list` from the local Codex App Server. The runner caches the account's model catalog for up to 60 seconds. Query with `?model=...` to get reasoning-effort options for a specific model. Set the comma-separated `CODEX_MODELS` deployment variable to restrict the list.

```json
{
  "model": "MODEL_ID_FROM_RUNNER",
  "reasoning_effort": "EFFORT_SUPPORTED_BY_MODEL",
  "timeout_seconds": 600
}
```

`model` is required. `reasoning_effort` is optional and validated for the selected model. `timeout_seconds` accepts 1–3600. The deployment controls sandbox mode, execution permissions and administrative settings.

The `agent` file may contain up to 32 KiB (32,768 UTF-8 bytes). If it exceeds that limit, publication returns HTTP 422 and preserves any installed version. On each run, the adapter regenerates `AGENTS.override.md` at the workspace root with the full published agent instructions. It supplies the mission, skills, inputs and LRP conventions and starts an ephemeral `codex exec` session with an explicit workspace and approvals set to `never`. It skips user configuration and rules, passes deployment settings explicitly and keeps the login in the dedicated profile. The LMR core collects files under `output/` and the optional root `result.json`. Persistent workspaces retain other project files between runs.

## Isolation, environment and tools

The image defaults to `CODEX_SANDBOX_MODE=container`. In this mode Codex uses `danger-full-access` inside the Docker boundary and runs without interactive approval. Outside the container the adapter defaults to `workspace-write`. Only the operator can select the mode. Keep Docker sockets and sensitive host directories outside the runner's mounts.

Run trusted missions on each instance. Scripts share the server's UID and can access files readable by that user, including `/data`. The harness and the core share a filesystem. Use separate instances and volumes for groups with different trust levels.

The Codex child process receives an explicit set of runtime variables and the variables declared by the mission. Its environment excludes LRP management tokens, encryption keys and deployment API keys. On Codex instances, LRP reserves the `CODEX_` prefix for both variable names and references.

Each run gets a temporary loopback MCP server for the core's Telegram channels. The adapter configures `invia_messaggio` with an ephemeral credential. The core holds the bot token and administrative credentials, checks mission permissions and revocations, and closes the MCP server when the process ends.

## Usage and diagnostics

`runUsage` collects counts from JSONL `turn.completed` events, including input, output and cached input tokens. The runner counts each event once. Subscription runs report token usage without a monetary amount. For a failed delivery with observed counters, coverage is partial. Missing counters are omitted.

`accountLimits` reads `account/rateLimits/read`, preserves the quota windows and distinguishes a missing value from zero remaining. The runner caches reads for up to 60 seconds. Other clients on the same account may draw from the same quota.

The runner records short error messages. Full model stdout and stderr can contain command output and private data and are excluded from stored diagnostics. Timeouts, shutdown and excessive output terminate the process group. After an abrupt shutdown the core records any active run as `interrupted` and delivers it to the Outbox.

## Tests and limits

```sh
npm ci
npm test
# Alternatively, run the suite in Docker without a provider account.
docker build -f Dockerfile.test -t lm-runner:tests .
docker run --rm --memory 768m --cpus 1 lm-runner:tests
```

The Codex fixture simulates both App Server and CLI without contacting the provider. It covers model discovery, effort, authentication, environment, Unicode split across chunks, counters, timeouts, errors, shutdown, attachments and MCP delivery. The suite includes the existing Antigravity and core tests. The pull request workflow also builds and smoke-tests the Codex image.

The original pull request reported two `gpt-6.2-sol` runs on Linux amd64 with Docker and a real ChatGPT login. The first was started by cron and the second manually. A trusted Python script incremented a SQLite counter from 1 to 2 in the same persistent workspace, received a synthetic variable and produced text and binary attachments. Between runs, the operator restarted the runner. The first result and its attachments were still in the Outbox. The client verified the hashes and saved both results before sending their ACKs. The test recorded per-run usage and the account's actual quota windows. The fixture covers Telegram delivery without sending real messages.

To test a signed-in account, pass a model ID from `/v1/parameters` to `examples/make-mission.mjs` and follow the publication, execution and collection steps in the [README](../README.md#publish-and-run-a-mission). Keep the original ZIP for retries. Running against a live account consumes its quota. Run that test deliberately outside CI.

To pin a released image, set `LMR_IMAGE` to a versioned reference such as `ghcr.io/caporro/loadmission-runner:codex-v0.2.0`, or to the image digest from the release summary. See [Publishing images to GHCR](../README.md#publishing-images-to-ghcr) for the tag and platform policy.
