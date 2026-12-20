import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'desk.dart';
import 'live.dart';
import 'phone.dart';
import 'prefs.dart';
import 'setup.dart';
import 'theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  prefs.load();
  runApp(ZenApp(phone: Phone()..init()));
}

class ZenApp extends StatelessWidget {
  final Phone phone;
  const ZenApp({super.key, required this.phone});
  @override
  Widget build(BuildContext context) => ListenableBuilder(
      listenable: prefs,
      builder: (_, __) => MaterialApp(
          debugShowCheckedModeBanner: false,
          title: 'ZenConnect',
          locale: Locale(prefs.language),
          supportedLocales: const [Locale('en'), Locale('ar')],
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          themeMode: prefs.mode,
          theme: zenTheme(Zc.light, Brightness.light),
          darkTheme: zenTheme(Zc.dark, Brightness.dark),
          builder: (context, child) => AnnotatedRegion<SystemUiOverlayStyle>(
              value: statusBar(Theme.of(context).brightness), child: child!),
          home: Home(phone)));
}

class Home extends StatelessWidget {
  final Phone phone;
  const Home(this.phone, {super.key});
  @override
  Widget build(BuildContext context) => ListenableBuilder(
      listenable: Listenable.merge([phone, prefs]),
      builder: (_, __) {
        if (phone.loading) {
          return const Scaffold(
              body: Center(child: CircularProgressIndicator()));
        }
        if (!phone.loggedIn) return Access(phone);
        // The desk stays underneath, so a call ends where it started. An open
        // sheet or question closes, or it would cover the ringing screen.
        final live = phone.active != null || phone.parked != null;
        if (live && Navigator.of(context).canPop()) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (context.mounted) {
              Navigator.of(context).popUntil((route) => route.isFirst);
            }
          });
        }
        return Stack(children: [
          Offstage(
              offstage: live,
              child: TickerMode(enabled: !live, child: Desk(phone))),
          if (live) Live(phone)
        ]);
      });
}
