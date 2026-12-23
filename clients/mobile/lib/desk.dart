import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'phone.dart';
import 'prefs.dart';
import 'quality.dart';
import 'strings.dart';
import 'theme.dart';
import 'widgets.dart';

class Desk extends StatefulWidget {
  final Phone phone;
  const Desk(this.phone, {super.key});
  @override
  State<Desk> createState() => _DeskState();
}

class _DeskState extends State<Desk> {
  int tab = 0;
  String number = '';
  bool missed = false;
  final search = TextEditingController();
  QualitySample? shown;
  Phone get p => widget.phone;
  Zc get z => context.z;

  @override
  void dispose() {
    search.dispose();
    super.dispose();
  }

  void open(int i) {
    FocusScope.of(context).unfocus();
    if (i != tab && tab == 1) p.callsSeen();
    // A message about the last call belongs to the page it appeared on.
    if (i != tab && p.ready) p.issue = '';
    setState(() => tab = i);
    if (i == 1 || i == 2) p.refresh();
  }

  void press(String key) {
    if (p.ready) p.issue = '';
    if (number.length < 32) setState(() => number += key);
  }

  void erase({bool all = false}) => setState(
      () => number = all ? '' : number.substring(0, number.length - 1));

  Future<void> dial(String to) async {
    await p.dial(to);
    if (mounted && p.active != null) setState(() => number = '');
  }

