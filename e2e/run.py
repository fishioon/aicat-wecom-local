import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time


def main():
    package = Path(__file__).resolve().parent.parent
    manifest = json.loads((package / 'package.json').read_text())
    extension = manifest['aicat']['id']
    cases = ('wpk', 'wpk-hands') if extension == 'wpk' else ('wecom-local', 'wecom-local-new-messages', 'wecom-local-send', 'wecom-local-agent', 'wecom-local-triggers', 'wecom-local-replies', 'wecom-local-payments', 'wecom-local-ui')
    parser = argparse.ArgumentParser()
    parser.add_argument('--aicat', default=str(package.parent / 'aicat'))
    parser.add_argument('--output')
    parser.add_argument('--only', choices=cases)
    parser.add_argument('--skip-build', action='store_true')
    args = parser.parse_args()
    aicat = Path(args.aicat).resolve()
    os.chdir(package)
    output = Path(args.output).resolve() if args.output else package / 'build' / ('e2e-' + time.strftime('%Y%m%d-%H%M%S'))
    output.mkdir(parents=True, exist_ok=False)
    report = {'passed': False, 'extension': extension, 'command': sys.argv, 'stages': {}, 'coverage': 'Actual external NPM package and isolated aicat services; headless browser and protocol fixtures; no live account or native desktop acceptance'}
    if not args.skip_build:
        subprocess.run(['make', 'e2e-build'], cwd=aicat, check=True)
    runtime = aicat / 'bin/channel-host'
    os.environ['AICAT_BUILD_BUN'] = str(runtime / 'bun')
    os.environ['AICAT_E2E_FIXTURES'] = str(aicat / 'e2e/fixtures')
    os.environ['AICAT_PLAYWRIGHT'] = str(aicat / 'e2e/node_modules/playwright')
    artifacts = json.loads(subprocess.check_output(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(output)], cwd=package))
    archive_file = output / artifacts[0]['filename']
    archive = archive_file.read_bytes()
    class Registry(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.endswith('.tgz'):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(archive)
                return
            origin = 'http://127.0.0.1:' + str(self.server.server_address[1])
            body = json.dumps({'name': manifest['name'], 'dist-tags': {'latest': manifest['version']}, 'versions': {manifest['version']: {**manifest, 'dist': {'tarball': origin + '/package.tgz', 'shasum': hashlib.sha1(archive).hexdigest()}}}}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *args):
            pass
    registry = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Registry)
    threading.Thread(target=registry.serve_forever, daemon=True).start()
    env = {**os.environ, 'AICAT_E2E_PLUGIN_REGISTRY': 'http://127.0.0.1:' + str(registry.server_address[1]), 'AICAT_E2E_BACKGROUND': '1'}
    binaries = output / 'bin'
    binaries.mkdir()
    (binaries / 'channel-host').symlink_to(runtime, target_is_directory=True)
    desktop = aicat / 'bin/aicat-e2e'
    cli = aicat / 'bin/aicat-cli-e2e'
    installer = aicat / 'bin/install-plugin-e2e'
    (binaries / 'aicat-e2e').symlink_to(desktop)
    wrapper = binaries / 'aicat-cli-e2e'
    wrapper.write_text('#!' + sys.executable + '\nimport os,subprocess,sys\nargs=sys.argv[1:]\nhome=args[args.index("--home")+1]\nsubprocess.run(' + repr([str(installer)]) + '+[home,' + repr(extension) + '],check=True,stdout=sys.stderr)\nos.execv(' + repr(str(cli)) + ',[' + repr(str(cli)) + ']+args)\n')
    wrapper.chmod(0o700)
    try:
        if extension == 'wpk':
            for source_name, binary_name in (('wpk.go', 'wpk-transport-e2e'), ('wpk-page.go', 'wpk-page-e2e')):
                with tempfile.TemporaryDirectory(prefix='extension-e2e-', dir=aicat / 'build') as temp:
                    source_file = Path(temp) / 'main.go'
                    shutil.copy2(package / 'e2e' / source_name, source_file)
                    subprocess.run(['python3', str(aicat / 'scripts/proxy-go.py'), 'build', '-race', '-tags', 'e2e', '-trimpath', '-o', str(binaries / binary_name), str(source_file)], cwd=aicat, env=env, check=True)
        for case in cases:
            if args.only and case != args.only and not (args.only == 'wecom-local-ui' and case == 'wecom-local'):
                continue
            destination = output / case
            if case == 'wecom-local-ui':
                command = ['node', 'e2e/' + case + '.cjs', str(desktop), str(output / 'wecom-local'), str(destination)]
            elif case in ('wecom-local-replies', 'wecom-local-payments'):
                command = [sys.executable, 'e2e/wecom-local-agent.py', '--only-' + case.removeprefix('wecom-local-'), '--binary', str(wrapper), '--output', str(destination)]
            elif extension == 'wpk':
                command = ['node', 'e2e/' + case + '.cjs', str(binaries / 'aicat-e2e'), str(destination)]
            else:
                command = [sys.executable, 'e2e/' + case + '.py', '--binary', str(wrapper), '--output', str(destination)]
            print('E2E: ' + case, flush=True)
            log = output / (case + '.log')
            with log.open('w') as stream:
                result = subprocess.run(command, env=env, stdout=stream, stderr=subprocess.STDOUT)
            subreport = destination / 'report.json'
            passed = result.returncode == 0 and subreport.exists() and json.loads(subreport.read_text()).get('passed') is True
            report['stages'][case] = {'passed': passed, 'command': command, 'report': str(subreport), 'log': str(log)}
            if not passed:
                print(log.read_text()[-5000:], flush=True)
        report['passed'] = bool(report['stages']) and all(stage['passed'] for stage in report['stages'].values())
    finally:
        registry.shutdown()
        registry.server_close()
        report['package'] = {'name': manifest['name'], 'version': manifest['version'], 'archiveSHA256': hashlib.sha256(archive).hexdigest()}
        report['sources'] = {str(p.relative_to(package)): hashlib.sha256(p.read_bytes()).hexdigest() for p in package.rglob('*') if p.is_file() and not {'.git', 'build', 'node_modules', '__pycache__'}.intersection(p.relative_to(package).parts)}
        report['binaries'] = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in (desktop, cli, installer)}
        (output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(json.dumps({'passed': report['passed'], 'artifacts': str(output)}, ensure_ascii=False), flush=True)
    if not report['passed']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
