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

  /// What the file holds. Replaced only after a save succeeded, and never changed in place: a save that
  /// failed must leave no trace here, or the next one would start from something that was never stored.
  Map<String, dynamic> _state;

  /// Opens the copy. If there is none, because the app did not keep one before or because it was damaged and
  /// deleted, it is made from what the SDK holds.
  static Future<OwnCopy> open(DeviceStorage storage, PaiDevice device) async {
    final stored = await storage.load();
    final copy = OwnCopy._(storage, stored ?? {'rev': 0, 'memories': <String, dynamic>{}});
    if (stored == null) await copy._store(_byId(device.memories()));
    return copy;
  }

  static Map<String, dynamic> _byId(Iterable<Map<String, dynamic>> memories) => {for (final memory in memories) memory['id'] as String: memory};

  Map<String, dynamic> get _memories => _state['memories'] as Map<String, dynamic>;

  /// What is stored, whether or not it may be used at this moment.
  Set<String> get ids => _memories.keys.toSet();
  int get length => _memories.length;

  /// What may be used now. A stored copy says nothing about that: a memory can be past its `valid_until`, a
  /// grant can have run out, and the node may not have been heard from for 7 days, all without an event having
  /// arrived. The SDK checks these rules at the moment of reading, so it is asked. A copy that is read where the
  /// SDK does not run (a server, a widget) has to store what these rules need and check them there.
  List<Map<String, dynamic>> usable(PaiDevice device) => [
        for (final memory in device.memories())
          if (_memories[memory['id']] case final Map<String, dynamic> mine) mine,
      ];

  /// Does to this copy what the events say, and stores the result before it returns.
  /// Applying the same events twice does no harm: after a crash they come again.
  Future<void> apply(List<Map<String, dynamic>> events, PaiDevice device) async {
    final next = _after(events, device);
    if (next == null) return;
    try {
      await _store(next);
    } on StaleStateError {
      // The file is not what this object thinks it is: a save that reported a failure had stored its state
      // after all. Start again from the file.
      _state = await _storage.load() ?? {'rev': 0, 'memories': <String, dynamic>{}};
      await _store(_after(events, device) ?? _memories);
    }
  }

  Map<String, dynamic>? _after(List<Map<String, dynamic>> events, PaiDevice device) {
    Map<String, dynamic>? next;
    for (final event in events) {
      switch (event['type']) {
        case 'upsert':
          (next ??= {..._memories}).addAll(_byId((event['memories'] as List).cast<Map<String, dynamic>>()));
        case 'purge':
          final ids = event['ids'];
          next = ids == 'all' ? {} : ((next ?? {..._memories})..removeWhere((id, _) => (ids as List).contains(id)));
        case 'cache_current':
          next = _byId(device.memories());
      }
    }
    return next;
  }

  Future<void> _store(Map<String, dynamic> memories) async {
    final next = {'rev': (_state['rev'] as num).toInt() + 1, 'memories': memories};
    await _storage.save(next);
    _state = next;
  }
}
