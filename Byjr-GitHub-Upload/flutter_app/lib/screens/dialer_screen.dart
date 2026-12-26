import 'package:flutter/material.dart';
import '../services/pager_api.dart';

class DialerScreen extends StatefulWidget {
  final Future<void> Function(String number, String callType) onStartCall;
  final Future<void> Function(String prefillNumber) onAddContact;

  const DialerScreen({
    super.key,
    required this.onStartCall,
    required this.onAddContact,
  });

  @override
  State<DialerScreen> createState() => _DialerScreenState();
}

class _DialerScreenState extends State<DialerScreen> {
  String _digits = '';
  String? _lookupText;
  bool _lookupFound = false;

  void _append(String d) {
    if (_digits.length >= 9) return;
    setState(() => _digits += d);
    if (_digits.length == 9) _lookup();
  }

  void _backspace() {
    if (_digits.isEmpty) return;
    setState(() {
      _digits = _digits.substring(0, _digits.length - 1);
      _lookupText = null;
    });
  }

  Future<void> _lookup() async {
    try {
      final res = await PagerApi.instance.request('GET', '/api/users/lookup/$_digits');
      if (mounted) {
        setState(() {
          _lookupFound = true;
          _lookupText = '✅ مستخدم مسجل: ${res['user']['display_name']}';
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _lookupFound = false;
          _lookupText = '❌ هذا الرقم غير مسجل في تطبيق بيجر';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
    return Scaffold(
      appBar: AppBar(title: const Text('الاتصال برقم بيجر')),
      body: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(16),
                color: Theme.of(context).colorScheme.surfaceContainerHighest,
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      _digits.isEmpty ? 'أدخل رقم (9 أرقام)' : _digits,
                      textAlign: TextAlign.center,
                      textDirection: TextDirection.ltr,
                      style: const TextStyle(fontSize: 26, fontWeight: FontWeight.bold, letterSpacing: 2),
                    ),
                  ),
                  IconButton(onPressed: _backspace, icon: const Icon(Icons.backspace_outlined)),
                ],
              ),
            ),
            if (_lookupText != null)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Text(
                  _lookupText!,
                  style: TextStyle(
                    color: _lookupFound ? const Color(0xFF00C896) : Colors.redAccent,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            const SizedBox(height: 18),
            Expanded(
              child: Directionality(
                textDirection: TextDirection.ltr,
                child: GridView.builder(
                  itemCount: keys.length,
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 3,
                    mainAxisSpacing: 12,
                    crossAxisSpacing: 12,
                    childAspectRatio: 1.45,
                  ),
                  itemBuilder: (_, i) {
                    final k = keys[i];
                    return ElevatedButton(
                      onPressed: RegExp(r'^\d$').hasMatch(k) ? () => _append(k) : null,
                      style: ElevatedButton.styleFrom(
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                      ),
                      child: Text(k, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.bold)),
                    );
                  },
                ),
              ),
            ),
            Row(
              children: [
                Expanded(
                  child: FilledButton.icon(
                    onPressed: _digits.length == 9 ? () => widget.onStartCall(_digits, 'audio') : null,
                    icon: const Icon(Icons.call),
                    label: const Text('اتصال صوتي'),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: FilledButton.tonalIcon(
                    onPressed: _digits.length == 9 ? () => widget.onStartCall(_digits, 'video') : null,
                    icon: const Icon(Icons.videocam),
                    label: const Text('اتصال فيديو'),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            SizedBox(
              width: double.infinity,
              child: OutlinedButton.icon(
                onPressed: () => widget.onAddContact(_digits),
                icon: const Icon(Icons.person_add),
                label: const Text('إضافة هذا الرقم إلى جهات الاتصال'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
