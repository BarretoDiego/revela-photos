import ExpoModulesCore
import Foundation
import Photos

public final class FototecaOriginalsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FototecaOriginals")

    AsyncFunction("exportOriginals") { (identifier: String, allowNetwork: Bool) async throws -> [[String: String]] in
      guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [identifier], options: nil).firstObject else {
        throw OriginalsError.assetUnavailable
      }

      let resources = PHAssetResource.assetResources(for: asset)
      let preferredType: PHAssetResourceType = asset.mediaType == .video ? .video : .photo
      guard let primary = resources.first(where: { $0.type == preferredType }) else {
        throw OriginalsError.originalUnavailable
      }
      let motion = resources.first { $0.type == .pairedVideo }
      if asset.mediaSubtypes.contains(.photoLive) && motion == nil {
        throw OriginalsError.originalUnavailable
      }

      var originals = [("primary", primary)]
      if let motion {
        originals.append(("motion", motion))
      }
      originals.append(contentsOf: resources.filter { $0.type == .alternatePhoto }.map { ("alternate", $0) })

      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("fototeca-originals-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      do {
        return try await self.exportResources(originals, to: directory, allowNetwork: allowNetwork)
      } catch {
        try? FileManager.default.removeItem(at: directory)
        throw error
      }
    }
  }

  private func exportResources(
    _ resources: [(String, PHAssetResource)],
    to directory: URL,
    allowNetwork: Bool
  ) async throws -> [[String: String]] {
    let options = PHAssetResourceRequestOptions()
    options.isNetworkAccessAllowed = allowNetwork
    let manager = PHAssetResourceManager.default()
    var result: [[String: String]] = []
    for (index, (role, resource)) in resources.enumerated() {
      let file = directory.appendingPathComponent("\(index)-\(URL(fileURLWithPath: resource.originalFilename).lastPathComponent)")
      try await manager.writeData(for: resource, toFile: file, options: options)
      result.append([
        "role": role, "uri": file.absoluteString, "filename": resource.originalFilename,
      ])
    }
    return result
  }
}

private enum OriginalsError: LocalizedError {
  case assetUnavailable
  case originalUnavailable

  var errorDescription: String? {
    switch self {
    case .assetUnavailable: return "A mídia não está disponível na fototeca."
    case .originalUnavailable: return "Os componentes originais da mídia não estão disponíveis."
    }
  }
}
