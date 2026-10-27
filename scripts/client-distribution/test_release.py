import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class PublicationTest(unittest.TestCase):
    def test_macos_trial_identity_and_independent_publication(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            bundle = base / 'bundle'
            bundle.mkdir()
            package = bundle / 'pa-macos-arm64-0.2.2.dmg'
            package.write_bytes(b'koly' + b'\0' * 508)
            metadata = {'product': 'pa', 'platform': 'macos-arm64', 'version': '0.2.2',
                            'filename': package.name, 'url': f'{release.ORIGIN}/downloads/pa/macos-arm64/{package.name}',
                            'source': 'a' * 40, 'size': 512, 'sha256': release.digest(package),
                            'bundleId': 'com.bladeai.personal-agent', 'teamId': '366ADQ28F6',
                            'daemonSha256': 'b' * 64, 'signing': 'developer-id', 'notarized': False}
            for invalid in [{'bundleId': 'com.bladeai.desktop'}, {'signing': 'unsigned'},
                            {'teamId': ''}, {'notarized': True}, {'daemonSha256': ''}]:
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    release.validate(metadata | invalid, package)
            (bundle / 'release.json').write_text(json.dumps(metadata))
            release.publish(bundle, base / 'served')
            latest = base / 'served/api/pa/macos-arm64/latest.json'
            self.assertEqual(json.loads(latest.read_text())['signing'], 'developer-id')
            self.assertFalse((base / 'served/api/pa/windows-x64/latest.json').exists())
            with self.assertRaises(ValueError):
                release.publish(bundle, base / 'served')
            package.write_bytes(b'not a disk image')
            metadata.update(size=package.stat().st_size, sha256=release.digest(package))
            with self.assertRaises(ValueError):
                release.validate(metadata, package)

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
                metadata = {'product': product, 'platform': 'windows-x64', 'version': number,
                                'filename': name, 'url': f'{release.ORIGIN}/downloads/{product}/windows-x64/{name}',
                                'source': 'a' * 40, 'size': len(payload), 'sha256': release.digest(package), 'daemonSha256': 'b' * 64}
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
