/// Call quality from what WebRTC measures during the echo test: round trip, jitter and packet loss.
///
/// The score is an estimate of MOS (1 to 5) from a simplified ITU-T G.107 E-model, the same idea desk phones and
/// carriers use. It is not a listening test; it tells a person whether their Wi-Fi or mobile data is good enough
/// for calls before a customer hears it.
library;

import 'dart:math' as math;

class QualitySample {
  const QualitySample(
      {required this.rttMs,
      required this.jitterMs,
      required this.lossPct,
      this.codec});
  final double rttMs;
  final double jitterMs;
  final double lossPct;
  final String? codec;
}

/// Estimated MOS, 1.0 to 4.5.
double estimateMos(
    {required double rttMs,
    required double jitterMs,
    required double lossPct,
    String? codec}) {
  // Mouth-to-ear delay: half the round trip, jitter buffer about twice the jitter, plus codec and packetisation.
  final delay = rttMs / 2 + jitterMs * 2 + 10;
  final id = delay < 160 ? delay / 40 : (delay - 120) / 10;
  // Loss robustness (Bpl): G.711 with packet-loss concealment 25.1 (G.113); Opus hides loss a little better.
  final opus = codec == null || codec.toLowerCase().contains('opus');
  final bpl = opus ? 30.0 : 25.1;
  final ieEff = 95 * (lossPct / (lossPct + bpl));
  final r = (93.2 - id - ieEff).clamp(0.0, 100.0);
  final mos = 1 + 0.035 * r + r * (r - 60) * (100 - r) * 7e-6;
  return math.min(4.5, math.max(1.0, mos));
}

/// The words the app and the console show for a score.
String scoreWords(double mos) {
  if (mos >= 4.0) return 'Excellent';
  if (mos >= 3.6) return 'Good';
  if (mos >= 3.1) return 'Fair';
  return 'Poor';
}

/// What to tell the person when a number is not good.
List<String> qualityHints(QualitySample s) => [
      if (s.rttMs > 300)
        'Delay is high (${s.rttMs.round()} ms). People will talk over each other.',
      if (s.jitterMs > 30)
        'The network is uneven (${s.jitterMs.round()} ms jitter). Move closer to the Wi-Fi.',
      if (s.lossPct > 3)
        '${s.lossPct.toStringAsFixed(1)}% of the sound is lost. Try another network.',
    ];

/// Rolls a series of WebRTC readings into the result the console stores. Round trip and jitter are averaged;
/// loss is WebRTC's running total for the call, so the latest reading counts.
class QualityMeter {
  final _rtt = <double>[];
  final _jitter = <double>[];
  double _loss = 0;
  int _readings = 0;
  String? codec;

  void add(QualitySample s) {
    _readings++;
    if (s.rttMs > 0) _rtt.add(s.rttMs);
    if (s.jitterMs >= 0) _jitter.add(s.jitterMs);
    _loss = s.lossPct;
    codec = s.codec ?? codec;
  }

  bool get hasData => _readings > 0;

  QualitySample get sample {
    double avg(List<double> v) =>
        v.isEmpty ? 0 : v.reduce((a, b) => a + b) / v.length;
    return QualitySample(
        rttMs: avg(_rtt), jitterMs: avg(_jitter), lossPct: _loss, codec: codec);
  }

  double get mos {
    final s = sample;
    return estimateMos(
        rttMs: s.rttMs,
        jitterMs: s.jitterMs,
        lossPct: s.lossPct,
        codec: s.codec);
  }
}
