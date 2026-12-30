// What the app does when something fails: a full disk, a relay that drops out
// at the wrong moment, damaged files, a key store that cannot answer.
//
// The real controller and files, against a real node and relay, but on the
// computer: the key store and the app's folder are stand-ins. Run it through
// sdk/tools/bench.mjs; the README says how.
import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pai_device/pai_device.dart';
import 'package:pai_phone_example/controller.dart';
import 'package:pai_phone_example/phone_storage.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';

import '../integration_test/bench.dart';

class _Paths extends PathProviderPlatform with MockPlatformInterfaceMixin {
  _Paths(this.path);
  final String path;
  @override
  Future<String?> getApplicationSupportPath() async => path;
}

/// Passes requests on to the relay, except those that [cut] names. Counts what it saw.
class _Line {
  _Line._(this._server, this._relay);
  final HttpServer _server;
  final Uri _relay;
  bool Function(String method, String path) cut = (_, _) => false;
  int requests = 0;

  static Future<_Line> open() async {
    final line = _Line._(await HttpServer.bind('127.0.0.1', 0), parseDevMap(benchDevMap)[benchRelay]!.let(Uri.parse));
    line._server.listen(line._pass);
    addTearDown(() => line._server.close(force: true));
    return line;
  }

  Map<String, String> get devMap => parseDevMap('$benchRelay=http://127.0.0.1:${_server.port}');

  Future<void> _pass(HttpRequest request) async {
    requests++;
    final body = [for (final part in await request.toList()) ...part];
    if (cut(request.method, request.uri.path)) {
      (await request.response.detachSocket(writeHeaders: false)).destroy();
      return;
    }
    final client = HttpClient();
    try {
      final onward = await client.openUrl(request.method, _relay.replace(path: request.uri.path, query: request.uri.hasQuery ? request.uri.query : null));
      for (final name in ['authorization', 'content-type']) {
        final value = request.headers.value(name);
        if (value != null) onward.headers.set(name, value);
      }
      onward
        ..contentLength = body.length
        ..add(body);
      final answer = await onward.close();
      request.response.statusCode = answer.statusCode;
      await request.response.addStream(answer);
      await request.response.close();
    } finally {
      client.close(force: true);
    }
  }
}

extension<T> on T {
  R let<R>(R Function(T) then) => then(this);
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  late Directory folder;
  final open = <PaiController>[];

  File stored(String name) => File('${folder.path}/pai/$name');

  Future<PaiController> launch([Map<String, String>? devMap]) async {
    final pai = await PaiController.open(devMap: devMap ?? parseDevMap(benchDevMap), defaultRelay: benchRelay);
    open.add(pai);
    return pai;
  }

  /// Ends the app as the system does, and waits until a sync that was running is over.
  Future<void> quit(PaiController pai) async {
    open.remove(pai);
    pai.dispose();
    await Future<void>.delayed(const Duration(seconds: 1));
  }

