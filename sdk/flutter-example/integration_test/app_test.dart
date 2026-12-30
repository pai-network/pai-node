// The whole app, on a phone or in a simulator, against a real node and relay.
//
// It goes the way a person goes: through the interface, with the real key
// store, the real files and real requests. Run it through
// sdk/tools/bench.mjs; the README says how.
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:pai_device/pai_device.dart';
import 'package:pai_phone_example/controller.dart';
import 'package:pai_phone_example/main.dart';
import 'package:pai_phone_example/phone_storage.dart';

import 'bench.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  PaiController? running;

  /// Starts the app as a tap on its icon does. Whatever ran before has ended.
  Future<PaiController> launch(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    running = null;
    await tester.pumpWidget(ExampleApp(
      key: UniqueKey(),
      relay: benchRelay,
      open: () async => running = await PaiController.open(devMap: parseDevMap(benchDevMap), defaultRelay: benchRelay),
    ));
    for (var i = 0; running == null; i++) {
      expect(i, lessThan(200), reason: 'the app did not open its state');
      await tester.pump(const Duration(milliseconds: 50));
    }
    await tester.pump();
    return running!;
  }

  Future<void> until(WidgetTester tester, bool Function() condition, String what, {int seconds = 40}) async {
    final end = DateTime.now().add(Duration(seconds: seconds));
    while (!condition()) {
      if (DateTime.now().isAfter(end)) fail('never happened: $what\nlog: ${running?.log}\nproblem: ${running?.problem}');
      await tester.pump(const Duration(milliseconds: 100));
    }
    await tester.pump();
  }

  bool shown(String text) => find.text(text).evaluate().isNotEmpty;

  Future<void> tap(WidgetTester tester, Finder finder) async {
    await tester.ensureVisible(finder);
    await tester.pump();
    await tester.tap(finder);
    await tester.pump();
  }

  Future<void> connect(WidgetTester tester, {bool code = false}) async {
    final (id, text) = await invite(code: code);
    await tester.enterText(find.byKey(const Key('code')), text);
    await tap(tester, find.byKey(const Key('connect')));
    // The state says "waiting" from the moment the request is stored; the screen follows once it was sent.
    await until(tester, () => shown('Approve it on your computer'), 'the request was sent');
    expect(running!.status, 'waiting');
    for (var i = 0; !(await node(['device', 'requests'])).contains(id); i++) {
      expect(i, lessThan(60), reason: 'the node never saw the request');
      await tester.pump(const Duration(milliseconds: 200));
    }
    await node(['device', 'approve', id, '--yes']);
    await until(tester, () => running!.status == 'paired', 'the approval arrived');
  }

  Future<void> nodeSays(WidgetTester tester, List<String> args, String part) async {
    for (var i = 0; !(await node(args)).contains(part); i++) {
      expect(i, lessThan(100), reason: 'the node never said "$part" to ${args.join(' ')}');
      await tester.pump(const Duration(milliseconds: 200));
    }
  }

  testWidgets('pairs, receives, proposes, and forgets everywhere', (tester) async {
    final oat = await addMemory('preference.food', 'Prefers oat milk.');
    await addMemory('work.role', 'Works as a designer.');
    var pai = await launch(tester);
    // The simulator may hold an earlier run's state: iOS keeps the app's data between tests.
    if (pai.status != 'unpaired') {
      await pai.disconnect();
      await tester.pump();
    }
    expect(shown('Connect to your PAI'), isTrue);

    // What is scanned from the QR code can be pasted; the camera itself is not part of this test.
    await tester.enterText(find.byKey(const Key('code')), 'pai-pair:nonsense');
    await tap(tester, find.byKey(const Key('connect')));
    await until(tester, () => shown('The pairing code is damaged.'), 'a damaged code is explained');

    await connect(tester);
    await until(tester, () => shown('Prefers oat milk.'), 'the first snapshot is on the screen');
    expect(shown('Works as a designer.'), isFalse, reason: 'it was not asked for');
    expect(pai.ownCopy.ids, {oat});

    // The state on the phone shows nothing of itself, and iOS leaves it out of backups.
    final storage = await PhoneStorage.open();
    final files = [for (final entry in storage.folder.listSync()) if (entry is File && entry.path.endsWith('.sealed')) entry];
    expect(files, hasLength(2));
    for (final file in files) {
      expect(latin1.decode(file.readAsBytesSync()), isNot(anyOf(contains('oat milk'), contains('sign_sk'), contains(oat))));
    }
    if (Platform.isIOS) expect(await storage.excludedFromBackup, isTrue);

    // Proposed on the phone, saved by the node, and back on the phone.
    await tester.enterText(find.byKey(const Key('content')), 'Prefers window seats.');
    await tap(tester, find.byKey(const Key('propose')));
    await tester.tap(find.byKey(const Key('propose'))); // an impatient second tap sends nothing
    await until(tester, () => pai.log.contains('Your PAI answered: accepted'), 'the node accepted the proposal');
    await until(tester, () => pai.memories.any((m) => m['content'] == 'Prefers window seats.'), 'it came back');
    expect(pai.log.where((line) => line.startsWith('Your PAI answered')), hasLength(1));
    expect(await node(['memory', 'list']), contains('Prefers window seats.'));

    // Forgotten on the computer: gone from the screen, from the SDK's cache and from the app's own copy,
    // and only then confirmed.
    await node(['memory', 'forget', oat, '--yes']);
    await until(tester, () => !pai.ownCopy.ids.contains(oat), 'the instruction to delete was carried out');
    expect(shown('Prefers oat milk.'), isFalse);
    expect(pai.memories.any((m) => m['id'] == oat), isFalse);
    expect(pai.promptText, isNot(contains('oat milk')));
    await nodeSays(tester, ['device', 'list'], 'deletions not yet confirmed: 0');

    // The app is closed and opened again: the key comes from the key store, the state from the file.
    final kept = pai.memories.length;
    pai = await launch(tester);
    expect(pai.status, 'paired');
    expect(pai.startedOver, isFalse);
    expect(pai.memories, hasLength(kept));
    expect(pai.ownCopy.ids, {for (final m in pai.memories) m['id']});

    // Forgetting can start on the phone too.
    final seat = pai.memories.firstWhere((m) => m['content'] == 'Prefers window seats.')['id'] as String;
    await tap(tester, find.descendant(of: find.byKey(Key(seat)), matching: find.byTooltip('Forget')));
    await until(tester, () => !pai.ownCopy.ids.contains(seat), 'the node forgot it and told the phone');
    expect(await node(['memory', 'list']), isNot(contains('Prefers window seats.')));
  });

  testWidgets('catches up after it was away, and when the relay was', (tester) async {
    final pai = await launch(tester);
    expect(pai.status, 'paired');
    // In the background: nothing is fetched, whatever happens meanwhile.
    for (final state in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    final id = await addMemory('goal.fitness', 'Wants to swim.');
    await Future<void>.delayed(const Duration(seconds: 12));
    expect(pai.memories.any((m) => m['id'] == id), isFalse, reason: 'an app in the background does not sync');
    for (final state in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await until(tester, () => pai.memories.any((m) => m['id'] == id), 'it synced when it came to the front', seconds: 9);

    // Without the relay the app works from its cache, says what is wrong, and keeps what was proposed.
    await relayUp(false);
    expect(await pai.propose('goal.fitness', 'Wants to dive.'), isNull);
    await pai.sync();
    expect(pai.problem, contains('cannot be reached'));
    expect(pai.memories.any((m) => m['id'] == id), isTrue);
    await relayUp(true);
    await until(tester, () => pai.memories.any((m) => m['content'] == 'Wants to dive.'), 'what waited was sent and answered', seconds: 60);
    expect(pai.problem, isNull);
  });

  testWidgets('follows the node to another computer', (tester) async {
    final pai = await launch(tester);
    await moveNode();
    await until(tester, () => pai.log.contains('Your PAI moved to another computer.'), 'the new certificate arrived', seconds: 60);
    await addMemory('goal.travel', 'Wants to visit Kyoto.');
    await until(tester, () => pai.memories.any((m) => m['content'] == 'Wants to visit Kyoto.'), 'the new node is heard');
  });

  testWidgets('removed on the computer: deletes everything, and can pair again with a typed code', (tester) async {
    final pai = await launch(tester);
    final device = RegExp(r'(dev_[0-9A-Z]{26})').firstMatch(await node(['device', 'list']))!.group(1)!;
    await node(['device', 'remove', device, '--yes']);
    // The state changes as soon as the message is read; the screen follows once everything was deleted.
    await until(tester, () => shown('Connect to your PAI'), 'the removal arrived');
    expect(pai.status, 'unpaired');
    expect(pai.memories, isEmpty);
    expect(pai.ownCopy.length, 0);

    final watch = Stopwatch()..start();
    await tester.enterText(find.byKey(const Key('code')), 'AAAA-AAAA-AAAA');
    await tap(tester, find.byKey(const Key('connect')));
    await until(tester, () => find.textContaining('No invitation was found').evaluate().isNotEmpty, 'a wrong code is explained');
    debugPrint('a wrong code took ${watch.elapsedMilliseconds} ms');
    await connect(tester, code: true);
    await until(tester, () => pai.memories.any((m) => m['content'] == 'Wants to visit Kyoto.'), 'the snapshot arrived');
  });

  testWidgets('a key that is gone means starting over, not a crash', (tester) async {
    expect((await launch(tester)).status, 'paired');
    await PhoneStorage.forgetKey();
    final pai = await launch(tester);
    expect(pai.startedOver, isTrue);
    expect(pai.status, 'unpaired');
    expect(pai.memories, isEmpty);
    expect(pai.ownCopy.length, 0);
    expect(find.textContaining('could not be opened'), findsOneWidget);
    // And that is said once. The next start is an ordinary one.
    expect((await launch(tester)).startedOver, isFalse);
  });
}
