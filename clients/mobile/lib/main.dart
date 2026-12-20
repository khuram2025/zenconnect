import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart' hide Phone;
import 'phone.dart';

const ink = Color(0xff102742),
    blue = Color(0xff1756cc),
    mint = Color(0xff62efd4),
    paper = Color(0xfff4f7fb),
    sub = Color(0xff53687f),
    green = Color(0xff007c65),
    red = Color(0xffbf3044);
const gap = SizedBox(height: 16);
TextStyle title(double size, [Color color = ink]) => TextStyle(
    fontSize: size,
    fontWeight: FontWeight.w700,
    letterSpacing: -.55,
    color: color);
void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(ZenApp(phone: Phone()..init()));
}

class ZenApp extends StatelessWidget {
  final Phone phone;
  const ZenApp({super.key, required this.phone});
  @override
  Widget build(BuildContext context) => MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'ZenConnect',
      theme: ThemeData(
          useMaterial3: true,
          scaffoldBackgroundColor: paper,
          colorScheme: ColorScheme.fromSeed(
              seedColor: blue, primary: blue, surface: Colors.white),
          inputDecorationTheme: InputDecorationTheme(
              filled: true,
              fillColor: Colors.white,
              border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(16),
                  borderSide: const BorderSide(color: Color(0xffd9e1ee))),
              enabledBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(16),
                  borderSide: const BorderSide(color: Color(0xffd9e1ee)))),
          filledButtonTheme: FilledButtonThemeData(
              style: FilledButton.styleFrom(
                  minimumSize: const Size(64, 54),
                  shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(16)),
                  textStyle: const TextStyle(
                      fontSize: 16, fontWeight: FontWeight.w600)))),
      home: ListenableBuilder(
          listenable: phone,
          builder: (_, __) => phone.loading
              ? const Scaffold(body: Center(child: CircularProgressIndicator()))
              : !phone.loggedIn
                  ? Access(phone)
                  : phone.active != null
                      ? Live(phone)
                      : Desk(phone)));
}

Widget brand() => Row(children: [
      Container(
          decoration: BoxDecoration(
              color: mint, borderRadius: BorderRadius.circular(13)),
          padding: const EdgeInsets.all(9),
          child: const Icon(Icons.graphic_eq_rounded, color: ink, size: 26)),
      const SizedBox(width: 12),
      Text('ZenConnect', style: title(23, Colors.white))
    ]);
Widget warning(String text) => text.isEmpty
    ? const SizedBox.shrink()
    : Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Text(text,
            style: const TextStyle(color: red, fontWeight: FontWeight.w500)));

class Scan extends StatefulWidget {
  const Scan({super.key});
  @override
  State<Scan> createState() => _ScanState();
}

class _ScanState extends State<Scan> {
  final controller = MobileScannerController(
      formats: [BarcodeFormat.qrCode],
      detectionSpeed: DetectionSpeed.noDuplicates);
  bool done = false;
  String error = '';
  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
      backgroundColor: ink,
      appBar: AppBar(
          title: const Text('Scan setup code'),
          foregroundColor: Colors.white,
          backgroundColor: ink),
      body: SafeArea(
          child: Column(children: [
        Expanded(
            child: Stack(alignment: Alignment.center, children: [
          MobileScanner(
              controller: controller,
              errorBuilder: (_, __, ___) => const Center(
                  child: Padding(
                      padding: EdgeInsets.all(24),
                      child: Text(
                          'Allow camera access in Settings or use the setup code instead.',
                          style: TextStyle(color: Colors.white)))),
              onDetect: (result) {
                if (done || !mounted) return;
                final code =
                    parseSetup(result.barcodes.firstOrNull?.rawValue ?? '');
                if (code == null) {
                  setState(() =>
                      error = 'Use a ZenConnect QR code from zcc.zentryc.com.');
                  return;
                }
                done = true;
                Navigator.pop(context, code);
              }),
          IgnorePointer(
              child: Container(
                  width: 244,
                  height: 244,
                  decoration: BoxDecoration(
                      border: Border.all(width: 3, color: mint),
                      borderRadius: BorderRadius.circular(27))))
        ])),
        Padding(
            padding: const EdgeInsets.all(24),
            child: Text(
                error.isEmpty
                    ? 'Fit your one-time setup code inside the frame.'
                    : error,
                style: const TextStyle(color: Colors.white, fontSize: 16),
                textAlign: TextAlign.center))
      ])));
}

