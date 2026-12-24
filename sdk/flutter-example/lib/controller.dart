/// Everything the app does with PAI, without a pixel of its interface.
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:pai_device/pai_device.dart';

import 'own_copy.dart';
import 'phone_storage.dart';

/// What this app asks its user's node for. Ask for little: the person sees each line and can refuse it.
const List<Map<String, dynamic>> requestedAccess = [
  {'category': 'preference.*', 'actions': ['read', 'propose']},
  {'category': 'goal.*', 'actions': ['read', 'propose']},
  {'category': 'schedule.*', 'actions': ['read', 'propose']},
];

class PaiController extends ChangeNotifier with WidgetsBindingObserver {
  PaiController._(this._device, this._ownCopy, {required this.startedOver});

  /// Opens the stored end point. [devMap] and [defaultRelay] are for a relay under test; see the README.
  static Future<PaiController> open({Map<String, String> devMap = const {}, String? defaultRelay}) async {
    final storage = await PhoneStorage.open();
    final device = await PaiDevice.open(
      storage: storage.device,
      profile: const DeviceProfile(kind: 'device', deviceCategory: 'phone', maker: 'PAI example', model: 'Flutter app', name: 'PAI phone example'),
      devMap: devMap,
      defaultRelay: defaultRelay,
    );
    final controller = PaiController._(device, await OwnCopy.open(storage.ownCopy), startedOver: storage.startedOver);
    WidgetsBinding.instance.addObserver(controller);
    unawaited(controller.sync());
    return controller;
  }

  final PaiDevice _device;
  final OwnCopy _ownCopy;

  /// The stored state could not be opened and was deleted (see phone_storage.dart).
  final bool startedOver;

  Timer? _next;
  bool _inFront = true;
  bool _closed = false;

  /// What happened, newest first, for the person to follow. No memory text goes in here.
  final List<String> log = [];

  /// The last problem, in words for the person, or null.
  String? problem;

  String get status => _device.status;
  bool get cacheCurrent => _device.cacheCurrent;
  List<Map<String, dynamic>> get memories => _device.memories();
  List<Map<String, dynamic>> get grants => _device.grants;
  OwnCopy get ownCopy => _ownCopy;

  /// What the app would put in front of its model.
  String get promptText => _device.context(limit: 20);

  // ---- when to sync ---------------------------------------------------------------------------

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _inFront = true;
      // The phone may have been away for days, and memories may have been forgotten since: sync first.
      unawaited(sync());
    } else if (state == AppLifecycleState.paused || state == AppLifecycleState.detached) {
      // iOS suspends the app shortly after this. Whatever request was open then fails when the app
      // comes back, and the sync that starts then repeats it.
      _inFront = false;
      _next?.cancel();
    }
  }

  void _schedule() {
    _next?.cancel();
    if (!_inFront || _closed || status == 'unpaired') return;
    // Every few seconds while the person waits for something to happen on this screen. A real app syncs when it
    // comes to the front, when a conversation starts, and once a day; it has no reason to do it this often.
    _next = Timer(Duration(seconds: status == 'waiting' ? 3 : 10), sync);
  }

  /// Fetches what is new, acts on it, and only then tells the SDK that it was acted on.
  Future<void> sync() async {
    _next?.cancel();
    try {
      await _handle(await _device.sync());
    } on DeviceError catch (error) {
      problem = error.message;
    } on FileSystemException catch (error) {
      // A full disk, for one. Nothing was confirmed to the relay, so the next sync starts from the same place.
      problem = 'This phone could not store the change: ${error.message}';
    } finally {
      _changed();
      _schedule();
    }
  }

  Future<void> _handle(SyncResult result) async {
    await _ownCopy.apply(result.events, _device);
    for (final event in result.events) {
      final line = _describe(event);
      if (line != null) log.insert(0, line);
    }
    if (log.length > 50) log.removeRange(50, log.length);
    // The app's own copy is deleted and stored by now. This is what the node counts as "deleted on this device".
    await _device.handled(result.token);
    problem = switch (result.problem) {
      null => null,
      'unreachable' => 'The relay cannot be reached. Trying again.',
      final other => 'The relay did not accept the request ($other). Trying again.',
    };
  }

  static String? _describe(Map<String, dynamic> event) => switch (event['type']) {
        'paired' => 'Paired with your PAI.',
        'declined' => event['reason'] == 'owner' ? 'The request was declined.' : 'Nobody answered the request.',
        'upsert' => 'Received: ${(event['memories'] as List).length}',
        'purge' => event['ids'] == 'all' ? 'Deleted everything, as told.' : 'Deleted, as told: ${(event['ids'] as List).length} (${event['reason']})',
        'result' => [for (final r in event['results'] as List) 'Your PAI answered: ${(r as Map)['status'] ?? (r['error'] as Map?)?['code'] ?? 'unknown'}'].join('\n'),
        'unpaired' => 'This app is no longer connected to your PAI.',
        'cache_stale' => 'Your PAI has not been heard from for 7 days. Memories are not used until it is.',
        'cache_current' => 'Your PAI was heard from again.',
        'node_moved' => 'Your PAI moved to another computer.',
        'unanswered' => 'A request got no answer in 30 days.',
        _ => null,
      };

  // ---- what the person can do -------------------------------------------------------------------

  /// Answers a scanned or pasted invitation. Returns null, or what to tell the person.
  Future<String?> pairWithInvitation(String text) => _attempt(() => _device.pair(requestedAccess, invitation: text));

  /// Answers a typed code. The relay that holds the invitation has to be named until PAI's own is in service.
  Future<String?> pairWithCode(String code, String? relay) => _attempt(() => _device.pair(requestedAccess, code: code, relay: relay == null || relay.trim().isEmpty ? null : relay.trim()));

  Future<String?> propose(String category, String content) => _attempt(() => _device.propose([
        {'category': category, 'content': content},
      ]));

  Future<String?> forget(String id) => _attempt(() => _device.forget(id: id));

  /// Leaves on this side: keys, cache and own copy go. The owner removes the device on the node.
  Future<String?> disconnect() => _attempt(() async => _handle(await _device.unpair()));

  Future<String?> _attempt(Future<void> Function() action) async {
    String? trouble;
    try {
      await action();
    } on DeviceError catch (error) {
      trouble = error.message;
    } on RelayError catch (error) {
      trouble = error.status == 0 ? 'The relay could not be reached. Check the connection and try again.' : error.message;
    } on FileSystemException catch (error) {
      trouble = 'This phone could not store the change: ${error.message}';
    }
    _changed();
    _schedule();
    return trouble;
  }

  void _changed() {
    if (!_closed) notifyListeners();
  }

  /// Stops syncing. The stored state stays.
  @override
  void dispose() {
    _closed = true;
    _next?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }
}
