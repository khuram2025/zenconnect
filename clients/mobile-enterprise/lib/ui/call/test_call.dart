import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/quality.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../setup/ready.dart';
import '../widgets.dart';

/// The echo line every phone system has (9196): the app talks, listens to itself come back and measures the
/// network on the way. 10 seconds, then a score out of 5 that also shows next to this phone in the console.
class TestCallScreen extends StatefulWidget {
  const TestCallScreen({super.key, this.seconds = 10, this.autostart = true, this.result});
  final int seconds;
  final bool autostart;

  /// Shows a finished result straight away (screenshots).
  final QualitySample? result;
  @override
  State<TestCallScreen> createState() => _TestCallScreenState();
}

class _TestCallScreenState extends State<TestCallScreen> {
  static const echo = '9196';
  QualitySample? _result;
  double? _mos;
  int _elapsed = 0;
  bool _running = false;
  String? _error;
  Timer? _timer;
  String? _callId;
  final _meter = QualityMeter();

  @override
  void initState() {
    super.initState();
    if (widget.result != null) {
      _result = widget.result;
      _mos = estimateMos(rttMs: _result!.rttMs, jitterMs: _result!.jitterMs, lossPct: _result!.lossPct, codec: _result!.codec);
    } else if (widget.autostart) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _start());
    }
  }

  Future<void> _start() async {
    final s = AppScope.read(context);
    setState(() {
      _running = true;
      _elapsed = 0;
      _error = null;
      _result = null;
    });
    try {
      final c = await s.engine.dial(echo);
      _callId = c.id;
      _timer = Timer.periodic(const Duration(seconds: 1), (_) => _tick());
    } on PhoneException catch (e) {
      setState(() {
        _running = false;
        _error = e.message;
      });
    }
  }

  Future<void> _tick() async {
    final s = AppScope.read(context);
    final c = _callId == null ? null : s.engine.byId(_callId!);
    if (c == null) return _finish(failed: 'The echo line hung up early. Try again, or tell your admin that 9196 does not answer.');
    if (c.phase == CallPhase.active) {
      final q = await s.engine.stats(c.id);
      if (q != null) _meter.add(q);
      _elapsed++;
    }
    if (!mounted) return;
    setState(() {});
    if (_elapsed >= widget.seconds) await _finish();
  }

  Future<void> _finish({String? failed}) async {
    _timer?.cancel();
    final s = AppScope.read(context);
    if (_callId != null) await s.engine.hangup(_callId!);
    _callId = null;
    if (!mounted) return;
    if (failed != null || !_meter.hasData) {
      setState(() {
        _running = false;
        _error = failed ?? 'No sound came back from the echo line, so the network could not be measured.';
      });
      return;
    }
    final r = _meter.sample;
    await s.saveQualityTest(r);
    if (!mounted) return;
    setState(() {
      _running = false;
      _result = r;
      _mos = s.lastTestMos;
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    if (_callId != null) AppScope.read(context).engine.hangup(_callId!);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    return Scaffold(
      appBar: const TopBar(title: 'Call quality test'),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: [
          ZCard(
            padding: const EdgeInsets.fromLTRB(20, 24, 20, 20),
            child: Column(
              children: [
                if (_running) ...[
                  SizedBox(
                    width: 120,
                    height: 120,
                    child: Stack(
                      alignment: Alignment.center,
                      children: [
                        SizedBox.expand(
                          child: CircularProgressIndicator(value: _elapsed / widget.seconds, strokeWidth: 8, backgroundColor: Zc.lineSoft),
                        ),
                        Text(
                          '${widget.seconds - _elapsed}s',
                          style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w700, color: Zc.ink),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 16),
                  const Text('Talking to the echo line', style: Tx.rowTitle),
                  const SizedBox(height: 4),
                  const Text('Say a few words. You should hear yourself back.', style: Tx.body, textAlign: TextAlign.center),
                ] else if (_result != null && _mos != null) ...[
                  _Score(mos: _mos!),
                  const SizedBox(height: 12),
                  Text(_headline(_mos!), style: Tx.rowTitle.copyWith(fontSize: 17)),
                  const SizedBox(height: 6),
                  Text(_explain(_mos!), style: Tx.body, textAlign: TextAlign.center),
                ] else ...[
                  const Icon(Icons.graphic_eq_rounded, size: 48, color: Zc.blueInk),
                  const SizedBox(height: 12),
                  Text(_error == null ? 'Test your connection' : 'Test not finished', style: Tx.rowTitle.copyWith(fontSize: 17)),
                  const SizedBox(height: 6),
                  Text(
                    _error ?? 'Calls the echo line $echo for ${widget.seconds} seconds and rates the sound.',
                    style: Tx.body.copyWith(color: _error == null ? Zc.ink2 : Zc.redInk),
                    textAlign: TextAlign.center,
                  ),
                ],
              ],
            ),
          ),
          if (_result != null) ...[
            const SizedBox(height: 12),
            ZCard(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Column(
                children: [
                  _metric('Delay, round trip', '${_result!.rttMs.round()} ms', _rate(_result!.rttMs, 150, 300)),
                  _metric('Jitter', '${_result!.jitterMs.round()} ms', _rate(_result!.jitterMs, 20, 40)),
                  _metric(
                    'Packets lost',
                    '${_result!.lossPct.toStringAsFixed(1)} %',
                    _result!.lossPct == 0 ? ('None', Zc.greenInk) : _rate(_result!.lossPct, 1, 3),
                  ),
                  if (_result!.codec != null)
                    _metric('Codec', _result!.codec!, (_result!.codec!.toLowerCase().contains('opus') ? 'Wideband' : 'Narrowband', Zc.ink3)),
                ],
              ),
            ),
            for (final h in qualityHints(_result!))
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Text(h, style: const TextStyle(color: Zc.amberInk, fontSize: 13.5)),
              ),
            const SizedBox(height: 12),
            ZCard(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Column(
                children: [
                  _check(
                    'Line registered',
                    s.sip?.wssUrl == null ? 'Secure WebSocket' : 'WSS · port ${s.sip!.wssUrl.hasPort ? s.sip!.wssUrl.port : 443}',
                    s.engine.line == LineState.registered,
                  ),
                  _check('Echo heard back', '${widget.seconds} s test', true),
                  _check('Result sent to your admin', 'Shown next to this phone in the console', true),
                ],
              ),
            ),
          ],
          const SizedBox(height: 20),
          if (!_running)
            FilledButton(onPressed: s.engine.line == LineState.registered ? _start : null, child: Text(_result == null ? 'Start the test' : 'Run again')),
          if (s.engine.line != LineState.registered && !_running)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Text(lineWords(s.engine.line), textAlign: TextAlign.center, style: Tx.small),
            ),
        ],
      ),
    );
  }

  static String _headline(double mos) => mos >= 4.0
      ? 'Sounds great'
      : mos >= 3.6
      ? 'Sounds good'
      : mos >= 3.1
      ? 'Usable, not great'
      : 'Poor for customer calls';
  static String _explain(double mos) => mos >= 3.6
      ? 'The echo line heard you clearly both ways. Good enough for customer calls.'
      : 'Callers may hear gaps or delay. Move closer to the Wi-Fi or try another network.';

  static (String, Color) _rate(double v, double good, double bad) => v <= good
      ? ('Excellent', Zc.greenInk)
      : v <= bad
      ? ('Fair', Zc.amberInk)
      : ('Poor', Zc.redInk);

  Widget _metric(String k, String v, (String, Color) rate) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
    child: Row(
      children: [
        Expanded(child: Text(k, style: Tx.body)),
        Text(
          v,
          style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 15, color: Zc.ink),
        ),
        SizedBox(
          width: 92,
          child: Text(
            rate.$1,
            textAlign: TextAlign.right,
            style: TextStyle(color: rate.$2, fontSize: 13, fontWeight: FontWeight.w600),
          ),
        ),
      ],
    ),
  );

  Widget _check(String title, String sub, bool ok) => ZRow(
    leading: Icon(ok ? Icons.check_circle_rounded : Icons.error_rounded, color: ok ? Zc.greenInk : Zc.redInk),
    title: title,
    subtitle: sub,
  );
}

class _Score extends StatelessWidget {
  const _Score({required this.mos});
  final double mos;
  @override
  Widget build(BuildContext context) {
    final color = mos >= 3.6
        ? Zc.greenInk
        : mos >= 3.1
        ? Zc.amberInk
        : Zc.redInk;
    return Semantics(
      label: 'Score ${mos.toStringAsFixed(1)} out of 5, ${scoreWords(mos)}',
      excludeSemantics: true,
      child: SizedBox(
        width: 128,
        height: 128,
        child: Stack(
          alignment: Alignment.center,
          children: [
            SizedBox.expand(
              child: CircularProgressIndicator(value: (mos - 1) / 3.5, strokeWidth: 9, color: color, backgroundColor: Zc.lineSoft, strokeCap: StrokeCap.round),
            ),
            Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  mos.toStringAsFixed(1),
                  style: TextStyle(fontSize: 38, fontWeight: FontWeight.w700, color: color, height: 1),
                ),
                const SizedBox(height: 4),
                const Text('out of 5', style: Tx.small),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
