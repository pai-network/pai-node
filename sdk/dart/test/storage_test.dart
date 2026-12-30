// The file storage: one state per file, durable, and never overwritten by a
// stale copy.
//
// A port of sdk/python/tests/test_storage.py.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:pai_device/src/crypto.dart';
import 'package:pai_device/src/storage.dart';
import 'package:test/test.dart';

final Matcher stale = throwsA(isA<StaleStateError>());

int mode(FileSystemEntity entity) => entity.statSync().mode & 0x1ff;

/// A separate process that saves a revision when told to (test/tool_save.dart).
class Writer {
  Writer(this.name, this._process) : _lines = StreamIterator(_process.stdout.transform(utf8.decoder).transform(const LineSplitter()));

  static Future<Writer> start(String path, String name) async {
    final writer = Writer(name, await Process.start(Platform.resolvedExecutable, ['test/tool_save.dart', path, name]));
    // Anything the tool chain prints before the script runs is passed over.
    while (await writer._next() != 'ready') {}
    return writer;
  }

  final String name;
  final Process _process;
  final StreamIterator<String> _lines;

  Future<String> _next() async {
    if (!await _lines.moveNext().timeout(const Duration(seconds: 30))) throw StateError('Writer $name ended early.');
    return _lines.current;
  }

  Future<String> save(int rev, int atMs) {
    _process.stdin.writeln('$rev $atMs');
    return _next();
  }

  Future<void> stop() async {
    await _process.stdin.close();
    await _process.exitCode.timeout(const Duration(seconds: 5), onTimeout: () {
      _process.kill();
      return -1;
    });
  }
}

