import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class PublicationTest(unittest.TestCase):
    def test_immutable_verified_publication_and_independent_versions(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root = base / 'served'
            bundle = base / 'bundle'
            bundle.mkdir()

            def stage(product, number, payload=b'MZinstaller'):
                name = f'{product}-windows-x64-{number}.exe'
                package = bundle / name
                package.write_bytes(payload)
                metadata = dict(product=product, platform='windows-x64', version=number,
                                filename=name, url=f'{release.ORIGIN}/downloads/{product}/windows-x64/{name}',
                                source='a' * 40, size=len(payload), sha256=release.digest(package), daemonSha256='b' * 64)
                (bundle / 'release.json').write_text(json.dumps(metadata))
                return metadata

            stage('ba', '0.2.0')
            release.publish(bundle, root)
            stage('pa', '0.1.0')
            release.publish(bundle, root)
            latest = root / 'api/ba/windows-x64/latest.json'
            self.assertEqual(json.loads(latest.read_text())['version'], '0.2.0')
            stage('ba', '0.1.0')
            with self.assertRaises(ValueError):
                release.publish(bundle, root)
            stage('ba', '0.3.0')
            (bundle / 'ba-windows-x64-0.3.0.exe').write_bytes(b'corrupt')
            with self.assertRaises(ValueError):
                release.publish(bundle, root)
            self.assertEqual(json.loads(latest.read_text())['version'], '0.2.0')
            stage('ba', '0.2.0', b'MZchanged')
            with self.assertRaises(ValueError):
                release.publish(bundle, root)
            self.assertEqual((root / 'downloads/ba/windows-x64/ba-windows-x64-0.2.0.exe').read_bytes(), b'MZinstaller')


if __name__ == '__main__':
    unittest.main()
