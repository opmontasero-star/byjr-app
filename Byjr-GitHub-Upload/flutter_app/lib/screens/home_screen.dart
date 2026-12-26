import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';
import '../main.dart';
import '../services/pager_api.dart';
import 'chat_room_screen.dart';
import 'dialer_screen.dart';

class HomeScreen extends StatefulWidget {
  final VoidCallback onLogout;
  const HomeScreen({super.key, required this.onLogout});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  int _tabIndex = 0;
  List<dynamic> _conversations = [];
  List<dynamic> _calls = [];
  List<dynamic> _contacts = [];
  bool _selectMode = false;
  final Set<int> _selectedIds = {};
  StreamSubscription? _wsSub;

  @override
  void initState() {
    super.initState();
    _refreshAll();
    _wsSub = PagerApi.instance.events.listen((ev) {
      if (ev['event'] == 'new_message' || ev['event'] == 'conversation_updated') {
        _loadConversations();
      }
      if (ev['event'] == 'incoming_call' && mounted) {
        final caller = ev['caller'] ?? {};
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('📞 مكالمة واردة من ${caller['display_name'] ?? 'مستخدم'}')),
        );
        _loadCalls();
      }
    });
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    super.dispose();
  }

  Future<void> _refreshAll() async {
    await Future.wait([_loadConversations(), _loadCalls(), _loadContacts()]);
  }

  Future<void> _loadConversations() async {
    try {
      final res = await PagerApi.instance.request('GET', '/api/conversations');
      if (mounted) setState(() => _conversations = res['conversations'] ?? []);
    } catch (_) {}
  }

  Future<void> _loadCalls() async {
    try {
      final res = await PagerApi.instance.request('GET', '/api/calls');
      if (mounted) setState(() => _calls = res['calls'] ?? []);
    } catch (_) {}
  }

  Future<void> _loadContacts() async {
    try {
      final res = await PagerApi.instance.request('GET', '/api/contacts');
      if (mounted) setState(() => _contacts = res['contacts'] ?? []);
    } catch (_) {}
  }

  void _snack(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  Future<void> _openAddContactDialog([String prefill = '']) async {
    final nameCtrl = TextEditingController();
    final numCtrl = TextEditingController(text: prefill);
    await showDialog(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('إضافة جهة اتصال'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'الاسم')),
            const SizedBox(height: 10),
            TextField(
              controller: numCtrl,
              keyboardType: TextInputType.number,
              maxLength: 9,
              decoration: const InputDecoration(labelText: 'رقم المستخدم في بيجر (9 أرقام)'),
            ),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء')),
          FilledButton(
            onPressed: () async {
              try {
                final res = await PagerApi.instance.request('POST', '/api/contacts', body: {
                  'saved_name': nameCtrl.text.trim(),
                  'pager_number': numCtrl.text.trim(),
                });
                if (mounted) Navigator.pop(context);
                _snack(res['message'] ?? 'تمت الإضافة بنجاح');
                _loadContacts();
              } catch (e) {
                _snack(e.toString().replaceFirst('Exception: ', ''));
              }
            },
            child: const Text('حفظ'),
          ),
        ],
      ),
    );
  }

  Future<void> _openCreateGroupDialog() async {
    final titleCtrl = TextEditingController();
    final numsCtrl = TextEditingController();
    await showDialog(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('إنشاء مجموعة'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(controller: titleCtrl, decoration: const InputDecoration(labelText: 'اسم المجموعة')),
            const SizedBox(height: 10),
            TextField(
              controller: numsCtrl,
              decoration: const InputDecoration(labelText: 'أرقام الأعضاء (مفصولة بفاصلة)'),
            ),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء')),
          FilledButton(
            onPressed: () async {
              try {
                await PagerApi.instance.request('POST', '/api/conversations/group', body: {
                  'title': titleCtrl.text.trim(),
                  'member_numbers': numsCtrl.text.split(',').map((s) => s.trim()).where((s) => s.isNotEmpty).toList(),
                });
                if (mounted) Navigator.pop(context);
                _snack('تم إنشاء المجموعة');
                _loadConversations();
              } catch (e) {
                _snack(e.toString().replaceFirst('Exception: ', ''));
              }
            },
            child: const Text('إنشاء'),
          ),
        ],
      ),
    );
  }

  Future<void> _startCallByNumber(String number, String callType) async {
    try {
      await PagerApi.instance.request('POST', '/api/calls/start', body: {
        'target_pager_number': number,
        'call_type': callType,
      });
      _snack(callType == 'video' ? '📹 جاري بدء مكالمة الفيديو...' : '📞 جاري بدء المكالمة الصوتية...');
      _loadCalls();
    } catch (e) {
      _snack(e.toString().replaceFirst('Exception: ', ''));
    }
  }

  Future<void> _startCallByUserId(int userId, String callType) async {
    try {
      await PagerApi.instance.request('POST', '/api/calls/start', body: {
        'target_user_id': userId,
        'call_type': callType,
      });
      _snack(callType == 'video' ? '📹 جاري بدء مكالمة الفيديو...' : '📞 جاري بدء المكالمة الصوتية...');
      _loadCalls();
    } catch (e) {
      _snack(e.toString().replaceFirst('Exception: ', ''));
    }
  }

  void _openFabActionsSheet() {
    showModalBottomSheet(
      context: context,
      builder: (_) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.person_add, color: Color(0xFF00C896)),
              title: const Text('إضافة جهة اتصال'),
              subtitle: const Text('أضف مستخدماً مسجلاً برقمه المكون من 9 أرقام'),
              onTap: () {
                Navigator.pop(context);
                _openAddContactDialog();
              },
            ),
            ListTile(
              leading: const Icon(Icons.group_add, color: Color(0xFF00C896)),
              title: const Text('إنشاء مجموعة'),
              subtitle: const Text('محادثة جماعية جديدة'),
              onTap: () {
                Navigator.pop(context);
                _openCreateGroupDialog();
              },
            ),
            ListTile(
              leading: const Icon(Icons.video_call, color: Color(0xFF00C896)),
              title: const Text('مكالمة جماعية'),
              subtitle: const Text('بدء مكالمة صوتية أو فيديو جماعية'),
              onTap: () {
                Navigator.pop(context);
                _snack('اختر أي مجموعة من قائمة المحادثات واضغط على زر الاتصال');
              },
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final user = PagerApi.instance.currentUser ?? {};
    final myNum = user['pager_number']?.toString() ?? '';
    final titles = ['بيجر - الرسائل', 'سجل الاتصالات', 'جهات الاتصال', 'الإعدادات'];

    return Scaffold(
      appBar: AppBar(
        title: Text(_selectMode ? '${_selectedIds.length} محدد' : titles[_tabIndex]),
        actions: [
          if (_selectMode) ...[
            IconButton(
              icon: const Icon(Icons.delete, color: Colors.redAccent),
              onPressed: () async {
                await PagerApi.instance.request('POST', '/api/conversations/delete-bulk', body: {
                  'conversation_ids': _selectedIds.toList(),
                });
                setState(() {
                  _selectMode = false;
                  _selectedIds.clear();
                });
                _loadConversations();
              },
            ),
            IconButton(
              icon: const Icon(Icons.close),
              onPressed: () => setState(() {
                _selectMode = false;
                _selectedIds.clear();
              }),
            ),
          ] else if (_tabIndex == 0)
            PopupMenuButton<String>(
              onSelected: (v) async {
                if (v == 'new_chat') _openAddContactDialog();
                if (v == 'new_group') _openCreateGroupDialog();
                if (v == 'theme') {
                  final isDark = Theme.of(context).brightness == Brightness.dark;
                  PagerApp.of(context)?.setThemeMode(isDark ? ThemeMode.light : ThemeMode.dark);
                }
                if (v == 'select_all') {
                  setState(() {
                    _selectMode = true;
                    _selectedIds.addAll(_conversations.map((c) => c['id'] as int));
                  });
                }
                if (v == 'delete_all') {
                  await PagerApi.instance.request('POST', '/api/conversations/delete-bulk', body: {'delete_all': true});
                  _loadConversations();
                  _snack('تم حذف جميع المحادثات');
                }
              },
              itemBuilder: (_) => const [
                PopupMenuItem(value: 'new_chat', child: Text('إنشاء محادثة جديدة')),
                PopupMenuItem(value: 'new_group', child: Text('إنشاء مجموعة')),
                PopupMenuItem(value: 'theme', child: Text('تبديل المظهر (فاتح / داكن)')),
                PopupMenuItem(value: 'select_all', child: Text('تحديد الكل')),
                PopupMenuItem(value: 'delete_all', child: Text('حذف الكل')),
              ],
            ),
        ],
      ),
      body: IndexedStack(
        index: _tabIndex,
        children: [
          // TAB 1: CHATS
          RefreshIndicator(
            onRefresh: _loadConversations,
            child: ListView.builder(
              itemCount: _conversations.length,
              itemBuilder: (_, i) {
                final c = _conversations[i];
                final id = c['id'] as int;
                final last = c['last_message'];
                return ListTile(
                  leading: _selectMode
                      ? Checkbox(
                          value: _selectedIds.contains(id),
                          onChanged: (v) => setState(() {
                            if (v == true) {
                              _selectedIds.add(id);
                            } else {
                              _selectedIds.remove(id);
                            }
                          }),
                        )
                      : CircleAvatar(
                          backgroundColor: const Color(0xFF00C896),
                          child: Text((c['title'] ?? 'ب').toString().substring(0, 1)),
                        ),
                  title: Row(
                    children: [
                      Flexible(child: Text(c['title'] ?? '', overflow: TextOverflow.ellipsis)),
                      if (c['is_verified'] == true) ...[
                        const SizedBox(width: 4),
                        const Icon(Icons.verified, size: 16, color: Color(0xFF0EA5FF)),
                      ],
                    ],
                  ),
                  subtitle: Text(last != null ? (last['preview'] ?? '') : (c['subtitle'] ?? '')),
                  onTap: () {
                    if (_selectMode) {
                      setState(() {
                        if (_selectedIds.contains(id)) {
                          _selectedIds.remove(id);
                        } else {
                          _selectedIds.add(id);
                        }
                      });
                    } else {
                      Navigator.push(
                        context,
                        MaterialPageRoute(
                          builder: (_) => ChatRoomScreen(
                            conversation: c,
                            onCall: _startCallByUserId,
                          ),
                        ),
                      ).then((_) => _loadConversations());
                    }
                  },
                );
              },
            ),
          ),

          // TAB 2: CALLS
          RefreshIndicator(
            onRefresh: _loadCalls,
            child: ListView.builder(
              itemCount: _calls.length,
              itemBuilder: (_, i) {
                final c = _calls[i];
                return ListTile(
                  leading: Icon(
                    c['call_type'].toString().contains('video') ? Icons.videocam : Icons.call,
                    color: const Color(0xFF00C896),
                  ),
                  title: Text(c['peer_name'] ?? 'مستخدم'),
                  subtitle: Text('${c['peer_number'] ?? ''} • ${c['started_at'] ?? ''}'),
                );
              },
            ),
          ),

          // TAB 3: CONTACTS
          RefreshIndicator(
            onRefresh: _loadContacts,
            child: ListView(
              children: [
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Row(
                    children: [
                      Expanded(
                        child: FilledButton.icon(
                          onPressed: () => _openAddContactDialog(),
                          icon: const Icon(Icons.person_add),
                          label: const Text('إضافة جهة اتصال'),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () => Share.share(
                            'حمّل تطبيق بيجر (Byjr) للأندرويد وتواصل معي!\nرقمي: $myNum\nرابط التحميل:\n${PagerApi.instance.serverUrl}/download',
                          ),
                          icon: const Icon(Icons.share),
                          label: const Text('دعوة مستخدمين'),
                        ),
                      ),
                    ],
                  ),
                ),
                ..._contacts.map((c) => ListTile(
                      leading: CircleAvatar(child: Text((c['saved_name'] ?? 'م').toString().substring(0, 1))),
                      title: Text(c['saved_name'] ?? ''),
                      subtitle: Text(c['pager_number'] ?? ''),
                      trailing: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          IconButton(
                            icon: const Icon(Icons.chat),
                            onPressed: () async {
                              final res = await PagerApi.instance.request('POST', '/api/conversations/direct', body: {
                                'target_user_id': c['user_id'],
                              });
                              if (!mounted) return;
                              Navigator.push(
                                context,
                                MaterialPageRoute(
                                  builder: (_) => ChatRoomScreen(
                                    conversation: res['conversation'],
                                    onCall: _startCallByUserId,
                                  ),
                                ),
                              );
                            },
                          ),
                          IconButton(
                            icon: const Icon(Icons.call),
                            onPressed: () => _startCallByUserId(c['user_id'], 'audio'),
                          ),
                          IconButton(
                            icon: Icon(c['is_blocked'] == true ? Icons.lock_open : Icons.block),
                            onPressed: () async {
                              if (c['is_blocked'] == true) {
                                await PagerApi.instance.request('DELETE', '/api/blocks/${c['user_id']}');
                              } else {
                                await PagerApi.instance.request('POST', '/api/blocks/${c['user_id']}');
                              }
                              _loadContacts();
                            },
                          ),
                        ],
                      ),
                    )),
              ],
            ),
          ),

          // TAB 4: SETTINGS
          ListView(
            children: [
              Card(
                margin: const EdgeInsets.all(12),
                child: ListTile(
                  leading: const CircleAvatar(
                    radius: 26,
                    backgroundColor: Color(0xFF00C896),
                    child: Icon(Icons.person, color: Colors.black),
                  ),
                  title: Row(
                    children: [
                      Flexible(
                        child: Text(
                          user['display_name'] ?? 'مستخدم بيجر',
                          style: const TextStyle(fontWeight: FontWeight.bold),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (user['is_verified'] == true) ...[
                        const SizedBox(width: 6),
                        const Icon(Icons.verified, size: 18, color: Color(0xFF0EA5FF)),
                      ],
                    ],
                  ),
                  subtitle: Text('رقمي: $myNum'),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        icon: const Icon(Icons.copy),
                        onPressed: () {
                          Clipboard.setData(ClipboardData(text: myNum));
                          _snack('تم نسخ الرقم');
                        },
                      ),
                      IconButton(
                        icon: const Icon(Icons.share),
                        onPressed: () => Share.share('رقمي في تطبيق بيجر هو: $myNum'),
                      ),
                    ],
                  ),
                ),
              ),
              ListTile(
                leading: const Icon(Icons.bookmark, color: Colors.blue),
                title: const Text('رسائل شخصية'),
                subtitle: const Text('راسل نفسك واحفظ ملاحظاتك'),
                onTap: () async {
                  final res = await PagerApi.instance.request('POST', '/api/conversations/self');
                  if (!mounted) return;
                  Navigator.push(
                    context,
                    MaterialPageRoute(builder: (_) => ChatRoomScreen(conversation: res['conversation'])),
                  );
                },
              ),
              ListTile(
                leading: const Icon(Icons.share, color: Colors.green),
                title: const Text('دعوة الأصدقاء'),
                onTap: () => Share.share('تواصل معي على تطبيق بيجر! رقمي هو: $myNum'),
              ),
              ListTile(
                leading: const Icon(Icons.brightness_6, color: Color(0xFF0EA5FF)),
                title: const Text('المظهر وخلفية المحادثة'),
                subtitle: const Text('تغيير خلفية المحادثة والوضع الفاتح أو الداكن'),
                onTap: () {
                  showModalBottomSheet(
                    context: context,
                    builder: (_) => SafeArea(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const Text('المظهر وخلفية المحادثة',
                                style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold)),
                            const SizedBox(height: 12),
                            SwitchListTile(
                              title: const Text('الوضع الداكن (بيجر الأزرق)'),
                              value: Theme.of(context).brightness == Brightness.dark,
                              onChanged: (dark) {
                                PagerApp.of(context)?.setThemeMode(dark ? ThemeMode.dark : ThemeMode.light);
                                Navigator.pop(context);
                              },
                            ),
                            const SizedBox(height: 8),
                            const Text('اختر خلفية المحادثة:', style: TextStyle(fontWeight: FontWeight.w600)),
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 8,
                              children: [
                                for (final wp in const [
                                  ('byjr', 'بيجر الرئيسية'),
                                  ('ocean', 'محيطي'),
                                  ('midnight', 'ليلي'),
                                  ('emerald', 'زمردي'),
                                  ('sand', 'رملي'),
                                ])
                                  ChoiceChip(
                                    label: Text(wp.$2),
                                    selected: (PagerApp.of(context)?.wallpaper ?? 'byjr') == wp.$1,
                                    onSelected: (_) async {
                                      PagerApp.of(context)?.setWallpaper(wp.$1);
                                      try {
                                        await PagerApi.instance.request('PUT', '/api/profile', body: {
                                          'settings': {'wallpaper': wp.$1},
                                        });
                                      } catch (_) {}
                                      if (context.mounted) Navigator.pop(context);
                                      _snack('تم تغيير خلفية المحادثة إلى ${wp.$2}');
                                    },
                                  ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                },
              ),
              ListTile(
                leading: const Icon(Icons.logout, color: Colors.redAccent),
                title: const Text('تسجيل الخروج'),
                onTap: () async {
                  await PagerApi.instance.logout();
                  widget.onLogout();
                },
              ),
            ],
          ),
        ],
      ),
      floatingActionButton: _tabIndex == 0
          ? FloatingActionButton(
              onPressed: _openFabActionsSheet,
              child: const Icon(Icons.add),
            )
          : _tabIndex == 1
              ? FloatingActionButton(
                  onPressed: () {
                    Navigator.push(
                      context,
                      MaterialPageRoute(
                        builder: (_) => DialerScreen(
                          onStartCall: _startCallByNumber,
                          onAddContact: _openAddContactDialog,
                        ),
                      ),
                    );
                  },
                  child: const Icon(Icons.dialpad),
                )
              : null,
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tabIndex,
        onDestinationSelected: (i) => setState(() => _tabIndex = i),
        destinations: const [
          NavigationDestination(icon: Icon(Icons.chat), label: 'الرسائل'),
          NavigationDestination(icon: Icon(Icons.call), label: 'الاتصالات'),
          NavigationDestination(icon: Icon(Icons.contacts), label: 'جهات الاتصال'),
          NavigationDestination(icon: Icon(Icons.settings), label: 'الإعدادات'),
        ],
      ),
    );
  }
}
