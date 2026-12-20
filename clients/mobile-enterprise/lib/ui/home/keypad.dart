import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/models.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../setup/ready.dart';
import '../widgets.dart';

const keypadLetters = {'2': 'ABC', '3': 'DEF', '4': 'GHI', '5': 'JKL', '6': 'MNO', '7': 'PQRS', '8': 'TUV', '9': 'WXYZ', '0': '+'};

/// Dial pad with the person's line status on top and a name hint for internal numbers.
class KeypadTab extends StatefulWidget {
  const KeypadTab({super.key, this.initial = ''});
  final String initial;
  @override
  State<KeypadTab> createState() => _KeypadTabState();
}

class _KeypadTabState extends State<KeypadTab> {
  late String _number = widget.initial;

  void _press(String d) {
    HapticFeedback.selectionClick();
    setState(() => _number = (_number + d).length > 24 ? _number : _number + d);
  }

  Future<void> _call() async {
    final s = AppScope.read(context);
    if (_number.isEmpty) {
      // Like a desk phone: the call key brings back the last number.
      final last = s.recents.where((r) => r.direction == CallDirection.outgoing).firstOrNull;
      if (last != null) setState(() => _number = last.number);
      return;
    }
    try {
      await s.call(_number);
      setState(() => _number = '');
    } on PhoneException catch (e) {
      if (mounted) showMessage(context, e.message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final a = s.account!;
    final match = _number.length >= 2 ? s.colleagues.where((c) => c.extension == _number).firstOrNull : null;
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 12, 20, 0),
            child: Row(
              children: [
                Avatar(a.displayName, size: 40, presence: s.engine.line == LineState.registered ? Availability.available : Availability.offline),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(a.displayName, style: Tx.rowTitle),
                      Text(
                        'Ext ${a.extension ?? '…'} · ${lineWords(s.engine.line).replaceFirst('Line r', 'R')}',
                        style: Tx.rowSub.copyWith(color: lineColor(s.engine.line)),
                      ),
                    ],
                  ),
                ),
                if (a.demo)
                  const DemoBadge()
                else if (s.agent?.eligible == true)
                  Pill(agentStateWords(s.agent?.state), dot: true, fg: agentStateColor(s.agent?.state), bg: Colors.white),
              ],
            ),
          ),
          const Spacer(flex: 2),
          SizedBox(
            height: 48,
            child: FittedBox(
              child: Text(
                _number.isEmpty ? ' ' : _number,
                style: const TextStyle(fontSize: 36, fontWeight: FontWeight.w500, letterSpacing: 1, color: Zc.ink),
              ),
            ),
          ),
          SizedBox(
            height: 28,
            child: match == null
                ? null
                : Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Avatar(match.name, size: 22),
                      const SizedBox(width: 8),
                      Text(match.name, style: Tx.rowSub.copyWith(fontSize: 14, color: Zc.ink2)),
                    ],
                  ),
          ),
          const Spacer(),
          for (final row in const [
            ['1', '2', '3'],
            ['4', '5', '6'],
            ['7', '8', '9'],
            ['*', '0', '#'],
          ])
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 7),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: [for (final d in row) _Key(digit: d, letters: keypadLetters[d], onTap: () => _press(d), onLong: d == '0' ? () => _press('+') : null)],
              ),
            ),
          const SizedBox(height: 10),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              const SizedBox(width: 76),
              Semantics(
                button: true,
                label: _number.isEmpty ? 'Call, or bring back the last number' : 'Call $_number',
                excludeSemantics: true,
                child: GestureDetector(
                  onTap: _call,
                  child: Container(
                    width: 76,
                    height: 76,
                    decoration: BoxDecoration(
                      color: Zc.greenCall,
                      shape: BoxShape.circle,
                      boxShadow: [BoxShadow(color: Zc.greenCall.withValues(alpha: 0.35), blurRadius: 16, offset: const Offset(0, 6))],
                    ),
                    child: const Icon(Icons.call_rounded, color: Colors.white, size: 32),
                  ),
                ),
              ),
              SizedBox(
                width: 76,
                child: _number.isEmpty
                    ? null
                    : IconButton(
                        tooltip: 'Delete',
                        icon: const Icon(Icons.backspace_outlined, color: Zc.ink3),
                        onPressed: () => setState(() => _number = _number.substring(0, _number.length - 1)),
                        onLongPress: () => setState(() => _number = ''),
                      ),
              ),
            ],
          ),
          const Spacer(),
        ],
      ),
    );
  }
}

class _Key extends StatelessWidget {
  const _Key({required this.digit, this.letters, required this.onTap, this.onLong});
  final String digit;
  final String? letters;
  final VoidCallback onTap;
  final VoidCallback? onLong;
  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    label: digit,
    excludeSemantics: true,
    child: Material(
      color: Colors.white,
      shape: const CircleBorder(side: BorderSide(color: Zc.line)),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: onTap,
        onLongPress: onLong,
        child: SizedBox(
          width: 76,
          height: 76,
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Text(
                digit,
                style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w500, color: Zc.ink, height: 1.1),
              ),
              if (letters != null)
                Text(
                  letters!,
                  style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w600, letterSpacing: 1.4, color: Zc.ink3),
                ),
            ],
          ),
        ),
      ),
    ),
  );
}
