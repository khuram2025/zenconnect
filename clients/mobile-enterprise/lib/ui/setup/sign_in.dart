import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/setup_link.dart';
import '../../core/trust.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'confirm.dart';
import 'set_up.dart';

/// Sign-in without a QR code: server, extension (or e-mail) and password, then the 6-digit code for people with
/// two-step sign-in.
class SignInScreen extends StatefulWidget {
  const SignInScreen({super.key});
  @override
  State<SignInScreen> createState() => _SignInScreenState();
}

class _SignInScreenState extends State<SignInScreen> {
  final _server = TextEditingController();
  final _company = TextEditingController();
  final _login = TextEditingController();
  final _password = TextEditingController();
  final _code = TextEditingController();
  ServerCheck? _check;
  bool _needsCode = false;
  bool _busy = false;
  bool _showPassword = false;
  String? _error;

  Future<void> _go() async {
    final s = AppScope.read(context);
    final server = parseServerInput(_server.text);
    if (server == null) return setState(() => _error = 'Enter the server address, e.g. 192.168.8.81:9443.');
    if (_login.text.trim().isEmpty || _password.text.isEmpty) return setState(() => _error = 'Enter your extension (or e-mail) and password.');
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (_check == null || _check!.server != server) {
        final check = await s.checkServer(server);
        if (!mounted) return;
        if (check.caPem != null && !await confirmCertificate(context, check)) {
          setState(() => _busy = false);
          return;
        }
        _check = check;
      }
      final r = await s.signIn(
        _check!,
        login: _login.text,
        company: _company.text.trim(),
        password: _password.text,
        code: _needsCode ? _code.text.trim() : null,
      );
      if (!mounted) return;
      if (r == SignInOutcome.needsCode) {
        setState(() {
          _needsCode = true;
          _busy = false;
        });
        return;
      }
      Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const ConfirmScreen()));
    } on ApiError catch (e) {
      setState(() {
        _busy = false;
        _error = e.message;
      });
    } on TrustException catch (e) {
      setState(() {
        _busy = false;
        _error = e.message;
      });
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: const TopBar(title: 'Sign in'),
    body: AutofillGroup(
      child: ListView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        children: [
          const Text('Sign in with your extension', style: Tx.h1),
          const SizedBox(height: 8),
          const Text('Use the same extension and password as the web console. A QR code from your admin is quicker.', style: Tx.body),
          const SizedBox(height: 24),
          TextField(
            controller: _server,
            keyboardType: TextInputType.url,
            autocorrect: false,
            decoration: const InputDecoration(labelText: 'Server', hintText: '192.168.8.81:9443'),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _company,
            autocorrect: false,
            decoration: const InputDecoration(labelText: 'Company code (if your admin gave you one)', hintText: 'northwind'),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _login,
            autocorrect: false,
            autofillHints: const [AutofillHints.username],
            decoration: const InputDecoration(labelText: 'Extension or e-mail', hintText: '1024'),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _password,
            obscureText: !_showPassword,
            autofillHints: const [AutofillHints.password],
            decoration: InputDecoration(
              labelText: 'Password',
              suffixIcon: IconButton(
                tooltip: _showPassword ? 'Hide password' : 'Show password',
                icon: Icon(_showPassword ? Icons.visibility_off_rounded : Icons.visibility_rounded),
                onPressed: () => setState(() => _showPassword = !_showPassword),
              ),
            ),
            onSubmitted: (_) => _go(),
          ),
          if (_needsCode) ...[
            const SizedBox(height: 14),
            TextField(
              controller: _code,
              keyboardType: TextInputType.number,
              autofillHints: const [AutofillHints.oneTimeCode],
              decoration: const InputDecoration(labelText: '6-digit code from your authenticator app'),
              onSubmitted: (_) => _go(),
            ),
          ],
          if (_error != null) ...[const SizedBox(height: 12), Text(_error!, style: const TextStyle(color: Zc.redInk, fontSize: 13.5))],
          const SizedBox(height: 24),
          FilledButton(
            onPressed: _busy ? null : _go,
            child: _busy
                ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.5, color: Colors.white))
                : const Text('Sign in'),
          ),
        ],
      ),
    ),
  );
}
