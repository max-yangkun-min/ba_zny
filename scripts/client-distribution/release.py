#!/usr/bin/env python3
"""Prepare verified client bundles locally; publish them over SSH on the download host."""
import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import tempfile
from datetime import UTC, datetime
from pathlib import Path

ORIGIN = 'https://dl.bladeai.com.cn'
REPO = Path(__file__).resolve().parents[2]
PACKAGES = {
    ('ba', 'windows-x64'): 'web/apps/desktop/package.json',
    ('pa', 'windows-x64'): 'apps/personal-agent/desktop/package.json',
    ('ba', 'android'): 'web/apps/mobile/package.json',
    ('pa', 'android'): 'apps/personal-agent/android/package.json',
    ('ba', 'macos-arm64'): 'web/apps/desktop/package.json',
    ('pa', 'macos-arm64'): 'apps/personal-agent/desktop/package.json',
}
EXTENSIONS = {'windows-x64': '.exe', 'android': '.apk', 'macos-arm64': '.dmg'}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def version(value):
    if not re.fullmatch(r'\d+\.\d+\.\d+', value):
        raise ValueError('Only stable client versions may be recommended')
    return tuple(map(int, value.split('.')))


def validate(meta, package):
    product, platform = meta['product'], meta['platform']
    if (product, platform) not in PACKAGES:
        raise ValueError('Unknown client')
    version(meta['version'])
    if not re.fullmatch(r'[a-f0-9]{40}', meta['source']):
        raise ValueError('Expected full source commit SHA')
    extension = EXTENSIONS[platform]
    expected = f"{product}-{platform}-{meta['version']}{extension}"
    if meta['filename'] != expected or meta['url'] != f'{ORIGIN}/downloads/{product}/{platform}/{expected}':
        raise ValueError('Package identity or URL mismatch')
    if meta['size'] <= 0 or meta['size'] != package.stat().st_size or meta['sha256'] != digest(package):
        raise ValueError('Package integrity mismatch')
    if platform == 'windows-x64':
        if not re.fullmatch(r'[a-f0-9]{64}', meta['daemonSha256']):
            raise ValueError('Missing bundled daemon fingerprint')
        with package.open('rb') as stream:
            if stream.read(2) != b'MZ':
                raise ValueError('Not a Windows executable')
    elif platform == 'macos-arm64':
        expected_id = 'com.bladeai.desktop' if product == 'ba' else 'com.bladeai.personal-agent'
        if (meta.get('bundleId') != expected_id or meta.get('signing') != 'developer-id'
                or not re.fullmatch(r'[A-Z0-9]{10}', meta.get('teamId', ''))
                or meta.get('notarized') is not False
                or not re.fullmatch(r'[a-f0-9]{64}', meta.get('daemonSha256', ''))):
            raise ValueError('Missing macOS signing identity or trial status')
        with package.open('rb') as stream:
            if meta['size'] < 512:
                raise ValueError('Not a macOS disk image')
            stream.seek(-512, 2)
            if stream.read(4) != b'koly':
                raise ValueError('Not a macOS disk image')
    else:
        if type(meta['versionCode']) is not int or meta['versionCode'] <= 0 or meta['versionName'] != meta['version']:
            raise ValueError('Invalid Android version')
        if not re.fullmatch(r'[a-f0-9]{64}', meta['certificateSha256']):
            raise ValueError('Missing Android signing certificate')


def verify_macos(package, product, release_version, team_id):
    if not team_id or not re.fullmatch(r'[A-Z0-9]{10}', team_id):
        raise ValueError('--team-id is required for macOS')
    subprocess.run(['hdiutil', 'verify', str(package)], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory() as directory:
        mount = Path(directory) / 'image'
        mount.mkdir()
        subprocess.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', str(mount), str(package)],
                       check=True, stdout=subprocess.DEVNULL)
        try:
            app = mount / ('Blade.app' if product == 'ba' else 'Personal Agent.app')
            with (app / 'Contents/Info.plist').open('rb') as stream:
                info = plistlib.load(stream)
            bundle_id = 'com.bladeai.desktop' if product == 'ba' else 'com.bladeai.personal-agent'
            if info['CFBundleIdentifier'] != bundle_id or info['CFBundleShortVersionString'] != release_version:
                raise ValueError('macOS bundle identity/version mismatch')
            daemon = app / 'Contents/Resources/daemon/blade'
            for binary in [app / 'Contents/MacOS' / info['CFBundleExecutable'], daemon]:
                if subprocess.check_output(['lipo', '-archs', str(binary)], text=True).strip() != 'arm64':
                    raise ValueError('Expected macOS ARM64 binaries')
            for signed in [app, daemon, package]:
                subprocess.run(['codesign', '--verify', '--deep', '--strict', str(signed)], check=True)
                signature = subprocess.run(['codesign', '-dv', '--verbose=4', str(signed)], check=True,
                                           capture_output=True, text=True).stderr.splitlines()
                if (f'TeamIdentifier={team_id}' not in signature
                        or not any(line.startswith('Authority=Developer ID Application:') for line in signature)
                        or not any(line.startswith('Timestamp=') for line in signature)):
                    raise ValueError('macOS Developer ID or timestamp mismatch')
            return {'bundleId': bundle_id, 'teamId': team_id, 'daemonSha256': digest(daemon),
                        'signing': 'developer-id', 'notarized': False}
        finally:
            subprocess.run(['hdiutil', 'detach', str(mount)], check=True, stdout=subprocess.DEVNULL)


