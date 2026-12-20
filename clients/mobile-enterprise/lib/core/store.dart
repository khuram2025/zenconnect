import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'models.dart';

/// Where the account lives between launches. On the phone: the Keychain (iPhone) or the Keystore-backed
/// encrypted preferences (Android), never plain files.
abstract class AccountStore {
  Future<Account?> load();
  Future<void> save(Account a);
  Future<void> clear();
}

class SecureAccountStore implements AccountStore {
  SecureAccountStore([FlutterSecureStorage? s])
    : _s = s ?? const FlutterSecureStorage(iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device));
  final FlutterSecureStorage _s;
  static const _key = 'zc.account.v1';

  @override
  Future<Account?> load() async {
    final raw = await _s.read(key: _key);
    if (raw == null) return null;
    try {
      return Account.fromJson((jsonDecode(raw) as Map).cast<String, dynamic>());
    } catch (_) {
      await _s.delete(key: _key);
      return null;
    }
  }

  @override
  Future<void> save(Account a) => _s.write(key: _key, value: jsonEncode(a.toJson()));

  @override
  Future<void> clear() => _s.delete(key: _key);
}

class MemoryAccountStore implements AccountStore {
  MemoryAccountStore([this.account]);
  Account? account;
  @override
  Future<Account?> load() async => account;
  @override
  Future<void> save(Account a) async => account = a;
  @override
  Future<void> clear() async => account = null;
}
