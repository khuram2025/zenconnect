import 'package:material_ui/material_ui.dart';

import '../../core/setup_link.dart';
import '../../theme.dart';
import '../widgets.dart';
import 'set_up.dart';

/// For a printed sheet or a phone whose camera can't read the screen: server address and the 12-character code.
class TypeCodeScreen extends StatefulWidget {
  const TypeCodeScreen({super.key, this.server});
  final String? server;
  @override
  State<TypeCodeScreen> createState() => _TypeCodeScreenState();
}

class _TypeCodeScreenState extends State<TypeCodeScreen> {
  late final _server = TextEditingController(text: widget.server ?? '');
  final _code = TextEditingController();
  String? _error;

  void _go() {
    final server = parseServerInput(_server.text);
    final code = normaliseCode(_code.text);
    setState(
      () => _error = server == null
          ? 'Enter the server address from the sheet, e.g. 192.168.8.81:9443.'
          : code == null
          ? 'The code has 12 letters and numbers, like 7Q4K-XN2P-88LM.'
          : null,
    );
    if (_error != null) return;
    Navigator.of(context).pushReplacement(
      MaterialPageRoute<void>(
        builder: (_) => SetUpScreen(
          link: SetupLink(server: server!, code: code!),
          scanned: false,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: const TopBar(title: 'Type the code'),
    body: ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
      children: [
        const Text('Enter the code from your sheet', style: Tx.h1),
        const SizedBox(height: 8),
        const Text('The sheet from your admin shows the server address and a code like 7Q4K-XN2P-88LM.', style: Tx.body),
        const SizedBox(height: 24),
        TextField(
          controller: _server,
          keyboardType: TextInputType.url,
          autocorrect: false,
          decoration: const InputDecoration(labelText: 'Server', hintText: '192.168.8.81:9443'),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _code,
          autocorrect: false,
          textCapitalization: TextCapitalization.characters,
          style: const TextStyle(fontSize: 20, letterSpacing: 2, fontWeight: FontWeight.w600),
          decoration: const InputDecoration(labelText: 'Set-up code', hintText: 'XXXX-XXXX-XXXX'),
          onSubmitted: (_) => _go(),
        ),
        if (_error != null) ...[const SizedBox(height: 12), Text(_error!, style: const TextStyle(color: Zc.redInk, fontSize: 13.5))],
        const SizedBox(height: 24),
        FilledButton(onPressed: _go, child: const Text('Continue')),
      ],
    ),
  );
}
