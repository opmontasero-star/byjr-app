import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';
import '../services/pager_api.dart';

class AuthScreen extends StatefulWidget {
  final VoidCallback onAuthSuccess;
  const AuthScreen({super.key, required this.onAuthSuccess});

  @override
  State<AuthScreen> createState() => _AuthScreenState();
}

class _AuthScreenState extends State<AuthScreen> {
  bool _isRegister = true;
  bool _busy = false;
  final _nameCtrl = TextEditingController();
  final _numberCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  final _serverCtrl = TextEditingController(text: PagerApi.instance.serverUrl);

  Future<void> _submit() async {
    setState(() => _busy = true);
    try {
      await PagerApi.instance.setServerUrl(_serverCtrl.text);
      if (_isRegister) {
        final res = await PagerApi.instance.register(
          _nameCtrl.text.trim(),
          _passCtrl.text,
        );
        final num = res['user']['pager_number'].toString();
        if (!mounted) return;
        await showDialog(
          context: context,
          barrierDismissible: false,
          builder: (_) => AlertDialog(
            title: const Text('🎉 مرحباً بك في بيجر!'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Text('رقمك العشوائي الخاص المكون من 9 أرقام هو:'),
                const SizedBox(height: 12),
                SelectableText(
                  num,
                  style: const TextStyle(
                    fontSize: 26,
                    fontWeight: FontWeight.bold,
                    letterSpacing: 3,
                    color: Color(0xFF00C896),
                  ),
                ),
                const SizedBox(height: 12),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                  children: [
                    OutlinedButton.icon(
                      icon: const Icon(Icons.copy, size: 18),
                      label: const Text('نسخ'),
                      onPressed: () {
                        Clipboard.setData(ClipboardData(text: num));
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('تم نسخ الرقم')),
                        );
                      },
                    ),
                    OutlinedButton.icon(
                      icon: const Icon(Icons.share, size: 18),
                      label: const Text('مشاركة'),
                      onPressed: () => Share.share('رقمي في تطبيق بيجر هو: $num'),
                    ),
                  ],
                ),
              ],
            ),
            actions: [
              FilledButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('ابدأ الاستخدام'),
              ),
            ],
          ),
        );
      } else {
        await PagerApi.instance.login(_numberCtrl.text.trim(), _passCtrl.text);
      }
      widget.onAuthSuccess();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Card(
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    ClipRRect(
                      borderRadius: BorderRadius.circular(20),
                      child: Image.asset('assets/logo.jpg', width: 84, height: 84, fit: BoxFit.cover),
                    ),
                    const SizedBox(height: 10),
                    const Text(
                      'بيجر • Byjr',
                      style: TextStyle(fontSize: 28, fontWeight: FontWeight.bold, color: Color(0xFF0EA5FF)),
                    ),
                    const SizedBox(height: 4),
                    const Text(
                      'محادثات واتصال صوت وفيديو برقمك الخاص (9 أرقام)',
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 20),
                    SegmentedButton<bool>(
                      segments: const [
                        ButtonSegment(value: true, label: Text('إنشاء حساب')),
                        ButtonSegment(value: false, label: Text('تسجيل الدخول')),
                      ],
                      selected: {_isRegister},
                      onSelectionChanged: (s) => setState(() => _isRegister = s.first),
                    ),
                    const SizedBox(height: 18),
                    if (_isRegister)
                      TextField(
                        controller: _nameCtrl,
                        decoration: const InputDecoration(
                          labelText: 'اسم الملف الشخصي',
                          border: OutlineInputBorder(),
                        ),
                      )
                    else
                      TextField(
                        controller: _numberCtrl,
                        keyboardType: TextInputType.number,
                        maxLength: 9,
                        decoration: const InputDecoration(
                          labelText: 'رقم بيجر (9 أرقام)',
                          border: OutlineInputBorder(),
                        ),
                      ),
                    const SizedBox(height: 14),
                    TextField(
                      controller: _passCtrl,
                      obscureText: true,
                      decoration: const InputDecoration(
                        labelText: 'كلمة السر',
                        border: OutlineInputBorder(),
                      ),
                    ),
                    const SizedBox(height: 18),
                    SizedBox(
                      width: double.infinity,
                      height: 48,
                      child: FilledButton(
                        onPressed: _busy ? null : _submit,
                        child: _busy
                            ? const CircularProgressIndicator(strokeWidth: 2)
                            : Text(_isRegister ? 'إنشاء حساب والحصول على رقمي' : 'تسجيل الدخول'),
                      ),
                    ),
                    const SizedBox(height: 14),
                    ExpansionTile(
                      title: const Text('إعدادات الخادم (للربط عبر الإنترنت)', style: TextStyle(fontSize: 13)),
                      children: [
                        TextField(
                          controller: _serverCtrl,
                          textDirection: TextDirection.ltr,
                          decoration: const InputDecoration(
                            labelText: 'رابط خادم بيجر',
                            hintText: 'https://your-pager-server.onrender.com',
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
