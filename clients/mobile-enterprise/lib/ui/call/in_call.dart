import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/quality.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'transfer.dart';

/// The call in progress: timer, quality, and the six call keys.
class InCallScreen extends StatefulWidget {
  const InCallScreen({super.key, required this.call, this.tick = true});
  final PhoneCall call;

  /// Off in screenshots, so the clock stands still.
  final bool tick;
  @override
  State<InCallScreen> createState() => _InCallScreenState();
}

class _InCallScreenState extends State<InCallScreen> {
  Timer? _timer;
  bool _keypad = false;
  String _dtmf = '';
  double? _mos;
  int _n = 0;

  @override
  void initState() {
    super.initState();
    if (widget.tick) _timer = Timer.periodic(const Duration(seconds: 1), (_) => _onTick());
  }

  Future<void> _onTick() async {
    if (!mounted) return;
    setState(() {});
    // Quality every 5 s while talking.
    if (++_n % 5 == 0 && widget.call.phase == CallPhase.active) {
      final q = await AppScope.read(context).engine.stats(widget.call.id);
      if (q != null && mounted) setState(() => _mos = estimateMos(rttMs: q.rttMs, jitterMs: q.jitterMs, lossPct: q.lossPct, codec: q.codec));
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  String _status(PhoneCall c) => switch (c.phase) {
    CallPhase.calling => 'Calling…',
    CallPhase.ringingOut => 'Ringing…',
    CallPhase.ringingIn => 'Incoming call',
    CallPhase.held => 'On hold · ${clock(c.talkTime)}',
    CallPhase.active => clock(c.talkTime),
    CallPhase.ended => c.endReason?.isNotEmpty == true ? c.endReason! : 'Call ended',
  };

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final e = s.engine;
    final c = widget.call;
    final others = e.calls.where((o) => o.id != c.id && o.live).toList();
    final held = others.where((o) => o.phase == CallPhase.held).firstOrNull;
    final consultOf = c.consultFor == null ? null : e.byId(c.consultFor!);
    final connected = c.connected;
    return Scaffold(
      backgroundColor: Zc.navy,
      body: Container(
        decoration: const BoxDecoration(gradient: Zc.darkGradient),
        child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
            child: Column(
              children: [
                Row(
                  children: [
                    if (c.via != null) Pill(c.via!, fg: Colors.white, bg: Colors.white.withValues(alpha: 0.12)),
                    const Spacer(),
                    if (_mos != null) _QualityBadge(mos: _mos!),
                  ],
                ),
                if (held != null && consultOf == null)
                  Padding(
                    padding: const EdgeInsets.only(top: 12),
                    child: _HeldBanner(
                      call: held,
                      onSwap: () async {
                        await e.setHold(c.id, true);
                        await e.setHold(held.id, false);
                      },
                    ),
                  ),
                const Spacer(),
                Avatar(c.title, size: _keypad ? 64 : 96),
                const SizedBox(height: 16),
                Text(
                  c.title,
                  textAlign: TextAlign.center,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Colors.white, fontSize: 28, fontWeight: FontWeight.w700, letterSpacing: -0.4),
                ),
                const SizedBox(height: 6),
                Semantics(
                  liveRegion: true,
                  child: Text(
                    c.name != null && c.name!.isNotEmpty ? '${_status(c)} · ${c.number}' : _status(c),
                    style: TextStyle(
                      color: c.phase == CallPhase.held ? const Color(0xFFFFD27A) : Zc.onDark2,
                      fontSize: 15,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
                if (consultOf != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 10),
                    child: Text('${consultOf.title} is on hold, waiting to be transferred', style: const TextStyle(color: Zc.onDark3, fontSize: 13)),
                  ),
                const Spacer(),
                if (_keypad)
                  _DtmfPad(
                    sent: _dtmf,
                    onDigit: (d) {
                      setState(() => _dtmf += d);
                      e.sendDigits(c.id, d);
                    },
                  )
                else ...[
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceAround,
                    children: [
                      CallKey(
                        icon: c.muted ? Icons.mic_off_rounded : Icons.mic_rounded,
                        label: 'Mute',
                        on: c.muted,
                        enabled: connected,
                        onTap: () => e.setMute(c.id, !c.muted),
                      ),
                      CallKey(icon: Icons.dialpad_rounded, label: 'Keypad', enabled: connected, onTap: () => setState(() => _keypad = true)),
                      CallKey(icon: Icons.volume_up_rounded, label: 'Speaker', on: e.speaker, onTap: () => e.setSpeaker(!e.speaker)),
                    ],
                  ),
                  const SizedBox(height: 22),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceAround,
                    children: [
                      CallKey(
                        icon: Icons.pause_rounded,
                        label: c.phase == CallPhase.held ? 'Resume' : 'Hold',
                        on: c.phase == CallPhase.held,
                        enabled: connected,
                        onTap: () => e.setHold(c.id, c.phase != CallPhase.held),
                      ),
                      CallKey(
                        icon: Icons.swap_horiz_rounded,
                        label: 'Transfer',
                        enabled: connected && consultOf == null,
                        onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => TransferScreen(callId: c.id))),
                      ),
                      CallKey(
                        icon: Icons.person_add_alt_1_rounded,
                        label: 'Add call',
                        enabled: connected && others.isEmpty,
                        onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => TransferScreen(callId: c.id, addCall: true))),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 28),
                if (consultOf != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 18),
                    child: FilledButton.icon(
                      style: FilledButton.styleFrom(backgroundColor: Zc.greenCall),
                      onPressed: c.phase == CallPhase.active
                          ? () async {
                              try {
                                await e.completeTransfer(consultOf.id, c.id);
                              } on PhoneException catch (x) {
                                if (context.mounted) showMessage(context, x.message);
                              }
                            }
                          : null,
                      icon: const Icon(Icons.call_merge_rounded),
                      label: Text('Transfer ${consultOf.title} to ${c.title}'),
                    ),
                  ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceAround,
                  children: [
                    if (_keypad)
                      TextButton(
                        onPressed: () => setState(() => _keypad = false),
                        child: const Text('Hide keypad', style: TextStyle(color: Colors.white)),
                      )
                    else
                      const SizedBox(width: 100),
                    RoundAction(icon: Icons.call_end_rounded, label: 'End', color: Zc.red, size: 72, onTap: () => e.hangup(c.id)),
                    const SizedBox(width: 100),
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

class _QualityBadge extends StatelessWidget {
  const _QualityBadge({required this.mos});
  final double mos;
  @override
  Widget build(BuildContext context) {
    final good = mos >= 3.6;
    return Semantics(
      label: 'Call quality ${scoreWords(mos)}',
      excludeSemantics: true,
      child: Pill(
        good ? 'HD' : scoreWords(mos),
        icon: Icons.signal_cellular_alt_rounded,
        fg: good ? const Color(0xFF6CE9A6) : const Color(0xFFFFD27A),
        bg: Colors.white.withValues(alpha: 0.12),
      ),
    );
  }
}

class _HeldBanner extends StatelessWidget {
  const _HeldBanner({required this.call, required this.onSwap});
  final PhoneCall call;
  final VoidCallback onSwap;
  @override
  Widget build(BuildContext context) => Material(
    color: Colors.white.withValues(alpha: 0.1),
    borderRadius: BorderRadius.circular(14),
    child: InkWell(
      borderRadius: BorderRadius.circular(14),
      onTap: onSwap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        child: Row(
          children: [
            const Icon(Icons.pause_circle_filled_rounded, color: Color(0xFFFFD27A)),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                '${call.title} on hold',
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w600),
              ),
            ),
            const Text(
              'Swap',
              style: TextStyle(color: Color(0xFF9DB8FF), fontWeight: FontWeight.w600),
            ),
          ],
        ),
      ),
    ),
  );
}

class _DtmfPad extends StatelessWidget {
  const _DtmfPad({required this.sent, required this.onDigit});
  final String sent;
  final ValueChanged<String> onDigit;
  @override
  Widget build(BuildContext context) => Column(
    children: [
      SizedBox(
        height: 30,
        child: Text(sent, style: const TextStyle(color: Colors.white, fontSize: 24, letterSpacing: 2)),
      ),
      for (final row in const [
        ['1', '2', '3'],
        ['4', '5', '6'],
        ['7', '8', '9'],
        ['*', '0', '#'],
      ])
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 5),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              for (final d in row)
                Semantics(
                  button: true,
                  label: d,
                  excludeSemantics: true,
                  child: InkResponse(
                    onTap: () => onDigit(d),
                    child: Container(
                      width: 68,
                      height: 68,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(color: Colors.white.withValues(alpha: 0.12), shape: BoxShape.circle),
                      child: Text(
                        d,
                        style: const TextStyle(color: Colors.white, fontSize: 26, fontWeight: FontWeight.w500),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
    ],
  );
}