  @override
  Widget build(BuildContext context) {
    final fresh = p.testResult;
    if (fresh != null && !identical(fresh, shown) && p.active == null) {
      shown = fresh;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) showTest(fresh, p.testScore);
      });
    }
    final titles = ['Keypad', 'Recents', 'Team', 'Me'];
    return Scaffold(
        body: SafeArea(
            bottom: false,
            child: Center(
                child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 560),
                    child: Column(children: [
                      Padding(
                          padding: const EdgeInsets.fromLTRB(20, 12, 20, 4),
                          child: ConstrainedBox(
                              constraints: const BoxConstraints(minHeight: 48),
                              child: Row(children: [
                                Expanded(
                                    child: tab == 0
                                        ? person()
                                        : Text(t(titles[tab]),
                                            style: heading(context, 29))),
                                const SizedBox(width: 10),
                                LinePill(p)
                              ]))),
                      if (p.notice.isNotEmpty || p.issue.isNotEmpty)
                        Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 20),
                            child: Column(children: [
                              Warning(p.notice, good: true),
                              Warning(p.issue)
                            ])),
                      Expanded(
                          child: switch (tab) {
                        0 => keypad(),
                        1 => recents(),
                        2 => team(),
                        _ => me()
                      })
                    ])))),
        bottomNavigationBar: MediaQuery.withClampedTextScaling(
            maxScaleFactor: 1.3,
            child: DecoratedBox(
                decoration: BoxDecoration(
                    border: Border(top: BorderSide(color: z.line))),
                child: NavigationBar(
                    selectedIndex: tab,
                    onDestinationSelected: open,
                    destinations: [
                      for (var i = 0; i < 4; i++)
                        NavigationDestination(
                            icon: Badge(
                                isLabelVisible: i == 1 && p.missedNew > 0,
                                backgroundColor: Zc.danger,
                                textColor: Colors.white,
                                label: Text(p.missedNew > 99
                                    ? '99+'
                                    : '${p.missedNew}'),
                                child: Icon(const [
                                  Icons.dialpad_rounded,
                                  Icons.schedule_rounded,
                                  Icons.people_outline_rounded,
                                  Icons.person_outline_rounded
                                ][i])),
                            label: t(titles[i]))
                    ]))));
  }

  Widget person() => MediaQuery.withClampedTextScaling(
      maxScaleFactor: 1.4,
      child: Row(children: [
        Face(p.name, color: Zc.mint, ink: Zc.onMint),
        const SizedBox(width: 12),
        Expanded(
            child:
                Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(p.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style:
                  const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
          Text(t('Extension {0}', [p.extension]),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 13, color: z.muted))
        ]))
      ]));

  // ---- Keypad ---------------------------------------------------------------

  Widget keypad() {
    final setUp = p.android &&
        (!p.background ||
            !p.notifications ||
            !p.microphone ||
            !p.fullScreen ||
            !p.battery);
    final match = p.people.where((u) => u['extension'] == number).firstOrNull;
    return LayoutBuilder(builder: (_, box) {
      final size = ((box.maxHeight - (setUp ? 236 : 188)) / 4.48)
          .clamp(50.0, 80.0)
          .toDouble();
      return SingleChildScrollView(
          child: ConstrainedBox(
              constraints: BoxConstraints(minHeight: box.maxHeight),
              child: Column(
                  mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                  children: [
                    if (setUp)
                      TextButton.icon(
                          onPressed: () => open(3),
                          icon: const Icon(Icons.notifications_active_outlined,
                              size: 18),
                          label: Text(t(!p.background
                              ? 'Set up ringing when the app is closed'
                              : 'Review call permissions'))),
                    Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 24),
                        child: Column(children: [
                          SizedBox(
                              height: 50,
                              child: FittedBox(
                                  fit: BoxFit.scaleDown,
                                  child: Text(
                                      number.isEmpty
                                          ? t('Enter a number')
                                          : number,
                                      textDirection: number.isEmpty
                                          ? null
                                          : TextDirection.ltr,
                                      style: number.isEmpty
                                          ? TextStyle(
                                              fontSize: 19, color: z.muted)
                                          : heading(context, 42).copyWith(
                                              letterSpacing: .5,
                                              fontWeight: FontWeight.w600)))),
                          SizedBox(
                              height: 34,
                              child: match == null
                                  ? null
                                  : FittedBox(
                                      fit: BoxFit.scaleDown,
                                      child: Container(
                                          padding: const EdgeInsetsDirectional
                                              .fromSTEB(4, 3, 13, 3),
                                          decoration: ShapeDecoration(
                                              color: z.surface,
                                              shape: const StadiumBorder()),
                                          child: Row(children: [
                                            Face('${match['name']}', size: 26),
                                            const SizedBox(width: 8),
                                            Text('${match['name']}',
                                                style: const TextStyle(
                                                    fontSize: 14,
                                                    fontWeight:
                                                        FontWeight.w600))
                                          ]))))
                        ])),
                    Pad(press, size: size),
                    Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                      const SizedBox(width: 76),
                      FilledButton.icon(
                          onPressed: p.ready && !p.busy && number.isNotEmpty
                              ? () => dial(number)
                              : null,
                          style: FilledButton.styleFrom(
                              minimumSize: const Size(140, 64),
                              textStyle: const TextStyle(
                                  fontFamily: 'Inter',
                                  fontSize: 18,
                                  fontWeight: FontWeight.w700)),
                          icon: const Icon(Icons.call_rounded, size: 24),
                          label: MediaQuery.withClampedTextScaling(
                              maxScaleFactor: 1.2, child: Text(t('Call')))),
                      SizedBox(
                          width: 76,
                          child: number.isEmpty
                              ? null
                              : Center(
                                  child: Tooltip(
                                      message: t('Delete digit'),
                                      triggerMode: TooltipTriggerMode.manual,
                                      child: InkResponse(
                                          radius: 28,
                                          onTap: erase,
                                          onLongPress: () {
                                            HapticFeedback.mediumImpact();
                                            erase(all: true);
                                          },
                                          child: SizedBox.square(
                                              dimension: 52,
                                              child: Icon(
                                                  Icons.backspace_outlined,
                                                  color: z.muted))))))
                    ])
                  ])));
    });
  }

  // ---- Lists ----------------------------------------------------------------

  Widget label(String text) => Padding(
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 4),
      child: Semantics(
          header: true,
          child: Text(text,
              style: TextStyle(
                  fontSize: 13, fontWeight: FontWeight.w600, color: z.muted))));

  Widget empty(IconData icon, String title, String text) => Padding(
      padding: const EdgeInsets.fromLTRB(40, 72, 40, 24),
      child: Column(children: [
        Icon(icon, size: 40, color: z.muted),
        const SizedBox(height: 14),
        Text(t(title),
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
        const SizedBox(height: 6),
        Text(t(text),
            textAlign: TextAlign.center,
            style: TextStyle(color: z.muted, height: 1.45))
      ]));

  Widget line(
      {required Widget face,
      required String name,
      required String detail,
      required String number,
      String trailing = '',
      Color? color,
      VoidCallback? tap}) {
    final can = p.ready && !p.busy && number.isNotEmpty;
    final call = can ? () => dial(number) : null;
    return InkWell(
        onTap: tap ?? call,
        child: Padding(
            padding: const EdgeInsetsDirectional.fromSTEB(20, 9, 14, 9),
            child: Row(children: [
              face,
              const SizedBox(width: 12),
              Expanded(
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                    Text(name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                            color: color ?? z.text)),
                    const SizedBox(height: 2),
                    Text(detail,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 13, color: z.muted))
                  ])),
              if (trailing.isNotEmpty)
                Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Text(trailing,
                        style: TextStyle(fontSize: 13, color: z.muted))),
              IconButton(
                  tooltip: t('Call {0}', [name]),
                  onPressed: call,
                  style: IconButton.styleFrom(
                      backgroundColor: z.surface,
                      disabledBackgroundColor: z.surface,
                      foregroundColor: z.accent,
                      disabledForegroundColor: z.muted,
                      fixedSize: const Size.square(46)),
                  icon: const Icon(Icons.call_rounded, size: 20))
            ])));
  }

  Widget list(List<Widget> children) => RefreshIndicator(
      onRefresh: p.refresh,
      child: ListView.builder(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.only(bottom: 20),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          itemCount: children.length,
          itemBuilder: (_, i) => children[i]));

  Widget trouble() => p.dataIssue.isEmpty
      ? const SizedBox.shrink()
      : Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          child: Warning(p.dataIssue));

  // ---- Recents --------------------------------------------------------------

  Widget recents() {
    final groups = groupCalls(p.recent, missed: missed);
    final now = DateTime.now();
    String? day;
    final rows = <Widget>[];
    for (final g in groups) {
      final name = dayName(g.at, now);
      if (name != day) rows.add(label(day = name));
      final bad = g.status == 'missed';
      final title = g.name.isEmpty
          ? g.number.isEmpty
              ? t('Unknown caller')
              : ltr(g.number)
          : g.name;
      rows.add(line(
          face: Face(title,
              color: bad ? z.missedSoft : null, ink: bad ? z.missed : null),
          name: title,
          color: bad ? z.missed : null,
          detail: g.detail,
          number: g.number,
          trailing: '${g.at.hour.toString().padLeft(2, '0')}:'
              '${g.at.minute.toString().padLeft(2, '0')}'));
    }
    return Column(children: [
      Padding(
          padding: const EdgeInsets.fromLTRB(20, 10, 20, 0),
          child: Container(
              padding: const EdgeInsets.all(4),
              decoration: ShapeDecoration(
                  color: z.surface, shape: const StadiumBorder()),
              child: Row(children: [
                for (final v in [false, true])
                  Expanded(
                      child: Semantics(
                          selected: missed == v,
                          button: true,
                          child: Material(
                              color:
                                  missed == v ? z.raised : Colors.transparent,
                              shape: const StadiumBorder(),
                              child: InkWell(
                                  customBorder: const StadiumBorder(),
                                  onTap: () => setState(() => missed = v),
                                  child: Container(
                                      constraints:
                                          const BoxConstraints(minHeight: 44),
                                      alignment: Alignment.center,
                                      child: Text(t(v ? 'Missed' : 'All calls'),
                                          style: TextStyle(
                                              fontSize: 14,
                                              fontWeight: FontWeight.w600,
                                              color: missed == v
                                                  ? z.text
                                                  : z.muted)))))))
              ]))),
      trouble(),
      Expanded(
          child: list(rows.isNotEmpty
              ? rows
              : [
                  missed
                      ? empty(Icons.task_alt_rounded, 'No missed calls',
                          'You are all caught up.')
                      : empty(Icons.schedule_rounded, 'No calls yet',
                          'Calls you make and receive show here.')
                ]))
    ]);
  }

  // ---- Team -----------------------------------------------------------------

  Widget team() {
    final q = search.text.trim().toLowerCase();
    final found = p.people
        .where((u) => '${u['name']} ${u['label'] ?? ''} ${u['extension']}'
            .toLowerCase()
            .contains(q))
        .toList()
      ..sort((a, b) =>
          '${a['name']}'.toLowerCase().compareTo('${b['name']}'.toLowerCase()));
    final stars = q.isNotEmpty
        ? const <Json>[]
        : p.people.where((u) => p.isFavorite('${u['extension']}')).toList();
    return Column(children: [
      Padding(
          padding: const EdgeInsets.fromLTRB(20, 10, 20, 4),
          child: TextField(
              controller: search,
              autocorrect: false,
              textInputAction: TextInputAction.search,
              decoration: InputDecoration(
                  hintText: t('Search name or extension'),
                  prefixIcon: const Icon(Icons.search_rounded),
                  suffixIcon: q.isEmpty
                      ? null
                      : IconButton(
                          tooltip: MaterialLocalizations.of(context)
                              .clearButtonTooltip,
                          onPressed: () => setState(search.clear),
                          icon: const Icon(Icons.close_rounded))),
              onChanged: (_) => setState(() {}))),
      trouble(),
      Expanded(
          child: list([
        if (stars.isNotEmpty) ...[
          label(t('Favourites')),
          SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Row(children: [
                for (final u in stars)
                  Semantics(
                      button: true,
                      label: t('Call {0}', [u['name']]),
                      excludeSemantics: true,
                      child: InkWell(
                          borderRadius: BorderRadius.circular(18),
                          onTap: p.ready && !p.busy
                              ? () => dial('${u['extension']}')
                              : null,
                          onLongPress: () => card(u),
                          child: Container(
                              width: 84,
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Column(children: [
                                Face('${u['name']}',
                                    size: 58, dot: statusOf(p, u)?.color),
                                const SizedBox(height: 7),
                                MediaQuery.withClampedTextScaling(
                                    maxScaleFactor: 1.3,
                                    child: Text('${u['name']}'.split(' ').first,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                            fontSize: 13,
                                            fontWeight: FontWeight.w500)))
                              ]))))
              ])),
        ],
        if (found.isNotEmpty) label(t('Everyone')),
        for (final u in found)
          line(
              face: Face('${u['name']}', dot: statusOf(p, u)?.color),
              name: '${u['name']}',
              detail: [
                '${u['extension']}',
                if (statusOf(p, u) case final s?) s.text
              ].join(' · '),
              number: '${u['extension']}',
              tap: () => card(u)),
        if (found.isEmpty)
          q.isEmpty
              ? empty(Icons.people_outline_rounded, 'No colleagues yet',
                  'People with an extension in your company show here.')
              : empty(Icons.search_off_rounded, 'No matching colleagues',
                  'Check the spelling or try the extension.')
      ]))
    ]);
  }

  /// A colleague: status, call and favourite.
  void card(Json person) {
    FocusScope.of(context).unfocus();
    final ext = '${person['extension']}';
    showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        builder: (sheet) => ListenableBuilder(
            listenable: p,
            builder: (_, __) {
              final s = statusOf(p, person), star = p.isFavorite(ext);
              return SafeArea(
                  child: Padding(
                      padding: const EdgeInsets.fromLTRB(24, 0, 24, 16),
                      child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Center(child: Face('${person['name']}', size: 76)),
                            const SizedBox(height: 14),
                            Text('${person['name']}',
                                textAlign: TextAlign.center,
                                style: heading(context, 23)),
                            const SizedBox(height: 4),
                            Text(
                                [
                                  t('Extension {0}', [ext]),
                                  if (s != null) s.text
                                ].join(' · '),
                                textAlign: TextAlign.center,
                                style: TextStyle(color: z.muted)),
                            const SizedBox(height: 20),
                            FilledButton.icon(
                                onPressed: p.ready && !p.busy
                                    ? () {
                                        Navigator.pop(sheet);
                                        dial(ext);
                                      }
                                    : null,
                                icon: const Icon(Icons.call_rounded, size: 21),
                                label: Text(t('Call'))),
                            const SizedBox(height: 10),
                            OutlinedButton.icon(
                                onPressed: () => p.toggleFavorite(person),
                                icon: Icon(
                                    star
                                        ? Icons.star_rounded
                                        : Icons.star_outline_rounded,
                                    size: 22,
                                    color: star ? z.warn : null),
                                label: Text(t(star
                                    ? 'Remove from favourites'
                                    : 'Add to favourites')))
                          ])));
            }));
  }

  // ---- Me -------------------------------------------------------------------

  Widget tile(IconData icon, String title, String text, VoidCallback? tap,
          {Color? color, Widget? trailing}) =>
      ListTile(
          minTileHeight: 62,
          contentPadding: const EdgeInsets.symmetric(horizontal: 16),
          leading: Icon(icon, color: color ?? z.muted, size: 23),
          title: Text(t(title),
              style:
                  const TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
          subtitle: Text(text,
              style: TextStyle(fontSize: 13, height: 1.4, color: z.muted)),
          trailing: trailing ??
              (tap == null
                  ? null
                  : Icon(Icons.chevron_right_rounded, color: z.muted)),
          onTap: tap);

  Widget block(List<Widget> rows) => Material(
      color: z.surface,
      borderRadius: BorderRadius.circular(20),
      clipBehavior: Clip.antiAlias,
      child: Column(children: [
        for (var i = 0; i < rows.length; i++) ...[
          if (i > 0) const Divider(indent: 16, endIndent: 16),
          rows[i]
        ]
      ]));

  static const toneNames = {
    'zen': 'Zen chime',
    'classic': 'Classic ring',
    'soft': 'Soft bells',
    'silent': 'Silent, vibrate only'
  };
  static const themeNames = {
    'system': 'Follow the phone',
    'light': 'Light',
    'dark': 'Dark'
  };

  Widget me() {
    // Large text and small phones need the button on its own line.
    final tight = MediaQuery.textScalerOf(context).scale(10) > 12 ||
        MediaQuery.sizeOf(context).width < 360;
    final reconnect = OutlinedButton(
        onPressed: p.registering ? null : p.register,
        style: OutlinedButton.styleFrom(
            minimumSize: const Size(64, 44),
            padding: const EdgeInsets.symmetric(horizontal: 16),
            textStyle: const TextStyle(
                fontFamily: 'Inter',
                fontSize: 14,
                fontWeight: FontWeight.w600)),
        child: Text(t('Reconnect')));
    return ListView(
        padding: const EdgeInsets.fromLTRB(20, 10, 20, 28),
        children: [
          Row(children: [
            Face(p.name, size: 62, color: Zc.mint, ink: Zc.onMint),
            const SizedBox(width: 14),
            Expanded(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                  Text(p.name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: heading(context, 20)),
                  const SizedBox(height: 4),
                  Text('${t('Extension {0}', [p.extension])} · ${p.company}',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 14, color: z.muted))
                ]))
          ]),
          const SizedBox(height: 18),
          Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                  color: z.surface, borderRadius: BorderRadius.circular(20)),
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(children: [
                      Container(
                          width: 40,
                          height: 40,
                          decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: p.ready ? z.accentSoft : z.raised),
                          child: Icon(
                              p.ready
                                  ? Icons.check_rounded
                                  : Icons.cloud_off_rounded,
                              size: 21,
                              color: p.ready ? z.accent : z.warn)),
                      const SizedBox(width: 12),
                      Expanded(
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                            Text(
                                t(p.ready
                                    ? 'Line is ready'
                                    : p.line == 'Connecting'
                                        ? 'Connecting'
                                        : 'Line is offline'),
                                style: const TextStyle(
                                    fontSize: 15, fontWeight: FontWeight.w600)),
                            Text(Uri.parse(server).host,
                                style: TextStyle(fontSize: 13, color: z.muted))
                          ])),
                      if (!tight) reconnect
                    ]),
                    if (tight)
                      Padding(
                          padding: const EdgeInsets.only(top: 12),
                          child: reconnect)
                  ])),
          const SizedBox(height: 14),
          block([
            if (p.android)
              SwitchListTile.adaptive(
                  contentPadding: const EdgeInsets.symmetric(horizontal: 16),
                  secondary: Icon(Icons.notifications_active_outlined,
                      size: 23, color: p.background ? z.accent : z.muted),
                  title: Text(t('Ring when the app is closed'),
                      style: const TextStyle(
                          fontSize: 15, fontWeight: FontWeight.w600)),
                  subtitle: Text(
                      t(p.background
                          ? 'Calls reach you on the lock screen. Uses '
                              'battery and data.'
                          : 'Receive calls after leaving the app.'),
                      style: TextStyle(fontSize: 13, color: z.muted)),
                  value: p.background,
                  onChanged: p.changing ? null : p.backgroundCalls)
            else
              tile(Icons.notifications_none_rounded, 'Incoming calls',
                  t('Keep ZenConnect open to receive calls on iPhone.'), null),
            if (p.setupIssue.isNotEmpty)
              Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Warning(p.setupIssue)),
            if (p.android && (p.background || p.setupIssue.isNotEmpty)) ...[
              tile(
                  Icons.settings_outlined,
                  'Phone permissions',
                  t(!p.notifications
                      ? 'Allow incoming call notifications'
                      : !p.microphone
                          ? 'Allow microphone access'
                          : 'Notifications and microphone allowed'),
                  () => p.openSettings('app'),
                  color: p.notifications && p.microphone ? z.accent : z.missed),
              tile(
                  Icons.phonelink_lock,
                  'Lock screen',
                  t(p.fullScreen
                      ? 'Full-screen calls allowed'
                      : 'Allow full-screen alerts to wake the phone'),
                  () => p.openSettings('full'),
                  color: p.fullScreen ? z.accent : z.warn),
              tile(
                  Icons.battery_saver_outlined,
                  'Calls while idle',
                  t(p.battery
                      ? 'Battery optimization is off'
                      : 'Allow unrestricted battery use for calls during '
                          'deep sleep.'),
                  () => p.openSettings(p.battery ? 'app' : 'battery'),
                  color: p.battery ? z.accent : z.warn)
            ],
            // Android rings with the phone's own ringtone.
            if (!p.android)
              tile(Icons.music_note_outlined, 'Ringtone',
                  t(toneNames[prefs.tone]!), pickTone),
            tile(Icons.language_rounded, 'Language',
                prefs.arabic ? 'العربية' : 'English', pickLanguage),
            tile(Icons.brightness_6_outlined, 'Appearance',
                t(themeNames[prefs.theme]!), pickTheme),
            tile(
                Icons.graphic_eq_rounded,
                'Test call quality',
                p.testResult == null
                    ? t('Check the microphone, speaker and network')
                    : t('Last result: {0}', [t(scoreWords(p.testScore))]),
                p.ready && !p.busy ? p.testCall : null)
          ]),
          const SizedBox(height: 14),
          block([
            ListTile(
                minTileHeight: 56,
                contentPadding: const EdgeInsets.symmetric(horizontal: 16),
                leading: Icon(Icons.logout_rounded, color: z.missed),
                title: Text(t('Sign out'),
                    style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: z.missed)),
                onTap: signOut)
          ]),
          const SizedBox(height: 16),
          Text('ZenConnect · ${t('Version {0}', [appVersion])}',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: z.muted))
        ]);
  }

  void showTest(QualitySample s, double score) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (sheet) => SafeArea(
          child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(24, 0, 24, 16),
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(t('Call quality: {0}', [t(scoreWords(score))]),
                        textAlign: TextAlign.center,
                        style: heading(context, 23)),
                    const SizedBox(height: 18),
                    for (final (name, value) in [
                      ('Delay', t('{0} ms', [s.rttMs.round()])),
                      ('Unevenness', t('{0} ms', [s.jitterMs.round()])),
                      ('Lost sound', '${s.lossPct.toStringAsFixed(1)}%')
                    ])
                      Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Row(children: [
                            Expanded(
                                child: Text(t(name),
                                    style: TextStyle(color: z.muted))),
                            Text(value,
                                style: const TextStyle(
                                    fontWeight: FontWeight.w600))
                          ])),
                    const SizedBox(height: 8),
                    Text(
                        t('Estimated from your network. It does not check how '
                            'loud or clear your voice is.'),
                        style: TextStyle(
                            fontSize: 13, height: 1.45, color: z.muted)),
                    const SizedBox(height: 18),
                    FilledButton(
                        onPressed: () => Navigator.pop(sheet),
                        child: Text(t('Done')))
                  ]))));

  Future<void> signOut() async {
    final yes = await showDialog<bool>(
        context: context,
        builder: (box) => AlertDialog(
                title: Text(t('Sign out of this phone?'),
                    style: heading(context, 20)),
                content: Text(
                    t('You will not receive calls here until you set up the '
                        'app again.'),
                    style: TextStyle(color: z.muted, height: 1.45)),
                actions: [
                  TextButton(
                      onPressed: () => Navigator.pop(box, false),
                      child: Text(t('Cancel'))),
                  TextButton(
                      style: TextButton.styleFrom(foregroundColor: z.missed),
                      onPressed: () => Navigator.pop(box, true),
                      child: Text(t('Sign out')))
                ]));
    if (yes == true) await p.logout();
  }

  void pickTone() => choose(
          'Ringtone',
          {for (final e in toneNames.entries) e.key: t(e.value)},
          () => prefs.tone, (v) {
        prefs.set(tone: v);
        p.ring(v != 'silent', v);
      }).whenComplete(() => p.ring(false));
  void pickTheme() => choose(
      'Appearance',
      {for (final e in themeNames.entries) e.key: t(e.value)},
      () => prefs.theme,
      (v) => prefs.set(theme: v));
  void pickLanguage() => choose(
      'Language',
      const {'en': 'English', 'ar': 'العربية'},
      () => prefs.language,
      (v) => prefs.set(lang: v));

  Future<void> choose(String title, Map<String, String> options,
          String Function() value, ValueChanged<String> pick) =>
      showModalBottomSheet<void>(
          context: context,
          builder: (_) => ListenableBuilder(
              listenable: prefs,
              builder: (context, __) => SafeArea(
                      child: SingleChildScrollView(
                          child:
                              Column(mainAxisSize: MainAxisSize.min, children: [
                    Text(t(title), style: heading(context, 20)),
                    const SizedBox(height: 8),
                    for (final e in options.entries)
                      ListTile(
                          minTileHeight: 56,
                          selected: value() == e.key,
                          selectedColor: context.z.accent,
                          contentPadding:
                              const EdgeInsets.symmetric(horizontal: 24),
                          title: Text(e.value,
                              style:
                                  const TextStyle(fontWeight: FontWeight.w600)),
                          trailing: value() == e.key
                              ? const Icon(Icons.check_rounded)
                              : null,
                          onTap: () => pick(e.key)),
                    const SizedBox(height: 8)
                  ])))));
}

