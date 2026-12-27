import http.client
import io
import json
import tempfile
import threading
import unittest
import zipfile
from functools import partial
from unittest import mock

import server
from folio_project_store import FilesystemProjectStore
from test_project_store import sample_project


class FilesystemApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.server = server.FolioServer(('127.0.0.1', 0), partial(server.FolioHandler, directory=str(server.WEB_ROOT)))
        cls.server.project_store = FilesystemProjectStore(cls.temp.name)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join(); cls.temp.cleanup()

    def request(self, path, method='GET', value=None, headers=None, raw=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=10)
        body = raw if raw is not None else json.dumps(value).encode() if value is not None else None
        request_headers = {'Content-Type': 'application/json'} if value is not None else {}
        request_headers.update(headers or {})
        connection.request(method, '/api/projects/fs/' + path, body=body, headers=request_headers)
        response = connection.getresponse()
        payload = response.read()
        status = response.status
        connection.close()
        self.assertNotIn(self.temp.name.encode(), payload)
        self.assertNotIn(json.dumps(self.temp.name)[1:-1].encode(), payload)
        return status, payload

    def create(self):
        project = sample_project(0)
        project['id'] = self.id().split('.')[-1]
        status, payload = self.request('create', 'POST', {'project': project})
        self.assertEqual(status, 201, payload)
        return project['id'], json.loads(payload)['manifest']

    def test_create_open_incremental_read_write_order_jobs_and_delete(self):
        id, manifest = self.create()
        page = sample_project(1)['pages'][0]
        status, payload = self.request(f'project/{id}/page/{page["id"]}', 'POST', {'page': page, 'revision': manifest['storage']['revision']})
        self.assertEqual(status, 200, payload)
        revision = json.loads(payload)['revision']
        status, payload = self.request(f'project/{id}/page/{page["id"]}')
        self.assertEqual(json.loads(payload)['page'], page)
        status, payload = self.request(f'project/{id}/metadata', 'POST', {'metadata': {'title': 'New title'}, 'order': [page['id']], 'revision': revision})
        self.assertEqual(status, 200, payload)
        self.assertNotIn('pages', json.loads(payload)['manifest'])
        status, _ = self.request(f'project/{id}/page/{page["id"]}', 'POST', {'page': page, 'revision': revision})
        self.assertEqual(status, 409)
        self.assertEqual(self.request(f'project/{id}/jobs', 'POST', {'job': {'id': 'job:1', 'state': 'paused'}})[0], 200)
        self.assertEqual(len(json.loads(self.request(f'project/{id}/jobs')[1])['jobs']), 1)
        self.assertEqual(self.request(f'project/{id}/checkpoint', 'POST', {})[0], 200)
        self.assertEqual(self.request(f'project/{id}/rebuild', 'POST', {})[0], 200)
        self.assertEqual(self.request(f'project/{id}', 'DELETE', {'confirmation': 'wrong'})[0], 400)
        self.assertEqual(self.request(f'project/{id}', 'DELETE', {'confirmation': id})[0], 200)

    def test_capture_bridge_metadata_survives_reload_and_unsaved_rescue(self):
        project_id, manifest = self.create()
        history = {"version": 1, "entries": []}
        status, payload = self.request(f'project/{project_id}/metadata', 'POST', {
            'metadata': {'captureBridge': history}, 'order': [], 'revision': manifest['storage']['revision']})
        self.assertEqual(status, 200, payload)
        status, payload = self.request(f'project/{project_id}/manifest')
        self.assertEqual(json.loads(payload)['manifest']['captureBridge'], history)
        status, payload = self.request(f'project/{project_id}/export', 'POST', {
            'format': 'json', 'metadata': {'captureBridge': history}, 'order': [], 'overrides': []})
        self.assertEqual(status, 200, payload)
        self.assertEqual(json.loads(payload)['captureBridge'], history)

    def test_content_type_body_origin_host_and_path_bounds(self):
        for headers in ({'Origin': 'https://attacker.invalid'}, {'Host': 'attacker.invalid'}, {'Sec-Fetch-Site': 'cross-site'}):
            self.assertEqual(self.request('projects', headers=headers)[0], 403)
        self.assertEqual(self.request('create', 'POST', raw=b'{}', headers={'Content-Type': 'text/plain'})[0], 415)
        self.assertEqual(self.request('create', 'POST', raw=b'{', headers={'Content-Type': 'application/json'})[0], 400)
        self.assertEqual(self.request('create', 'POST', [1, 2, 3])[0], 400)
        self.assertEqual(self.request('project/%2e%2e%2fescape/manifest')[0], 400)
        self.assertEqual(self.request('projects?token=private')[0], 400)
        self.assertEqual(self.request('create', 'POST', {}, headers={'Content-Length': str(33 * 1024 * 1024)})[0], 400)

    def test_request_and_exception_paths_are_never_returned(self):
        id, _ = self.create()
        with mock.patch.object(self.server.project_store, 'load_manifest', side_effect=OSError(self.temp.name)):
            status, payload = self.request(f'project/{id}/manifest')
        self.assertEqual(status, 500)
        self.assertNotIn(self.temp.name, payload.decode())
        status, _ = self.request(f'project/{id}/metadata', 'POST', {'metadata': {'projectsRoot': self.temp.name}, 'revision': 1})
        self.assertEqual(status, 400)

    def test_export_json_zip_and_dirty_rescue_round_trip(self):
        id, manifest = self.create()
        page = sample_project(1)['pages'][0]
        self.request(f'project/{id}/page/{page["id"]}', 'POST', {'page': page, 'revision': manifest['storage']['revision']})
        page['notes'] = 'dirty rescue edit'
        for format in ('json', 'zip'):
            status, payload = self.request(f'project/{id}/export', 'POST', {'format': format, 'overrides': [page], 'order': [page['id']]})
            self.assertEqual(status, 200, payload)
            if format == 'zip':
                with zipfile.ZipFile(io.BytesIO(payload)) as archive:
                    payload = archive.read('project.json')
            exported = json.loads(payload)
            self.assertEqual(exported['pages'], [page])
            self.assertNotIn('storage', exported)
            self.assertNotIn('locationLabel', exported)
        saved = json.loads(self.request(f'project/{id}/page/{page["id"]}')[1])['page']
        self.assertEqual(saved['notes'], '')

    def test_source_fingerprints_and_recovery_are_bounded(self):
        id, _ = self.create()
        status, payload = self.request(f'project/{id}/source', 'POST', raw=b'%PDF-fixture', headers={'Content-Type': 'application/pdf'})
        self.assertEqual(status, 200, payload)
        source = json.loads(payload)['source']
        self.assertEqual(self.request(f'project/{id}/source/{source["sha256"]}')[1], b'%PDF-fixture')
        self.assertEqual(self.request(f'project/{id}/source/invalid')[0], 400)
        self.assertEqual(self.request(f'project/{id}/source', 'POST', raw=b'bad', headers={'Content-Type': 'text/html'})[0], 415)
        self.assertTrue(json.loads(self.request(f'project/{id}/recovery')[1])['manifestValid'])

    def test_migration_helper_does_not_overwrite_existing_project(self):
        id, _ = self.create()
        project = sample_project(1); project['id'] = id
        self.assertEqual(self.request('save', 'POST', {'project': project})[0], 409)
        self.assertEqual(len(json.loads(self.request(f'project/{id}/manifest')[1])['manifest']['pageRefs']), 0)