class Access extends StatefulWidget {
  final Phone phone;
  const Access(this.phone, {super.key});
  @override
  State<Access> createState() => _AccessState();
}

class _AccessState extends State<Access> {
  final id = TextEditingController(),
      pw = TextEditingController(),
      company = TextEditingController(),
      otp = TextEditingController(),
      setup = TextEditingController();
  int mode = 0;
  bool reveal = false, sent = false;
  String error = '';
  void change(int value) {
    setState(() {
      mode = value;
      error = '';
      sent = false;
      widget.phone.issue = '';
    });
  }

  @override
  void dispose() {
    for (final c in [id, pw, company, otp, setup]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> run() async {
    final phone = widget.phone;
    FocusScope.of(context).unfocus();
    setState(() {
      error = '';
      phone.issue = '';
    });
    if (mode == 0) {
      final value = await Navigator.push<String>(
          context, MaterialPageRoute(builder: (_) => const Scan()));
      if (value != null && mounted) {
        await phone.login({'code': value}, via: 'qr');
      }
    } else if (mode == 1) {
      final value = parseSetup(setup.text, qr: false);
      if (value == null) {
        setState(
            () => error = 'Enter the 12 characters shown below the QR code.');
        return;
      }
      await phone.login({'code': value}, via: 'code');
    } else if (mode == 2) {
      if (id.text.trim().isEmpty || pw.text.isEmpty) {
        setState(() => error = 'Enter your sign-in details.');
        return;
      }
      await phone.login({
        id.text.contains('@') ? 'email' : 'extension': id.text.trim(),
        'password': pw.text,
        if (company.text.trim().isNotEmpty) 'tenant': company.text.trim(),
        if (otp.text.trim().isNotEmpty) 'code': otp.text.trim()
      });
    } else {
      if (!id.text.contains('@')) {
        setState(() => error = 'Enter your work email.');
        return;
      }
      try {
        await phone.api
            .fetch('/auth/forgot-password', {'email': id.text.trim()});
        if (mounted) setState(() => sent = true);
      } catch (e) {
        if (mounted) setState(() => error = userError(e));
      }
    }
  }

  Widget input(String label, TextEditingController ctrl, IconData icon,
          {bool password = false, TextInputType? type}) =>
      Padding(
          padding: const EdgeInsets.only(bottom: 12),
          child: TextField(
              controller: ctrl,
              keyboardType: type,
              autocorrect: false,
              enableSuggestions: false,
              obscureText: password && !reveal,
              onSubmitted: (_) => run(),
              decoration: InputDecoration(
                  labelText: label,
                  prefixIcon: Icon(icon),
                  suffixIcon: password
                      ? IconButton(
                          onPressed: () => setState(() => reveal = !reveal),
                          icon: Icon(reveal
                              ? Icons.visibility_off_outlined
                              : Icons.visibility_outlined))
                      : null)));
  @override
  Widget build(BuildContext context) {
    final p = widget.phone;
    return Scaffold(
        backgroundColor: ink,
        body: SafeArea(
            bottom: false,
            child: LayoutBuilder(
                builder: (_, box) => SingleChildScrollView(
                    child: ConstrainedBox(
                        constraints: BoxConstraints(minHeight: box.maxHeight),
                        child: IntrinsicHeight(
                            child: Column(children: [
                          Container(
                              width: double.infinity,
                              decoration: const BoxDecoration(
                                  gradient: LinearGradient(
                                      colors: [ink, Color(0xff133765)],
                                      begin: Alignment.topLeft,
                                      end: Alignment.bottomRight)),
                              padding:
                                  const EdgeInsets.fromLTRB(26, 24, 26, 32),
                              child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    brand(),
                                    SizedBox(height: mode == 0 ? 50 : 25),
                                    Text(
                                        [
                                          'Your work phone.\nReady in a scan.',
                                          'Enter setup code',
                                          'Welcome back',
                                          'Reset password'
                                        ][mode],
                                        style: title(
                                            mode == 0 ? 35 : 30, Colors.white)),
                                    const SizedBox(height: 12),
                                    const Row(children: [
                                      Icon(Icons.lock_outline,
                                          size: 16, color: mint),
                                      SizedBox(width: 6),
                                      Text('zcc.zentryc.com',
                                          style:
                                              TextStyle(color: Colors.white70))
                                    ])
                                  ])),
                          Expanded(
                              child: Container(
                                  width: double.infinity,
                                  decoration: const BoxDecoration(
                                      color: paper,
                                      borderRadius: BorderRadius.vertical(
                                          top: Radius.circular(30))),
                                  padding:
                                      const EdgeInsets.fromLTRB(24, 28, 24, 30),
                                  child: Center(
                                      child: ConstrainedBox(
                                          constraints: const BoxConstraints(
                                              maxWidth: 460),
                                          child: Column(
                                              mainAxisSize: MainAxisSize.min,
                                              crossAxisAlignment:
                                                  CrossAxisAlignment.stretch,
                                              children: [
                                                if (mode == 0) ...[
                                                  Center(
                                                      child: Container(
                                                          padding:
                                                              const EdgeInsets
                                                                  .all(22),
                                                          decoration: BoxDecoration(
                                                              color: const Color(
                                                                  0xffdfebff),
                                                              borderRadius:
                                                                  BorderRadius
                                                                      .circular(
                                                                          29)),
                                                          child: const Icon(
                                                              Icons
                                                                  .qr_code_scanner_rounded,
                                                              size: 72,
                                                              color: blue))),
                                                  gap,
                                                  Text('Link your extension',
                                                      style: title(23),
                                                      textAlign:
                                                          TextAlign.center),
                                                  const SizedBox(height: 8),
                                                  const Text(
                                                      'Open your account on the web and generate a mobile setup code, or ask your administrator for one.',
                                                      textAlign:
                                                          TextAlign.center,
                                                      style: TextStyle(
                                                          color: sub,
                                                          fontSize: 15,
                                                          height: 1.5)),
                                                  gap
                                                ],
                                                if (mode == 1)
                                                  input(
                                                      '12-character setup code',
                                                      setup,
                                                      Icons.pin_outlined),
                                                if (mode == 2) ...[
                                                  input(
                                                      'Extension or work email',
                                                      id,
                                                      Icons.person_outline),
                                                  input(
                                                      'Company code (if needed)',
                                                      company,
                                                      Icons.business_outlined),
                                                  input('Password', pw,
                                                      Icons.lock_outline,
                                                      password: true),
                                                  input(
                                                      'Authenticator code (if enabled)',
                                                      otp,
                                                      Icons.shield_outlined,
                                                      type:
                                                          TextInputType.number),
                                                  Align(
                                                      alignment:
                                                          Alignment.centerRight,
                                                      child: TextButton(
                                                          onPressed: () =>
                                                              change(3),
                                                          child: const Text(
                                                              'Forgot password?')))
                                                ],
                                                if (mode == 3) ...[
                                                  const Text(
                                                      'Request a secure link to set a new password.',
                                                      style: TextStyle(
                                                          color: sub)),
                                                  gap,
                                                  input('Work email', id,
                                                      Icons.email_outlined,
                                                      type: TextInputType
                                                          .emailAddress),
                                                  if (sent)
                                                    const Text(
                                                        'If this account is eligible and mail is set up, check your inbox.',
                                                        style: TextStyle(
                                                            color: green))
                                                ],
                                                warning(error.isEmpty
                                                    ? p.issue
                                                    : error),
                                                const SizedBox(height: 6),
                                                FilledButton.icon(
                                                    onPressed: p.busy || sent
                                                        ? null
                                                        : run,
                                                    icon: Icon([
                                                      Icons.qr_code_scanner,
                                                      Icons.link,
                                                      Icons.login,
                                                      Icons.mail_outline
                                                    ][mode]),
                                                    label: Text(p.busy
                                                        ? 'Connecting…'
                                                        : [
                                                            'Scan QR code',
                                                            'Link phone',
                                                            'Sign in',
                                                            'Request reset link'
                                                          ][mode])),
                                                if (mode == 0) ...[
                                                  const SizedBox(height: 9),
                                                  OutlinedButton(
                                                      onPressed: p.busy
                                                          ? null
                                                          : () => change(1),
                                                      style: OutlinedButton.styleFrom(
                                                          minimumSize:
                                                              const Size(
                                                                  50, 52),
                                                          shape: RoundedRectangleBorder(
                                                              borderRadius:
                                                                  BorderRadius
                                                                      .circular(
                                                                          16))),
                                                      child: const Text(
                                                          'Enter setup code'))
                                                ],
                                                TextButton(
                                                    onPressed: p.busy
                                                        ? null
                                                        : () => change(
                                                            mode == 0 ||
                                                                    mode == 3
                                                                ? 2
                                                                : 0),
                                                    child: Text(mode == 0
                                                        ? 'Sign in with password'
                                                        : mode == 3
                                                            ? 'Back to sign in'
                                                            : 'Back to QR setup'))
                                              ])))))
                        ])))))));
  }
}