void main() {
  late Directory dir;
  late String path;

  setUp(() {
    dir = Directory.systemTemp.createTempSync('pai-dart-storage-');
    path = '${dir.path}/users/u1/state.json';
  });
  tearDown(() => dir.deleteSync(recursive: true));

  test('makes its folder and keeps the file private', () async {
    final storage = FileStorage(path);
    expect(await storage.load(), isNull);
    await storage.save({'rev': 1, 'name': 'é'});
    expect(await storage.load(), {'rev': 1, 'name': 'é'});
    final folder = File(path).parent;
    if (!Platform.isWindows) {
      expect(mode(File(path)), 0x180, reason: 'the file is 0600');
      expect(mode(folder), 0x1c0, reason: 'the folder is 0700');
    }
    expect([for (final entry in folder.listSync()) if (entry.path.endsWith('.tmp')) entry.path], isEmpty);
  });

  test('accepts only the next revision', () async {
    final first = FileStorage(path), second = FileStorage(path);
    await first.save({'rev': 1});
    await first.save({'rev': 2, 'cache': <String, dynamic>{}});
    final refused = <Map<String, dynamic>>[
      {'rev': 2, 'cache': {'old': 1}},
      {'rev': 1},
      {'rev': 4},
      {},
    ];
    for (final state in refused) {
      await expectLater(second.save(state), stale, reason: '$state');
    }
    expect(await second.load(), {'rev': 2, 'cache': <String, dynamic>{}});
    await second.save({'rev': 3});
    expect(await first.load(), {'rev': 3});
  });

  test('of two writers at once exactly one wins each revision', () async {
    await FileStorage(path).save({'rev': 1, 'by': 'start'});
    // The lock belongs to a process, so the writers are processes. Each is told the moment to save.
    final writers = await Future.wait([for (var i = 0; i < 4; i++) Writer.start(path, 'w$i')]);
    addTearDown(() => Future.wait([for (final writer in writers) writer.stop()]));
    for (var rev = 2; rev < 42; rev++) {
      final at = DateTime.now().millisecondsSinceEpoch + 20;
      final outcomes = await Future.wait([for (final writer in writers) writer.save(rev, at)]);
      expect(outcomes, everyElement(anyOf('won', 'stale')), reason: 'revision $rev');
      final winners = [
        for (var i = 0; i < writers.length; i++)
          if (outcomes[i] == 'won') writers[i].name,
      ];
      expect(winners, hasLength(1), reason: 'revision $rev');
      expect(await FileStorage(path).load(), {'rev': rev, 'by': winners[0]});
    }
  });

  // The Python test makes the system calls for "force to disk" and "move into place" fail. Dart has
  // no way to replace those, so the write is made to fail at the step before them: the file a save
  // writes beside the state cannot be opened, because a folder already has its name.
  test('a save that fails while writing leaves the old state whole', () async {
    final storage = FileStorage(path);
    await storage.save({'rev': 1, 'keep': true});
    final inTheWay = Directory('$path.$pid.tmp')..createSync();
    await expectLater(storage.save({'rev': 2}), throwsA(isA<FileSystemException>()));
    expect(await storage.load(), {'rev': 1, 'keep': true});
    inTheWay.deleteSync();
    await storage.save({'rev': 2});
    expect(await storage.load(), {'rev': 2});
  });

  test('a half-written copy of a process that died is removed, and nobody else\'s', () async {
    final storage = FileStorage(path);
    await storage.save({'rev': 1});
    final left = File('$path.99999.tmp')..writeAsStringSync('keys');
    // Another user's state, whose name begins the same way: that one is being written at this moment.
    final others = File('$path.smith.99999.tmp')..writeAsStringSync('keys');
    await storage.save({'rev': 2});
    expect(left.existsSync(), isFalse);
    expect(others.existsSync(), isTrue);
  });

  test('a refused or failed save leaves the old state whole', () async {
    final storage = FileStorage(path);
    await storage.save({'rev': 1, 'keep': true});
    await expectLater(storage.save({'rev': 2, 'bad': Object()}), throwsA(isA<JsonUnsupportedObjectError>()));
    expect(jsonDecode(File(path).readAsStringSync()), {'rev': 1, 'keep': true});
  });

  group('with a key', () {
    late Uint8List key;
    setUp(() async {
      await ensureCrypto();
      key = randomBytes(32);
    });

    test('the file shows nothing of the state, and reads back with the key', () async {
      final storage = FileStorage(path, key: key);
      expect(await storage.load(), isNull);
      await storage.save({'rev': 1, 'content': 'Prefers oat milk. é'});
      final raw = File(path).readAsBytesSync();
      expect(latin1.decode(raw), isNot(contains('oat milk')));
      expect(latin1.decode(raw), isNot(contains('rev')));
      expect(await FileStorage(path, key: key).load(), {'rev': 1, 'content': 'Prefers oat milk. é'});
      // The same state is never written as the same bytes twice.
      await storage.save({'rev': 2, 'content': 'Prefers oat milk. é'});
      expect(File(path).readAsBytesSync().sublist(19, 43), isNot(raw.sublist(19, 43)));
      // The rule about revisions holds as it does without a key.
      await expectLater(storage.save({'rev': 2}), stale);
      expect(await storage.load(), {'rev': 2, 'content': 'Prefers oat milk. é'});
    });

    test('another key, a changed file and a file that was never sealed are refused and left as they are', () async {
      await FileStorage(path, key: key).save({'rev': 1});
      final sealed = File(path).readAsBytesSync();
      final refused = throwsA(isA<SealedStateError>());
      final other = FileStorage(path, key: randomBytes(32));
      await expectLater(other.load(), refused);
      await expectLater(other.save({'rev': 2}), refused);
      // Without a key it says so too, and does not hand out bytes that are no state.
      await expectLater(FileStorage(path).load(), refused);
      expect(File(path).readAsBytesSync(), sealed);
      for (final at in [0, 20, sealed.length - 1]) {
        File(path).writeAsBytesSync([...sealed]..[at] ^= 1);
        await expectLater(FileStorage(path, key: key).load(), refused, reason: 'byte $at changed');
      }
      for (final bytes in [<int>[], sealed.sublist(0, 30), utf8.encode('{"rev":1}')]) {
        File(path).writeAsBytesSync(bytes);
        await expectLater(FileStorage(path, key: key).load(), refused, reason: '${bytes.length} bytes');
      }
      expect(() => FileStorage(path, key: Uint8List(31)), throwsArgumentError);
    });
  });
}
