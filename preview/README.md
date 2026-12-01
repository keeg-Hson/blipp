# Blipp desktop preview

## Run Studio, Feed, and Moderation together on Fedora

Use Node.js 24, Python only for the standalone option below, PostgreSQL server tools (`initdb`, `pg_ctl`, `createdb`), and FFmpeg with the `libx264` encoder. The same dependencies as the Fedora backend tests work. Use Chrome or Chromium with H.264 MP4 recording support. The standalone studio can use other browsers' recording formats.

From the repo root:

```sh
npm --prefix server ci
bash preview/run-desktop.sh
```

Open the exact `http://127.0.0.1:...` address printed by the launcher. It chooses a free port automatically. Pass a port to prefer one, for example `bash preview/run-desktop.sh 8767`. If that port is occupied, omit the argument and use the new printed address. Leave the process running while testing.

The launcher creates a disposable PostgreSQL database on a private Unix socket and uses private temporary files as a local equivalent of object storage. To use a PostgreSQL database you already set aside for tests, set `BLIPP_DESKTOP_DATABASE_URL`. The launcher uses a new schema and removes it at shutdown. Ctrl+C stops the preview and removes its temporary data.

This is a loopback-only development launcher. It issues short-lived demo credentials for Creator, Moderator, and Viewer and uses the existing server JWT verifier and authorization checks. Anyone with access to this loopback service can choose a demo account. Keep it private. The local media parser is a separate process with no database or storage credentials passed in its environment. Production uses the existing network-disabled parser container and separate identity and object-storage configuration.

## Verify the flow

1. Choose **Creator**, enable your camera, and record at least two segments. Trim a segment, move it earlier or later, then play the loop. Click **Publish** and note the post ID. The studio shows session creation, upload, processing, and moderation status.
2. In a second tab at the same address, choose **Viewer**. The feed omits the pending post. Paste its ID into **Open post** to verify that direct playback also fails.
3. In a third tab, choose **Moderator**, refresh the queue if needed, select **Review clip**, and click **Approve**.
4. Refresh the viewer feed, play the clip, and check its trim, order, and crop. The creator status updates automatically.
5. Back in the creator tab, choose **Delete post**. The viewer's next playback request fails. The preview checks the feed about every two seconds, and clears the current player when it confirms the post was removed. Access checks apply to new requests. A response that already began or bytes already downloaded cannot be recalled.

The studio uploads immutable H.264 MP4 segments with AAC when supported. It submits the same trim bounds, segment order, and crop used in the in-tab preview. The FFmpeg worker renders the final 720×1280 MP4 at 30 frames per second, so cut points can differ by a frame. The editor leaves a small margin at the end of each recorded segment to account for recorder finalization. Browsers without AAC capture can publish silent video if they support H.264 MP4.

If a request fails, **Retry publish** resumes the same session and upload receipts. Once submission begins, retries replay the exact request ID and manifest so a lost response cannot create another post. **Cancel submission** deletes that session before unlocking the draft. Keep the creator tab open while testing. Draft segments and retry state live in that tab.

## Standalone camera and editor

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory preview/dist
```

Open <http://127.0.0.1:8765> to record and edit without the backend. This mode has no publishing controls.
