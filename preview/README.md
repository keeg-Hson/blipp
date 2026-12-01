# Blipp browser preview

From the repository root on Fedora, run:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory preview/dist
```

Open <http://localhost:8765> in Firefox or Chrome and choose **Enable camera**. Allow video and, if desired, audio. Hold the record button or use Start/Stop. Record multiple segments, trim or reorder them, then choose Play loop. Adjust crop while the loop plays.

The preview runs in the current tab and keeps segments in browser memory. Refreshing or closing the tab clears the draft. It needs no Blipp backend, accounts, packages, services, or credentials. Preview uses the browser's MediaRecorder and playback APIs, including when the microphone is unavailable and the camera is permitted. It does not publish or export a rendered file.
