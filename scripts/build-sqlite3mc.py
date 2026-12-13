import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

VERSION = '2.7.1'
SHA256 = 'd776f672968267371c411c427b65720673edce37ebfb8c65fa668b07841d8a64'
URL = f'https://codeload.github.com/utelle/SQLite3MultipleCiphers/tar.gz/refs/tags/v{VERSION}'
ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--target', choices=['darwin', 'win32-x64', 'win32-arm64'], default='darwin')
    args = parser.parse_args()
    if args.target == 'darwin' and sys.platform != 'darwin':
        parser.error('Building the macOS library requires macOS and Xcode command line tools')
    target = ROOT / 'native' / args.target
    target.mkdir(parents=True, exist_ok=True)
    build = ROOT / 'build'
    build.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=build) as temporary:
        work = Path(temporary)
        archive = args.archive or work / 'source.tar.gz'
        if args.archive is None:
            with urllib.request.urlopen(URL, timeout=60) as response:
                archive.write_bytes(response.read(64 << 20))
        if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
            raise ValueError('SQLite3MC source archive hash mismatch')
        with tarfile.open(archive) as tar:
            for member in tar.getmembers():
                if not (member.isfile() or member.isdir()) or not (work / member.name).resolve().is_relative_to(work):
                    raise ValueError('unexpected archive member')
            tar.extractall(work)
        source = work / f'SQLite3MultipleCiphers-{VERSION}'
        flags = [
            '-O2', '-DSQLITE_ENABLE_COLUMN_METADATA', '-DSQLITE_USE_URI=1',
            '-DHAVE_CIPHER_AEGIS=0', '-DHAVE_CIPHER_ASCON=0', '-DHAVE_CIPHER_CHACHA20=0',
            '-DHAVE_CIPHER_SQLCIPHER=0', '-DHAVE_CIPHER_AES_256_CBC=0', '-DHAVE_CIPHER_RC4=0',
        ]
        if args.target == 'darwin':
            lib = work / 'libsqlite3mc.dylib'
            subprocess.run([
                'xcrun', 'clang', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=13.0',
                '-dynamiclib', *flags, '-Wl,-install_name,@rpath/libsqlite3mc.dylib',
                '-o', lib, source / 'src/sqlite3mc.c', '-framework', 'Security',
            ], check=True)
            subprocess.run(['codesign', '--force', '--sign', '-', '--timestamp=none', lib], check=True)
            archs = subprocess.check_output(['lipo', '-archs', lib], text=True).split()
            if set(archs) != {'arm64', 'x86_64'}:
                raise ValueError(f'Unexpected macOS architectures: {archs}')
        else:
            lib = work / 'libsqlite3mc.dll'
            arch = {'win32-x64': 'x86_64', 'win32-arm64': 'aarch64'}[args.target]
            subprocess.run([
                'zig', 'cc', '-target', arch + '-windows-gnu', '-shared', '-s', *flags,
                '-DSQLITE_API=__declspec(dllexport)', '-o', lib, source / 'src/sqlite3mc.c',
                '-lbcrypt', '-ladvapi32',
            ], check=True)
        manifest = {
            'version': VERSION,
            'sourceURL': URL,
            'archiveSHA256': SHA256,
            'librarySHA256': hashlib.sha256(lib.read_bytes()).hexdigest(),
        }
        shutil.copyfile(source / 'LICENSE', target / 'LICENSE')
        lib.replace(target / lib.name)
        (target / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')


if __name__ == '__main__':
    main()
