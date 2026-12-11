import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:hankkojip/api.dart';

void main() {
  test('서버 주소 검증', () {
    for (final address in [
      'file:///tmp',
      'localhost:5000',
      'http://user:pass@host',
      'http://host/api',
    ]) {
      expect(() => Api(address), throwsFormatException);
    }
  });
  test('JSON 전송, 한글 응답, 서버 검증 오류 전달', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((request) async {
      expect(request.uri.path, '/api/jobs');
      final body = jsonDecode(await utf8.decoder.bind(request).join());
      expect(body['request_key'], 'same-key');
      request.response.statusCode = 409;
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode({'error': '이미 진행 중인 제조가 있습니다.'}));
      await request.response.close();
    });
    final api = Api('http://127.0.0.1:${server.port}');
    await expectLater(
      api.call('/jobs', method: 'POST', body: {'request_key': 'same-key'}),
      throwsA(
        isA<ApiException>().having(
          (e) => e.message,
          'message',
          contains('이미 진행 중'),
        ),
      ),
    );
  });

  test('실계량 요청과 중단 및 재료 수정은 제어 키 없이 전송', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final paths = <String>[];
    server.listen((request) async {
      expect(request.headers.value('X-UART-Control-Token'), isNull);
      paths.add(request.uri.path);
      await request.drain<void>();
      request.response.headers.contentType = ContentType.json;
      request.response.write('{}');
      await request.response.close();
    });
    final api = Api('http://127.0.0.1:${server.port}');
    await api.call('/jobs', method: 'POST', body: {'device_mode': 'uart'});
    await api.call('/jobs/test-job/stop', method: 'POST', body: {});
    await api.call('/slots/P1', method: 'PUT', body: {'available': true});
    expect(paths, ['/api/jobs', '/api/jobs/test-job/stop', '/api/slots/P1']);
  });
}
