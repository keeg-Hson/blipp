import AVFoundation

struct Renderer {
    let store: DraftStore
    static let size = CGSize(width: 720, height: 1280)

    struct Timeline {
        let media: AVComposition
        let video: AVVideoComposition
    }

    func build(_ draft: Draft) async throws -> Timeline {
        let media = AVMutableComposition()
        guard let video = media.addMutableTrack(
            withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid
        ), let audio = media.addMutableTrack(
            withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid
        ) else { throw BlippError.invalidMedia }

        var cursor = CMTime.zero
        var instructions: [AVVideoCompositionInstructionProtocol] = []
        for segment in draft.segments {
            try Task.checkCancellation()
            let source = AVURLAsset(url: store.source(segment.id))
            let tracks = try await source.loadTracks(withMediaType: .video)
            guard let track = tracks.first else { throw BlippError.invalidMedia }
            let (trackRange, naturalSize, orientation) = try await track.load(
                .timeRange, .naturalSize, .preferredTransform
            )
            let start = CMTime(seconds: segment.start, preferredTimescale: 60_000)
            let end = CMTime(seconds: segment.end, preferredTimescale: 60_000)
            let range = CMTimeRange(
                start: trackRange.start + start,
                end: min(trackRange.start + end, trackRange.end)
            )
            guard range.duration > .zero else { throw BlippError.invalidMedia }
            try video.insertTimeRange(range, of: track, at: cursor)

            let audioTracks = try await source.loadTracks(withMediaType: .audio)
            if let sourceAudio = audioTracks.first {
                let sourceRange = try await sourceAudio.load(.timeRange)
                let overlap = CMTimeRangeGetIntersection(range, otherRange: sourceRange)
                if overlap.isValid && overlap.duration > .zero {
                    try audio.insertTimeRange(overlap, of: sourceAudio, at: cursor + overlap.start - range.start)
                }
            }

            let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: video)
            layer.setTransform(transform(naturalSize, orientation, draft.crop), at: cursor)
            let instruction = AVMutableVideoCompositionInstruction()
            instruction.timeRange = CMTimeRange(start: cursor, duration: range.duration)
            instruction.layerInstructions = [layer]
            instructions.append(instruction)
            cursor = cursor + range.duration
        }
        guard cursor > .zero else { throw BlippError.invalidMedia }
        let composition = AVMutableVideoComposition()
        composition.renderSize = Self.size
        composition.frameDuration = CMTime(value: 1, timescale: 30)
        composition.instructions = instructions
        return Timeline(media: media, video: composition)
    }

    private func transform(_ size: CGSize, _ orientation: CGAffineTransform, _ crop: Crop) -> CGAffineTransform {
        let bounds = CGRect(origin: .zero, size: size).applying(orientation).standardized
        let scale = max(Self.size.width / bounds.width, Self.size.height / bounds.height) * CGFloat(crop.zoom)
        let x = (Self.size.width - bounds.width * scale) * CGFloat(crop.x)
        let y = (Self.size.height - bounds.height * scale) * CGFloat(crop.y)
        return orientation
            .concatenating(CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY))
            .concatenating(CGAffineTransform(scaleX: scale, y: scale))
            .concatenating(CGAffineTransform(translationX: x, y: y))
    }

    func export(_ timeline: Timeline) async throws {
        try store.requireStorage()
        let destination = store.exportURL
        if FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.removeItem(at: destination)
        }
        guard let session = AVAssetExportSession(asset: timeline.media, presetName: AVAssetExportPreset1920x1080),
              session.supportedFileTypes.contains(.mp4) else { throw BlippError.exportFailed }
        session.videoComposition = timeline.video
        session.outputURL = destination
        session.outputFileType = .mp4
        session.shouldOptimizeForNetworkUse = true
        await withTaskCancellationHandler {
            await session.export()
        } onCancel: {
            session.cancelExport()
        }
        guard session.status == .completed, !Task.isCancelled else {
            try? FileManager.default.removeItem(at: destination)
            throw session.error ?? BlippError.exportFailed
        }
    }
}
