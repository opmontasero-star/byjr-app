import 'dart:async';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import '../services/pager_api.dart';

class ChatRoomScreen extends StatefulWidget {
  final Map<String, dynamic> conversation;
  final Future<void> Function(int targetUserId, String callType)? onCall;

  const ChatRoomScreen({super.key, required this.conversation, this.onCall});

  @override
  State<ChatRoomScreen> createState() => _ChatRoomScreenState();
}

class _ChatRoomScreenState extends State<ChatRoomScreen> {
  final _msgCtrl = TextEditingController();
  final _scrollCtrl = ScrollController();
  List<dynamic> _messages = [];
  StreamSubscription? _wsSub;
  bool _isBlocked = false;

  int get _convId => widget.conversation['id'];

  @override
  void initState() {
    super.initState();
    _isBlocked = widget.conversation['is_blocked'] == true;
    _loadMessages();
    _wsSub = PagerApi.instance.events.listen((ev) {
      if (ev['event'] == 'new_message' && ev['conversation_id'] == _convId) {
        if (mounted) {
          setState(() => _messages.add(ev['message']));
          _scrollToBottom();
        }
      }
    });
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    _msgCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scrollCtrl.hasClients) {
        _scrollCtrl.jumpTo(_scrollCtrl.position.maxScrollExtent);
      }
    });
  }

  Future<void> _loadMessages() async {
    try {
      final res = await PagerApi.instance.request('GET', '/api/conversations/$_convId/messages');
      if (mounted) {
        setState(() => _messages = res['messages'] ?? []);
        _scrollToBottom();
      }
    } catch (_) {}
  }

  Future<void> _sendText() async {
    final text = _msgCtrl.text.trim();
    if (text.isEmpty) return;
    _msgCtrl.clear();
    try {
      await PagerApi.instance.request('POST', '/api/conversations/$_convId/messages', body: {
        'content': text,
      });
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
        );
      }
    }
  }

  Future<void> _pickMedia(bool isVideo) async {
    final picker = ImagePicker();
    final picked = isVideo
        ? await picker.pickVideo(source: ImageSource.gallery)
        : await picker.pickImage(source: ImageSource.gallery);
    if (picked == null) return;
    try {
      await PagerApi.instance.uploadMedia(
        _convId,
        isVideo ? 'video' : 'image',
        File(picked.path),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
        );
      }
    }
  }

  Future<void> _toggleBlock() async {
    final peer = widget.conversation['peer'];
    if (peer == null) return;
    final peerId = peer['id'];
    try {
      if (_isBlocked) {
        await PagerApi.instance.request('DELETE', '/api/blocks/$peerId');
      } else {
        await PagerApi.instance.request('POST', '/api/blocks/$peerId');
      }
      if (mounted) setState(() => _isBlocked = !_isBlocked);
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    final isSelf = widget.conversation['type'] == 'self';
    final peer = widget.conversation['peer'];

    return Scaffold(
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Flexible(
                  child: Text(
                    widget.conversation['title'] ?? 'محادثة',
                    style: const TextStyle(fontSize: 16),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (widget.conversation['is_verified'] == true) ...[
                  const SizedBox(width: 5),
                  const Icon(Icons.verified, size: 18, color: Color(0xFF0EA5FF)),
                ],
              ],
            ),
            Text(
              widget.conversation['subtitle'] ?? '',
              style: const TextStyle(fontSize: 12, color: Color(0xFF0EA5FF)),
            ),
          ],
        ),
        actions: [
          if (!isSelf && peer != null) ...[
            IconButton(
              icon: const Icon(Icons.call),
              onPressed: () => widget.onCall?.call(peer['id'], 'audio'),
            ),
            IconButton(
              icon: const Icon(Icons.videocam),
              onPressed: () => widget.onCall?.call(peer['id'], 'video'),
            ),
            PopupMenuButton<String>(
              onSelected: (v) {
                if (v == 'block') _toggleBlock();
              },
              itemBuilder: (_) => [
                PopupMenuItem(
                  value: 'block',
                  child: Text(_isBlocked ? 'إلغاء حظر المستخدم' : 'حظر المستخدم'),
                ),
              ],
            ),
          ]
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: ListView.builder(
              controller: _scrollCtrl,
              padding: const EdgeInsets.all(12),
              itemCount: _messages.length,
              itemBuilder: (_, i) {
                final m = _messages[i];
                final isMine = m['is_mine'] == true;
                final msgType = m['msg_type'] ?? 'text';
                if (msgType == 'system') {
                  return Center(
                    child: Chip(label: Text(m['content'] ?? '', style: const TextStyle(fontSize: 12))),
                  );
                }
                return Align(
                  alignment: isMine ? Alignment.centerRight : Alignment.centerLeft,
                  child: Container(
                    margin: const EdgeInsets.symmetric(vertical: 4),
                    padding: const EdgeInsets.all(10),
                    constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.78),
                    decoration: BoxDecoration(
                      color: isMine
                          ? const Color(0xFF005C4B)
                          : Theme.of(context).colorScheme.surfaceContainerHighest,
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        if (msgType == 'image' && (m['media_url'] ?? '').toString().isNotEmpty)
                          ClipRRect(
                            borderRadius: BorderRadius.circular(8),
                            child: Image.network(
                              '${PagerApi.instance.serverUrl}${m['media_url']}',
                              height: 180,
                              fit: BoxFit.cover,
                            ),
                          ),
                        if (msgType == 'video')
                          const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [Icon(Icons.videocam), SizedBox(width: 6), Text('رسالة فيديو')],
                          ),
                        if (msgType == 'voice')
                          const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [Icon(Icons.mic), SizedBox(width: 6), Text('رسالة صوتية')],
                          ),
                        if ((m['content'] ?? '').toString().isNotEmpty)
                          Text(m['content'].toString(), style: const TextStyle(fontSize: 15)),
                      ],
                    ),
                  ),
                );
              },
            ),
          ),
          SafeArea(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              child: Row(
                children: [
                  IconButton(
                    icon: const Icon(Icons.photo),
                    tooltip: 'إرسال صورة',
                    onPressed: () => _pickMedia(false),
                  ),
                  IconButton(
                    icon: const Icon(Icons.video_library),
                    tooltip: 'إرسال فيديو',
                    onPressed: () => _pickMedia(true),
                  ),
                  Expanded(
                    child: TextField(
                      controller: _msgCtrl,
                      decoration: InputDecoration(
                        hintText: 'اكتب رسالة...',
                        border: OutlineInputBorder(borderRadius: BorderRadius.circular(24)),
                        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                      ),
                      onSubmitted: (_) => _sendText(),
                    ),
                  ),
                  const SizedBox(width: 6),
                  CircleAvatar(
                    backgroundColor: const Color(0xFF00C896),
                    child: IconButton(
                      icon: const Icon(Icons.send, color: Colors.black),
                      onPressed: _sendText,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