class Desk extends StatefulWidget {
  final Phone phone;
  const Desk(this.phone, {super.key});
  @override
  State<Desk> createState() => _DeskState();
}

class _DeskState extends State<Desk> {
  int tab = 0;
  String filter = '', number = '';
  bool missed = false;
  Phone get p => widget.phone;
  Widget items() {
    final contacts = tab == 2;
    final list = contacts ? p.people : p.recent;
    final matches = list
        .where((r) => contacts
            ? ('${r['name']} ${r['extension']}')
                .toLowerCase()
                .contains(filter.toLowerCase())
            : !missed || r['status'] == 'missed')
        .toList();
    return Column(children: [
      if (contacts)
        Padding(
            padding: const EdgeInsets.all(16),
            child: TextField(
                decoration: const InputDecoration(
                    hintText: 'Search name or extension',
                    prefixIcon: Icon(Icons.search)),
                onChanged: (v) => setState(() => filter = v)))
      else
        Padding(
            padding: const EdgeInsets.all(12),
            child: Row(children: [
              for (final v in [false, true])
                Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: ChoiceChip(
                        label: Text(v ? 'Missed' : 'All calls'),
                        selected: missed == v,
                        onSelected: (_) => setState(() => missed = v)))
            ])),
      if (p.dataIssue.isNotEmpty) warning(p.dataIssue),
      Expanded(
          child: RefreshIndicator(
              onRefresh: p.refresh,
              child: ListView.separated(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  itemCount: matches.isEmpty ? 1 : matches.length,
                  separatorBuilder: (_, __) =>
                      const Divider(height: 1, indent: 64),
                  itemBuilder: (_, i) {
                    if (matches.isEmpty) {
                      return Padding(
                          padding: const EdgeInsets.all(48),
                          child: Center(
                              child: Text(
                                  contacts
                                      ? 'No matching colleagues'
                                      : 'No calls to show',
                                  style: const TextStyle(color: sub))));
                    }
                    final r = matches[i];
                    final person = contacts ? r : r['party'] as Json;
                    final String num =
                        person['extension'] ?? person['number'] ?? '';
                    final String name = person['name'] ??
                        (num.isEmpty ? 'Unknown caller' : num);
                    final isMissed = r['status'] == 'missed';
                    final date =
                        DateTime.tryParse(r['started_at'] ?? '')?.toLocal();
                    final desc = contacts
                        ? 'Extension $num'
                        : '${(r['status'] as String).replaceAll('_', ' ')}  ·  ${date == null ? '' : date.toString().substring(5, 16)}';
                    return ListTile(
                        contentPadding: const EdgeInsets.symmetric(
                            horizontal: 4, vertical: 5),
                        leading: CircleAvatar(
                            backgroundColor: isMissed
                                ? const Color(0xffffe7e9)
                                : const Color(0xffe1ebff),
                            child: contacts
                                ? Text(name.characters.firstOrNull
                                        ?.toUpperCase() ??
                                    '#')
                                : Icon(
                                    isMissed
                                        ? Icons.call_missed
                                        : r['direction'] == 'incoming'
                                            ? Icons.call_received
                                            : Icons.call_made,
                                    color: isMissed ? red : blue,
                                    size: 20)),
                        title: Text(name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: title(16, isMissed ? red : ink)),
                        subtitle: Text(desc,
                            style: const TextStyle(color: sub, fontSize: 13)),
                        trailing: IconButton(
                            tooltip: 'Call $num',
                            onPressed: p.ready && num.isNotEmpty
                                ? () => p.dial(num)
                                : null,
                            icon: const Icon(Icons.phone_outlined)));
                  })))
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final titles = ['Keypad', 'Recents', 'Team', 'Account'];
    return AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.dark,
        child: Scaffold(
            body: SafeArea(
                child: Column(children: [
              Padding(
                  padding: const EdgeInsets.fromLTRB(20, 16, 20, 14),
                  child: Row(children: [
                    Expanded(child: Text(titles[tab], style: title(28))),
                    TextButton.icon(
                        style: TextButton.styleFrom(
                            foregroundColor: p.ready ? green : sub,
                            backgroundColor: p.ready
                                ? const Color(0xffd8f6ec)
                                : Colors.white),
                        onPressed: p.ready ? null : p.register,
                        icon: Icon(p.ready ? Icons.circle : Icons.refresh,
                            size: p.ready ? 10 : 16,
                            color: p.ready ? green : sub),
                        label: Text(p.line,
                            style: TextStyle(color: p.ready ? green : sub)))
                  ])),
              if (tab == 0 &&
                  p.android &&
                  (!p.background ||
                      !p.notifications ||
                      !p.microphone ||
                      !p.fullScreen ||
                      !p.battery))
                TextButton.icon(
                    onPressed: () => setState(() => tab = 3),
                    icon: const Icon(Icons.notifications_active_outlined,
                        size: 18),
                    label: Text(!p.background
                        ? 'Set up background calls'
                        : 'Review call permissions')),
              if (p.issue.isNotEmpty)
                Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 22),
                    child: warning(p.issue)),
              Expanded(
                  child: tab == 0
                      ? LayoutBuilder(
                          builder: (_, box) => SingleChildScrollView(
                              child: Center(
                                  child: ConstrainedBox(
                                      constraints:
                                          const BoxConstraints(maxWidth: 430),
                                      child: Column(children: [
                                        Container(
                                            margin: const EdgeInsets.symmetric(
                                                horizontal: 20),
                                            padding: const EdgeInsets.symmetric(
                                                horizontal: 17, vertical: 15),
                                            decoration: BoxDecoration(
                                                borderRadius:
                                                    BorderRadius.circular(22),
                                                gradient: const LinearGradient(
                                                    colors: [
                                                      ink,
                                                      Color(0xff1a477c)
                                                    ])),
                                            child: Row(children: [
                                              const CircleAvatar(
                                                  backgroundColor: mint,
                                                  child: Icon(
                                                      Icons.graphic_eq_rounded,
                                                      color: ink)),
                                              const SizedBox(width: 14),
                                              Expanded(
                                                  child: Column(
                                                      crossAxisAlignment:
                                                          CrossAxisAlignment
                                                              .start,
                                                      children: [
                                                    Text(p.name,
                                                        maxLines: 1,
                                                        style: title(
                                                            17, Colors.white),
                                                        overflow: TextOverflow
                                                            .ellipsis),
                                                    Text(p.company,
                                                        style: const TextStyle(
                                                            color:
                                                                Colors.white70),
                                                        maxLines: 1,
                                                        overflow: TextOverflow
                                                            .ellipsis)
                                                  ])),
                                              const SizedBox(width: 10),
                                              Text(p.extension,
                                                  style: title(21, mint))
                                            ])),
                                        SizedBox(
                                            height: (box.maxHeight * .145)
                                                .clamp(54, 96),
                                            child: Center(
                                                child: Padding(
                                                    padding: const EdgeInsets
                                                        .symmetric(
                                                        horizontal: 25),
                                                    child: FittedBox(
                                                        fit: BoxFit.scaleDown,
                                                        child: Text(
                                                            number.isEmpty
                                                                ? 'Enter a number'
                                                                : number,
                                                            style: number.isEmpty
                                                                ? const TextStyle(
                                                                    fontSize: 19,
                                                                    color: sub)
                                                                : title(36)))))),
                                        Pad((key) {
                                          if (number.length < 32) {
                                            setState(() => number += key);
                                          }
                                        },
                                            size: ((box.maxHeight - 285) / 4)
                                                .clamp(49, 78)),
                                        gap,
                                        Row(
                                            mainAxisAlignment:
                                                MainAxisAlignment.center,
                                            children: [
                                              const SizedBox(width: 85),
                                              FilledButton.icon(
                                                  onPressed: p.ready &&
                                                          !p.busy &&
                                                          number.isNotEmpty
                                                      ? () => p.dial(number)
                                                      : null,
                                                  style: FilledButton.styleFrom(
                                                      backgroundColor: green,
                                                      minimumSize:
                                                          const Size(154, 58),
                                                      shape:
                                                          const StadiumBorder()),
                                                  icon: const Icon(Icons.call),
                                                  label: const Text('Call')),
                                              SizedBox(
                                                  width: 85,
                                                  child: IconButton(
                                                      tooltip: 'Delete digit',
                                                      onPressed: number.isEmpty
                                                          ? null
                                                          : () => setState(() =>
                                                              number = number
                                                                  .substring(
                                                                      0,
                                                                      number.length -
                                                                          1)),
                                                      icon: const Icon(Icons
                                                          .backspace_outlined)))
                                            ])
                                      ])))))
                      : tab == 3
                          ? ListView(
                              padding: const EdgeInsets.all(20),
                              children: [
                                  ListTile(
                                      leading: const CircleAvatar(
                                          child: Icon(Icons.person_outline)),
                                      title: Text(p.name,
                                          maxLines: 1, style: title(19)),
                                      subtitle: Text(
                                          '${p.company}  ·  ${p.extension}')),
                                  gap,
                                  const ListTile(
                                      leading: Icon(Icons.lock_outline),
                                      title: Text('zcc.zentryc.com'),
                                      subtitle: Text('ZenConnect Mobile 1.1')),
                                  ListTile(
                                      leading: const Icon(Icons.refresh),
                                      title: const Text('Reconnect phone'),
                                      onTap: p.register),
                                  if (p.android) ...[
                                    const Divider(),
                                    SwitchListTile.adaptive(
                                        contentPadding:
                                            const EdgeInsets.symmetric(
                                                horizontal: 12),
                                        secondary: Icon(
                                            p.background
                                                ? Icons
                                                    .notifications_active_outlined
                                                : Icons.notifications_none,
                                            color: blue),
                                        title: const Text('Background calls'),
                                        subtitle: Text(p.background
                                            ? 'Stay available when locked or closed. Uses battery and data.'
                                            : 'Receive calls after leaving the app.'),
                                        value: p.background,
                                        onChanged: p.changing
                                            ? null
                                            : p.backgroundCalls),
                                    warning(p.setupIssue),
                                    if (p.background ||
                                        p.setupIssue.isNotEmpty) ...[
                                      ListTile(
                                          leading: Icon(Icons.settings_outlined,
                                              color: p.notifications &&
                                                      p.microphone
                                                  ? green
                                                  : red),
                                          title:
                                              const Text('Phone permissions'),
                                          subtitle: Text(!p.notifications
                                              ? 'Allow incoming call notifications'
                                              : !p.microphone
                                                  ? 'Allow microphone access'
                                                  : 'Notifications and microphone allowed'),
                                          trailing:
                                              const Icon(Icons.chevron_right),
                                          onTap: () => p.openSettings('app')),
                                      ListTile(
                                          leading: Icon(Icons.phonelink_lock,
                                              color:
                                                  p.fullScreen ? green : blue),
                                          title: const Text('Lock screen'),
                                          subtitle: Text(p.fullScreen
                                              ? 'Full-screen calls allowed'
                                              : 'Allow full-screen alerts to wake the phone'),
                                          trailing:
                                              const Icon(Icons.chevron_right),
                                          onTap: () => p.openSettings('full')),
                                      ListTile(
                                          leading: const Icon(
                                              Icons.battery_saver_outlined),
                                          title: const Text('Calls while idle'),
                                          subtitle: Text(p.battery
                                              ? 'Battery optimization is off'
                                              : 'Allow unrestricted battery use for calls during deep sleep.'),
                                          trailing:
                                              const Icon(Icons.chevron_right),
                                          onTap: () => p.openSettings(
                                              p.battery ? 'app' : 'battery')),
                                    ],
                                  ] else
                                    const ListTile(
                                        title: Text('Incoming calls'),
                                        subtitle: Text(
                                            'Keep ZenConnect open to receive calls.')),
                                  ListTile(
                                      textColor: red,
                                      iconColor: red,
                                      leading: const Icon(Icons.logout),
                                      title: const Text('Sign out'),
                                      onTap: () => p.logout())
                                ])
                          : items())
            ])),
            bottomNavigationBar: NavigationBar(
                backgroundColor: Colors.white,
                indicatorColor: const Color(0xffdeebff),
                selectedIndex: tab,
                onDestinationSelected: (i) {
                  setState(() {
                    tab = i;
                    filter = '';
                  });
                  if (i == 1 || i == 2) p.refresh();
                },
                destinations: [
                  for (int i = 0; i < 4; i++)
                    NavigationDestination(
                        icon: Icon([
                          Icons.dialpad_rounded,
                          Icons.history_rounded,
                          Icons.people_outline_rounded,
                          Icons.person_outline_rounded
                        ][i]),
                        label: titles[i])
                ])));
  }
}

