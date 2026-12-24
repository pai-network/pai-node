import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    guard let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "BackupExclusion") else { return }
    BackupExclusion.register(with: registrar.messenger())
  }
}

/// Leaves a folder out of iCloud and computer backups. Dart has no call for this (lib/phone_storage.dart).
enum BackupExclusion {
  static func register(with messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "net.painetwork.example/storage", binaryMessenger: messenger)
    channel.setMethodCallHandler { call, result in
      guard let path = call.arguments as? String else {
        result(FlutterError(code: "arguments", message: "A folder path is expected", details: nil))
        return
      }
      var folder = URL(fileURLWithPath: path, isDirectory: true)
      do {
        switch call.method {
        case "excludeFromBackup":
          var values = URLResourceValues()
          values.isExcludedFromBackup = true
          try folder.setResourceValues(values)
          result(nil)
        case "isExcludedFromBackup":
          result(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup ?? false)
        default:
          result(FlutterMethodNotImplemented)
        }
      } catch {
        result(FlutterError(code: "storage", message: error.localizedDescription, details: nil))
      }
    }
  }
}