  Future<void> until(FutureOr<bool> Function() condition, String what, {int seconds = 30}) async {
    final end = DateTime.now().add(Duration(seconds: seconds));
    while (!await condition()) {
      if (DateTime.now().isAfter(end)) fail('never happened: $what\nlog: ${open.lastOrNull?.log}\nproblem: ${open.lastOrNull?.problem}');
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  /// Pairs, and returns the device's id on the node.
  Future<String> pair(PaiController pai) async {
    Future<Set<String>> devices() async => {for (final m in RegExp('dev_[0-9A-Z]{26}').allMatches(await node(['device', 'list']))) m.group(0)!};
    final before = await devices();
    final (id, text) = await invite();
    expect(await pai.pairWithInvitation(text), isNull);
    await until(() async => (await node(['device', 'requests'])).contains(id), 'the request reached the node');
    await node(['device', 'approve', id, '--yes']);
    await until(() => pai.status == 'paired' && pai.memories.isNotEmpty, 'the first snapshot arrived');
    return (await devices()).difference(before).single;
  }

  /// The lines the node prints about one device.
  Future<String> onNode(String device) async {
    final lines = (await node(['device', 'list'])).split('\n');
    final at = lines.indexWhere((line) => line.contains(device));
    if (at < 0) return '';
    final next = lines.indexWhere((line) => line.contains('dev_'), at + 1);
    return lines.sublist(at, next < 0 ? null : next).join('\n');
  }

  Future<Map<String, dynamic>> ownCopyOnDisk() async => (await (await PhoneStorage.open()).ownCopy.load())!['memories'] as Map<String, dynamic>;

  /// Makes every save of the own copy fail, as a full disk does, until the returned function is called.
  void Function() blockOwnCopy() {
    final inTheWay = Directory('${stored('own-copy.sealed').path}.$pid.tmp')..createSync();
    return () {
      if (inTheWay.existsSync()) inTheWay.deleteSync();
    };
  }

  setUp(() {
    HttpOverrides.global = null; // the test binding answers every request with 400 otherwise
    folder = Directory.systemTemp.createTempSync('pai-phone-example-');
    PathProviderPlatform.instance = _Paths(folder.path);
    FlutterSecureStorage.setMockInitialValues({});
  });
  tearDown(() async {
    for (final pai in [...open]) {
      await quit(pai);
    }
    folder.deleteSync(recursive: true);
  });

  test('a deletion the disk refused is made up for as soon as the disk works again, and only then confirmed', () async {
    final id = await addMemory('preference.food', 'Prefers oat milk.');
    final pai = await launch();
    final device = await pair(pai);
    final unblock = blockOwnCopy();
    await node(['memory', 'forget', id, '--yes']);
    await until(() => pai.problem?.contains('could not store') ?? false, 'the failure is said');
    expect(pai.ownCopy.ids, contains(id), reason: 'what is not stored did not happen');
    expect(await onNode(device), contains('deletions not yet confirmed: 1'));
    unblock();
    await until(() => !pai.ownCopy.ids.contains(id), 'it was deleted after all');
    expect(await ownCopyOnDisk(), isNot(contains(id)));
    await until(() async => (await onNode(device)).contains('deletions not yet confirmed: 0'), 'the node heard of it');
    expect(pai.problem, isNull);

    // The same on the way out.
    await addMemory('preference.food', 'Prefers rye bread.');
    await until(() => pai.ownCopy.length > 0, 'the app has a copy again');
    final again = blockOwnCopy();
    expect(await pai.disconnect(), contains('could not store'));
    expect(pai.status, 'unpaired');
    expect(await ownCopyOnDisk(), isNotEmpty);
    again();
    await until(() => pai.ownCopy.length == 0, 'the copy went after all');
    expect(await ownCopyOnDisk(), isEmpty);
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('a removal is confirmed even if the relay drops out at that moment', () async {
    await addMemory('preference.drink', 'Prefers green tea.');
    final line = await _Line.open();
    final pai = await launch(line.devMap);
    final device = await pair(pai);
    line.cut = (method, path) => method == 'POST' && path.endsWith('/messages');
    await node(['device', 'remove', device, '--yes']);
    await until(() => pai.status == 'unpaired', 'the removal arrived');
    await Future<void>.delayed(const Duration(seconds: 2));
    expect(await onNode(device), contains('not confirmed'));
    line.cut = (_, _) => false;
    await until(() async => !(await onNode(device)).contains('not confirmed'), 'the node heard that everything is deleted');
    // And then it is quiet: an app that is not connected has nothing to ask the relay for.
    await until(() async {
      final before = line.requests;
      await Future<void>.delayed(const Duration(seconds: 11));
      return line.requests == before;
    }, 'the requests ended', seconds: 60);
  }, timeout: const Timeout(Duration(minutes: 3)));

  test('its own copy, damaged, missing or changed by somebody else, is made again and costs no pairing', () async {
    final id = await addMemory('goal.fitness', 'Wants to swim.');
    var pai = await launch();
    await pair(pai);
    final all = {for (final memory in pai.memories) memory['id'] as String};
    await until(() => pai.ownCopy.ids.containsAll(all), 'the copy is complete');
    await quit(pai);

    final file = stored('own-copy.sealed');
    final bytes = file.readAsBytesSync();
    file.writeAsBytesSync(bytes..[bytes.length - 1] ^= 1);
    pai = await launch();
    expect((pai.status, pai.startedOver), ('paired', false));
    expect(pai.ownCopy.ids, all);
    await quit(pai);

    file.deleteSync();
    pai = await launch();
    expect((pai.status, pai.startedOver), ('paired', false));
    expect(pai.ownCopy.ids, all);

    // Somebody else saved in between, or a save that was reported as failed had gone through.
    final other = (await PhoneStorage.open()).ownCopy;
    final state = (await other.load())!;
    await other.save({...state, 'rev': (state['rev'] as num) + 1});
    await node(['memory', 'forget', id, '--yes']);
    await until(() => !pai.ownCopy.ids.contains(id), 'the deletion was stored all the same');
    expect(await ownCopyOnDisk(), isNot(contains(id)));
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('what is too old is not used from the first moment, although it is stored', () async {
    await addMemory('schedule.work', 'Works from home on Fridays.');
    var pai = await launch();
    await pair(pai);
    await until(() => pai.usableCopies.isNotEmpty, 'the copy is there and may be used');
    await quit(pai);

    final storage = (await PhoneStorage.open()).device;
    final state = (await storage.load())!;
    await storage.save({...state, 'rev': (state['rev'] as num) + 1, 'fresh_ms': DateTime.now().subtract(const Duration(days: 8)).millisecondsSinceEpoch});
    // A relay that takes the connection and never answers: the first sync is not over for a long time.
    final silent = await ServerSocket.bind('127.0.0.1', 0);
    silent.listen((_) {});
    pai = await launch(parseDevMap('$benchRelay=http://127.0.0.1:${silent.port}'));
    expect(pai.cacheCurrent, isFalse);
    expect(pai.ownCopy.length, greaterThan(0));
    expect(pai.usableCopies, isEmpty);
    await silent.close();
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('a key store that cannot answer now ends the start and changes nothing', () async {
    await addMemory('goal.travel', 'Wants to visit Kyoto.');
    var pai = await launch();
    await pair(pai);
    await quit(pai);
    final before = {for (final name in ['device.sealed', 'own-copy.sealed']) name: stored(name).readAsBytesSync()};

    final working = FlutterSecureStoragePlatform.instance;
    FlutterSecureStoragePlatform.instance = _BrokenKeyStore();
    await expectLater(launch(), throwsA(isA<PlatformException>()));
    for (final MapEntry(key: name, value: bytes) in before.entries) {
      expect(stored(name).readAsBytesSync(), bytes, reason: name);
    }
    FlutterSecureStoragePlatform.instance = working;
    pai = await launch();
    expect((pai.status, pai.startedOver), ('paired', false));
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('an app that is opened in the background asks for nothing until it comes to the front', () async {
    final line = await _Line.open();
    await addMemory('goal.learning', 'Wants to learn the cello.');
    final first = await launch(line.devMap);
    await pair(first);
    await quit(first);
    for (final state in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]) {
      binding.handleAppLifecycleStateChanged(state);
    }
    final before = line.requests;
    await launch(line.devMap);
    await Future<void>.delayed(const Duration(seconds: 3));
    expect(line.requests, before);
    for (final state in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      binding.handleAppLifecycleStateChanged(state);
    }
    await until(() => line.requests > before, 'it synced when it came to the front', seconds: 5);
  }, timeout: const Timeout(Duration(minutes: 2)));
}

class _BrokenKeyStore extends FlutterSecureStoragePlatform with MockPlatformInterfaceMixin {
  @override
  dynamic noSuchMethod(Invocation invocation) => Future<String?>.error(PlatformException(code: 'Unavailable', message: 'The key store cannot answer now.'));
}
