import 'package:material_ui/material_ui.dart';

import '../../core/models.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../widgets.dart';

enum RecentsFilter { all, missed, queues }

/// The person's calls from the phone system (every phone of theirs, not only this one), grouped by day.
class RecentsTab extends StatefulWidget {
  const RecentsTab({super.key, this.now});

  /// "Today" for screenshots; the clock otherwise.
  final DateTime? now;
  @override
  State<RecentsTab> createState() => _RecentsTabState();
}

class _RecentsTabState extends State<RecentsTab> {
  RecentsFilter _filter = RecentsFilter.all;

  String _day(DateTime t) {
    final now = widget.now ?? DateTime.now();
    final d = DateTime(t.year, t.month, t.day);
    final today = DateTime(now.year, now.month, now.day);
    final diff = today.difference(d).inDays;
    if (diff == 0) return 'Today';
    if (diff == 1) return 'Yesterday';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return '${d.day} ${months[d.month - 1]}';
  }

  Future<void> _callBack(CallRecord r) async {
    try {
      await AppScope.read(context).call(r.extension ?? r.number);
    } on PhoneException catch (e) {
      if (mounted) showMessage(context, e.message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final missed = s.missedCount;
    final rows = s.recents.where(
      (r) => switch (_filter) {
        RecentsFilter.all => true,
        RecentsFilter.missed => r.missed,
        RecentsFilter.queues => r.via != null && r.via!.isNotEmpty,
      },
    );
    final children = <Widget>[];
    String? day;
    for (final r in rows) {
      final d = _day(r.startedAt);
      if (d != day) {
        day = d;
        children.add(SectionLabel(d, padding: const EdgeInsets.fromLTRB(20, 16, 20, 6)));
      }
      children.add(_row(r));
    }
    return SafeArea(
      child: RefreshIndicator(
        onRefresh: s.refresh,
        child: CustomScrollView(
          slivers: [
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(20, 16, 20, 4),
                child: Row(
                  children: [
                    const Expanded(child: Text('Recents', style: Tx.title)),
                    if (s.account?.demo == true) const DemoBadge(),
                  ],
                ),
              ),
            ),
            SliverToBoxAdapter(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 4),
                child: Row(
                  children: [
                    _chip('All', RecentsFilter.all),
                    _chip(missed > 0 ? 'Missed · $missed' : 'Missed', RecentsFilter.missed),
                    _chip('Queues', RecentsFilter.queues),
                  ],
                ),
              ),
            ),
            if (children.isEmpty)
              SliverFillRemaining(
                hasScrollBody: false,
                child: Center(child: Text(s.loadError ?? (_filter == RecentsFilter.missed ? 'No missed calls.' : 'No calls yet.'), style: Tx.body)),
              )
            else
              SliverList.list(children: children),
            const SliverToBoxAdapter(child: SizedBox(height: 16)),
          ],
        ),
      ),
    );
  }

  Widget _chip(String label, RecentsFilter f) => Padding(
    padding: const EdgeInsets.only(right: 8),
    child: ChoiceChip(
      label: Text(label),
      selected: _filter == f,
      showCheckmark: false,
      onSelected: (_) => setState(() => _filter = f),
      selectedColor: Zc.navy,
      backgroundColor: Colors.white,
      side: BorderSide(color: _filter == f ? Zc.navy : Zc.line),
      labelStyle: TextStyle(fontFamily: 'Inter', color: _filter == f ? Colors.white : Zc.ink2, fontWeight: FontWeight.w600, fontSize: 13),
      shape: const StadiumBorder(),
    ),
  );

  Widget _row(CallRecord r) {
    final named = r.name != null && r.name!.isNotEmpty;
    final how = [
      if (r.via != null && r.via!.isNotEmpty) r.via!,
      if (r.via == null && r.extension != null) 'Ext ${r.extension}',
      if (r.via == null && r.extension == null && named) r.number,
      if (r.talkSeconds > 0) clock(Duration(seconds: r.talkSeconds)),
      if (r.missed) 'Missed',
    ].join(' · ');
    return Semantics(
      label:
          '${r.missed
              ? 'Missed call from'
              : r.direction == CallDirection.outgoing
              ? 'Call to'
              : 'Call from'} ${r.title}, ${timeOfDay(r.startedAt)}',
      button: true,
      excludeSemantics: true,
      child: ZRow(
        onTap: () => _callBack(r),
        leading: named
            ? Avatar(r.name!, size: 42)
            : Container(
                width: 42,
                height: 42,
                decoration: const BoxDecoration(color: Zc.lineSoft, shape: BoxShape.circle),
                child: const Icon(Icons.person_rounded, color: Zc.ink3),
              ),
        title: r.title,
        titleColor: r.missed ? Zc.redInk : null,
        subtitle: how.isEmpty ? null : how,
        trailing: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              r.missed
                  ? Icons.call_missed_rounded
                  : r.direction == CallDirection.outgoing
                  ? Icons.call_made_rounded
                  : Icons.call_received_rounded,
              size: 16,
              color: r.missed ? Zc.redInk : Zc.ink3,
            ),
            const SizedBox(width: 6),
            Text(timeOfDay(r.startedAt), style: Tx.rowSub),
          ],
        ),
      ),
    );
  }
}
