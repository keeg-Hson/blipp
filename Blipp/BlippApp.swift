import AVFoundation
import AVKit
import Combine
import SwiftUI
import UIKit

@main
struct BlippApp: App {
    var body: some Scene {
        WindowGroup { CaptureScreen() }
    }
}

private struct CaptureScreen: View {
    @StateObject private var recorder = Recorder()
    @Environment(\.scenePhase) private var phase
    @State private var editing = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                CameraPreview(session: recorder.session)
                    .aspectRatio(9.0 / 16, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                    .accessibilityHidden(true)
                Text("\(recorder.remaining, specifier: "%.1f") seconds left · \(recorder.draft.segments.count) segments")
                if let message = recorder.message {
                    Text(message).foregroundStyle(.secondary)
                }
                if recorder.state == .unavailable {
                    Button("Enable camera and microphone") {
                        Task { await recorder.requestPermissions() }
                    }
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    }
                }
                if recorder.state != .unavailable {
                    if recorder.state == .recording { Text("Recording…").font(.footnote) }
                    if recorder.state == .stopping || recorder.state == .finalizing {
                        Text("Saving segment…").font(.footnote)
                    }
                    if !recorder.audioEnabled { Text("Recording without audio").font(.footnote) }
                    HoldControl(onDown: recorder.press, onUp: recorder.release)
                        .frame(height: 50)
                        .accessibilityHidden(true)
                        .opacity(recorder.canRecord || recorder.busy ? 1 : 0.5)
                    Button(toggleLabel, action: recorder.toggle)
                        .disabled(!recorder.canRecord && recorder.state != .starting && recorder.state != .recording)
                }
                Button("Edit draft") { editing = true }
                    .disabled(recorder.draft.segments.isEmpty || recorder.busy)
            }
            .padding()
            .navigationTitle("Blipp")
        }
        .sheet(isPresented: $editing) { EditorScreen(recorder: recorder) }
        .onChange(of: phase, initial: true) { _, next in
            recorder.setActive(next == .active && !editing)
        }
        .onChange(of: editing) { _, next in
            recorder.setActive(phase == .active && !next)
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.wasInterruptedNotification,
                                                        object: recorder.session).receive(on: RunLoop.main)) { _ in
            recorder.setInterrupted(true)
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.interruptionEndedNotification,
                                                        object: recorder.session).receive(on: RunLoop.main)) { _ in
            recorder.setInterrupted(false)
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.runtimeErrorNotification,
                                                        object: recorder.session).receive(on: RunLoop.main)) { _ in
            recorder.captureFailed()
        }
    }

    private var toggleLabel: String {
        switch recorder.state {
        case .starting, .recording: return "Stop recording"
        case .stopping, .finalizing: return "Saving segment…"
        default: return "Start recording"
        }
    }
}

private final class PreviewSurface: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

    override func layoutSubviews() {
        super.layoutSubviews()
        if let connection = preview.connection, connection.isVideoRotationAngleSupported(90) {
            connection.videoRotationAngle = 90
        }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewSurface {
        let view = PreviewSurface()
        view.backgroundColor = .black
        view.preview.session = session
        view.preview.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ view: PreviewSurface, context: Context) {
        view.setNeedsLayout()
    }
}

private struct HoldControl: UIViewRepresentable {
    let onDown: () -> Void
    let onUp: () -> Void

    final class Coordinator: NSObject {
        var control: HoldControl
        init(_ control: HoldControl) { self.control = control }
        @objc func down() { control.onDown() }
        @objc func up() { control.onUp() }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIButton {
        var style = UIButton.Configuration.filled()
        style.title = "Hold to record"
        style.baseBackgroundColor = .systemRed
        let button = UIButton(configuration: style)
        button.addTarget(context.coordinator, action: #selector(Coordinator.down), for: .touchDown)
        button.addTarget(context.coordinator, action: #selector(Coordinator.up),
                         for: [.touchUpInside, .touchUpOutside, .touchCancel])
        return button
    }

    func updateUIView(_ view: UIButton, context: Context) {
        context.coordinator.control = self
    }
}

private struct EditorScreen: View {
    @ObservedObject var recorder: Recorder
    @Environment(\.dismiss) private var dismiss
    @State private var player = AVQueuePlayer()
    @State private var looper: AVPlayerLooper?
    @State private var timeline: Renderer.Timeline?
    @State private var previewDraft: Draft?
    @State private var exportTask: Task<Void, Never>?
    @State private var status: String?

