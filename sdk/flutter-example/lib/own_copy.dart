/// A copy of the memories that this app keeps for itself.
///
/// A real product often has one: a search index, a database, a widget on the
/// home screen. Every such copy falls under the same rule as the SDK's cache:
/// what the node says to delete is deleted here too, and only then does the
/// app call `handled` (docs/INTEGRATING.md, section 3). This app keeps one so
/// that the rule can be seen at work, and to test it.
library;

import 'package:pai_device/pai_device.dart';

class OwnCopy {
  OwnCopy._(this._storage, this._state);
  final DeviceStorage _storage;
  Map<String, dynamic> _state;

  static Future<OwnCopy> open(DeviceStorage storage) async => OwnCopy._(storage, await storage.load() ?? {'rev': 0, 'usable': true, 'memories': <String, dynamic>{}});

  Map<String, dynamic> get _memories => _state['memories'] as Map<String, dynamic>;

  /// False after `cache_stale`: the node has not been heard from for 7 days, and nothing here may be used.
  bool get usable => _state['usable'] as bool;
  Set<String> get ids => _memories.keys.toSet();
  int get length => _memories.length;

  /// Does to this copy what the events say, and stores the result before it returns.
  /// Applying the same events twice does no harm: after a crash they come again.
  Future<void> apply(List<Map<String, dynamic>> events, PaiDevice device) async {
    var changed = false;
    for (final event in events) {
      switch (event['type']) {
        case 'upsert':
          for (final memory in (event['memories'] as List).cast<Map<String, dynamic>>()) {
            _memories[memory['id'] as String] = memory;
          }
          changed = true;
        case 'purge':
          final ids = event['ids'];
          if (ids == 'all') {
            _memories.clear();
          } else {
            (ids as List).forEach(_memories.remove);
          }
          changed = true;
        case 'cache_stale':
          _state['usable'] = false;
          changed = true;
        case 'cache_current':
          _state['usable'] = true;
          _state['memories'] = <String, dynamic>{for (final memory in device.memories()) memory['id'] as String: memory};
          changed = true;
        case 'unpaired':
          _state['usable'] = true;
          changed = true;
      }
    }
    if (!changed) return;
    _state = {..._state, 'rev': (_state['rev'] as int) + 1};
    await _storage.save(_state);
  }
}
