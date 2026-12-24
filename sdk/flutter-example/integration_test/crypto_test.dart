// libsodium as this phone's build of it answers, against the same vectors the
// SDK is tested with on a computer (sdk/dart/test/vectors.json). The Dart code
// is the same everywhere; the native library is compiled for each system.
//
// The rest of the wire layer is covered by `dart test` in sdk/dart.
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
// The wire layer is not part of the SDK's public interface; its tests reach into it, and so does this one.
// ignore_for_file: implementation_imports
import 'package:pai_device/src/crypto.dart';
import 'package:pai_device/src/envelope.dart';
import 'package:pai_device/src/pairing.dart';
import 'package:pai_device/src/protocol_data.dart';
import 'package:pai_device/src/schema.dart' as schema;
import 'package:pai_device/src/signed.dart';

import 'bench.dart';

T? attempt<T>(T Function() fn) {
  try {
    return fn();
  } on Object {
    return null;
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  test('libsodium on this phone gives the reference\'s answers', () async {
    await ensureCrypto();
    final v = await vectors();
    expect(v['protocol_commit'], protocolCommit);
    final keys = v['keys'] as Map;

    for (final c in v['envelopes'] as List) {
      final opened = attempt(() => openEnvelope(fromB64u(c['envelope'] as String), fromB64u(keys['recipient']['enc_pk'] as String), fromB64u(keys['recipient']['enc_sk'] as String)));
      expect(opened, c['plaintext'], reason: c['note'] as String);
    }
    final pair = newEncryptionKey();
    expect(openEnvelope(sealEnvelope('{"a":1}', pair.publicKey), pair.publicKey, pair.secretKey), '{"a":1}');

    for (final c in v['signed'] as List) {
      expect(verifyObject(schema.parseJson(jsonEncode(c['object'])) as Map<String, dynamic>, fromB64u(keys['signer']['sign_pk'] as String)), c['valid'], reason: c['note'] as String);
    }

    final p = v['pairing'] as Map<String, dynamic>;
    for (final c in p['codes'] as List) {
      final watch = Stopwatch()..start();
      final d = deriveFromCode(c['code'] as String);
      debugPrint('a pairing code is derived in ${watch.elapsedMilliseconds} ms');
      expect([d.lookupId, b64u(d.dropKey), b64u(d.secret)], [c['lookup_id'], c['drop_key'], c['secret']]);
    }
    for (final c in p['drops'] as List) {
      final opened = attempt(() => openDrop(fromB64u(c['body'] as String), deriveFromCode(c['code'] as String), (c['now_ms'] as num).toInt()));
      expect(opened, c['invite'], reason: c['note'] as String);
    }
    final request = buildPairRequest(Map<String, dynamic>.from(p['request_fields'] as Map), fromB64u(keys['device_sign_sk'] as String), fromB64u(p['request_secret'] as String));
    expect(request, p['request']);
    expect(requestHash(request), p['request_hash']);
    for (final c in p['confirms'] as List) {
      expect(verifyPairConfirm(schema.parseJson(jsonEncode(c['confirm'])), p['fingerprint'] as String, p['request_hash'] as String), c['valid'], reason: c['note'] as String);
    }
    for (final c in p['declines'] as List) {
      expect(verifyPairDecline(schema.parseJson(jsonEncode(c['decline'])), fromB64u(p['request_secret'] as String), p['request_hash'] as String), c['valid'], reason: c['note'] as String);
    }
  });
}
