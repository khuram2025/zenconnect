import 'package:material_ui/material_ui.dart';

import '../../core/models.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';

int availabilityRank(Colleague c) => c.onCall
    ? 1
    : switch (c.availability) {
        Availability.available => 0,
        Availability.busy || Availability.dnd => 2,
        Availability.away => 3,
        Availability.offline => 4,
      };

String colleagueStatus(Colleague c) {
  if (c.activity == 'on_call') return 'On a call';
  if (c.activity == 'ringing') return 'Ringing';
  if (c.activity == 'on_hold') return 'On a call (hold)';
  final t = c.statusText;
  if (t != null && t.isNotEmpty) return t;
  return availabilityWords(c.availability);
}

/// Colleagues with live presence; tap to call their extension.
class TeamTab extends StatefulWidget {
  const TeamTab({super.key});
  @override
  State<TeamTab> createState() => _TeamTabState();
}

class _TeamTabState extends State<TeamTab> {
  String _q = '';

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final people = s.colleagues.where((c) => !c.isMe).toList()
      ..sort((a, b) {
        final r = availabilityRank(a).compareTo(availabilityRank(b));
        return r != 0 ? r : a.name.toLowerCase().compareTo(b.name.toLowerCase());
      });
    final free = people.where((c) => c.availability == Availability.available && !c.onCall).length;
    final q = _q.trim().toLowerCase();
    final shown = q.isEmpty ? people : people.where((c) => c.name.toLowerCase().contains(q) || c.extension.startsWith(q)).toList();
    return SafeArea(
      child: RefreshIndicator(
        onRefresh: s.refresh,
        child: ListView(
          padding: const EdgeInsets.only(bottom: 16),
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 16, 20, 0),
              child: Row(
                children: [
                  const Expanded(child: Text('Team', style: Tx.title)),
                  if (s.account?.demo == true) const DemoBadge(),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 2, 20, 12),
              child: Text('${people.length} people · $free free', style: Tx.body),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 20),
              child: TextField(
                onChanged: (v) => setState(() => _q = v),
                decoration: const InputDecoration(
                  prefixIcon: Icon(Icons.search_rounded),
                  hintText: 'Search name or extension',
                  contentPadding: EdgeInsets.symmetric(vertical: 10),
                ),
              ),
            ),
            const SizedBox(height: 8),
            if (shown.isEmpty)
              Padding(
                padding: const EdgeInsets.all(32),
                child: Center(child: Text(s.loadError ?? 'Nobody found.', style: Tx.body)),
              )
            else
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                child: ZCard(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Column(children: [for (final c in shown) _row(c)]),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _row(Colleague c) {
    final status = colleagueStatus(c);
    final color = c.onCall ? Zc.redInk : (c.availability == Availability.available ? Zc.greenInk : Zc.ink3);
    return ZRow(
      leading: Avatar(c.name, size: 42, presence: c.onCall ? Availability.busy : c.availability),
      title: c.label == null ? c.name : '${c.name} · ${c.label}',
      subtitle: '${c.extension} · $status',
      subtitleColor: color,
      trailing: IconButton(
        tooltip: 'Call ${c.name}',
        icon: const Icon(Icons.call_rounded, color: Zc.blueInk),
        onPressed: () async {
          try {
            await AppScope.read(context).call(c.extension);
          } on PhoneException catch (e) {
            if (mounted) showMessage(context, e.message);
          }
        },
      ),
    );
  }
}
