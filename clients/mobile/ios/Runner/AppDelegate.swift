import AVFoundation
import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  private let ringer = Ringer()

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    guard let line = engineBridge.pluginRegistry.registrar(forPlugin: "ZenConnectLine") else { return }
    let channel = FlutterMethodChannel(name: "zenconnect/line", binaryMessenger: line.messenger())
    channel.setMethodCallHandler { [ringer] call, result in
      switch call.method {
      case "ring":
        let tone = call.arguments as? String ?? "zen"
        ringer.start(line.lookupKey(forAsset: "assets/tones/\(tone).wav"), silent: tone == "silent")
        result(nil)
      case "quiet":
        ringer.stop()
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }
}

/// Plays the chosen ringtone while a call rings in the open app. It follows the
/// side switch, and lets go of the sound before the call takes it.
final class Ringer {
  private var player: AVAudioPlayer?

  func start(_ asset: String, silent: Bool) {
    stop()
    guard !silent, let path = Bundle.main.path(forResource: asset, ofType: nil) else { return }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.soloAmbient, mode: .default)
    try? session.setActive(true)
    player = try? AVAudioPlayer(contentsOf: URL(fileURLWithPath: path))
    player?.numberOfLoops = -1
    player?.play()
  }

  func stop() {
    player?.stop()
    player = nil
  }
}
