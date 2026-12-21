"""Transport tests run entirely in memory. No browser binaries or network required."""
from unittest import TestCase, main
from unittest.mock import patch
import hosted

ORIGIN = 'https://deadbeef.hfla-staging-preview.pages.dev'
SAFE_HEADERS = {'x-robots-tag': 'noindex', 'content-type': 'text/html',
                'content-security-policy': "script-src 'self'"}


class Scope(TestCase):
    def test_exact_origin_and_no_process_inheritance(self):
        fixture = {'STAGING_PREVIEW_ORIGIN': ORIGIN, 'CF_ACCESS_CLIENT_ID': 'synthetic',
                   'CF_ACCESS_CLIENT_SECRET': 'synthetic', 'DEBUG': 'synthetic'}
        with patch.object(hosted.os, 'environ', fixture):
            for invalid in (ORIGIN + '/', ORIGIN + '.invalid', ORIGIN.replace('deadbeef', 'latest'),
                            ORIGIN.replace('deadbeef', 'deadbeef@'), ORIGIN + ':443',
                            'https://happyfacesla.com', 'https://hfla-staging-preview.pages.dev'):
                with self.assertRaises(AssertionError):
                    hosted.access(False, invalid)
            self.assertEqual(len(hosted.access(False, ORIGIN)), 2)
            self.assertEqual(fixture, {})
        with patch.object(hosted.os, 'environ', {'STAGING_PREVIEW_ORIGIN': ORIGIN}):
            with self.assertRaisesRegex(AssertionError, 'origin-mismatch'):
                hosted.access(False, ORIGIN.replace('deadbeef', '00000000'))

    @patch.object(hosted, 'HTTPSConnection')
    def test_never_connects_for_an_api_query_or_other_origin(self, connection):
        for invalid in ('/api/quote-request', '/plan-my-party/?test=1', '//other.invalid',
                        '/_astro/../auth.js', '/images/asset.png', '/_astro/file.css#x'):
            with self.assertRaisesRegex(AssertionError, 'fetch-scope'):
                hosted.get_static(ORIGIN, invalid, {}, b'', False)
        with self.assertRaisesRegex(AssertionError, 'fetch-scope'):
            hosted.get_static(ORIGIN + '.invalid', hosted.PLANNER, {}, b'', True)
        connection.assert_not_called()

    @patch.object(hosted, 'HTTPSConnection')
    def test_only_verified_bytes_and_headers_reach_browser(self, connection):
        response = connection.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'fixture'
        headers = {**SAFE_HEADERS, 'set-cookie': 'discard', 'cf-access-jwt-assertion': 'discard'}
        response.getheader.side_effect = lambda name, default=None: headers.get(name.lower(), default)
        result = hosted.get_static(ORIGIN, hosted.PLANNER, {}, b'fixture', True)
        self.assertEqual(result, (b'fixture', SAFE_HEADERS))
        connection.assert_called_once_with(ORIGIN[8:], timeout=15)
        connection.return_value.request.assert_called_once_with(
            'GET', hosted.PLANNER, headers={'Accept-Encoding': 'identity'})
        for status, key, value, failure in (
            (302, 'location', 'https://other.invalid', 'http-or-redirect'),
            (200, 'location', 'https://other.invalid', 'http-or-redirect'),
            (200, 'x-robots-tag', 'index', 'missing-noindex'),
            (200, 'content-security-policy', '', 'missing-csp'),
            (200, 'content-encoding', 'gzip', 'encoding'),
            (200, 'x-robots-tag', 'noindex', 'static-mismatch'),
        ):
            response.status = status
            headers = {**SAFE_HEADERS, key: value}
            with self.assertRaisesRegex(AssertionError, failure):
                hosted.get_static(ORIGIN, hosted.SERVICE, {}, b'other', True)
        self.assertEqual(connection.call_count, 7)
        self.assertEqual(connection.return_value.request.call_count, 7)
        self.assertEqual(connection.return_value.close.call_count, 7)


if __name__ == '__main__':
    main()