class Pad extends StatelessWidget {
  final ValueChanged<String> press;
  final double size;
  final bool dark;
  const Pad(this.press, {super.key, this.size = 60, this.dark = false});
  @override
  Widget build(BuildContext context) => Column(children: [
        for (int row = 0; row < 4; row++)
          Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                  children: [
                    for (int i = row * 3; i < row * 3 + 3; i++)
                      SizedBox(
                          width: size + 17,
                          height: size,
                          child: Material(
                              color: dark ? Colors.white12 : Colors.white,
                              borderRadius: BorderRadius.circular(26),
                              child: InkWell(
                                  borderRadius: BorderRadius.circular(26),
                                  onTap: () {
                                    HapticFeedback.selectionClick();
                                    press('123456789*0#'[i]);
                                  },
                                  onLongPress: !dark && i == 10
                                      ? () => press('+')
                                      : null,
                                  child: Column(
                                      mainAxisAlignment:
                                          MainAxisAlignment.center,
                                      children: [
                                        Text('123456789*0#'[i],
                                            style: TextStyle(
                                                fontSize: 26,
                                                color:
                                                    dark ? Colors.white : ink,
                                                height: 1.08,
                                                fontWeight: FontWeight.w500)),
                                        Text(
                                            [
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
                                            ][i],
                                            style: TextStyle(
                                                fontSize: 10,
                                                letterSpacing: 1.5,
                                                color: dark ? mint : sub,
                                                fontWeight: FontWeight.w600))
                                      ]))))
                  ]))
      ]);
}

