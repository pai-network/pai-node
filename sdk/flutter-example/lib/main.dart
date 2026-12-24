import 'package:flutter/material.dart';
import 'package:pai_device/pai_device.dart';

import 'controller.dart';
import 'scan_page.dart';

/// For a relay under test on this computer: "https://relay.pai.test=http://127.0.0.1:4725". It can only
/// point at a loopback address, which the iOS Simulator shares with the Mac. Empty in a real build.
const String _devMap = String.fromEnvironment('PAI_RELAY_DEV_MAP');

/// The relay that holds typed codes. PAI's own is not in service yet, so the person can type the address.
const String _defaultRelay = String.fromEnvironment('PAI_DEFAULT_RELAY');

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(ExampleApp(open: () => PaiController.open(devMap: parseDevMap(_devMap), defaultRelay: _defaultRelay.isEmpty ? null : _defaultRelay), relay: _defaultRelay));
}

class ExampleApp extends StatelessWidget {
  const ExampleApp({super.key, required this.open, this.relay = ''});
  final Future<PaiController> Function() open;
  final String relay;

  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'PAI phone example',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(colorSchemeSeed: const Color(0xFF1F6F5C)),
        darkTheme: ThemeData(colorSchemeSeed: const Color(0xFF1F6F5C), brightness: Brightness.dark),
        home: HomePage(open: open, relay: relay),
      );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key, required this.open, required this.relay});
  final Future<PaiController> Function() open;
  final String relay;

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  PaiController? _pai;
  Object? _failure;

  @override
  void initState() {
    super.initState();
    _open();
  }

  Future<void> _open() async {
    setState(() => _failure = null);
    try {
      final pai = await widget.open();
      if (!mounted) return pai.dispose();
      setState(() => _pai = pai);
    } on Object catch (error) {
      // For example the key store, which cannot be read before the phone was unlocked for the first time after it
      // started. The stored state is left as it is; opening it again later works.
      if (mounted) setState(() => _failure = error);
    }
  }

  @override
  void dispose() {
    _pai?.dispose();
    super.dispose();
  }

  void _say(String? text) {
    if (text == null || !mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final pai = _pai;
    return Scaffold(
      appBar: AppBar(title: const Text('PAI phone example')),
      body: SafeArea(
        child: pai == null
            ? Center(child: _failure == null ? const CircularProgressIndicator() : _Failed(error: _failure!, retry: _open))
            : ListenableBuilder(
                listenable: pai,
                builder: (context, _) => ListView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
                  children: [
                    if (pai.startedOver) const _Notice('What was stored on this phone could not be opened, so it was deleted. Remove this app under Devices in PAI on your computer, and pair again.'),
                    if (pai.problem != null) _Notice(pai.problem!),
                    switch (pai.status) {
                      'paired' => _Paired(pai: pai, say: _say),
                      'waiting' => _Waiting(pai: pai, say: _say),
                      _ => _Unpaired(pai: pai, say: _say, relay: widget.relay),
                    },
                    if (pai.log.isNotEmpty) ...[
                      const _Heading('What happened'),
                      for (final line in pai.log) Padding(padding: const EdgeInsets.symmetric(vertical: 2), child: Text(line)),
                    ],
                  ],
                ),
              ),
      ),
    );
  }
}

typedef Say = void Function(String? text);

class _Failed extends StatelessWidget {
  const _Failed({required this.error, required this.retry});
  final Object error;
  final VoidCallback retry;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.all(24),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Text('The stored state could not be opened.\n$error', textAlign: TextAlign.center),
          const SizedBox(height: 12),
          const Text('If this does not pass, remove the app, install it again and pair again.', textAlign: TextAlign.center),
          const SizedBox(height: 12),
          FilledButton(onPressed: retry, child: const Text('Try again')),
        ]),
      );
}

class _Heading extends StatelessWidget {
  const _Heading(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 24, bottom: 8),
        child: Text(text, style: Theme.of(context).textTheme.titleMedium),
      );
}

class _Notice extends StatelessWidget {
  const _Notice(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Card(
        color: Theme.of(context).colorScheme.tertiaryContainer,
        child: Padding(padding: const EdgeInsets.all(12), child: Text(text)),
      );
}

class _Unpaired extends StatefulWidget {
  const _Unpaired({required this.pai, required this.say, required this.relay});
  final PaiController pai;
  final Say say;
  final String relay;

  @override
  State<_Unpaired> createState() => _UnpairedState();
}

class _UnpairedState extends State<_Unpaired> {
  final _text = TextEditingController();
  late final _relay = TextEditingController(text: widget.relay);
  bool _busy = false;

  @override
  void dispose() {
    _text.dispose();
    _relay.dispose();
    super.dispose();
  }

  Future<void> _run(Future<String?> Function() action) async {
    setState(() => _busy = true);
    try {
      widget.say(await action());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _scan() async {
    final text = await Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const ScanPage()));
    if (text != null) await _run(() => widget.pai.pairWithInvitation(text));
  }

