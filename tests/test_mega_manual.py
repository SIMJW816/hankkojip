import json
import unittest

from tools.mega_manual import ManualLink


class FakePort:
    def __init__(self):
        self.frames = []
        self.read_buffer = bytearray()

    def write(self, data):
        packet = json.loads(data)
        self.frames.append(packet)
        if packet['command'] == 'GET_STATUS':
            status = dict(v=1, event='STATUS', session=packet['session'], seq=packet['seq'],
                          ready=False, safe=True, max_total_g=None, slots={}, job=None,
                          manual=None, level_raw=[5, 230], error_code='CONFIG')
            self.read_buffer.extend(b'{not-json}\n')
            self.read_buffer.extend(json.dumps(status).encode('ascii') + b'\n')
        return len(data)

    def read(self, size):
        # Exercise fragmented Serial reads rather than delivering a whole line at once.
        count = min(size, 7, len(self.read_buffer))
        data = bytes(self.read_buffer[:count])
        del self.read_buffer[:count]
        return data


class ManualLinkTests(unittest.TestCase):
    def test_status_ack_and_manual_command_keep_the_same_session(self):
        port = FakePort()
        link = ManualLink(port)
        first = link.status()
        self.assertEqual(first['level_raw'], [5, 230])
        self.assertEqual(link.ack, 1)
        job_id = 'a' * 32
        link.send('MANUAL_START', job_id=job_id, slot='P1', duration_ms=1000)
        self.assertEqual(port.frames[1]['session'], port.frames[0]['session'])
        self.assertEqual(port.frames[1]['ack'], 1)
        self.assertEqual(port.frames[1]['seq'], 2)
        self.assertEqual(port.frames[1]['job_id'], job_id)
        link.status()
        self.assertEqual(link.ack, 3)


if __name__ == '__main__':
    unittest.main()
