import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'phone.dart';
import 'strings.dart';
import 'theme.dart';

Widget brand(BuildContext context) => Row(children: [
      Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(
              color: Zc.mint, borderRadius: BorderRadius.circular(12)),
          child: const Icon(Icons.graphic_eq_rounded, color: Zc.onMint)),
      const SizedBox(width: 12),
      Flexible(
          child: Text('ZenConnect',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: heading(context, 20)))
    ]);

/// A problem the person can act on. Read aloud when it appears.
class Warning extends StatelessWidget {
  final String text;
  final bool good;
  const Warning(this.text, {super.key, this.good = false});
  @override
  Widget build(BuildContext context) {
    if (text.isEmpty) return const SizedBox.shrink();
    final z = context.z, color = good ? z.accent : z.missed;
    return Semantics(
        liveRegion: true,
        child: Container(
            width: double.infinity,
            margin: const EdgeInsets.symmetric(vertical: 8),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            decoration: BoxDecoration(
                color: good ? z.accentSoft : z.missedSoft,
                borderRadius: BorderRadius.circular(14)),
            child: Row(children: [
              Icon(good ? Icons.check_circle_outline : Icons.error_outline,
                  size: 20, color: color),
              const SizedBox(width: 10),
              Expanded(
                  child: Text(text,
                      style: TextStyle(
                          color: color,
                          fontSize: 14,
                          height: 1.4,
                          fontWeight: FontWeight.w500)))
            ])));
  }
}

String initials(String name) {
  final words = name
      .trim()
      .split(RegExp(r'\s+'))
      .where((w) => RegExp(r'^[\p{L}]', unicode: true).hasMatch(w))
      .toList();
  if (words.isEmpty) return '#';
  // Two joined Arabic letters read as a word, so one is enough there.
  if (words.length == 1 || RegExp(r'[\u0600-\u06FF]').hasMatch(words.first)) {
    return words.first.characters.first.toUpperCase();
  }
  return (words.first.characters.first + words.last.characters.first)
      .toUpperCase();
}

class Face extends StatelessWidget {
  final String name;
  final double size;
  final Color? color, ink, dot;
  const Face(this.name,
      {super.key, this.size = 44, this.color, this.ink, this.dot});
  @override
  Widget build(BuildContext context) {
    final z = context.z, mark = initials(name);
    final spot = (size * .27).clamp(12.0, 18.0);
    return ExcludeSemantics(
        child: SizedBox.square(
            dimension: size,
            child: Stack(children: [
              Container(
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                      shape: BoxShape.circle, color: color ?? z.raised),
                  child: mark == '#'
                      ? Icon(Icons.phone_rounded,
                          size: size * .42, color: ink ?? z.text)
                      : Text(mark,
                          textScaler: TextScaler.noScaling,
                          style: TextStyle(
                              color: ink ?? z.text,
                              fontSize: size * .36,
                              fontWeight: FontWeight.w600))),
              if (dot != null)
                PositionedDirectional(
                    end: 0,
                    bottom: 0,
                    child: Container(
                        width: spot,
                        height: spot,
                        decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: dot,
                            border: Border.all(color: z.bg, width: 2))))
            ])));
  }
}

/// A colleague's status in words and colour; null when it is not known.
({String text, Color color})? statusOf(Phone p, Json person) {
  final v = p.presence?['${person['user_id']}'];
  if (v == null) return null;
  final activity = v['activity'];
  if (activity == 'on_call' || activity == 'on_hold') {
    return (text: t('On a call'), color: Zc.danger);
  }
  return switch (v['availability']) {
    'available' => (text: t('Available'), color: Zc.free),
    'busy' => (text: t('Busy'), color: Zc.danger),
    'dnd' => (text: t('Do not disturb'), color: Zc.danger),
    'away' => (text: t('Away'), color: Zc.away),
    _ => (text: t('Offline'), color: const Color(0xff7d8ea3))
  };
}

