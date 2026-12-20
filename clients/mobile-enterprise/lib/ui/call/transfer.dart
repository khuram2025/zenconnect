import 'package:material_ui/material_ui.dart';

import '../../core/models.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../home/team.dart';
import '../widgets.dart';

/// Transfer a call ("talk to them first" or "send straight away"), or add a second call.
class TransferScreen extends StatefulWidget {
  const TransferScreen({super.key, required this.callId, this.addCall = false});
  final String callId;

  /// Add call: same picker, the current call goes on hold and the new one starts.
  final bool addCall;
  @override
  State<TransferScreen> createState() => _TransferScreenState();
}

class _TransferScreenState extends State<TransferScreen> {
  bool _first = true;
  String _q = '';
  bool _busy = false;

  Future<void> _pick(String number, String name) async {
    final s = AppScope.read(context);
    final e = s.engine;
    setState(() => _busy = true);
    try {
      if (!widget.addCall && !_first) {
        await e.transfer(widget.callId, number);
      } else {
        await e.setHold(widget.callId, true);
        final consult = await s.call(number);
        consult.name ??= name;
        if (!widget.addCall) consult.consultFor = widget.callId;
      }
      if (mounted) Navigator.of(context).pop();
    } on PhoneException catch (x) {
      if (mounted) {
        setState(() => _busy = false);
        showMessage(context, x.message);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final call = s.engine.byId(widget.callId);
    if (call == null) {
      // The call ended while the picker was open.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) Navigator.of(context).maybePop();
      });
      return const Scaffold();
    }
    final q = _q.trim().toLowerCase();
    final people = s.colleagues.where((c) => !c.isMe && (q.isEmpty || c.name.toLowerCase().contains(q) || c.extension.startsWith(q))).toList()
      ..sort((a, b) => availabilityRank(a).compareTo(availabilityRank(b)));
    final typed = RegExp(r'^[0-9*#+]{2,}$').hasMatch(q) && !people.any((c) => c.extension == q);
    final who = call.title.split(' ').first;
    return Scaffold(
      appBar: TopBar(title: widget.addCall ? 'Add call' : 'Transfer'),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: [
          ZCard(
            padding: EdgeInsets.zero,
            child: ZRow(
              leading: Avatar(call.title, size: 42),
              title: call.title,
              subtitle: '${call.phase == CallPhase.held ? 'On hold' : 'Connected'} · ${clock(call.talkTime)}',
            ),
          ),
          if (!widget.addCall) ...[
            const SizedBox(height: 16),
            Text('Transfer $who', style: Tx.rowTitle.copyWith(fontSize: 16)),
            const SizedBox(height: 10),
            SegmentedButton<bool>(
              segments: const [
                ButtonSegment(value: true, label: Text('Talk to them first'), icon: Icon(Icons.record_voice_over_rounded)),
                ButtonSegment(value: false, label: Text('Send straight away'), icon: Icon(Icons.call_split_rounded)),
              ],
              selected: {_first},
              showSelectedIcon: false,
              onSelectionChanged: (v) => setState(() => _first = v.first),
              style: SegmentedButton.styleFrom(
                selectedBackgroundColor: Zc.navy,
                selectedForegroundColor: Colors.white,
                backgroundColor: Colors.white,
                foregroundColor: Zc.ink2,
                side: const BorderSide(color: Zc.line),
                textStyle: const TextStyle(fontFamily: 'Inter', fontSize: 13, fontWeight: FontWeight.w600),
              ),
            ),
            const SizedBox(height: 8),
            Text(
              _first
                  ? '$who waits on hold while you speak to the colleague. Then tap Transfer.'
                  : '$who goes straight to the colleague\'s phone. You drop off at once.',
              style: Tx.small,
            ),
          ],
          const SizedBox(height: 14),
          TextField(
            autofocus: false,
            onChanged: (v) => setState(() => _q = v),
            keyboardType: TextInputType.text,
            decoration: const InputDecoration(
              prefixIcon: Icon(Icons.search_rounded),
              hintText: 'Name, extension or number',
              contentPadding: EdgeInsets.symmetric(vertical: 10),
            ),
          ),
          if (typed) ...[
            const SizedBox(height: 10),
            ZCard(
              padding: EdgeInsets.zero,
              child: ZRow(
                leading: const Icon(Icons.dialpad_rounded, color: Zc.blueInk),
                title: _q.trim(),
                subtitle: 'Number',
                onTap: _busy ? null : () => _pick(_q.trim(), _q.trim()),
              ),
            ),
          ],
          const SectionLabel('People'),
          ZCard(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Column(
              children: [
                for (final c in people.take(60))
                  ZRow(
                    leading: Avatar(c.name, size: 40, presence: c.onCall ? Availability.busy : c.availability),
                    title: '${c.name} · ${c.extension}',
                    subtitle: colleagueStatus(c),
                    subtitleColor: c.onCall ? Zc.redInk : (c.availability == Availability.available ? Zc.greenInk : Zc.ink3),
                    onTap: _busy ? null : () => _pick(c.extension, c.name),
                    trailing: Icon(widget.addCall ? Icons.call_rounded : Icons.arrow_forward_rounded, color: Zc.blueInk, size: 20),
                  ),
                if (people.isEmpty)
                  const Padding(
                    padding: EdgeInsets.all(20),
                    child: Text('Nobody found.', style: Tx.body),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
