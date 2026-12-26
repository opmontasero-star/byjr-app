import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class PagerApi {
  static final PagerApi instance = PagerApi._();
  PagerApi._();

  // Default for Android Emulator -> host machine. Change in app settings to your cloud server URL!
  String serverUrl = 'http://10.0.2.2:8080';
  String? token;
  Map<String, dynamic>? currentUser;

  WebSocketChannel? _channel;
  final StreamController<Map<String, dynamic>> _wsEvents =
      StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get events => _wsEvents.stream;

  Future<void> init() async {
    final prefs = await SharedPreferences.getInstance();
    serverUrl = prefs.getString('pager_server_url') ?? serverUrl;
    token = prefs.getString('pager_token');
  }

  Future<void> setServerUrl(String url) async {
    serverUrl = url.trim().replaceAll(RegExp(r'/+$'), '');
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('pager_server_url', serverUrl);
  }

  Future<void> saveToken(String? newToken) async {
    token = newToken;
    final prefs = await SharedPreferences.getInstance();
    if (newToken == null || newToken.isEmpty) {
      await prefs.remove('pager_token');
    } else {
      await prefs.setString('pager_token', newToken);
    }
  }

  Map<String, String> _headers({bool jsonBody = true}) {
    final h = <String, String>{};
    if (jsonBody) h['Content-Type'] = 'application/json';
    if (token != null && token!.isNotEmpty) {
      h['Authorization'] = 'Bearer $token';
    }
    return h;
  }

  Future<Map<String, dynamic>> request(
    String method,
    String path, {
    Map<String, dynamic>? body,
  }) async {
    final uri = Uri.parse('$serverUrl$path');
    late http.Response res;
    if (method == 'GET') {
      res = await http.get(uri, headers: _headers(jsonBody: false));
    } else if (method == 'POST') {
      res = await http.post(uri, headers: _headers(), body: jsonEncode(body ?? {}));
    } else if (method == 'PUT') {
      res = await http.put(uri, headers: _headers(), body: jsonEncode(body ?? {}));
    } else if (method == 'DELETE') {
      res = await http.delete(uri, headers: _headers(jsonBody: false));
    } else {
      throw Exception('Unsupported method');
    }

    final decoded = res.body.isNotEmpty ? jsonDecode(utf8.decode(res.bodyBytes)) : {};
    if (res.statusCode >= 400) {
      final msg = decoded is Map && decoded['detail'] != null
          ? decoded['detail'].toString()
          : 'حدث خطأ في الاتصال بالخادم';
      throw Exception(msg);
    }
    return decoded is Map<String, dynamic> ? decoded : {'data': decoded};
  }

  Future<Map<String, dynamic>> uploadMedia(
    int conversationId,
    String msgType,
    File file, {
    double duration = 0,
  }) async {
    final uri = Uri.parse('$serverUrl/api/conversations/$conversationId/media');
    final req = http.MultipartRequest('POST', uri);
    if (token != null) req.headers['Authorization'] = 'Bearer $token';
    req.fields['msg_type'] = msgType;
    req.fields['duration'] = duration.toString();
    req.files.add(await http.MultipartFile.fromPath('file', file.path));

    final streamed = await req.send();
    final res = await http.Response.fromStream(streamed);
    final decoded = jsonDecode(utf8.decode(res.bodyBytes));
    if (res.statusCode >= 400) {
      throw Exception(decoded['detail'] ?? 'فشل رفع الملف');
    }
    return decoded;
  }

  void connectWebSocket() {
    disconnectWebSocket();
    if (token == null || token!.isEmpty) return;
    final wsUrl = serverUrl.replaceFirst(RegExp(r'^http'), 'ws');
    _channel = WebSocketChannel.connect(Uri.parse('$wsUrl/ws?token=$token'));
    _channel!.stream.listen(
      (raw) {
        try {
          final data = jsonDecode(raw.toString());
          if (data is Map<String, dynamic>) {
            _wsEvents.add(data);
          }
        } catch (_) {}
      },
      onError: (_) {},
      onDone: () {},
    );
  }

  void sendWs(Map<String, dynamic> payload) {
    _channel?.sink.add(jsonEncode(payload));
  }

  void disconnectWebSocket() {
    _channel?.sink.close();
    _channel = null;
  }

  // Auth helpers
  Future<Map<String, dynamic>> register(String displayName, String password) async {
    final res = await request('POST', '/api/auth/register', body: {
      'display_name': displayName,
      'password': password,
      'device_name': 'Flutter Android/iOS',
    });
    await saveToken(res['token']);
    currentUser = res['user'];
    connectWebSocket();
    return res;
  }

  Future<Map<String, dynamic>> login(String pagerNumber, String password) async {
    final res = await request('POST', '/api/auth/login', body: {
      'pager_number': pagerNumber,
      'password': password,
      'device_name': 'Flutter Android/iOS',
    });
    await saveToken(res['token']);
    currentUser = res['user'];
    connectWebSocket();
    return res;
  }

  Future<void> logout() async {
    try {
      await request('POST', '/api/auth/logout');
    } catch (_) {}
    disconnectWebSocket();
    await saveToken(null);
    currentUser = null;
  }
}
