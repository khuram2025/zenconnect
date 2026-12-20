import 'package:material_ui/material_ui.dart';

import '../../core/permits.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'ready.dart';

/// "Let calls reach you": microphone, notifications and, on Android, full-screen calls and background running.
class PermissionsScreen extends StatefulWidget {
  const PermissionsScreen({super.key});
  @override
  State<PermissionsScreen> createState() => _PermissionsScreenState();
}

class _PermissionsScreenState extends State<PermissionsScreen> {
  final _granted = <Permit, bool>{};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  Future<void> _load() async {
    final p = AppScope.read(context).permits;
    for (final x in p.relevant) {
      _granted[x] = await p.granted(x);
    }
    if (mounted) setState(() {});
  }

  Future<void> _ask(Permit x) async {
    final ok = await AppScope.read(context).permits.request(x);
    if (mounted) setState(() => _granted[x] = ok);
  }

  static (IconData, String, String) _words(Permit p) => switch (p) {
    Permit.microphone => (Icons.mic_rounded, 'Microphone', 'So the caller can hear you'),
    Permit.notifications => (Icons.notifications_rounded, 'Notifications', 'Calls and missed calls'),
    Permit.fullScreen => (Icons.fullscreen_rounded, 'Full-screen calls', 'Ring on the lock screen'),
    Permit.background => (Icons.battery_saver_rounded, 'Run in background', 'Battery saving can stop calls ringing'),
  };

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final list = s.permits.relevant;
    final android = list.contains(Permit.background);
    return Scaffold(
      appBar: const TopBar(title: 'Permissions', back: false),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
        children: [
          const Text('Let calls reach you', style: Tx.h1),
          const SizedBox(height: 6),
          Text('${list.length == 4 ? 'Four' : 'Two'} switches so calls ring even when the phone is locked. You can change them later in Me.', style: Tx.body),
          const SizedBox(height: 18),
          ZCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: [
                for (final (i, p) in list.indexed) ...[if (i > 0) const Divider(height: 1, color: Zc.lineSoft, indent: 16, endIndent: 16), _row(p)],
              ],
            ),
          ),
          if (android) ...[
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: Zc.blueSoft, borderRadius: BorderRadius.circular(12)),
              child: const Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(Icons.info_outline_rounded, size: 18, color: Zc.blueInk),
                  SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'While "Receive calls" is on, a small notification stays in the status bar. That is how Android keeps the line registered.',
                      style: TextStyle(color: Zc.blueInk, fontSize: 13, height: 1.4),
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 24),
          FilledButton(
            onPressed: () => Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const ReadyScreen())),
            child: const Text('Continue'),
          ),
          const SizedBox(height: 8),
          TextButton(
            onPressed: () => Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const ReadyScreen())),
            child: const Text('Skip for now'),
          ),
        ],
      ),
    );
  }

  Widget _row(Permit p) {
    final (icon, title, sub) = _words(p);
    final ok = _granted[p] == true;
    return ZRow(
      leading: Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(color: Zc.blueSoft, borderRadius: BorderRadius.circular(12)),
        child: Icon(icon, color: Zc.blueInk, size: 22),
      ),
      title: title,
      subtitle: sub,
      trailing: ok
          ? const Pill('Allowed', icon: Icons.check_rounded)
          : FilledButton(
              style: FilledButton.styleFrom(
                minimumSize: const Size(0, 36),
                padding: const EdgeInsets.symmetric(horizontal: 16),
                textStyle: const TextStyle(fontFamily: 'Inter', fontSize: 13.5, fontWeight: FontWeight.w600),
              ),
              onPressed: () => _ask(p),
              child: const Text('Allow'),
            ),
    );
  }
}
