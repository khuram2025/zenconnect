import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../../core/setup_link.dart';
import '../../theme.dart';
import 'set_up.dart';
import 'type_code.dart';

/// Camera view that waits for a ZenConnect set-up QR code.
class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key, this.preview});

  /// Replaces the camera (tests and screenshots).
  final Widget? preview;

  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  MobileScannerController? _camera;
  bool _found = false;
  String? _hint;

  @override
  void initState() {
    super.initState();
    if (widget.preview == null) _camera = MobileScannerController(formats: const [BarcodeFormat.qrCode], detectionSpeed: DetectionSpeed.noDuplicates);
  }

  @override
  void dispose() {
    _camera?.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_found) return;
    for (final b in capture.barcodes) {
      final raw = b.rawValue;
      if (raw == null) continue;
      final link = SetupLink.parse(raw);
      if (link == null) {
        setState(() => _hint = "That QR code isn't a ZenConnect set-up code.");
        continue;
      }
      setState(() => _found = true);
      unawaited(_camera?.stop());
      Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => SetUpScreen(link: link, scanned: true)));
      return;
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        fit: StackFit.expand,
        children: [
          widget.preview ?? MobileScanner(controller: _camera, onDetect: _onDetect),
          const _Frame(),
          SafeArea(
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(4, 4, 16, 0),
                  child: Row(
                    children: [
                      IconButton(
                        tooltip: 'Back',
                        icon: const Icon(Icons.arrow_back_rounded, color: Colors.white),
                        onPressed: () => Navigator.of(context).maybePop(),
                      ),
                      const Expanded(
                        child: Text(
                          'Scan the QR code',
                          style: TextStyle(color: Colors.white, fontSize: 17, fontWeight: FontWeight.w600),
                        ),
                      ),
                      if (_camera != null)
                        IconButton(
                          tooltip: 'Torch',
                          icon: const Icon(Icons.flashlight_on_rounded, color: Colors.white),
                          onPressed: () => _camera?.toggleTorch(),
                        ),
                    ],
                  ),
                ),
                const Spacer(),
                Container(
                  margin: const EdgeInsets.all(16),
                  padding: const EdgeInsets.all(18),
                  decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(20)),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(_found ? 'ZenConnect code found' : 'Point at the set-up code', style: Tx.rowTitle.copyWith(fontSize: 16)),
                      const SizedBox(height: 6),
                      Text(
                        _hint ?? 'Find it in the console under Users › your name › Mobile app, or on the sheet your admin printed. Each code works once and ends after 10 minutes.',
                        style: Tx.body.copyWith(color: _hint == null ? Zc.ink2 : Zc.redInk),
                      ),
                      const SizedBox(height: 14),
                      OutlinedButton.icon(
                        onPressed: () => Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const TypeCodeScreen())),
                        icon: const Icon(Icons.keyboard_rounded),
                        label: const Text('Type the code'),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _Frame extends StatelessWidget {
  const _Frame();
  @override
  Widget build(BuildContext context) => IgnorePointer(
    child: Center(
      child: Transform.translate(
        offset: const Offset(0, -70),
        child: Container(
          width: 240,
          height: 240,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(28),
            border: Border.all(color: Colors.white, width: 3),
            boxShadow: const [BoxShadow(color: Color(0x88000000), spreadRadius: 900)],
          ),
        ),
      ),
    ),
  );
}