class Live extends StatefulWidget {
  final Phone phone;
  const Live(this.phone, {super.key});
  @override
  State<Live> createState() => _LiveState();
}

class _LiveState extends State<Live> {
  bool keys = false;
  Widget action(String label, IconData icon, VoidCallback? press,
          {bool on = false, Color? color}) =>
      Column(children: [
        IconButton.filled(
            tooltip: label,
            onPressed: press,
            style: IconButton.styleFrom(
                minimumSize: const Size.square(64),
                backgroundColor: color ?? (on ? mint : Colors.white12),
                foregroundColor: on ? ink : Colors.white),
            icon: Icon(icon, size: 28)),
        const SizedBox(height: 7),
        Text(label, style: const TextStyle(color: Colors.white))
      ]);
  @override
  Widget build(BuildContext context) {
    final p = widget.phone;
    final known = p.people
            .where((u) => u['extension'] == p.remote)
            .firstOrNull?['name'] ??
        p.remote;
    return PopScope(
        canPop: false,
        child: Scaffold(
            backgroundColor: ink,
            body: SafeArea(
                child: LayoutBuilder(
                    builder: (_, box) => SingleChildScrollView(
                        child: ConstrainedBox(
                            constraints:
                                BoxConstraints(minHeight: box.maxHeight),
                            child: Padding(
                                padding: const EdgeInsets.symmetric(
                                    horizontal: 24, vertical: 30),
                                child: Column(
                                    mainAxisAlignment:
                                        MainAxisAlignment.spaceEvenly,
                                    children: [
                                      brand(),
                                      gap,
                                      if (!keys)
                                        const CircleAvatar(
                                            radius: 49,
                                            backgroundColor: Color(0xff204669),
                                            child: Icon(
                                                Icons.person_outline_rounded,
                                                color: mint,
                                                size: 52)),
                                      gap,
                                      Text(known,
                                          style: title(29, Colors.white),
                                          textAlign: TextAlign.center),
                                      if (known != p.remote)
                                        Text(p.remote,
                                            style: const TextStyle(
                                                color: Colors.white70)),
                                      Text(
                                          p.held
                                              ? 'On hold · ${p.elapsed}'
                                              : p.elapsed,
                                          style: const TextStyle(
                                              color: mint, fontSize: 20)),
                                      if (p.issue.isNotEmpty)
                                        Text(p.issue,
                                            style: const TextStyle(
                                                color: Colors.white)),
                                      gap,
                                      if (keys) ...[
                                        Pad((key) => p.active?.sendDTMF(key),
                                            dark: true, size: 54),
                                        TextButton(
                                            onPressed: () =>
                                                setState(() => keys = false),
                                            child: const Text('Hide keypad',
                                                style: TextStyle(color: mint)))
                                      ] else if (p.connected != null)
                                        Wrap(
                                            alignment: WrapAlignment.center,
                                            spacing: 14,
                                            runSpacing: 16,
                                            children: [
                                              action(
                                                  'Mute',
                                                  p.muted
                                                      ? Icons.mic_off
                                                      : Icons.mic,
                                                  p.mute,
                                                  on: p.muted),
                                              action(
                                                  'Speaker',
                                                  Icons.volume_up_rounded,
                                                  p.toggleSpeaker,
                                                  on: p.speaker),
                                              action(
                                                  p.held ? 'Resume' : 'Hold',
                                                  p.held
                                                      ? Icons.play_arrow
                                                      : Icons.pause,
                                                  p.hold,
                                                  on: p.held),
                                              action(
                                                  'Keypad',
                                                  Icons.dialpad,
                                                  () => setState(
                                                      () => keys = true))
                                            ]),
                                      gap,
                                      Row(
                                          mainAxisAlignment:
                                              MainAxisAlignment.spaceEvenly,
                                          children: [
                                            action(
                                                p.ringing
                                                    ? 'Decline'
                                                    : 'End call',
                                                Icons.call_end,
                                                p.hangup,
                                                color: red),
                                            if (p.ringing)
                                              action('Answer', Icons.call,
                                                  p.answering ? null : p.answer,
                                                  color: green)
                                          ])
                                    ]))))))));
  }
}
