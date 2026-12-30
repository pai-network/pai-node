/// The other end of sdk/tools/bench.mjs: a home node and a relay on the computer that runs the simulator.
library;

import 'dart:convert';
import 'dart:io';

const String benchUrl = String.fromEnvironment('PAI_BENCH_URL');
const String _token = String.fromEnvironment('PAI_BENCH_TOKEN');
const String benchDevMap = String.fromEnvironment('PAI_RELAY_DEV_MAP');
const String benchRelay = 'https://relay.pai.test';

Future<String> _send(String method, String path, [Object? body]) async {
  if (benchUrl.isEmpty) throw StateError('Run these tests through sdk/tools/bench.mjs (see the README).');
  final client = HttpClient();
  try {
    final request = await client.openUrl(method, Uri.parse('$benchUrl$path'));
    request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $_token');
    if (body != null) request.write(jsonEncode(body));
    final response = await request.close();
    final text = await utf8.decodeStream(response);
    if (response.statusCode != 200) throw StateError('bench $path answered ${response.statusCode}: $text');
    return text;
  } finally {
    client.close(force: true);
  }
}

/// Runs `pai-node <args>` on the computer and returns what it printed.
Future<String> node(List<String> args) async {
  final result = jsonDecode(await _send('POST', '/cli', {'args': args})) as Map<String, dynamic>;
  if (result['code'] != 0) throw StateError('pai-node ${args.join(' ')} failed: ${result['stderr']}${result['stdout']}');
  return result['stdout'] as String;
}

Future<void> moveNode() => _send('POST', '/move');
Future<void> relayUp(bool up) => _send('POST', '/relay', {'up': up});
Future<Map<String, dynamic>> vectors() async => jsonDecode(await _send('GET', '/vectors')) as Map<String, dynamic>;

Future<String> addMemory(String category, String content) async =>
    RegExp(r'(mem_[0-9A-Z]{26})').firstMatch(await node(['memory', 'add', '--category', category, '--content', content]))!.group(1)!;

/// An open invitation on the node: its id, and the QR code's text or the typed code.
Future<(String id, String text)> invite({bool code = false}) async {
  final out = await node(['device', 'invite', '--no-wait', if (code) '--code']);
  return (RegExp(r'Invitation (inv_[0-9A-Z]{26})').firstMatch(out)!.group(1)!, RegExp(code ? r'Pairing code: (\S+)' : r'(pai-pair:\S+)').firstMatch(out)!.group(1)!);
}
