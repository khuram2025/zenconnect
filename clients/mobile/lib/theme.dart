import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// The app's colours in dark and light. Screens read them with `context.z`.
class Zc extends ThemeExtension<Zc> {
  final Color bg,
      surface,
      raised,
      line,
      text,
      muted,
      accent,
      accentSoft,
      missed,
      missedSoft,
      warn,
      nav;
  const Zc(
      {required this.bg,
      required this.surface,
      required this.raised,
      required this.line,
      required this.text,
      required this.muted,
      required this.accent,
      required this.accentSoft,
      required this.missed,
      required this.missedSoft,
      required this.warn,
      required this.nav});

  static const mint = Color(0xff62efd4),
      onMint = Color(0xff06231f),
      danger = Color(0xffcf2f45),
      free = Color(0xff22b573),
      away = Color(0xffe0a03c);

  static const dark = Zc(
      bg: Color(0xff0b1626),
      surface: Color(0xff14253d),
      raised: Color(0xff1d3352),
      line: Color(0xff2b4668),
      text: Color(0xfff2f6fb),
      muted: Color(0xffa6b8cc),
      accent: mint,
      accentSoft: Color(0xff12352f),
      missed: Color(0xffff8f9a),
      missedSoft: Color(0xff3a1a26),
      warn: Color(0xffffc46b),
      nav: Color(0xff0e1c30));
  static const light = Zc(
      bg: Color(0xfff2f5fa),
      surface: Colors.white,
      raised: Color(0xffe3eaf4),
      line: Color(0xffc9d5e4),
      text: Color(0xff0b1626),
      muted: Color(0xff4e6178),
      accent: Color(0xff0a6b5d),
      accentSoft: Color(0xffd3f5ed),
      missed: Color(0xffb82339),
      missedSoft: Color(0xfffce4e7),
      warn: Color(0xff8a5a00),
      nav: Colors.white);

  @override
  Zc copyWith() => this;
  @override
  Zc lerp(Zc? other, double t) => other == null || t < .5 ? this : other;
}

extension ZcContext on BuildContext {
  Zc get z => Theme.of(this).extension<Zc>()!;
}

ThemeData zenTheme(Zc z, Brightness brightness) {
  final dark = brightness == Brightness.dark;
  OutlineInputBorder border(Color c) => OutlineInputBorder(
      borderRadius: BorderRadius.circular(16),
      borderSide: BorderSide(color: c, width: 1.5));
  return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      fontFamily: 'Inter',
      scaffoldBackgroundColor: z.bg,
      extensions: [z],
      cupertinoOverrideTheme: CupertinoThemeData(primaryColor: z.accent),
      colorScheme: ColorScheme.fromSeed(
          seedColor: Zc.mint,
          brightness: brightness,
          primary: z.accent,
          onPrimary: dark ? Zc.onMint : Colors.white,
          surface: z.surface,
          onSurface: z.text,
          onSurfaceVariant: z.muted,
          error: z.missed),
      appBarTheme: AppBarTheme(
          systemOverlayStyle: statusBar(brightness),
          backgroundColor: z.bg,
          foregroundColor: z.text),
      inputDecorationTheme: InputDecorationTheme(
          filled: true,
          fillColor: z.surface,
          labelStyle: TextStyle(color: z.muted),
          hintStyle: TextStyle(color: z.muted),
          prefixIconColor: z.muted,
          suffixIconColor: z.muted,
          contentPadding:
              const EdgeInsets.symmetric(horizontal: 18, vertical: 17),
          enabledBorder: border(z.line),
          focusedBorder: border(z.accent),
          border: border(z.line)),
      filledButtonTheme: FilledButtonThemeData(
          style: FilledButton.styleFrom(
              backgroundColor: Zc.mint,
              foregroundColor: Zc.onMint,
              disabledBackgroundColor: z.raised,
              disabledForegroundColor: z.muted,
              minimumSize: const Size(64, 56),
              shape: const StadiumBorder(),
              textStyle: const TextStyle(
                  fontFamily: 'Inter',
                  fontSize: 16,
                  fontWeight: FontWeight.w600))),
      outlinedButtonTheme: OutlinedButtonThemeData(
          style: OutlinedButton.styleFrom(
              foregroundColor: z.text,
              side: BorderSide(color: z.line, width: 1.5),
              minimumSize: const Size(64, 56),
              shape: const StadiumBorder(),
              textStyle: const TextStyle(
                  fontFamily: 'Inter',
                  fontSize: 16,
                  fontWeight: FontWeight.w600))),
      textButtonTheme: TextButtonThemeData(
          style: TextButton.styleFrom(
              foregroundColor: z.accent,
              minimumSize: const Size(48, 48),
              textStyle: const TextStyle(
                  fontFamily: 'Inter',
                  fontSize: 15,
                  fontWeight: FontWeight.w600))),
      bottomSheetTheme: BottomSheetThemeData(
          backgroundColor: z.surface,
          showDragHandle: true,
          dragHandleColor: z.line),
      dialogTheme: DialogThemeData(backgroundColor: z.surface),
      dividerTheme: DividerThemeData(color: z.line, space: 1, thickness: 1),
      navigationBarTheme: NavigationBarThemeData(
          height: 68,
          elevation: 0,
          backgroundColor: z.nav,
          surfaceTintColor: Colors.transparent,
          indicatorColor: z.accentSoft,
          iconTheme: WidgetStateProperty.resolveWith((s) => IconThemeData(
              size: 24,
              color: s.contains(WidgetState.selected) ? z.accent : z.muted)),
          labelTextStyle: WidgetStateProperty.resolveWith((s) => TextStyle(
              fontFamily: 'Inter',
              fontSize: 12,
              fontWeight: s.contains(WidgetState.selected)
                  ? FontWeight.w600
                  : FontWeight.w500,
              color: s.contains(WidgetState.selected) ? z.accent : z.muted))));
}

SystemUiOverlayStyle statusBar(Brightness b) => (b == Brightness.dark
        ? SystemUiOverlayStyle.light
        : SystemUiOverlayStyle.dark)
    .copyWith(statusBarColor: Colors.transparent);

TextStyle heading(BuildContext c, double size, [Color? color]) => TextStyle(
    fontSize: size,
    height: 1.15,
    fontWeight: FontWeight.w700,
    letterSpacing: Directionality.of(c) == TextDirection.rtl ? 0 : -size * .02,
    color: color ?? c.z.text);
