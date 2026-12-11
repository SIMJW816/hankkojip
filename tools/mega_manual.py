"""Mega 상태와 로드셀 원시값을 읽거나 한 슬롯을 단독 시험합니다."""
import argparse
import json
import os
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from uart_device import MAX_MANUAL_MS, SLOT_IDS, decode_status  # noqa: E402


class ManualLink:
    def __init__(self, port):
        self.port = port
        self.session = uuid.uuid4().hex
        self.seq = 0
        self.ack = 0

    def send(self, command, **data):
        self.seq += 1
        packet = dict(v=1, session=self.session, seq=self.seq, ack=self.ack, command=command, **data)
        frame = json.dumps(packet, separators=(',', ':'), allow_nan=False).encode('ascii') + b'\n'
        if self.port.write(frame) != len(frame):
            raise OSError('Serial 명령을 전부 전송하지 못했습니다.')

    def status(self):
        self.send('GET_STATUS')
        deadline = time.monotonic() + 0.9
        buffer = bytearray()
        while time.monotonic() < deadline:
            chunk = self.port.read(128)
            if not chunk:
                continue
            buffer.extend(chunk)
            if len(buffer) > 1537:
                raise ValueError('Serial 상태 프레임이 너무 깁니다.')
            while b'\n' in buffer:
                line, _, rest = buffer.partition(b'\n')
                buffer = bytearray(rest)
                try:
                    packet = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    continue
                if (isinstance(packet, dict) and packet.get('v') == 1
                        and packet.get('event') == 'STATUS' and packet.get('session') == self.session
                        and packet.get('seq') == self.seq):
                    result = decode_status(packet)
                    self.ack = self.seq
                    return result
        raise TimeoutError('Mega 상태 응답이 없습니다. 포트와 배선을 확인하세요.')


def main():
    parser = argparse.ArgumentParser(description='Mega 상태 조회와 단독 구동 시험 (Flask 중지 필요)')
    parser.add_argument('--port', required=True, help='Pi 예: /dev/ttyACM0, Windows 예: COM8')
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('status', help='로드셀·수위 원시값과 장치 상태 조회')
    run = sub.add_parser('run', help='한 슬롯을 지정한 시간(ms) 동안 시험')
    run.add_argument('slot', choices=SLOT_IDS)
    run.add_argument('duration_ms', type=int, help=f'1~{MAX_MANUAL_MS} ms')
    args = parser.parse_args()
    if args.action == 'run' and not 1 <= args.duration_ms <= MAX_MANUAL_MS:
        parser.error(f'duration_ms는 1~{MAX_MANUAL_MS}이어야 합니다.')

    import serial
    job_id = None
    finished = False
    # A USB Serial port has one owner: stop Flask or any serial monitor first.
    with serial.Serial(args.port, 115200, timeout=0.05, write_timeout=0.3,
                       exclusive=True if os.name == 'posix' else None) as port:
        link = ManualLink(port)
        time.sleep(2)  # USB opening may reset the Mega.
        port.reset_input_buffer()
        report = link.status()
        if args.action == 'status':
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0
        if not report['safe']:
            raise RuntimeError('장치의 출력 정지 상태를 확인할 수 없습니다.')
        job_id = uuid.uuid4().hex
        deadline = time.monotonic() + args.duration_ms / 1000 + 4
        try:
            # Never retry a START: an unacknowledged action may already be running.
            link.send('MANUAL_START', job_id=job_id, slot=args.slot, duration_ms=args.duration_ms)
            while time.monotonic() < deadline:
                time.sleep(0.2)
                report = link.status()
                manual = report['manual']
                if not manual or manual['id'] != job_id:
                    continue
                print(json.dumps({'manual': manual, 'level_raw': report['level_raw']}, ensure_ascii=False))
                if manual['phase'] != 'running':
                    finished = report['safe']
                    return 0 if manual['phase'] == 'completed' and finished else 1
            raise TimeoutError('시험 종료를 확인하지 못했습니다.')
        finally:
            if job_id and not finished:
                try:
                    link.send('STOP', job_id=job_id)
                except (OSError, serial.SerialException):
                    pass
                print('정지 명령을 시도했습니다. 정지 확인이 없으면 장치를 직접 확인하세요.', file=sys.stderr)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print('\n시험을 중단했습니다.', file=sys.stderr)
        sys.exit(130)
    except Exception as exc:
        print(f'오류: {exc}', file=sys.stderr)
        sys.exit(1)
