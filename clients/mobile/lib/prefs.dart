import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Choices kept on this phone: language, appearance and ringtone.
class Prefs extends ChangeNotifier {
  static const tones = ['zen', 'classic', 'soft', 'silent'];
  final storage = const FlutterSecureStorage(
      aOptions: AndroidOptions(encryptedSharedPreferences: true));
  String lang = '', theme = 'system', tone = 'zen';

  String get language => lang.isNotEmpty
      ? lang
      : WidgetsBinding.instance.platformDispatcher.locale.languageCode == 'ar'
          ? 'ar'
          : 'en';
  bool get arabic => language == 'ar';
  ThemeMode get mode => switch (theme) {
        'light' => ThemeMode.light,
        'dark' => ThemeMode.dark,
        _ => ThemeMode.system
      };

  Future<void> load() async {
    try {
      final l = await storage.read(key: 'pref.lang');
      final m = await storage.read(key: 'pref.theme');
      final r = await storage.read(key: 'pref.tone');
      if (['en', 'ar'].contains(l)) lang = l!;
      if (['light', 'dark', 'system'].contains(m)) theme = m!;
      if (tones.contains(r)) tone = r!;
      notifyListeners();
    } catch (_) {}
  }

  void set({String? lang, String? theme, String? tone}) {
    this.lang = lang ?? this.lang;
    this.theme = theme ?? this.theme;
    this.tone = tone ?? this.tone;
    notifyListeners();
    save('pref.lang', this.lang);
    save('pref.theme', this.theme);
    save('pref.tone', this.tone);
  }

  Future<void> save(String key, String value) async {
    try {
      await storage.write(key: key, value: value);
    } catch (_) {}
  }
}

final prefs = Prefs();
