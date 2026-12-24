import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

/// Reads a PAI pairing code with the camera and returns its text. Other codes in view are ignored.
class ScanPage extends StatefulWidget {
  const ScanPage({super.key});

  @override
  State<ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<ScanPage> {
  bool _done = false;

  void _found(BarcodeCapture capture) {
    // The camera still runs while the page slides away. Leaving a second time would close the page behind it.
    if (_done || !(ModalRoute.of(context)?.isCurrent ?? false)) return;
    for (final code in capture.barcodes) {
      final text = code.rawValue;
      if (text != null && text.trim().startsWith('pai-pair:')) {
        _done = true; // the camera reports the same code again before the page is gone
        Navigator.of(context).pop(text);
        return;
      }
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Scan the QR code')),
        body: MobileScanner(
          onDetect: _found,
          errorBuilder: (context, error) => Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Text(
                error.errorCode == MobileScannerErrorCode.permissionDenied
                    ? 'This app may not use the camera. Allow it in the settings of your phone, or type the code.'
                    : 'The camera cannot be used here. Type the code instead.',
                textAlign: TextAlign.center,
              ),
            ),
          ),
        ),
      );
}