  Future<void> _typed() => _run(() {
        final text = _text.text.trim();
        // The text behind the QR code can be pasted too: that is how it is done where there is no camera.
        return text.startsWith('pai-pair:') ? widget.pai.pairWithInvitation(text) : widget.pai.pairWithCode(text, _relay.text);
      });

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _Heading('Connect to your PAI'),
          const Text('In PAI on your computer, choose "Add a device". Scan the QR code it shows, or type its code.'),
          const SizedBox(height: 16),
          FilledButton.icon(onPressed: _busy ? null : _scan, icon: const Icon(Icons.qr_code_scanner), label: const Text('Scan the QR code')),
          const SizedBox(height: 24),
          TextField(
            key: const Key('code'),
            controller: _text,
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: TextInputType.visiblePassword, // letters and digits, whatever input method the phone is set to
            decoration: const InputDecoration(labelText: 'Code with 12 letters and digits', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('relay'),
            controller: _relay,
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: TextInputType.url,
            decoration: const InputDecoration(labelText: 'Relay address (only with a code)', hintText: 'https://', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 12),
          OutlinedButton(key: const Key('connect'), onPressed: _busy ? null : _typed, child: Text(_busy ? 'Connecting' : 'Connect')),
        ],
      );
}

class _Waiting extends StatelessWidget {
  const _Waiting({required this.pai, required this.say});
  final PaiController pai;
  final Say say;

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _Heading('Approve it on your computer'),
          const Text('PAI on your computer now shows this app and what it asks for. You decide what it may read.'),
          const SizedBox(height: 16),
          const LinearProgressIndicator(),
          const SizedBox(height: 16),
          TextButton(key: const Key('cancel'), onPressed: () async => say(await pai.disconnect()), child: const Text('Cancel')),
        ],
      );
}

class _Paired extends StatefulWidget {
  const _Paired({required this.pai, required this.say});
  final PaiController pai;
  final Say say;

  @override
  State<_Paired> createState() => _PairedState();
}

class _PairedState extends State<_Paired> {
  static const Map<String, String> _kinds = {'preference.food': 'Food', 'preference.travel': 'Travel', 'goal.fitness': 'Fitness goal', 'schedule.habits': 'Habit'};
  final _content = TextEditingController();
  String _category = _kinds.keys.first;
  bool _sending = false;

  @override
  void dispose() {
    _content.dispose();
    super.dispose();
  }

  Future<void> _propose() async {
    // With an input method for Chinese or Japanese the field may still hold the letters typed for a word that was
    // not chosen yet. That is not what the person wants to say.
    final composing = _content.value.composing;
    if (composing.isValid && !composing.isCollapsed) return widget.say('Choose the word on the keyboard first.');
    final text = _content.text.trim();
    if (text.isEmpty || _sending) return;
    setState(() => _sending = true); // sending can take a while, and a second tap would propose it twice
    try {
      final trouble = await widget.pai.propose(_category, text);
      if (trouble == null && _content.text.trim() == text) _content.clear();
      widget.say(trouble ?? 'Sent to your PAI. It decides whether to save it.');
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _forget(Map<String, dynamic> memory) async => widget.say(await widget.pai.forget(memory['id'] as String) ?? 'Asked your PAI to forget it.');

  @override
  Widget build(BuildContext context) {
    final pai = widget.pai;
    final memories = pai.memories;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _Heading('What this app may know'),
        if (!pai.cacheCurrent)
          const Text('Your PAI has not been heard from for 7 days, so memories are not used.')
        else if (memories.isEmpty)
          const Text('Nothing yet.'),
        for (final memory in memories)
          Card(
            key: Key(memory['id'] as String),
            child: ListTile(
              title: Text(memory['content'] as String),
              subtitle: Text(memory['category'] as String),
              trailing: IconButton(tooltip: 'Forget', icon: const Icon(Icons.delete_outline), onPressed: () => _forget(memory)),
            ),
          ),
        const SizedBox(height: 4),
        Text('Copies this app keeps for itself: ${pai.ownCopy.length}', style: Theme.of(context).textTheme.bodySmall),
        const _Heading('Suggest a memory'),
        DropdownButtonFormField<String>(
          initialValue: _category,
          decoration: const InputDecoration(labelText: 'About', border: OutlineInputBorder()),
          items: [for (final kind in _kinds.entries) DropdownMenuItem(value: kind.key, child: Text(kind.value))],
          onChanged: (value) => setState(() => _category = value ?? _category),
        ),
        const SizedBox(height: 12),
        TextField(
          key: const Key('content'),
          controller: _content,
          maxLength: 500,
          onSubmitted: (_) => _propose(),
          decoration: const InputDecoration(labelText: 'One short sentence about you', hintText: 'Prefers window seats.', border: OutlineInputBorder()),
        ),
        FilledButton(key: const Key('propose'), onPressed: _sending ? null : _propose, child: Text(_sending ? 'Sending' : 'Send to my PAI')),
        const SizedBox(height: 12),
        TextButton(key: const Key('disconnect'), onPressed: () async => widget.say(await pai.disconnect()), child: const Text('Disconnect this app')),
      ],
    );
  }
}
