# dsh-logcat · Android debugging in DSH Web

[简体中文](README.md) · [Setup](#setup) · [Logs](#logs) · [Apps](#apps) · [Screen mirroring](#screen-mirroring) · [Files](#files) · [Performance](#performance) · [Data and privacy](#data-and-privacy)

Debug an Android device from the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web sidebar. Watch logs while you use your app, then review the logs and screenshots captured around a crash or freeze and turn them into a bug report.

## Setup

Run this command on the computer hosting DSH Web. If you use a profile other than `web`, substitute its name below.

```sh
dsh plugin --profile web add dsh-logcat
```

Open DSH Web and select **Logcat 实机调试** in the sidebar. If DSH asks for a restart, restart `dsh web` and refresh the page. The plugin looks for Android Debug Bridge (adb) automatically. If it can't find adb, select **一键安装 adb** in the panel.

<details>
<summary>Compatibility, updates and removal</summary>

The current source requires DSH `^0.3.0-rc.1` and Node.js 22.x (22.19.0 or later) or 24 and above. The install command fetches a published release. Its layout may differ slightly from the screenshots.

Update to the latest published release:

```sh
dsh plugin --profile web add dsh-logcat@latest
```

Remove the plugin from this profile:

```sh
dsh plugin --profile web remove dsh-logcat
```

</details>

### See your first app logs

> Only connect devices you have permission to debug. Once enabled, the plugin collects logs from authorized devices even when the panel is closed. See [Data and privacy](#data-and-privacy) for storage locations and how to turn off regular log files.

1. On your phone, enable **Developer options → USB debugging**. Connect it to the computer with a USB data cable, unlock the phone and approve the debugging prompt.
2. At the top of the panel, select the device marked `device`. Open the app you want to test on the phone.
3. In **Apps (应用)**, search by app name or package name, **click the row** and select **View logs (看日志)** at the bottom. Already know the package name? Enter it in **Logs (日志) → Test package (测试包名)** and press Enter.
4. Reproduce the issue on your phone. Click a log entry to read the surrounding lines. If the app has already closed, open **Crashes (崩溃)** to check for a snapshot.

### Connect over Wi-Fi instead (Android 11 or later)

Connect the computer and phone to the same local network. In the log toolbar, select **WiFi → 扫码配对 → 生成二维码** to generate a QR code. On the phone, open **Developer options → Wireless debugging → Pair device with QR code** and scan it. Select the wireless entry marked `device` in the device list.

| Generate the QR code on the computer | Check the connection in the device list |
| --- | --- |
| <img src="docs/images/qr-pairing.png" width="350" alt="Wireless debugging dialog with the QR pairing tab and code generation button"> | <img src="docs/images/wifi-connected.png" width="410" alt="Wireless connections marked device in the device list"> |

If scanning fails, switch to **Manual entry (手动输入)**. Pair using the port in the phone's pairing code dialog. If you still need to connect after pairing, use the port on the main Wireless debugging screen. These ports are usually different.

## Logs

On the **日志** tab, select a severity and enter a query. Plain words match if any one appears. Use quotes for a phrase and combine fields to narrow the results. You can save frequent searches as presets.

| Find | Query |
| --- | --- |
| Lines containing either word | `Exception timeout` |
| System messages about an unresponsive app | `"ANR in"` |
| Warnings and above, excluding the chatty tag | `level:>=W -tag:chatty` |
| A phrase in messages from a specific process and thread | `pid:1234 tid:1234 msg:"disk full"` |

<img src="docs/images/log-stream.png" width="780" alt="Live log stream with severity, keyword and package filters above the list and a pause button at bottom right">

- **Pause to read:** Collection continues in the background. Resuming adds up to the latest 800 lines to the paused view. Check **History (历史)** for older regular log entries saved to disk.
- **Read context:** Click a line to see up to 10 lines before and after it and inspect formatted JSON. Collapsing repeated lines affects the display only, not exports.
- **Keep important entries:** Use Ctrl (⌘ on macOS) to select individual lines or Shift to select a range. Stars are kept in memory only. Export to `.txt` to keep a copy.
- **Find an earlier issue:** Open **History (历史)**, then choose **返回实时** to return to live logs. The package filter uses current process IDs. If a process has exited, clear **测试包名** and press Enter before searching its history.
- **Check system events:** Switch to **Events** to see app launches, exits and other lifecycle events. This separate event stream ignores the test package filter.

### Investigate crashes and unresponsive apps (ANRs)

Open **Crashes (崩溃)** and look for the time and process involved. Similar incidents appear together. Review the exception or ANR reason, stack trace, nearby logs and any screenshot. Add steps to reproduce and notes, then export a Markdown report.

For help interpreting the evidence, select **交给 AI** from a log entry, a selection or a crash report. Review and edit the redacted preview, then choose **加入会话草稿** to add it to the chat draft. This does not send a message or attach screenshots. Long selections include only complete lines within the first 12,000 characters.

## Apps

**Click a row to inspect one app. Use the checkboxes for bulk actions.** The right pane shows details such as version and permissions. At the bottom, **看日志** opens the app's logs, **信息页** opens Android's app settings and **导出 APK** downloads `base.apk` only, without split APKs.

<img src="docs/images/app-manager.png" width="460" alt="Apps tab with name, package and running filters, app list on the left, details on the right and actions below">

The screenshot shows **System apps (系统应用)** enabled. They are hidden by default. A green dot means a process was detected, not that the app is in the foreground. Select **Running (运行中)** to show only apps with active processes. Status updates about every five seconds.

- **Install a test build:** Check the selected device, click the APK install button on the log toolbar and pick a local APK. Confirm on the phone if prompted.
- **Copy packages or export a list:** With no boxes checked, bulk actions apply to all filtered results. Otherwise they apply only to checked apps. The list export is JSON, not an APK.
- **Before stopping an app, clearing data or uninstalling**, verify the device and package. Stopping interrupts the app. Clearing data or uninstalling can erase local data.

## Screen mirroring

Open **Screen (屏幕)** to start mirroring. Click to tap, drag to swipe, scroll with the wheel and right-click to go back. The view follows device rotation. Choose **下载** to save the current frame as a PNG. No desktop installation of scrcpy is required.

**Video stream (视频流)** uses H.264. The resolution menu follows rotation without changing the selected scale. **Image frames (图片帧)** uses full-resolution PNG screenshots. The status bar shows the dimensions of the received frame.

| Portrait | Landscape |
| --- | --- |
| <img src="docs/images/screen-portrait.png" width="380" alt="Portrait view with resolution and text input controls above the phone screen"> | <img src="docs/images/screen-landscape.png" width="380" alt="Landscape view after rotating the phone"> |

<details>
<summary>Make room for the chat while debugging</summary>

Drag the left edge to resize the panel. Use the title bar to switch between **悬浮** (overlay the chat) and **推挤** (move the chat aside), or hide the device metrics.

CPU shows device-wide usage over the sampling interval. Memory uses total minus `MemAvailable` when possible, so reclaimable cache is not all counted as used. The panel and `device_stats` share a sample for two seconds per device.

<img src="docs/images/narrow-panel.png" width="320" alt="Device, CPU, memory, disk, network and battery cards in a two-column layout">

</details>

## Files

Open the destination in **Files (文件)**, then drop files into the panel or select multiple files at once. The progress bar tracks the transfer to the DSH host. **Wait for the device write and verification to finish.** Uploads never overwrite existing files. Canceling does not undo completed writes.

| Action | Limits per file |
| --- | --- |
| Upload | Up to 64 MiB under `/sdcard/Download`, `/sdcard/Documents` or `/data/local/tmp`, including their subfolders. The equivalent `/storage/emulated/0` paths for the first two directories also work. |
| Standard download | Up to 256 MiB |
| Preview | Up to 1 MiB for text or JSON and 5 MiB for PNG, JPEG or WebP |

<img src="docs/images/file-browser.png" width="740" alt="Download directory in the file browser with a name filter, sizes, modification times and download actions">

## Performance

To compare memory usage across two runs of the same action, such as opening a list:

1. Launch the app on the phone. In **Performance (性能)**, enter its package name or choose **跟随日志** to follow the log filter. The panel does not launch the app for you.
2. Choose a sampling interval of 1, 2, 5 or 10 seconds and select **开始记录** to start. Use **添加标记** when you open the list, then **停止记录** when you're done.
3. Repeat with the same package to compare the two recordings. Review CPU, memory, thread counts, frame data and launch events, or export a CSV.

Recording stops if you leave the tab, sampling is interrupted or the recording reaches 1,800 samples. Only the last two recordings are kept in memory. Export before refreshing the page or switching devices.

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| Device missing or `unauthorized` | Run `adb devices` on the DSH host. If the list is empty, check the cable and USB debugging. For `unauthorized`, unlock the phone and approve the prompt. |
| App missing from the list | Search by full package name. Names and icons load on demand. Enable **系统应用** for system apps. Running status checks main and child processes for the primary Android user (user 0) only. |
| App is running but no logs appear | Check the device, clear **测试包名**, press Enter, clear keywords and select severity **A**. Try reproducing the issue again. |
| Mirroring is black or slow | Unlock the device and try 50% resolution in video stream mode. Browsers without WebCodecs fall back to image frames (图片帧). |
| App data directory won't open | Regular logs, mirroring and shared storage transfers don't require root. Android restricts private app directories and some process details in the **逆向** tab. |

## Data and privacy

Logs and screenshots may include account details, device identifiers or app data. **Raw files are not redacted.** The AI preview may miss sensitive information. Check reports, logs and screenshots before sharing them.

| Data | Location on the DSH host | Default behavior |
| --- | --- | --- |
| Regular logs | `~/.dsh/logcat/logs` | 64 MiB per file, retained for 14 days with a 512 MiB limit per device |
| Crash and ANR snapshots | `~/.dsh/logcat/crashes` | Saves nearby logs separately and attempts to capture a screenshot when an incident is detected |

Set `DSH_LOGCAT_PERSIST=off` before starting DSH to stop writing regular logs to disk. **This does not disable crash snapshots or screenshots.** To change the file size, retention period and per-device storage limit, set `DSH_LOGCAT_DAY_MB`, `DSH_LOGCAT_RETAIN_DAYS` and `DSH_LOGCAT_MAX_MB`, respectively.

## License and credits

This project is adapted from [WindyPro-rourou/dsh-logcat](https://github.com/WindyPro-rourou/dsh-logcat) and distributed under the [Apache License 2.0](LICENSE). Mirroring uses `scrcpy-server` v3.3.1 from [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0). The original plugin and bundled components retain their respective copyright and license notices. Thanks to [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) and [ws](https://github.com/websockets/ws).
