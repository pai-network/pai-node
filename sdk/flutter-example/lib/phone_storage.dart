/// Where this app keeps what must not be lost and must not be read by others.
///
/// The SDK's [FileStorage] does the file work: one revision after the other,
/// written beside the old file and moved into place, sealed with a key. What
/// a phone adds is here: where the file lives, where the key lives, and what
/// to do when the two no longer belong together.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:pai_device/pai_device.dart';
import 'package:path_provider/path_provider.dart';
import 'package:sodium/sodium_sumo.dart';

/// The folder, the key and the two files of this app.
class PhoneStorage {
  PhoneStorage._(this.folder, this._key, {required this.startedOver});

  static const String _keyName = 'pai_state_key_v1';
  static const String _ownCopyName = 'own-copy.sealed';
  static const MethodChannel _native = MethodChannel('net.painetwork.example/storage');

  /// The key stays on this phone: it is not in an iCloud or computer backup that is restored to
  /// another one. It can be read once the phone was unlocked after its last start, so that a sync
  /// also works while the screen is locked.
  ///
  /// On Android the plugin would delete a key it cannot read at this moment and report "no key". That would cost
  /// the pairing for a failure that may pass, so it is told to report the failure instead.
  static const FlutterSecureStorage _keyStore = FlutterSecureStorage(
    iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device),
    aOptions: AndroidOptions(resetOnError: false),
  );

  final Directory folder;
  final Uint8List _key;

  /// Files were found that the key does not open, and were deleted. The person has to pair again.
  final bool startedOver;

  /// The state of the SDK: keys, pairing, streams, cache.
  FileStorage get device => FileStorage('${folder.path}/device.sealed', key: _key);

  /// The app's own copy of memories. See own_copy.dart.
  FileStorage get ownCopy => FileStorage('${folder.path}/$_ownCopyName', key: _key);

  static Future<PhoneStorage> open() async {
    // Asked for at every start and never stored: iOS gives an app a new folder path with each update.
    final support = await getApplicationSupportDirectory();
    final folder = Directory('${support.path}/pai')..createSync(recursive: true);
    // An old copy of the state must never come back over a newer one: message numbers would repeat and
    // deleted memories would return. So the folder is left out of backups. On Android the manifest does this.
    if (Platform.isIOS) await _native.invokeMethod<void>('excludeFromBackup', folder.path);

    // A failure here is not "no key": it ends the start, and what is stored stays as it is.
    final stored = await _keyStore.read(key: _keyName);
    if (stored != null) {
      final storage = PhoneStorage._(folder, base64Decode(stored), startedOver: false);
      if (await _opens(storage.device)) {
        // The app's own copy can be made again from the state, so damage to it costs nothing more.
        // Without a state there is no pairing, and nothing the app may still have a copy of.
        final ownCopy = File('${folder.path}/$_ownCopyName');
        if (ownCopy.existsSync() && (await storage.device.load() == null || !await _opens(storage.ownCopy))) ownCopy.deleteSync();
        return storage;
      }
    }
    // This is the first start, or the state and the key do not belong together: the app's data came from
    // another phone, whose key stayed there, or the file was damaged. Nothing can open such a state any more.
    // (After an app was removed and installed again, iOS still has the key and no files. The key is then used
    // again, above.)
    final left = folder.listSync();
    for (final entry in left) {
      entry.deleteSync(recursive: true);
    }
    final key = (await SodiumSumoInit.init()).randombytes.buf(32);
    // The key is stored before anything is sealed with it.
    await _keyStore.write(key: _keyName, value: base64Encode(key));
    return PhoneStorage._(folder, key, startedOver: left.isNotEmpty);
  }

  static Future<bool> _opens(FileStorage storage) async {
    try {
      await storage.load();
      return true;
    } on SealedStateError {
      return false;
    }
  }

  /// For tests: what happens when the key is gone and the files are not.
  @visibleForTesting
  static Future<void> forgetKey() => _keyStore.delete(key: _keyName);

  /// For tests: whether iOS leaves the folder out of backups.
  @visibleForTesting
  Future<bool> get excludedFromBackup async => await _native.invokeMethod<bool>('isExcludedFromBackup', folder.path) ?? false;
}
