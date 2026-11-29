# LRP v1 reference

## Package format

The local `mission.json` describes the mission. Its file paths are relative to `files/`. The client generates `manifest.json` inside the ZIP, adding `format_version: "1.0"` and an inventory with the size and SHA-256 hash of each file. Before sending the package, it saves the exact bytes in the project's `.lrp/packages/<mission_id>/<version>.zip`. The [sales example](../examples/sales-summary/mission.json) is a complete descriptor.

| Field | Meaning |
| --- | --- |
| `mission_id`, `version` | Use a stable ID of 1–128 characters. Start with an ASCII letter or digit. Subsequent characters can also include `.`, `_` and `-`. Use a positive integer for the version and increment it when changing published contents. |
| `title`, `enabled` | A readable title and an enabled flag. Set `enabled` to `true` for an immediate run. |
| `mission`, `agent` | Paths to the UTF-8 task and agent instruction files. |
| `skills`, `assets` | Arrays of paths. Both may be empty. Each skill points to its `name/SKILL.md`. Include any resources it references. Assets can be documents, data or scripts. |
| `parameters` | Model and parameters supported by the selected runner. Discover them with `inspect`. The runner validates them before installation. |
| `workspace` | `temporary` creates a workspace for each run. With `persistent`, the runner keeps the mission workspace between runs and refreshes `package/`, `tmp/`, `output/` and `result.json` on each execution. |
| `schedule` | `null` installs for manual execution. `{"immediate":true}` starts on publication. `{"at":"2030-05-15T08:00:00+02:00"}` runs once. `{"cron":"0 8 * * 1-5","timezone":"Europe/Rome"}` runs on weekdays at 08:00 local time. |
| `env` | Optional. For example, `{"SERVICE_KEY":"$SERVICE_KEY"}` lets the runner supply a preconfigured credential to a mission script. |
| `channels`, `allowed_destinations` | Optional settings for missions authorized to send messages. Use capabilities advertised by the runner and destinations intended for the mission. |

The runner checks file references, inventory and limits. A package can contain up to 512 content files, with a maximum of 16 MiB compressed and 32 MiB expanded. A run can return up to 128 attachments totalling 8 MiB. The remote agent's `result.json` can be up to 1 MiB.

## Operations

| Action | CLI | LRP requests |
| --- | --- | --- |
| Inspect capabilities and options | `inspect --runner ALIAS` | `GET /v1/info`, `/v1/health`, `/v1/parameters` |
| Publish a version | `publish DIRECTORY --runner ALIAS` | `POST /v1/missions` to create, `PUT /v1/missions/{id}` to update, with a ZIP body |
| Start an installed mission | `run MISSION_ID --runner ALIAS --request REQUEST_ID` | `POST /v1/missions/{id}/run` with `request_id` |
| Locate an execution | `runs --runner ALIAS --mission MISSION_ID` | Paginated `GET /v1/runs`, filtered by the client |
| Collect a run now or later | `collect RUN_ID --runner ALIAS --wait 30` | `GET /v1/runs/{id}`, attachment downloads, then `POST /v1/outbox/ack` |

The runner owns the schedule and the queue. An API trigger configured for a mission uses its own credential and accepts an `event_id`. Triggered runs appear in the run history. The instance management bearer grants access to missions and results across the instance.

## Resuming an operation

- **Uncertain publication outcome.** Resend `lrp publish .lrp/packages/MISSION_ID/VERSION.zip --runner ALIAS` from the same project. With identical bytes the runner confirms the same version and returns the original run ID for immediate execution. For a version conflict, check which contents belong to that version. Publishing a higher version with an immediate schedule starts another run.
- **Manual run.** Choose a distinct request ID for each intended execution. Before calling the runner, the client records it in `.lrp/requests/<runner_id>/<request_id>.json`. After a timeout, repeat the command with the same ID. If the runner returns `already_running`, the returned `run_id` identifies the active execution.
- **Interrupted collection.** Repeat `collect` with the same runner, project and run ID. The client verifies sizes and SHA-256 hashes, places the complete result in `lrp-results/<runner_id>/<run_id>/` and then acknowledges receipt (ACK). If the ACK response was lost, the client rechecks the local files and repeats the ACK. The first ACK releases the remote attachment bytes for all clients. If another client already collected them, retrieve its saved copy.
- **Runner errors.** For HTTP 401, check the alias and credential reference. For 409, read the runner's error code to distinguish capacity limits from version conflicts. For 422, check the source files and parameters. The client archives a version before sending it, so use a new version when editing a package already frozen in the project. For 503, use `inspect` to check harness health and model availability.