def prepare(args):
    identity = json.loads((REPO / PACKAGES[args.product, args.platform]).read_text(encoding="utf-8"))
    release_version = identity['version']
    version(release_version)
    extension = EXTENSIONS[args.platform]
    filename = f'{args.product}-{args.platform}-{release_version}{extension}'
    meta = {'product': args.product, 'platform': args.platform, 'version': release_version,
                'filename': filename, 'url': f'{ORIGIN}/downloads/{args.product}/{args.platform}/{filename}',
                'source': args.source, 'size': args.file.stat().st_size, 'sha256': digest(args.file),
                'publishedAt': datetime.now(UTC).isoformat(), 'notes': args.notes.read_text(encoding="utf-8").strip()}
    if not 0 < len(meta['notes']) <= 10000:
        raise ValueError('Release notes must contain 1–10000 characters')
    if args.platform == 'windows-x64':
        if not args.daemon:
            raise ValueError('--daemon is required')
        # Builder names encode the version read from this client's package.json.
        prefix = 'Blade' if args.product == 'ba' else 'Personal-Agent'
        if args.file.name != f'{prefix}-{release_version}-x64-Setup.exe':
            raise ValueError('Installer name does not match this client version')
        meta.update(daemonSha256=digest(args.daemon), signing='unsigned-internal')
    elif args.platform == 'macos-arm64':
        meta.update(verify_macos(args.file, args.product, release_version, args.team_id))
    else:
        if not args.tools or not args.certificate:
            raise ValueError('--tools and --certificate are required for Android')
        badging = subprocess.check_output([str(args.tools / 'aapt'), 'dump', 'badging', str(args.file)], text=True)
        match = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'", badging)
        app_id = 'cn.com.bladeai.agent' if args.product == 'ba' else 'cn.com.bladeai.personalagent'
        if not match or match.groups() != (app_id, str(identity['versionCode']), release_version):
            raise ValueError('APK identity/version mismatch; debug packages cannot be published')
        certificate = args.certificate.replace(':', '').lower()
        signature = subprocess.check_output([str(args.tools / 'apksigner'), 'verify', '--print-certs', str(args.file)], text=True)
        if f'certificate SHA-256 digest: {certificate}' not in signature:
            raise ValueError('APK certificate mismatch')
        meta.update(versionCode=identity['versionCode'], versionName=release_version,
                    certificateSha256=certificate, signing='android-release')
    validate(meta, args.file)
    args.output.mkdir(parents=True, exist_ok=False)
    shutil.copyfile(args.file, args.output / filename)
    (args.output / 'release.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def publish(bundle, root):
    import fcntl
    meta = json.loads((bundle / 'release.json').read_text(encoding="utf-8"))
    package = bundle / meta['filename']
    validate(meta, package)
    root.mkdir(parents=True, exist_ok=True)
    with (root / '.publish.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        latest = root / 'api' / meta['product'] / meta['platform'] / 'latest.json'
        if latest.exists():
            previous = json.loads(latest.read_text(encoding="utf-8"))
            if version(meta['version']) <= version(previous['version']):
                raise ValueError('Client version must increase; published versions are immutable')
            if meta['platform'] == 'android' and (meta['versionCode'] <= previous['versionCode']
                                                or meta['certificateSha256'] != previous['certificateSha256']):
                raise ValueError('Android build number must increase and signing identity must stay unchanged')
        destination = root / 'downloads' / meta['product'] / meta['platform'] / meta['filename']
        destination.parent.mkdir(parents=True, exist_ok=True)
        # Publish complete bytes with an exclusive hard link; never expose a partial package.
        with tempfile.NamedTemporaryFile(dir=destination.parent) as temporary:
            with package.open('rb') as stream:
                shutil.copyfileobj(stream, temporary)
            temporary.flush()
            os.fsync(temporary.fileno())
            os.chmod(temporary.name, 0o644)
            try:
                os.link(temporary.name, destination)
            except FileExistsError:
                # Retry after interruption between publishing bytes and metadata.
                if destination.stat().st_size != meta['size'] or digest(destination) != meta['sha256']:
                    raise ValueError('Published package bytes cannot be replaced')
        latest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=latest.parent, delete=False) as temporary:
            json.dump(meta, temporary, ensure_ascii=False, indent=2)
            temporary.write('\n')
            temporary.flush()
            os.fsync(temporary.fileno())
            os.chmod(temporary.name, 0o644)
        os.replace(temporary.name, latest)
    return meta


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    build = commands.add_parser('prepare')
    build.add_argument('--product', choices=['ba', 'pa'], required=True)
    build.add_argument('--platform', choices=list(EXTENSIONS), required=True)
    for field in ['file', 'output', 'notes']:
        build.add_argument('--' + field, type=Path, required=True)
    build.add_argument('--source', required=True)
    build.add_argument('--daemon', type=Path)
    build.add_argument('--tools', type=Path)
    build.add_argument('--certificate')
    build.add_argument('--team-id')
    deploy = commands.add_parser('publish')
    deploy.add_argument('bundle', type=Path)
    deploy.add_argument('--root', type=Path, default=Path('/srv/blade-downloads'))
    args = parser.parse_args()
    if args.command == 'prepare':
        prepare(args)
    else:
        print(json.dumps(publish(args.bundle, args.root), ensure_ascii=False))
