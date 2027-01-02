import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('uptime', Path(__file__).parents[1] / 'uptime.py')
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


@patch.dict(monitor.os.environ, {'UPTIME_ORIGIN_IPV4': '192.0.2.10'})
class UptimeTests(unittest.TestCase):
    def test_origin_pin_is_required_and_used(self):
        with patch.object(monitor, 'page'), patch.object(monitor, 'health'), \
                patch.object(monitor, 'feed_and_audio'), patch.object(monitor, 'virtual_playback'), \
                patch.object(monitor, 'certificate') as cert, patch.object(monitor.time, 'sleep'):
            self.assertEqual(monitor.probe(), [])
            cert.assert_any_call('nurevolution.net', '192.0.2.10')
            del monitor.os.environ['UPTIME_ORIGIN_IPV4']
            self.assertEqual(monitor.probe(), ['website origin certificate'])

    def test_certificate_policy_preserves_verification_sni_and_expiry_checks(self):
        host = 'nurevolution.net'
        connection = MagicMock()
        tls = MagicMock()
        expiry = 'Jan 31 12:00:00 2030 GMT'
        tls.__enter__.return_value.getpeercert.return_value = {'notAfter': expiry}

        def wrap(context, raw_socket, *, server_hostname):
            self.assertEqual(context.minimum_version, monitor.ssl.TLSVersion.TLSv1_2)
            self.assertEqual(context.verify_mode, monitor.ssl.CERT_REQUIRED)
            self.assertTrue(context.check_hostname)
            self.assertIs(raw_socket, connection.__enter__.return_value)
            self.assertEqual(server_hostname, host)
            return tls

        for address in [None, '192.0.2.1']:
            with self.subTest(address=address), patch.object(
                monitor.socket, 'create_connection', return_value=connection
            ) as connect, patch.object(monitor.ssl.SSLContext, 'wrap_socket', new=wrap):
                for days in [15, 13]:
                    now = monitor.ssl.cert_time_to_seconds(expiry) - days * 86400
                    with patch.object(monitor.time, 'time', return_value=now):
                        if days == 15:
                            monitor.certificate(host, address)
                        else:
                            with self.assertRaisesRegex(ValueError, 'expires within 14 days'):
                                monitor.certificate(host, address)
                connect.assert_called_with((address or host, 443), timeout=15)

    def test_virtual_playback_validates_identity_and_bounded_range(self):
        url = monitor.MEDIA + '/playback/' + 'a' * 64 + '/' + 'b' * 64 + '.m4a'
        detail = (200, {}, json.dumps({'audio': {'playback': {'url': url}}}).encode())
        valid = (206, {'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-7/1000',
                       'ETag': '"' + 'b' * 64 + '"'}, b'\x00\x00\x00\x20ftyp')
        with patch.object(monitor, 'fetch', side_effect=[detail, valid]) as fetch:
            monitor.virtual_playback()
            self.assertEqual(fetch.call_args.args, (url, 8, {'Range': 'bytes=0-7'}))
        for response in [(200, {}, valid[2]), (206, {}, valid[2]), (206, valid[1], b'bad')]:
            with patch.object(monitor, 'fetch', side_effect=[detail, response]):
                with self.assertRaises(ValueError):
                    monitor.virtual_playback()
        for body in [{'audio': {}}, {'audio': {'playback': {'url': 'https://evil.test/a'}}}]:
            with patch.object(monitor, 'fetch', return_value=(200, {}, json.dumps(body).encode())) as fetch:
                if body['audio']:
                    with self.assertRaises(ValueError):
                        monitor.virtual_playback()
                else:
                    monitor.virtual_playback()
                self.assertEqual(fetch.call_count, 1)

    def test_incident_and_recovery_once(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, 'notify') as notify:
            path = Path(directory) / 'state.json'
            for previous, failures, calls in [([], [], 0), ([], ['website'], 1),
                    (['website'], ['website'], 1), (['website'], [], 2), ([], [], 2)]:
                self.assertEqual(monitor.run(path, previous, failures), int(bool(failures)))
                self.assertEqual(notify.call_count, calls)
                self.assertEqual(json.loads(path.read_text())['alertedFailures'], failures)

    def test_unconfirmed_alert_is_retried_next_run(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, 'notify', side_effect=ValueError):
            path = Path(directory) / 'state.json'
            with self.assertRaises(ValueError):
                monitor.run(path, [], ['website'])
            self.assertEqual(json.loads(path.read_text())['alertedFailures'], [])

    def test_feed_enclosure_rejects_cross_origin_before_audio_request(self):
        for url in ['http://podcast.nurevolution.net/a.mp3', 'https://127.0.0.1/a',
                    'https://podcast.nurevolution.net@evil.test/a']:
            body = ('<rss><channel>' + (f'<item><enclosure url="{url}" length="10" /></item>' * 55)
                    + '</channel></rss>').encode()
            with patch.object(monitor, 'fetch', return_value=(200, {}, body)) as fetch:
                with self.assertRaises(ValueError):
                    monitor.feed_and_audio()
                self.assertEqual(fetch.call_count, 1)

    def test_ignored_or_wrong_audio_range_fails(self):
        body = ('<rss><channel>' + ('<item><enclosure url="https://podcast.nurevolution.net/a.mp3" length="10" /></item>' * 55) + '</channel></rss>').encode()
        for response in [(200, {}, b'x'), (206, {'Content-Range': 'bytes 0-0/11', 'Content-Type': 'audio/mpeg'}, b'x')]:
            with patch.object(monitor, 'fetch', side_effect=[(200, {}, body), response]):
                with self.assertRaises(ValueError):
                    monitor.feed_and_audio()
        with patch.object(monitor, 'fetch', side_effect=[(200, {}, body), (206, {'Content-Range': 'bytes 0-0/10', 'Content-Type': 'audio/mpeg'}, b'x')]):
            monitor.feed_and_audio()

    def test_second_attempt_recovers_transient_failure(self):
        with patch.object(monitor, 'page', side_effect=[ValueError('secret'), None]), patch.object(monitor, 'health'), patch.object(monitor, 'feed_and_audio'), patch.object(monitor, 'certificate'), patch.object(monitor, 'virtual_playback'), patch.object(monitor.time, 'sleep'):
            self.assertEqual(monitor.probe(), [])

    def test_failures_contain_only_fixed_labels(self):
        with patch.object(monitor, 'page', side_effect=ValueError('secret')), patch.object(monitor, 'health'), patch.object(monitor, 'feed_and_audio'), patch.object(monitor, 'certificate'), patch.object(monitor, 'virtual_playback'), patch.object(monitor.time, 'sleep'):
            self.assertEqual(monitor.probe(), ['website'])

    def test_no_redirects(self):
        with self.assertRaises(ValueError):
            monitor.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://evil.test')

    def test_previous_state_skips_untrusted_runs_and_restores_confirmed_incident(self):
        import io
        import zipfile
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('state.json', json.dumps({'schemaVersion': 1, 'alertedFailures': ['website']}))
        base = {'id': 1, 'path': monitor.WORKFLOW, 'head_branch': 'main', 'event': 'schedule', 'repository': {'full_name': monitor.REPOSITORY}}
        runs = [{**base, 'id': 2, 'event': 'pull_request'}, base]
        with patch.object(monitor, 'api', side_effect=[{'workflow_runs': runs}, {'artifacts': [{'id': 42, 'name': 'uptime-state', 'expired': False, 'size_in_bytes': len(archive.getvalue())}]}, archive.getvalue()]) as api:
            self.assertEqual(monitor.previous_state(), ['website'])
            self.assertEqual(api.call_args_list[1].args, ('actions/runs/1/artifacts',))

    def test_missing_state_starts_with_quiet_healthy_baseline(self):
        with patch.object(monitor, 'api', return_value={'workflow_runs': []}):
            self.assertEqual(monitor.previous_state(), [])

    def test_transport_rejects_oversized_response(self):
        from unittest.mock import MagicMock
        response = MagicMock()
        response.__enter__.return_value = response
        response.read.return_value = b'xx'
        with patch.object(monitor.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value = response
            with self.assertRaisesRegex(ValueError, 'too large'):
                monitor.fetch(monitor.MEDIA + '/a.mp3', 1)
            response.read.assert_called_once_with(2)

    def test_missing_secret_is_an_error_even_for_healthy_site(self):
        with patch.dict(monitor.os.environ, {}, clear=True):
            with self.assertRaisesRegex(ValueError, 'missing or invalid'):
                monitor.webhook()
