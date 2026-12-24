import ExpoModulesCore

/// Marks folders in the app's documents as not to be backed up, by iCloud or by a computer.
/// The mark on a folder covers everything in it, now and later. (On Android the whole app is
/// left out of backups by a line in its manifest, so this module is for iOS only.)
public final class BackupExclusionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BackupExclusion")

    // Creates the folder when it is not there yet, so that it carries the mark before the
    // first file goes in. Throws when the mark cannot be set or did not stay.
    Function("exclude") { (name: String) in
      guard !name.isEmpty, !name.contains("/"), !name.hasPrefix(".") else {
        throw BadFolderNameException(name)
      }
      let documents = try FileManager.default.url(
        for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      var folder = documents.appendingPathComponent(name, isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try folder.setResourceValues(values)
      folder.removeAllCachedResourceValues()
      guard try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true else {
        throw NotExcludedException(name)
      }
    }
  }
}

final class BadFolderNameException: GenericException<String> {
  override var reason: String {
    "Not the name of a folder in the app's documents: '\(param)'"
  }
}

final class NotExcludedException: GenericException<String> {
  override var reason: String {
    "The folder '\(param)' could not be left out of backups"
  }
}
