import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:pai_phone_example/scan_page.dart';

void main() {
  String? got;

  Future<void Function(String)> open(WidgetTester tester) async {
    got = 'nothing yet';
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: TextButton(
            onPressed: () async => got = await Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const ScanPage())),
            child: const Text('HOME'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('HOME'));
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    final seen = tester.widget<MobileScanner>(find.byType(MobileScanner)).onDetect!;
    return (text) => seen(BarcodeCapture(barcodes: [Barcode(rawValue: text)]));
  }

  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
  }

  testWidgets('a pairing code closes the page once, other codes do nothing', (tester) async {
    final camera = await open(tester);
    camera('https://example.com');
    await settle(tester);
    expect(got, 'nothing yet');
    camera('pai-pair:abc');
    camera('pai-pair:abc'); // the camera goes on while the page closes
    await settle(tester);
    expect(got, 'pai-pair:abc');
    expect(find.text('HOME'), findsOneWidget);
  });

  testWidgets('a code that is seen while the person is already going back does nothing', (tester) async {
    final camera = await open(tester);
    await tester.tap(find.byType(BackButton));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50)); // the page is sliding away
    camera('pai-pair:abc');
    await settle(tester);
    expect(got, isNull);
    expect(find.text('HOME'), findsOneWidget, reason: 'the page behind must not be closed as well');
  });
}
