import 'package:flutter/material.dart';
import 'phone.dart';
import 'strings.dart';
import 'theme.dart';
import 'widgets.dart';

/// Everything during a call: ringing, talking, tones, transfer and the test.
class Live extends StatefulWidget {
  final Phone phone;
  const Live(this.phone, {super.key});
  @override
  State<Live> createState() => _LiveState();
}

class _LiveState extends State<Live> {
  bool keys = false, moving = false, weHeld = false;
  String? chosen;
  final search = TextEditingController();
  Phone get p => widget.phone;
  Zc get z => context.z;
  String get who {
    if (p.remote.isEmpty) return t('Unknown caller');
    return ltr(p.nameOf(p.remote, p.remoteName));
  }

  String get first => ltr(p.nameOf(p.parkedRemote, p.parkedName));
  bool get talking => p.connected != null;

  @override
  void dispose() {
    search.dispose();
    super.dispose();
  }

  void openTransfer() {
    weHeld = !p.held;
    if (weHeld) p.hold();
    search.clear();
    chosen = null;
    p.issue = '';
    setState(() => moving = true);
  }

  void closeTransfer() {
    FocusScope.of(context).unfocus();
    if (weHeld && p.held && p.parked == null) p.hold();
    setState(() => moving = false);
  }

  @override
  Widget build(BuildContext context) {
    final view = p.testing
        ? test()
        : p.ringing
            ? incoming()
            : moving && talking && p.parked == null
                ? transfer()
                : keys && talking
                    ? tones()
                    : call();
    return PopScope(
        canPop: false,
        child: Scaffold(
            // The type here is large already. Past this size the buttons, End
            // call first, would leave the screen.
            body: MediaQuery.withClampedTextScaling(
                maxScaleFactor: 1.4,
                child: SafeArea(
                    child: LayoutBuilder(
                        builder: (_, box) => Center(
                            child: ConstrainedBox(
                                constraints:
                                    const BoxConstraints(maxWidth: 480),
                                child: moving && talking && p.parked == null && !p.testing
                                    ? Padding(
                                        padding: const EdgeInsets.fromLTRB(
                                            20, 12, 20, 14),
                                        child: view)
                                    : SingleChildScrollView(
                                        child: ConstrainedBox(
                                            constraints: BoxConstraints(
                                                minHeight: box.maxHeight),
                                            child: IntrinsicHeight(
                                                child: Padding(padding: const EdgeInsets.fromLTRB(24, 16, 24, 22), child: view)))))))))));
  }

