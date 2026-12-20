import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart' hide Phone;
import 'package:permission_handler/permission_handler.dart'
    show openAppSettings;
import 'phone.dart';
import 'strings.dart';
import 'theme.dart';
import 'widgets.dart';

enum Step { welcome, code, password, reset }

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
  Step step = Step.welcome;
  bool reveal = false, sent = false, askCompany = false, askOtp = false;
  bool sending = false;
  String error = '';
  Phone get p => widget.phone;

  @override
  void dispose() {
    for (final c in [id, pw, company, otp, setup]) {
      c.dispose();
    }
    super.dispose();
  }

  void go(Step next) {
    FocusScope.of(context).unfocus();
    setState(() {
      step = next;
      error = '';
      sent = false;
      p.issue = '';
    });
  }

  Future<void> scan() async {
    p.issue = '';
    final value = await Navigator.push<Object>(
        context, MaterialPageRoute(builder: (_) => const Scan()));
    if (!mounted) return;
    if (value == Step.code) return go(Step.code);
    if (value is String) await p.login({'code': value}, via: 'qr');
  }

  Future<void> link() async {
    final value = parseSetup(setup.text, qr: false);
    if (value == null) {
      return fail('Enter the 12 characters shown below the QR code.');
    }
    start();
    await p.login({'code': value}, via: 'code');
  }

  Future<void> signIn() async {
    final who = id.text.trim(), email = who.contains('@');
    if (who.isEmpty || pw.text.isEmpty) {
      return fail('Enter your sign-in details.');
    }
    if (!email && company.text.trim().isEmpty) {
      setState(() => askCompany = true);
      return fail('Enter your company code too. Your administrator can tell '
          'you what it is.');
    }
    start();
    await p.login({
      email ? 'email' : 'extension': who,
      'password': pw.text,
      if (company.text.trim().isNotEmpty) 'tenant': company.text.trim(),
      if (otp.text.trim().isNotEmpty) 'code': otp.text.trim()
    });
    if (mounted && p.errorCode == 'mfa_required') {
      setState(() {
        askOtp = true;
        p.issue = '';
      });
    }
  }

  Future<void> reset() async {
    if (!id.text.contains('@')) return fail('Enter your work email.');
    start();
    setState(() => sending = true);
    try {
      await p.api.fetch('/auth/forgot-password', {'email': id.text.trim()});
      if (mounted) setState(() => sent = true);
    } catch (e) {
      if (mounted) setState(() => error = userError(e));
    } finally {
      if (mounted) setState(() => sending = false);
    }
  }

  void fail(String message) => setState(() => error = t(message));
  void start() {
    FocusScope.of(context).unfocus();
    setState(() {
      error = '';
      p.issue = '';
    });
  }

  Widget field(String label, TextEditingController ctrl, IconData icon,
          {bool password = false,
          TextInputType? type,
          TextInputAction action = TextInputAction.next,
          Iterable<String>? fill,
          bool focus = false,
          VoidCallback? submit}) =>
      Padding(
          padding: const EdgeInsets.only(bottom: 14),
          child: TextField(
              key: ValueKey(label),
              controller: ctrl,
              keyboardType: type,
              autofocus: focus,
              autocorrect: false,
              enableSuggestions: false,
              autofillHints: fill,
              textInputAction: action,
              obscureText: password && !reveal,
              onSubmitted: submit == null ? null : (_) => submit(),
              decoration: InputDecoration(
                  labelText: t(label),
                  prefixIcon: Icon(icon),
                  suffixIcon: password
                      ? IconButton(
                          tooltip:
                              t(reveal ? 'Hide password' : 'Show password'),
                          onPressed: () => setState(() => reveal = !reveal),
                          icon: Icon(reveal
                              ? Icons.visibility_off_outlined
                              : Icons.visibility_outlined))
                      : null)));

  Widget action(String label, VoidCallback press) => FilledButton(
      onPressed: p.busy || sending ? null : press,
      child: Text(t(p.busy || sending ? 'Connecting…' : label)));

  Widget host() => Row(mainAxisAlignment: MainAxisAlignment.center, children: [
        Icon(Icons.lock_outline, size: 15, color: context.z.muted),
        const SizedBox(width: 6),
        Flexible(
            child: Text(Uri.parse(server).host,
                style: TextStyle(fontSize: 13, color: context.z.muted)))
      ]);

  List<Widget> welcome() => [
        brand(context),
        const Spacer(),
        const Waves(),
        const Spacer(),
        const SizedBox(height: 16),
        Text(t('Your work phone, in your pocket.'),
            style: heading(context, 36)),
        const SizedBox(height: 12),
        Text(
            t('Scan the set-up code from your ZenConnect account and your '
                'extension is ready in seconds.'),
            style:
                TextStyle(fontSize: 16, height: 1.5, color: context.z.muted)),
        const SizedBox(height: 16),
        Warning(p.issue),
        const SizedBox(height: 4),
        FilledButton.icon(
            onPressed: p.busy ? null : scan,
            icon: const Icon(Icons.qr_code_scanner_rounded, size: 21),
            label: Text(t(p.busy ? 'Connecting…' : 'Scan set-up code'))),
        const SizedBox(height: 12),
        OutlinedButton.icon(
            onPressed: p.busy ? null : () => go(Step.code),
            icon: const Icon(Icons.keyboard_outlined, size: 21),
            label: Text(t('Type the code instead'))),
        const SizedBox(height: 4),
        TextButton(
            onPressed: p.busy ? null : () => go(Step.password),
            child: Text(t('Sign in with password'))),
        host()
      ];

  List<Widget> top(String title, String text) => [
        Align(
            alignment: AlignmentDirectional.centerStart,
            child: Transform.translate(
                offset: Offset(
                    Directionality.of(context) == TextDirection.rtl ? 12 : -12,
                    0),
                child: IconButton(
                    tooltip: t('Back'),
                    onPressed: p.busy
                        ? null
                        : () => go(
                            step == Step.reset ? Step.password : Step.welcome),
                    icon: const Icon(Icons.arrow_back_ios_new_rounded)))),
        const SizedBox(height: 4),
        Text(t(title), style: heading(context, 32)),
        const SizedBox(height: 8),
        Text(t(text),
            style:
                TextStyle(fontSize: 15, height: 1.45, color: context.z.muted)),
        const SizedBox(height: 22)
      ];

  Widget problem() => Warning(error.isEmpty ? p.issue : error);

  List<Widget> code() => [
        ...top(
            'Type your set-up code',
            'The 12 characters are shown below the QR code. Each code works '
                'once.'),
        TextField(
            key: const ValueKey('Set-up code'),
            controller: setup,
            autofocus: true,
            autocorrect: false,
            enableSuggestions: false,
            textAlign: TextAlign.center,
            textDirection: TextDirection.ltr,
            textCapitalization: TextCapitalization.characters,
            textInputAction: TextInputAction.done,
            onSubmitted: (_) => link(),
            inputFormatters: [CodeFormatter()],
            style: const TextStyle(
                fontSize: 23, fontWeight: FontWeight.w600, letterSpacing: 2),
            decoration: InputDecoration(
                hintText: 'XXXX-XXXX-XXXX', labelText: t('Set-up code'))),
        const SizedBox(height: 14),
        problem(),
        action('Link this phone', link),
        const SizedBox(height: 4),
        TextButton(
            onPressed: p.busy
                ? null
                : () {
                    go(Step.welcome);
                    scan();
                  },
            child: Text(t('Scan the code instead'))),
        const Spacer(),
        host()
      ];

  List<Widget> password() => [
        ...top('Welcome back', 'Sign in with your work email or extension.'),
        AutofillGroup(
            child: Column(children: [
          field('Work email or extension', id, Icons.person_outline_rounded,
              type: TextInputType.emailAddress, fill: const ['username']),
          if (askCompany)
            field('Company code', company, Icons.business_outlined),
          field('Password', pw, Icons.lock_outline_rounded,
              password: true,
              fill: const ['password'],
              action: askOtp ? TextInputAction.next : TextInputAction.done,
              submit: askOtp ? null : signIn),
          if (askOtp) ...[
            field('Authenticator code', otp, Icons.shield_outlined,
                type: TextInputType.number,
                fill: const ['oneTimeCode'],
                focus: true,
                action: TextInputAction.done,
                submit: signIn),
            Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Text(
                    t('Enter the 6-digit code from your authenticator app.'),
                    style: TextStyle(color: context.z.muted, height: 1.4)))
          ]
        ])),
        problem(),
        const SizedBox(height: 2),
        action('Sign in', signIn),
        Wrap(alignment: WrapAlignment.spaceBetween, children: [
          if (!askCompany)
            TextButton(
                onPressed: () => setState(() => askCompany = true),
                child: Text(t('Add company code'))),
          TextButton(
              onPressed: p.busy ? null : () => go(Step.reset),
              child: Text(t('Forgot password?')))
        ]),
        const Spacer(),
        TextButton.icon(
            onPressed: p.busy ? null : () => go(Step.welcome),
            icon: const Icon(Icons.qr_code_rounded, size: 20),
            label: Text(t('Use a set-up code instead'))),
        host()
      ];

  List<Widget> forgot() => [
        ...top('Reset password', 'We send a link to set a new password.'),
        field('Work email', id, Icons.mail_outline_rounded,
            type: TextInputType.emailAddress,
            action: TextInputAction.done,
            submit: reset),
        if (sent)
          Warning(
              t('If this account is eligible and mail is set up, check your '
                  'inbox.'),
              good: true),
        problem(),
        if (!sent) action('Send reset link', reset),
        TextButton(
            onPressed: () => go(Step.password),
            child: Text(t('Back to sign in'))),
        const Spacer(),
        host()
      ];

  @override
  Widget build(BuildContext context) => PopScope(
      canPop: step == Step.welcome,
      onPopInvokedWithResult: (popped, _) {
        if (!popped) go(step == Step.reset ? Step.password : Step.welcome);
      },
      child: Scaffold(
          body: SafeArea(
              child: LayoutBuilder(
                  builder: (_, box) => SingleChildScrollView(
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      child: Center(
                          child: ConstrainedBox(
                              constraints: BoxConstraints(
                                  maxWidth: 480, minHeight: box.maxHeight),
                              child: IntrinsicHeight(
                                  child: Padding(
                                      padding: EdgeInsets.fromLTRB(
                                          24,
                                          step == Step.welcome ? 20 : 6,
                                          24,
                                          14),
                                      child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.stretch,
                                          children: switch (step) {
                                            Step.welcome => welcome(),
                                            Step.code => code(),
                                            Step.password => password(),
                                            Step.reset => forgot()
                                          }))))))))));
}