/// One line in Recents. Missed calls in a row from one person share a line.
class CallGroup {
  final String status, direction, name, number;
  final DateTime at;
  final int seconds;
  int count = 1;
  CallGroup(this.status, this.direction, this.name, this.number, this.at,
      this.seconds);
  String get detail {
    if (status == 'missed') {
      return count > 1 ? t('Missed · {0} calls', [count]) : t('Missed call');
    }
    final way = t(direction == 'incoming' ? 'Incoming' : 'Outgoing');
    final result = switch (status) {
      'answered' => seconds > 0 ? talkTime(seconds) : '',
      'answered_elsewhere' => t('answered by a colleague'),
      'busy' => t('busy'),
      'failed' => t('not connected'),
      'no_answer' => t('no answer'),
      _ => ''
    };
    return result.isEmpty ? way : '$way · $result';
  }
}

List<CallGroup> groupCalls(List<Json> calls, {bool missed = false}) {
  final out = <CallGroup>[];
  for (final c in calls) {
    final status = '${c['status']}';
    if (missed && status != 'missed') continue;
    final at = DateTime.tryParse('${c['started_at']}')?.toLocal();
    if (at == null) continue;
    final who = (c['party'] as Map?) ?? const {};
    final number = '${who['extension'] ?? who['number'] ?? ''}';
    final last = out.lastOrNull;
    if (status == 'missed' &&
        last != null &&
        last.status == 'missed' &&
        number.isNotEmpty &&
        last.number == number &&
        DateUtils.isSameDay(last.at, at)) {
      last.count++;
      continue;
    }
    out.add(CallGroup(status, '${c['direction']}', '${who['name'] ?? ''}',
        number, at, (c['talk_seconds'] as num?)?.toInt() ?? 0));
  }
  return out;
}