/// The line's status. Tap to reconnect when it is not ready.
class LinePill extends StatelessWidget {
  final Phone p;
  const LinePill(this.p, {super.key});
  @override
  Widget build(BuildContext context) {
    final z = context.z, color = p.ready ? z.accent : z.warn;
    final waiting = p.line == 'Connecting';
    return Semantics(
        button: !p.ready,
        label: p.ready || waiting ? null : t('Reconnect'),
        child: Material(
            color: p.ready ? z.accentSoft : z.surface,
            shape: const StadiumBorder(),
            child: InkWell(
                customBorder: const StadiumBorder(),
                onTap: p.ready || waiting ? null : p.register,
                child: Padding(
                    padding: EdgeInsets.symmetric(
                        horizontal: 13, vertical: p.ready || waiting ? 8 : 13),
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      if (p.ready)
                        Icon(Icons.circle, size: 9, color: color)
                      else if (waiting)
                        SizedBox.square(
                            dimension: 12,
                            child: CircularProgressIndicator(
                                strokeWidth: 2, color: color))
                      else
                        Icon(Icons.refresh_rounded, size: 17, color: color),
                      const SizedBox(width: 7),
                      Text(t(p.line),
                          style: TextStyle(
                              color: color,
                              fontSize: 13,
                              fontWeight: FontWeight.w600))
                    ])))));
  }
}

class Pad extends StatelessWidget {
  final ValueChanged<String> press;
  final double size;
  final bool plus;
  const Pad(this.press, {super.key, this.size = 76, this.plus = true});
  static const _keys = '123456789*0#';
  static const _letters = [
    '',
    'ABC',
    'DEF',
    'GHI',
    'JKL',
    'MNO',
    'PQRS',
    'TUV',
    'WXYZ',
    '',
    '+',
    ''
  ];
  @override
  Widget build(BuildContext context) {
    final z = context.z;
    // A keypad reads 1 2 3 from the left in every language.
    return Directionality(
        textDirection: TextDirection.ltr,
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          for (var row = 0; row < 4; row++)
            Padding(
                padding: EdgeInsets.only(top: row == 0 ? 0 : size * .16),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  for (var i = row * 3; i < row * 3 + 3; i++)
                    Padding(
                        padding: EdgeInsets.symmetric(horizontal: size * .17),
                        child: Semantics(
                            button: true,
                            label: _keys[i],
                            excludeSemantics: true,
                            onTap: () => press(_keys[i]),
                            child: Material(
                                color: z.surface,
                                shape: const CircleBorder(),
                                child: InkWell(
                                    customBorder: const CircleBorder(),
                                    onTap: () {
                                      HapticFeedback.selectionClick();
                                      press(_keys[i]);
                                    },
                                    onLongPress: plus && i == 10
                                        ? () {
                                            HapticFeedback.mediumImpact();
                                            press('+');
                                          }
                                        : null,
                                    child: SizedBox.square(
                                        dimension: size,
                                        child: MediaQuery.withNoTextScaling(
                                            child: Column(
                                                mainAxisAlignment:
                                                    MainAxisAlignment.center,
                                                children: [
                                              Text(_keys[i],
                                                  style: TextStyle(
                                                      fontSize: size * .39,
                                                      height: 1.1,
                                                      color: z.text,
                                                      fontWeight:
                                                          FontWeight.w500)),
                                              if (_letters[i].isNotEmpty)
                                                Text(
                                                    i == 10 && !plus
                                                        ? ''
                                                        : _letters[i],
                                                    style: TextStyle(
                                                        fontSize: size * .135,
                                                        height: 1.2,
                                                        letterSpacing: 1.4,
                                                        color: z.muted,
                                                        fontWeight:
                                                            FontWeight.w600))
                                            ])))))))
                ]))
        ]));
  }
}

/// Phone numbers keep their left-to-right order inside Arabic text.
String ltr(String number) =>
    RegExp(r'^[+0-9*#]').hasMatch(number) ? '\u2066$number\u2069' : number;
