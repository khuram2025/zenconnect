import 'package:material_ui/material_ui.dart';

import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';

/// A call ringing in while the app is open. (Locked or in the background, the phone's own call screen rings.)
class IncomingScreen extends StatelessWidget {
  const IncomingScreen({super.key, required this.call});
  final PhoneCall call;

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final other = s.engine.calls.where((c) => c.id != call.id && c.connected).firstOrNull;
    final queue = call.via;
    return Scaffold(
      backgroundColor: Zc.navy,
      body: Container(
        decoration: const BoxDecoration(gradient: Zc.darkGradient),
        child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(24, 20, 24, 28),
            child: Column(
              children: [
                Text(
                  queue == null ? 'Incoming call' : 'Incoming queue call',
                  style: const TextStyle(color: Zc.onDark2, fontSize: 14, fontWeight: FontWeight.w500),
                ),
                if (queue != null) ...[
                  const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                    decoration: BoxDecoration(color: Zc.blue.withValues(alpha: 0.25), borderRadius: BorderRadius.circular(99)),
                    child: Text(
                      queue,
                      style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w600),
                    ),
                  ),
                ],
                const Spacer(),
                _Pulse(child: Avatar(call.title, size: 112)),
                const SizedBox(height: 22),
                Text(
                  call.title,
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: Colors.white, fontSize: 30, fontWeight: FontWeight.w700, letterSpacing: -0.4),
                ),
                if (call.name != null && call.name!.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(call.number, style: const TextStyle(color: Zc.onDark2, fontSize: 16)),
                ],
                const Spacer(flex: 2),
                if (other != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 20),
                    child: Text('Answering puts ${other.title} on hold.', style: const TextStyle(color: Zc.onDark3, fontSize: 13.5)),
                  ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceAround,
                  children: [
                    RoundAction(icon: Icons.call_end_rounded, label: 'Decline', color: Zc.red, onTap: () => s.engine.hangup(call.id)),
                    RoundAction(icon: Icons.call_rounded, label: 'Answer', color: Zc.greenCall, onTap: () => s.engine.answer(call.id)),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Pulse extends StatefulWidget {
  const _Pulse({required this.child});
  final Widget child;
  @override
  State<_Pulse> createState() => _PulseState();
}

class _PulseState extends State<_Pulse> with SingleTickerProviderStateMixin {
  late final _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 1600));

  @override
  void initState() {
    super.initState();
    // No endless animation for people who asked for less motion.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !MediaQuery.of(context).disableAnimations) _c.repeat();
    });
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _c,
    builder: (_, child) => Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        border: Border.all(
          color: Colors.white.withValues(alpha: 0.25 * (1 - _c.value)),
          width: 2 + 10 * _c.value,
        ),
      ),
      child: child,
    ),
    child: widget.child,
  );
}
