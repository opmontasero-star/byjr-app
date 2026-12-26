import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'services/pager_api.dart';
import 'screens/auth_screen.dart';
import 'screens/home_screen.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await PagerApi.instance.init();
  runApp(const PagerApp());
}

class PagerApp extends StatefulWidget {
  const PagerApp({super.key});

  static _PagerAppState? of(BuildContext context) =>
      context.findAncestorStateOfType<_PagerAppState>();

  @override
  State<PagerApp> createState() => _PagerAppState();
}

class _PagerAppState extends State<PagerApp> {
  ThemeMode _themeMode = ThemeMode.dark;
  Color _accent = const Color(0xFF0EA5FF);
  String _wallpaper = 'byjr';
  bool _loading = true;
  bool _loggedIn = false;

  @override
  void initState() {
    super.initState();
    _restoreSession();
  }

  Future<void> _restoreSession() async {
    if (PagerApi.instance.token != null && PagerApi.instance.token!.isNotEmpty) {
      try {
        final res = await PagerApi.instance.request('GET', '/api/auth/me');
        PagerApi.instance.currentUser = res['user'];
        _applyUserTheme(res['user']['settings']);
        PagerApi.instance.connectWebSocket();
        _loggedIn = true;
      } catch (_) {
        await PagerApi.instance.saveToken(null);
        _loggedIn = false;
      }
    }
    if (mounted) setState(() => _loading = false);
  }

  void _applyUserTheme(dynamic settings) {
    if (settings is Map) {
      setState(() {
        _themeMode = settings['theme'] == 'light' ? ThemeMode.light : ThemeMode.dark;
      });
    }
  }

  void setThemeMode(ThemeMode mode) => setState(() => _themeMode = mode);
  void setWallpaper(String wp) => setState(() => _wallpaper = wp);
  String get wallpaper => _wallpaper;

  void onAuthSuccess() {
    _applyUserTheme(PagerApi.instance.currentUser?['settings']);
    setState(() => _loggedIn = true);
  }

  void onLogout() => setState(() => _loggedIn = false);

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'بيجر',
      debugShowCheckedModeBanner: false,
      locale: const Locale('ar'),
      supportedLocales: const [Locale('ar'), Locale('en')],
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      themeMode: _themeMode,
      theme: ThemeData(
        useMaterial3: true,
        brightness: Brightness.light,
        colorSchemeSeed: _accent,
      ),
      darkTheme: ThemeData(
        useMaterial3: true,
        brightness: Brightness.dark,
        colorSchemeSeed: _accent,
        scaffoldBackgroundColor: const Color(0xFF040B24),
      ),
      home: Directionality(
        textDirection: TextDirection.rtl,
        child: _loading
            ? const Scaffold(body: Center(child: CircularProgressIndicator()))
            : _loggedIn
                ? HomeScreen(onLogout: onLogout)
                : AuthScreen(onAuthSuccess: onAuthSuccess),
      ),
    );
  }
}
