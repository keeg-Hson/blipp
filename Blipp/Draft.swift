import Foundation
import CoreGraphics

struct Segment: Codable, Identifiable, Equatable {
    var id: UUID
    var duration: Double
    var start: Double = 0
    var end: Double
}

struct Crop: Codable, Equatable {
    // Position in the available pan range, after orienting the source.
    var x: Double = 0.5
    var y: Double = 0.5
    var zoom: Double = 1
}

struct Draft: Codable, Equatable {
    var segments: [Segment] = []
    var crop = Crop()

    var recordedDuration: Double { segments.reduce(0) { $0 + $1.duration } }
}

struct DraftStore {
    let directory: URL

    init() throws {
        var directory = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true
        ).appendingPathComponent("BlippDraft", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
        self.directory = directory
        // A rendered publication artifact is disposable across launches.
        try? FileManager.default.removeItem(at: exportURL)
    }

    var manifest: URL { directory.appendingPathComponent("draft.json") }
    var exportURL: URL { directory.appendingPathComponent("publication.mp4") }
    func source(_ id: UUID) -> URL { directory.appendingPathComponent(id.uuidString + ".mov") }

    func load() throws -> Draft {
        guard FileManager.default.fileExists(atPath: manifest.path) else { return Draft() }
        return try JSONDecoder().decode(Draft.self, from: Data(contentsOf: manifest))
    }

    func save(_ draft: Draft) throws {
        try JSONEncoder().encode(draft).write(to: manifest, options: .atomic)
    }

    func removeOrphans(keeping draft: Draft) {
        let keep = Set(draft.segments.map { source($0.id).lastPathComponent })
        guard let files = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil
        ) else { return }
        for file in files where file.pathExtension == "mov" && !keep.contains(file.lastPathComponent) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    func requireStorage() throws {
        let values = try directory.resourceValues(forKeys: [.volumeAvailableCapacityKey])
        guard let capacity = values.volumeAvailableCapacity, capacity >= 100_000_000 else {
            throw BlippError.lowStorage
        }
    }
}

enum BlippError: LocalizedError {
    case lowStorage, cameraUnavailable, invalidMedia, exportFailed

    var errorDescription: String? {
        switch self {
        case .lowStorage: return "Free up some storage and try again."
        case .cameraUnavailable: return "The camera is unavailable."
        case .invalidMedia: return "The segment could not be read."
        case .exportFailed: return "The video could not be rendered."
        }
    }
}