    var body: some View {
        NavigationStack {
            Form {
                if !recorder.draft.segments.isEmpty {
                    VideoPlayer(player: player)
                        .aspectRatio(9.0 / 16, contentMode: .fit)
                    Section("Crop") {
                        cropSlider("Zoom", \.zoom, range: 1...3)
                        cropSlider("Horizontal position", \.x, range: 0...1)
                        cropSlider("Vertical position", \.y, range: 0...1)
                    }
                }
                Section("Segments") {
                    ForEach(Array(recorder.draft.segments.enumerated()), id: \.element.id) { index, segment in
                        VStack(alignment: .leading) {
                            Text("Segment \(index + 1)")
                            if segment.duration > 0.1 {
                                Slider(value: trim(segment, \.start), in: 0...max(0.000_001, segment.end - 0.1)) {
                                    Text("Trim start")
                                }
                                Slider(value: trim(segment, \.end), in: min(segment.duration - 0.000_001, segment.start + 0.1)...segment.duration) {
                                    Text("Trim end")
                                }
                            }
                        }
                    }
                    .onMove { from, to in recorder.edit { $0.segments.move(fromOffsets: from, toOffset: to) } }
                    .onDelete { indices in recorder.edit { $0.segments.remove(atOffsets: indices) } }
                    if recorder.draft.segments.isEmpty { Text("No segments") }
                }
                if let status { Text(status) }
                if let message = recorder.message { Text(message) }
                Button("Render video", action: render)
                    .disabled(timeline == nil || previewDraft != recorder.draft || exportTask != nil)
            }
            .disabled(exportTask != nil)
            .navigationTitle("Edit draft")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(exportTask == nil ? "Done" : "Cancel render") {
                        if let exportTask { exportTask.cancel() } else { dismiss() }
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    EditButton().disabled(exportTask != nil)
                }
            }
        }
        .interactiveDismissDisabled(exportTask != nil)
        .task(id: recorder.draft) { await updatePreview(recorder.draft) }
        .onDisappear {
            looper?.disableLooping()
            player.pause()
            player.removeAllItems()
            exportTask?.cancel()
        }
    }

    private func cropSlider(_ title: String, _ path: WritableKeyPath<Crop, Double>,
                            range: ClosedRange<Double>) -> some View {
        Slider(value: Binding(
            get: { recorder.draft.crop[keyPath: path] },
            set: { value in recorder.edit { $0.crop[keyPath: path] = value } }
        ), in: range) { Text(title) }
    }

    private func trim(_ segment: Segment, _ path: WritableKeyPath<Segment, Double>) -> Binding<Double> {
        Binding(
            get: { recorder.draft.segments.first(where: { $0.id == segment.id })?[keyPath: path] ?? segment[keyPath: path] },
            set: { value in
                recorder.edit { draft in
                    guard let index = draft.segments.firstIndex(where: { $0.id == segment.id }) else { return }
                    let current = draft.segments[index]
                    draft.segments[index][keyPath: path] = path == \.start
                        ? max(0, min(value, current.end - 0.1))
                        : min(current.duration, max(value, current.start + 0.1))
                }
            }
        )
    }

    private func updatePreview(_ snapshot: Draft) async {
        timeline = nil
        previewDraft = nil
        status = nil
        looper?.disableLooping()
        looper = nil
        player.pause()
        player.removeAllItems()
        guard !snapshot.segments.isEmpty else { return }
        do {
            try await Task.sleep(for: .milliseconds(120))
            let result = try await recorder.renderer().build(snapshot)
            try Task.checkCancellation()
            guard snapshot == recorder.draft else { return }
            let item = AVPlayerItem(asset: result.media)
            item.videoComposition = result.video
            looper = AVPlayerLooper(player: player, templateItem: item)
            timeline = result
            previewDraft = snapshot
            player.play()
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { status = error.localizedDescription }
        }
    }

    private func render() {
        guard let timeline, previewDraft == recorder.draft, exportTask == nil else { return }
        status = "Rendering…"
        exportTask = Task { @MainActor in
            defer { exportTask = nil }
            do {
                try await recorder.renderer().export(timeline)
                status = "Rendered to private app storage."
            } catch {
                status = Task.isCancelled ? "Render canceled." : error.localizedDescription
            }
        }
    }
}
