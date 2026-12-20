import 'package:material_ui/material_ui.dart';

import '../../state/app_state.dart';
import '../../theme.dart';
import 'scan.dart';
import 'sign_in.dart';

/// First screen: scan the code from the console, or sign in by hand.
class WelcomeScreen extends StatelessWidget {
  const WelcomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    return Scaffold(
      backgroundColor: Zc.navy,
      body: Container(
        decoration: const BoxDecoration(gradient: Zc.darkGradient),
        child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(24, 16, 24, 20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Container(
                      width: 40,
                      height: 40,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(color: Zc.blue, borderRadius: BorderRadius.circular(12)),
                      child: const Text(
                        'Z',
                        style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 20),
                      ),
                    ),
                    const SizedBox(width: 10),
                    const Text(
                      'ZenConnect',
                      style: TextStyle(color: Colors.white, fontSize: 18, fontWeight: FontWeight.w600),
                    ),
                  ],
                ),
                const Spacer(),
                const _PhoneArt(),
                const SizedBox(height: 36),
                Semantics(
                  header: true,
                  child: const Text(
                    'Your office phone,\nin your pocket.',
                    style: TextStyle(color: Colors.white, fontSize: 30, height: 1.2, fontWeight: FontWeight.w700, letterSpacing: -0.6),
                  ),
                ),
                const SizedBox(height: 12),
                const Text(
                  'Scan the QR code your admin gave you. Your extension, server and security settings are filled in for you.',
                  style: TextStyle(color: Zc.onDark2, fontSize: 15, height: 1.45),
                ),
                if (s.notice != null) ...[
                  const SizedBox(height: 16),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(color: Colors.white.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(12)),
                    child: Row(
                      children: [
                        const Icon(Icons.info_outline_rounded, color: Zc.onDark3, size: 20),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(s.notice!, style: const TextStyle(color: Zc.onDark3, fontSize: 13.5, height: 1.4)),
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 28),
                FilledButton.icon(
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const ScanScreen())),
                  icon: const Icon(Icons.qr_code_scanner_rounded),
                  label: const Text('Scan QR code'),
                ),
                const SizedBox(height: 12),
                OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    backgroundColor: Colors.transparent,
                    foregroundColor: Colors.white,
                    side: const BorderSide(color: Color(0x40FFFFFF)),
                  ),
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const SignInScreen())),
                  child: const Text('Sign in with company and extension'),
                ),
                const SizedBox(height: 16),
                const Center(
                  child: Text(
                    'No QR code? Ask your admin, or open\nUsers › your name › Mobile app in the console.',
                    textAlign: TextAlign.center,
                    style: TextStyle(color: Zc.onDark2, fontSize: 12.5, height: 1.5),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A small phone with a ringing extension, drawn rather than an image so it stays sharp on every screen.
class _PhoneArt extends StatelessWidget {
  const _PhoneArt();
  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: Center(
      child: Container(
        width: 150,
        height: 200,
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.06),
          borderRadius: BorderRadius.circular(28),
          border: Border.all(color: Colors.white.withValues(alpha: 0.18), width: 1.5),
        ),
        child: Column(
          children: [
            Container(
              width: 36,
              height: 4,
              decoration: BoxDecoration(color: Colors.white24, borderRadius: BorderRadius.circular(4)),
            ),
            const Spacer(),
            Container(
              width: 64,
              height: 64,
              decoration: const BoxDecoration(color: Zc.greenCall, shape: BoxShape.circle),
              child: const Icon(Icons.call_rounded, color: Colors.white, size: 30),
            ),
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              decoration: BoxDecoration(color: Zc.greenCall.withValues(alpha: 0.18), borderRadius: BorderRadius.circular(99)),
              child: const Text(
                'Ext ready',
                style: TextStyle(color: Color(0xFF6CE9A6), fontSize: 12, fontWeight: FontWeight.w600),
              ),
            ),
            const Spacer(),
          ],
        ),
      ),
    ),
  );
}
