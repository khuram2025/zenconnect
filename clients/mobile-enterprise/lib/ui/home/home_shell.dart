import 'package:material_ui/material_ui.dart';

import '../../state/app_state.dart';
import '../../theme.dart';
import 'keypad.dart';
import 'me.dart';
import 'recents.dart';
import 'team.dart';

/// The four tabs: Keypad, Recents, Team, Me.
class HomeShell extends StatefulWidget {
  const HomeShell({super.key, this.initialTab = 0, this.now});
  final int initialTab;

  /// "Today" for Recents in screenshots.
  final DateTime? now;
  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  late int _tab = widget.initialTab;

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final missed = s.missedCount;
    return Scaffold(
      body: IndexedStack(
        index: _tab,
        children: [
          const KeypadTab(),
          RecentsTab(now: widget.now),
          const TeamTab(),
          const MeTab(),
        ],
      ),
      bottomNavigationBar: NavigationBarTheme(
        data: NavigationBarThemeData(
          backgroundColor: Colors.white,
          indicatorColor: Zc.blueSoft,
          labelTextStyle: WidgetStateProperty.resolveWith(
            (st) => TextStyle(
              fontSize: 12,
              fontWeight: st.contains(WidgetState.selected) ? FontWeight.w600 : FontWeight.w500,
              color: st.contains(WidgetState.selected) ? Zc.blueInk : Zc.ink3,
            ),
          ),
          iconTheme: WidgetStateProperty.resolveWith((st) => IconThemeData(color: st.contains(WidgetState.selected) ? Zc.blueInk : Zc.ink3)),
        ),
        child: NavigationBar(
          height: 68,
          selectedIndex: _tab,
          onDestinationSelected: (i) {
            setState(() => _tab = i);
            if (i == 1 && missed > 0) AppScope.read(context).api.markCallsSeen(s.account!.tenantId).ignore();
          },
          destinations: [
            const NavigationDestination(icon: Icon(Icons.dialpad_rounded), label: 'Keypad'),
            NavigationDestination(
              icon: Badge(isLabelVisible: missed > 0, label: Text('$missed'), backgroundColor: Zc.red, child: const Icon(Icons.schedule_rounded)),
              label: 'Recents',
            ),
            const NavigationDestination(icon: Icon(Icons.people_alt_rounded), label: 'Team'),
            const NavigationDestination(icon: Icon(Icons.person_rounded), label: 'Me'),
          ],
        ),
      ),
    );
  }
}
