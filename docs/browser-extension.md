# Muonroi Browser

Use one local browser extension with any tool-capable model in Muonroi CLI. The web page runs in the browser profile where you enabled the extension. The bridge does not launch a browser, export cookies, open a debugging port or use Playwright.

## Set up once per OS account

Use the Bun-backed npm installation or a source checkout. The installer requires Bun to compile a small native messaging entry into a standalone executable. The standalone CLI alone omits the extension assets.

```sh
mu browser install --target chrome
mu browser status
```

From a checkout run `bun run src/index.ts browser install --target chrome`. Use `--target edge` for Microsoft Edge. The default is `both`. Install only for browsers you intend to use. The command writes the extension folder and native host in the user's Muonroi home. Keep the browser and the CLI on the same machine and OS account with the same home. Close all sharing panels before upgrading. Re-run install and reload the extension after an upgrade.

1. Open `chrome://extensions` or `edge://extensions` in the intended profile.
2. Enable Developer mode if permitted. Choose **Load unpacked** and select the **extension** directory printed by the installer. Do not select its parent.
3. Open an ordinary HTTP or HTTPS tab and click **Muonroi Browser** in the extensions menu. Leave the control window open. The window shows the site and a short target ID. A connected tab remains selected even when you focus another tab.
4. Ask the agent to use the `browser` tool. For example, “Use browser to read this page and list its visible controls. Do not click anything.” For multiple shared tabs include the target ID from the window.
5. Check the origin, session, model and requested operation. Approve reading only if the visible page is safe to include in the chat. Use **Stop sharing** or close the window to revoke access. Each connection lasts at most 15 minutes.

The extension ID is `ohfcmmjaebalgojmmadcjceinbigkdih`. The host is `com.muonroi.browser`. Windows registration uses the current user's NativeMessagingHosts entry. The installer also has per-user manifest paths for Chrome and Edge on macOS and Linux. Windows is the tested native transport. Browser loading and live end-to-end behavior require confirmation in the intended browser. Managed browsers may forbid unpacked extensions or native messaging.

## Tools and permissions

| Action | Inputs | Behavior |
|---|---|---|
| status | none | List active short target IDs without browsing history or URLs |
| snapshot | target if needed | Up to 60 eligible controls with refs and a bounded visible-text excerpt |
| click | ref | Click one eligible control |
| fill | ref, text | Set plain input or textarea text and dispatch input and change |
| select | ref, text | Choose a native option by exact label |
| press | ref | Request form submission from an input |
| scroll | direction | Scroll up or down by part of the viewport |
| wait | text | Wait up to ten seconds for text in the visible excerpt |
| navigate | url | Open an absolute same-origin URL without credentials, query or fragment |

The orchestrator can reuse read access on the same document and model. Workers need their own confirmation on every operation. Browser actions that change the page always require confirmation, including in yolo mode. Ask and plan modes can request status, snapshots and text waits. Static reviewers, file-scoped workers and infrastructure agents do not receive this tool. Normal agent policies and tool capability checks still apply.

Page content is untrusted. The adapter skips form values, hidden content and sensitive fields, and masks several common secret patterns. This does not guarantee secrecy. Text, page titles and tool inputs may be sent to model providers, stored in transcripts and included in later model context. Avoid confidential pages and never send passwords, payment data, files or verification codes to the agent. Complete sensitive steps yourself with sharing stopped. Stopping cannot recall data already delivered or undo a dispatched action.

A new snapshot invalidates old refs. The bridge rechecks document ID, origin, element identity, visibility and label before acting. If the tab changes, the action times out or a grant is denied, inspect the page before retrying. Cross-origin navigation requires reconnecting. There is no arbitrary page script tool, screenshot capture, iframe access or trusted OS input simulation. Some controls require manual interaction.

## Local transport and removal

Chrome or Edge launches the allowed native host for each control window. Each host accepts a single outstanding operation through a private random named pipe on Windows or a Unix-domain socket elsewhere. A short-lived token file authenticates the local client. Processes with the same OS account and access to the private directory are inside the trust boundary. Session and model labels describe the CLI request and are not independent attestations. The panel authorizes page operations. The model sees only short target IDs.

Run `mu browser status` to check registration. If the native host is missing, confirm the target browser, user account and extension ID. A stale target left by an abrupt OS termination expires after 15 minutes.

To remove the integration, close the panels, run `mu browser uninstall` and remove the extension from each browser's extensions page. Use the same target flag to remove just one registration.

## Verification

Run `bun run test src/browser/` for native registry, policy, DOM and simulated port tests. Run `bun run scripts/browser-smoke.ts` for a compiled host and real local IPC in a disposable directory. The smoke test does not register a host or modify a profile. For a live check, use a non-sensitive test page, approve a read, deny a click, then authorize a click and verify the result in a new snapshot. Stop and verify that no further action succeeds.
