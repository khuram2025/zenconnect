import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/setup_link.dart';
import '../../core/trust.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'confirm.dart';

/// Works through a set-up code: checks the server's certificate, then uses the code. Shows progress, or what
/// went wrong in words with a way back.
class SetUpScreen extends StatefulWidget {
  const SetUpScreen({super.key, required this.link, required this.scanned});
  final SetupLink link;
  final bool scanned;
  @override
  State<SetUpScreen> createState() => _SetUpScreenState();
}

class _SetUpScreenState extends State<SetUpScreen> {
  String _step = 'Checking the server certificate';
  String? _error;
  bool _stop = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _run());
  }

  Future<void> _run() async {
    final s = AppScope.read(context);
    setState(() {
      _error = null;
      _step = 'Checking the server certificate';
    });
    try {
      final check = await s.checkServer(widget.link.server, expected: widget.link.fingerprint);
      if (check.matches == false) {
        setState(() {
          _stop = true;
          _error = "The server's certificate does not match the QR code. Someone may be in the middle of the connection. Don't continue; tell your admin.";
        });
        return;
      }
      if (!mounted) return;
      if (check.expected == null && check.caPem != null && !await confirmCertificate(context, check)) {
        if (mounted) Navigator.of(context).pop();
        return;
      }
      setState(() => _step = 'Setting up your extension');
      await s.redeem(check, widget.link.code, scanned: widget.scanned);
      if (!mounted) return;
      Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const ConfirmScreen()));
    } on ApiError catch (e) {
      setState(() => _error = e.code == 'setup_code_invalid' ? 'This code is wrong, used or out of date. Ask for a new one in the console.' : e.message);
    } on TrustException catch (e) {
      setState(() => _error = e.message);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: const TopBar(title: 'Setting up'),
    body: Padding(
      padding: const EdgeInsets.all(24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const SizedBox(height: 24),
          if (_error == null) ...[
            const SizedBox(width: 40, height: 40, child: CircularProgressIndicator(strokeWidth: 3)),
            const SizedBox(height: 24),
            Text(_step, style: Tx.h1),
            const SizedBox(height: 8),
            Text('Server ${widget.link.server.authority}', style: Tx.body),
          ] else ...[
            Container(
              width: 48,
              height: 48,
              decoration: BoxDecoration(color: _stop ? Zc.redSoft : Zc.amberSoft, shape: BoxShape.circle),
              child: Icon(_stop ? Icons.gpp_bad_rounded : Icons.error_outline_rounded, color: _stop ? Zc.redInk : Zc.amberInk),
            ),
            const SizedBox(height: 20),
            Text(_stop ? 'Stopped for your safety' : "This phone isn't set up yet", style: Tx.h1),
            const SizedBox(height: 10),
            Text(_error!, style: Tx.body.copyWith(fontSize: 15)),
            const Spacer(),
            if (!_stop) FilledButton(onPressed: _run, child: const Text('Try again')),
            const SizedBox(height: 12),
            OutlinedButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Back')),
          ],
        ],
      ),
    ),
  );
}

/// Shows the server's certificate fingerprint so the person can compare it with the console (or the printed
/// sheet) before the phone trusts it. Used when there is no QR code to vouch for it.
Future<bool> confirmCertificate(BuildContext context, ServerCheck check) async {
  final fp = displayFingerprint(check.fingerprint ?? '');
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: const Text('Check the server certificate'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${check.server.authority} uses its own certificate. Compare its fingerprint with the one in the console (Users › your name › Mobile app) or on your sheet.',
            style: Tx.body,
          ),
          const SizedBox(height: 14),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: Zc.bg, borderRadius: BorderRadius.circular(10)),
            child: SelectableText(
              'SHA-256\n$fp',
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.5, color: Zc.ink),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text("It doesn't match")),
        FilledButton(
          style: FilledButton.styleFrom(minimumSize: const Size(0, 44)),
          onPressed: () => Navigator.of(ctx).pop(true),
          child: const Text('It matches'),
        ),
      ],
    ),
  );
  return ok == true;
}
