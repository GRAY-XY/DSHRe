# DSHRe

Retry plugins for DeepSeek Harness (DSH). Resume a failed model request in place, or generate a new reply from an existing turn and choose which version to continue with.

## Install on DSH NEXT Desktop

The plugins use the DSH NEXT runtime and its V4 session format. The instructions below are for Windows and the default desktop profile.

1. Clone the repository into the DSH plugin directory from PowerShell:

   ```powershell
   $dshRoot = Join-Path $env:USERPROFILE '.dsh'
   $pluginRoot = Join-Path $dshRoot 'plugins'
   New-Item -ItemType Directory -Force -Path $pluginRoot | Out-Null
   git clone https://github.com/GRAY-XY/DSHRe.git (Join-Path $pluginRoot 'DSHRe')
   notepad (Join-Path $dshRoot 'profiles/desktop/cordis.patch.yml')
   ```

2. Append the block from [cordis.patch.example.yml](cordis.patch.example.yml) to `profiles/desktop/cordis.patch.yml`. Replace any existing entries for older builds of these retry plugins before adding the new block. Keep the rest of your profile as it is.
3. Save the file and restart DSH NEXT. If your profile uses a different DSH home or clone location, adjust the two plugin paths relative to the profile directory.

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
