import 'package:material_ui/material_ui.dart';

/// Colours from the approved design (ZenConnect mobile app design canvas): navy and blue, light screens for
/// everyday use and dark screens while a call is ringing or running. Text colours keep 4.5:1 on their backgrounds.
abstract final class Zc {
  static const bg = Color(0xFFF4F6FB);
  static const card = Color(0xFFFFFFFF);
  static const line = Color(0xFFE3E8F2);
  static const lineSoft = Color(0xFFEEF1F7);
  static const field = Color(0xFFCDD5E3);
  static const ink = Color(0xFF101728);
  static const ink2 = Color(0xFF56617A);
  static const ink3 = Color(0xFF5B6478);
  static const navy = Color(0xFF121A30);
  static const navyTop = Color(0xFF16213D);
  static const navyBottom = Color(0xFF0B1020);
  static const blue = Color(0xFF2563EB);
  static const blueInk = Color(0xFF1D4FCB);
  static const blueSoft = Color(0xFFEAF1FF);
  static const green = Color(0xFF0E9F6E);
  static const greenCall = Color(0xFF12B76A);
  static const greenInk = Color(0xFF08714D);
  static const greenSoft = Color(0xFFE3F7EE);
  static const red = Color(0xFFE5484D);
  static const redInk = Color(0xFFB42323);
  static const redSoft = Color(0xFFFDECEC);
  static const amberInk = Color(0xFF8A5A0B);
  static const amberSoft = Color(0xFFFFF4DC);
  static const violetInk = Color(0xFF6D28D9);
  static const violetSoft = Color(0xFFEFEBFF);
  static const onDark2 = Color(0xFFB9C3DA);
  static const onDark3 = Color(0xFFDCE3F1);

  /// Presence dots.
  static const available = Color(0xFF0E9F6E);
  static const busy = Color(0xFFD93636);
  static const away = Color(0xFF7C3AED);
  static const offline = Color(0xFF94A3B8);

  /// Avatar colours, picked from a name so the same person always gets the same one.
  static const avatars = [
    Color(0xFF5B4BD6),
    Color(0xFF0F766E),
    Color(0xFF2563EB),
    Color(0xFFB45309),
    Color(0xFFBE185D),
    Color(0xFF7C3AED),
    Color(0xFF475569),
    Color(0xFF9333EA),
  ];
  static Color avatarFor(String name) {
    var h = 0;
    for (final c in name.codeUnits) {
      h = (h * 31 + c) & 0x7fffffff;
    }
    return avatars[h % avatars.length];
  }

  static const darkGradient = LinearGradient(begin: Alignment.topCenter, end: Alignment.bottomCenter, colors: [navyTop, navyBottom]);
}

ThemeData zenTheme() {
  const font = 'Inter';
  final base = ThemeData(
    useMaterial3: true,
    fontFamily: font,
    scaffoldBackgroundColor: Zc.bg,
    colorScheme: ColorScheme.fromSeed(seedColor: Zc.blue, primary: Zc.blue, surface: Zc.card, error: Zc.redInk),
  );
  return base.copyWith(
    textTheme: base.textTheme.apply(bodyColor: Zc.ink, displayColor: Zc.ink, fontFamily: font),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        backgroundColor: Zc.blue,
        foregroundColor: Colors.white,
        minimumSize: const Size.fromHeight(54),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
        textStyle: const TextStyle(fontFamily: font, fontSize: 16, fontWeight: FontWeight.w600),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: Zc.ink,
        backgroundColor: Colors.white,
        minimumSize: const Size.fromHeight(54),
        side: const BorderSide(color: Color(0xFFD9E0EC)),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
        textStyle: const TextStyle(fontFamily: font, fontSize: 15, fontWeight: FontWeight.w600),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: Colors.white,
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: const BorderSide(color: Zc.field),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: const BorderSide(color: Zc.field),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: const BorderSide(color: Zc.blue, width: 2),
      ),
    ),
    snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating, backgroundColor: Zc.navy),
  );
}

/// Text styles used across screens.
abstract final class Tx {
  static const h1 = TextStyle(fontSize: 26, height: 32 / 26, fontWeight: FontWeight.w700, letterSpacing: -0.4, color: Zc.ink);
  static const title = TextStyle(fontSize: 28, fontWeight: FontWeight.w700, letterSpacing: -0.5, color: Zc.ink);
  static const body = TextStyle(fontSize: 14, height: 20 / 14, color: Zc.ink2);
  static const rowTitle = TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: Zc.ink);
  static const rowSub = TextStyle(fontSize: 12.5, color: Zc.ink3);
  static const section = TextStyle(fontSize: 12, fontWeight: FontWeight.w600, letterSpacing: 0.6, color: Zc.ink3);
  static const small = TextStyle(fontSize: 12.5, height: 18 / 12.5, color: Zc.ink3);
}