/// ABCD-2345-EFGH as it is typed or pasted.
class CodeFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(
      TextEditingValue oldValue, TextEditingValue newValue) {
    var raw = newValue.text.toUpperCase().replaceAll(RegExp('[^0-9A-Z]'), '');
    if (raw.length > 12) raw = raw.substring(0, 12);
    final text = [
      for (var i = 0; i < raw.length; i += 4)
        raw.substring(i, (i + 4).clamp(0, raw.length))
    ].join('-');
    return TextEditingValue(
        text: text, selection: TextSelection.collapsed(offset: text.length));
  }
}

class Waves extends StatelessWidget {
  const Waves({super.key});
  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return ExcludeSemantics(
        child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 200, minHeight: 90),
            child: FittedBox(
                child: Row(mainAxisSize: MainAxisSize.min, children: [
              for (final (h, c) in [
                (48.0, z.raised),
                (104.0, z.line),
                (168.0, Zc.mint),
                (216.0, Zc.mint),
                (132.0, Zc.mint),
                (188.0, z.line),
                (84.0, z.raised),
                (40.0, z.raised)
              ])
                Container(
                    width: 14,
                    height: h,
                    margin: const EdgeInsets.symmetric(horizontal: 6),
                    decoration: BoxDecoration(
                        color: c, borderRadius: BorderRadius.circular(7)))
            ]))));
  }
}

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

  Widget blocked(MobileScannerErrorCode code) {
    final z = Zc.dark;
    final denied = code == MobileScannerErrorCode.permissionDenied;
    return Container(
        color: const Color(0xff060e19),
        padding: const EdgeInsets.all(24),
        alignment: Alignment.center,
        child: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, children: [
          Icon(Icons.no_photography_outlined, size: 40, color: z.muted),
          const SizedBox(height: 14),
          Text(t(denied ? 'The camera is blocked' : 'No camera available'),
              textAlign: TextAlign.center,
              style: TextStyle(
                  fontSize: 18, fontWeight: FontWeight.w600, color: z.text)),
          const SizedBox(height: 6),
          Text(
              t(denied
                  ? 'Allow camera access in Settings, or type the code instead.'
                  : 'Type the code instead. It is shown below the QR code.'),
              textAlign: TextAlign.center,
              style: TextStyle(color: z.muted, height: 1.45)),
          if (denied)
            TextButton(
                style: TextButton.styleFrom(foregroundColor: Zc.mint),
                onPressed: openAppSettings,
                child: Text(t('Open Settings')))
        ])));
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Scaffold(
        appBar: AppBar(
            title: Text(t('Scan set-up code'), style: heading(context, 19)),
            centerTitle: false,
            leading: IconButton(
                tooltip: t('Back'),
                onPressed: () => Navigator.pop(context),
                icon: const Icon(Icons.arrow_back_ios_new_rounded))),
        body: SafeArea(
            child: Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 14),
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(
                          child: ClipRRect(
                              borderRadius: BorderRadius.circular(28),
                              child: ValueListenableBuilder(
                                  valueListenable: controller,
                                  builder: (_, state, __) => Stack(
                                          alignment: Alignment.center,
                                          fit: StackFit.expand,
                                          children: [
                                            MobileScanner(
                                                controller: controller,
                                                errorBuilder: (_, e) =>
                                                    blocked(e.errorCode),
                                                onDetect: detected),
                                            if (state.error == null)
                                              const IgnorePointer(
                                                  child: Center(
                                                      child: CustomPaint(
                                                          size:
                                                              Size.square(232),
                                                          painter: Frame()))),
                                            if (state.error == null &&
                                                state.torchState !=
                                                    TorchState.unavailable)
                                              PositionedDirectional(
                                                  end: 14,
                                                  bottom: 14,
                                                  child: IconButton.filled(
                                                      tooltip: t('Torch'),
                                                      style: IconButton.styleFrom(
                                                          backgroundColor:
                                                              Zc.dark.raised,
                                                          foregroundColor:
                                                              Colors.white,
                                                          fixedSize:
                                                              const Size.square(
                                                                  48)),
                                                      onPressed: controller
                                                          .toggleTorch,
                                                      icon: Icon(state.torchState ==
                                                              TorchState.on
                                                          ? Icons.flashlight_off
                                                          : Icons.flashlight_on)))
                                          ])))),
                      const SizedBox(height: 14),
                      if (error.isNotEmpty)
                        Warning(error)
                      else
                        Container(
                            padding: const EdgeInsets.all(16),
                            decoration: BoxDecoration(
                                color: z.surface,
                                borderRadius: BorderRadius.circular(20)),
                            child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(t('Where is my code?'),
                                      style: TextStyle(
                                          color: z.accent,
                                          fontWeight: FontWeight.w600)),
                                  const SizedBox(height: 5),
                                  Text(
                                      t('On your computer, open Account, then '
                                          'Mobile app, and select Show set-up '
                                          'code.'),
                                      style: const TextStyle(
                                          fontSize: 15, height: 1.45))
                                ])),
                      const SizedBox(height: 14),
                      OutlinedButton.icon(
                          onPressed: () => Navigator.pop(context, Step.code),
                          icon: const Icon(Icons.keyboard_outlined, size: 21),
                          label: Text(t('Type the 12-character code')))
                    ]))));
  }

  void detected(BarcodeCapture result) {
    if (done || !mounted) return;
    final code = parseSetup(result.barcodes.firstOrNull?.rawValue ?? '');
    if (code == null) {
      setState(
          () => error = t('Use a ZenConnect QR code from zcc.zentryc.com.'));
      return;
    }
    done = true;
    HapticFeedback.mediumImpact();
    Navigator.pop(context, code);
  }
}

/// Four corners around the code.
class Frame extends CustomPainter {
  const Frame();
  @override
  void paint(Canvas canvas, Size s) {
    final pen = Paint()
      ..color = Zc.mint
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round
      ..strokeWidth = 4;
    const arm = 24.0, r = Radius.circular(20);
    for (var i = 0; i < 4; i++) {
      canvas.save();
      canvas.translate(s.width / 2, s.height / 2);
      canvas.rotate(i * 1.5707963267948966);
      canvas.translate(-s.width / 2, -s.height / 2);
      canvas.drawPath(
          Path()
            ..moveTo(0, 20 + arm)
            ..lineTo(0, 20)
            ..arcToPoint(const Offset(20, 0), radius: r)
            ..lineTo(20 + arm, 0),
          pen);
      canvas.restore();
    }
  }

  @override
  bool shouldRepaint(Frame oldDelegate) => false;
}
