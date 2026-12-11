# DSHRe

Retry plugins for DeepSeek Harness (DSH). Resume a failed model request in place, or generate a new reply from an existing turn and choose which version to continue with.

## Install in your active profile

DSHRe requires a web-enabled DSH profile and the V4 session format. Identify the DSH home and profile used by the app you want to change. A CLI launched with `dsh web` normally uses the `web` profile. DSH NEXT Desktop can use `desktop`. Desktop launchers can use a separate DSH home, so check the app's diagnostics or the launcher's `DSH_HOME` and `--profile` settings before editing files.

### Install with the DSH CLI

Run this in an external terminal using the CLI and `DSH_HOME` that match the running app. Replace `web` with the active profile name when it differs.

```sh
dsh plugin --profile web add github:GRAY-XY/DSHRe
```

Use one installation method per profile. If you previously added DSHRe by editing `cordis.patch.yml`, remove those two entries when switching to the bundle. Replace any older standalone DSHRe retry entries as well.

### Install from a checkout

1. Clone the repository into `DSH_HOME/plugins/DSHRe`, where `DSH_HOME` is the active data directory, such as `~/.dsh` when using the default CLI home. On macOS or Linux with the default CLI home, run `git clone https://github.com/GRAY-XY/DSHRe.git "$HOME/.dsh/plugins/DSHRe"`. On Windows with the default home, use `git clone https://github.com/GRAY-XY/DSHRe.git (Join-Path $env:USERPROFILE '.dsh/plugins/DSHRe')` in PowerShell.
2. Back up the active profile's `cordis.patch.yml`, then append the block from [cordis.patch.example.yml](cordis.patch.example.yml) to `DSH_HOME/profiles/<profile>/cordis.patch.yml`. The example paths are relative to that file. Adjust them if the checkout lives elsewhere.

### Activate and verify

1. Restart the Harness from its desktop launcher or relaunch it from an external terminal with its usual command. An agent running inside DSH disconnects if it stops the server hosting its own conversation. Refresh the browser after the Harness is listening again.
2. Check the Plugins page for `dsh-upstream-step-retry` and `dsh-step-regenerate`. Open a normal model-backed conversation, send a short message, and look for **Retry this turn** after the reply ends. **Retry this step** appears only for a retryable failed or interrupted step.

If the page stays on **Reconnecting**, start the Harness from its launcher or the original terminal. If startup fails after the configuration change, restore the backed-up patch or remove the bundle with `dsh plugin --profile web remove dshre` using the active profile name. Start again and check the first startup error. Share the DSH version, profile name, and a redacted error excerpt when reporting a problem.

## Retry a request that is still running

When an in-flight model request fails with `PI_AI_ERROR` and the message `The upstream request failed.`, the plugin retries that request up to **20 times**, with a **one-second delay** before each retry. The turn stays open and retains the results of tools that already ran.

If all 20 attempts fail with the same error, the composer offers **Retry manually** and **End turn**. Each manual retry adds one attempt at the same model step. Other failures follow DSH's existing error and retry handling.

## Retry an ended turn

| Button | What it does |
| --- | --- |
| **Retry this turn** | Starts from the user input for that turn, or from the subagent notification that triggered it. The model may call tools again. |
| **Retry this step** | Starts from a failed or interrupted model request when the original step can be reconstructed. It retains earlier steps and tool results. |

Both run in the same conversation. The plugin uses the conversation's current model when one is selected. Model output, reasoning, and tool progress appear while the retry runs, with a **Cancel** button.

After a retry, the version picker shows which reply is visible and gives a short preview of each available version. **Continue with** selects that version for subsequent messages. Older versions that cannot be integrated into the current conversation are available through **View**.

## Local data

DSHRe uses the model and tools already configured in DSH. Reply versions and execution details are stored in the local DSH session and plugin storage. Review exported session data before sharing it if a reply or tool result contains private information.
