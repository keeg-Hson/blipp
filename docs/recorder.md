# Recorder and editor

Generate the project with XcodeGen (`xcodegen generate` at the repository root). Open `Blipp.xcodeproj` in Xcode 15 or newer, select your development team in Signing & Capabilities, and run on an iPhone with iOS 17 or newer. For an installable internal build, follow the [TestFlight setup and workflow](testflight.md).

The capture states are unavailable, ready, starting, recording, stopping, and finalizing. Releasing during startup records the stop intent and stops as soon as AVFoundation reports the start. New presses are ignored while a segment is stopping or finalizing. An inactive scene or capture interruption requests a stop. Returning to an active scene rechecks permissions and never resumes a segment. Microphone denial permits silent capture. The recorder checks available storage before starting and applies AVFoundation's free-space limit during capture. Only a finalized file with a usable video track and a successfully saved manifest becomes part of the draft. Very short segments are discarded.

Sources and the atomic JSON manifest live in the app sandbox, excluded from backup. Deletion updates the manifest immediately. Unreferenced source files are collected on the next launch so an old preview can finish reading them. The prototype allows 15 seconds of raw capture and up to 20 segments. Trimming affects playback duration. Deleting a segment frees its recording budget. VoiceOver, Switch Control, and touch users can use the standard Start recording / Stop recording button. There is no system picker, photo-library permission, share extension, document URL registration, or media import entry point.

The draft stores chronological playback order, trim bounds in seconds relative to each source video track, and a crop shared by all segments. The composition builder maps each range to the output timeline, retains overlapping audio, and applies orientation and crop in a 720×1280 video composition. Changes rebuild preview metadata without encoding. Render uses the exact composition snapshot currently previewed. It writes a private MP4 and keeps the editable source draft. There is no server publication endpoint in this slice. A future upload should render the current snapshot and send that artifact. The worker must preserve timeline, orientation, crop and framing when normalizing it.

## Physical-device checks

- Hold and release, rapid taps and cancellation, start/stop control with VoiceOver and Switch Control, repeated segments, and the duration and segment caps.
- Camera and microphone denial and Settings changes, silent recording, incoming calls, backgrounding during startup and recording, and subsequent capture after returning.
- Low storage before and during recording, a failed manifest write, force quit during capture, and draft restoration and orphan cleanup.
- Trim edges, mixed silent and audible segments, crop and order, loop boundaries, and visual and audio parity between editor preview and the decoded MP4. Probe codec, dimensions, and duration of the result.