  Widget chip(String text, {IconData? icon, Color? color}) => Center(
      child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          decoration: ShapeDecoration(
              color: z.accentSoft, shape: const StadiumBorder()),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(icon ?? Icons.circle,
                size: icon == null ? 9 : 16, color: color ?? z.accent),
            const SizedBox(width: 8),
            Flexible(
                child: Text(text,
                    style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: color ?? z.accent)))
          ])));

  Widget name(double size) => Text(who,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      textAlign: TextAlign.center,
      style: heading(context, size));

  String get under {
    final known = p.people.any((u) => u['extension'] == p.remote);
    if (known) return t('Extension {0}', [p.remote]);
    return p.remote.isEmpty || who == ltr(p.remote) ? '' : ltr(p.remote);
  }

  Widget number() => Text(under,
      textAlign: TextAlign.center,
      style: TextStyle(fontSize: 15, color: z.muted));

  Widget end({String label = 'End call'}) => FilledButton.icon(
      onPressed: p.hangup,
      style: FilledButton.styleFrom(
          backgroundColor: Zc.danger,
          foregroundColor: Colors.white,
          minimumSize: const Size(64, 62),
          textStyle: const TextStyle(
              fontFamily: 'Inter', fontSize: 17, fontWeight: FontWeight.w700)),
      icon: const Icon(Icons.call_end_rounded, size: 26),
      label: Text(t(label)));

  // ---- Ringing --------------------------------------------------------------

  Widget incoming() =>
      Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        chip(t('Incoming call'), icon: Icons.call_rounded),
        const Spacer(),
        Center(
            child: Rings(
                child: Face(who, size: 104, color: Zc.mint, ink: Zc.onMint))),
        const SizedBox(height: 24),
        name(34),
        const SizedBox(height: 6),
        number(),
        Warning(p.issue),
        const Spacer(),
        const SizedBox(height: 20),
        Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
          round('Decline', Icons.call_end_rounded, p.hangup,
              color: Zc.danger, ink: Colors.white, size: 80),
          round('Answer', Icons.call_rounded, p.answering ? null : p.answer,
              color: Zc.mint, ink: Zc.onMint, size: 80)
        ])
      ]);

  Widget round(String label, IconData icon, VoidCallback? press,
          {bool? on, Color? color, Color? ink, double size = 68}) =>
      SizedBox(
          width: size + 24,
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            MergeSemantics(
                child: Semantics(
                    toggled: on,
                    child: IconButton(
                        tooltip: t(label),
                        onPressed: press,
                        style: IconButton.styleFrom(
                            fixedSize: Size.square(size),
                            backgroundColor:
                                color ?? (on == true ? Zc.mint : z.surface),
                            disabledBackgroundColor: color ?? z.surface,
                            foregroundColor:
                                ink ?? (on == true ? Zc.onMint : z.text),
                            disabledForegroundColor:
                                z.muted.withValues(alpha: .55)),
                        icon: Icon(icon, size: size * .4)))),
            const SizedBox(height: 8),
            ExcludeSemantics(
                child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Text(t(label),
                        maxLines: 1,
                        style: TextStyle(
                            fontSize: size > 70 ? 15 : 13,
                            fontWeight: FontWeight.w500,
                            color: press == null ? z.muted : z.text))))
          ]));

  // ---- Talking --------------------------------------------------------------

  Widget call() {
    final asking = p.parked != null;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (asking)
        waiting(first, p.parkedSince)
      else
        chip(p.held ? t('On hold') : t(talking ? 'Connected' : p.phase),
            icon: p.held ? Icons.pause_rounded : null),
      const Spacer(),
      Center(child: Face(who, size: 96)),
      const SizedBox(height: 18),
      name(30),
      const SizedBox(height: 4),
      number(),
      const SizedBox(height: 10),
      if (talking)
        Text(p.elapsed,
            textAlign: TextAlign.center,
            style: TextStyle(
                fontSize: 40,
                height: 1.2,
                fontWeight: FontWeight.w500,
                fontFeatures: const [FontFeature.tabularFigures()],
                color: p.held ? z.muted : z.accent))
      else if (asking)
        Text(t(p.phase),
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 17, color: z.accent)),
      Warning(p.issue),
      const Spacer(),
      const SizedBox(height: 16),
      Wrap(
          alignment: WrapAlignment.center,
          spacing: 14,
          runSpacing: 18,
          children: [
            round(
                'Mute',
                p.muted ? Icons.mic_off_rounded : Icons.mic_none_rounded,
                talking ? p.mute : null,
                on: p.muted),
            round('Keypad', Icons.dialpad_rounded,
                talking ? () => setState(() => keys = true) : null),
            round('Speaker', Icons.volume_up_rounded, p.toggleSpeaker,
                on: p.speaker),
            if (!asking) ...[
              round(
                  p.held ? 'Resume' : 'Hold',
                  p.held ? Icons.play_arrow_rounded : Icons.pause_rounded,
                  talking ? p.hold : null,
                  on: p.held),
              round('Transfer', Icons.swap_horiz_rounded,
                  talking ? openTransfer : null)
            ]
          ]),
      const SizedBox(height: 24),
      if (asking) ...[
        FilledButton.icon(
            onPressed: talking && !p.transferring ? p.completeTransfer : null,
            icon: const Icon(Icons.swap_horiz_rounded),
            label: Text(
                t(p.transferring ? 'Transferring…' : 'Complete transfer'))),
        const SizedBox(height: 10),
        OutlinedButton(
            onPressed: p.transferring ? null : back,
            child: Text(t('Back to {0}', [first])))
      ] else
        end()
    ]);
  }

  void back() {
    moving = false;
    p.backToFirst();
  }

  Widget waiting(String name, DateTime? since) => Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
      decoration: BoxDecoration(
          color: z.surface, borderRadius: BorderRadius.circular(18)),
      child: Row(children: [
        Icon(Icons.pause_rounded, size: 20, color: z.warn),
        const SizedBox(width: 10),
        Expanded(
            child: Text(t('{0} is on hold', [name]),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                    fontSize: 14, fontWeight: FontWeight.w600))),
        if (since != null)
          Text(Phone.clock(since),
              style: TextStyle(
                  fontSize: 14,
                  color: z.muted,
                  fontFeatures: const [FontFeature.tabularFigures()]))
      ]));

  // ---- Tones ----------------------------------------------------------------

  Widget tones() {
    final m = MediaQuery.of(context);
    final height = m.size.height - m.padding.vertical - 38;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        Face(who),
        const SizedBox(width: 12),
        Expanded(
            child:
                Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(who,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style:
                  const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
          Text(p.elapsed,
              style: TextStyle(
                  fontSize: 13,
                  color: z.accent,
                  fontFeatures: const [FontFeature.tabularFigures()]))
        ])),
        const SizedBox(width: 8),
        OutlinedButton(
            onPressed: () => setState(() => keys = false),
            style: OutlinedButton.styleFrom(
                minimumSize: const Size(48, 44),
                padding: const EdgeInsets.symmetric(horizontal: 14),
                textStyle: const TextStyle(
                    fontFamily: 'Inter',
                    fontSize: 14,
                    fontWeight: FontWeight.w600)),
            child: MediaQuery.withClampedTextScaling(
                maxScaleFactor: 1.2, child: Text(t('Hide keypad'))))
      ]),
      const Spacer(),
      SizedBox(
          height: 48,
          child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(p.digits.isEmpty ? ' ' : p.digits,
                  textDirection: TextDirection.ltr,
                  style: heading(context, 38).copyWith(letterSpacing: 4)))),
      Text(
          t(p.digits.isEmpty
              ? 'Press a key to send a tone'
              : 'Tones sent to the call'),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 13, color: z.muted)),
      const Spacer(),
      Center(
          child: Pad(p.tone,
              plus: false,
              size: ((height - 290) / 4.48).clamp(50, 80).toDouble())),
      const Spacer(),
      const SizedBox(height: 14),
      end()
    ]);
  }

  // ---- Transfer -------------------------------------------------------------

  Widget transfer() {
    final text = search.text.trim(), q = text.toLowerCase();
    final digits = text.replaceAll(RegExp(r'[\s()-]'), '');
    final found = p.people
        .where((u) =>
            u['extension'] != p.remote &&
            '${u['name']} ${u['extension']}'.toLowerCase().contains(q))
        .toList();
    final typed = RegExp(r'^\+?[0-9]{3,20}$').hasMatch(digits) &&
        !found.any((u) => u['extension'] == digits);
    final target = chosen;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      waiting(who, p.connected),
      const SizedBox(height: 16),
      Text(t('Transfer to'), style: heading(context, 26)),
      const SizedBox(height: 12),
      TextField(
          controller: search,
          autocorrect: false,
          textInputAction: TextInputAction.search,
          decoration: InputDecoration(
              hintText: t('Name, extension or number'),
              prefixIcon: const Icon(Icons.search_rounded)),
          onChanged: (_) => setState(() => chosen = null)),
      Warning(p.issue),
      Expanded(
          child: ListView(
              padding: const EdgeInsets.symmetric(vertical: 8),
              keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
              children: [
            if (typed) option(digits, ltr(digits), '', null),
            for (final u in found)
              option(
                  '${u['extension']}',
                  '${u['name']}',
                  [
                    '${u['extension']}',
                    if (statusOf(p, u) case final s?) s.text
                  ].join(' · '),
                  statusOf(p, u)?.color),
            if (found.isEmpty && !typed)
              Padding(
                  padding: const EdgeInsets.all(28),
                  child: Text(t('No matching colleagues'),
                      textAlign: TextAlign.center,
                      style: TextStyle(color: z.muted)))
          ])),
      FilledButton.icon(
          onPressed: target == null || p.transferring
              ? null
              : () => p.transfer(target),
          icon: const Icon(Icons.swap_horiz_rounded),
          label: Text(t(p.transferring ? 'Transferring…' : 'Transfer now'))),
      const SizedBox(height: 10),
      OutlinedButton(
          onPressed: target == null || p.transferring
              ? null
              : () {
                  moving = false;
                  p.consult(target);
                },
          child: Text(
              target == null
                  ? t('Talk to them first')
                  : t('Talk to {0} first',
                      [ltr(p.nameOf(target).split(' ').first)]),
              maxLines: 1,
              overflow: TextOverflow.ellipsis)),
      TextButton(
          onPressed: p.transferring ? null : closeTransfer,
          child: Text(t('Cancel')))
    ]);
  }

  Widget option(String number, String name, String detail, Color? dot) {
    final on = chosen == number;
    return Semantics(
        selected: on,
        child: Material(
            color: on ? z.raised : Colors.transparent,
            borderRadius: BorderRadius.circular(16),
            child: InkWell(
                borderRadius: BorderRadius.circular(16),
                onTap: () {
                  FocusScope.of(context).unfocus();
                  setState(() => chosen = number);
                },
                child: Padding(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
                    child: Row(children: [
                      Face(name, dot: dot),
                      const SizedBox(width: 12),
                      Expanded(
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                            Text(name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                    fontSize: 16, fontWeight: FontWeight.w600)),
                            if (detail.isNotEmpty)
                              Text(detail,
                                  style:
                                      TextStyle(fontSize: 13, color: z.muted))
                          ])),
                      Icon(
                          on
                              ? Icons.check_circle_rounded
                              : Icons.radio_button_unchecked,
                          color: on ? z.accent : z.muted)
                    ])))));
  }

  // ---- Echo test ------------------------------------------------------------

  Widget test() =>
      Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        chip(t('Test call quality'), icon: Icons.graphic_eq_rounded),
        const Spacer(),
        Center(
            child: Rings(
                child: Container(
                    width: 104,
                    height: 104,
                    decoration: const BoxDecoration(
                        shape: BoxShape.circle, color: Zc.mint),
                    child: const Icon(Icons.mic_none_rounded,
                        size: 46, color: Zc.onMint)))),
        const SizedBox(height: 26),
        Text(
            t(talking
                ? 'Say a few words. You should hear yourself a moment later.'
                : 'Connecting to the echo line'),
            textAlign: TextAlign.center,
            style: heading(context, 22)),
        const SizedBox(height: 18),
        if (talking)
          Padding(
              padding: const EdgeInsets.symmetric(horizontal: 40),
              child: LinearProgressIndicator(
                  minHeight: 6,
                  borderRadius: BorderRadius.circular(3),
                  backgroundColor: z.raised,
                  color: z.accent,
                  value: (DateTime.now().difference(p.connected!).inSeconds /
                          Phone.testSeconds)
                      .clamp(0.0, 1.0))),
        const Spacer(),
        end(label: 'Stop test')
      ]);
}

/// Soft rings around the caller. Still when the phone asks for less motion.
class Rings extends StatefulWidget {
  final Widget child;
  const Rings({super.key, required this.child});
  @override
  State<Rings> createState() => _RingsState();
}

class _RingsState extends State<Rings> with SingleTickerProviderStateMixin {
  late final motion =
      AnimationController(vsync: this, duration: const Duration(seconds: 2));
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      motion.value = .5;
    } else if (!motion.isAnimating) {
      motion.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    motion.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SizedBox.square(
      dimension: 240,
      child: Stack(alignment: Alignment.center, children: [
        for (final (size, opacity) in [(236.0, .2), (190.0, .4), (144.0, .7)])
          AnimatedBuilder(
              animation: motion,
              builder: (_, __) => Transform.scale(
                  scale: .93 + .07 * motion.value,
                  child: Container(
                      width: size,
                      height: size,
                      decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          border: Border.all(
                              width: 2,
                              color: context.z.accent.withValues(
                                  alpha:
                                      opacity * (1 - .5 * motion.value))))))),
        widget.child
      ]));
}
