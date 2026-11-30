import AVFoundation
import SwiftUI
import UIKit

@MainActor
final class Recorder: NSObject, ObservableObject, AVCaptureFileOutputRecordingDelegate {
    enum State: Equatable {
        case unavailable, ready, starting, recording, stopping, finalizing
    }

    @Published private(set) var state = State.unavailable
    @Published private(set) var draft = Draft()
    @Published private(set) var audioEnabled = false
    @Published var message: String?

    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.blipp.capture")
    private let output = AVCaptureMovieFileOutput()
    private let store: DraftStore?
    private var microphone: AVCaptureDeviceInput?
    private var active = false
    private var interrupted = false
    private var scheduling = false
    private var wantsRecording = false
    private var segmentID: UUID?
    private var pendingBudget = 0.0
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid

    let durationLimit = 15.0
    let segmentLimit = 20
    let minimumSegment = 0.1

    override init() {
        let opened = Result { () throws -> (DraftStore, Draft) in
            let store = try DraftStore()
            let draft = try store.load()
            store.removeOrphans(keeping: draft)
            return (store, draft)
        }
        store = try? opened.get().0
        super.init()
        switch opened {
        case .success((_, let saved)): draft = saved
        case .failure: message = "The saved draft could not be opened."
        }
    }

    var remaining: Double { max(0, durationLimit - draft.recordedDuration) }
    var busy: Bool { state == .starting || state == .recording || state == .stopping || state == .finalizing }
    var canRecord: Bool {
        state == .ready && remaining >= minimumSegment && draft.segments.count < segmentLimit
    }

    func requestPermissions() async {
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
        }
        if AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
           AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .audio)
        }
        refresh()
    }

    func setActive(_ active: Bool) {
        self.active = active
        if !active { release() }
        refresh()
    }

    func setInterrupted(_ interrupted: Bool) {
        self.interrupted = interrupted
        if interrupted { release() }
        refresh()
    }

    func captureFailed() {
        release()
        message = "Camera interrupted. Try reopening the recorder."
        refresh()
    }

    private func refresh() {
        guard !busy, !scheduling, store != nil else { return }
        let authorized = AVCaptureDevice.authorizationStatus(for: .video) == .authorized
        let shouldRun = active && !interrupted && authorized
        state = .unavailable
        if !shouldRun {
            if active && !authorized { message = "Allow camera access in Settings to record." }
            sessionQueue.async { [session] in session.stopRunning() }
            return
        }

        scheduling = true
        let audio = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        audioEnabled = audio
        // All session configuration and start/stop calls share one serial queue.
        let oldMic = microphone
        sessionQueue.async { [weak self, session, output] in
            var mic = oldMic
            session.beginConfiguration()
            session.sessionPreset = .high
            if session.inputs.isEmpty,
               let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
               let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) {
                session.addInput(input)
            }
            if !audio, let present = mic {
                session.removeInput(present)
                mic = nil
            }
            if audio, mic == nil, let device = AVCaptureDevice.default(for: .audio),
               let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) {
                session.addInput(input)
                mic = input
            }
            if !session.outputs.contains(output), session.canAddOutput(output) { session.addOutput(output) }
            session.commitConfiguration()
            let hasVideo = output.connection(with: .video) != nil
            if hasVideo && !session.isRunning { session.startRunning() }
            let running = hasVideo && session.isRunning
            let configuredMic = mic
            Task { @MainActor in
                guard let self else { return }
                self.microphone = configuredMic
                self.audioEnabled = configuredMic != nil
                self.scheduling = false
                guard self.active, !self.interrupted,
                      AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
                      (AVCaptureDevice.authorizationStatus(for: .audio) == .authorized) == audio else {
                    self.refresh()
                    return
                }
                self.state = running ? .ready : .unavailable
                if !running { self.message = BlippError.cameraUnavailable.localizedDescription }
            }
        }
    }

    func press() {
        guard canRecord, active, !interrupted, let store else { return }
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
              AVCaptureDevice.authorizationStatus(for: .audio) == .authorized || !audioEnabled else {
            refresh()
            return
        }
        do {
            try store.requireStorage()
            let id = UUID()
            segmentID = id
            pendingBudget = remaining
            wantsRecording = true
            state = .starting
            message = nil
            output.maxRecordedDuration = CMTime(seconds: remaining, preferredTimescale: 600)
            output.minFreeDiskSpaceLimit = 50_000_000
            if let connection = output.connection(with: .video),
               connection.isVideoRotationAngleSupported(90) {
                connection.videoRotationAngle = 90
            }
            backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Finish segment") { [weak self] in
                Task { @MainActor in
                    self?.release()
                    self?.endBackgroundTask()
                }
            }
            output.startRecording(to: store.source(id), recordingDelegate: self)
        } catch {
            message = error.localizedDescription
        }
    }

    func release() {
        wantsRecording = false
        if state == .recording {
            state = .stopping
            output.stopRecording()
        }
    }

    func toggle() {
        if state == .starting || state == .recording { release() }
        else { press() }
    }

    nonisolated func fileOutput(
        _ output: AVCaptureFileOutput, didStartRecordingTo url: URL,
        from connections: [AVCaptureConnection]
    ) {
        Task { @MainActor in
            guard state == .starting, let segmentID, url == store?.source(segmentID) else { return }
            state = .recording
            if !wantsRecording { release() }
        }
    }

    nonisolated func fileOutput(
        _ output: AVCaptureFileOutput, didFinishRecordingTo url: URL,
        from connections: [AVCaptureConnection], error: Error?
    ) {
        let usable = error == nil ||
            ((error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool == true)
        let failure = error?.localizedDescription
        Task { @MainActor in
            await finish(url, usable: usable, failure: failure)
        }
    }

    private func finish(_ url: URL, usable: Bool, failure: String?) async {
        guard let id = segmentID, let store, url == store.source(id) else { return }
        state = .finalizing
        defer {
            segmentID = nil
            wantsRecording = false
            endBackgroundTask()
            state = .unavailable
            refresh()
        }
        do {
            guard usable else { throw BlippError.invalidMedia }
            let asset = AVURLAsset(url: url)
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard let track = tracks.first else { throw BlippError.invalidMedia }
            let range = try await track.load(.timeRange)
            // The editor's clock begins at the first video sample.
            let duration = min(range.duration.seconds, pendingBudget)
            guard duration.isFinite, duration >= minimumSegment else { throw BlippError.invalidMedia }
            var updated = draft
            updated.segments.append(Segment(id: id, duration: duration, end: duration))
            try store.save(updated)
            draft = updated
        } catch {
            try? FileManager.default.removeItem(at: url)
            message = failure ?? error.localizedDescription
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    func edit(_ change: (inout Draft) -> Void) {
        guard !busy, let store else { return }
        var updated = draft
        change(&updated)
        do {
            try store.save(updated)
            draft = updated
            // Source files remain available to any preview still reading the old draft.
            // Unreferenced files are collected at the next launch.
        } catch {
            message = error.localizedDescription
        }
    }

    func renderer() throws -> Renderer {
        guard let store else { throw BlippError.invalidMedia }
        return Renderer(store: store)
    }
}
