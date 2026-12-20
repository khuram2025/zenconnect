import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/setup_link.dart';
import '../../core/trust.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'permissions.dart';

String roleWords(List<String> roles) {
  if (roles.contains('tenant_admin')) return 'Administrator';
  if (roles.contains('supervisor')) return 'Supervisor';
  if (roles.contains('agent')) return 'Agent';
  return 'Team member';
}

/// "Set up this phone?": who the code was for, which server, and that the certificate checked out.
class ConfirmScreen extends StatefulWidget {
  const ConfirmScreen({super.key});
  @override
  State<ConfirmScreen> createState() => _ConfirmScreenState();
}

class _ConfirmScreenState extends State<ConfirmScreen> {
  TextEditingController? _name;
  bool _busy = false;

  @override
  void dispose() {
    _name?.dispose();
    super.dispose();
  }

  Future<void> _continue() async {
    final s = AppScope.read(context);
    setState(() => _busy = true);
    try {
      await s.renamePhone(_name?.text ?? '');
    } on ApiError catch (e) {
      if (mounted) showMessage(context, "The phone's name was not saved: ${e.message}");
    }
    if (!mounted) return;
    setState(() => _busy = false);
    Navigator.of(context).pushReplacement(MaterialPageRoute<void>(builder: (_) => const PermissionsScreen()));
  }

  Future<void> _notMe() async {
    final s = AppScope.read(context);
    await s.notMe();
    if (mounted) Navigator.of(context).popUntil((r) => r.isFirst);
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final a = s.account;
    if (a == null) return const Scaffold();
    _name ??= TextEditingController(text: a.deviceName ?? s.device.name);
    final fp = s.trustedBy == 'public' ? null : (ServerTrust.pem == null ? null : caFingerprint(ServerTrust.pem!));
    final wss = s.sip?.wssUrl;
    final queues = s.agent?.queues ?? const <String>[];
    return Scaffold(
      appBar: TopBar(title: 'Check and confirm', back: false, trailing: a.demo ? const DemoBadge() : null),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
        children: [
          const Text('Set up this phone?', style: Tx.h1),
          const SizedBox(height: 6),
          const Text('Check that this is you before you go on.', style: Tx.body),
          const SizedBox(height: 18),
          ZCard(
            child: Column(
              children: [
                Row(
                  children: [
                    Avatar(a.displayName, size: 52),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(a.displayName, style: Tx.rowTitle.copyWith(fontSize: 17)),
                          const SizedBox(height: 2),
                          Text('${roleWords(a.roles)} · ${a.tenantName}', style: Tx.rowSub),
                        ],
                      ),
                    ),
                    Column(
                      children: [
                        const Text(
                          'EXT',
                          style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: Zc.ink3, letterSpacing: 0.6),
                        ),
                        Text(
                          a.extension ?? s.sip?.extension ?? '…',
                          style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: Zc.blueInk),
                        ),
                      ],
                    ),
                  ],
                ),
                const Divider(height: 28, color: Zc.lineSoft),
                _kv('Server', a.server.authority),
                _kv('Calls go over', wss == null ? 'Secure WebSocket' : 'Secure WebSocket, port ${wss.hasPort ? wss.port : 443}'),
                if (queues.isNotEmpty) _kv('Queues', queues.join(', ')),
              ],
            ),
          ),
          const SizedBox(height: 12),
          _trustCard(s.trustedBy, fp),
          const SizedBox(height: 20),
          const Text('Name for this phone', style: Tx.rowTitle),
          const SizedBox(height: 4),
          const Text('Shown to your admin in your list of devices.', style: Tx.small),
          const SizedBox(height: 8),
          TextField(
            controller: _name,
            maxLength: 120,
            decoration: const InputDecoration(counterText: ''),
          ),
          const SizedBox(height: 20),
          FilledButton(onPressed: _busy ? null : _continue, child: const Text('Set up this phone')),
          const SizedBox(height: 10),
          TextButton(
            onPressed: _busy ? null : _notMe,
            child: const Text(
              "This isn't me",
              style: TextStyle(color: Zc.redInk, fontWeight: FontWeight.w600),
            ),
          ),
        ],
      ),
    );
  }

  Widget _kv(String k, String v) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 5),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(width: 110, child: Text(k, style: Tx.small)),
        Expanded(
          child: Text(
            v,
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: Zc.ink),
          ),
        ),
      ],
    ),
  );

  Widget _trustCard(String? how, String? fp) {
    final (title, body) = switch (how) {
      'qr' => ('Server certificate checked', 'It matches the fingerprint in the QR code, so this phone can trust your on-site server.'),
      'confirmed' => ('Server certificate confirmed', 'You compared its fingerprint with the console. This phone trusts only that certificate.'),
      _ => ('Trusted certificate', 'The server uses a certificate your phone already trusts.'),
    };
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: Zc.greenSoft, borderRadius: BorderRadius.circular(14)),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(Icons.verified_user_rounded, color: Zc.greenInk, size: 22),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: const TextStyle(color: Zc.greenInk, fontWeight: FontWeight.w600, fontSize: 14.5),
                ),
                const SizedBox(height: 3),
                Text(body, style: const TextStyle(color: Zc.greenInk, fontSize: 13, height: 1.4)),
                if (fp != null) ...[
                  const SizedBox(height: 6),
                  Text(
                    'SHA-256 ${_short(fp)}',
                    style: const TextStyle(color: Zc.greenInk, fontSize: 12, fontFamily: 'monospace'),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  static String _short(String hex) {
    final d = displayFingerprint(hex);
    return d.length < 24 ? d : '${d.substring(0, 11)} … ${d.substring(d.length - 11)}';
  }
}
